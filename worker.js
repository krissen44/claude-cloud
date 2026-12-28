/**
 * Bark Arena — Server (Cloudflare Worker + D1 + KV)
 *
 * Was er macht:
 *   - Xaman-Login (SignIn-Payload: keine Transaktion, keine Gebühr)
 *   - liest vom Ledger, welche Pixel Scrappys eine Wallet hält
 *   - holt Metadaten und Bilder der NFTs (IPFS oder https) für das Spiel
 *   - echte Wochen-Rangliste zwischen allen Testern
 *   - /check: Selbstprüfung für die Einrichtung
 *
 * Geheimnisse (wrangler secret put):  XUMM_API_KEY, XUMM_API_SECRET, SESSION_SECRET
 * Variablen (wrangler.toml):          ISSUER, TAXON, ORIGIN, IPFS_GATEWAY, META_HOSTS
 */

import { verify as verifySig, deriveAddress } from "ripple-keypairs";
import { encodeForSigning, decode as decodeTx } from "ripple-binary-codec";

const XUMM = "https://xumm.app/api/v1/platform";
const XRPL_NODES = ["https://xrplcluster.com", "https://s1.ripple.com:51234", "https://s2.ripple.com:51234"];
const IPFS_FALLBACKS = ["https://ipfs.io/ipfs/", "https://gateway.pinata.cloud/ipfs/", "https://dweb.link/ipfs/", "https://w3s.link/ipfs/"];
const FETCH_TIMEOUT = 12000;                // ms; a hanging gateway must not stall the kennel
const SESSION_TTL = 60 * 60 * 24 * 7;       // 7 Tage angemeldet bleiben
const OWNERSHIP_TTL = 60 * 5;               // Besitz alle 5 Minuten neu vom Ledger
const META_TTL = 60 * 60 * 24;              // Metadaten 1 Tag cachen

/* ------------------------------------------------------------------ helpers */
const enc = new TextEncoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const hex2str = (h) => new TextDecoder().decode(new Uint8Array((h || "").match(/../g)?.map(b => parseInt(b, 16)) || []));
const shortAcct = (a) => a ? a.slice(0, 5) + "…" + a.slice(-4) : "?";
const fetchT = (url, opt = {}) => fetch(url, {...opt, signal: AbortSignal.timeout(FETCH_TIMEOUT)});

/* An IPFS URL on the configured gateway → the same path on every fallback gateway. */
function ipfsAlternatives(url, env) {
  const gw = (env.IPFS_GATEWAY || "https://ipfs.io/ipfs/").replace(/\/?$/, "/");
  if (!url.startsWith(gw)) return [url];
  const rest = url.slice(gw.length);
  return [...new Set([gw, ...IPFS_FALLBACKS])].map(g => g + rest);
}
/* Ask every gateway at once and take the first good answer; the others are
   cancelled. A dead or rate-limited gateway then costs nothing, and the whole
   lookup is over after FETCH_TIMEOUT at most. */
async function fetchAny(urls, opt) {
  const ctl = urls.map(() => new AbortController());
  const timer = setTimeout(() => ctl.forEach(c => c.abort(new DOMException("timeout", "TimeoutError"))), FETCH_TIMEOUT);
  const tries = urls.map((u, i) => fetch(u, {...opt, signal: ctl[i].signal})
    .then(r => { if (!r.ok) throw new Error("http_" + r.status); return [r, i]; })
    .catch(e => { throw new Error(e.name === "TimeoutError" ? "timeout" : e.name === "AbortError" ? "aborted" : String(e.message || e)); }));
  try {
    const [r, win] = await Promise.any(tries);
    ctl.forEach((c, i) => { if (i !== win) c.abort(); });
    return r;
  } catch (e) {
    throw (e.errors || []).find(x => x.message.startsWith("http_")) || (e.errors || [])[0] || e;
  } finally { clearTimeout(timer); }
}
/* TAXON empty or "*" → every taxon from ISSUER counts. */
const isScrappy = (env, n) => n.Issuer === env.ISSUER && (env.TAXON === "" || env.TAXON === "*" || String(n.NFTokenTaxon) === env.TAXON);

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), {name:"HMAC", hash:"SHA-256"}, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function mintSession(env, account) {
  const body = b64url(enc.encode(JSON.stringify({a: account, exp: Math.floor(Date.now()/1000) + SESSION_TTL})));
  return `${body}.${await hmac(env.SESSION_SECRET, body)}`;
}
async function readSession(env, token) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  if (sig !== await hmac(env.SESSION_SECRET, body)) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g,"+").replace(/_/g,"/")), c => c.charCodeAt(0))));
    return p.exp >= Math.floor(Date.now()/1000) ? p.a : null;
  } catch { return null; }
}
function weekOf(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
}

/* URIs from the ledger or from metadata → a fetchable https URL, or null. */
function resolveUrl(u, env, base) {
  if (!u) return null;
  u = String(u).trim();
  const gw = (env.IPFS_GATEWAY || "https://ipfs.io/ipfs/").replace(/\/?$/, "/");
  if (u.startsWith("ipfs://")) return gw + u.slice(7).replace(/^ipfs\//, "");
  if (/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,})(\/.*)?$/.test(u)) return gw + u;
  if (/^https:\/\//i.test(u)) return u;
  if (base && !/^[a-z]+:/i.test(u)) {
    // relative image next to its metadata; xrp.cafe uploads keep images/ beside metadata/
    let abs = new URL(u, base).toString();
    if (/\/metadata\//.test(base)) abs = abs.replace("/metadata/", "/images/");
    return abs;
  }
  return null;
}
function hostAllowed(url, env) {
  try {
    const h = new URL(url).host;
    const gw = new URL(env.IPFS_GATEWAY || "https://ipfs.io/ipfs/").host;
    if (h === gw || IPFS_FALLBACKS.some(g => new URL(g).host === h)) return true;
    const list = (env.META_HOSTS || "*").split(",").map(s => s.trim()).filter(Boolean);
    return list.includes("*") || list.includes(h);
  } catch { return false; }
}

/* ------------------------------------------------------------------ storage */
let packTableReady = false;
async function packTable(DB) {
  if (packTableReady) return;
  await DB.prepare(`CREATE TABLE IF NOT EXISTS packs (account TEXT PRIMARY KEY, pack TEXT, pending TEXT, week TEXT)`).run();
  try { await DB.prepare(`ALTER TABLE weekly ADD COLUMN pack TEXT`).run(); } catch {}   // already there
  try { await DB.prepare(`ALTER TABLE weekly ADD COLUMN losses INTEGER DEFAULT 0`).run(); } catch {}
  try { await DB.prepare(`ALTER TABLE packs ADD COLUMN lock_week TEXT`).run(); } catch {}
  packTableReady = true;
}
/* Cloudflare passes a D1 database as env.DB; the Node server passes env.STORE. */
function storeOf(env) {
  if (env.STORE) return env.STORE;
  const DB = env.DB;
  return {
    ping: () => DB.prepare("SELECT 1").first(),
    seen: (a, t) => DB.prepare(`INSERT INTO players (account, seen) VALUES (?1, ?2) ON CONFLICT(account) DO UPDATE SET seen = ?2`).bind(a, t).run(),
    weekly: async (a, wk, wins, xp, streak, t, losses) => { await packTable(DB); return DB.prepare(
      `INSERT INTO weekly (account, week, wins, xp, streak, updated, losses) VALUES (?1,?2,?3,?4,?5,?6,?7)
       ON CONFLICT(account, week) DO UPDATE SET wins = MAX(weekly.wins, ?3), xp = MAX(weekly.xp, ?4),
         streak = MAX(weekly.streak, ?5), updated = ?6, losses = MAX(COALESCE(weekly.losses, 0), ?7)`).bind(a, wk, wins, xp, streak, t, losses || 0).run(); },
    top: async (wk, col) => (await DB.prepare(`SELECT account, ${col} AS v FROM weekly WHERE week = ?1 AND ${col} > 0 ORDER BY ${col} DESC LIMIT 10`).bind(wk).all()).results || [],
    rank: async (wk, col, a) => {
      const me = await DB.prepare(`SELECT ${col} AS v FROM weekly WHERE week = ?1 AND account = ?2`).bind(wk, a).first();
      if (!me || !(me.v > 0)) return null;
      const n = await DB.prepare(`SELECT COUNT(*) AS n FROM weekly WHERE week = ?1 AND ${col} > ?2`).bind(wk, me.v).first();
      return {rank: n.n + 1, v: me.v};
    },
    count: async (wk) => (await DB.prepare(`SELECT COUNT(*) AS n FROM weekly WHERE week = ?1`).bind(wk).first()).n,
    holdings: async (a, tokens, t, dogs) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS holdings (account TEXT PRIMARY KEY, tokens TEXT, updated INTEGER)`).run();
      try { await DB.prepare(`ALTER TABLE holdings ADD COLUMN dogs TEXT`).run(); } catch {}
      await DB.prepare(`INSERT INTO holdings (account, tokens, updated, dogs) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(account) DO UPDATE SET tokens = ?2, updated = ?3, dogs = ?4`).bind(a, JSON.stringify(tokens), t, JSON.stringify(dogs || [])).run();
    },
    packGet: async (a) => {
      await packTable(DB);
      const r = await DB.prepare(`SELECT pack, pending, week, lock_week AS lockWeek FROM packs WHERE account = ?1`).bind(a).first();
      return r || null;
    },
    packSet: async (a, rec) => {
      await packTable(DB);
      await DB.prepare(`INSERT INTO packs (account, pack, pending, week, lock_week) VALUES (?1, ?2, ?3, ?4, ?5)
        ON CONFLICT(account) DO UPDATE SET pack = ?2, pending = ?3, week = ?4, lock_week = ?5`).bind(a, rec.pack, rec.pending, rec.week, rec.lockWeek || null).run();
    },
    packAll: async () => { await packTable(DB); return (await DB.prepare(`SELECT account, pack, pending, week FROM packs`).all()).results || []; },
    weeklyPack: async (a, wk, pack) => {
      await packTable(DB);
      await DB.prepare(`INSERT INTO weekly (account, week, wins, xp, streak, updated, pack) VALUES (?1, ?2, 0, 0, 0, ?3, ?4)
        ON CONFLICT(account, week) DO UPDATE SET pack = ?4`).bind(a, wk, Date.now(), pack || null).run();
    },
    weekRows: async (wk) => { await packTable(DB); return (await DB.prepare(`SELECT account, wins, losses, xp, streak, pack FROM weekly WHERE week = ?1`).bind(wk).all()).results || []; },
    arenaRegSet: async (a, day, ids) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS arena_reg (account TEXT PRIMARY KEY, day TEXT, ids TEXT)`).run();
      await DB.prepare(`INSERT INTO arena_reg (account, day, ids) VALUES (?1, ?2, ?3)
        ON CONFLICT(account) DO UPDATE SET day = ?2, ids = ?3`).bind(a, day, JSON.stringify(ids)).run();
    },
    arenaRegAll: async () => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS arena_reg (account TEXT PRIMARY KEY, day TEXT, ids TEXT)`).run();
      const rows = (await DB.prepare(`SELECT account, day, ids FROM arena_reg`).all()).results || [];
      return Object.fromEntries(rows.map(r => [r.account, {day: r.day, ids: JSON.parse(r.ids || "[]")}]));
    },
    defenseAdd: async (owner, e, dayKey, cap) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS defense (account TEXT, id TEXT, xp INTEGER, won INTEGER, vs TEXT, at INTEGER)`).run();
      await DB.prepare(`CREATE TABLE IF NOT EXISTS defense_day (k TEXT PRIMARY KEY, xp INTEGER)`).run();
      const used = ((await DB.prepare(`SELECT xp FROM defense_day WHERE k = ?1`).bind(dayKey).first()) || {}).xp || 0;
      const xp = Math.max(0, Math.min(e.xp, cap - used));
      if (!xp) return 0;
      await DB.prepare(`INSERT INTO defense_day (k, xp) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET xp = ?2`).bind(dayKey, used + xp).run();
      await DB.prepare(`INSERT INTO defense (account, id, xp, won, vs, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`).bind(owner, e.id, xp, e.won ? 1 : 0, e.vs, e.at).run();
      return xp;
    },
    defenseGet: async (a) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS defense (account TEXT, id TEXT, xp INTEGER, won INTEGER, vs TEXT, at INTEGER)`).run();
      return ((await DB.prepare(`SELECT id, xp, won, vs, at FROM defense WHERE account = ?1 ORDER BY at`).bind(a).all()).results || []).map(r => ({...r, won: !!r.won}));
    },
    defenseClear: async (a, upTo) => { await DB.prepare(`DELETE FROM defense WHERE account = ?1 AND at <= ?2`).bind(a, upTo).run(); },
    clubAdd: async (a, k) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS club (account TEXT PRIMARY KEY, w INTEGER DEFAULT 0, l INTEGER DEFAULT 0, d INTEGER DEFAULT 0)`).run();
      await DB.prepare(`INSERT INTO club (account, ${k}) VALUES (?1, 1) ON CONFLICT(account) DO UPDATE SET ${k} = ${k} + 1`).bind(a).run();
    },
    clubGet: async (a) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS club (account TEXT PRIMARY KEY, w INTEGER DEFAULT 0, l INTEGER DEFAULT 0, d INTEGER DEFAULT 0)`).run();
      return (await DB.prepare(`SELECT w, l, d FROM club WHERE account = ?1`).bind(a).first()) || {w: 0, l: 0, d: 0};
    },
    allHoldings: async () => {
      const rows = (await DB.prepare(`SELECT account, tokens, dogs, updated FROM holdings`).all().catch(() => ({results: []}))).results || [];
      return Object.fromEntries(rows.map(r => [r.account, {tokens: JSON.parse(r.tokens || "[]"), dogs: JSON.parse(r.dogs || "[]"), updated: r.updated}]));
    },
    profiles: async () => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS profiles (account TEXT PRIMARY KEY, name TEXT, name_lc TEXT UNIQUE, updated INTEGER)`).run();
      const rows = (await DB.prepare(`SELECT account, name, updated FROM profiles`).all()).results || [];
      return Object.fromEntries(rows.map(r => [r.account, {name: r.name, updated: r.updated}]));
    },
    profileSet: async (a, name) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS profiles (account TEXT PRIMARY KEY, name TEXT, name_lc TEXT UNIQUE, updated INTEGER)`).run();
      if (!name) { await DB.prepare(`DELETE FROM profiles WHERE account = ?1`).bind(a).run(); return true; }
      try {
        await DB.prepare(`INSERT INTO profiles (account, name, name_lc, updated) VALUES (?1, ?2, ?3, ?4)
          ON CONFLICT(account) DO UPDATE SET name = ?2, name_lc = ?3, updated = ?4`).bind(a, name, name.toLowerCase(), Date.now()).run();
        return true;
      } catch { return false; }                                  // name_lc taken by someone else
    },
    saveGet: async (a) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS saves (account TEXT PRIMARY KEY, data TEXT, updated INTEGER)`).run();
      const r = await DB.prepare(`SELECT data, updated FROM saves WHERE account = ?1`).bind(a).first();
      return r ? {data: JSON.parse(r.data), updated: r.updated} : null;
    },
    saveSet: async (a, data, t) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS saves (account TEXT PRIMARY KEY, data TEXT, updated INTEGER)`).run();
      await DB.prepare(`INSERT INTO saves (account, data, updated) VALUES (?1, ?2, ?3)
        ON CONFLICT(account) DO UPDATE SET data = ?2, updated = ?3`).bind(a, JSON.stringify(data), t).run();
    },
    saveAll: async () => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS saves (account TEXT PRIMARY KEY, data TEXT, updated INTEGER)`).run();
      const rows = (await DB.prepare(`SELECT account, data, updated FROM saves`).all()).results || [];
      return Object.fromEntries(rows.map(r => [r.account, {data: JSON.parse(r.data), updated: r.updated}]));
    },
    dump: async () => {
      await packTable(DB);
      const all = async (q) => (await DB.prepare(q).all()).results || [];
      const players = Object.fromEntries((await all(`SELECT account, seen FROM players`)).map(r => [r.account, r.seen]));
      const holdings = Object.fromEntries((await all(`SELECT account, tokens, updated FROM holdings`).catch(() => [])).map(r => [r.account, {tokens: JSON.parse(r.tokens || "[]"), updated: r.updated}]));
      const packs = Object.fromEntries((await all(`SELECT account, pack, pending, week, lock_week AS lockWeek FROM packs`)).map(r => [r.account, r]));
      const profiles = Object.fromEntries((await all(`SELECT account, name, updated FROM profiles`).catch(() => [])).map(r => [r.account, {name: r.name, updated: r.updated}]));
      return {players, weekly: await all(`SELECT * FROM weekly`), holdings, packs, profiles};
    },
    loansAll: async () => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS loans (id TEXT PRIMARY KEY, data TEXT)`).run();
      return ((await DB.prepare(`SELECT data FROM loans`).all()).results || []).map(r => JSON.parse(r.data));
    },
    loanSet: async (l) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS loans (id TEXT PRIMARY KEY, data TEXT)`).run();
      await DB.prepare(`INSERT INTO loans (id, data) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET data = ?2`).bind(l.id, JSON.stringify(l)).run();
    },
    lendAdd: async (owner, e, dayKey, cap) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS lendq (account TEXT, data TEXT, at INTEGER)`).run();
      await DB.prepare(`CREATE TABLE IF NOT EXISTS lend_day (k TEXT PRIMARY KEY, xp INTEGER)`).run();
      const used = ((await DB.prepare(`SELECT xp FROM lend_day WHERE k = ?1`).bind(dayKey).first()) || {}).xp || 0;
      const trainer = Math.max(0, Math.min(e.trainer, cap - used));
      await DB.prepare(`INSERT INTO lend_day (k, xp) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET xp = ?2`).bind(dayKey, used + trainer).run();
      await DB.prepare(`INSERT INTO lendq (account, data, at) VALUES (?1, ?2, ?3)`).bind(owner, JSON.stringify({...e, trainer}), e.at).run();
    },
    lendGet: async (a) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS lendq (account TEXT, data TEXT, at INTEGER)`).run();
      return ((await DB.prepare(`SELECT data FROM lendq WHERE account = ?1 ORDER BY at`).bind(a).all()).results || []).map(r => JSON.parse(r.data));
    },
    lendClear: async (a, upTo) => { await DB.prepare(`DELETE FROM lendq WHERE account = ?1 AND at <= ?2`).bind(a, upTo).run(); },
    resultGet: async (wk) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS results (week TEXT PRIMARY KEY, data TEXT)`).run();
      const r = await DB.prepare(`SELECT data FROM results WHERE week = ?1`).bind(wk).first();
      return r ? JSON.parse(r.data) : null;
    },
    resultSet: async (wk, rec) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS results (week TEXT PRIMARY KEY, data TEXT)`).run();
      await DB.prepare(`INSERT INTO results (week, data) VALUES (?1, ?2) ON CONFLICT(week) DO UPDATE SET data = ?2`).bind(wk, JSON.stringify(rec)).run();
    },
    blobGet: async (k) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS blobs (k TEXT PRIMARY KEY, data TEXT)`).run();
      const r = await DB.prepare(`SELECT data FROM blobs WHERE k = ?1`).bind(k).first();
      return r ? JSON.parse(r.data) : null;
    },
    blobSet: async (k, v) => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS blobs (k TEXT PRIMARY KEY, data TEXT)`).run();
      await DB.prepare(`INSERT INTO blobs (k, data) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET data = ?2`).bind(k, JSON.stringify(v)).run();
    },
    taken: async () => {
      await DB.prepare(`CREATE TABLE IF NOT EXISTS holdings (account TEXT PRIMARY KEY, tokens TEXT, updated INTEGER)`).run();
      const rows = (await DB.prepare(`SELECT tokens FROM holdings`).all()).results || [];
      return [...new Set(rows.flatMap(r => JSON.parse(r.tokens || "[]")))];
    },
  };
}

/* ------------------------------------------------------------------ ledger */
async function xrplRequest(body) {
  let err = new Error("xrpl_unavailable");
  for (const node of XRPL_NODES) {
    try {
      const r = await fetchT(node, {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(body)});
      if (!r.ok) continue;
      const d = (await r.json()).result;
      if (d && d.error && d.error !== "actNotFound" && d.error !== "actMalformed") { err = new Error(d.error); continue; }
      return d;
    } catch (e) { /* next node */ }
  }
  throw err;
}
async function accountNfts(env, account, all) {
  const out = []; let marker;
  do {
    const d = await xrplRequest({method:"account_nfts", params:[{account, ledger_index:"validated", limit:400, ...(marker ? {marker} : {})}]});
    if (d.error) { if (d.error === "actNotFound") return []; throw new Error(d.error); }
    for (const n of d.account_nfts || [])
      if (all || isScrappy(env, n))
        out.push({nft_id: n.NFTokenID, uri: hex2str(n.URI), serial: n.nft_serial, issuer: n.Issuer, taxon: n.NFTokenTaxon});
    marker = d.marker;
  } while (marker);
  return out;
}
async function ownedNfts(env, account, fresh) {
  const k = `own:${account}`;
  const c = env.KV && !fresh ? await env.KV.get(k, "json") : null;
  if (c) return c;
  const out = await accountNfts(env, account);
  // an empty wallet is not cached: a Scrappy bought a minute ago must show on ↻ Refresh
  if (env.KV && out.length) await env.KV.put(k, JSON.stringify(out), {expirationTtl: OWNERSHIP_TTL});
  return out;
}
async function kennel(env, account, fresh) {
  if (!/^r/.test(env.ISSUER)) return json({error:"server_not_configured (ISSUER missing)"}, 500);
  const nfts = await ownedNfts(env, account, fresh);
  await storeOf(env).seen(account, Date.now());                  // counts as activity for the admin numbers
  // Remember which Scrappys this player fights with, so nobody meets them as a rival.
  const tokenOfUri = uri => +(String(uri).match(/(\d+)\.json$/) || [])[1] || 0;
  const tokens = nfts.map(n => tokenOfUri(n.uri)).filter(Boolean);
  const dogs = nfts.map(n => ({t: tokenOfUri(n.uri), id: n.nft_id, uri: n.uri})).filter(d => d.t);
  await storeOf(env).holdings(account, tokens, Date.now(), dogs);
  const prof = (await storeOf(env).profiles())[account];
  const res = {account, nfts, name: prof ? prof.name : null};
  const carry = await bondCarry(env, account, dogs.map(d => d.id));
  if (Object.keys(carry).length) res.carry = carry;
  if (!nfts.length) {
    // Tell the player (and the admin) why nothing matched, instead of a silent 0.
    const every = await accountNfts(env, account, true);
    res.other_nfts = every.length;
    if (every.length) res.hint = `This wallet holds ${every.length} NFT(s), but none from issuer ${shortAcct(env.ISSUER)}` +
      (env.TAXON && env.TAXON !== "*" ? ` with taxon ${env.TAXON}` : "") + `. Admin: open /api/check?account=${account}`;
  }
  return json(res);
}
async function metaFor(env, uri) {
  const url = resolveUrl(uri, env);
  if (!url || !hostAllowed(url, env)) throw new Error("uri_not_allowed");
  const k = `meta:${url}`;
  const c = (env.KV ? await env.KV.get(k, "json") : null) || (env.FILES ? await env.FILES.getJson(k) : null);
  if (c) return c;
  const r = await fetchAny(ipfsAlternatives(url, env), {cf: {cacheTtl: META_TTL}}).catch(e => { throw new Error("meta_" + e.message); });
  const m = await r.json();
  const out = {
    name: m.name || "",
    token: +((m.name || "").match(/#\s*(\d+)/) || [])[1] || null,
    image: resolveUrl(m.image || m.image_url, env, url),
    attributes: Array.isArray(m.attributes) ? m.attributes.map(a => ({t: String(a.trait_type || ""), v: String(a.value ?? "")})) : [],
  };
  if (env.KV) await env.KV.put(k, JSON.stringify(out), {expirationTtl: META_TTL});
  if (env.FILES) await env.FILES.putJson(k, out);          // NFT metadata never changes: keep it for good
  return out;
}

/* ------------------------------------------------------------------ routes */
async function authStart(env) {
  const r = await fetch(`${XUMM}/payload`, {method:"POST",
    headers:{"content-type":"application/json", "X-API-Key":env.XUMM_API_KEY, "X-API-Secret":env.XUMM_API_SECRET},
    body: JSON.stringify({txjson:{TransactionType:"SignIn"},
      options:{submit:false, expire:5, return_url:{app: env.RETURN_URL || firstOrigin(env), web: env.RETURN_URL || firstOrigin(env)}},
      custom_meta:{instruction:"Sign in to Bark Arena. No transaction, no fee."}})});
  if (!r.ok) return json({error:"xaman_unavailable", status:r.status}, 502);
  const p = await r.json();
  return json({uuid:p.uuid, qr:p.refs.qr_png, deeplink:p.next.always});
}
async function authStatus(env, uuid) {
  if (!/^[0-9a-f-]{36}$/i.test(uuid)) return json({error:"bad_uuid"}, 400);
  const r = await fetch(`${XUMM}/payload/${uuid}`, {headers:{"X-API-Key":env.XUMM_API_KEY, "X-API-Secret":env.XUMM_API_SECRET}});
  if (!r.ok) return json({error:"xaman_unavailable"}, 502);
  const p = await r.json();
  if (p.meta.expired) return json({state:"expired"});
  if (!p.meta.resolved) return json({state:"pending"});
  if (!p.meta.signed) return json({state:"rejected"});
  const account = p.response.account;
  if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(account)) return json({error:"bad_account"}, 400);
  await storeOf(env).seen(account, Date.now());
  return json({state:"signed", account, token: await mintSession(env, account)});
}
/* ------------------------------------------------------------------ packs */
/* Real packs: membership lives here, and a pack's week is the sum of its
   members' weekly rows. Each weekly row remembers the pack it was earned for,
   so past weeks (and their bonuses) stay as they were. */
const PACK_IDS = ["ledger", "moon", "bone", "static"];
const PACK_MAX = 10;
const PACK_WEEKS = 9;                       // this week + the 8 the bonus history looks back on
const LEAVE = "-";                          // a queued "leave on Monday"

/* Transfers land on the week roll: a queued move becomes the pack on Monday. */
async function myPack(env, account) {
  const st = storeOf(env), wk = weekOf();
  const rec = (await st.packGet(account)) || {pack: null, pending: null, week: wk};
  if (rec.week !== wk) {
    if (rec.pending) { rec.pack = rec.pending === LEAVE ? null : rec.pending; rec.pending = null; }
    rec.week = wk;
    await st.packSet(account, rec);
    await st.weeklyPack(account, wk, rec.pack);
  }
  return rec;
}
async function packRows(env, wk) {
  const rows = await storeOf(env).weekRows(wk), by = {};
  for (const id of PACK_IDS) by[id] = {id, members: 0, wins: 0, losses: 0, xp: 0, streak: 0};
  for (const r of rows) {
    const p = by[r.pack]; if (!p || isTeam(env, r.account)) continue;
    p.members++; p.wins += r.wins | 0; p.losses += r.losses | 0; p.xp += r.xp | 0; p.streak = Math.max(p.streak, r.streak | 0);
  }
  return Object.values(by);
}
async function packs(env, account) {
  const st = storeOf(env), wk = weekOf();
  // Carry every member into this week, so a pack's size counts everyone, not only who has fought yet.
  const cur = new Map((await st.weekRows(wk)).map(r => [r.account, r.pack || null]));
  for (const r of await st.packAll()) {
    const rec = r.account === account ? await myPack(env, r.account) : r;
    let pack = rec.pack;
    if (rec.week !== wk && rec.pending) pack = rec.pending === LEAVE ? null : rec.pending;   // their Monday move, even before they log in
    if (pack && cur.get(r.account) !== pack) await st.weeklyPack(r.account, wk, pack);
  }
  const weeks = {};
  for (let i = 0; i < PACK_WEEKS; i++) {
    const w = weekOf(new Date(Date.now() - i * 7 * 864e5));
    weeks[w] = await packRows(env, w);
  }
  const me = account ? await myPack(env, account) : null;
  // who is in each pack this week, with their week (names or short wallets, as on the ladder)
  const names = await st.profiles(), members = {};
  for (const r of await st.weekRows(wk)) if (r.pack && PACK_IDS.includes(r.pack)) (members[r.pack] = members[r.pack] || []).push({who: displayName(names, r.account),
    wins: r.wins | 0, losses: r.losses | 0, xp: r.xp | 0, streak: r.streak | 0, ...(r.account === account ? {you: true} : {}), ...(isTeam(env, r.account) ? {team: true} : {})});
  for (const k in members) members[k].sort((a, b) => b.wins - a.wins || b.xp - a.xp);
  return json({week: wk, weeks, max: PACK_MAX, members, me: me && {pack: me.pack, pending: me.pending, locked: isLocked(me, wk)}});
}
/* One pack per week. Joining with no pack is instant, and from then on the
   week is locked: switching or leaving only queues a move for Monday. Having
   been in a pack this week also locks it, so leave-and-rejoin can't hop. */
const isLocked = (rec, wk) => !!rec.pack || rec.lockWeek === wk;
async function packMove(env, account, b) {
  const st = storeOf(env), wk = weekOf(), rec = await myPack(env, account);
  const id = String(b.id || "");
  if (rec.pack && rec.lockWeek !== wk) rec.lockWeek = wk;       // a pack held from before counts as this week's
  if (b.action === "join") {
    if (!PACK_IDS.includes(id)) return json({error: "bad_pack"}, 400);
    const size = (await packRows(env, wk)).find(p => p.id === id).members;
    if (size >= PACK_MAX && rec.pack !== id) return json({error: "pack_full"}, 409);
    if (!isLocked(rec, wk)) { rec.pack = id; rec.pending = null; rec.lockWeek = wk; await st.weeklyPack(account, wk, id); }
    else rec.pending = rec.pack === id ? null : id;             // your own pack = stay; any other = move on Monday
  } else if (b.action === "leave") {
    if (!rec.pack) return json({error: "no_pack"}, 400);
    rec.pending = LEAVE;                                         // leaves on Monday, not now
  } else if (b.action === "cancel") {
    rec.pending = null;
  } else return json({error: "bad_action"}, 400);
  await st.packSet(account, rec);
  return packs(env, account);
}

/* ------------------------------------------------------------------ collection index */
/* Every Pixel Scrappy with its NFTokenID and current owner, read with the Clio
   method nfts_by_issuer and cached for a day (memory + disk). Used for the
   "buy this rival" link and anything that needs to know who holds a token. */
const INDEX_TTL = 24 * 3600;
let indexBuild = null;
async function collectionIndex(env) {
  const c = (env.KV && await env.KV.get("nftindex", "json")) || (env.FILES && await env.FILES.getJson("nftindex"));
  if (c && Date.now() - c.at < INDEX_TTL * 1000) return c;
  if (!indexBuild) indexBuild = (async () => {
    const byToken = {}; let marker, pages = 0;
    try {
      do {
        const d = await xrplRequest({method: "nfts_by_issuer", params: [{issuer: env.ISSUER, limit: 400,
          ...(env.TAXON && env.TAXON !== "*" ? {nft_taxon: Number(env.TAXON)} : {}), ...(marker ? {marker} : {})}]});
        for (const n of d.nfts || []) {
          const t = +(hex2str(n.uri || n.URI).match(/(\d+)\.json$/) || [])[1];
          if (t) byToken[t] = {id: n.nft_id || n.NFTokenID, owner: n.owner || n.Owner || ""};
        }
        marker = d.marker; pages++;
      } while (marker && pages < 40);
    } catch (e) { if (!Object.keys(byToken).length) return c || {at: 0, byToken: {}}; }
    const out = {at: Date.now(), byToken};
    if (env.KV) await env.KV.put("nftindex", JSON.stringify(out), {expirationTtl: INDEX_TTL});
    if (env.FILES) await env.FILES.putJson("nftindex", out);
    return out;
  })().finally(() => { indexBuild = null; });
  return indexBuild;
}
async function nftLookup(env, token) {
  const t = +token; if (!(t >= 1 && t <= 99999)) return json({error: "bad_token"}, 400);
  const e = (await collectionIndex(env)).byToken[t];
  return json(e ? {token: t, id: e.id, owner: e.owner, url: `https://xrp.cafe/nft/${e.id}`} : {token: t, id: null, url: "https://xrp.cafe/collection/pixel-scrappy"});
}

/* ------------------------------------------------------------------ names & arena rivals */
const displayName = (names, a) => (names && names[a] && names[a].name) || shortAcct(a);
/* Team wallets (the issuer, plus TEAM=r…,r… if set) play for testing: they show
   on the boards marked as team, but never take a prize or count for a pack. */
const isTeam = (env, a) => !!a && (a === env.ISSUER || String(env.TEAM || "").split(",").map(x => x.trim()).includes(a));
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.\-]{1,14}[A-Za-z0-9_.]$/;           // 3–16 chars, no leading/trailing space
async function setProfile(env, account, b) {
  const name = String((b && b.name) || "").replace(/\s+/g, " ").trim();
  if (name && !NAME_RE.test(name)) return json({error: "bad_name"}, 400);
  if (name && /^r[1-9A-HJ-NP-Za-km-z]{5,}/.test(name)) return json({error: "bad_name"}, 400);   // no look-alike wallets
  if (!(await storeOf(env).profileSet(account, name))) return json({error: "name_taken"}, 409);
  if (env.KV) await env.KV.put("public:board", "", {expirationTtl: 1});
  return json({ok: true, name: name || null});
}
/* Arena rivals: only Scrappys other signed-in players hold, at the bond level
   their owner has trained them to, labelled with the owner's name. */
