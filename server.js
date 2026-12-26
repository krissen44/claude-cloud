/**
 * Bark Arena — Node.js server for Hostinger (or any Node host).
 * Serves the game at / and the API at /api/*, from the same address.
 * No npm packages needed: Node 20+ has fetch, Request and Response built in.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import worker from "./worker.js";
import { loadEngine, loadDash } from "./fight-engine.js";
import { cardPng, dogPage, vsPage, lostPage } from "./pages.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/* Data lives OUTSIDE the app folder: Hostinger replaces the app folder on every
   deploy, so anything stored inside it would be wiped by an update. */
const DATA_DIR = process.env.DATA_DIR || path.join(os.homedir(), "bark-arena-data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const FILE = path.join(DATA_DIR, "store.json");
const SAVE_DIR = path.join(DATA_DIR, "saves");
fs.mkdirSync(SAVE_DIR, { recursive: true });

let db = { players: {}, weekly: {}, holdings: {} };
try { db = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch {}
db.holdings = db.holdings || {};
db.profiles = db.profiles || {};
db.arenaReg = db.arenaReg || {};      // account -> {day, ids}: today's arena squad
db.defense = db.defense || {};        // account -> [{id, xp, won, vs, at}]: bond XP earned while away
db.defenseDay = db.defenseDay || {};  // "nftId|day" -> XP credited that day (cap)
db.clubRec = db.clubRec || {};        // account -> {w, l, d}: Fight Club record
db.packs = db.packs || {};
db.results = db.results || {};
db.loans = db.loans || {};            // id -> {owner, borrower, dog, start, end, ended?, xp:{week:xp}}
db.lendq = db.lendq || {};            // owner -> [{id, bond, trainer, from, at}]: earned by lent dogs, not yet collected
db.blobs = db.blobs || {};          // small shared records: chat, lend requests
db.lendDay = db.lendDay || {};        // "owner|day" -> trainer XP credited that day (cap)        // week -> frozen results {json, sha256, anchor, prizes}
let dirty = false;
function flush() {
  if (!dirty) return;
  fs.writeFileSync(FILE + ".tmp", JSON.stringify(db));
  fs.renameSync(FILE + ".tmp", FILE);              // atomic: never a half-written file
  dirty = false;
}
setInterval(flush, 2000).unref();
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { try { flush(); } finally { process.exit(0); } });

const STORE = {
  async ping() { return true; },
  async seen(a, t) { db.players[a] = t; dirty = true; },
  async weekly(a, wk, wins, xp, streak, t, losses) {
    const k = wk + "|" + a, r = db.weekly[k] || { account: a, week: wk, wins: 0, xp: 0, streak: 0 };
    r.wins = Math.max(r.wins, wins); r.xp = Math.max(r.xp, xp); r.streak = Math.max(r.streak, streak); r.updated = t;
    r.losses = Math.max(r.losses || 0, losses || 0);
    db.weekly[k] = r; dirty = true;
  },
  async top(wk, col) {
    return Object.values(db.weekly).filter(r => r.week === wk && r[col] > 0)
      .sort((a, b) => b[col] - a[col]).slice(0, 10).map(r => ({ account: r.account, v: r[col] }));
  },
  async rank(wk, col, a) {
    const k = db.weekly[wk + "|" + a]; if (!k || !(k[col] > 0)) return null;
    return { rank: 1 + Object.values(db.weekly).filter(r => r.week === wk && r[col] > k[col]).length, v: k[col] };
  },
  async count(wk) { return Object.values(db.weekly).filter(r => r.week === wk).length; },
  async holdings(a, tokens, t, dogs) { db.holdings[a] = { tokens, dogs: dogs || [], updated: t }; dirty = true; },
  async allHoldings() { return db.holdings; },
  async clubAdd(a, k) { const r = db.clubRec[a] = db.clubRec[a] || { w: 0, l: 0, d: 0 }; r[k] = (r[k] || 0) + 1; dirty = true; },
  async clubGet(a) { return db.clubRec[a] || { w: 0, l: 0, d: 0 }; },
  async arenaRegSet(a, day, ids) { db.arenaReg[a] = { day, ids }; dirty = true; },
  async arenaRegAll() { return db.arenaReg; },
  async defenseAdd(owner, e, dayKey, cap) {
    const used = db.defenseDay[dayKey] || 0, xp = Math.max(0, Math.min(e.xp, cap - used));
    if (!xp) return 0;
    db.defenseDay[dayKey] = used + xp;
    (db.defense[owner] = db.defense[owner] || []).push({ ...e, xp });
    for (const k of Object.keys(db.defenseDay)) if (k.slice(-10) < dayKey.slice(-10)) delete db.defenseDay[k];   // keep only today
    dirty = true; return xp;
  },
  async defenseGet(a) { return db.defense[a] || []; },
  async defenseClear(a, upTo) { db.defense[a] = (db.defense[a] || []).filter(e => e.at > upTo); if (!db.defense[a].length) delete db.defense[a]; dirty = true; },
  /* Display names: unique regardless of case. */
  async profiles() { return db.profiles; },
  async profileSet(a, name) {
    if (name) {
      const lc = name.toLowerCase();
      if (Object.entries(db.profiles).some(([o, p]) => o !== a && p.name.toLowerCase() === lc)) return false;
      db.profiles[a] = { name, updated: Date.now() };
    } else delete db.profiles[a];
    dirty = true; return true;
  },
  async packGet(a) { return db.packs[a] || null; },
  async packSet(a, rec) { db.packs[a] = rec; dirty = true; },
  async packAll() { return Object.entries(db.packs).map(([account, r]) => ({ account, ...r })); },
  async weeklyPack(a, wk, pack) {
    const k = wk + "|" + a, r = db.weekly[k] || { account: a, week: wk, wins: 0, xp: 0, streak: 0, updated: Date.now() };
    r.pack = pack || null; db.weekly[k] = r; dirty = true;
  },
  async weekRows(wk) { return Object.values(db.weekly).filter(r => r.week === wk); },
  async loansAll() { return Object.values(db.loans); },
  async loanSet(l) { db.loans[l.id] = l; dirty = true; },
  async lendAdd(owner, e, dayKey, cap) {
    const used = db.lendDay[dayKey] || 0, trainer = Math.max(0, Math.min(e.trainer, cap - used));
    db.lendDay[dayKey] = used + trainer;
    for (const k of Object.keys(db.lendDay)) if (k.slice(-10) < dayKey.slice(-10)) delete db.lendDay[k];   // keep only today
    (db.lendq[owner] = db.lendq[owner] || []).push({ ...e, trainer });
    dirty = true;
  },
  async lendGet(a) { return db.lendq[a] || []; },
  async lendClear(a, upTo) { db.lendq[a] = (db.lendq[a] || []).filter(e => e.at > upTo); if (!db.lendq[a].length) delete db.lendq[a]; dirty = true; },
  async resultGet(wk) { return db.results[wk] || null; },
  async resultSet(wk, rec) { db.results[wk] = rec; dirty = true; },
  async blobGet(k) { return db.blobs[k] === undefined ? null : JSON.parse(JSON.stringify(db.blobs[k])); },
  async blobSet(k, v) { db.blobs[k] = v; dirty = true; },
  async taken() { return [...new Set(Object.values(db.holdings).flatMap(h => h.tokens))]; },
  /* Full game saves, one file per wallet (accounts are validated r-addresses). */
  async saveGet(a) { try { return JSON.parse(fs.readFileSync(path.join(SAVE_DIR, a + ".json"), "utf8")); } catch { return null; } },
  async saveSet(a, data, t) {
    const f = path.join(SAVE_DIR, a + ".json");
    fs.writeFileSync(f + ".tmp", JSON.stringify({ data, updated: t }));
    fs.renameSync(f + ".tmp", f);
  },
  async saveAll() {
    const out = {};
    for (const f of fs.readdirSync(SAVE_DIR)) if (f.endsWith(".json")) {
      try { out[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(SAVE_DIR, f), "utf8")); } catch {}
    }
    return out;
  },
  async dump() { return { players: db.players, weekly: Object.values(db.weekly), holdings: db.holdings, packs: db.packs, profiles: db.profiles, results: db.results, loans: db.loans, blobs: db.blobs }; },
};

/* In-memory cache with expiry, standing in for Cloudflare KV. */
const kv = new Map();
const KV = {
  async get(k, type) { const e = kv.get(k); if (!e || e.exp < Date.now()) return null; return type === "json" ? JSON.parse(e.v) : e.v; },
  async put(k, v, o) {
    kv.set(k, { v, exp: Date.now() + ((o && o.expirationTtl) || 3600) * 1000 });
    if (kv.size > 5000) kv.delete(kv.keys().next().value);
  },
};

