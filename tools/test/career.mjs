// v43: challenge links (/vs/<n>, a guest without a wallet fights a holder's real dog) and career pages (/dog/<n>).
// Usage: CHROMIUM=… node tools/test/career.mjs <outdir>
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { readPng } from "../../pages.js";
const S = process.argv[2], D = S + "/dataCareer", PORT = +process.env.PORT || 3971, U = "http://127.0.0.1:" + PORT;
fs.rmSync(D, {recursive: true, force: true}); fs.mkdirSync(D + "/saves", {recursive: true}); fs.mkdirSync(S + "/shots", {recursive: true});
fs.writeFileSync(D + "/session.secret", "testsecret");
const OWN = "rRiva1OneXXXXXXXXXXXXXXXXXXXXX", PL = "rTutoria1P1ayerXXXXXXXXXXXXXXX", OLD = "rFriendWithDogXXXXXXXXXXXXXXXX";
const id = t => "000800" + String(t).padStart(6, "0"), uri = t => `ipfs://bafyX/${t}.json`, dogs = a => a.map(t => ({t, id: id(t), uri: uri(t)}));
const weekOf = d => { d = new Date(d); d.setUTCHours(12); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return d.toISOString().slice(0, 10); };
const LW = weekOf(Date.now() - 7 * 864e5), now = Date.now();
const RID = "ab".repeat(9), def = (t, r) => ({id: id(t), token: t, name: "Pixel Scrappy #" + t, rarity: r, set: null, setMatch: 0, legendary: null, traits: [], bg: ""});
const rep = {id: RID, at: now - 864e5, kind: "ranked", rules: 2, stage: null, result: "W", close: true, P: {def: def(3101, "Common"), lvl: 9, who: "MoonPup"}, E: {def: {...def(5, "Legendary"), legendary: "5"}, lvl: 9, who: null}, rounds: [{a: "bite", b: "taunt", seed: 1}]};
fs.writeFileSync(D + "/store.json", JSON.stringify({players: {}, weekly: {[LW + "|" + OWN]: {account: OWN, week: LW, wins: 9, losses: 2, xp: 300, streak: 4, updated: now}},
  holdings: {[OWN]: {tokens: [3101, 3102, 3103], dogs: dogs([3101, 3102, 3103]), updated: now}, [PL]: {tokens: [2723, 2715, 2724, 8], dogs: dogs([2723, 2715, 2724, 8]), updated: now}},
  profiles: {[OWN]: {name: "MoonPup", updated: 1}, [PL]: {name: "BarkBoss", updated: 1}},
  blobs: {bonds: {[id(3101)]: {lvl: 12, xp: 40, w: 60, l: 20, by: OWN, past: [OLD], at: now, scanned: true}}, ["fair:" + LW]: {[OWN]: {xp: 300, wins: 9, losses: 2, streak: 4, dogs: {3101: 250, 3102: 50}}},
    replays: [{id: RID, at: rep.at, kind: "ranked", score: 5, a: "MoonPup", b: null, body: rep}]}}));
fs.writeFileSync(D + `/saves/${OWN}.json`, JSON.stringify({updated: now, data: {v: 1, updatedAt: now, dogs: {[id(3101)]: {lvl: 12, xp: 40, w: 60, l: 20}}}}));
fs.writeFileSync(D + `/saves/${PL}.json`, JSON.stringify({updated: now, data: {v: 1, dogs: {[id(2723)]: {lvl: 4, xp: 0, w: 3, l: 1}}}}));
const srv = spawn("node", [new URL("./tut-mock.mjs", import.meta.url).pathname], {env: {...process.env, PORT: String(PORT), DATA_DIR: D, ISSUER: "rI", TAXON: "369", ADMIN_KEY: "adm"}, stdio: ["ignore", "ignore", "inherit"]});
const bye = c => { try { srv.kill(); } catch {} process.exit(c); };
setTimeout(() => { console.log("TIMEOUT"); bye(1); }, 200000);
for (const k of ["unhandledRejection", "uncaughtException"]) process.on(k, e => { console.log("ERR", e && e.stack || e); bye(1); });
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
await new Promise(r => setTimeout(r, 1800));
const mint = a => { const b = Buffer.from(JSON.stringify({a, exp: 2e9})).toString("base64url"); return b + "." + crypto.createHmac("sha256", "testsecret").update(b).digest("base64url"); };
const post = async (path, body, ip = "10.0.0.1", a) => { const r = await fetch(U + "/api" + path, {method: "POST", headers: {"content-type": "text/plain", "x-forwarded-for": ip, ...(a ? {authorization: "Bearer " + mint(a)} : {})}, body: JSON.stringify(body)}); return {status: r.status, ...(await r.json())}; };
const get = async (path, a) => (await fetch(U + "/api" + path, {headers: a ? {authorization: "Bearer " + mint(a)} : {}})).json();
const G = n => String(n).repeat(16).slice(0, 16);
async function fight(g, t, ip, move = "bite"){
  const s = await post("/public/vs/start", {guest: g, t, dog: 2719}, ip); if (!s.fid) return s;
  for (let i = 0; i < 40; i++){ const r = await post("/public/vs/round", {guest: g, fid: s.fid, a: move, b: ["bite", "guard", "taunt"][i % 3]}, ip); if (r.over || r.error) return {...r, start: s}; }
}