const today = () => new Date().toISOString().slice(0, 10);
const DEFENSE_XP = {win: 18, loss: 6}, DEFENSE_CAP = 120;            // bond XP per defence, per dog per day
// bond levels run 1…20 since v35 (were 1…10); every server-side clamp uses this
const BOND_MAX = 20;
// the rival's bond band for a dog at bond l — the same rule as rivalBand in public/index.html; cur = current win streak
// (v37 hot streak: every 5 wins in a row allows one more bond level, max +3)
const heatOf = cur => Math.min(3, Math.floor((cur || 0) / 5));
const rivalBand = (l, cur) => [l >= 6 ? l : Math.max(1, l - 1), Math.min(BOND_MAX, (l >= 10 ? l + 2 : l + 1) + heatOf(cur))];
/* Arena rivals: every dog of every player who played this week (a ladder row, a kennel visit or a squad this week),
   not only today's squads — so the arena is full of real players' dogs and nobody has to meet a wild one. The list
   alternates owners (shuffled round-robin), so a tournament meets different people. Team wallets stay out (the issuer
   holds the prize treasury). Squads registered today keep their flag (their owners earn defence XP). */
async function arenaRivals(env, account) {
  const st = storeOf(env), hold = await st.allHoldings(), names = await st.profiles(), reg = await st.arenaRegAll(), day = today();
  const wk = weekOf(), wkStart = Date.parse(wk + "T00:00:00Z"), active = new Set((await st.weekRows(wk)).map(r => r.account));
  const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const owners = [];
  let total = 0, squads = 0;
  for (const [owner, h] of Object.entries(hold)) {
    if (owner === account || isTeam(env, owner)) continue;
    const r = reg[owner] && reg[owner].day === day ? reg[owner].ids : [];
    if (!active.has(owner) && !((h.updated || 0) >= wkStart) && !r.length) continue;          // not seen this week
    const save = (await st.saveGet(owner) || {}).data || {}, dogs = [];
    for (const d of h.dogs || []) {
      const g = (save.dogs || {})[d.id] || {};
      dogs.push({token: d.t, id: d.id, uri: d.uri, lvl: Math.max(1, Math.min(BOND_MAX, g.lvl | 0 || 1)), path: cleanPath(g.path), owner: displayName(names, owner), squad: r.includes(d.id)});
    }
    if (!dogs.length) continue;
    total += dogs.length; squads += dogs.filter(x => x.squad).length;
    // a player's squad and trained dogs come first in their own queue
    owners.push(shuffle(dogs).sort((a, b) => (b.squad - a.squad) || (b.lvl > 1) - (a.lvl > 1)));
  }
  const out = [];
  shuffle(owners);
  for (let k = 0; out.length < 90 && owners.some(q => q.length); k++) for (const q of owners) if (q.length && out.length < 90) out.push(q.shift());
  return json({rivals: out, total, squads, players: owners.length});
}
/* Register today's arena squad: these dogs defend (and earn bond XP) in other players' arenas. */
async function arenaSquad(env, account, b) {
  const ids = Array.isArray(b && b.ids) ? b.ids.map(String).slice(0, 3) : [];
  const h = (await storeOf(env).allHoldings())[account] || {};
  const own = new Set((h.dogs || []).map(d => d.id));
  const valid = ids.filter(id => own.has(id));
  await storeOf(env).arenaRegSet(account, today(), valid);
  return json({ok: true, day: today(), ids: valid});
}
/* An arena fight against another player's dog: credit that dog's owner with bond XP. */
async function arenaResult(env, account, b) {
  const id = String((b && b.id) || ""), day = today();
  if (!id) return json({error: "bad_id"}, 400);
  if (env.KV) {                                                    // 3 tournaments x 3 rounds a day, a little slack
    const k = `defrep:${account}:${day}`, n = +(await env.KV.get(k) || 0);
    if (n >= 12) return json({ok: true, credited: 0});
    await env.KV.put(k, String(n + 1), {expirationTtl: 2 * 86400});
  }
  const st = storeOf(env), hold = await st.allHoldings(), reg = await st.arenaRegAll();
  const owner = Object.keys(hold).find(o => o !== account && (hold[o].dogs || []).some(d => d.id === id));
  if (!owner) return json({ok: true, credited: 0});
  // only dogs in the owner's registered squad for today earn bond XP
  if (!(reg[owner] && reg[owner].day === day && reg[owner].ids.includes(id))) return json({ok: true, credited: 0});
  const names = await st.profiles(), won = !b.attackerWon;
  const xp = await st.defenseAdd(owner, {id, xp: won ? DEFENSE_XP.win : DEFENSE_XP.loss, won, vs: displayName(names, account), at: Date.now()},
    `${id}|${day}`, DEFENSE_CAP);
  return json({ok: true, credited: xp});
}

/* ------------------------------------------------------------------ Fight Club */
/* Live duels between two players, refereed here. Both pick a move each round;
   when both are in (or the 20 s are up — a missing move counts as guard, and
   a second miss is a forfeit) the server draws the seed, resolves the round
   with the game's own engine (env.ENGINE) and hands both pages the moves and
   the seed, so they replay exactly the same round. The server's state decides
   the winner. Duels live in memory; the records are stored. Beta: no ranked XP. */
const CLUB_TURN_MS = 20000, CLUB_INVITE_MS = 15 * 60 * 1000, CLUB_KEEP_MS = 10 * 60 * 1000;
const DUELS = new Map();
const rid = () => [...crypto.getRandomValues(new Uint8Array(9))].map(b => b.toString(16).padStart(2, "0")).join("");
async function clubFighter(env, account, dogId) {
  const h = (await storeOf(env).allHoldings())[account] || {};
  const dog = (h.dogs || []).find(d => d.id === String(dogId));
  if (!dog) return null;
  const meta = await metaFor(env, dog.uri);
  const def = env.ENGINE.defFromMeta({nft_id: dog.id}, meta);
  const save = (await storeOf(env).saveGet(account) || {}).data || {};
  const lvl = Math.max(1, Math.min(BOND_MAX, ((save.dogs || {})[dog.id] || {}).lvl | 0 || 1));
  return {acct: account, name: displayName(await storeOf(env).profiles(), account), def, lvl, path: cleanPath(((save.dogs || {})[dog.id] || {}).path), img: meta.image, uri: dog.uri};
}
function clubTick(env, d) {
  const now = Date.now();
  if (d.status === "open" && now - d.created > CLUB_INVITE_MS) { d.status = "done"; d.result = {winner: null, why: "expired"}; d.ended = now; }
  // catch up on every round whose time ran out, even if nobody asked in between
  while (d.status === "active" && now >= d.deadline) {
    const auto = {a: !d.moves.a, b: !d.moves.b};
    for (const s of ["a", "b"]) if (auto[s]) { d.moves[s] = "guard"; d.misses[s]++; }
    if (d.misses.a >= 2 || d.misses.b >= 2) {                      // a second missed round forfeits
      const both = d.misses.a >= 2 && d.misses.b >= 2;
      return clubFinish(env, d, both ? null : (d.misses.a >= 2 ? "b" : "a"), both ? "both players stopped answering" : "missed two rounds");
    }
    clubResolve(env, d, auto, d.deadline);
  }
}
function clubResolve(env, d, auto, from) {
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  const r = env.ENGINE.round(d.st, d.moves.a, d.moves.b, seed);
  d.rounds.push({t: d.st.turn, a: d.moves.a, b: d.moves.b, seed, auto: auto || {a: false, b: false}});
  d.st = r.state; d.moves = {a: null, b: null}; d.deadline = (from || Date.now()) + CLUB_TURN_MS;
  if (r.verdict) clubFinish(env, d, r.verdict === "DRAW" ? null : (r.verdict === "YOU WIN" ? "a" : "b"), "");
}
function clubFinish(env, d, winner, why) {
  d.status = "done"; d.ended = Date.now(); d.result = {winner, why};
  const st = storeOf(env);
  if (d.rounds.length >= 3) replayKeep(env, {kind: "club", rules: 2, by: d.a.acct, vs: d.b.acct,
    P: {def: slimDef(d.a.def), lvl: d.a.lvl, who: d.a.name, path: d.a.path || null}, E: {def: slimDef(d.b.def), lvl: d.b.lvl, who: d.b.name, path: d.b.path || null},
    rounds: d.rounds.map(r => ({a: r.a, b: r.b, seed: r.seed})), result: winner === "a" ? "W" : winner === "b" ? "L" : "D"}).catch(() => {});
  if (winner) { st.clubAdd(d[winner].acct, "w"); st.clubAdd(d[winner === "a" ? "b" : "a"].acct, "l"); }
  else { st.clubAdd(d.a.acct, "d"); st.clubAdd(d.b.acct, "d"); }
}
function clubView(d, me) {
  const side = d.a.acct === me ? "a" : d.b && d.b.acct === me ? "b" : null;
  const pub = f => f && {name: f.name, def: f.def, lvl: f.lvl, path: f.path || null, img: f.img, uri: f.uri};
  return {id: d.id, status: d.status, side, a: pub(d.a), b: pub(d.b), invite: d.inviteName || null, open: !!d.open,
    turn: d.st ? d.st.turn : 0, left: d.status === "active" ? Math.max(0, d.deadline - Date.now()) : 0,
    moved: {you: !!(side && d.moves[side]), them: !!(side && d.moves[side === "a" ? "b" : "a"])},
    rounds: d.rounds, result: d.result, hp: d.st ? {a: d.st.P.hp, b: d.st.E.hp} : null};
}
async function clubRoute(env, account, p, req, url) {
  if (!env.ENGINE) return json({error: "club_unavailable"}, 501);
  for (const [id, d] of DUELS) { clubTick(env, d); if (d.status === "done" && Date.now() - d.ended > CLUB_KEEP_MS) DUELS.delete(id); }
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  if (p === "/club/me") {
    const mine = [...DUELS.values()].filter(d => d.status !== "done" && (d.a.acct === account || (d.b && d.b.acct === account) || d.inviteAcct === account));
    // open challenges: posted to everyone in the Club, newest first
    const lobby = [...DUELS.values()].filter(d => d.open && d.status === "open" && d.a.acct !== account)
      .sort((x, y) => y.created - x.created).slice(0, 12).map(d => ({...clubView(d, account), posted: d.created}));
    return json({record: await storeOf(env).clubGet(account), duels: mine.map(d => clubView(d, account)).map((v, i) => ({...v, forMe: mine[i].inviteAcct === account && !mine[i].b})), lobby});
  }
  if (p === "/club/create") {
    if ([...DUELS.values()].filter(d => d.a.acct === account && d.status !== "done").length >= 3) return json({error: "too_many_open"}, 429);
    const me = await clubFighter(env, account, body.dogId);
    if (!me) return json({error: "not_your_dog"}, 400);
    let inviteAcct = null, inviteName = null;
    if (body.opponent) {
      const names = await storeOf(env).profiles(), want = String(body.opponent).trim().toLowerCase();
      inviteAcct = Object.keys(names).find(a => names[a].name.toLowerCase() === want) || null;
      if (!inviteAcct || inviteAcct === account) return json({error: "no_such_player"}, 404);
      inviteName = names[inviteAcct].name;
    }
    const open = !inviteAcct && !!body.open;
    const d = {id: rid(), created: Date.now(), status: "open", a: me, b: null, inviteAcct, inviteName, open,
               st: null, moves: {a: null, b: null}, misses: {a: 0, b: 0}, rounds: [], result: null, deadline: 0};
    DUELS.set(d.id, d);
    if (open) {
      await chatSystem(env, `🥊 ${me.name} posted an open Fight Club challenge with ${me.def.name} (Bond ${me.lvl}) — accept it in the Club tab.`);
      const k = "dc:club:" + account;
      if (!env.KV || !(await env.KV.get(k))) {
        if (env.KV) await env.KV.put(k, "1", {expirationTtl: 1800});
        discord(env, `🥊 **${me.name}** wants a fight! Open Fight Club challenge with ${me.def.name} (Bond ${me.lvl}) — first one to accept takes it: ${GAME_URL(env)}`, "club");
      }
    }
    return json({duel: clubView(d, account)});
  }
  const d = DUELS.get(String(body.id || url.searchParams.get("id") || ""));
  if (!d) return json({error: "no_such_duel"}, 404);
  if (p === "/club/state") return json({duel: clubView(d, account)});
  if (p === "/club/join") {
    if (d.status !== "open") return json({error: "duel_not_open"}, 409);
    if (d.a.acct === account) return json({error: "own_duel"}, 400);
    if (d.inviteAcct && d.inviteAcct !== account) return json({error: "not_invited"}, 403);
    const me = await clubFighter(env, account, body.dogId);
    if (!me) return json({error: "not_your_dog"}, 400);
    d.b = me; d.status = "active"; d.st = env.ENGINE.start(d.a.def, d.a.lvl, d.b.def, d.b.lvl, {pathA: d.a.path, pathB: d.b.path}); d.deadline = Date.now() + CLUB_TURN_MS;
    return json({duel: clubView(d, account)});
  }
  if (p === "/club/cancel") {
    if (d.a.acct !== account || d.status !== "open") return json({error: "cannot_cancel"}, 409);
    d.status = "done"; d.ended = Date.now(); d.result = {winner: null, why: "cancelled"};
    return json({ok: true});
  }
  if (p === "/club/move") {
    const side = d.a.acct === account ? "a" : d.b && d.b.acct === account ? "b" : null;
    if (!side || d.status !== "active") return json({error: "not_in_this_duel"}, 409);
    const m = String(body.move || "");
    if (!/^(bite|guard|taunt|ab[0-2])$/.test(m)) return json({error: "bad_move"}, 400);
    if (!d.moves[side]) d.moves[side] = m;
    if (d.moves.a && d.moves.b) clubResolve(env, d);
    return json({duel: clubView(d, account)});
  }
  if (p === "/club/leave") {
    const side = d.a.acct === account ? "a" : d.b && d.b.acct === account ? "b" : null;
    if (side && d.status === "active") clubFinish(env, d, side === "a" ? "b" : "a", "left the ring");
    return json({duel: clubView(d, account)});
  }
  return json({error: "not_found"}, 404);
}

/* ------------------------------------------------------------------ fair play: the server referees */
/* Ranked fights and live arena fights are refereed by the server, like the Fight Club: the page opens a fight
   (/fight/start — the server rebuilds both dogs itself from the ledger, the metadata and the owners' saves),
   then sends both moves of each round (/fight/round) and gets that round's dice seed back, so nobody can pick
   their dice. The server runs the same engine, so it knows every result; arena ghost tournaments run on the
   server altogether (/fight/ghost). The week's verified XP, wins and streak are kept per player, and the stats
   a page posts can never exceed them (plus a small tolerance): a faked ladder row no longer sticks.
   Node only (fights live in memory, like the Club); FAIRPLAY=off switches the cap off. */
const FIGHTS = new Map(), FIGHT_TTL = 2 * 3600e3, FAIR_TOL = {xp: 60, wins: 2, streak: 1};
const RARITY_LIST = ["Common", "Uncommon", "Rare", "Epic", "Mythic", "Legendary"];
const ARENA_XP = [0, 35, 60, 100];
const BEATS = {bite: "taunt", taunt: "guard", guard: "bite"};            // a beats BEATS[a]
const cleanPath = p => p && typeof p === "object" ? {4: p[4] === "b" ? "b" : "a", 8: p[8] === "b" ? "b" : "a"} : null;
const fairOn = env => String(env.FAIRPLAY || "").toLowerCase() !== "off" && !!env.ENGINE;
/* The dogs a player may fight with: their own, one borrowed from a holder, or their starter dog. */
async function fighterDog(env, account, dogId) {
  const st = storeOf(env), id = String(dogId || "");
  const own = (((await st.allHoldings())[account] || {}).dogs || []).find(d => d.id === id);
  if (own) return {id, uri: own.uri};
  const loan = (await activeLoans(env)).find(l => l.borrower === account && l.dog.id === id);
  if (loan) return {id, uri: loan.dog.uri, owner: loan.owner};
  const sd = await starterOf(env, account);
  if (sd && sd.dog.id === id) return {id, uri: sd.dog.uri, starter: true};
  return null;
}
const legendaryDef = n => ({id: "L" + n, token: n, name: "", rarity: "Legendary", set: null, setMatch: 0, legendary: String(n), traits: [], unknown: [], bg: ""});
async function defOfUri(env, id, uri) { return env.ENGINE.defFromMeta({nft_id: id}, await metaFor(env, uri)); }
/* The rival, rebuilt on the server: another player's dog (arena, their real bond), a Legendary or a collection dog. */
async function rivalOf(env, account, o, lvl, kind, stage) {
  o = o || {};
  const cur = kind === "ranked" ? ((await fairLoad(env, weekOf()))[account] || {}).cur || 0 : 0;   // hot streak (verified fights)
  const [lo, hi] = rivalBand(lvl, cur);
  const st = storeOf(env), near = x => Math.max(lo, Math.min(hi, x | 0 || lvl));
  if (o.rid) {
    for (const [owner, h] of Object.entries(await st.allHoldings())) {
      if (owner === account) continue;
      const d = (h.dogs || []).find(x => x.id === String(o.rid));
      if (!d) continue;
      const g = (((await st.saveGet(owner)) || {}).data || {}).dogs || {}, mine = g[d.id] || {};
      return {def: await defOfUri(env, d.id, d.uri), lvl: Math.max(1, Math.min(BOND_MAX, mine.lvl | 0 || 1)), path: cleanPath(mine.path), owner};
    }
    return null;
  }
  // a wild rival: ranked fights are matched ±1 bond; wild arena dogs grow with the round
  const wildLvl = x => kind === "arena" ? Math.max(1, Math.min(BOND_MAX, x | 0 || 1, 3 + (stage | 0))) : near(x);
  if (o.legendary) {
    const n = o.legendary | 0;
    return n >= 1 && n <= 20 ? {def: legendaryDef(n), lvl: wildLvl(o.lvl), path: null} : null;
  }
  const t = o.token | 0;
  if (!(t >= 1 && t <= 5000)) return null;
  if (t <= 20) return {def: legendaryDef(t), lvl: wildLvl(o.lvl), path: null};
  return {def: await defOfUri(env, "opp" + t, (env.COLLECTION_BASE || COLLECTION_BASE) + t + ".json"), lvl: wildLvl(o.lvl), path: null};
}
/* ------------------------------------------------------------------ dog careers + challenge links (v43) */
/* Every dog has a public page (/dog/<token>): bond, record, titles, trainers, best fights. The bond and the record come
   from the registry `bonds` (they travel with the NFT); everything the referee sees from v43 on is kept per token in the
   blob `career`:
   {<token>: {champ, slay, boss, cur, top, gw, gl, weeks: [{week, place}], tr: {<account>: {w, l, at, as}}, best: [replay heads]}}
   gw/gl = guests beaten / lost to through its challenge link /vs/<token>. */