/* Disk cache for NFT metadata and images. They never change, and a shared
   Hostinger IP is quickly rate limited (429) by public IPFS gateways, so each
   file is fetched once and then served from here, surviving restarts. */
const CACHE_DIR = path.join(DATA_DIR, "cache");
fs.mkdirSync(CACHE_DIR, { recursive: true });
const cachePath = (k) => path.join(CACHE_DIR, crypto.createHash("sha256").update(k).digest("hex"));
const FILES = {
  async getJson(k) { try { return JSON.parse(fs.readFileSync(cachePath(k) + ".json", "utf8")); } catch { return null; } },
  async putJson(k, v) { try { fs.writeFileSync(cachePath(k) + ".json", JSON.stringify(v)); } catch {} },
  async delJson(k) { try { fs.unlinkSync(cachePath(k) + ".json"); } catch {} },
  async getBin(k) {
    try { return { body: fs.readFileSync(cachePath(k) + ".bin"), type: fs.readFileSync(cachePath(k) + ".type", "utf8") }; }
    catch { return null; }
  },
  async putBin(k, buf, type) {
    try { fs.writeFileSync(cachePath(k) + ".bin", Buffer.from(buf)); fs.writeFileSync(cachePath(k) + ".type", type); } catch {}
  },
};

/* The session secret is made once and kept, unless you set one yourself. */
function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const f = path.join(DATA_DIR, "session.secret");
  try { return fs.readFileSync(f, "utf8").trim(); } catch {}
  const s = crypto.randomBytes(32).toString("base64");
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}

const env = {
  ISSUER: process.env.ISSUER, TAXON: process.env.TAXON || "",
  XUMM_API_KEY: process.env.XUMM_API_KEY, XUMM_API_SECRET: process.env.XUMM_API_SECRET,
  SESSION_SECRET: sessionSecret(), ADMIN_KEY: process.env.ADMIN_KEY || "",
  ORIGIN: process.env.ORIGIN || "", RETURN_URL: process.env.RETURN_URL || "",
  IPFS_GATEWAY: process.env.IPFS_GATEWAY || "https://ipfs.io/ipfs/", META_HOSTS: process.env.META_HOSTS || "*",
  TEAM: process.env.TEAM || "", DISCORD_WEBHOOK: process.env.DISCORD_WEBHOOK || "",
  DISCORD_WEBHOOK_FIGHTS: process.env.DISCORD_WEBHOOK_FIGHTS || "", DISCORD_WEBHOOK_STATS: process.env.DISCORD_WEBHOOK_STATS || "",
  DISCORD_WEBHOOK_CLUB: process.env.DISCORD_WEBHOOK_CLUB || "",
  FAIRPLAY: process.env.FAIRPLAY || "", FAIR_SINCE: process.env.FAIR_SINCE || "",
  // Scrappy Dash: skin override, Advent start day, prizes and how many places win
  DASH_THEME: process.env.DASH_THEME || "", DASH_OPEN_ROCKET: process.env.DASH_OPEN_ROCKET || "", DASH_OPEN_SLEIGH: process.env.DASH_OPEN_SLEIGH || "", DASH_TEST_CODE: process.env.DASH_TEST_CODE || "", DASH_ADVENT: process.env.DASH_ADVENT || "",
  DASH_DAY_PRIZE: process.env.DASH_DAY_PRIZE || "", DASH_DAY_PLACES: process.env.DASH_DAY_PLACES || "",
  DASH_GRAND_PRIZES: process.env.DASH_GRAND_PRIZES || "",   // rarity per overall place, default Epic,Rare,Rare,Uncommon,Uncommon
  STORE, KV, FILES,
  ENGINE: loadEngine(path.join(ROOT, "public", "index.html")),   // Fight Club referee: the game's own engine
  DASH: loadDash(path.join(ROOT, "public", "index.html")),       // Scrappy Dash: replays every ranked run
};

// every 5 minutes: freeze a finished week on time, post the daily summary to Discord (worker.scheduled)
if (worker.scheduled) { setTimeout(() => worker.scheduled({}, env), 20e3).unref(); setInterval(() => worker.scheduled({}, env), 5 * 60e3).unref(); }

const GAME = fs.readFileSync(path.join(ROOT, "public", "index.html"));
// WalletConnect bundle for "Joey (mobile)", fetched only when a player picks it
const WC_JS = (() => { try { return fs.readFileSync(path.join(ROOT, "public", "wc.js")); } catch { return null; } })();
// the fight backdrops (pixel art, public/art/*.png), read once
const ART = (() => { const m = {}; try { for (const f of fs.readdirSync(path.join(ROOT, "public", "art")))
  if (/^[a-z0-9-]+\.(png|webp)$/.test(f)) m["/art/" + f] = fs.readFileSync(path.join(ROOT, "public", "art", f)); } catch {} return m; })();

/* Dog careers /dog/<n>, challenge links /vs/<n> and their preview pictures /card/<dog|vs>/<n>.png (pages.js). */
const GAME_HTML = GAME.toString("utf8"), CARDS = new Map();
const BASE = () => (process.env.RETURN_URL || "https://game.scrappyxrp.fun/").replace(/\/?$/, "/");
async function dogData(t) {
  const r = await worker.fetch(new Request("https://local/public/dog?t=" + t), env);
  return r.ok ? r.json() : null;
}
async function dogRoute(res, url) {
  const send = (code, type, body, cache) => { res.writeHead(code, {"content-type": type, "cache-control": cache || "no-cache"}); res.end(body); return true; };
  const html = "text/html; charset=utf-8", p = url.pathname.replace(/\/$/, "");
  if (p === "/dog") {                                                  // the look-up field: /dog?t=123
    const t = +url.searchParams.get("t");
    res.writeHead(302, {location: t >= 1 && t <= 5000 && Number.isInteger(t) ? "/dog/" + t : "/dog/1"}); res.end(); return true;
  }
  const m = p.match(/^\/(dog|vs)\/(\d{1,5})$/), k = p.match(/^\/card\/(dog|vs)\/(\d{1,5})\.png$/);
  if (!m && !k) return /^\/(dog|vs|card)\//.test(p) ? send(404, html, lostPage("This page doesn't exist.")) : false;
  const kind = (m || k)[1], t = +(m || k)[2];
  if (!(t >= 1 && t <= 5000)) return send(404, html, lostPage("There are 5,000 Pixel Scrappys: pick a number from 1 to 5000."));
  const d = await dogData(t).catch(() => null);
  if (m) {
    if (!d) return kind === "vs" ? send(200, html, GAME_HTML.replace("<head>", '<head>\n<base href="/">')) : send(503, html, lostPage("This dog's data can't be loaded right now. Please try again in a minute."), "no-store");
    return send(200, html, kind === "vs" ? vsPage(GAME_HTML, d, BASE()) : dogPage(d, BASE()));
  }
  if (!d) return send(503, "text/plain", "try again", "no-store");
  const key = [kind, t, d.lvl, d.w, d.l, d.guests.w, (d.titles[0] || {}).n].join("|");
  let png = CARDS.get(key);
  if (!png) {
    const r = await worker.fetch(new Request("https://local/public/dogimg?t=" + t), env);
    if (!r.ok) return send(503, "text/plain", "try again", "no-store");
    png = cardPng(ROOT, kind, d, Buffer.from(await r.arrayBuffer()));
    CARDS.set(key, png); if (CARDS.size > 100) CARDS.delete(CARDS.keys().next().value);
  }
  return send(200, "image/png", png, "public, max-age=3600");
}

/* Admin dashboard at /admin: player numbers, a table of every player and
   full backups (JSON) / spreadsheets (CSV). Data comes from /api/admin/*,
   which only answers with ?key=ADMIN_KEY — no ADMIN_KEY set, no access. */
const ADMIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Bark Arena — admin</title>
<style>
:root{--ink:#0e1726;--muted:#586780;--line:#d2e0ee;--accent:#0f76c6;--bg:#eef4fa}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,sans-serif;padding:20px}
h1{margin:0 0 4px;font-size:22px}.muted{color:var(--muted)}
.card{background:#fff;border:2px solid var(--ink);border-radius:14px;box-shadow:0 3px 0 var(--ink);padding:14px;margin-top:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.stat b{display:block;font-size:26px}.stat span{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.06em}
.btn{display:inline-block;border:2px solid var(--ink);border-radius:999px;padding:8px 14px;background:var(--accent);color:#fff;font-weight:700;text-decoration:none;box-shadow:0 3px 0 var(--ink);cursor:pointer;font-size:14px}
.btn.ghost{background:#fff;color:var(--ink)}
input{border:2px solid var(--ink);border-radius:999px;padding:8px 12px;font:inherit;min-width:220px}
.wrap{overflow:auto;max-height:70vh}table{border-collapse:collapse;width:100%;font-size:12.5px}
th,td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th{position:sticky;top:0;background:#fff;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);cursor:pointer}
td:first-child,th:first-child{text-align:left;font-family:ui-monospace,monospace}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.wk{margin-top:12px;border-top:1px solid var(--line);padding-top:10px}.wk h3{margin:0 0 4px;font-size:16px}
.wk td,.wk th{text-align:left;white-space:normal}
.mono{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}.ok{color:#177a3c;font-weight:700}
select{border:2px solid var(--ink);border-radius:999px;padding:6px 10px;font:inherit}
.clip{display:grid;grid-template-columns:150px 1fr;gap:14px;align-items:start;padding:12px 0;border-top:1px solid var(--line)}
.clip video{width:150px;aspect-ratio:9/16;border-radius:10px;background:#000}.clip .ci b{font-size:16px}
.clip .btn{font-size:12.5px;padding:6px 10px;box-shadow:0 2px 0 var(--ink)}
@media(max-width:600px){.clip{grid-template-columns:110px 1fr}.clip video{width:110px}}
#modal{position:fixed;inset:0;background:#0e172699;display:grid;place-items:center;padding:16px}
#modal .card{max-width:360px;text-align:center}#modal img{width:240px;height:240px;image-rendering:pixelated}
</style></head><body>
<h1>🐾 Bark Arena — admin</h1><p class="muted" id="sub">Enter the admin key (ADMIN_KEY on Hostinger).</p>
<div class="card row" id="login"><input id="key" type="password" placeholder="ADMIN_KEY" autocomplete="current-password"><button class="btn" id="go">Open</button></div>
<div id="app" hidden>
  <div class="grid" id="stats"></div>
  <div class="card row"><a class="btn" id="dlJson">⬇ Full backup (JSON)</a><a class="btn ghost" id="dlCsv">⬇ Players (CSV)</a>
    <button class="btn ghost" id="reload">↻ Refresh</button><input id="filter" placeholder="Filter wallet / pack…"></div>
  <div class="card"><div class="wrap"><table id="tbl"></table></div></div>
  <div class="card"><h2 style="margin:0;font-size:18px">🏁 Week close — verifiable results &amp; prizes</h2>
    <p class="muted" style="margin:4px 0 0">A finished week is frozen 15 minutes after Monday 00:00 UTC. Anchor its SHA-256 on the XRPL and send the prizes
      (top 3 XP + most active member of the winning pack) from the treasury — every step is a Xaman QR you sign with the issuer wallet.</p>
    <div id="season"><p class="muted">Loading…</p></div></div>
  <div class="card"><h2 style="margin:0;font-size:18px">🎄 Advent Dash — daily &amp; overall prizes</h2>
    <p class="muted" style="margin:4px 0 0">Scrappy Dash, 24 days before Christmas: the best run of each day wins, and after the 24th the overall
      ranking (daily bests added up). A day is frozen 30 min after it ends (UTC). Team wallets are skipped. Send a prize from the treasury
      like the weekly ones — a Xaman QR you sign with the issuer wallet; the winner accepts it in the game.</p>
    <div id="dash"><p class="muted">Loading…</p></div></div>
  <div class="card"><h2 style="margin:0;font-size:18px">📱 Clips for Shorts, TikTok &amp; Reels</h2>
    <p class="muted" style="margin:4px 0 0">Made every morning by the Shorts factory on the VPS. Download a clip, copy its text, post it — then tick where it went.
      Bio / channel links: TikTok <b>scrappyxrp.fun/barkarena/?src=tt</b> · Instagram <b>…?src=ig</b> · YouTube <b>…?src=yt</b>. Pin the "comment" as the first comment.</p>
    <div class="row" style="margin-top:8px"><button class="btn ghost" id="clipsReload">↻ Refresh clips</button></div>
    <div id="clips"><p class="muted">Loading…</p></div></div>
  <div class="card"><h2 style="margin:0;font-size:18px">🛡️ Fair play — this week</h2>
    <p class="muted" style="margin:4px 0 0">The server referees ranked and arena fights. <b>Claimed</b> = what the page posted, <b>verified</b> = what the server saw.
      The ladder never shows more than verified (+60 XP slack). A flag means: look closer — e.g. a page that posted more than it fought, or a rival that loses on purpose too often.</p>
    <div id="fair"><p class="muted">Loading…</p></div></div>
  <div class="card"><h2 style="margin:0;font-size:18px">📈 Reach — where new people come from</h2>
    <p class="muted" style="margin:4px 0 0">Visits of scrappyxrp.fun/barkarena by source (tt TikTok, yt YouTube, ig Instagram, vs challenge links, dog career pages, direct = no tag), how many saw the mint section,
      clicked mint, or went into the game — and the players who signed in after coming from a source.</p>
    <div id="funnel"><p class="muted">Loading…</p></div></div>
  <div class="card"><h2 style="margin:0;font-size:18px">🎟️ Ticket bonus</h2>
    <p class="muted" style="margin:4px 0 0">Extra ranked fights, collected once when the player next opens the game (from the start day on, for 7 days).
      "Scan" lists holders who started since the given week — they lost fights on day one (bug fixed in v31.1: they got 5 instead of 5 + the daily grant).
      Check the list, adjust, then grant.</p>
    <div class="row" style="margin-top:8px"><label class="muted">Started since week <input id="bonusSince" value="2026-09-28" style="min-width:0;width:130px"></label>
      <button class="btn ghost" id="bonusScan">🔍 Scan</button></div>
    <div id="bonus"></div></div>
  <div class="card"><h2 style="margin:0;font-size:18px">💬 Chat</h2>
    <p class="muted" style="margin:4px 0 0">The last 80 messages of the in-game chat. Delete a message, or mute a wallet (it can still read, not write).</p>
    <div class="row" style="margin-top:8px"><button class="btn ghost" id="chatReload">↻ Refresh chat</button></div>
    <div id="chat"><p class="muted">Loading…</p></div></div>
</div>
<div id="modal" hidden><div class="card"><b id="mTitle">Sign in Xaman</b><p class="muted" id="mText" style="margin:6px 0"></p>
  <img id="mQr" alt="Xaman QR"><p><a id="mLink" target="_blank" rel="noopener">Open in Xaman</a></p>
  <p id="mState" class="muted">Waiting for the signature…</p><button class="btn ghost" id="mClose">Close</button></div></div>
<script>
const $ = id => document.getElementById(id);
let KEY = new URLSearchParams(location.search).get("key") || sessionStorage.getItem("ba_admin") || "", DATA = null, SORT = "totalXp", DIR = -1;
const COLS = [["account","Wallet"],["name","Name"],["lastSeen","Last seen"],["pack","Pack"],["scrappysHeld","Scrappys"],["dogs","Dogs played"],["maxBond","Max bond"],
  ["trainerLevel","Trainer"],["rankedFights","Ranked"],["totalWins","Wins"],["totalLosses","Losses"],["totalXp","XP (all weeks)"],
  ["weekWins","Wins wk"],["weekXp","XP wk"],["bestStreak","Best streak"],["arenaRuns","Arenas"],["weeksPlayed","Weeks"],["saveUpdated","Save"]];
const fmt = (k, v) => /lastSeen|saveUpdated/.test(k) ? (v ? v.slice(0,16).replace("T"," ") : "—") : v;
function draw(){
  const f = $("filter").value.toLowerCase();
  const rows = DATA.rows.filter(r => !f || r.account.toLowerCase().includes(f) || String(r.pack).includes(f))
    .sort((a,b) => (a[SORT] > b[SORT] ? 1 : a[SORT] < b[SORT] ? -1 : 0) * DIR);
  $("tbl").innerHTML = "<thead><tr>" + COLS.map(([k,l]) => "<th data-k='"+k+"'>"+l+(SORT===k?(DIR<0?" ▼":" ▲"):"")+"</th>").join("") + "</tr></thead><tbody>" +
    rows.map(r => "<tr>" + COLS.map(([k]) => "<td>" + fmt(k, r[k]) + "</td>").join("") + "</tr>").join("") + "</tbody>";
  $("tbl").querySelectorAll("th").forEach(th => th.onclick = () => { const k = th.dataset.k; DIR = SORT === k ? -DIR : -1; SORT = k; draw(); });
}
async function load(){
  const r = await fetch("/api/admin/export?key=" + encodeURIComponent(KEY), {cache:"no-store"});
  if (!r.ok){ sessionStorage.removeItem("ba_admin"); $("sub").textContent = r.status === 403 ? "Wrong key — or ADMIN_KEY is not set on the server." : "Server error " + r.status; return; }
  DATA = await r.json(); sessionStorage.setItem("ba_admin", KEY);
  history.replaceState(null, "", "/admin");                     // keep the key out of the address bar
  $("login").hidden = true; $("app").hidden = false;
  const S = DATA.summary;
  $("sub").textContent = "Exported " + DATA.exported.slice(0,16).replace("T"," ") + " UTC · week of " + DATA.week;
  $("stats").innerHTML = [["Players total",S.players],["Active today",S.activeToday],["Active 7 days",S.active7d],["Played this week",S.playedThisWeek],["Saves backed up",S.savesStored]]
    .map(([l,v]) => "<div class='card stat'><span>"+l+"</span><b>"+v+"</b></div>").join("");
  $("dlJson").href = "/api/admin/export?download=1&key=" + encodeURIComponent(KEY);
  $("dlCsv").href = "/api/admin/csv?key=" + encodeURIComponent(KEY);
  draw(); season(); chat(); clips(); funnel(); fair();
}
const CK = p => fetch("/api/admin/clips" + p + (p.includes("?") ? "&" : "?") + "key=" + encodeURIComponent(KEY), {cache: "no-store"});
async function clips(){
  const j = await CK("").then(r => r.json()).catch(() => ({clips: []}));
  const L = j.clips || [], f = n => "/api/admin/clips/file?key=" + encodeURIComponent(KEY) + "&name=" + n;
  window.CLIPS = L;
  $("clips").innerHTML = L.length ? L.map((c, i) => "<div class='clip'><video controls preload='none' playsinline poster='" + f(c.name + ".jpg") + "' src='" + f(c.name + ".mp4") + "'></video>" +
    "<div class='ci'><b>" + esc(c.hook) + "</b><div class='muted'>" + esc(c.name) + " · " + esc(c.kind) + " · " + c.seconds + " s · " + c.mb + " MB<br>" + esc(c.line || "") + "</div>" +
    "<div class='row' style='margin-top:6px'><b class='muted' style='min-width:84px'>▶ YouTube</b><a class='btn' href='" + f(c.name + ".mp4") + "&download=1'>⬇ Video</a>" +
    ["yt-title:Title", "yt-desc:Text", "comment:Comment"].map(x => { const [k, l] = x.split(":");
      return "<button class='btn ghost' data-copy='" + i + ":" + k + "'>📋 " + l + "</button>"; }).join("") + "</div>" +
    "<div class='row' style='margin-top:6px'><b class='muted' style='min-width:84px'>♪ TikTok/IG</b>" +
    (c.tt ? "<a class='btn' href='" + f(c.name + "-tt.mp4") + "&download=1'>⬇ Video" + (c.tt.seconds ? " (" + c.tt.seconds + " s)" : "") + "</a>" : "<span class='muted'>same video</span>") +
    ["tiktok:TikTok text", "instagram:Instagram text", "comment-tt:Comment"].map(x => { const [k, l] = x.split(":");
      return "<button class='btn ghost' data-copy='" + i + ":" + k + "'>📋 " + l + "</button>"; }).join("") + "</div>" +
    (c.tt ? "<div class='muted' style='margin-top:4px'>TikTok cut: <b>" + esc(c.tt.hook) + "</b> — no music inside: add a trending sound in the app (quiet), post it there directly.</div>" : "") +
    "<div class='row' style='margin-top:6px'>" + ["youtube", "tiktok", "instagram"].map(pl => "<label class='muted'><input type='checkbox' style='min-width:0' data-posted='" + c.name + ":" + pl + "'" +
      (c.posted && c.posted[pl] ? " checked" : "") + "> " + pl + "</label>").join(" ") +
    " <button class='btn ghost' data-cdelete='" + c.name + "'>🗑</button></div></div></div>").join("")
    : "<p class='muted'>No clips yet — the factory makes the first ones after it is set up on the VPS.</p>";
  $("clips").querySelectorAll("[data-copy]").forEach(b => b.onclick = async () => {
    const [i, k] = b.dataset.copy.split(":"), c = CLIPS[+i];
    const t = k === "yt-title" ? c.youtube.title : k === "yt-desc" ? c.youtube.description : k === "tiktok" ? c.tiktok : k === "instagram" ? c.instagram
      : k === "comment-tt" ? (c.commentTT || c.question || c.comment) : c.comment;
    try { await navigator.clipboard.writeText(t); b.textContent = "✅ Copied"; } catch(e){ prompt("Copy:", t); }
  });
  $("clips").querySelectorAll("[data-posted]").forEach(x => x.onchange = () => { const [name, platform] = x.dataset.posted.split(":");
    fetch("/api/admin/clips/posted?key=" + encodeURIComponent(KEY), {method: "POST", body: JSON.stringify({name, platform, on: x.checked})}); });
  $("clips").querySelectorAll("[data-cdelete]").forEach(b => b.onclick = async () => { if (!confirm("Delete clip " + b.dataset.cdelete + "?")) return;
    await fetch("/api/admin/clips/delete?key=" + encodeURIComponent(KEY), {method: "POST", body: JSON.stringify({name: b.dataset.cdelete})}); clips(); });
}
async function fair(){
  const j = await api("fair").catch(() => null);
  if (!j || !j.players){ $("fair").innerHTML = "<p class='muted'>No data.</p>"; return; }
  if (!j.on){ $("fair").innerHTML = "<p class='muted'>Fair play is switched off (FAIRPLAY=off).</p>"; return; }
  $("fair").innerHTML = j.players.length ? "<table><tr><th>Player</th><th>XP claimed / verified</th><th>Wins claimed / verified</th><th>Fights</th><th>Ghost runs</th><th>Abandoned</th><th>Desync</th><th>Rival throws</th><th>Flag</th></tr>" +
    j.players.map(p => "<tr><td><b>" + esc(p.name) + "</b><br><span class='mono'>" + esc(p.account) + "</span></td><td>" + p.xp + " / " + p.vxp + "</td><td>" + p.wins + " / " + p.vwins +
      "</td><td>" + p.fights + "</td><td>" + p.ghosts + "</td><td>" + p.abandoned + "</td><td>" + p.desync + "</td><td>" + (p.throwRate == null ? "–" : p.throwRate + " %") +
      "</td><td style='white-space:normal'>" + (p.flag ? "⚠️ " + esc(p.flag) + (p.over ? " (posted " + p.over.xp + " XP)" : "") : "✅") + "</td></tr>").join("") + "</table>"
    : "<p class='muted'>Nobody on the board yet this week.</p>";
}
async function funnel(){
  const j = await api("funnel").catch(() => null);
  if (!j || !j.days){ $("funnel").innerHTML = "<p class='muted'>No data.</p>"; return; }
  const EV = [["view", "Visits"], ["mintview", "Saw mint"], ["mint", "Mint clicks"], ["play", "Into the game"], ["demo", "Demo"], ["dogview", "Dog pages"], ["vsview", "Challenge links opened"], ["vsfight", "Guest fights"], ["vsshare", "Links shared"]];
  const tot = {}; for (const d of j.days.slice(0, 7)) for (const [src, r] of Object.entries(d.src)) { tot[src] = tot[src] || {}; for (const [k] of EV) tot[src][k] = (tot[src][k] || 0) + (r[k] || 0); }
  const seen = r => (r.view || 0) + (r.vsview || 0) + (r.dogview || 0), srcs = Object.keys(tot).sort((a, b) => seen(tot[b]) - seen(tot[a]));
  const pl = j.players || {};
  $("funnel").innerHTML = "<h3 style='margin:10px 0 4px;font-size:15px'>Last 7 days</h3>" + (srcs.length ? "<table><tr><th>Source</th>" + EV.map(e => "<th>" + e[1] + "</th>").join("") + "<th>New players</th><th>…holding a Scrappy</th></tr>" +
    srcs.map(s => "<tr><td>" + esc(s) + "</td>" + EV.map(e => "<td>" + (tot[s][e[0]] || 0) + "</td>").join("") + "<td>" + ((pl[s] || {}).players || 0) + "</td><td>" + ((pl[s] || {}).holders || 0) + "</td></tr>").join("") + "</table>"
    : "<p class='muted'>No visits counted yet.</p>") +
    "<h3 style='margin:14px 0 4px;font-size:15px'>Per day</h3><table><tr><th>Day</th><th>Visits by source</th></tr>" +
    j.days.slice(0, 14).map(d => "<tr><td>" + d.day + "</td><td style='text-align:left'>" + Object.entries(d.src).map(([s, r]) => esc(s) + " " + ((r.view || 0) + (r.vsview || 0) + (r.dogview || 0)) + (r.mint ? " (mint " + r.mint + ")" : "")).join(" · ") + "</td></tr>").join("") + "</table>";
}
async function chat(body, path){
  const j = await api(path || "chat", body);
  const muted = new Set(j.mute || []);
  const all = (j.msgs || []).map(m => ({...m, ch: ""}));
  for (const [id, ms] of Object.entries(j.packs || {})) for (const m of ms) all.push({...m, ch: id});
  all.sort((x, y) => x.at - y.at);
  $("chat").innerHTML = all.length ? "<table>" + all.slice(-120).reverse().map(m =>
    "<tr><td class='muted'>" + new Date(m.at).toISOString().slice(5,16).replace("T"," ") + "</td><td>" + (m.sys ? "<i>system</i>" : "<b>" + esc(m.who) + "</b>" + (m.team ? " (team)" : "") + "<br><span class='mono'>" + esc(m.a) + "</span>") +
    "</td><td style='white-space:normal;text-align:left'>" + (m.ch ? "<span class='muted'>[pack " + esc(m.ch) + "]</span> " : "") + esc(m.text) + "</td><td><button class='btn ghost' data-cdel='" + m.id + "' data-cch='" + m.ch + "'>Delete</button>" +
    (m.a ? " <button class='btn ghost' data-cmute='" + m.a + "'>" + (muted.has(m.a) ? "Unmute" : "Mute") + "</button>" : "") + "</td></tr>").join("") + "</table>"
    : "<p class='muted'>No messages yet.</p>";
  $("chat").querySelectorAll("[data-cdel]").forEach(b => b.onclick = () => chat({id: +b.dataset.cdel, ch: b.dataset.cch || undefined}, "chat/del"));
  $("chat").querySelectorAll("[data-cmute]").forEach(b => b.onclick = () => chat({account: b.dataset.cmute, on: b.textContent === "Mute"}, "chat/mute"));
}
/* week close */
let SEASON = null, MPOLL = null;
const api = (p, body) => fetch("/api/admin/" + p + (p.includes("?") ? "&" : "?") + "key=" + encodeURIComponent(KEY),
  body ? {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(body), cache:"no-store"} : {cache:"no-store"}).then(r => r.json());
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const txLink = id => "<a class='mono' target='_blank' rel='noopener' href='https://livenet.xrpl.org/transactions/" + id + "'>" + id.slice(0, 10) + "…</a>";
const PLACE = {"1":"🥇 1st XP","2":"🥈 2nd XP","3":"🥉 3rd XP","pack":"🐾 Winning pack, most active"};
/* Auto-pick: unsent prizes get treasury Scrappys by rarity — the rarest for 1st, then 2nd, 3rd, pack, lender
   shares. The hand-built Legendaries #1–20 only join when the box is ticked. Every pick can be changed. */
const ORDER = p => p === "pack" ? 4 : /^L/.test(p) ? 5 + (+p.slice(1) || 0) / 10 : +p || 9;
const RLAB = n => n.handmade ? "★ Legendary (hand-built)" : (n.rarity || "rarity unknown");
let LEG = sessionStorage.getItem("ba_admin_leg") === "1";
function suggest(){
  const byRare = (a, b) => (b.rank || 0) - (a.rank || 0) || (b.setMatch || 0) - (a.setMatch || 0) || (a.token || 0) - (b.token || 0);
  const pool = (SEASON.treasury || []).filter(n => LEG || !n.handmade).sort(byRare), out = {};
  for (const w of SEASON.weeks) if (!w.open) for (const p of (w.prizes || []).slice().sort((a, b) => ORDER(a.place) - ORDER(b.place)))
    if (p.status !== "offered" && p.status !== "claimed" && pool.length) out[w.week + "|" + p.place] = pool.shift().nftId;
  return out;
}
async function season(){
  SEASON = await api("season");
  dashAdmin();
  const T = (SEASON.treasury || []).slice().sort((a, b) => (b.rank || 0) - (a.rank || 0) || (a.token || 0) - (b.token || 0));
  const SUG = suggest();
  const opts = key => T.map(n => "<option value='" + n.nftId + "'" + (SUG[key] === n.nftId ? " selected" : "") + ">#" + (n.token || "?") + " · " + esc(RLAB(n)) +
    (n.set ? " · set " + esc(n.set) + " " + n.setMatch : "") + "</option>").join("");
  const tiers = {}; for (const n of T) tiers[RLAB(n)] = (tiers[RLAB(n)] || 0) + 1;
  $("season").innerHTML = "<p class='muted'>Treasury (issuer " + esc(SEASON.issuer) + "): <b>" + T.length + "</b> Pixel Scrappys free" +
    (T.length ? " — " + Object.entries(tiers).map(([k, v]) => v + " " + esc(k)).join(" · ") : "") +
    (SEASON.reserved ? " · <b>" + SEASON.reserved + " kept for the Advent calendar</b> (not offered here)" : "") +
    (SEASON.treasuryError ? " — ledger error: " + esc(SEASON.treasuryError) : "") + (SEASON.xaman ? "" : " · <b>XUMM keys missing</b>") + "</p>" +
    "<p class='muted'>🎲 Prizes are pre-picked by rarity: the rarest free Scrappy for 1st, the next for 2nd, 3rd and the pack prize. Change any pick in its list. " +
    "<label><input type='checkbox' id='legOk'" + (LEG ? " checked" : "") + " style='min-width:0'> include the hand-built Legendaries #1–20</label></p>" +
    (SEASON.weeks.some(w => !w.open && w.players) ? "" : "<p class='muted'>No finished week with players yet.</p>") +
    SEASON.weeks.filter(w => w.open || w.players).map(w => w.open ? "<div class='wk'><h3>Week of " + w.week + "</h3><p class='muted'>Still running — closes 15 min after it ends.</p></div>" :
      "<div class='wk'><h3>Week of " + w.week + " · " + w.players + " players</h3>" +
      "<div class='mono'>sha256 " + w.sha256 + "</div>" +
      "<p>" + (w.anchor ? "<span class='ok'>⚓ Anchored</span> " + txLink(w.anchor.txid) : "<button class='btn' data-anchor='" + w.week + "'>⚓ Anchor on the XRPL (Xaman)</button>") +
      " <a class='muted' target='_blank' href='/api/public/results?week=" + w.week + "'>public results</a></p>" +
      (w.prizes.length ? "<table><tr><th>Prize</th><th>Winner</th><th>Status</th><th></th></tr>" + w.prizes.map(p =>
        "<tr><td>" + (PLACE[p.place] || "🤝 Lender share (" + PLACE[p.lenderOf] + (p.dog ? ", dog #" + p.dog : "") + ")") + (p.pack ? " (" + esc(p.pack) + ")" : "") + "</td><td>" + esc(p.name) + "<br><span class='mono'>" + esc(p.account) + "</span></td><td>" +
        (p.status === "claimed" ? "<span class='ok'>✅ claimed #" + p.token + "</span>" : p.status === "offered" ? "🎁 offered #" + p.token + " " + (p.offerTx ? txLink(p.offerTx) : "") + "<br><span class='muted'>waiting for the winner</span>" : "—") +
        "</td><td>" + (p.status === "offered" || p.status === "claimed" ? "" : T.length ? "<select data-nft='" + w.week + "|" + p.place + "'>" + opts(w.week + "|" + p.place) + "</select> <button class='btn' data-prize='" + w.week + "|" + p.place + "'>🎁 Send (Xaman)</button>" : "<span class='muted'>treasury empty</span>") +
        "</td></tr>").join("") + "</table>" +
        (T.length && w.prizes.filter(p => p.status !== "offered" && p.status !== "claimed").length > 1 ? "<p><button class='btn' data-sendall='" + w.week + "'>🎁 Send all, one QR after another</button></p>" : "")
        : "<p class='muted'>No prize winners (nobody earned XP).</p>") + "</div>").join("");
  const lg = $("legOk"); if (lg) lg.onchange = () => { LEG = lg.checked; sessionStorage.setItem("ba_admin_leg", LEG ? "1" : "0"); season(); };
  $("season").querySelectorAll("[data-sendall]").forEach(b => b.onclick = () => {
    const week = b.dataset.sendall, rows = [...$("season").querySelectorAll("select[data-nft^='" + week + "|']")]
      .map(sel => ({place: sel.dataset.nft.split("|")[1], nftId: sel.value, tok: sel.options[sel.selectedIndex].text}))
      .sort((a, b) => ORDER(a.place) - ORDER(b.place));
    if (new Set(rows.map(r => r.nftId)).size !== rows.length) { alert("Two prizes have the same Scrappy picked — change one first."); return; }
    if (!confirm("Send " + rows.length + " prizes for the week of " + week + "?\\n\\n" + rows.map(r => (PLACE[r.place] || r.place) + ": " + r.tok).join("\\n") + "\\n\\nYou sign each one in Xaman, one after another.")) return;
    const next = i => { if (i >= rows.length) return season();
      const r = rows[i];
      sign(api("prize", {week, place: r.place, nftId: r.nftId}), "Prize " + (i + 1) + " of " + rows.length + ": " + r.tok,
        "Sign the free sell offer (Amount 0) for " + (PLACE[r.place] || r.place) + " — only the winner can accept it.",
        st => { if (st === "signed") setTimeout(() => next(i + 1), 1200); });
    };
    next(0);
  });
  $("season").querySelectorAll("[data-anchor]").forEach(b => b.onclick = () => sign(api("anchor", {week: b.dataset.anchor}), "Anchor week " + b.dataset.anchor, "Sign the AccountSet with the memo — no XRP is sent."));
  $("season").querySelectorAll("[data-prize]").forEach(b => b.onclick = () => {
    const [week, place] = b.dataset.prize.split("|"), sel = $("season").querySelector("[data-nft='" + b.dataset.prize + "']");
    const tok = sel.options[sel.selectedIndex].text;
    if (!confirm("Offer Pixel Scrappy " + tok + " as the " + PLACE[place] + " prize for the week of " + week + "?")) return;
    sign(api("prize", {week, place, nftId: sel.value}), "Prize " + tok, "Sign the free sell offer (Amount 0) — only the winner can accept it.");
  });
}
let ONDONE = null;
/* Advent Dash prizes: frozen days with their winners, a treasury pick and a Send button per prize */
async function dashAdmin(){
  const j = await api("dash").catch(() => null);
  if (!j || !j.advent){ $("dash").innerHTML = "<p class='muted'>No data.</p>"; return; }
  const A = j.advent, T = (j.treasury || []).slice().sort((a, b) => (b.rank || 0) - (a.rank || 0) || (a.token || 0) - (b.token || 0));
  const PL = j.plan || {}, byId = Object.fromEntries(T.map(n => [n.nftId, n]));
  // pre-pick: the overall places get a piece of the rarity they're promised (Epic, Rare, …), the daily winners the
  // most common piece left — every pick can be changed
  const used = new Set(), byRank = (a, b) => (a.rank || 0) - (b.rank || 0) || (a.token || 0) - (b.token || 0);
  for (const x of Object.values(PL)) if (!x.sent) used.add(x.nftId);   // planned pieces belong to their day
  const pickFor = (w, key) => { const pk = key && (key.indexOf("dash-grand-") === 0 ? "grand-" + w.place : w.place === "1" ? key : null);
    if (pk && PL[pk] && byId[PL[pk].nftId]) return PL[pk].nftId;
    const free = T.filter(n => !used.has(n.nftId) && !n.handmade);
    const n = w.want ? free.find(x => (x.rarity || "").toLowerCase() === w.want.toLowerCase()) : free.slice().sort(byRank)[0];
    if (n) used.add(n.nftId); return n ? n.nftId : null; };
  const opts = (sel, w) => T.slice().sort((a, b) => (w && w.want ? ((b.rarity || "").toLowerCase() === w.want.toLowerCase()) - ((a.rarity || "").toLowerCase() === w.want.toLowerCase()) : 0))
    .map(n => "<option value='" + n.nftId + "'" + (n.nftId === sel ? " selected" : "") + ">#" + (n.token || "?") + " · " + esc(RLAB(n)) + "</option>").join("");
  const rows = j.results.slice().reverse();
  // the treasury check: what the event needs against what the issuer wallet holds (free, not hand-built Legendaries)
  const need = Object.assign({}, j.needGrand), have = j.have || {}, nFree = Object.values(have).reduce((a, b) => a + b, 0);
  const lack = Object.entries(need).filter(([r, n]) => (have[r] || 0) < n);
  const enough = nFree >= j.needDays + A.grandPlaces;
  const check = "<div class='wk'><h3>🔎 Treasury check (live from the issuer wallet)</h3>" +
    (j.treasuryError ? "<p><b>Ledger error:</b> " + esc(j.treasuryError) + "</p>" :
    "<p>Free Pixel Scrappys: <b>" + nFree + "</b> — " + (Object.entries(have).map(([r, n]) => n + " " + esc(r)).join(" · ") || "none") + "</p>" +
    "<p>Needed: <b>" + (j.needDays + A.grandPlaces) + "</b> (" + j.needDays + " daily winners + " + A.grandPlaces + " overall: " + Object.entries(need).map(([r, n]) => n + " " + esc(r)).join(", ") + ")</p>" +
    "<p>" + (lack.length ? "⚠️ Missing for the overall prizes: " + lack.map(([r, n]) => (n - (have[r] || 0)) + " " + esc(r)).join(", ") + ". "
      : "<span class='ok'>✅ The overall prizes are covered.</span> ") + (enough ? "<span class='ok'>✅ Enough pieces for all 24 days.</span>" : "⚠️ " + (j.needDays + A.grandPlaces - nFree) + " more pieces needed for every day to have a prize.") + "</p>") + "</div>";
  const keys = Array.from({length: 24}, (_, k) => "dash-" + new Date(Date.parse(A.from + "T12:00:00Z") + k * 864e5).toISOString().slice(0, 10)).concat(A.grand.map((_, i) => "grand-" + (i + 1)));
  const popt = (k) => "<option value=''>— none —</option>" + T.filter(n => !n.handmade).map(n => "<option value='" + n.nftId + "'" + (PL[k] && PL[k].nftId === n.nftId ? " selected" : "") + ">#" + (n.token || "?") + " · " + esc(n.rarity || "?") + "</option>").join("");
  const plan = "<div class='wk'><h3>🎁 Prize plan — what each day shows in the calendar</h3>" +
    "<p class='muted'>Pick the Scrappy each day's winner gets (shown in the game and on the website), and one per overall place. " +
    "“Auto-plan” fills it from the treasury: overall places get their rarity, the days the rest, most common first. Sent prizes stay fixed.</p>" +
    "<p><button class='btn' id='planAuto'>✨ Auto-plan</button> <button class='btn ghost' id='planSave'>💾 Save plan</button> <span id='planMsg' class='muted'></span></p>" +
    "<table><tr><th>Prize for</th><th>Scrappy</th></tr>" + keys.map((k, i) => "<tr><td>" + (i < 24 ? "Day " + (i + 1) + " · " + k.slice(5) : "🎄 Overall " + k.slice(6) + " (" + esc(A.grand[i - 24]) + ")") + "</td><td>" +
      (PL[k] && PL[k].sent ? "#" + PL[k].token + " · " + esc(PL[k].rarity || "") + " <span class='ok'>sent</span>" : "<select data-plan='" + k + "'>" + popt(k) + "</select>") + "</td></tr>").join("") + "</table></div>";
  $("dash").innerHTML = check + plan + "<p class='muted'>Season " + A.from + " – " + A.to + " · " + (A.on ? "day <b>" + A.n + "</b> of 24" : A.done ? "finished" : "starts in " + (1 - A.n) + " days") +
    " · daily prize: " + esc(A.dayPrize) + " (top " + A.dayPlaces + ") · overall top " + A.grandPlaces + ": " + A.grand.map((g, i) => (i + 1) + ". " + esc(g)).join(", ") + (j.xaman ? "" : " · <b>XUMM keys missing</b>") + "</p>" +
    (rows.length ? "<table><tr><th>Day</th><th>Place</th><th>Winner</th><th>Score</th><th>Status</th><th></th></tr>" + rows.map(r => {
      const title = r.grand ? "🎄 Overall" : "Day " + r.day;
      if (r.open) return "<tr><td>" + title + "</td><td colspan='5' class='muted' style='text-align:left'>running — leading: " +
        (r.lead.length ? r.lead.map(x => esc(x.name) + " " + x.score).join(" · ") : "nobody yet") + "</td></tr>";
      if (!r.winners.length) return "<tr><td>" + title + "</td><td colspan='5' class='muted'>no eligible runs</td></tr>";
      return r.winners.map(w => { const done = w.status === "offered" || w.status === "claimed", sel = done ? null : pickFor(w, r.key);
        const miss = w.want && !done && !T.some(n => (n.rarity || "").toLowerCase() === w.want.toLowerCase());
        return "<tr><td>" + title + "</td><td>" + w.place + (w.want ? "<br><b>" + esc(w.want) + "</b>" : "") + (miss ? "<br><span class='muted'>no " + esc(w.want) + " in the treasury</span>" : "") + "</td><td>" + esc(w.name) + "<br><span class='mono'>" + esc(w.account) + "</span></td><td>" + w.score + "</td><td>" +
        (w.status === "claimed" ? "<span class='ok'>✅ claimed #" + w.token + "</span>" : w.status === "offered" ? "🎁 offered #" + w.token + " " + (w.offerTx ? txLink(w.offerTx) : "") : "—") + "</td><td>" +
        (done ? "" : T.length ? "<select data-dnft='" + r.key + "|" + w.place + "'>" + opts(sel, w) + "</select> <button class='btn' data-dprize='" + r.key + "|" + w.place + "'>🎁 Send (Xaman)</button>" : "<span class='muted'>treasury empty</span>") +
        "</td></tr>"; }).join("");
    }).join("") + "</table>" : "<p class='muted'>The season hasn't started yet.</p>");
  $("planAuto").onclick = async () => { $("planMsg").textContent = "planning…"; const r = await api("dash/plan", {auto: true}); $("planMsg").textContent = r.ok ? "planned ✓" : (r.error || "error"); dashAdmin(); };
  $("planSave").onclick = async () => { const plan = {}; $("dash").querySelectorAll("[data-plan]").forEach(s => { if (s.value) plan[s.dataset.plan] = s.value; });
    const r = await api("dash/plan", {plan}); $("planMsg").textContent = r.ok ? "saved ✓" : (r.error === "duplicate" ? "the same Scrappy is picked twice (" + r.key + ")" : r.error || "error"); if (r.ok) dashAdmin(); };
  $("dash").querySelectorAll("[data-dprize]").forEach(b => b.onclick = () => {
    const [key, place] = b.dataset.dprize.split("|"), sel = $("dash").querySelector("[data-dnft='" + b.dataset.dprize + "']");
    const tok = sel.options[sel.selectedIndex].text;
    if (!confirm("Offer Pixel Scrappy " + tok + " to the winner (" + key + ", place " + place + ")?")) return;
    sign(api("dash/prize", {key, place, nftId: sel.value}), "Advent Dash prize: " + tok, "Sign the free sell offer (Amount 0) — only the winner can accept it.");
  });
}
async function sign(req, title, text, onDone){
  const j = await req;
  if (!j.uuid){ alert(j.error === "advent_reserved" ? "This Scrappy is planned for the Advent calendar (" + j.plan + ") — pick another one, or change the Advent plan first."
    : "Could not create the Xaman request: " + (j.error || "error")); season(); return; }
  ONDONE = onDone || null;
  $("mTitle").textContent = title; $("mText").textContent = text; $("mQr").src = j.qr; $("mLink").href = j.deeplink;
  $("mState").textContent = "Waiting for the signature…"; $("modal").hidden = false;
  clearInterval(MPOLL);
  MPOLL = setInterval(async () => {
    const s = await api("xaman?uuid=" + j.uuid).catch(() => ({}));
    if (s.state === "pending" || !s.state) return;
    clearInterval(MPOLL);
    $("mState").innerHTML = s.state === "signed" ? "<span class='ok'>✅ Signed and submitted</span> " + (s.txid ? txLink(s.txid) : "") : "❌ " + s.state + (s.result ? " (" + s.result + ")" : "");
    const cb = ONDONE; ONDONE = null;
    if (cb) cb(s.state); else season();
  }, 2500);
}
$("mClose").onclick = () => { clearInterval(MPOLL); ONDONE = null; $("modal").hidden = true; season(); };
$("go").onclick = () => { KEY = $("key").value.trim(); load(); };
$("key").onkeydown = e => { if (e.key === "Enter") $("go").click(); };
async function bonusScan(){
  const j = await api("tickets/scan?since=" + encodeURIComponent($("bonusSince").value.trim()));
  const L = j.players || [], tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  $("bonus").innerHTML = L.length ? "<table><tr><th></th><th>Player</th><th>Scrappys</th><th>First week</th><th>Last seen</th><th>Fights</th><th>Status</th></tr>" + L.map((p, i) =>
    "<tr><td><input type='checkbox' data-bi='" + i + "' style='min-width:0'" + (p.bonus ? "" : " checked") + "></td><td style='text-align:left'>" + esc(p.name) + "<br><span class='mono'>" + esc(p.account) + "</span></td><td>" + p.held +
    "</td><td>" + (p.firstWeek || "—") + "</td><td>" + esc(p.lastSeen) + "</td><td><input data-bn='" + i + "' value='" + p.missed + "' style='min-width:0;width:54px'></td><td>" +
    (p.bonus ? (p.bonus.claimed ? "✅ collected" : "⏳ waiting (from " + p.bonus.from + ")") : "—") + "</td></tr>").join("") + "</table>" +
    "<div class='row' style='margin-top:10px'><label class='muted'>From <input id='bonusFrom' value='" + tomorrow + "' style='min-width:0;width:130px'></label>" +
    "<button class='btn' id='bonusGrant'>🎟️ Grant to the ticked players</button></div>"
    : "<p class='muted'>Nobody found for that week.</p>";
  window.BONUS = L;
  const g = $("bonusGrant"); if (g) g.onclick = async () => {
    const grants = [...$("bonus").querySelectorAll("[data-bi]")].filter(x => x.checked).map(x => ({account: BONUS[+x.dataset.bi].account, n: +$("bonus").querySelector("[data-bn='" + x.dataset.bi + "']").value || 0}));
    if (!grants.length) return;
    if (!confirm("Grant bonus fights to " + grants.length + " players, from " + $("bonusFrom").value + "?")) return;
    const r = await api("tickets/grant", {grants, from: $("bonusFrom").value.trim()});
    alert("Granted to " + r.granted + " players — they collect it when they open the game from " + r.from + " on.");
    bonusScan();
  };
}
$("bonusScan").onclick = bonusScan;
$("reload").onclick = load; $("chatReload").onclick = () => chat(); $("clipsReload").onclick = () => clips(); $("filter").oninput = () => DATA && draw();
if (KEY) load();
</script></body></html>`;

/* Private beta: with ACCESS_KEY set, the game (page and API) only opens for
   people who came in once through https://game…/?key=ACCESS_KEY — that visit
   leaves a cookie for a year. Without ACCESS_KEY the game is public. */
const ACCESS_KEY = process.env.ACCESS_KEY || "";
const ACCESS_COOKIE = "ba_access";
const accessToken = ACCESS_KEY ? crypto.createHmac("sha256", ACCESS_KEY).update("bark-arena-access").digest("hex").slice(0, 32) : "";
function hasAccess(req) {
  if (!ACCESS_KEY) return true;
  const c = String(req.headers.cookie || "").split(/;\s*/).find(x => x.startsWith(ACCESS_COOKIE + "="));
  return !!c && c.slice(ACCESS_COOKIE.length + 1) === accessToken;
}
const SOON = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Bark Arena — coming soon</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:linear-gradient(180deg,#bfe3fc,#eef4fa);font:16px/1.5 system-ui,sans-serif;color:#0e1726;text-align:center;padding:24px}
h1{font:900 clamp(32px,8vw,64px)/1 system-ui,sans-serif;color:#1b8ce3;letter-spacing:.04em;margin:0 0 12px;text-shadow:3px 3px 0 #0a4f8f}
a{color:#0f76c6;font-weight:700}</style></head>
<body><div><h1>BARK ARENA</h1><p>The Pixel Scrappy game is in private beta.<br>It opens to everyone soon.</p>
<p><a href="https://scrappyxrp.fun/pixelscrappy/">← Pixel Scrappy</a></p></div></body></html>`;

/* ---- Shorts clips: the factory on the VPS (public/kit/factory.mjs) uploads each finished MP4 with its
   captions; /admin lists them to watch, download and copy the texts. Kept 30 days. ADMIN_KEY only. ---- */
const CLIPS_DIR = path.join(DATA_DIR, "clips");
fs.mkdirSync(CLIPS_DIR, { recursive: true });
const CLIP_NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9-]{1,40}\.(mp4|json|jpg)$/;
const CLIP_TYPE = { mp4: "video/mp4", json: "application/json", jpg: "image/jpeg" };
function adminKeyOk(k) {
  const a = process.env.ADMIN_KEY || "";
  return !!a && typeof k === "string" && k.length === a.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(a));
}
function clipsList() {
  const cut = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10), out = [];
  for (const f of fs.readdirSync(CLIPS_DIR)) {
    if (!CLIP_NAME.test(f)) continue;
    if (f.slice(0, 10) < cut) { try { fs.unlinkSync(path.join(CLIPS_DIR, f)); } catch {} continue; }
    if (!f.endsWith(".json")) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(CLIPS_DIR, f), "utf8")), base = f.slice(0, -5);
      if (fs.existsSync(path.join(CLIPS_DIR, base + ".mp4"))) out.push({ ...j, name: base, mb: +(fs.statSync(path.join(CLIPS_DIR, base + ".mp4")).size / 1048576).toFixed(1) });
    } catch {}
  }
  return out.sort((a, b) => (a.name < b.name ? 1 : -1));
}
/* The factory's clip of the day goes to Discord as a video (DISCORD_WEBHOOK): the first clip that is complete
   (its .json arrives last) each day, up to DISCORD_CLIPS a day (default 1). The YouTube cut if it fits Discord's
   upload limit, else the shorter TikTok cut, else text only. */
async function discordClip(tag) {
  const hook = process.env.DISCORD_WEBHOOK_FIGHTS || process.env.DISCORD_WEBHOOK || "";      // #fights
  if (!/^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\//.test(hook)) return;
  const stateF = path.join(CLIPS_DIR, ".discord.json"), day = tag.slice(0, 10), max = Math.max(0, +(process.env.DISCORD_CLIPS ?? 1));
  let st = {}; try { st = JSON.parse(fs.readFileSync(stateF, "utf8")); } catch {}
  st[day] = st[day] || [];
  if (st[day].includes(tag) || st[day].length >= max) return;
  st[day].push(tag);
  for (const k of Object.keys(st)) if (k < new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10)) delete st[k];
  fs.writeFileSync(stateF, JSON.stringify(st));
  let meta = {}; try { meta = JSON.parse(fs.readFileSync(path.join(CLIPS_DIR, tag + ".json"), "utf8")); } catch {}
  const LIMIT = 9.5 * 1048576;
  const file = [tag + ".mp4", tag + "-tt.mp4"].map(f => path.join(CLIPS_DIR, f)).find(f => fs.existsSync(f) && fs.statSync(f).size <= LIMIT);
  const text = [`🎬 **Fight of the day:** ${meta.hook || "a real Bark Arena fight"}`, meta.line || "",
    meta.question ? "💬 " + meta.question : "", `🐾 Play free: https://scrappyxrp.fun/barkarena/?src=dc`].filter(Boolean).join("\n").slice(0, 1900);
  const fd = new FormData();
  fd.append("payload_json", JSON.stringify({ username: "Bark Arena", content: text, allowed_mentions: { parse: [] } }));
  if (file) fd.append("files[0]", new Blob([fs.readFileSync(file)], { type: "video/mp4" }), "bark-arena-" + path.basename(file));
  await fetch(hook, { method: "POST", body: fd }).catch(() => {});
}
async function clipsRoute(req, res, url) {
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };
  if (!adminKeyOk(url.searchParams.get("key"))) return send(403, { error: "forbidden" });
  const p = url.pathname.slice("/api/admin/clips".length), name = url.searchParams.get("name") || "";
  if (p === "" && req.method === "GET") return send(200, { clips: clipsList() });
  if (p === "/upload" && (req.method === "PUT" || req.method === "POST")) {
    if (!CLIP_NAME.test(name)) return send(400, { error: "bad_name" });
    const tmp = path.join(CLIPS_DIR, "." + name + ".part"), out = fs.createWriteStream(tmp);
    let n = 0, tooBig = false;
    out.on("error", () => {});
    await new Promise(ok => {
      let done = false; const fin = () => { if (!done) { done = true; out.end(ok); } };
      req.on("data", c => { n += c.length; if (n > 150 * 1048576) { tooBig = true; req.destroy(); } else out.write(c); });
      req.on("end", fin); req.on("error", fin); req.on("close", fin);
    });
    if (tooBig || !n) { try { fs.unlinkSync(tmp); } catch {} return send(413, { error: "too_large_or_empty" }); }
    fs.renameSync(tmp, path.join(CLIPS_DIR, name));
    if (/^\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.json$/.test(name) && !/-tt\.json$/.test(name)) discordClip(name.slice(0, -5)).catch(() => {});
    return send(200, { ok: true, bytes: n });
  }
  if (p === "/file" && req.method === "GET") {
    if (!CLIP_NAME.test(name) || !fs.existsSync(path.join(CLIPS_DIR, name))) return send(404, { error: "not_found" });
    const f = path.join(CLIPS_DIR, name), size = fs.statSync(f).size, type = CLIP_TYPE[name.split(".").pop()];
    const head = { "content-type": type, "accept-ranges": "bytes", "cache-control": "private, max-age=3600" };
    if (url.searchParams.has("download")) head["content-disposition"] = `attachment; filename="bark-arena-${name}"`;
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    if (m) {
      const a = m[1] ? +m[1] : size - +m[2], b = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
      if (!(a >= 0 && a <= b)) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { ...head, "content-range": `bytes ${a}-${b}/${size}`, "content-length": b - a + 1 });
      return fs.createReadStream(f, { start: a, end: b }).pipe(res);
    }
    res.writeHead(200, { ...head, "content-length": size });
    return fs.createReadStream(f).pipe(res);
  }
  if ((p === "/posted" || p === "/delete") && req.method === "POST") {
    let b = {}; try { b = JSON.parse(String(await readBody(req))); } catch {}
    const base = String(b.name || ""), jf = path.join(CLIPS_DIR, base + ".json");
    if (!CLIP_NAME.test(base + ".json") || !fs.existsSync(jf)) return send(404, { error: "not_found" });
    if (p === "/delete") { for (const x of ["mp4", "json", "jpg", "tt.mp4", "tt.jpg"]) { try { fs.unlinkSync(path.join(CLIPS_DIR, base + (x.startsWith("tt") ? "-" : ".") + x)); } catch {} } return send(200, { ok: true }); }
    const j = JSON.parse(fs.readFileSync(jf, "utf8")); j.posted = j.posted || {};
    if (["youtube", "tiktok", "instagram"].includes(b.platform)) j.posted[b.platform] = b.on ? Date.now() : null;
    fs.writeFileSync(jf, JSON.stringify(j, null, 1));
    return send(200, { ok: true, posted: j.posted });
  }
  return send(404, { error: "not_found" });
}
const KIT = { "/kit/shorts.sh": "text/plain; charset=utf-8", "/kit/factory.mjs": "text/plain; charset=utf-8" };