// --- career data
let d = await get("/public/dog?t=3101"), raw = JSON.stringify(d);
ok(d.lvl === 12 && d.w === 60 && d.l === 20 && d.owner === "MoonPup", "bond, record and owner of a held dog");
ok(![OWN, PL, OLD].some(a => raw.includes(a)), "no full wallet address in the public data");
ok(d.best.length === 1 && d.best[0].leg && d.best[0].id === RID, "existing recordings become best fights (won against a Legendary)");
ok(d.trainers[0].now && d.trainers[0].name === "MoonPup" && d.trainers.some(t => t.as === "past" && t.name.includes("…")), "current owner first, then earlier trainers (short wallet)");
ok(d.titles.some(t => t.n === "Best Friends") && d.titles.some(t => t.n === "Proven Fighter"), "titles from bond and wins: " + d.titles.map(t => t.n));
await get("/public/results?week=" + LW); await new Promise(r => setTimeout(r, 400));
let store = () => JSON.parse(fs.readFileSync(D + "/store.json", "utf8"));
await new Promise(r => setTimeout(r, 2200));
ok(((store().blobs.career["3101"] || {}).weeks || [])[0]?.place === 1 && !(store().blobs.career["3102"] || {}).weeks, "a frozen week's 1st place goes to the dog that earned the XP");
ok((await get("/public/dog?t=0")).error === "bad_token" && (await get("/public/dog?t=5001")).error === "bad_token", "only 1–5000");
d = await get("/public/dog?t=4444"); ok(d.lvl === 1 && !d.owner && !d.titles.length, "a dog nobody trained has a page too");

// --- guest fights
ok((await post("/public/vs/start", {guest: "x", t: 3101, dog: 2719})).error === "bad_guest", "bad guest id refused");
ok((await post("/public/vs/start", {guest: G(1), t: 3101, dog: 5})).error === "bad_dog", "only loaner dogs");
let r = await fight(G(1), 3101, "10.0.0.1");
ok(r.over && r.vs && r.start.opp.lvl === 12 && r.start.me.lvl === 12, "refereed to the end, both at the dog's real bond 12 → " + r.verdict);
ok(r.verdict === "DRAW" || r.vs.credited === (r.vs.held ? 10 : 4), "the owner is credited: " + JSON.stringify(r.vs));
ok((await post("/public/vs/round", {guest: G(1), fid: r.start.fid, a: "bite", b: "bite"})).error === "no_such_fight", "a finished fight is closed");
const s2 = await post("/public/vs/start", {guest: G(2), t: 3101, dog: 2719}, "10.0.0.2");
ok((await post("/public/vs/round", {guest: G(3), fid: s2.fid, a: "bite", b: "bite"})).error === "no_such_fight", "another guest can't play my fight");
let r2; do r2 = await fight(G(1), 3101, "10.0.0.1"); while (r2.verdict === "DRAW");
ok(r2.vs.credited === 0 || r.verdict === "DRAW", "the same address pays only once per dog and day");
let sum = 0; for (let i = 10; i < 26; i++) { const x = await fight(G(i % 10), 3101, "10.1.0." + i); sum += x.vs.credited; }
const q = (await get("/arena/defense", OWN)).items, xp = q.reduce((n, e) => n + e.xp, 0);
ok(xp === 40 && q.every(e => e.guest && e.id === id(3101)), "at most 40 bond XP a day for the dog (" + xp + ")");
const c = store; await new Promise(x => setTimeout(x, 2300)); const st = c();
ok(!Object.keys(st.weekly).some(k => k.startsWith(weekOf(now))) && !(st.blobs["fair:" + weekOf(now)] || {})["g:" + G(1)] && !Object.values((st.blobs["boss:" + weekOf(now)] || {}).by || {}).length, "nothing booked: no ladder row, no verified week, no boss damage");
ok((st.blobs.career["3101"].gw | 0) + (st.blobs.career["3101"].gl | 0) >= 10, "guest record kept: " + (st.blobs.career["3101"].gw | 0) + "/" + st.blobs.career["3101"].gl);
let last; for (let i = 0; i < 62; i++) last = await post("/public/vs/start", {guest: G(4), t: 3102, dog: 2721}, "10.9.9.9");
ok(last.status === 429, "60 fights per address and day");
// a legendary and a collection dog without a holder work as well
ok((await fight(G(5), 8, "10.0.0.5")).over && (await fight(G(5), 4444, "10.0.0.5")).over, "a Legendary and an unheld dog can be challenged");