const CAREER_BEST = 5, CAREER_TRAINERS = 12;
const REPLAY_ID = /^[0-9a-f]{18}$/;
const tokenOfDef = d => +(d && (d.legendary || d.token)) || null;
async function careerMut(env, t, fn) {
  if (!(t >= 1 && t <= 5000)) return null;
  await careerSeed(env);
  const st = storeOf(env), all = (await st.blobGet("career")) || {}, c = all[t] = all[t] || {};
  fn(c);
  await st.blobSet("career", all);
  return c;
}
/* The best fights of a dog keep their recording for good (the replay list itself only holds the last 600). */
function careerBest(c, e) {
  c.best = (c.best || []).filter(x => x.id !== e.id); c.best.push(e);
  c.best.sort((a, b) => b.score - a.score || b.at - a.at);
  return c.best.splice(CAREER_BEST).map(x => x.id);            // dropped ones
}
function careerEntry(r, side, by, vs) {
  const me = r[side], op = r[side === "P" ? "E" : "P"], d = RARITY_LIST.indexOf(op.def.rarity) - RARITY_LIST.indexOf(me.def.rarity);
  const leg = !!op.def.legendary && !me.def.legendary;
  return {id: r.id, at: r.at, kind: r.kind, stage: r.stage ?? null, vs: {t: tokenOfDef(op.def), rarity: op.def.rarity, lvl: op.lvl, who: op.who || null},
    by: by || null, va: vs || null, up: d, leg,
    score: Math.max(0, d) * 3 + (leg ? 4 : 0) + (r.kind === "club" ? 3 : 0) + (r.kind === "arena" ? 1 + (r.stage === 2 ? 4 : 0) : 0) + (r.close ? 2 : 0) + Math.min(4, (op.lvl | 0) / 5)};
}
/* Once: the recordings that already exist become the first best fights. */
let careerSeeding = null;
async function careerSeed(env) {
  const st = storeOf(env);
  if (await st.blobGet("career")) return;
  if (!careerSeeding) careerSeeding = (async () => {
    const all = {}, names = await st.profiles(), acct = n => n && Object.keys(names).find(a => names[a].name === n) || null;
    for (const h of (await st.blobGet("replays")) || []) {
      const r = h.body || (env.FILES ? await env.FILES.getJson("replay:" + h.id) : null);
      if (!r || !r.P || !r.E || !["W", "L"].includes(r.result) || r.kind === "casual") continue;
      if (r.result === "L" && !r.E.who) continue;
      const side = r.result === "W" ? "P" : "E", t = tokenOfDef(r[side].def);
      if (t >= 1 && t <= 5000) careerBest(all[t] = all[t] || {}, careerEntry(r, side, acct(r[side].who), acct(r[side === "P" ? "E" : "P"].who)));
    }
    await st.blobSet("career", all);
  })().finally(() => { careerSeeding = null; });
  await careerSeeding;
}
async function careerReplay(env, r, by, vs) {
  if (!["W", "L"].includes(r.result) || r.kind === "casual" || (r.result === "L" && !vs)) return;
  // the page names its own dog: it only counts for a dog this player really fights with
  if (r.result === "W" && r.kind !== "club" && !(await fighterDog(env, by, r.P.def.id))) return;
  const side = r.result === "W" ? "P" : "E", idx = new Set(((await storeOf(env).blobGet("replays")) || []).map(h => h.id));
  let gone = [];
  await careerMut(env, tokenOfDef(r[side].def), c => { gone = careerBest(c, careerEntry(r, side, side === "P" ? by : vs, side === "P" ? vs : by)); });
  for (const id of gone) if (!idx.has(id) && env.FILES && env.FILES.delJson) await env.FILES.delJson("replay:" + id);
}
/* A refereed fight (ranked, arena) goes into the career of the dog that fought it. */
async function careerFight(env, F, win, champ, boss) {
  if (!F.dog) return;
  await careerMut(env, F.dog.t, c => {
    c.cur = win ? (c.cur | 0) + 1 : 0; c.top = Math.max(c.top | 0, c.cur);
    if (win && F.legE) c.slay = (c.slay | 0) + 1;
    if (champ) c.champ = (c.champ | 0) + 1;
    if (boss && boss.hit) c.boss = (c.boss | 0) + boss.hit;
    const tr = c.tr = c.tr || {}, x = tr[F.account] = tr[F.account] || {w: 0, l: 0};
    win ? x.w++ : x.l++; x.at = Date.now(); x.as = F.dog.as;
    const old = Object.entries(tr).sort((a, b) => b[1].at - a[1].at).slice(CAREER_TRAINERS);
    for (const [a] of old) delete tr[a];
  });
}
/* A frozen week: the podium goes to the dog that earned most of its trainer's verified XP. */
async function careerWeek(env, week, prizes) {
  const f = await fairLoad(env, week);
  for (const p of prizes.filter(x => ["1", "2", "3"].includes(x.place))) {
    const t = +(Object.entries((f[p.account] || {}).dogs || {}).sort((a, b) => b[1] - a[1])[0] || [])[0];
    if (t) await careerMut(env, t, c => { c.weeks = (c.weeks || []).filter(x => x.week !== week); c.weeks.push({week, place: +p.place}); });
  }
}
/* A dog by its number: NFT, holder (if a player holds it), bond, record and bond path. */
async function dogBase(env, t) {
  const st = storeOf(env), hold = await st.allHoldings();
  let id = null, uri = (env.COLLECTION_BASE || COLLECTION_BASE) + t + ".json", owner = null, seen = 0;
  for (const [a, h] of Object.entries(hold)) {
    const d = (h.dogs || []).find(x => x.t === t);
    if (d && (!owner || (h.updated || 0) > seen)) { id = d.id; uri = d.uri; owner = a; seen = h.updated || 0; }
  }
  // the ledger's list (a day old at most) knows a sale the seller's kennel hasn't noticed yet; never wait long for it
  const ix = await Promise.race([collectionIndex(env).catch(() => null), new Promise(r => setTimeout(() => r(null), 2500))]);
  const e = ix && ix.byToken && ix.byToken[t];
  if (e && !id) id = e.id;
  if (e && owner && e.owner && e.owner !== owner && ix.at > seen) owner = hold[e.owner] ? e.owner : null;
  const reg = id ? ((await st.blobGet("bonds")) || {})[id] || null : null;
  const own = owner && id ? ((((await st.saveGet(owner)) || {}).data || {}).dogs || {})[id] || null : null;
  const g = bondClean(own && (!reg || !bondMore(reg, own)) ? own : reg || {});
  return {t, id, uri, owner, reg, lvl: g.lvl, xp: g.xp, w: g.w, l: g.l, path: g.path || null};
}
const DOG_TTL = 60;
async function dogPublic(env, t) {
  t = Number(t);
  if (!Number.isInteger(t) || t < 1 || t > 5000) return null;
  const k = "dogpub:" + t, hit = env.KV ? await env.KV.get(k, "json") : null;
  if (hit) return hit;
  await careerSeed(env);
  const st = storeOf(env), b = await dogBase(env, t), m = await metaFor(env, b.uri);
  const c = ((await st.blobGet("career")) || {})[t] || {}, names = await st.profiles(), off = (await st.blobGet("tvoff")) || {};
  const at = n => (m.attributes.find(a => a.t.toLowerCase().replace(/[^a-z]/g, "") === n) || {}).v || "";
  const who = a => isTeam(env, a) ? "the Scrappy team" : displayName(names, a);
  const legend = t <= 20, rarity = legend ? "Legendary" : at("rarity") || "Common";
  // earlier prizes: this very NFT was won
  const won = [];
  for (const wk of [...lastWeeks(26), ...dashKeys(env)]) {
    const rec = await st.resultGet(wk); if (!rec) continue;
    for (const [place, x] of Object.entries(rec.prizes || {})) if (+x.token === t && x.status === "claimed") won.push({by: who(x.account), what: rec.label || "week of " + wk, place});
  }
  const tr = new Map(), add = (a, x) => { if (a) tr.set(a, {...(tr.get(a) || {}), ...x}); };
  for (const a of (b.reg && b.reg.past) || []) add(a, {});
  if (b.reg && b.reg.by) add(b.reg.by, {at: b.reg.at});
  for (const [a, x] of Object.entries(c.tr || {})) add(a, x);
  if (b.owner) add(b.owner, {});
  const trainers = [...tr].map(([a, x]) => ({name: who(a), now: a === b.owner, as: a === b.owner ? "owner" : x.as === "loan" ? "loan" : x.as === "starter" ? "starter" : "past",
    w: x.w | 0, l: x.l | 0, at: x.at || 0})).sort((x, y) => y.now - x.now || y.at - x.at).slice(0, 8).map(({at, ...x}) => x);
  const T = [], n = b.w + b.l;
  const podium = c.weeks || [];
  for (const p of podium.slice().sort((x, y) => x.place - y.place || (x.week < y.week ? 1 : -1)).slice(0, 4)) T.push({i: ["🥇", "🥈", "🥉"][p.place - 1], n: ["Week Champion", "Week Runner-up", "Week Third"][p.place - 1], d: "week of " + p.week});
  if (c.champ) T.push({i: "🏆", n: "Arena Champion", d: c.champ + (c.champ === 1 ? " tournament won" : " tournaments won")});
  if (c.slay) T.push({i: "⚔️", n: "Legend Slayer", d: c.slay + (c.slay === 1 ? " Legendary beaten" : " Legendaries beaten")});
  if (b.lvl >= 10) T.push({i: "💛", n: b.lvl >= BOND_MAX ? "Bonded for Life" : b.lvl >= 15 ? "Inseparable" : "Best Friends", d: "bond " + b.lvl});
  if (b.w >= 25) T.push({i: "🐾", n: b.w >= 250 ? "Old Warhorse" : b.w >= 100 ? "Veteran" : "Proven Fighter", d: b.w + " wins"});
  if ((c.top | 0) >= 5) T.push({i: "🔥", n: "On Fire", d: c.top + " wins in a row"});
  if ((c.gw | 0) >= 5) T.push({i: "🛡️", n: c.gw >= 50 ? "Guardian" : "Doorkeeper", d: c.gw + " challengers beaten"});
  if ((c.boss | 0) >= 250) T.push({i: "👹", n: "Boss Hunter", d: c.boss + " damage to the weekly boss"});
  for (const x of won.slice(0, 2)) T.push({i: "🎁", n: "Prize Dog", d: "won by " + x.by + " · " + x.what});
  const out = {t, id: b.id, name: legend && env.ENGINE ? env.ENGINE.legName(t) || m.name : m.name || "Pixel Scrappy #" + t, rarity, legendary: legend, lvl: b.lvl, xp: b.xp, w: b.w, l: b.l, fights: n,
    owner: b.owner ? who(b.owner) : null, ref: b.owner && names[b.owner] && !isTeam(env, b.owner) ? names[b.owner].name : null,
    set: at("set") || null, setMatch: +at("setmatch") || 0,
    traits: legend ? [] : m.attributes.filter(a => !["rarity", "set", "setmatch", "type", "legendary"].includes(a.t.toLowerCase().replace(/[^a-z]/g, "")) && !/^(none|\(?keins?\)?|nothing|null|)$/i.test(a.v.trim())).map(a => ({t: a.t, v: a.v})),
    titles: T, trainers, guests: {w: c.gw | 0, l: c.gl | 0},
    best: (c.best || []).filter(x => !(x.by && off[x.by]) && !(x.va && off[x.va])).map(x => ({id: x.id, at: x.at, kind: x.kind, stage: x.stage, vs: x.vs, up: x.up, leg: x.leg})),
    img: "/api/public/dogimg?t=" + t, shop: b.id ? "https://xrp.cafe/nft/" + b.id : "https://xrp.cafe/collection/pixel-scrappy"};
  if (env.KV) await env.KV.put(k, JSON.stringify(out), {expirationTtl: DOG_TTL});
  return out;
}
/* Challenge link /vs/<token>: anybody fights this very dog in the browser, without a wallet, with a loaner dog at the
   same bond. The server referees it like a ranked fight, but it counts for nothing except the dog's guest record and a
   little bond XP for its owner (the defence queue): VS_XP per fight, at most VS_CAP per dog and day, one paid fight per
   address and dog and three per address a day — so clicking your own link all day is worth nothing. */
const VS_LOANERS = [2719, 2721, 2724, 2723, 2715], VS_XP = {win: 10, loss: 4}, VS_CAP = 40, VS_IP_FIGHTS = 60, VS_IP_PAID = 3, VS_OPEN_MAX = 3000;
const ipOf = req => (req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "?").split(",")[0].trim();
async function kvCount(env, k, max) {                       // counts up to max, false = limit reached
  if (!env.KV) return true;
  const n = +(await env.KV.get(k) || 0); if (n >= max) return false;
  await env.KV.put(k, String(n + 1), {expirationTtl: 86400}); return true;
}
async function vsStart(env, req, b) {
  if (!env.ENGINE) return json({error: "off"}, 503);
  const guest = String(b.guest || ""), t = Number(b.t), loan = Number(b.dog);
  if (!GUEST_RE.test(guest)) return json({error: "bad_guest"}, 400);
  if (!Number.isInteger(t) || t < 1 || t > 5000 || !VS_LOANERS.includes(loan)) return json({error: "bad_dog"}, 400);
  const ip = ipOf(req);
  if (!(await kvCount(env, `vsip:${ip}:${today()}`, VS_IP_FIGHTS))) return json({error: "slow_down"}, 429);
  fightSweep();
  if (FIGHTS.size > VS_OPEN_MAX) return json({error: "busy"}, 503);
  let dog, defE, defP;
  try {
    dog = await dogBase(env, t);
    [defE, defP] = await Promise.all([defOfUri(env, dog.id || "vs" + t, dog.uri), defOfUri(env, "guest" + loan, (env.COLLECTION_BASE || COLLECTION_BASE) + loan + ".json")]);
  } catch (e) { return json({error: "meta_unavailable"}, 503); }
  const state = env.ENGINE.start(defP, dog.lvl, defE, dog.lvl, {pathB: dog.path}), fid = rid();
  FIGHTS.set(fid, {fid, account: "g:" + guest, kind: "guest", state, at: Date.now(), rounds: 0, ip, vs: {t, id: dog.id, owner: dog.owner}});
  return json({fid, hp: {P: state.P.maxHp, E: state.E.maxHp}, me: {def: defP, lvl: dog.lvl}, opp: {def: defE, lvl: dog.lvl, path: dog.path}});
}
async function vsRound(env, b) {
  const guest = String(b.guest || "");
  return GUEST_RE.test(guest) ? fightRound(env, "g:" + guest, b) : json({error: "bad_guest"}, 400);
}
/* → {held: the dog beat the guest, w, l: its guest record, credited: bond XP for its owner} */
async function vsDone(env, F, verdict) {
  FIGHTS.delete(F.fid);
  const {t, id, owner} = F.vs, day = today(), held = verdict === "YOU LOSE", draw = verdict === "DRAW";
  let rec = {w: 0, l: 0}, credited = 0;
  // the record counts three fights per address, dog and day
  const counts = !draw && await kvCount(env, `vsrec:${F.ip}:${t}:${day}`, 3);
  const c = await careerMut(env, t, x => { if (counts) held ? x.gw = (x.gw | 0) + 1 : x.gl = (x.gl | 0) + 1; });
  if (c) rec = {w: c.gw | 0, l: c.gl | 0};
  if (owner && id && !draw && await kvCount(env, `vspaid:${F.ip}:${t}:${day}`, 1) && await kvCount(env, `vspaid:${F.ip}:${day}`, VS_IP_PAID))
    credited = await storeOf(env).defenseAdd(owner, {id, xp: held ? VS_XP.win : VS_XP.loss, won: held, vs: "a guest", guest: true, at: Date.now()}, `${id}|vs|${day}`, VS_CAP);
  return {held, ...rec, credited};
}

/* The verified week of every player: blob fair:<week> = {account: {xp, wins, losses, cur, streak, fights, rounds, throws, …}}. */
async function fairLoad(env, wk) { return (await storeOf(env).blobGet("fair:" + wk)) || {}; }
async function fairSave(env, wk, f) { await storeOf(env).blobSet("fair:" + wk, f); }
async function fairRow(env, f, account, wk) {
  if (f[account]) return f[account];
  // the first verified fight of the week: whatever the ladder already holds (e.g. fights before this update) is kept
  const row = (await storeOf(env).weekRows(wk)).find(r => r.account === account) || {};
  return f[account] = {xp: row.xp | 0, wins: row.wins | 0, losses: row.losses | 0, cur: 0, streak: row.streak | 0,
    base: {xp: row.xp | 0, wins: row.wins | 0}, fights: 0, rounds: 0, throws: 0, desync: 0, started: 0, ghosts: 0, runs: {}, at: Date.now()};
}
function fightSweep() {
  const now = Date.now();
  for (const [k, f] of FIGHTS) if (now - f.at > FIGHT_TTL) FIGHTS.delete(k);
}
async function fightStart(env, account, b) {
  if (!fairOn(env)) return json({error: "off"}, 503);
  fightSweep();
  const kind = b.kind === "arena" ? "arena" : "ranked";
  const dog = await fighterDog(env, account, b.dog);
  if (!dog) return json({error: "not_your_dog"}, 400);
  const save = (((await storeOf(env).saveGet(account)) || {}).data || {}).dogs || {};
  // the page's bond level, but never more than one above what its cloud save last said
  const saved = Math.max(1, (save[dog.id] || {}).lvl | 0 || 1), lvl = Math.max(1, Math.min(BOND_MAX, b.lvl | 0 || 1, saved + 1));
  const opp = await rivalOf(env, account, {...(b.opp || {}), lvl: b.oppLvl}, lvl, kind, b.stage).catch(() => null);
  if (!opp) return json({error: "bad_rival"}, 400);
  let def;
  try { def = await defOfUri(env, dog.id, dog.uri); } catch (e) { return json({error: "meta_unavailable"}, 503); }
  const bonus = ["fang", "hide", "spirit"].includes(b.bonus) && kind === "ranked" ? b.bonus : null;
  const pathA = cleanPath(b.path);
  const state = env.ENGINE.start(def, lvl, opp.def, opp.lvl, {bonusA: bonus, pathA, pathB: opp.path});
  // v37 hot streak: a ranked rival gets +2 health per heat level (every 5 verified wins in a row, max 3) — same as the page's heatUp
  const heat = kind === "ranked" ? heatOf(((await fairLoad(env, weekOf()))[account] || {}).cur) : 0;
  if (heat) { state.E.maxHp += 2 * heat; state.E.hp += 2 * heat; state.E.heat = heat; }
  const fid = rid(), wk = weekOf();
  FIGHTS.set(fid, {fid, account, kind, wk, state, at: Date.now(), rounds: 0, run: String(b.run || "").slice(0, 24) || null,
    stage: Math.max(0, Math.min(2, b.stage | 0)), rarer: RARITY_LIST.indexOf(opp.def.rarity) > RARITY_LIST.indexOf(def.rarity), starter: !!dog.starter, heat,
    dog: {t: tokenOfDef(def), as: dog.starter ? "starter" : dog.owner ? "loan" : "own"}, legE: !!opp.def.legendary && !def.legendary});
  const f = await fairLoad(env, wk), me = await fairRow(env, f, account, wk);
  me.started++; await fairSave(env, wk, f);
  return json({fid, hp: {P: state.P.maxHp, E: state.E.maxHp}, lvl: {P: lvl, E: opp.lvl}, heat});
}
async function fightRound(env, account, b) {
  const F = FIGHTS.get(String(b.fid || ""));
  if (!F || F.account !== account || F.state.over) return json({error: "no_such_fight"}, 404);
  const a = String(b.a || ""), e = String(b.b || "");
  if (!MOVE_RE.test(a) || !MOVE_RE.test(e)) return json({error: "bad_move"}, 400);
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  const r = env.ENGINE.round(F.state, a, e, seed);
  F.state = r.state; F.rounds++; F.at = Date.now();
  F.throws = (F.throws || 0) + (BEATS[a] === e ? 1 : 0);
  const out = {seed, hp: {P: r.state.P.hp, E: r.state.E.hp}, over: !!r.verdict};
  if (r.verdict) { out.verdict = r.verdict; out.dealt = Math.max(0, r.state.E.maxHp - r.state.E.hp); if (F.kind === "guest") out.vs = await vsDone(env, F, r.verdict); else out.boss = await fightDone(env, F, r.verdict, out.dealt); }
  return json(out);
}
async function fightDone(env, F, verdict, dealt) {
  FIGHTS.delete(F.fid);
  const f = await fairLoad(env, F.wk), me = await fairRow(env, f, F.account, F.wk), win = verdict === "YOU WIN", xp0 = me.xp;
  me.fights++; me.rounds += F.rounds; me.throws += F.throws || 0;
  me.cur = win ? me.cur + 1 : 0; me.streak = Math.max(me.streak, me.cur);
  if (F.kind === "ranked") {
    me.xp += win ? 30 + (F.rarer ? 10 : 0) + 5 * (F.heat || 0) : 12 + (F.rarer ? 10 : 0);
    win ? me.wins++ : me.losses++;
  } else {
    // arena: a knockout of three; the run's XP is booked when it ends, its wins and losses per fight
    const run = me.runs[F.run || F.fid] = me.runs[F.run || F.fid] || {won: 0, done: false};
    if (!run.done && F.stage === run.won) {
      if (win) { run.won++; me.wins++; } else me.losses++;
      if (!win || run.won >= 3) { run.done = true; me.xp += ARENA_XP[run.won]; }
    }
  }
  me.at = Date.now();
  if (F.dog && F.dog.t && me.xp > xp0) { me.dogs = me.dogs || {}; me.dogs[F.dog.t] = (me.dogs[F.dog.t] | 0) + me.xp - xp0; }   // week podium → career
  await fairSave(env, F.wk, f);
  const champ = F.kind === "arena" && win && F.stage === 2 && (me.runs[F.run || F.fid] || {}).won === 3;
  await dailyCount(env, F.account, champ ? "live" : null).catch(() => {});
  if (champ) await achGrant(env, F.account, "champ").catch(() => {});
  const boss = await bossHit(env, F.account, win, dealt, F.kind).catch(() => null);
  await careerFight(env, F, win, champ, boss).catch(() => {});
  return boss;
}
async function fightAbort(env, account, b) {
  const F = FIGHTS.get(String(b.fid || ""));
  if (F && F.account === account) {
    FIGHTS.delete(F.fid);
    if (b.why === "desync") { const f = await fairLoad(env, F.wk), me = await fairRow(env, f, account, F.wk); me.desync++; await fairSave(env, F.wk, f); }
  }
  return json({ok: true});
}
/* An arena tournament fought by ghosts (the player isn't signed up): the server runs it, AI against AI. */
async function fightGhost(env, account, b) {
  if (!fairOn(env)) return json({error: "off"}, 503);
  const sq = Array.isArray(b.squad) ? b.squad.slice(0, 3) : [], opps = Array.isArray(b.opps) ? b.opps.slice(0, 3) : [];
  if (!sq.length || opps.length < 3) return json({error: "bad_ghost"}, 400);
  const save = (((await storeOf(env).saveGet(account)) || {}).data || {}).dogs || {};
  const mine = [];
  for (const x of sq) {
    const dog = await fighterDog(env, account, x.id);
    if (!dog) return json({error: "not_your_dog"}, 400);
    const saved = Math.max(1, (save[dog.id] || {}).lvl | 0 || 1);
    mine.push({def: await defOfUri(env, dog.id, dog.uri), lvl: Math.max(1, Math.min(BOND_MAX, x.lvl | 0 || 1, saved + 1)), path: cleanPath(x.path)});
  }
  const lines = [];
  let won = 0;
  for (let r = 0; r < 3; r++) {
    const me = mine[r % mine.length], o = await rivalOf(env, account, {...opps[r], lvl: opps[r].lvl}, me.lvl, "arena", r).catch(() => null);
    if (!o) return json({error: "bad_rival"}, 400);
    const w = env.ENGINE.ghost(me.def, me.lvl, me.path, o.def, o.lvl, o.path, crypto.getRandomValues(new Uint32Array(1))[0]) === "YOU WIN";
    lines.push({r, w});
    if (!w) break;
    won++;
  }
  const wk = weekOf(), f = await fairLoad(env, wk), row = await fairRow(env, f, account, wk);
  row.ghosts++; row.wins += won; row.losses += won < 3 ? 1 : 0; row.xp += Math.round(ARENA_XP[won] / 2); row.at = Date.now();
  await fairSave(env, wk, f);
  await dailyCount(env, account, won === 3 ? "ghost" : null).catch(() => {});
  return json({won, lines});
}
/* What a page may post: never more than the verified week plus a little slack. */
async function fairCap(env, account, wk, b) {
  if (!fairOn(env) || wk < (env.FAIR_SINCE || "2026-10-19")) return b;
  const f = await fairLoad(env, wk), fresh = !f[account], me = await fairRow(env, f, account, wk);
  if (fresh) await fairSave(env, wk, f);
  const capped = {...b, xp: Math.min(b.xp, me.xp + FAIR_TOL.xp), wins: Math.min(b.wins, me.wins + FAIR_TOL.wins), streak: Math.min(b.streak, me.streak + FAIR_TOL.streak)};
  if (capped.xp < b.xp || capped.wins < b.wins) {
    me.over = {xp: b.xp, wins: b.wins, at: Date.now()};
    await fairSave(env, wk, f);
  }
  return capped;
}
/* The admin's view: per player the claimed week next to the verified one. */
async function adminFair(env, week) {
  const wk = /^\d{4}-\d{2}-\d{2}$/.test(week || "") ? week : weekOf(), f = await fairLoad(env, wk);
  const rows = await storeOf(env).weekRows(wk), names = await storeOf(env).profiles();
  return json({week: wk, on: fairOn(env), players: rows.filter(r => (r.xp | 0) + (r.wins | 0) > 0).map(r => {
    const v = f[r.account] || null;
    return {account: r.account, name: displayName(names, r.account), xp: r.xp | 0, wins: r.wins | 0,
      vxp: v ? v.xp : 0, vwins: v ? v.wins : 0, fights: v ? v.fights : 0, ghosts: v ? v.ghosts : 0, desync: v ? v.desync : 0,
      abandoned: v ? Math.max(0, v.started - v.fights) : 0, throwRate: v && v.rounds ? Math.round(100 * v.throws / v.rounds) : null,
      over: v && v.over ? v.over : null, flag: !v ? "no verified fights" : v.over ? "posted more than verified" : (v.rounds >= 60 && v.throws / v.rounds > .6) ? "rival throws too often" : null};
  }).sort((x, y) => y.xp - x.xp)});
}

/* ------------------------------------------------------------------ Discord */
/* DISCORD_WEBHOOK (a channel webhook URL) gets the game's news: week results, the boss, open Club
   challenges, the day's arena champions. Fire and forget — Discord being slow never slows the game. */
/* Channels: DISCORD_WEBHOOK_FIGHTS (#fights: highlights, clip of the day), DISCORD_WEBHOOK_STATS (#arena-stats:
   week results, daily summary, boss), DISCORD_WEBHOOK_CLUB (#search-arena-fight: open challenges); each falls back
   to DISCORD_WEBHOOK. */