function readBody(req) {
  return new Promise((ok, fail) => {
    const chunks = []; let n = 0;
    req.on("data", c => { n += c.length; if (n > 64 * 1024) { req.destroy(); fail(new Error("too large")); } else chunks.push(c); });
    req.on("end", () => ok(Buffer.concat(chunks))); req.on("error", fail);
  });
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://local");
    if (ACCESS_KEY && url.searchParams.get("key") === ACCESS_KEY) {
      res.writeHead(302, {"set-cookie": `${ACCESS_COOKIE}=${accessToken}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`, location: "/"});
      res.end(); return;
    }
    // the public leaderboard stays readable for the website during the private beta
    if (url.pathname === "/admin") {                              // own ADMIN_KEY, not the beta gate
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" });
      res.end(ADMIN_PAGE); return;
    }
    if (!hasAccess(req) && !url.pathname.startsWith("/api/public/") && !url.pathname.startsWith("/api/admin/")) {
      const api = url.pathname === "/api" || url.pathname.startsWith("/api/");
      res.writeHead(api ? 403 : 200, {"content-type": api ? "application/json" : "text/html; charset=utf-8", "cache-control": "no-store"});
      res.end(api ? JSON.stringify({error: "private_beta"}) : SOON); return;
    }
    if (url.pathname.startsWith("/api/admin/clips")) { await clipsRoute(req, res, url); return; }
    if (KIT[url.pathname]) {                                       // the Shorts factory installer for the VPS
      try { const b = fs.readFileSync(path.join(ROOT, "public", url.pathname)); res.writeHead(200, { "content-type": KIT[url.pathname], "cache-control": "no-cache" }); res.end(b); }
      catch { res.writeHead(404); res.end(); }
      return;
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      const headers = {};
      for (const h of ["authorization", "content-type", "origin"]) if (req.headers[h]) headers[h] = req.headers[h];
      headers["x-forwarded-for"] = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "");   // rate limits per address
      const body = ["GET", "HEAD", "OPTIONS"].includes(req.method) ? undefined : await readBody(req);
      const r = await worker.fetch(new Request("https://local" + (url.pathname.slice(4) || "/") + url.search,
        { method: req.method, headers, body }), env);
      const out = {}; r.headers.forEach((v, k) => { out[k] = v; });
      res.writeHead(r.status, out);
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }
    if (url.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    if (/^\/(dog|vs|card)(\/|$)/.test(url.pathname) && await dogRoute(res, url)) return;
    if (ART[url.pathname]) {
      res.writeHead(200, {"content-type": url.pathname.endsWith(".webp") ? "image/webp" : "image/png", "cache-control": "public, max-age=86400"});
      res.end(ART[url.pathname]); return;
    }
    if (url.pathname.startsWith("/art/")) { res.writeHead(404); res.end(); return; }
    if (url.pathname === "/wc.js" && WC_JS) {
      res.writeHead(200, {"content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400"});
      res.end(WC_JS); return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    res.end(GAME);
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(e.message || e) }));
  }
}).listen(process.env.PORT || 3000, () => {
  console.log(`Bark Arena läuft auf Port ${process.env.PORT || 3000} · Daten in ${DATA_DIR}`);
  const miss = ["ISSUER", "XUMM_API_KEY", "XUMM_API_SECRET"].filter(k => !process.env[k]);
  if (miss.length) console.log("FEHLENDE Umgebungsvariablen: " + miss.join(", "));
});