// --- a refereed ranked fight goes into the career
const f = await post("/fight/start", {kind: "ranked", dog: id(2723), lvl: 4, oppLvl: 4, opp: {legendary: 3}}, "10.0.0.7", PL);
let e; for (let i = 0; i < 12; i++){ e = await post("/fight/round", {fid: f.fid, a: "bite", b: "taunt"}, "10.0.0.7", PL); if (e.over) break; }
await new Promise(x => setTimeout(x, 2300));
const cr = store().blobs.career["2723"];
ok(e.verdict === "YOU WIN" && cr.slay === 1 && cr.tr[PL].w === 1 && store().blobs["fair:" + weekOf(now)][PL].dogs["2723"] > 0, "ranked win vs a Legendary: slayer, trainer record, XP per dog");
// replays: a claimed dog that isn't yours gives it no best fight
const body = {...rep, P: {...rep.P, def: def(4444, "Common")}}; await post("/replay", body, "10.0.0.7", PL);
await post("/replay", {...rep, P: {...rep.P, def: def(2723, "Epic")}}, "10.0.0.7", PL); await new Promise(x => setTimeout(x, 2300));
ok(!((store().blobs.career["4444"] || {}).best || []).length && store().blobs.career["2723"].best.length === 1, "best fights only for dogs the player really fights with");

// --- pages
const page = async p => { const x = await fetch(U + p, {redirect: "manual"}); return {status: x.status, type: x.headers.get("content-type"), loc: x.headers.get("location"), buf: Buffer.from(await x.arrayBuffer())}; };
let h = await page("/dog/3101"), t = h.buf.toString();
ok(h.status === 200 && t.includes('og:image" content="https://game.scrappyxrp.fun/card/dog/3101.png') && t.includes("summary_large_image") && ![OWN, PL, OLD].some(a => t.includes(a)), "career page with preview tags, no full wallet");
h = await page("/vs/3101"); t = h.buf.toString();
ok(t.includes("<title>Can you beat Pixel Scrappy #3101?") && t.includes("/card/vs/3101.png") && t.includes('<base href="/">'), "challenge page with its own preview tags");
ok((await page("/dog/5001")).status === 404 && (await page("/vs/0")).status === 404 && (await page("/dog?t=77")).loc === "/dog/77" && (await page("/dog/abc")).status === 404, "wrong numbers → 404, look-up redirects");
for (const [k, n] of [["dog", 3101], ["vs", 3101], ["dog", 8], ["vs", 8]]) { const x = await page(`/card/${k}/${n}.png`); fs.writeFileSync(S + `/shots/card-${k}-${n}.png`, x.buf); const i = readPng(x.buf); ok(x.type === "image/png" && i.w === 1200 && i.h === 630, `preview picture ${k}/${n}: ${Math.round(x.buf.length / 1024)} KB`); }