const discordUrl = (env, ch) => String((ch === "fights" ? env.DISCORD_WEBHOOK_FIGHTS : ch === "stats" ? env.DISCORD_WEBHOOK_STATS : ch === "club" ? env.DISCORD_WEBHOOK_CLUB : "") || env.DISCORD_WEBHOOK || "");
function discord(env, text, ch) {
  const url = discordUrl(env, ch);
  if (!/^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\//.test(url)) return Promise.resolve(false);
  return fetch(url, {method: "POST", headers: {"content-type": "application/json"},
    body: JSON.stringify({username: "Bark Arena", content: String(text).slice(0, 1900), allowed_mentions: {parse: []}})})
    .then(r => r.ok).catch(() => false);
}
const GAME_URL = env => (env.RETURN_URL || "https://game.scrappyxrp.fun/").replace(/\/?$/, "/");

/* ------------------------------------------------------------------ extra ranked fights for a player */
/* Adds to whatever bonus is waiting (boss reward, invites, …); collected on the next kennel load. */
async function bonusAdd(env, account, n, note) {
  const st = storeOf(env), m = (await st.blobGet("tixbonus")) || {}, t = today(), b = m[account];
  const live = b && !b.claimed && t <= b.until;
  m[account] = live ? {...b, n: Math.min(15, b.n + n), note: String(note).slice(0, 160), from: b.from <= t ? b.from : t}
    : {n: Math.min(15, n), note: String(note).slice(0, 160), from: t, until: isoDay(Date.now() + BONUS_DAYS * 864e5), at: Date.now()};
  await st.blobSet("tixbonus", m);
}

/* ------------------------------------------------------------------ the weekly boss */
/* Every week one of the 20 hand-built Legendaries is the boss, with one health bar for everybody. Every
   refereed ranked or arena fight hits it with the damage the player's dog dealt in that fight (up to
   BOSS_DAY_CAP a player a day). Bring it down before Monday and everyone who hit it gets +3 ranked fights;
   the top three are named in the chat and on Discord. Its health grows with how hard the last one was hit. */
const BOSS_FIRST_HP = 4000, BOSS_DAY_CAP = 500, BOSS_REWARD = 3;
const weekIndex = wk => Math.round(Date.parse(wk + "T00:00:00Z") / (7 * 864e5));
async function bossGet(env, wk) {
  wk = wk || weekOf();
  const st = storeOf(env), k = "boss:" + wk;
  let b = await st.blobGet(k);
  if (!b) {
    const prev = await st.blobGet("boss:" + weekOf(new Date(Date.parse(wk + "T12:00:00Z") - 7 * 864e5)));
    const max = prev ? Math.round(Math.max(2500, Math.min(60000, (prev.dealt || 0) * 1.1)) / 50) * 50 : BOSS_FIRST_HP;
    const n = ((weekIndex(wk) % 20) + 20) % 20 + 1;
    b = {week: wk, n, name: env.ENGINE ? env.ENGINE.legName(n) : null, max, hp: max, dealt: 0, by: {}, day: {}, down: null, killer: null};
    await st.blobSet(k, b);
  }
  return b;
}
async function bossHit(env, account, win, dealt, kind) {
  const n = Math.max(0, Math.min(40, dealt | 0));
  if (!n) return null;
  const st = storeOf(env), b = await bossGet(env), dk = account + "|" + today();
  const room = Math.max(0, BOSS_DAY_CAP - (b.day[dk] || 0)), hit = Math.min(n, room);
  if (!hit) return {hit: 0, hp: b.hp, max: b.max};
  b.day[dk] = (b.day[dk] || 0) + hit;
  for (const k of Object.keys(b.day)) if (!k.endsWith(today())) delete b.day[k];
  b.by[account] = (b.by[account] || 0) + hit;
  b.dealt += hit;
  const was = b.hp;
  b.hp = Math.max(0, b.hp - hit);
  let fell = false;
  if (was > 0 && b.hp === 0) { b.down = Date.now(); b.killer = account; fell = true; }
  // halfway and the last quarter are announced once (chat + Discord), so more players join in early
  const mark = !fell && [50, 25].find(p => was > b.max * p / 100 && b.hp <= b.max * p / 100 && !(b.told || []).includes(p));
  if (mark) b.told = [...(b.told || []), mark];
  await st.blobSet("boss:" + b.week, b);
  if (mark) await bossMark(env, b, mark).catch(() => {});
  if (fell) { await achGrant(env, account, "bossfall").catch(() => {}); await bossDown(env, b).catch(() => {}); }
  return {hit, hp: b.hp, max: b.max, fell};
}
async function bossMark(env, b, p) {
  const who = b.name ? `${b.name} (Legendary #${b.n})` : `Legendary #${b.n}`;
  const left = Math.max(0, Math.ceil((Date.parse(weekOf() + "T00:00:00Z") + 7 * 864e5 - Date.now()) / 864e5));
  const line = p === 50 ? `is at HALF health` : `is down to its LAST QUARTER`;
  await chatSystem(env, `👹 The boss ${who} ${line} — ${b.hp} HP left, ${left} day${left === 1 ? "" : "s"} to go. Every ranked or arena fight hits it!`);
  await discord(env, `👹 **Boss alert:** ${who} ${line} — **${b.hp} / ${b.max} HP**, ${Object.keys(b.by).length} trainers on it, ${left} day${left === 1 ? "" : "s"} left.\n` +
    `Every ranked or arena fight hits it. Bring it down before Monday: everyone who hit it gets +${BOSS_REWARD} ranked fights. ${GAME_URL(env)}`, "stats");
}
async function bossDown(env, b) {
  const names = await storeOf(env).profiles(), name = a => displayName(names, a);
  const top = Object.entries(b.by).sort((x, y) => y[1] - x[1]).slice(0, 3);
  for (const a of Object.keys(b.by)) await bonusAdd(env, a, BOSS_REWARD, `The boss is down! Thanks for the bites: +${BOSS_REWARD} ranked fights.`);
  const who = b.name ? `${b.name} (Legendary #${b.n})` : `Legendary #${b.n}`;
  await chatSystem(env, `👹 The boss ${who} is DOWN — final blow by ${name(b.killer)}! Everyone who hit it gets +${BOSS_REWARD} ranked fights. Top damage: ${top.map(([a, d]) => name(a) + " " + d).join(", ")}.`);
  await discord(env, `👹 **The weekly boss is down!** ${who} fell after ${Object.keys(b.by).length} trainers dealt ${b.dealt} damage.\n` +
    `🗡️ Final blow: **${name(b.killer)}**\n🏅 Top damage: ${top.map(([a, d], i) => `${["🥇", "🥈", "🥉"][i]} ${name(a)} (${d})`).join(" · ")}\n` +
    `Everyone who hit it gets +${BOSS_REWARD} ranked fights. ${GAME_URL(env)}`, "stats");
}
async function bossPublic(env, account) {
  const b = await bossGet(env), names = await storeOf(env).profiles();
  return {week: b.week, n: b.n, name: b.name, max: b.max, hp: b.hp, dealt: b.dealt, players: Object.keys(b.by).length,
    top: Object.entries(b.by).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([a, d]) => ({name: displayName(names, a), dmg: d, ...(isTeam(env, a) ? {team: true} : {})})),
    down: b.down, killer: b.killer ? displayName(names, b.killer) : null, reward: BOSS_REWARD, ...(account ? {mine: b.by[account] || 0} : {})};
}

/* ------------------------------------------------------------------ Scrappy Dash (mini game) */
/* A one-tap endless runner in the game page (tab "Dash"): the dog flies a sleigh over the roofs — after
   Christmas a rocket to the moon, same mechanics. /dash/start hands out a run id and a seed; the page plays the
   deterministic simulation (the //@dash section of public/index.html) and sends back its inputs; /dash/end replays
   the run on the server (env.DASH from fight-engine.js) and books the server's score — a faked score or input log
   doesn't survive the replay. Each player's best run per UTC day (blob `dashday:<day>`) and per week (`dash:<week>`).
   Advent Dash: DASH_ADVENT (default 2026-12-01) + 24 days — a prize for the best run of each day, and the overall
   ranking (the daily bests added up) after the 24th. Finished days/the season are frozen into results
   `dash-<day>` / `dash-grand-<from>` and sent like the weekly prizes (Xaman offer from the treasury). */
const DASH_RATE = 260, DASH_SLACK = 500;            // fallback check without the replay engine (Cloudflare path)
const DASH_RUN_TTL = 2 * 3600;                      // a run id is good for 2 hours
const DASH_RUNS = new Map();                        // run ids on Node (in memory); the Cloudflare path uses KV
const dashKV = env => env.KV && !env.STORE ? env.KV : null;
/* Two looks of the same game, each with its own opening day (owner, 23 Oct): Rocket Dash from 1 Nov 2026
   (env DASH_OPEN_ROCKET), Sleigh Dash from the Advent start (DASH_OPEN_SLEIGH, default DASH_ADVENT = 1 Dec).
   Both share one board — the simulation is the same. Before a skin opens, a tester with DASH_TEST_CODE (or a team
   wallet) can fly it: the run is replayed but never booked. */
const dashDay = (v, d) => /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : d;
const dashOpens = env => ({rocket: dashDay(env.DASH_OPEN_ROCKET, "2026-11-01"), sleigh: dashDay(env.DASH_OPEN_SLEIGH, dashAdvent(env).from)});
const dashIsOpen = (env, skin) => Date.now() >= Date.parse(dashOpens(env)[skin] + "T00:00:00Z");
// the look a new visitor sees first: DASH_THEME if set, else the sleigh from its opening day for 27 days (1–27 Dec),
// the rocket the rest of the year. Both stay playable; only the default changes.
const dashXmas = env => { const t = Date.parse(dashOpens(env).sleigh + "T00:00:00Z"); return Date.now() >= t && Date.now() < t + 27 * 864e5; };
// after those days the Sleigh is out of the game (owner, 28 Dec) until DASH_OPEN_SLEIGH names a new opening day; its board stays
// readable (?skin=sleigh) for the Advent winners on the website
const dashSleighOut = env => Date.now() >= Date.parse(dashOpens(env).sleigh + "T00:00:00Z") + 27 * 864e5;
const dashTheme = env => dashSleighOut(env) ? "rocket" : ["sleigh", "rocket"].includes(env.DASH_THEME) ? env.DASH_THEME : dashXmas(env) ? "sleigh" : "rocket";
function dashCodeOk(env, code) {
  // the owner's tester code (23 Oct); env DASH_TEST_CODE replaces it, DASH_TEST_CODE=off switches testing off
  const want = env.DASH_TEST_CODE === "off" ? "" : String(env.DASH_TEST_CODE || "scrappy589"), got = String(code || "");
  if (want.length < 4 || got.length !== want.length) return false;
  let d = 0; for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}
// a tester's code check from the page (open, no wallet needed); 8 wrong tries per address and hour
async function dashCode(env, req, b) {
  const ip = (req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "?").split(",")[0].trim();
  const k = "dashcode:" + ip, n = env.KV ? +((await env.KV.get(k)) || 0) : 0;
  if (n >= 8) return json({ok: false, error: "slow_down"}, 429);
  if (dashCodeOk(env, b.code)) return json({ok: true, opens: dashOpens(env)});
  if (env.KV) await env.KV.put(k, String(n + 1), {expirationTtl: 3600});
  return json({ok: false, error: "bad_code"}, 403);
}
const dayAdd = (d, k) => new Date(Date.parse(d + "T12:00:00Z") + k * 864e5).toISOString().slice(0, 10);
function dashAdvent(env) {
  const from = /^\d{4}-\d{2}-\d{2}$/.test(env.DASH_ADVENT || "") ? env.DASH_ADVENT : "2026-12-01";
  const n = Math.round((Date.parse(today() + "T12:00:00Z") - Date.parse(from + "T12:00:00Z")) / 864e5) + 1;
  const cl = (v, a, b, d) => Math.max(a, Math.min(b, Math.floor(+v) || d));
  // the overall ranking's prizes, one rarity per place (owner: 1st Epic, 2nd + 3rd Rare, 4th + 5th Uncommon)
  const grand = String(env.DASH_GRAND_PRIZES || "Epic,Rare,Rare,Uncommon,Uncommon").split(",").map(x => x.trim()).filter(Boolean).slice(0, 10);
  return {from, to: dayAdd(from, 23), n, on: n >= 1 && n <= 24, done: n > 24,
    dayPrize: env.DASH_DAY_PRIZE || "a Pixel Scrappy", dayPlaces: cl(env.DASH_DAY_PLACES, 1, 5, 1),
    grand, grandPlaces: grand.length, bonus: DASH_BONUS};
}
/* Flying your own Pixel Scrappy adds a little to the run's score, by its rarity — kept small (max +10 %) so players
   without one still win with a better run. Borrowed, starter and demo dogs fly without it. The server looks the dog
   up in the player's holdings itself. */
const DASH_BONUS = {Common: 5, Uncommon: 6, Rare: 7, Epic: 8, Legendary: 10, Mythic: 10};
async function dashBonusOf(env, account, dogId) {
  const own = (((await storeOf(env).allHoldings())[account] || {}).dogs || []).find(d => d.id === String(dogId || ""));
  if (!own) return {bonus: 0};
  const token = +((own.uri || "").match(/(\d+)\.json$/) || [])[1] || 0;
  let rarity = token >= 1 && token <= 20 ? "Legendary" : null;
  if (!rarity) try { rarity = (await defOfUri(env, own.id, own.uri)).rarity; } catch {}
  rarity = DASH_BONUS[rarity] ? rarity : "Common";
  return {bonus: DASH_BONUS[rarity], rarity};
}
const dashBoosted = (raw, bonus) => Math.floor(raw * (100 + (bonus || 0)) / 100);
async function dashRunPut(env, id, v) {
  if (dashKV(env)) return env.KV.put("dashrun:" + id, JSON.stringify(v), {expirationTtl: DASH_RUN_TTL});
  DASH_RUNS.set(id, v);
  for (const [k, r] of DASH_RUNS) if (Date.now() - r.at > DASH_RUN_TTL * 1000) DASH_RUNS.delete(k);
}
async function dashRunPeek(env, id) {
  if (!/^[0-9a-f]{18}$/.test(id || "")) return null;
  if (dashKV(env)) { const v = await env.KV.get("dashrun:" + id, "json").catch(() => null); return v && typeof v === "object" ? v : null; }
  return DASH_RUNS.get(id) || null;
}
async function dashRunTake(env, id) {
  if (!/^[0-9a-f]{18}$/.test(id || "")) return null;
  if (dashKV(env)) { const v = await env.KV.get("dashrun:" + id, "json"); if (v) await env.KV.put("dashrun:" + id, "0", {expirationTtl: 60}); return v || null; }
  const v = DASH_RUNS.get(id); DASH_RUNS.delete(id); return v || null;
}
const dashDog = d => {
  if (!d || typeof d !== "object") return null;
  const name = String(d.name || "").replace(/[^\w #.'-]/g, "").slice(0, 24);
  const token = Number.isInteger(d.token) && d.token > 0 && d.token <= 5000 ? d.token : null;
  return name || token ? {name, token} : null;
};
async function dashStart(env, account, b) {
  const skin = ["sleigh", "rocket"].includes(b.skin) && !(b.skin === "sleigh" && dashSleighOut(env)) ? b.skin : dashTheme(env);   // a page still open on the Sleigh books as Rocket
  let test = false;
  if (!dashIsOpen(env, skin)) {
    if (!dashCodeOk(env, b.code) && !isTeam(env, account)) return json({error: "not_open", skin, opens: dashOpens(env)[skin]}, 403);
    test = true;   // before the opening: replayed, never booked
  }
  const id = rid(), seed = crypto.getRandomValues(new Uint32Array(1))[0];
  const {bonus, rarity} = await dashBonusOf(env, account, b.dogId);
  await dashRunPut(env, id, {a: account, at: Date.now(), dog: dashDog(b.dog), seed, bonus, skin, ...(test ? {test: true} : {})});
  return json({id, seed, bonus, rarity: rarity || null, theme: skin, ...(test ? {test: true} : {})});
}
// the player's inputs: [Δtick, code, …] (code 1 press, 0 release, 2 drop) → absolute [tick, code, …]
function dashInputs(d) {
  if (!Array.isArray(d) || d.length > 40000 || d.length % 2) return null;
  const out = []; let t = 0;
  for (let i = 0; i < d.length; i += 2) {
    const dt = d[i], c = d[i + 1];
    if (!Number.isInteger(dt) || dt < 0 || ![0, 1, 2].includes(c)) return null;
    t += dt; if (t < 1) return null; out.push(t, c);
  }
  return out;
}
async function dashBook(env, key, account, score, dog) {
  const st = storeOf(env), m = (await st.blobGet(key)) || {};
  const r = m[account] = m[account] || {best: 0, runs: 0};
  r.runs++;
  const pb = score > r.best;
  if (pb) { r.best = score; r.dog = dog; r.at = Date.now(); }
  await st.blobSet(key, m);
  return {pb, best: r.best, rank: dashRank(m, account), players: Object.keys(m).length};
}
async function dashEnd(env, account, b) {
  const run = await dashRunTake(env, String(b.id || ""));
  if (!run || run.a !== account) return json({error: "no_run"}, 400);
  const elapsed = Date.now() - run.at;
  let score;
  if (env.DASH && run.seed != null) {
    const inp = dashInputs(b.inp), ticks = Math.floor(+b.ticks || 0), W = b.w === 340 ? 340 : 480, PX = W === 340 ? 84 : 110;
    if (!inp) return json({error: "bad_input"}, 400);
    if (ticks < 1 || ticks * 1000 / 60 > elapsed + 3000) return json({error: "bad_time"}, 400);
    const r = env.DASH.replay(run.seed, W, PX, inp, ticks);
    if (!r.over || r.ticks !== ticks || r.score !== Math.floor(+b.score)) {
      console.log("dash desync", account, JSON.stringify({ticks, client: b.score, server: r}));
      return json({error: "desync"}, 409);
    }
    score = dashBoosted(r.score, run.bonus);
  } else {
    const ms = Math.max(0, +b.ms || (+b.ticks || 0) * 1000 / 60); score = Math.floor(+b.score || 0);
    if (!(ms >= 1000) || ms > elapsed + 3000) return json({error: "bad_time"}, 400);
    if (!(score >= 0) || score > DASH_RATE * ms / 1000 + DASH_SLACK) return json({error: "bad_score"}, 400);
  }
  if (run.test) return json({ok: true, test: true, score, raw: Math.floor(+b.score || 0), bonus: run.bonus || 0});
  const day = new Date(run.at).toISOString().slice(0, 10), A = dashAdvent(env);
  const K = dashBoardKeys(run.skin);
  const d = await dashBook(env, K.day + day, account, score, run.dog);
  await dashBook(env, K.week + weekOf(new Date(run.at)), account, score, run.dog);
  const out = {ok: true, score, raw: Math.floor(+b.score || 0), bonus: run.bonus || 0, ...d};
  if (run.skin !== "rocket" && day >= A.from && day <= A.to) { const o = await dashOverall(env, A), me = o[account]; out.total = me.total; out.totalRank = dashRankBy(o, account, "total"); }
  return json(out);
}
const dashRank = (m, a) => !m[a] ? null : 1 + Object.values(m).filter(r => r.best > m[a].best || (r.best === m[a].best && r.at < m[a].at)).length;
const dashRankBy = (m, a, k) => !m[a] ? null : 1 + Object.values(m).filter(r => r[k] > m[a][k] || (r[k] === m[a][k] && r.at < m[a].at)).length;
// the Advent overall ranking: every player's best run of each season day, added up (up to today)
async function dashOverall(env, A) {
  const st = storeOf(env), tot = {}, last = A.done ? A.to : today();
  for (let k = 0; k < 24; k++) {
    const d = dayAdd(A.from, k); if (d > last) break;
    const m = (await st.blobGet("dashday:" + d)) || {};
    for (const [a, r] of Object.entries(m)) if (r.best > 0) {
      const t = tot[a] = tot[a] || {total: 0, days: 0, at: 0};
      t.total += r.best; t.days++; t.at = Math.max(t.at, r.at || 0);
    }
  }
  return tot;
}
const dashSort = (m, k) => Object.entries(m).filter(([, r]) => r[k] > 0).sort((x, y) => y[1][k] - x[1][k] || (x[1].at || 0) - (y[1].at || 0));
const dashRows = (env, names, account, list, k, n) => list.slice(0, n).map(([a, r]) => ({name: displayName(names, a), score: r[k], ...(r.dog ? {dog: r.dog} : {}),
  ...(r.days ? {days: r.days} : {}), ...(isTeam(env, a) ? {team: true} : {}), ...(isGuest(a) ? {guest: true} : {}), ...(a === account ? {you: true} : {})}));
/* Guests fly Dash too (owner, 2 Nov): without a wallet the page sends a device id (`guest`, 16 hex) and, after the
   run, a name. The run is replayed like everyone's and counts in the rankings as `g:<id>`, marked GUEST. A guest name
   follows the player-name rules and may not be a registered player's name or another guest's (blob `dashguests`
   {id: {name, at}}). Prizes need a wallet to send the NFT to, so guests never take a prize place. */
const isGuest = a => typeof a === "string" && a.startsWith("g:");
const GUEST_RE = /^[0-9a-f]{16}$/;
const DASH_GUESTS_PER_IP = 3;                        // new guest ids per address and day
async function dashNames(env) {
  const st = storeOf(env), g = (await st.blobGet("dashguests")) || {}, out = {...(await st.profiles())};
  for (const [id, x] of Object.entries(g)) out["g:" + id] = {name: x.name};
  return out;
}
const prizeable = (env, a) => !isTeam(env, a) && !isGuest(a);
async function dashGuestStart(env, req, b) {
  const id = String(b.guest || ""); if (!GUEST_RE.test(id)) return json({error: "bad_guest"}, 400);
  const known = ((await storeOf(env).blobGet("dashguests")) || {})[id];
  if (!known && env.KV) {
    const ip = (req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "?").split(",")[0].trim();
    const k = "dashgip:" + ip + ":" + today(), seen = JSON.parse((await env.KV.get(k)) || "[]");
    if (!seen.includes(id)) {
      if (seen.length >= DASH_GUESTS_PER_IP) return json({error: "slow_down"}, 429);
      seen.push(id); await env.KV.put(k, JSON.stringify(seen), {expirationTtl: 86400});
    }
  }
  return dashStart(env, "g:" + id, {...b, dogId: null});
}
async function dashGuestEnd(env, b) {
  const id = String(b.guest || ""); if (!GUEST_RE.test(id)) return json({error: "bad_guest"}, 400);
  const name = String(b.name || "").replace(/\s+/g, " ").trim();
  if (!name) {                                       // a tester's run (before the opening) needs no name: it is never booked
    const run = await dashRunPeek(env, String(b.id || ""));
    return run && run.test ? dashEnd(env, "g:" + id, b) : json({error: "bad_name"}, 400);
  }
  if (!NAME_RE.test(name) || /^r[1-9A-HJ-NP-Za-km-z]{5,}/.test(name)) return json({error: "bad_name"}, 400);
  const st = storeOf(env), lc = name.toLowerCase();
  // checked before the run is taken, so a refused name can be changed and sent again
  if (Object.values(await st.profiles()).some(x => x && x.name && x.name.toLowerCase() === lc)) return json({error: "name_taken"}, 409);
  const g = (await st.blobGet("dashguests")) || {};
  if (Object.entries(g).some(([o, x]) => o !== id && x.name.toLowerCase() === lc)) return json({error: "name_taken"}, 409);
  const r = await dashEnd(env, "g:" + id, b);
  if (r.status === 200 && (!g[id] || g[id].name !== name)) { g[id] = {name, at: Date.now()}; await st.blobSet("dashguests", g); }
  return r;
}
/* Rocket Dash is ranking only (owner, 23 Oct): its runs go to their own boards (`rdashday:` / `rdash:`), no calendar,
   no prizes. Sleigh Dash keeps `dashday:` / `dash:`, which the Advent calendar and its prizes are built on. */
const dashBoardKeys = skin => skin === "rocket" ? {day: "rdashday:", week: "rdash:"} : {day: "dashday:", week: "dash:"};
async function dashBoard(env, account, skinQ) {
  const skin = ["sleigh", "rocket"].includes(skinQ) ? skinQ : dashTheme(env), K = dashBoardKeys(skin);
  const st = storeOf(env), names = await dashNames(env), day = today(), yday = dayAdd(day, -1), A = dashAdvent(env);
  const m = (await st.blobGet(K.day + day)) || {}, y = (await st.blobGet(K.day + yday)) || {}, w = (await st.blobGet(K.week + weekOf())) || {};
  const out = {theme: dashTheme(env), skin, opens: dashOpens(env), day,
    today: {top: dashRows(env, names, account, dashSort(m, "best"), "best", 10), players: Object.keys(m).length},
    yesterday: {day: yday, top: dashRows(env, names, account, dashSort(y, "best"), "best", 3)},
    week: {top: dashRows(env, names, account, dashSort(w, "best"), "best", 10)}};
  if (account) out.today.mine = m[account] ? {best: m[account].best, runs: m[account].runs, rank: dashRank(m, account)} : {best: 0, runs: 0, rank: null};
  if (skin === "rocket") return out;
  // the Advent calendar and, once it runs, the overall ranking
  const adv = {...A, days: []}, plan = await dashPlan(env);
  // the overall prizes show only what can be won (place + rarity) — the Scrappy itself stays a surprise
  adv.grandPrizes = A.grand.map((want, i) => ({place: i + 1, rarity: want}));
  if (A.done) {
    const rec = await st.resultGet("dash-grand-" + A.from);
    if (rec) adv.grandWon = rec.winners.map(w => { const x = rec.prizes[w.place]; return {place: w.place, name: w.name, score: w.score, want: w.want,
      ...(x && x.token ? {token: x.token} : {}), status: x ? x.status : "pending", key: rec.week}; });
  }
  for (let k = 0; k < 24; k++) {
    const d = dayAdd(A.from, k), state = d < day ? "past" : d === day ? "today" : "future", row = {day: d, n: k + 1, state};
    const pl = plan["dash-" + d]; if (pl) row.prize = {token: pl.token, rarity: pl.rarity};
    if (state === "past") {    // a frozen day: who won, and whether the prize is out / collected (the website claims it)
      const rec = await st.resultGet("dash-" + d), w = rec && rec.winners && rec.winners[0], x = rec && rec.prizes && rec.prizes["1"];
      if (w) row.won = {name: w.name, score: w.score, ...(x && x.token ? {token: x.token} : {}), status: x ? x.status : "pending", key: "dash-" + d, place: "1"};
    }
    if (state !== "future") {
      const dm = d === day ? m : d === yday ? y : ((await st.blobGet("dashday:" + d)) || {});
      const top = dashSort(dm, "best").find(([a]) => prizeable(env, a));
      if (top) row.winner = {name: displayName(names, top[0]), score: top[1].best};
      if (account && dm[account]) row.mine = dm[account].best;
    }
    adv.days.push(row);
  }
  if (A.on || A.done) {
    const o = await dashOverall(env, A);
    adv.overall = {top: dashRows(env, names, account, dashSort(o, "total"), "total", 10), players: Object.keys(o).length};
    if (account) adv.overall.mine = o[account] ? {total: o[account].total, days: o[account].days, rank: dashRankBy(o, account, "total")} : {total: 0, days: 0, rank: null};
  }
  out.advent = adv;
  return out;
}
/* Freezing a finished day (30 min after its end, so runs started before midnight are in) and the whole season
   (after the 24th). The record looks like a week's result, so claiming and the Xaman flow work unchanged. */
const DASH_FREEZE_MS = 30 * 60 * 1000;
async function dashResult(env, key) {
  const st = storeOf(env), A = dashAdvent(env);
  let rec = await st.resultGet(key); if (rec) return rec;
  const grand = key === "dash-grand-" + A.from, day = grand ? A.to : key.slice(5);
  if (!grand && !(/^\d{4}-\d{2}-\d{2}$/.test(day) && day >= A.from && day <= A.to)) return null;
  if (Date.now() < Date.parse(day + "T00:00:00Z") + 864e5 + DASH_FREEZE_MS) return null;
  const names = await dashNames(env), m = grand ? await dashOverall(env, {...A, done: true}) : ((await st.blobGet("dashday:" + day)) || {});
  const k = grand ? "total" : "best", list = dashSort(m, k), places = grand ? A.grandPlaces : A.dayPlaces;
  const n = Math.round((Date.parse(day) - Date.parse(A.from)) / 864e5) + 1;
  const winners = list.filter(([a]) => prizeable(env, a)).slice(0, places).map(([a, r], i) => ({place: String(i + 1), account: a, name: displayName(names, a), score: r[k],
    ...(grand ? {want: A.grand[i]} : {})}));
  const label = grand ? `Advent Dash overall ranking (${A.from} – ${A.to})` : `Advent Dash day ${n} (${day})`;
  const players = list.slice(0, 20).map(([a, r]) => ({name: displayName(names, a), score: r[k], ...(isTeam(env, a) ? {team: true} : {}), ...(isGuest(a) ? {guest: true} : {})}));
  const canon = JSON.stringify({key, label, players, winners: winners.map(w => ({place: w.place, name: w.name, score: w.score, ...(w.want ? {prize: w.want} : {})}))});
  rec = {week: key, kind: "dash", label, json: canon, sha256: await sha256hex(canon), winners, prizes: {}, frozen: Date.now()};
  await st.resultSet(key, rec);
  return rec;
}
/* The prize plan: which treasury Scrappy each Advent day (place 1) and each overall place gets, so the calendar can
   show what there is to win. blob `dashplan:<from>` {"dash-<day>": {nftId, token, rarity}, "grand-<place>": {…}}.
   "Auto" fills it from the treasury: the overall places get the rarity they're promised, the days the rest — the
   most common first, so the calendar gets better towards Christmas. Hand-built Legendaries #1–20 are never planned. */
async function dashPlan(env) { return (await storeOf(env).blobGet("dashplan:" + dashAdvent(env).from)) || {}; }
async function adminDashPlan(env, b) {
  const A = dashAdvent(env), T = (await treasuryFree(env)).filter(n => !n.handmade), byId = Object.fromEntries(T.map(n => [n.nftId, n]));
  const keys = [...Array.from({length: 24}, (_, k) => "dash-" + dayAdd(A.from, k)), ...A.grand.map((_, i) => "grand-" + (i + 1))];
  const old = await dashPlan(env), plan = {};
  // a prize that already went out (frozen day / season with an offer) is fixed in the plan, whatever was planned
  for (const k of keys) {
    const rk = k.startsWith("grand-") ? "dash-grand-" + A.from : k, pl = k.startsWith("grand-") ? k.slice(6) : "1";
    const rec = await storeOf(env).resultGet(rk), x = rec && rec.prizes && rec.prizes[pl];
    if (x && x.nftId && ["signing", "offered", "claimed"].includes(x.status)) old[k] = {nftId: x.nftId, token: x.token, rarity: (old[k] || {}).rarity || null, sent: x.at || Date.now()};
  }
  const keep = k => old[k] && (old[k].sent || byId[old[k].nftId]);     // planned pieces already sent stay as they are
  if (b && b.auto) {
    for (const k of keys) if (keep(k)) plan[k] = old[k];
    const taken = new Set(Object.values(plan).map(x => x.nftId)), free = () => T.filter(n => !taken.has(n.nftId));
    A.grand.forEach((want, i) => { const k = "grand-" + (i + 1); if (plan[k]) return;
      const n = free().find(x => (x.rarity || "").toLowerCase() === want.toLowerCase()); if (n) { plan[k] = n; taken.add(n.nftId); } });
    const rest = free().sort((a, b) => (a.rank || 0) - (b.rank || 0) || (a.token || 0) - (b.token || 0));
    for (const k of keys.slice(0, 24)) if (!plan[k] && rest.length) { const n = rest.shift(); plan[k] = n; taken.add(n.nftId); }
  } else if (b && b.plan && typeof b.plan === "object") {
    const seen = new Set();
    for (const k of keys) {
      if (keep(k) && old[k].sent) { plan[k] = old[k]; seen.add(old[k].nftId); continue; }
      const id = b.plan[k]; if (!id) continue;
      if (!byId[id]) return json({error: "not_in_treasury", key: k}, 400);
      if (seen.has(id)) return json({error: "duplicate", key: k}, 400);
      seen.add(id); plan[k] = byId[id];
    }
  } else return json({error: "bad_request"}, 400);
  for (const k of Object.keys(plan)) { const n = plan[k]; plan[k] = {nftId: n.nftId, token: n.token, rarity: n.rarity, ...(n.sent ? {sent: n.sent} : {})}; }
  await storeOf(env).blobSet("dashplan:" + A.from, plan);
  return json({ok: true, plan});
}
/* Claiming without signing in (the website): the offer only lets the winner's wallet accept it, so anybody may ask
   for the Xaman request — only the winner can sign it. */
async function dashPublicClaim(env, b) {
  const key = String(b.key || ""), place = String(b.place || "1");
  const rec = key.startsWith("dash-") ? await storeOf(env).resultGet(key) : null, x = rec && rec.prizes[place];
  if (!x) return json({error: "no_prize"}, 404);
  if (x.status === "claimed") return json({state: "claimed"});
  if (x.status !== "offered") return json({error: "not_sent_yet"}, 409);
  return claimPrize(env, x.account, {week: key, place});
}
async function dashClaimStatus(env, uuid) {
  const pend = env.KV && /^[\w-]{6,64}$/.test(uuid || "") ? await env.KV.get(`xpay:${uuid}`, "json") : null;
  if (!pend || pend.kind !== "accept" || !String(pend.week).startsWith("dash-")) return json({error: "unknown_payload"}, 404);
  return xamanResolve(env, uuid, pend.account);
}
const dashKeys = env => { const A = dashAdvent(env); return [...Array.from({length: 24}, (_, k) => "dash-" + dayAdd(A.from, k)), "dash-grand-" + A.from]; };
async function adminDash(env) {
  const A = dashAdvent(env), names = await storeOf(env).profiles(), out = [];
  for (const key of dashKeys(env)) {
    const grand = key.startsWith("dash-grand-"), day = grand ? A.to : key.slice(5);
    if (day > today()) continue;
    const rec = await dashResult(env, key);
    if (!rec) {   // still running: who leads
      const m = grand ? await dashOverall(env, A) : ((await storeOf(env).blobGet("dashday:" + day)) || {});
      const kk = grand ? "total" : "best", lead = dashSort(m, kk).filter(([a]) => !isTeam(env, a)).slice(0, grand ? A.grandPlaces : 3).map(([a, r]) => ({name: displayName(names, a), account: a, score: r[kk]}));
      out.push({key, day, grand, open: true, lead});
      continue;
    }
    out.push({key, day, grand, label: rec.label, sha256: rec.sha256, winners: rec.winners.map(w => ({...w, ...(rec.prizes[w.place] || {})}))});
  }
  let treasury = [], treasuryError = null;
  try { treasury = await treasuryFree(env); } catch (e) { treasuryError = String(e.message); }
  const have = {}; for (const n of treasury) if (!n.handmade) have[n.rarity || "?"] = (have[n.rarity || "?"] || 0) + 1;
  const needGrand = {}; for (const g of A.grand) needGrand[g] = (needGrand[g] || 0) + 1;
  return json({advent: A, results: out, plan: await dashPlan(env), treasury, treasuryError, have, needGrand, needDays: 24 * A.dayPlaces,
    xaman: !!(env.XUMM_API_KEY && env.XUMM_API_SECRET)});
}
async function adminDashPrize(env, b) {
  const key = String(b.key || ""), rec = key.startsWith("dash-") ? await dashResult(env, key) : null;
  if (!rec) return json({error: "not_closed"}, 409);
  const place = String(b.place || ""), win = (rec.winners || []).find(w => w.place === place);
  if (!win) return json({error: "no_such_prize"}, 404);
  if (["offered", "claimed"].includes((rec.prizes[place] || {}).status)) return json({error: "already_offered"}, 409);
  const nft = (await accountNfts(env, env.ISSUER)).find(n => n.nft_id === String(b.nftId || ""));
  if (!nft) return json({error: "not_in_treasury"}, 404);
  const token = +(nft.uri.match(/(\d+)\.json$/) || [])[1] || null;
  rec.prizes[place] = {account: win.account, nftId: nft.nft_id, token, status: "signing"};
  await storeOf(env).resultSet(key, rec);
  { const plan = await dashPlan(env), pk = key.startsWith("dash-grand-") ? "grand-" + place : place === "1" ? key : null;
    if (pk && plan[pk] && plan[pk].nftId === nft.nft_id) { plan[pk].sent = Date.now(); await storeOf(env).blobSet("dashplan:" + dashAdvent(env).from, plan); } }
  return xamanPayload(env, {TransactionType: "NFTokenCreateOffer", Account: env.ISSUER, NFTokenID: nft.nft_id,
      Amount: "0", Flags: 1, Destination: win.account},
    `${rec.label}, place ${place}: Pixel Scrappy #${token} for ${win.name}. A free sell offer only this player can accept.`,
    env.ISSUER, {kind: "offer", week: key, place});
}

/* ------------------------------------------------------------------ starter dogs */
/* A player who signs in without a Pixel Scrappy gets a starter dog for STARTER_DAYS: one of the treasury's
   (the issuer wallet's) non-Legendary pieces, shared — every starter trainer keeps their own bond with it.
   The NFT never moves. They fight ranked and arena and climb the ladder like everyone, only the weekly NFT
   prizes are for players with a Scrappy of their own. Once only; it ends early when they get their own. */
const STARTER_DAYS = 7;
async function treasuryList(env) {
  const k = "treasury:list", c = env.KV ? await env.KV.get(k, "json") : null;
  if (c) return c;
  let list = [];
  try { list = (await accountNfts(env, env.ISSUER)).map(n => ({id: n.nft_id, uri: n.uri, t: +((n.uri.match(/(\d+)\.json$/) || [])[1]) || 0}))
    .filter(n => n.t > 20); } catch (e) {}
  if (env.KV) await env.KV.put(k, JSON.stringify(list), {expirationTtl: 3600});
  return list;
}
const hashOf = s => { let h = 2166136261 >>> 0; for (const ch of s) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h; };
async function starterOf(env, account, create) {
  const st = storeOf(env), m = (await st.blobGet("starters")) || {}, hold = ((await st.allHoldings())[account] || {}).tokens || [];
  if (hold.length) return null;                                              // their own dog: no starter needed
  let s = m[account];
  if (!s && create && !isTeam(env, account)) {
    const list = await treasuryList(env), h = hashOf(account);
    const t = list.length ? null : 21 + (h % 4980);
    const dog = list.length ? list[h % list.length] : {id: "starter-" + t, uri: (env.COLLECTION_BASE || COLLECTION_BASE) + t + ".json", t};
    s = m[account] = {dog: {id: dog.id, uri: dog.uri, t: dog.t}, start: Date.now(), end: Date.now() + STARTER_DAYS * 864e5};
    await st.blobSet("starters", m);
  }
  return s && !s.ended && Date.now() < s.end ? s : null;
}
async function starterInfo(env, account) {
  const m = (await storeOf(env).blobGet("starters")) || {}, s = m[account];
  return s ? {had: true, end: s.end, t: s.dog.t, active: !!(await starterOf(env, account))} : {had: false};
}
const starterWeek = (s, wk) => !!s && s.start < Date.parse(wk + "T00:00:00Z") + 7 * 864e5 && s.end > Date.parse(wk + "T00:00:00Z");

/* ------------------------------------------------------------------ achievements */
/* Badges a trainer earns. The page knows most of them (first win, giant killer, streaks, bond …) and reports
   them; a few only the server can see (a podium week, a recruited friend). Shown in the kennel, and the
   count next to the name on the ladder. */
const ACH_IDS = ["first", "upset", "legend", "streak5", "streak10", "champ", "bond5", "bond10", "fights50", "fights250",
  "club", "pack", "boss", "bossfall", "kennel3", "recruiter", "podium",
  // v35: next tiers + badges for weekly badges
  "streak20", "streak30", "bond15", "bond20", "fights500", "fights1000", "club10", "kennel10", "weekly5", "weekly20",
  // v36: trait album
  "album50", "albumset", "albumall"];
// weekly badges: wk:<monday>:<challenge> — only for this week or the one before (late syncs)
const WEEKLY_C = ["win10", "win25", "fight40", "upset3", "leg2", "ko5", "clutch2", "flaw2", "abil15", "champ1", "boss5", "streak7"];
const achOk = id => ACH_IDS.includes(id) || (m => !!m && WEEKLY_C.includes(m[2]) && (m[1] === weekOf() || m[1] === weekOf(new Date(Date.now() - 7 * 864e5))))(/^wk:(\d{4}-\d{2}-\d{2}):([a-z0-9]+)$/.exec(String(id)));
async function achGrant(env, account, id) {
  const st = storeOf(env), m = (await st.blobGet("ach")) || {};
  const me = m[account] = m[account] || {};
  if (me[id]) return false;
  me[id] = Date.now(); await st.blobSet("ach", m);
  return true;
}
async function achPost(env, account, b) {
  const st = storeOf(env), m = (await st.blobGet("ach")) || {}, me = m[account] = m[account] || {};
  const serverOnly = new Set(["recruiter", "podium", "bossfall"]);
  for (const id of (Array.isArray(b && b.ids) ? b.ids : []).slice(0, 40)) if (achOk(id) && !serverOnly.has(id) && !me[id]) me[id] = Date.now();
  await st.blobSet("ach", m);
  return json({ach: me});
}
async function achCounts(env) {
  const m = (await storeOf(env).blobGet("ach")) || {};
  return Object.fromEntries(Object.entries(m).map(([a, x]) => [a, Object.keys(x).length]));
}

/* ------------------------------------------------------------------ invites */
/* A trainer shares scrappyxrp.fun/barkarena/?ref=<their name>. A new player who arrives that way is linked
   to them (/ref, once); when that friend holds a Pixel Scrappy of their own and has fought 5 ranked or arena
   fights, both get +3 ranked fights and the inviter the Recruiter badge. Up to INVITE_MAX rewards each. */
const INVITE_FIGHTS = 5, INVITE_REWARD = 3, INVITE_MAX = 20;
async function refSet(env, account, b) {
  const st = storeOf(env), refs = (await st.blobGet("refs")) || {}, names = await st.profiles();
  if (refs[account]) return json({ok: true, already: true});
  const want = String((b && b.name) || "").trim().toLowerCase();
  const by = Object.keys(names).find(a => names[a].name.toLowerCase() === want);
  if (!by || by === account) return json({error: "no_such_player"}, 404);
  const fought = (await st.dump()).weekly.some(r => r.account === account && (r.wins | 0) + (r.losses | 0) > 0);
  if (fought) return json({error: "not_new"}, 409);                        // only brand-new players can be invited
  refs[account] = {by, at: Date.now(), done: false};
  await st.blobSet("refs", refs);
  return json({ok: true, by: names[by].name});
}
async function refCheck(env, account) {
  const st = storeOf(env), refs = (await st.blobGet("refs")) || {}, x = refs[account];
  if (!x || x.done) return;
  if (!(((await st.allHoldings())[account] || {}).tokens || []).length) return;   // their own Scrappy first
  const fights = (await st.dump()).weekly.filter(r => r.account === account).reduce((n, r) => n + (r.wins | 0) + (r.losses | 0), 0);
  if (fights < INVITE_FIGHTS) return;
  x.done = Date.now();
  const paid = Object.values(refs).filter(y => y.by === x.by && y.done && y.paid).length;
  if (paid < INVITE_MAX) {
    x.paid = true;
    const names = await st.profiles();
    await bonusAdd(env, x.by, INVITE_REWARD, `${displayName(names, account)} joined Bark Arena with your invite: +${INVITE_REWARD} ranked fights!`);
    await bonusAdd(env, account, INVITE_REWARD, `Welcome to the pack! Your invite from ${displayName(names, x.by)} earned you +${INVITE_REWARD} ranked fights.`);
    await achGrant(env, x.by, "recruiter");
  }
  await st.blobSet("refs", refs);
}
async function refInfo(env, account) {
  const refs = (await storeOf(env).blobGet("refs")) || {}, names = await storeOf(env).profiles();
  const mine = Object.entries(refs).filter(([, y]) => y.by === account);
  return json({invited: mine.length, joined: mine.filter(([, y]) => y.paid).length, by: refs[account] ? displayName(names, refs[account].by) : null,
    name: names[account] ? names[account].name : null, fights: INVITE_FIGHTS, reward: INVITE_REWARD});
}

/* ------------------------------------------------------------------ lending */
/* A holder lends one of their Scrappys to a player without one. The NFT never
   moves — this is a record here. The borrower fights with it like their own;
   every bond XP it earns goes to the dog (the owner's save, collected on their
   next visit) and the owner gets 25 % of the trainer XP the borrower earns with
   it. If a borrower wins a weekly prize mostly with a borrowed dog, the lender
   gets a prize share (an extra line for the admin in week close). */
const LEND_MAX_OUT = 3, LEND_DAYS = [1, 14], LEND_SHARE = 0.25, LEND_TRAINER_CAP = 150;   // trainer XP per owner per day
async function activeLoans(env) {
  const st = storeOf(env), hold = await st.allHoldings(), now = Date.now();
  return (await st.loansAll()).filter(l => !l.ended && now < l.end &&
    ((hold[l.owner] || {}).dogs || []).some(d => d.id === l.dog.id));       // sold the dog = loan over
}
async function lendInfo(env, account) {
  const st = storeOf(env), names = await st.profiles(), loans = await activeLoans(env);
  const view = l => ({id: l.id, dog: l.dog, owner: l.owner, ownerName: displayName(names, l.owner),
    borrower: l.borrower, borrowerName: displayName(names, l.borrower), end: l.end});
  const inn = loans.filter(l => l.borrower === account).map(l => view(l));
  if (!inn.length) {
    const sd = await starterOf(env, account, true);
    if (sd) inn.push({id: "starter", starter: true, dog: sd.dog, owner: null, ownerName: "the Scrappy team", borrower: account, end: sd.end});
  }
  for (const l of inn) {                                                     // the dog's real bond, from its owner's save
    const g = (((await st.saveGet(l.owner || account)) || {}).data || {}).dogs || {};
    l.lvl = Math.max(1, (g[l.dog.id] || {}).lvl | 0 || 1); l.xp = (g[l.dog.id] || {}).xp | 0;
  }
  const seek = await seekersOf(env, loans), mine = seek.find(x => x.account === account);
  const mk = await marketOf(env, loans);
  return {out: loans.filter(l => l.owner === account).map(view), in: inn, rewards: await st.lendGet(account),
    seeking: !!mine, seekers: seek.filter(x => x.account !== account).map(x => ({name: x.name, since: x.at})), starter: await starterInfo(env, account),
    listings: mk.mine(account), market: mk.open.filter(x => x.owner !== account).map(({owner, ...x}) => x)};
}
/* ------------------------------------------------------------------ lending market */
/* Holders put dogs up for lending (1–14 days, a short note); a player without a Pixel Scrappy browses the
   market and borrows one with a tap — the owner agreed by listing it. A listing stays up: while the dog is
   lent it's hidden, when the loan ends it's back. Same rules as lending by name (no own Scrappy, one borrowed
   dog, the owner's 3 loans), the NFT never moves. Blob `lendmarket` {id: {id, owner, dog, days, note, at}}. */
const MARKET_MAX = 3;
async function marketOf(env, loans) {
  const st = storeOf(env), m = (await st.blobGet("lendmarket")) || {}, hold = await st.allHoldings(), names = await st.profiles();
  loans = loans || await activeLoans(env);
  const rows = [];
  for (const x of Object.values(m)) {
    const held = ((hold[x.owner] || {}).dogs || []).some(d => d.id === x.dog.id);
    if (!held) continue;                                                   // sold: the listing is gone
    const lent = loans.find(l => l.dog.id === x.dog.id);
    const g = ((((await st.saveGet(x.owner)) || {}).data || {}).dogs || {})[x.dog.id] || {};
    let rarity = null;
    try { const a = (await metaFor(env, x.dog.uri)).attributes || []; rarity = x.dog.t <= 20 ? "Legendary" : ((a.find(y => /^rarity$/i.test(y.t)) || {}).v || null); } catch (e) {}
    rows.push({id: x.id, owner: x.owner, ownerName: displayName(names, x.owner), dog: {id: x.dog.id, t: x.dog.t}, days: x.days, note: x.note || "",
      lvl: Math.max(1, g.lvl | 0 || 1), rarity, at: x.at, lent: lent ? {to: displayName(names, lent.borrower), end: lent.end} : null,
      ...(isTeam(env, x.owner) ? {team: true} : {})});
  }
  rows.sort((a, b) => b.lvl - a.lvl || b.at - a.at);
  return {open: rows.filter(x => !x.lent), mine: a => rows.filter(x => x.owner === a)};
}
async function marketList(env, account, b) {
  const st = storeOf(env), hold = await st.allHoldings(), names = await st.profiles();
  const dog = ((hold[account] || {}).dogs || []).find(d => d.id === String(b.dogId || ""));
  if (!dog) return json({error: "not_your_dog"}, 400);
  if (!names[account]) return json({error: "need_name"}, 409);
  const m = (await st.blobGet("lendmarket")) || {};
  if (Object.values(m).some(x => x.dog.id === dog.id)) return json({error: "already_listed"}, 409);
  if (Object.values(m).filter(x => x.owner === account).length >= MARKET_MAX) return json({error: "too_many_listings"}, 429);
  const days = Math.max(LEND_DAYS[0], Math.min(LEND_DAYS[1], b.days | 0 || 7));
  const id = rid(), note = chatClean(b.note).slice(0, 80);
  m[id] = {id, owner: account, dog: {id: dog.id, uri: dog.uri, t: dog.t}, days, note, at: Date.now()};
  await st.blobSet("lendmarket", m);
  const k = "mkt:chat:" + account;
  if (!env.KV || !(await env.KV.get(k))) {
    if (env.KV) await env.KV.put(k, "1", {expirationTtl: 3600});
    await chatSystem(env, `🏪 ${names[account].name} put Pixel Scrappy #${dog.t} up for lending (${days} days) — players without a Scrappy can borrow it in their kennel.`);
  }
  return json({ok: true, ...(await lendInfo(env, account))});
}
async function marketUnlist(env, account, b) {
  const st = storeOf(env), m = (await st.blobGet("lendmarket")) || {}, x = m[String(b.id || "")];
  if (!x || x.owner !== account) return json({error: "no_such_listing"}, 404);
  delete m[x.id]; await st.blobSet("lendmarket", m);
  return json({ok: true, ...(await lendInfo(env, account))});
}
async function marketTake(env, account, b) {
  const st = storeOf(env), hold = await st.allHoldings(), loans = await activeLoans(env), names = await st.profiles();
  const x = ((await st.blobGet("lendmarket")) || {})[String(b.id || "")];
  if (!x || !((hold[x.owner] || {}).dogs || []).some(d => d.id === x.dog.id)) return json({error: "no_such_listing"}, 404);
  if (x.owner === account) return json({error: "your_own"}, 409);
  if (!names[account]) return json({error: "need_name"}, 409);
  if (loans.some(l => l.borrower === account)) return json({error: "borrower_busy"}, 409);   // holders may borrow too (v32.1), 1 at a time
  if (loans.some(l => l.dog.id === x.dog.id)) return json({error: "dog_lent"}, 409);
  if (loans.filter(l => l.owner === x.owner).length >= LEND_MAX_OUT) return json({error: "owner_full"}, 429);
  const loan = {id: rid(), owner: x.owner, borrower: account, dog: x.dog, start: Date.now(), end: Date.now() + x.days * 864e5, xp: {}, market: x.id};
  await st.loanSet(loan);
  await chatSystem(env, `🤝 ${names[account].name} borrowed Pixel Scrappy #${x.dog.t} from ${displayName(names, x.owner)} on the lending market.`);
  return json({ok: true, ...(await lendInfo(env, account))});
}

/* "Looking for a dog": players without a Scrappy can put their name on a list
   every holder sees in the lending card (a week, or until they borrow one). */
const SEEK_TTL = 7 * 864e5;
async function seekersOf(env, loans) {
  const st = storeOf(env), list = (await st.blobGet("lendseek")) || {}, hold = await st.allHoldings(), names = await st.profiles(), now = Date.now();
  return Object.entries(list).filter(([a, at]) => now - at < SEEK_TTL && names[a] && !((hold[a] || {}).tokens || []).length && !loans.some(l => l.borrower === a))
    .sort((x, y) => y[1] - x[1]).slice(0, 20).map(([a, at]) => ({account: a, name: names[a].name, at}));
}
async function lendSeek(env, account, b) {
  const st = storeOf(env), hold = await st.allHoldings(), names = await st.profiles();
  const list = (await st.blobGet("lendseek")) || {};
  if (b && b.on) {
    if (((hold[account] || {}).tokens || []).length) return json({error: "borrower_holds"}, 409);
    if (!names[account]) return json({error: "need_name"}, 409);
    const fresh = !list[account];
    list[account] = Date.now();
    if (fresh) await chatSystem(env, `🤝 ${names[account].name} is looking for a Scrappy to borrow — holders can lend one in their kennel.`);
  } else delete list[account];
  for (const [a, at] of Object.entries(list)) if (Date.now() - at > SEEK_TTL) delete list[a];
  await st.blobSet("lendseek", list);
  return json({ok: true, ...(await lendInfo(env, account))});
}

/* ------------------------------------------------------------------ Bark Arena TV: fight replays */
/* Finished fights come back as replays: the two dogs (kit data, no images), bond levels and per round the two
   moves plus the dice the engine rolled (ranked/arena: the page's Math.random draws; Club: the server's seed).
   /tv replays them through the same engine and the same effects, so the YouTube stream shows real fights.
   Players can opt out (POST /tv {off}); team wallets are shown with their tag. Bodies are kept as files
   (FILES) with a small index blob; without FILES (D1) the index carries the bodies, fewer of them. */
const REPLAY_KEEP = 600, REPLAY_KEEP_NOFILES = 80, REPLAY_DAY_MAX = 80;
const slimDef = d => ({id: String(d.id || "").slice(0, 80), token: +d.token || null, name: String(d.name || "").slice(0, 60),
  rarity: String(d.rarity || "Common").slice(0, 20), set: d.set ? String(d.set).slice(0, 40) : null, setMatch: +d.setMatch || 0,
  legendary: d.legendary ? String(d.legendary).slice(0, 4) : null, traits: (Array.isArray(d.traits) ? d.traits : []).slice(0, 12).map(t => String(t).slice(0, 60)),
  bg: String(d.bg || "").slice(0, 40)});
function replayScore(r) {
  const rk = {Common: 0, Uncommon: 1, Rare: 2, Epic: 3, Mythic: 5, Legendary: 5};
  let s = Math.max(rk[r.P.def.rarity] || 0, rk[r.E.def.rarity] || 0) + (r.P.def.legendary || r.E.def.legendary ? 3 : 0);
  if (r.kind === "club") s += 4; if (r.kind === "arena") s += 2 + (r.stage === 2 ? 3 : 0);
  if (r.close) s += 2; if (r.rounds.length >= 10) s += 1;
  return s;
}
async function replayKeep(env, r) {
  const st = storeOf(env), off = (await st.blobGet("tvoff")) || {};
  if (off[r.by] || (r.vs && off[r.vs])) return null;
  const names = await st.profiles(), {by, vs} = r;
  if (isTeam(env, r.by)) r.P.team = true;
  if (r.vs && isTeam(env, r.vs)) r.E.team = true;
  if (r.vs) r.E.who = displayName(names, r.vs);
  r.P.who = displayName(names, r.by);
  r.id = rid(); r.at = Date.now();
  delete r.by; delete r.vs;
  const idx = (await st.blobGet("replays")) || [];
  const head = {id: r.id, at: r.at, kind: r.kind, score: replayScore(r), a: r.P.who, b: r.E.who || null};
  if (env.FILES) await env.FILES.putJson("replay:" + r.id, r); else head.body = r;
  idx.push(head);
  const keep = env.FILES ? REPLAY_KEEP : REPLAY_KEEP_NOFILES, old = idx.splice(0, Math.max(0, idx.length - keep));
  await st.blobSet("replays", idx);
  await careerReplay(env, r, by, vs).catch(() => {});
  if (old.length && env.FILES && env.FILES.delJson) {      // a dog's best fights keep their recording
    const pinned = new Set(Object.values((await st.blobGet("career")) || {}).flatMap(c => (c.best || []).map(x => x.id)));
    for (const o of old) if (!pinned.has(o.id)) await env.FILES.delJson("replay:" + o.id);
  }
  await discordHighlight(env, r).catch(() => {});
  return r.id;
}
/* A real player's big moment goes to Discord with a link that plays the fight: an upset (a dog at least two
   rarity tiers below, or a non-Legendary beating a Legendary), an arena final won, or a Club duel. At most one
   every 30 minutes, 8 a day. Players who turned Bark Arena TV off never show up (replayKeep skips them). */
async function discordHighlight(env, r) {
  if (!discordUrl(env, "fights") || r.result !== "W" || !r.P.who) return;
  const rk = {Common: 0, Uncommon: 1, Rare: 2, Epic: 3, Mythic: 4, Legendary: 5};
  const a = rk[r.P.def.rarity] ?? 0, b = rk[r.E.def.rarity] ?? 0, legE = !!r.E.def.legendary && !r.P.def.legendary;
  const kind = b - a >= 2 || legE ? "upset" : r.kind === "arena" && r.stage === 2 ? "final" : r.kind === "club" ? "club" : null;
  if (!kind) return;
  const k = "dc:hl", day = "dc:hl:" + today();
  if (env.KV && ((await env.KV.get(k)) || +(await env.KV.get(day) || 0) >= 8)) return;
  if (env.KV) { await env.KV.put(k, "1", {expirationTtl: 1800}); await env.KV.put(day, String(+(await env.KV.get(day) || 0) + 1), {expirationTtl: 2 * 86400}); }
  const dog = (x) => `${x.def.rarity} #${x.def.token || "?"}${x.def.legendary && env.ENGINE ? " *" + (env.ENGINE.legName(x.def.legendary) || "") + "*" : ""}`;
  const head = kind === "upset" ? "⚡ **Upset!**" : kind === "final" ? "🏆 **Arena champion!**" : "🥊 **Fight Club!**";
  const vs = r.E.who ? `${r.E.who}'s ${dog(r.E)}` : `a ${dog(r.E)}`;
  await discord(env, `${head} ${r.P.who}'s ${dog(r.P)} beat ${vs}${kind === "final" ? " in the final" : ""}.\n▶️ Watch the fight: ${GAME_URL(env)}clip?id=${r.id}`, "fights");
}
const MOVE_RE = /^(bite|guard|taunt|ab[0-2])$/;
async function replayPost(env, account, b) {
  if (!b || typeof b !== "object" || !b.P || !b.E || !Array.isArray(b.rounds)) return json({error: "bad_replay"}, 400);
  if (JSON.stringify(b).length > 40000) return json({error: "too_large"}, 413);
  if (!["ranked", "arena", "casual"].includes(b.kind) || b.rounds.length < 1 || b.rounds.length > 12) return json({error: "bad_replay"}, 400);
  for (const r of b.rounds) if (!MOVE_RE.test(r.a) || !MOVE_RE.test(r.b) || (r.seed != null ? !(Number.isInteger(r.seed) && r.seed >= 0 && r.seed < 2 ** 32)
      : !Array.isArray(r.r) || r.r.length > 120 || !r.r.every(x => Number.isInteger(x) && x >= 0 && x < 1e6)))
    return json({error: "bad_replay"}, 400);
  if (env.KV) {
    const k = `replays:${account}:${today()}`, n = +(await env.KV.get(k) || 0);
    if (n >= REPLAY_DAY_MAX) return json({ok: true, kept: false});
    await env.KV.put(k, String(n + 1), {expirationTtl: 2 * 86400});
  }
  // the rival's owner (arena) must be a real player: name or short wallet, nothing invented
  const names = await storeOf(env).profiles(), w = String(b.E.who || "");
  const vs = w ? Object.keys(names).find(a => names[a].name === w) || null : null;
  const lvl = x => Math.max(1, Math.min(BOND_MAX, x | 0 || 1));
  const id = await replayKeep(env, {kind: b.kind, rules: b.rules === 2 ? 2 : 1, stage: b.kind === "arena" ? Math.max(0, Math.min(2, b.stage | 0)) : null,
    by: account, vs: vs && vs !== account ? vs : null, close: !!b.close,
    P: {def: slimDef(b.P.def || {}), lvl: lvl(b.P.lvl), bonus: ["fang", "hide", "spirit"].includes(b.P.bonus) ? b.P.bonus : null, path: cleanPath(b.P.path)},
    E: {def: slimDef(b.E.def || {}), lvl: lvl(b.E.lvl), who: null, path: cleanPath(b.E.path), heat: Math.max(0, Math.min(3, b.E.heat | 0))},
    rounds: b.rounds.map(r => r.seed != null ? {a: r.a, b: r.b, seed: r.seed} : {a: r.a, b: r.b, r: r.r}), result: ["W", "L", "D"].includes(b.result) ? b.result : null});
  return json({ok: true, kept: !!id});
}
/* The TV's playlist: the best of the last day first, then the newest. */
async function publicReplays(env, url) {
  const st = storeOf(env), idx = (await st.blobGet("replays")) || [], now = Date.now();
  const n = Math.max(1, Math.min(40, +url.searchParams.get("n") || 20)), skip = new Set(String(url.searchParams.get("skip") || "").split(",").filter(Boolean));
  const pick = idx.filter(h => !skip.has(h.id)).map(h => ({h, v: h.score + (now - h.at < 864e5 ? 4 : 0) + Math.random() * 3 - (now - h.at) / 864e5 / 3}))
    .sort((x, y) => y.v - x.v).slice(0, n).map(x => x.h);
  const out = [];
  for (const h of pick) { const r = h.body || (env.FILES ? await env.FILES.getJson("replay:" + h.id) : null); if (r) out.push(r); }
  return json({replays: out, total: idx.length});
}
async function publicReplay(env, id) {
  const idx = (await storeOf(env).blobGet("replays")) || [], h = idx.find(x => x.id === String(id || ""));
  const r = h ? h.body || (env.FILES ? await env.FILES.getJson("replay:" + h.id) : null)
    : env.FILES && REPLAY_ID.test(String(id || "")) ? await env.FILES.getJson("replay:" + id) : null;   // off the list, kept as a dog's best fight
  return r ? json({replay: r}) : json({error: "not_found"}, 404);
}

/* ------------------------------------------------------------------ Shorts funnel */
/* Where new people come from: the Bark Arena website pings /public/hit with its ?src= (tt, yt, ig …) for
   page views, the mint section coming into view, mint and play clicks; the game remembers the first ?src=
   it saw and reports it once a wallet signs in (/src). /admin shows both per source. */
const FUNNEL_EVENTS = ["view", "mintview", "mint", "play", "demo", "dogview", "vsview", "vsfight", "vsshare"], SRC_RE = /^[a-z0-9_-]{1,24}$/;
async function funnelHit(env, b) {
  const src = String((b && b.src) || "direct").toLowerCase(), ev = String((b && b.ev) || "");
  if (!SRC_RE.test(src) || !FUNNEL_EVENTS.includes(ev)) return json({error: "bad_hit"}, 400);
  const st = storeOf(env), f = (await st.blobGet("funnel")) || {}, day = today();
  const d = f[day] = f[day] || {}, row = d[src] = d[src] || {};
  row[ev] = (row[ev] || 0) + 1;
  for (const k of Object.keys(f)) if (k < new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10)) delete f[k];
  await st.blobSet("funnel", f);
  return json({ok: true});
}
async function srcSet(env, account, b) {
  const src = String((b && b.src) || "").toLowerCase();
  if (!SRC_RE.test(src)) return json({error: "bad_src"}, 400);
  const st = storeOf(env), m = (await st.blobGet("srcs")) || {};
  if (!m[account]) { m[account] = {src, at: Date.now(), firstTouch: +b.at || null}; await st.blobSet("srcs", m); }
  return json({ok: true});
}
async function adminFunnel(env) {
  const st = storeOf(env), f = (await st.blobGet("funnel")) || {}, m = (await st.blobGet("srcs")) || {}, d = await st.dump();
  const days = Object.keys(f).sort().reverse().slice(0, 21).map(day => ({day, src: f[day]}));
  const players = {};
  for (const [a, x] of Object.entries(m)) {
    const p = players[x.src] = players[x.src] || {players: 0, holders: 0, fought: 0};
    p.players++;
    if (((d.holdings[a] || {}).tokens || []).length) p.holders++;
    if (d.weekly.some(r => r.account === a && (r.wins | 0) + (r.losses | 0) > 0)) p.fought++;
  }
  return json({days, players});
}

/* ------------------------------------------------------------------ ticket bonus */
/* Extra ranked fights for a player, collected once on the next kennel load from a given day on (e.g. the
   day-one bug fixed in v31.1: new holders got 5 fights instead of 5 starting + the daily grant).
   /admin scans for the players who started since the given week and proposes what they missed. */
const BONUS_DAYS = 7;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
/* Holders who started since a week (their first weekly row; team wallets and non-holders left out) and the
   day-one grant they missed. */
async function bonusScan(env, since) {
  const st = storeOf(env), d = await st.dump(), saves = await st.saveAll(), names = await st.profiles(), m = (await st.blobGet("tixbonus")) || {}, first = {};
  for (const r of d.weekly) if ((r.wins | 0) + (r.losses | 0) + (r.xp | 0) > 0 && (!first[r.account] || r.week < first[r.account])) first[r.account] = r.week;
  const out = [];
  for (const a of Object.keys(saves)) {
    if (isTeam(env, a) || (first[a] && first[a] < since)) continue;
    const held = (((d.holdings || {})[a] || {}).tokens || []).length;
    if (!held) continue;                                       // no dog, no ranked fights to miss
    out.push({account: a, name: displayName(names, a), held, firstWeek: first[a] || null, missed: Math.min(10, 5 + held - 1),
      lastSeen: d.players[a] ? new Date(d.players[a]).toISOString().slice(0, 16) : "", bonus: m[a] || null});
  }
  return out.sort((x, y) => y.missed - x.missed);
}
/* v31.1: the players hit by the day-one bug get their missed fights without anyone having to click: the first
   bonus check after the update grants it once to everyone the scan finds, from the next day on. */
const AUTO_BONUS = {id: "v31.1-day-one", since: "2026-09-28",
  note: "Sorry — a bug cut your first day short. Here are the ranked fights you missed."};
async function bonusAuto(env) {
  const st = storeOf(env), done = (await st.blobGet("tixbonus_auto")) || {};
  if (done[AUTO_BONUS.id]) return;
  done[AUTO_BONUS.id] = {at: Date.now(), running: true};
  await st.blobSet("tixbonus_auto", done);
  const list = await bonusScan(env, AUTO_BONUS.since), m = (await st.blobGet("tixbonus")) || {};
  const from = isoDay(Date.now() + 864e5), until = isoDay(Date.now() + (1 + BONUS_DAYS) * 864e5);
  for (const p of list) if (!m[p.account]) m[p.account] = {n: p.missed, note: AUTO_BONUS.note, from, until, at: Date.now(), auto: AUTO_BONUS.id};
  await st.blobSet("tixbonus", m);
  done[AUTO_BONUS.id] = {at: Date.now(), granted: list.length, from};
  await st.blobSet("tixbonus_auto", done);
}
async function bonusGet(env, account) {
  await bonusAuto(env).catch(() => {});
  const m = (await storeOf(env).blobGet("tixbonus")) || {}, b = m[account], t = today();
  return json(b && !b.claimed && t >= b.from && t <= b.until ? {n: b.n, note: b.note} : {n: 0});
}
async function bonusClaim(env, account) {
  const st = storeOf(env), m = (await st.blobGet("tixbonus")) || {}, b = m[account], t = today();
  if (!b || b.claimed || t < b.from || t > b.until) return json({ok: false});
  b.claimed = Date.now(); await st.blobSet("tixbonus", m);
  return json({ok: true, n: b.n});
}
async function adminBonus(env, p, b, url) {
  const st = storeOf(env), m = (await st.blobGet("tixbonus")) || {};
  if (p === "/admin/tickets/scan") {
    const since = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("since") || "") ? url.searchParams.get("since") : "2026-09-28";
    return json({since, players: await bonusScan(env, since), auto: (await st.blobGet("tixbonus_auto")) || {}});
  }
  if (p === "/admin/tickets/grant") {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(b.from || "") ? b.from : isoDay(Date.now() + 864e5);   // default: from tomorrow
    const note = String(b.note || "Sorry — a bug cut your first day short. Here are the ranked fights you missed.").slice(0, 160);
    let n = 0;
    for (const g of Array.isArray(b.grants) ? b.grants.slice(0, 500) : []) {
      const a = String(g.account || ""), k = Math.max(1, Math.min(15, g.n | 0));
      if (!/^r\w{20,40}$/.test(a) || (m[a] && !m[a].claimed)) continue;
      m[a] = {n: k, note, from, until: isoDay(Date.parse(from + "T12:00:00Z") + BONUS_DAYS * 864e5), at: Date.now()}; n++;
    }
    await st.blobSet("tixbonus", m);
    return json({ok: true, granted: n, from});
  }
  return json({bonuses: m});
}