// --- browser: a guest from the link to the result
const br = await chromium.launch({executablePath: process.env.CHROMIUM || undefined}), errs = [];
const fontOf = process.env.PXFONT && fs.readFileSync(process.env.PXFONT);
const open = async (vp) => { const p = await br.newPage(vp); p.on("pageerror", x => errs.push(x.message));
  await p.route(u => !u.href.startsWith(U), x => fontOf && x.request().url().includes("css2") ? x.fulfill({contentType: "text/css", body: "@font-face{font-family:'Press Start 2P';src:url(https://fonts.gstatic.com/p.woff2)}"})
    : fontOf && x.request().url().endsWith("p.woff2") ? x.fulfill({contentType: "font/woff2", headers: {"access-control-allow-origin": "*"}, body: fontOf}) : x.abort()); return p; };
let noted = 0;
const PH = {viewport: {width: 390, height: 844}, deviceScaleFactor: 2, isMobile: true, hasTouch: true}, DE = {viewport: {width: 1100, height: 900}};
await Promise.all([["phone", PH], ["desk", DE]].map(async ([n, vp]) => {
  const p = await open(vp); await p.goto(U + "/vs/3101"); await p.waitForSelector("#vsGo", {timeout: 20000}); await p.waitForTimeout(700);
  await p.screenshot({path: S + `/shots/vs-${n}-1.png`, fullPage: true});
  ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), n + ": no sideways scrolling");
  await p.click('[data-loan="2723"]'); await p.click("#vsGo"); await p.waitForSelector(".act[data-a=bite]", {timeout: 20000}); await p.waitForTimeout(2200);
  await p.screenshot({path: S + `/shots/vs-${n}-2.png`});
  for (let i = 0; i < 14; i++){ if (await p.evaluate(() => over && !busy)) break;
    await p.evaluate(m => go({type: m}), ["bite", "guard", "bite", "taunt"][i % 4]); await p.waitForFunction(() => !busy && !VF.busy, null, {timeout: 30000}); }
  await p.waitForSelector("#vsPass", {timeout: 10000});
  ok(await p.evaluate(() => !!VS.res && VF.hp.P === P.hp && VF.hp.E === E.hp), n + ": page and server agree on the whole fight");
  ok(await p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("ba_save")).every(k => !(JSON.parse(localStorage[k]).fights > 0))), n + ": nothing booked in the browser save");
  ok(await p.evaluate(() => JSON.parse(localStorage.ba_ref) === "MoonPup" && JSON.parse(localStorage.ba_src).src === "vs"), n + ": the owner is remembered as inviter, source = vs");
  await p.waitForTimeout(500); await p.screenshot({path: S + `/shots/vs-${n}-3.png`, fullPage: true});
  await p.click("#vsAgain"); await p.waitForFunction(() => !over && turn === 1 && P, null, {timeout: 10000}); ok(true, n + ": fight again works");
  await p.goto(U + "/dog/3101"); await p.waitForTimeout(600); await p.screenshot({path: S + `/shots/dog-${n}.png`, fullPage: true});
  ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), n + ": career page fits");
  // the owner's kennel
  await p.evaluate(([t, a]) => { localStorage.clear(); localStorage.ba_session = JSON.stringify({token: t, account: a}); }, [mint(OWN), OWN]);
  await p.goto(U + "/"); await p.waitForSelector("[data-chal]", {timeout: 25000}); await p.waitForTimeout(1200);
  if ((await p.locator("#app").innerText()).includes("visitors took on your dogs through a challenge link")) noted++;   // the first sign-in collects it
  ok(await p.evaluate(i => SAVE.dog(i).lvl, id(3101)) === 12, n + ": the kennel shows the dog's bond 12");
  await p.locator(".kdog").screenshot({path: S + `/shots/kennel-${n}.png`});
  await p.click("[data-chal]"); await p.waitForSelector(".cardbox #chalLink"); await p.waitForTimeout(900);
  ok(/^https:\/\/game\.scrappyxrp\.fun\/vs\/310\d$/.test(await p.inputValue("#chalLink")), n + ": the kennel hands out the link");
  await p.screenshot({path: S + `/shots/share-${n}.png`});
}));
ok(noted === 1, "the kennel note tells the owner about the visitors, once");
const fn = await get("/admin/funnel?key=adm"), row = (fn.days[0] || {src: {}}).src;
ok(row.vs && row.vs.vsview >= 2 && row.vs.vsfight >= 2, "reach counts links opened and guest fights: " + JSON.stringify(row));
ok(!errs.length, "no page errors " + errs.join(" | "));
await br.close(); console.log(fails ? fails + " FAILED" : "ALL PASS"); bye(fails ? 1 : 0);