async function tvOpt(env, account, b) {
  const st = storeOf(env), off = (await st.blobGet("tvoff")) || {};
  if (b && "off" in b) { if (b.off) off[account] = Date.now(); else delete off[account]; await st.blobSet("tvoff", off); }
  return json({off: !!off[account]});
}

/* ------------------------------------------------------------------ chat */
/* One small room for everybody who is signed in. The last 80 messages are kept;
   pages poll for new ones. Plain text only: no links (phishing) except our own
   sites, nothing that looks like a wallet secret, one message per 4 s. The admin
   can delete a message or mute a wallet. */
const CHAT_KEEP = 80, CHAT_MAX = 200, CHAT_GAP_MS = 4000;
const CHAT_TLDS = /^(?:com|net|org|io|xyz|app|fun|link|gg|me|co|ly|to|info|site|online|club|top|vip|pro|shop|store|live|ru|cn|de|uk|us|tk|ml|ga|cf|gq|finance|exchange|dev|ai|so|cc|tv|biz|money|claim|click|win|bet|nft|art|page|eu|in|xrp)$/i;
const CHAT_OK_HOSTS = /^(?:[a-z0-9-]+\.)*(?:scrappyxrp\.fun|xrp\.cafe)$/i;
async function chatLoad(env) { return (await storeOf(env).blobGet("chat")) || {seq: 0, msgs: [], mute: {}, last: {}}; }
async function chatSave(env, c) { c.msgs = c.msgs.slice(-CHAT_KEEP); await storeOf(env).blobSet("chat", c); }
async function chatSystem(env, text) {
  const c = await chatLoad(env);
  c.msgs.push({id: ++c.seq, at: Date.now(), sys: true, text: String(text).slice(0, 240)});
  await chatSave(env, c);
}
const chatPublic = m => ({id: m.id, at: m.at, who: m.who || null, text: m.text, ...(m.sys ? {sys: true} : {}), ...(m.team ? {team: true} : {})});
/* Pack channel: each pack has its own room (blob chat:pack:<id>), same rules; mute and rate limit are shared. */
const packChatKey = id => "chat:pack:" + id;
async function packChatLoad(env, id) { return (await storeOf(env).blobGet(packChatKey(id))) || {seq: 0, msgs: []}; }
async function chatGet(env, account, since, ch) {
  const c = await chatLoad(env), n = Math.max(0, +since || 0);
  if (ch === "pack") {
    const pk = (await myPack(env, account)).pack;
    if (!pk) return json({pack: null, seq: 0, msgs: [], muted: !!c.mute[account]});
    const r = await packChatLoad(env, pk);
    return json({pack: pk, seq: r.seq, msgs: r.msgs.filter(m => m.id > n).map(chatPublic), muted: !!c.mute[account]});
  }
  return json({seq: c.seq, msgs: c.msgs.filter(m => m.id > n).map(chatPublic), muted: !!c.mute[account]});
}
function chatClean(t) {
  return String(t || "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, " ").replace(/\s+/g, " ").trim().slice(0, CHAT_MAX);
}
async function chatPost(env, account, b) {
  const text = chatClean(b && b.text);
  if (!text) return json({error: "empty"}, 400);
  const hosts = text.match(/(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[\/:?#]\S*)?/gi) || [];
  for (const h of hosts) {
    const host = h.replace(/^https?:\/\//i, "").replace(/^www\./i, "").split(/[\/:?#]/)[0];
    const linky = /^(?:https?:\/\/|www\.)/i.test(h) || CHAT_TLDS.test(host.split(".").pop());
    if (linky && !CHAT_OK_HOSTS.test(host)) return json({error: "no_links"}, 400);
  }
  if (/\bs[1-9A-HJ-NP-Za-km-z]{28}\b/.test(text))                        // a family seed: never in public
    return json({error: "no_secrets"}, 400);
  const c = await chatLoad(env);
  if (c.mute[account]) return json({error: "muted"}, 403);
  const now = Date.now();
  if (now - (c.last[account] || 0) < CHAT_GAP_MS) return json({error: "slow_down"}, 429);
  c.last[account] = now;
  for (const [a, t] of Object.entries(c.last)) if (now - t > 3600e3) delete c.last[a];
  const names = await storeOf(env).profiles();
  const msg = {at: now, a: account, who: displayName(names, account), text, ...(isTeam(env, account) ? {team: true} : {})};
  if (b.ch === "pack") {
    const pk = (await myPack(env, account)).pack;
    if (!pk) return json({error: "no_pack"}, 400);
    await chatSave(env, c);                                   // the rate limit
    const r = await packChatLoad(env, pk);
    r.msgs.push({id: ++r.seq, ...msg}); r.msgs = r.msgs.slice(-CHAT_KEEP);
    await storeOf(env).blobSet(packChatKey(pk), r);
    return json({ok: true, seq: r.seq});
  }
  c.msgs.push({id: ++c.seq, ...msg});
  await chatSave(env, c);
  return json({ok: true, seq: c.seq});
}
async function adminChat(env, p, b) {
  const c = await chatLoad(env);
  if (p === "/admin/chat/del" && PACK_IDS.includes(b.ch)) {
    const r = await packChatLoad(env, b.ch); r.msgs = r.msgs.filter(m => m.id !== +b.id); await storeOf(env).blobSet(packChatKey(b.ch), r);
  } else if (p === "/admin/chat/del") { c.msgs = c.msgs.filter(m => m.id !== +b.id); await chatSave(env, c); }
  if (p === "/admin/chat/mute") {
    const a = String(b.account || "");
    if (!/^r\w{20,40}$/.test(a)) return json({error: "bad_account"}, 400);
    if (b.on) c.mute[a] = Date.now(); else delete c.mute[a];
    await chatSave(env, c);
  }
  const packs = {};
  for (const id of PACK_IDS) packs[id] = (await packChatLoad(env, id)).msgs;
  return json({msgs: c.msgs, mute: Object.keys(c.mute), packs});
}
async function lendStart(env, account, b) {
  const st = storeOf(env), hold = await st.allHoldings(), loans = await activeLoans(env);
  const dog = ((hold[account] || {}).dogs || []).find(d => d.id === String(b.dogId || ""));
  if (!dog) return json({error: "not_your_dog"}, 400);
  const names = await st.profiles(), want = String(b.to || "").trim().toLowerCase();
  const to = Object.keys(names).find(a => names[a].name.toLowerCase() === want);
  if (!to || to === account) return json({error: "no_such_player"}, 404);
  if (loans.some(l => l.borrower === to)) return json({error: "borrower_busy"}, 409);
  if (loans.some(l => l.dog.id === dog.id)) return json({error: "dog_lent"}, 409);
  if (loans.filter(l => l.owner === account).length >= LEND_MAX_OUT) return json({error: "too_many_loans"}, 429);
  const days = Math.max(LEND_DAYS[0], Math.min(LEND_DAYS[1], b.days | 0 || 7));
  const loan = {id: rid(), owner: account, borrower: to, dog: {id: dog.id, uri: dog.uri, t: dog.t}, start: Date.now(), end: Date.now() + days * 864e5, xp: {}};
  await st.loanSet(loan);
  return json({ok: true, ...(await lendInfo(env, account))});
}
async function lendEnd(env, account, b) {
  const st = storeOf(env), l = (await st.loansAll()).find(x => x.id === String(b.id || ""));
  if (!l || (l.owner !== account && l.borrower !== account)) return json({error: "no_such_loan"}, 404);
  if (!l.ended) { l.ended = Date.now(); await st.loanSet(l); }
  return json({ok: true, ...(await lendInfo(env, account))});
}
/* The borrower's page reports what a fight with the borrowed dog earned. */
async function lendReport(env, account, b) {
  const st = storeOf(env), l = (await activeLoans(env)).find(x => x.id === String(b.id || "") && x.borrower === account);
  if (!l) return json({error: "no_such_loan"}, 404);
  const bond = Math.max(0, Math.min(100, b.bond | 0)), trainer = Math.max(0, Math.min(50, b.trainer | 0));
  if (!bond && !trainer) return json({ok: true});
  const wk = weekOf();
  l.xp[wk] = (l.xp[wk] || 0) + bond;                                         // ladder XP with this dog, for the prize share
  await st.loanSet(l);
  const share = Math.round(trainer * LEND_SHARE);
  await st.lendAdd(l.owner, {id: l.dog.id, t: l.dog.t, bond, trainer: share, from: account, at: Date.now()}, `${l.owner}|${today()}`, LEND_TRAINER_CAP);
  return json({ok: true});
}

/* ------------------------------------------------------------------ week close: verifiable results + prizes */
/* After a week ends its results are frozen once: a canonical JSON of the final
   player and pack standings plus the prize winners, and its SHA-256. The admin
   anchors that hash on the XRPL (an AccountSet with a memo, signed with Xaman
   from the issuer wallet), so anyone can check later that the published
   results were never changed: sha256(json) = the memo on the ledger.
   Prizes: the treasury (Pixel Scrappys held by the issuer wallet) pays the top
   3 of the XP ladder and the most active member of the winning pack. The admin
   signs an NFTokenCreateOffer (sell, Amount 0, Destination = winner) per prize;
   the winner accepts it in the game (Xaman) or in any wallet. No key on the server. */
const CLOSE_GRACE_MS = 15 * 60 * 1000;                     // late stats posts land before we freeze
const PRIZE_PLACES = ["1", "2", "3", "pack"];
const weekEndMs = wk => Date.parse(wk + "T00:00:00Z") + 7 * 864e5;
const closable = wk => /^\d{4}-\d{2}-\d{2}$/.test(wk) && weekOf(new Date(wk + "T12:00:00Z")) === wk && Date.now() >= weekEndMs(wk) + CLOSE_GRACE_MS;
async function sha256hex(s) {
  const b = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function buildResults(env, wk) {
  const st = storeOf(env), names = await st.profiles(), starters = (await st.blobGet("starters")) || {}, hold = await st.allHoldings();
  const starterOnly = a => starterWeek(starters[a], wk) && !((hold[a] || {}).tokens || []).length;
  const rows = (await st.weekRows(wk)).filter(r => (r.xp | 0) > 0 || (r.wins | 0) + (r.losses | 0) > 0)
    .sort((a, b) => (b.xp | 0) - (a.xp | 0) || (b.wins | 0) - (a.wins | 0) || (a.account < b.account ? -1 : 1));
  const players = rows.map((r, i) => ({rank: i + 1, account: r.account, name: displayName(names, r.account),
    xp: r.xp | 0, wins: r.wins | 0, losses: r.losses | 0, streak: r.streak | 0, pack: r.pack || null,
    ...(isTeam(env, r.account) ? {team: true} : {}), ...(starterOnly(r.account) ? {starter: true} : {})}));
  const packs = (await packRows(env, wk)).filter(p => p.members > 0)
    .map(p => ({id: p.id, members: p.members, wins: p.wins, losses: p.losses, xp: p.xp, perMember: Math.round(100 * p.wins / p.members) / 100}))
    .sort((a, b) => b.perMember - a.perMember || b.wins - a.wins || (a.id < b.id ? -1 : 1))
    .map((p, i) => ({rank: i + 1, ...p}));
  const prizes = players.filter(p => p.xp > 0 && !p.team && !p.starter).slice(0, 3).map((p, i) => ({place: String(i + 1), account: p.account, name: p.name}));
  const win = packs[0];
  if (win && win.wins > 0) {
    const taken = new Set(prizes.map(p => p.account));
    const active = players.filter(p => p.pack === win.id && !p.team && !p.starter && !taken.has(p.account))
      .sort((a, b) => (b.wins + b.losses) - (a.wins + a.losses) || b.xp - a.xp)[0];
    if (active) prizes.push({place: "pack", account: active.account, name: active.name, pack: win.id});
  }
  // lender's share: a prize won mostly (≥ 50 % of the week's XP) with a borrowed dog
  const loans = await st.loansAll();
  for (const p of [...prizes]) {
    const xp = (players.find(x => x.account === p.account) || {}).xp || 0;
    const best = loans.filter(l => l.borrower === p.account && (l.xp || {})[wk]).sort((a, b) => b.xp[wk] - a.xp[wk])[0];
    if (best && xp && best.xp[wk] * 2 >= xp)
      prizes.push({place: "L" + p.place, account: best.owner, name: displayName(names, best.owner), lenderOf: p.place, dog: best.dog.t || null});
  }
  return {game: "Bark Arena", week: wk, players, packs, prizes};
}
/* The frozen record of a finished week (made on first use, never rebuilt). */
async function weekResult(env, wk) {
  const st = storeOf(env);
  let rec = await st.resultGet(wk);
  if (rec || !closable(wk)) return rec || null;
  const data = JSON.stringify(await buildResults(env, wk));
  rec = {week: wk, json: data, sha256: await sha256hex(data), frozen: Date.now(), anchor: null, prizes: {}};
  await st.resultSet(wk, rec);
  await weekFrozen(env, rec).catch(() => {});
  return rec;
}
/* A week was just frozen: podium badges, and the results on Discord (with this week's new boss). */
async function weekFrozen(env, rec) {
  const d = JSON.parse(rec.json);
  // the podium = the three prize places (team wallets and starter-only trainers don't take one)
  const top = d.prizes.filter(p => ["1", "2", "3"].includes(p.place)).map(p => d.players.find(x => x.account === p.account)).filter(Boolean);
  for (const p of top) await achGrant(env, p.account, "podium");
  await careerWeek(env, rec.week, d.prizes).catch(() => {});
  const pack = d.packs[0], boss = await storeOf(env).blobGet("boss:" + rec.week), now = await bossGet(env);
  const names = {ledger: "⛓️ Ledger Hounds", moon: "🌙 Moon Diggers", bone: "🦴 Bone Collectors", static: "⚡ Static Pack"};
  const lines = [`🏆 **Bark Arena — week of ${rec.week} is final!**`,
    ...top.map((p, i) => `${["🥇", "🥈", "🥉"][i]} **${p.name}** · ${p.xp} XP · ${p.wins} wins`),
    pack ? `🐾 Best pack: ${names[pack.id] || pack.id} (${pack.perMember} wins per member)` : "",
    boss ? (boss.down ? `👹 Boss ${boss.name || "#" + boss.n} was taken down by ${Object.keys(boss.by).length} trainers.` : `👹 Boss ${boss.name || "#" + boss.n} survived with ${boss.hp} HP — this week it's personal.`) : "",
    `🎁 NFT prizes go out today. Results sealed on the XRPL: sha256 \`${rec.sha256.slice(0, 16)}…\``,
    `🆕 New week, new boss: **${now.name || "Legendary #" + now.n}** (${now.max} HP). Tickets are fresh — ${GAME_URL(env)}`];
  if (rec.week === weekOf(new Date(Date.now() - 7 * 864e5))) await discord(env, lines.filter(Boolean).join("\n"), "stats");   // old weeks frozen late stay quiet
}
/* The day's numbers, for the Discord morning post. */
async function dailyCount(env, account, champ) {
  const st = storeOf(env), k = "daily:" + today(), d = (await st.blobGet(k)) || {fights: 0, players: {}, champs: []};
  d.fights++; d.players[account] = 1;
  if (champ) d.champs.push({a: account, ghost: champ === "ghost"});
  await st.blobSet(k, d);
}
/* Called every few minutes by the host (server.js; on Cloudflare a cron trigger): freezes a finished week
   on time and posts yesterday's summary once. */
async function tick(env) {
  const st = storeOf(env), done = (await st.blobGet("posted")) || {};
  const last = weekOf(new Date(Date.now() - 7 * 864e5));
  if (closable(last)) await weekResult(env, last);
  const y = isoDay(Date.now() - 864e5);
  if (!done["day:" + y] && new Date().getUTCHours() >= 0 && Date.now() - Date.parse(today() + "T00:00:00Z") > 5 * 60e3) {
    done["day:" + y] = Date.now();
    for (const k of Object.keys(done)) if (k < "day:" + isoDay(Date.now() - 30 * 864e5) && k.startsWith("day:")) delete done[k];
    await st.blobSet("posted", done);
    const d = await st.blobGet("daily:" + y);
    if (d && d.fights) {
      const names = await st.profiles(), boss = await bossGet(env);
      const champs = [...new Set(d.champs.filter(c => !c.ghost).map(c => displayName(names, c.a)))];
      await discord(env, [`📊 **Yesterday in Bark Arena:** ${d.fights} refereed fights by ${Object.keys(d.players).length} trainers.`,
        champs.length ? `🏆 Arena champions: ${champs.map(n => "**" + n + "**").join(", ")}` : "",
        boss.down ? `👹 The boss is down — see you next week.` : `👹 Boss ${boss.name || "#" + boss.n}: **${boss.hp}** / ${boss.max} HP left (${Math.round(100 * boss.hp / boss.max)} %).`,
        `New tickets are in: ${GAME_URL(env)}`].filter(Boolean).join("\n"), "stats");
    }
  }
}
const lastWeeks = n => Array.from({length: n}, (_, i) => weekOf(new Date(Date.now() - (i + 1) * 7 * 864e5)));
function publicResult(rec) {
  const d = JSON.parse(rec.json);
  return {week: rec.week, sha256: rec.sha256, json: rec.json, anchor: rec.anchor,
    prizes: d.prizes.map(p => ({place: p.place, name: p.name, pack: p.pack || null,
      token: (rec.prizes[p.place] || {}).token || null, status: (rec.prizes[p.place] || {}).status || "pending"})),
    verify: "sha256(json) must equal the sha256 in the memo of the anchor transaction"};
}
/* Hall of Fame for the website: every finished week (newest first) with its podium, best pack, prizes and proof. */
async function publicFame(env) {
  const st = storeOf(env), out = [];
  for (const wk of lastWeeks(26)) {
    const rec = await st.resultGet(wk); if (!rec) continue;
    const d = JSON.parse(rec.json), pr = publicResult(rec).prizes;
    const podium = d.prizes.filter(p => ["1", "2", "3"].includes(p.place)).map(p => {
      const x = d.players.find(y => y.account === p.account) || {}, z = pr.find(y => y.place === p.place) || {};
      return {place: +p.place, name: p.name, xp: x.xp || 0, wins: x.wins || 0, losses: x.losses || 0, token: z.token || null};
    });
    out.push({week: wk, players: d.players.length, podium, pack: d.packs[0] && d.packs[0].wins > 0 ? {id: d.packs[0].id, perMember: d.packs[0].perMember} : null,
      sha256: rec.sha256, anchor: rec.anchor ? rec.anchor.txid : null});
  }
  return json({weeks: out});
}
async function publicResults(env, week) {
  const weeks = week ? [week] : lastWeeks(8);
  for (const wk of weeks) {
    const rec = await weekResult(env, wk);
    if (rec) return json(publicResult(rec));
  }
  return json({error: "no_results"}, 404);
}

/* --- Xaman payloads, signed by the admin (issuer wallet) or a prize winner --- */
async function xamanPayload(env, txjson, instruction, signer, pending) {
  if (!env.XUMM_API_KEY) return json({error: "xaman_not_configured"}, 501);
  const r = await fetch(`${XUMM}/payload`, {method: "POST",
    headers: {"content-type": "application/json", "X-API-Key": env.XUMM_API_KEY, "X-API-Secret": env.XUMM_API_SECRET},
    body: JSON.stringify({txjson, options: {submit: true, expire: 10, ...(signer ? {signers: [signer]} : {})},
      custom_meta: {instruction}})});
  if (!r.ok) return json({error: "xaman_unavailable", status: r.status}, 502);
  const p = await r.json();
  await env.KV.put(`xpay:${p.uuid}`, JSON.stringify(pending), {expirationTtl: 24 * 3600});
  return json({uuid: p.uuid, qr: p.refs.qr_png, deeplink: p.next.always});
}
/* Poll a payload; once signed, record what it did (only once). */
async function xamanResolve(env, uuid, account) {
  if (!/^[0-9a-f-]{36}$/i.test(uuid || "")) return json({error: "bad_uuid"}, 400);
  const pend = await env.KV.get(`xpay:${uuid}`, "json");
  if (!pend || (account && pend.account !== account)) return json({error: "unknown_payload"}, 404);
  const r = await fetch(`${XUMM}/payload/${uuid}`, {headers: {"X-API-Key": env.XUMM_API_KEY, "X-API-Secret": env.XUMM_API_SECRET}});
  if (!r.ok) return json({error: "xaman_unavailable"}, 502);
  const p = await r.json();
  if (p.meta.expired && !p.meta.signed) return json({state: "expired"});
  if (!p.meta.resolved) return json({state: "pending"});
  if (!p.meta.signed) return json({state: "rejected"});
  const txid = p.response.txid, result = p.response.dispatched_result || "", signer = p.response.account;
  if (result && result !== "tesSUCCESS") return json({state: "failed", result});
  if (!pend.done) {
    const st = storeOf(env), rec = await st.resultGet(pend.week);
    if (rec) {
      if (pend.kind === "anchor") rec.anchor = {txid, account: signer, at: Date.now()};
      if (pend.kind === "offer") rec.prizes[pend.place] = {...rec.prizes[pend.place], status: "offered", offerTx: txid, at: Date.now()};
      if (pend.kind === "accept") rec.prizes[pend.place] = {...rec.prizes[pend.place], status: "claimed", claimTx: txid, claimed: Date.now()};
      await st.resultSet(pend.week, rec);
      if (env.KV) await env.KV.put("public:board", "", {expirationTtl: 1});
    }
    await env.KV.put(`xpay:${uuid}`, JSON.stringify({...pend, done: true}), {expirationTtl: 24 * 3600});
  }
  return json({state: "signed", txid, result});
}
const memoHex = s => hexOf(s);
async function adminSeason(env) {
  const weeks = [];
  for (const wk of lastWeeks(6)) {
    const rec = await weekResult(env, wk);
    if (!rec) { weeks.push({week: wk, open: true}); continue; }
    const d = JSON.parse(rec.json);
    weeks.push({week: wk, sha256: rec.sha256, anchor: rec.anchor, players: d.players.length, top: d.players.slice(0, 5), packs: d.packs,
      prizes: d.prizes.map(p => ({...p, ...(rec.prizes[p.place] || {})}))});
  }
  let treasury = [], treasuryError = null, reserved = 0;
  try { treasury = await treasuryFree(env); } catch (e) { treasuryError = String(e.message); }
  // the Scrappys planned for the Advent calendar are kept out of the weekly prizes (owner, 26 Oct)
  const adv = await dashReserved(env), n0 = treasury.length;
  treasury = treasury.filter(n => !adv.has(n.nftId)); reserved = n0 - treasury.length;
  return json({issuer: env.ISSUER, xaman: !!env.XUMM_API_KEY, weeks, treasury, treasuryError, reserved});
}
// nftId → plan key ("dash-<day>" / "grand-<n>") of every Advent prize that is planned but not sent yet
async function dashReserved(env) {
  const out = new Map();
  try { for (const [k, x] of Object.entries(await dashPlan(env))) if (x && x.nftId && !x.sent) out.set(x.nftId, k); } catch {}
  return out;
}
/* The Pixel Scrappys in the issuer wallet that no prize (weekly or Dash) has gone out with yet, with their rarity. */
async function treasuryFree(env) {
  const used = new Set();
  for (const wk of [...lastWeeks(60), ...dashKeys(env)]) {
    const rec = await storeOf(env).resultGet(wk);
    if (rec) for (const x of Object.values(rec.prizes || {})) if (x.nftId) used.add(x.nftId);
  }
  const treasury = (await accountNfts(env, env.ISSUER)).filter(n => !used.has(n.nft_id))
    .map(n => ({nftId: n.nft_id, uri: n.uri, token: +(n.uri.match(/(\d+)\.json$/) || [])[1] || null}))
    .sort((a, b) => (a.token || 0) - (b.token || 0));
  await treasuryRarity(env, treasury);
  return treasury;
}
/* Rarity of each treasury Scrappy from its metadata (disk-cached), so the admin
   page can hand the rarest pieces to the top places. rank: higher = rarer. */
const RARITY_RANK = {common: 1, uncommon: 2, rare: 3, epic: 4, legendary: 5, mythic: 6};
async function treasuryRarity(env, list) {
  let i = 0;
  const work = async () => { while (i < list.length) {
    const n = list[i++];
    try {
      const m = await metaFor(env, n.uri), get = k => (m.attributes.find(a => a.t.toLowerCase() === k) || {}).v || "";
      const handmade = n.token >= 1 && n.token <= 20;              // #1–#20: the hand-built Legendaries
      n.rarity = handmade ? "Legendary" : (get("rarity") || "Common");
      n.handmade = handmade;
      n.set = get("set") || null; n.setMatch = +get("set match") || 0;
      n.rank = handmade ? 7 : (RARITY_RANK[n.rarity.toLowerCase()] || 1);
    } catch { n.rarity = null; n.rank = 0; }
    delete n.uri;
  } };
  await Promise.all(Array.from({length: 6}, work));
}
async function adminAnchor(env, b) {
  const rec = await weekResult(env, String(b.week || ""));
  if (!rec) return json({error: "week_not_closed"}, 409);
  if (rec.anchor) return json({error: "already_anchored", anchor: rec.anchor}, 409);
  const origin = firstOrigin(env) || (env.RETURN_URL || "").replace(/\/$/, "");
  const memo = JSON.stringify({game: "Bark Arena", week: rec.week, sha256: rec.sha256, results: `${origin}/api/public/results?week=${rec.week}`});
  return xamanPayload(env, {TransactionType: "AccountSet", Account: env.ISSUER,
      Memos: [{Memo: {MemoType: memoHex("barkarena/results"), MemoFormat: memoHex("application/json"), MemoData: memoHex(memo)}}]},
    `Bark Arena: anchor the results of the week of ${rec.week} (sha256 ${rec.sha256.slice(0, 12)}…). No XRP is sent.`,
    env.ISSUER, {kind: "anchor", week: rec.week});
}
async function adminPrize(env, b) {
  const rec = await weekResult(env, String(b.week || ""));
  if (!rec) return json({error: "week_not_closed"}, 409);
  const place = String(b.place || ""), win = JSON.parse(rec.json).prizes.find(p => p.place === place);
  if (!win) return json({error: "no_such_prize"}, 404);
  if ((rec.prizes[place] || {}).status === "offered" || (rec.prizes[place] || {}).status === "claimed") return json({error: "already_offered"}, 409);
  const nft = (await accountNfts(env, env.ISSUER)).find(n => n.nft_id === String(b.nftId || ""));
  if (!nft) return json({error: "not_in_treasury"}, 404);
  const adv = (await dashReserved(env)).get(nft.nft_id);
  if (adv) return json({error: "advent_reserved", plan: adv}, 409);       // planned for the Advent calendar
  const token = +(nft.uri.match(/(\d+)\.json$/) || [])[1] || null;
  rec.prizes[place] = {account: win.account, nftId: nft.nft_id, token, status: "signing"};
  await storeOf(env).resultSet(rec.week, rec);
  return xamanPayload(env, {TransactionType: "NFTokenCreateOffer", Account: env.ISSUER, NFTokenID: nft.nft_id,
      Amount: "0", Flags: 1, Destination: win.account},
    `Bark Arena prize, week of ${rec.week}, place ${place}: Pixel Scrappy #${token} for ${win.name}. A free sell offer only this player can accept.`,
    env.ISSUER, {kind: "offer", week: rec.week, place});
}
/* The player's side: prizes won, and accepting one. */
async function myPrizes(env, account) {
  const out = [];
  for (const wk of lastWeeks(12)) {
    const rec = await storeOf(env).resultGet(wk); if (!rec) continue;
    for (const [place, x] of Object.entries(rec.prizes || {}))
      if (x.account === account && (x.status === "offered" || x.status === "claimed"))
        out.push({week: wk, place, token: x.token, nftId: x.nftId, status: x.status});
  }
  for (const key of dashKeys(env)) {
    const rec = await storeOf(env).resultGet(key); if (!rec) continue;
    for (const [place, x] of Object.entries(rec.prizes || {}))
      if (x.account === account && (x.status === "offered" || x.status === "claimed"))
        out.push({week: key, place, token: x.token, nftId: x.nftId, status: x.status, label: rec.label + (rec.winners.length > 1 ? ", place " + place : "")});
  }
  return json({prizes: out});
}
async function claimPrize(env, account, b) {
  const rec = await storeOf(env).resultGet(String(b.week || "")), place = String(b.place || "");
  const x = rec && rec.prizes[place];
  if (!x || x.account !== account || x.status !== "offered") return json({error: "no_prize"}, 404);
  let offers = [];
  try { offers = (await xrplRequest({method: "nft_sell_offers", params: [{nft_id: x.nftId, ledger_index: "validated"}]})).offers || []; }
  catch (e) { if (e.message !== "objectNotFound") return json({error: "xrpl_unavailable"}, 502); }   // no offers left = objectNotFound
  const offer = offers.find(o => o.destination === account && String(o.amount) === "0");
  if (!offer) {
    // already accepted in another wallet? then it's theirs
    const mine = await accountNfts(env, account).catch(() => []);
    if (mine.some(n => n.nft_id === x.nftId)) {
      rec.prizes[place] = {...x, status: "claimed", claimed: Date.now()}; await storeOf(env).resultSet(rec.week, rec);
      return json({state: "claimed"});
    }
    return json({error: "offer_not_found"}, 404);
  }
  const res = await xamanPayload(env, {TransactionType: "NFTokenAcceptOffer", Account: account, NFTokenSellOffer: offer.nft_offer_index},
    `Bark Arena prize: accept Pixel Scrappy #${x.token} into your wallet. It's free — no XRP is paid.`,
    account, {kind: "accept", week: rec.week, place, account});
  const j = await res.json();
  return json({...j, offer: offer.nft_offer_index}, res.status);
}

/* ------------------------------------------------------------------ saves */
/* The whole browser save (bonds, trainer XP, quests, tickets, arena, …) is
   mirrored here per wallet: a backup, and the same progress on every device. */
async function saveGet(env, account) {
  const r = await storeOf(env).saveGet(account);
  return json(r ? {data: r.data, updated: r.updated} : {data: null});
}
async function savePut(env, account, b) {
  const data = b && b.data;
  if (!data || typeof data !== "object" || Array.isArray(data) || data.v !== 1) return json({error: "bad_save"}, 400);
  if (JSON.stringify(data).length > 60000) return json({error: "save_too_large"}, 413);
  const t = Date.now();
  await storeOf(env).saveSet(account, data, t);
  await bondRecord(env, account, data.dogs);
  return json({ok: true, updated: t});
}

/* ------------------------------------------------------------------ the bond travels with the NFT */
/* A dog's training (bond level + XP, record, bond paths) lives in its trainer's save. So that it moves with the NFT
   when the dog is sold or sent to another wallet, the server keeps the latest training per NFT (blob `bonds`), written
   from the saves of the wallet that holds the dog, and hands it to the next holder on their kennel load (`carry`).
   Dogs that changed hands before this existed are looked up once in the other saves (the most trained one wins). */
const bondKey = g => [g.lvl | 0, g.xp | 0];
const bondMore = (a, b) => { const x = bondKey(a), y = bondKey(b); return x[0] !== y[0] ? x[0] > y[0] : x[1] > y[1]; };
const bondClean = g => ({lvl: Math.max(1, Math.min(BOND_MAX, g.lvl | 0 || 1)), xp: Math.max(0, g.xp | 0), w: Math.max(0, g.w | 0), l: Math.max(0, g.l | 0),
  ...(g.path && typeof g.path === "object" ? {path: cleanPath(g.path)} : {})});
// Once per dog, before anything is booked for it: the most trained copy in the other wallets' saves (training from before
// the registry existed, or from a seller). Entries made before this check (no `scanned`) get it once too — they could
// hold a buyer's Bond 1 written by the save upload that comes before the kennel load on sign-in.
async function bondSeed(st, reg, id, account, cache) {
  const e = reg[id];
  if (e && e.scanned) return false;
  cache.all = cache.all || await st.saveAll().catch(() => ({}));
  let best = null;
  for (const [a, r] of Object.entries(cache.all || {})) {
    if (a === account) continue;
    const g = ((((r && r.data) || r || {}).dogs) || {})[id];
    if (g && (g.lvl > 1 || g.xp > 0) && (!best || bondMore(g, best.g))) best = {a, g};
  }
  reg[id] = best && (!e || bondMore(best.g, e)) ? {...bondClean(best.g), by: best.a, at: Date.now(), scanned: true}
    : {...(e || {lvl: 1, xp: 0, w: 0, l: 0, by: null, at: Date.now()}), scanned: true};
  return true;
}
async function bondRecord(env, account, dogs) {
  if (!dogs || typeof dogs !== "object") return;
  // only dogs this wallet holds — and it must be the newest record of that dog on the ledger: a seller whose kennel
  // wasn't reloaded since the sale still has the dog in its old holdings, but the buyer's record is newer
  const st = storeOf(env), all = await st.allHoldings(), mine = all[account];
  if (!mine || !(mine.dogs || []).length) return;
  const held = new Set();
  for (const d of mine.dogs) if (!Object.entries(all).some(([a, h]) => a !== account && (h.updated || 0) > (mine.updated || 0) && (h.dogs || []).some(x => x.id === d.id))) held.add(d.id);
  if (!held.size) return;
  const reg = (await st.blobGet("bonds")) || {}, cache = {};
  let dirty = false;
  for (const [id, g] of Object.entries(dogs)) {
    if (!held.has(id) || !g || typeof g !== "object") continue;      // only the wallet that holds the dog writes its training
    if (await bondSeed(st, reg, id, account, cache)) dirty = true;
    const e = bondClean(g), old = reg[id];
    if (old && old.by === account && old.lvl === e.lvl && old.xp === e.xp && old.w === e.w && old.l === e.l && JSON.stringify(old.path || null) === JSON.stringify(e.path || null)) continue;
    if (old && old.by !== account && bondMore(old, e)) continue;   // a new holder's fresh save must not erase the carried bond before adopting it
    const past = [...new Set([...((old && old.past) || []), ...(old && old.by && old.by !== account ? [old.by] : [])])].filter(a => a !== account).slice(-8);
    reg[id] = {...e, by: account, at: Date.now(), scanned: true, ...(past.length ? {past} : {})}; dirty = true;
  }
  if (dirty) await st.blobSet("bonds", reg);
}
async function bondCarry(env, account, ids) {
  if (!ids.length) return {};
  const st = storeOf(env), reg = (await st.blobGet("bonds")) || {}, out = {}, cache = {};
  let dirty = false;
  for (const id of ids) {
    if (await bondSeed(st, reg, id, account, cache)) dirty = true;   // once per dog: training in other wallets' saves
    const e = reg[id];
    if (e.by && e.by !== account && (e.lvl > 1 || e.xp > 0)) out[id] = {lvl: e.lvl, xp: e.xp, w: e.w, l: e.l, ...(e.path ? {path: e.path} : {})};
  }
  if (dirty) await st.blobSet("bonds", reg);
  return out;
}

/* ------------------------------------------------------------------ admin */
/* /api/admin/export and /api/admin/csv, only with ?key=ADMIN_KEY (unset = off). */
function adminOk(env, url) {
  const k = url.searchParams.get("key") || "";
  if (!env.ADMIN_KEY || k.length !== env.ADMIN_KEY.length) return false;
  let diff = 0;
  for (let i = 0; i < k.length; i++) diff |= k.charCodeAt(i) ^ env.ADMIN_KEY.charCodeAt(i);
  return diff === 0;
}
async function adminData(env) {
  const st = storeOf(env), d = await st.dump(), saves = await st.saveAll();
  const wk = weekOf(), now = Date.now();
  const accounts = [...new Set([...Object.keys(d.players || {}), ...Object.keys(saves)])];
  const rows = accounts.map(a => {
    const s = (saves[a] || {}).data || {}, weeks = d.weekly.filter(r => r.account === a), cur = weeks.find(r => r.week === wk) || {};
    const bonds = Object.values(s.dogs || {}).map(g => g.lvl || 1);
    const sum = k => weeks.reduce((n, r) => n + (r[k] | 0), 0);
    return {
      account: a, name: ((d.profiles || {})[a] || {}).name || "", lastSeen: d.players[a] ? new Date(d.players[a]).toISOString() : "",
      saveUpdated: saves[a] ? new Date(saves[a].updated).toISOString() : "",
      trainerXp: s.trainerXp | 0, trainerLevel: 1 + Math.floor((s.trainerXp | 0) / 250), rankedFights: s.fights | 0,
      streak: s.streak | 0, bestStreak: s.best | 0, tickets: s.tickets | 0,
      dogs: bonds.length, maxBond: bonds.length ? Math.max(...bonds) : 0,
      arenaRuns: (s.arena || {}).runs | 0, arenaBest: (s.arena || {}).best | 0,
      pack: ((d.packs || {})[a] || {}).pack || s.pack || "",
      scrappysHeld: (((d.holdings || {})[a] || {}).tokens || []).length,
      weekWins: cur.wins | 0, weekLosses: cur.losses | 0, weekXp: cur.xp | 0, weekStreak: cur.streak | 0,
      totalWins: sum("wins"), totalLosses: sum("losses"), totalXp: sum("xp"), weeksPlayed: weeks.filter(r => (r.wins | 0) + (r.losses | 0) > 0).length,
    };
  }).sort((x, y) => y.totalXp - x.totalXp || y.trainerXp - x.trainerXp);
  const since = ms => rows.filter(r => r.lastSeen && now - Date.parse(r.lastSeen) < ms).length;
  return {
    exported: new Date().toISOString(), week: wk,
    summary: {players: rows.length, activeToday: since(864e5), active7d: since(7 * 864e5), savesStored: Object.keys(saves).length,
              playedThisWeek: rows.filter(r => r.weekWins + r.weekLosses > 0).length},
    rows, raw: {...d, saves},
  };
}
function toCsv(rows) {
  if (!rows.length) return "account\n";
  const cols = Object.keys(rows[0]);
  const cell = v => { const t = String(v ?? ""); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  return [cols.join(","), ...rows.map(r => cols.map(c => cell(r[c])).join(","))].join("\n") + "\n";
}

/* ------------------------------------------------------------------ Joey */
/* Joey Wallet sign-in (browser extension, XLS-72d provider `signIn`).
   1. /auth/joey/start hands out a one-time nonce (5 minutes).
   2. The wallet signs a CAIP-122 "Sign in with XRPL" message carrying that nonce
      — or, for a Ledger account, a canonical unsubmittable 1-drop Payment to
      itself (Sequence 0) with the nonce in a memo.
   3. /auth/joey/verify checks the signature, that the key belongs to the
      address, that the domain is ours and the nonce is fresh, then issues the
      same session as a Xaman sign-in. */
const JOEY_NONCE_TTL = 300;
const hexOf = (str) => Array.from(enc.encode(str), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
function ourHosts(env, req) {
  const hosts = [];
  for (const u of [env.RETURN_URL, ...(env.ORIGIN || "").split(",")]) {
    try { if (u && u.trim()) hosts.push(new URL(u.trim()).host); } catch {}
  }
  // unconfigured (local dev): fall back to the page the request came from
  if (!hosts.length) { try { hosts.push(new URL(req.headers.get("origin")).host); } catch {} }
  return hosts;
}
async function joeyStart(env) {
  if (!env.KV) return json({error: "no_kv"}, 500);
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("");
  await env.KV.put(`joey:${nonce}`, "1", {expirationTtl: JOEY_NONCE_TTL});
  return json({nonce, statement: "Sign in to Bark Arena. No transaction, no fee."});
}
async function takeNonce(env, nonce) {
  if (!nonce || !/^[0-9a-f]{16,64}$/i.test(nonce) || !env.KV) return false;
  const ok = await env.KV.get(`joey:${nonce}`);
  if (ok) await env.KV.put(`joey:${nonce}`, "", {expirationTtl: 1});   // one use only
  return !!ok;
}
function verifyCaip122(env, req, b) {
  const msg = String(b.message || ""), pub = String(b.publicKey || ""), sig = String(b.signature || "");
  const lines = msg.split("\n");
  const head = /^(.+) wants you to sign in with your XRPL account:$/.exec(lines[0] || "");
  if (!head) return {error: "bad_message"};
  const address = (lines[1] || "").trim();
  const field = (name) => { const l = lines.find(x => x.startsWith(name + ": ")); return l ? l.slice(name.length + 2).trim() : ""; };
  if (!ourHosts(env, req).includes(head[1])) return {error: "wrong_domain"};
  const issued = Date.parse(field("Issued At"));
  if (issued && Math.abs(Date.now() - issued) > 10 * 60 * 1000) return {error: "stale_message"};
  const exp = Date.parse(field("Expiration Time"));
  if (exp && exp < Date.now()) return {error: "expired_message"};
  let valid = false;
  try { valid = verifySig(hexOf(msg), sig, pub) && deriveAddress(pub) === address; } catch {}
  if (!valid) return {error: "bad_signature"};
  return {address, nonce: field("Nonce")};
}
function verifyChallengeTx(b) {
  let tx;
  try {
    tx = b.txBlob ? decodeTx(String(b.txBlob))                       // WalletConnect returns the signed blob
       : typeof b.signedTx === "string" ? JSON.parse(b.signedTx) : b.signedTx;
  } catch { return {error: "bad_tx"}; }
  // A payment of XRP to yourself: rippled refuses it (temREDUNDANT), so this
  // signature can never move funds, whatever Sequence the wallet filled in.
  if (!tx || tx.TransactionType !== "Payment" || tx.Account !== tx.Destination || typeof tx.Amount !== "string") return {error: "not_a_challenge"};
  let valid = false;
  try { valid = verifySig(encodeForSigning(tx), tx.TxnSignature, tx.SigningPubKey) && deriveAddress(tx.SigningPubKey) === tx.Account; } catch {}
  if (!valid) return {error: "bad_signature"};
  let nonce = "";
  for (const m of tx.Memos || []) {
    try { const d = JSON.parse(hex2str(m.Memo && m.Memo.MemoData)); if (d && d.challenge) nonce = String(d.challenge); } catch {}
  }
  return {address: tx.Account, nonce};
}
async function joeyVerify(env, req, b) {
  const r = b && (b.signedTx || b.txBlob) ? verifyChallengeTx(b) : verifyCaip122(env, req, b || {});
  if (r.error) return json({error: r.error}, 401);
  if (b.address && b.address !== r.address) return json({error: "address_mismatch"}, 401);
  if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(r.address)) return json({error: "bad_account"}, 400);
  if (!(await takeNonce(env, r.nonce))) return json({error: "stale_nonce"}, 401);
  await storeOf(env).seen(r.address, Date.now());
  return json({state: "signed", account: r.address, token: await mintSession(env, r.address), via: "joey"});
}

async function postStats(env, account, b) {
  const wk = weekOf();
  const c = await fairCap(env, account, wk, {wins: Math.max(0, Math.min(500, b.wins|0)), xp: Math.max(0, Math.min(20000, b.xp|0)), streak: Math.max(0, Math.min(200, b.streak|0))});
  const wins = c.wins, xp = c.xp, streak = c.streak;
  const losses = Math.max(0, Math.min(500, b.losses|0));
  await storeOf(env).weekly(account, wk, wins, xp, streak, Date.now(), losses);
  await refCheck(env, account).catch(() => {});
  const rec = await myPack(env, account);
  await storeOf(env).weeklyPack(account, wk, rec.pack);
  return json({ok:true, week:wk});
}
async function ladder(env, me, week) {
  // ?week=YYYY-MM-DD (a Monday) reads a finished week for the weekly results; default is this week
  const now = weekOf();
  const wk = /^\d{4}-\d{2}-\d{2}$/.test(week || "") && week <= now ? weekOf(new Date(week + "T12:00:00Z")) : now;
  const st = storeOf(env);
  const [x, w, s] = await Promise.all([st.top(wk, "xp"), st.top(wk, "wins"), st.top(wk, "streak")]);
  const names = await st.profiles();
  const ach = await achCounts(env);
  const fmt = (rows) => rows.map(r => ({who: displayName(names, r.account), v: r.v, you: r.account === me, ...(ach[r.account] ? {ach: ach[r.account]} : {}), ...(isTeam(env, r.account) ? {team: true} : {})}));
  const mine = me ? {xp: await st.rank(wk, "xp", me), wins: await st.rank(wk, "wins", me), streak: await st.rank(wk, "streak", me)} : null;
  // every player active this week (the page shows them all in a scrollable, sortable list)
  const all = (await st.weekRows(wk)).filter(r => (r.xp | 0) > 0 || (r.wins | 0) > 0 || (r.losses | 0) > 0).map(r => ({who: displayName(names, r.account),
    xp: r.xp | 0, wins: r.wins | 0, losses: r.losses | 0, streak: r.streak | 0, pack: r.pack || null, ...(r.account === me ? {you: true} : {}),
    ...(ach[r.account] ? {ach: ach[r.account]} : {}), ...(isTeam(env, r.account) ? {team: true} : {})}));
  return json({week:wk, players: await st.count(wk), xp: fmt(x), wins: fmt(w), streak: fmt(s), mine, all});
}
/* Public, read-only standings for the website (scrappyxrp.fun/barkarena/):
   this week's player boards, packs this week and how last week ended.
   No sign-in, wallets shortened, cached for a minute. */
async function publicBoard(env) {
  const k = "public:board";
  // a cleared entry is "" (see setProfile), which is not JSON: treat it as a miss
  const c = env.KV ? await env.KV.get(k, "json").catch(() => null) : null;
  if (c) return c;
  const st = storeOf(env), wk = weekOf(), last = weekOf(new Date(Date.now() - 7 * 864e5));
  const names = await st.profiles();
  const fmt = rows => rows.map(r => ({who: displayName(names, r.account), v: r.v, ...(isTeam(env, r.account) ? {team: true} : {})}));
  const [x, w, s] = await Promise.all([st.top(wk, "xp"), st.top(wk, "wins"), st.top(wk, "streak")]);
  const [lx, lw, ls] = await Promise.all([st.top(last, "xp"), st.top(last, "wins"), st.top(last, "streak")]);
  const out = {
    week: wk, players: await st.count(wk), xp: fmt(x), wins: fmt(w), streak: fmt(s),
    packs: await packRows(env, wk),
    last: {week: last, players: await st.count(last), xp: fmt(lx), wins: fmt(lw), streak: fmt(ls), packs: await packRows(env, last)},
    updated: new Date().toISOString(),
  };
  if (env.KV) await env.KV.put(k, JSON.stringify(out), {expirationTtl: 60});
  return out;
}
async function check(env, account) {
  const rep = {ok:true, config:{
    issuer: env.ISSUER && env.ISSUER.startsWith("r") ? env.ISSUER : "FEHLT",
    taxon: env.TAXON || "* (alle)", origin: env.ORIGIN || "FEHLT",
    xaman_keys: !!(env.XUMM_API_KEY && env.XUMM_API_SECRET), session_secret: !!env.SESSION_SECRET,
    kv: !!env.KV, db: !!(env.DB || env.STORE)}};
  try { await storeOf(env).ping(); rep.config.db_reachable = true; } catch (e) { rep.config.db_reachable = String(e.message); rep.ok = false; }
  if (!account) { rep.hint = "Hänge ?account=rDEINEADRESSE an, um eine echte Wallet zu prüfen."; return json(rep); }
  try {
    const nfts = await accountNfts(env, account);
    rep.wallet = {account, pixel_scrappys: nfts.length, samples: []};
    for (const n of nfts.slice(0, 3)) {
      const s = {nft_id: n.nft_id, uri: n.uri};
      try {
        const m = await metaFor(env, n.uri);
        s.name = m.name; s.token = m.token; s.attributes = m.attributes.length; s.image = m.image;
        if (m.image) { try { const ir = await fetchAny(ipfsAlternatives(m.image, env)); s.image_status = ir.status; s.image_type = ir.headers.get("content-type"); } catch (e) { s.image_status = e.message; rep.ok = false; } }
      } catch (e) { s.error = String(e.message); rep.ok = false; }
      rep.wallet.samples.push(s);
    }
    {
      // List everything this wallet holds, grouped, so the right ISSUER/TAXON
      // can be read straight off this page.
      const every = await accountNfts(env, account, true);
      const groups = {};
      for (const n of every) {
        const k = n.issuer + "|" + n.taxon;
        (groups[k] = groups[k] || {issuer: n.issuer, taxon: String(n.taxon), count: 0, sample_uri: n.uri}).count++;
      }
      const list = Object.values(groups).sort((a, b) => b.count - a.count);
      for (const g of list.slice(0, 6)) {
        try { const m = await metaFor(env, g.sample_uri); g.sample_name = m.name; } catch (e) { g.sample_name = "(Metadaten nicht lesbar: " + e.message + ")"; }
      }
      rep.wallet.all_nfts_by_issuer = list;
      rep.wallet.nfts_total = every.length;
      if (!nfts.length) rep.hint = list.length
        ? `Keine NFTs mit ISSUER=${env.ISSUER} und TAXON=${env.TAXON}. Diese Wallet hält aber ${every.length} NFT(s) in ${list.length} Gruppe(n) — siehe all_nfts_by_issuer. Bei der Gruppe mit "Pixel Scrappy" im sample_name stehen der richtige Issuer und Taxon.`
        : "Diese Wallet hält überhaupt keine NFTs. Richtige Adresse?";
      if (!nfts.length) rep.ok = false;
    }
  } catch (e) { rep.wallet = {error: String(e.message)}; rep.ok = false; }
  return json(rep);
}

/* An NFT image through the gateways, kept on disk for good (images never change). */
const COLLECTION_BASE = "ipfs://bafybeid7e5yfl4x2mr5hlhs2z574ohmmcx4eewarnwbv7a3euln7sgz3de/";
/* A picture is only kept when it is complete: a gateway can answer 200 with an error page or cut the transfer short,
   and a broken PNG then shows as coloured noise in the ring (owner's report, 22 Oct) — and stayed so, from the cache. */
function imgOk(buf) {
  const b = new Uint8Array(buf), n = b.length, has = (o, ...x) => x.every((v, k) => b[o + k] === v);
  if (n < 64) return false;
  if (has(0, 0x89, 0x50, 0x4E, 0x47)) {                                   // PNG: must end with the IEND chunk
    for (let k = n - 8; k >= Math.max(0, n - 64); k--) if (has(k, 0x49, 0x45, 0x4E, 0x44)) return true;
    return false;
  }
  if (has(0, 0xFF, 0xD8)) { for (let k = n - 2; k >= Math.max(0, n - 32); k--) if (has(k, 0xFF, 0xD9)) return true; return false; }   // JPEG
  if (has(0, 0x47, 0x49, 0x46)) return b[n - 1] === 0x3B;                  // GIF
  if (has(0, 0x52, 0x49, 0x46, 0x46) && has(8, 0x57, 0x45, 0x42, 0x50)) return n >= (b[4] | b[5] << 8 | b[6] << 16 | b[7] << 24) + 8;   // WEBP
  return false;
}
async function serveImg(env, u) {
  u = resolveUrl(u, env) || u;
  if (!/^https:\/\//i.test(u) || !hostAllowed(u, env)) return json({error:"img_not_allowed"}, 400);
  const hit = env.FILES ? await env.FILES.getBin("img:" + u) : null;
  const head = type => ({"content-type": type, "cache-control":"public, max-age=86400"});
  if (hit && imgOk(hit.body)) return new Response(hit.body, {status:200, headers: head(hit.type)});
  // all gateways raced first; if the winner sent a broken picture, the others one after another
  const alts = ipfsAlternatives(u, env);
  let r;
  try { r = await fetchAny(alts, {cf: {cacheTtl: META_TTL, cacheEverything: true}}); }
  catch (e) { return json({error:"img_" + e.message}, 502); }
  let buf = await r.arrayBuffer(), type = r.headers.get("content-type") || "image/png";
  for (let k = 0; !imgOk(buf) && k < alts.length; k++) {
    try { const x = await fetchAny([alts[k]], {}); const b2 = await x.arrayBuffer(); if (imgOk(b2)) { buf = b2; type = x.headers.get("content-type") || type; } } catch {}
  }
  if (!imgOk(buf)) return json({error: "img_broken"}, 502);
  if (!/^image\//.test(type)) type = "image/png";
  if (env.FILES) await env.FILES.putBin("img:" + u, buf, type);
  return new Response(buf, {status:200, headers: head(type)});
}

/* ------------------------------------------------------------------ plumbing */
const json = (o, s = 200) => new Response(JSON.stringify(o, null, 1), {status:s, headers:{"content-type":"application/json; charset=utf-8"}});
function firstOrigin(env) { return (env.ORIGIN || "").split(",")[0].trim(); }
function corsFor(req, env) {
  const o = req.headers.get("origin") || "";
  const list = (env.ORIGIN || "").split(",").map(s => s.trim()).filter(Boolean);
  const allow = list.includes(o) ? o : (list[0] || "*");
  return {"access-control-allow-origin": allow, "vary":"origin",
          "access-control-allow-headers":"content-type,authorization", "access-control-allow-methods":"GET,POST,OPTIONS"};
}
function withCors(res, cors) {
  const h = new Headers(res.headers); for (const [k, v] of Object.entries(cors)) h.set(k, v);
  return new Response(res.body, {status: res.status, headers: h});
}

export default {
  async scheduled(event, env) {
    env = {...env, ISSUER: String(env.ISSUER || "").trim(), TAXON: String(env.TAXON ?? "").trim()};
    await tick(env).catch(e => console.error("tick", e && e.message));
  },
  async fetch(req, env) {
    env = {...env, ISSUER: String(env.ISSUER || "").trim(), TAXON: String(env.TAXON ?? "").trim()};
    const url = new URL(req.url), cors = corsFor(req, env);
    if (req.method === "OPTIONS") return new Response(null, {headers: cors});
    try {
      const p = url.pathname;
      if (p === "/" ) return withCors(json({ok:true, service:"bark-arena"}), cors);
      if (p === "/public/board") {
        const r = json(await publicBoard(env));
        r.headers.set("access-control-allow-origin", "*");          // any site may show the board
        r.headers.set("cache-control", "public, max-age=60");
        return r;
      }
      if (p === "/admin/export" || p === "/admin/csv") {
        if (!adminOk(env, url)) return json({error: "forbidden"}, 403);
        const data = await adminData(env), day = new Date().toISOString().slice(0, 10);
        if (p === "/admin/csv") return new Response(toCsv(data.rows), {headers: {"content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="bark-arena-players-${day}.csv"`, "cache-control": "no-store"}});
        const r = json(data);
        if (url.searchParams.has("download")) r.headers.set("content-disposition", `attachment; filename="bark-arena-backup-${day}.json"`);
        r.headers.set("cache-control", "no-store");
        return r;
      }
      if (p === "/public/fame") {
        const r = await publicFame(env);
        r.headers.set("access-control-allow-origin", "*");
        r.headers.set("cache-control", "public, max-age=300");
        return r;
      }
      if (p === "/public/results") {
        const r = await publicResults(env, url.searchParams.get("week"));
        r.headers.set("access-control-allow-origin", "*");
        r.headers.set("cache-control", "public, max-age=60");
        return r;
      }
      if (p.startsWith("/admin/") && p !== "/admin/export" && p !== "/admin/csv") {
        if (!adminOk(env, url)) return json({error: "forbidden"}, 403);
        const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
        let r = json({error: "not_found"}, 404);
        if (p === "/admin/season") r = await adminSeason(env);
        if (p === "/admin/anchor" && req.method === "POST") r = await adminAnchor(env, b);
        if (p === "/admin/prize" && req.method === "POST") r = await adminPrize(env, b);
        if (p === "/admin/xaman") r = await xamanResolve(env, url.searchParams.get("uuid"));
        if (p === "/admin/funnel") r = await adminFunnel(env);
        if (p === "/admin/dash") r = await adminDash(env);
        if (p === "/admin/dash/prize" && req.method === "POST") r = await adminDashPrize(env, b);
        if (p === "/admin/dash/plan" && req.method === "POST") r = await adminDashPlan(env, b);
        if (p === "/admin/fair") r = await adminFair(env, url.searchParams.get("week"));
        if (p === "/admin/tickets" || p === "/admin/tickets/scan" || (p === "/admin/tickets/grant" && req.method === "POST")) r = await adminBonus(env, p, b, url);
        if (p === "/admin/chat" || ((p === "/admin/chat/del" || p === "/admin/chat/mute") && req.method === "POST")) r = await adminChat(env, p, b);
        r.headers.set("cache-control", "no-store");
        return r;
      }
      if (p === "/public/hit" && req.method === "POST") {
        const r = await funnelHit(env, await req.json().catch(() => null));
        r.headers.set("access-control-allow-origin", "*");
        return r;
      }
      if (p === "/public/replay") return await publicReplay(env, url.searchParams.get("id"));
      if (p === "/public/replays") {
        const r = await publicReplays(env, url);
        r.headers.set("access-control-allow-origin", "*"); r.headers.set("cache-control", "no-store");
        return r;
      }
      if (p === "/public/dogimg") {                                  // the TV's dog pictures: collection tokens only
        const t = +url.searchParams.get("t");
        if (!(t >= 1 && t <= 5000)) return json({error: "bad_token"}, 400);
        try {
          const m = await metaFor(env, (env.COLLECTION_BASE || COLLECTION_BASE) + t + ".json");
          const r = await serveImg(env, m.image || "");
          r.headers.set("access-control-allow-origin", "*");
          return r;
        } catch (e) { return json({error: String(e.message)}, 502); }
      }
      if (p === "/public/dog") {
        const d = await dogPublic(env, url.searchParams.get("t")), r = d ? json(d) : json({error: "bad_token"}, 400);
        r.headers.set("access-control-allow-origin", "*"); r.headers.set("cache-control", "public, max-age=60");
        return r;
      }
      if ((p === "/public/vs/start" || p === "/public/vs/round") && req.method === "POST") {   // a guest fights a dog by its challenge link
        let b = {}; try { b = JSON.parse(await req.text()) || {}; } catch {}
        return withCors(p.endsWith("start") ? await vsStart(env, req, b) : await vsRound(env, b), cors);
      }
      if (p === "/public/boss") {
        const r = json(await bossPublic(env, null));
        r.headers.set("access-control-allow-origin", "*"); r.headers.set("cache-control", "public, max-age=30");
        return r;
      }
      if (p === "/public/dash/claim" && req.method === "POST") {   // text/plain body: no CORS preflight from the website
        let b = {}; try { b = JSON.parse(await req.text()); } catch {}
        const r = await dashPublicClaim(env, b); r.headers.set("access-control-allow-origin", "*"); return r;
      }
      if (p === "/public/dash/claim") {
        const r = await dashClaimStatus(env, url.searchParams.get("uuid")); r.headers.set("access-control-allow-origin", "*"); return r;
      }
      if ((p === "/public/dash/start" || p === "/public/dash/end") && req.method === "POST") {   // guests without a wallet
        let b = {}; try { b = JSON.parse(await req.text()); } catch {}
        return withCors(p.endsWith("start") ? await dashGuestStart(env, req, b) : await dashGuestEnd(env, b), cors);
      }
      if (p === "/public/dash/code" && req.method === "POST") {   // the page's tester field (text/plain, no wallet)
        let b = {}; try { b = JSON.parse(await req.text()); } catch {}
        return withCors(await dashCode(env, req, b), cors);
      }
      if (p === "/public/dash") {
        const r = json(await dashBoard(env, null, url.searchParams.get("skin")));   // names only, never wallets
        r.headers.set("access-control-allow-origin", "*"); r.headers.set("cache-control", "public, max-age=60");
        return r;
      }
      if (p === "/public/nft") return withCors(await nftLookup(env, url.searchParams.get("t")), cors);
      if (p === "/check") return withCors(await check(env, url.searchParams.get("account")), cors);
      if (p === "/auth/start" && req.method === "POST") return withCors(await authStart(env), cors);
      if (p === "/auth/joey/start" && req.method === "POST") return withCors(await joeyStart(env), cors);
      if (p === "/auth/joey/verify" && req.method === "POST") return withCors(await joeyVerify(env, req, await req.json().catch(() => ({}))), cors);
      if (p === "/auth/status") return withCors(await authStatus(env, url.searchParams.get("uuid") || ""), cors);

      const account = await readSession(env, (req.headers.get("authorization") || "").replace(/^Bearer /, ""));
      if (p === "/ladder") return withCors(await ladder(env, account, url.searchParams.get("week")), cors);
      if (p === "/dash/board") { const gq = url.searchParams.get("guest") || "";   // a guest sees its own rows marked
        return withCors(json(await dashBoard(env, account || (GUEST_RE.test(gq) ? "g:" + gq : null), url.searchParams.get("skin"))), cors); }
      if (!account) return withCors(json({error:"unauthorized"}, 401), cors);

      if (p === "/me/kennel") return withCors(await kennel(env, account, url.searchParams.has("fresh")), cors);
      if (p === "/packs") return withCors(await packs(env, account), cors);
      if (p === "/pack" && req.method === "POST") return withCors(await packMove(env, account, await req.json()), cors);
      if (p === "/profile" && req.method === "POST") return withCors(await setProfile(env, account, await req.json().catch(() => null)), cors);
      if (p === "/lend" && req.method === "GET") return withCors(json(await lendInfo(env, account)), cors);
      if (p === "/lend" && req.method === "POST") return withCors(await lendStart(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/lend/list" && req.method === "POST") return withCors(await marketList(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/lend/unlist" && req.method === "POST") return withCors(await marketUnlist(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/lend/take" && req.method === "POST") return withCors(await marketTake(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/lend/end" && req.method === "POST") return withCors(await lendEnd(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/lend/report" && req.method === "POST") return withCors(await lendReport(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/bonus" && req.method === "GET") return withCors(await bonusGet(env, account), cors);
      if (p === "/bonus/claim" && req.method === "POST") return withCors(await bonusClaim(env, account), cors);
      if (p === "/src" && req.method === "POST") return withCors(await srcSet(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/replay" && req.method === "POST") return withCors(await replayPost(env, account, await req.json().catch(() => null)), cors);
      if (p === "/tv") return withCors(await tvOpt(env, account, req.method === "POST" ? await req.json().catch(() => ({})) : null), cors);
      if (p === "/lend/seek" && req.method === "POST") return withCors(await lendSeek(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/chat" && req.method === "GET") return withCors(await chatGet(env, account, url.searchParams.get("since"), url.searchParams.get("ch")), cors);
      if (p === "/chat" && req.method === "POST") return withCors(await chatPost(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/lend/claim" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        await storeOf(env).lendClear(account, +b.upTo || 0);
        return withCors(json({ok: true}), cors);
      }
      if (p === "/prizes") return withCors(await myPrizes(env, account), cors);
      if (p === "/prizes/claim" && req.method === "POST") return withCors(await claimPrize(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/prizes/status") return withCors(await xamanResolve(env, url.searchParams.get("uuid"), account), cors);
      if (p.startsWith("/club/")) return withCors(await clubRoute(env, account, p, req, url), cors);
      if (p === "/arena/squad" && req.method === "POST") return withCors(await arenaSquad(env, account, await req.json().catch(() => null)), cors);
      if (p === "/arena/result" && req.method === "POST") return withCors(await arenaResult(env, account, await req.json().catch(() => null)), cors);
      if (p === "/arena/defense" && req.method === "GET") return withCors(json({items: await storeOf(env).defenseGet(account)}), cors);
      if (p === "/arena/defense/claim" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        await storeOf(env).defenseClear(account, +b.upTo || 0);
        return withCors(json({ok: true}), cors);
      }
      if (p === "/arena/rivals") return withCors(await arenaRivals(env, account), cors);
      if (p === "/save" && req.method === "GET") return withCors(await saveGet(env, account), cors);
      if (p === "/save" && req.method === "POST") return withCors(await savePut(env, account, await req.json().catch(() => null)), cors);
      if (p === "/taken") return withCors(json({tokens: await storeOf(env).taken()}), cors);
      if (p === "/meta") return withCors(json(await metaFor(env, url.searchParams.get("uri") || "")), cors);
      if (p === "/img") return withCors(await serveImg(env, url.searchParams.get("u") || ""), cors);
      if (p === "/stats" && req.method === "POST") return withCors(await postStats(env, account, await req.json()), cors);
      if (p === "/boss") return withCors(json(await bossPublic(env, account)), cors);
      if (p === "/ach" && req.method === "GET") return withCors(json({ach: ((await storeOf(env).blobGet("ach")) || {})[account] || {}}), cors);
      if (p === "/ach" && req.method === "POST") return withCors(await achPost(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/ref" && req.method === "GET") return withCors(await refInfo(env, account), cors);
      if (p === "/ref" && req.method === "POST") return withCors(await refSet(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/dash/start" && req.method === "POST") return withCors(await dashStart(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/dash/end" && req.method === "POST") return withCors(await dashEnd(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/fight/start" && req.method === "POST") return withCors(await fightStart(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/fight/round" && req.method === "POST") return withCors(await fightRound(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/fight/abort" && req.method === "POST") return withCors(await fightAbort(env, account, await req.json().catch(() => ({}))), cors);
      if (p === "/fight/ghost" && req.method === "POST") return withCors(await fightGhost(env, account, await req.json().catch(() => ({}))), cors);
      return withCors(json({error:"not_found"}, 404), cors);
    } catch (e) {
      return withCors(json({error: String(e.message || e)}, 500), cors);
    }
  },
};
