// The Sleigh is out of the game after Christmas (27 days after its opening): no picker, no way in by link, saved choice or
// API; Advent prizes can still be claimed and its board stays readable. Usage: CHROMIUM=… node tools/test/dash-out.mjs <outdir>
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
const S = process.argv[2], D = S + "/dataDashOut", PORT = +process.env.PORT || 3967, U = "http://127.0.0.1:" + PORT;
fs.rmSync(D, {recursive: true, force: true}); fs.mkdirSync(D, {recursive: true}); fs.mkdirSync(S + "/shots", {recursive: true}); fs.writeFileSync(D + "/session.secret", "testsecret");
const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10), A = "rTutoria1P1ayerXXXXXXXXXXXXXXX";
const b0 = Buffer.from(JSON.stringify({a: A, exp: 2e9})).toString("base64url"), tok = b0 + "." + createHmac("sha256", "testsecret").update(b0).digest("base64url");
// DASH_THEME=sleigh left over in the settings must not bring it back
const srv = spawn("node", [new URL("./tut-mock.mjs", import.meta.url).pathname], {env: {...process.env, PORT: String(PORT), DATA_DIR: D, ISSUER: "rI", TAXON: "369", DASH_ADVENT: day(-27), DASH_OPEN_ROCKET: day(-57), DASH_THEME: "sleigh"}, stdio: "ignore"});
const bye = c => { try { srv.kill(); } catch {} process.exit(c); };
setTimeout(() => { console.log("TIMEOUT"); bye(1); }, 60000);
for (const k of ["unhandledRejection", "uncaughtException"]) process.on(k, e => { console.log("ERR", e && e.stack || e); bye(1); });
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
await new Promise(r => setTimeout(r, 1500));
const post = async (p, b, t) => (await fetch(U + "/api" + p, {method: "POST", headers: {"content-type": "text/plain", ...(t ? {authorization: "Bearer " + t} : {})}, body: JSON.stringify(b)})).json();
const get = async p => (await fetch(U + "/api" + p)).json();
ok((await post("/dash/start", {skin: "sleigh"}, tok)).theme === "rocket" && (await post("/public/dash/start", {guest: "ab".repeat(8), skin: "sleigh"})).theme === "rocket", "a Sleigh run asked for (old open page) flies as Rocket, player and guest");
ok((await get("/public/dash")).theme === "rocket", "Rocket is the look, even with DASH_THEME=sleigh");
const sl = await get("/public/dash?skin=sleigh"); ok(sl.advent && sl.advent.done && sl.advent.days.length === 24, "the Advent results stay readable for the winners");
const br = await chromium.launch({executablePath: process.env.CHROMIUM || undefined}), errs = [], font = process.env.PXFONT && fs.readFileSync(process.env.PXFONT);
await Promise.all([["phone", {viewport: {width: 390, height: 844}, deviceScaleFactor: 2, isMobile: true, hasTouch: true}], ["desk", {viewport: {width: 1000, height: 900}}]].map(async ([n, vp]) => {
  const p = await br.newPage(vp); p.on("pageerror", e => errs.push(e.message));
  await p.route(u => !u.href.startsWith(U), x => font && x.request().url().includes("css2") ? x.fulfill({contentType: "text/css", body: "@font-face{font-family:'Press Start 2P';src:url(https://fonts.gstatic.com/p.woff2)}"}) : font && x.request().url().endsWith("p.woff2") ? x.fulfill({contentType: "font/woff2", headers: {"access-control-allow-origin": "*"}, body: font}) : x.abort());
  await p.goto(U + "/"); await p.evaluate(([t, a]) => { localStorage.ba_session = JSON.stringify({token: t, account: a}); localStorage.ba_dashskin = '"sleigh"'; }, [tok, A]);
  await p.goto(U + "/dash?dash=sleigh"); await p.waitForFunction(() => DASH.board && document.getElementById("dashGo"), null, {timeout: 20000}); await p.waitForTimeout(900);
  const txt = await p.locator("#app").innerText();
  ok(await p.locator(".dskins, .dash-sleigh, .xmas, .adoor").count() === 0 && !/sleigh|advent|christmas/i.test(txt) && /ROCKET DASH/.test(txt), n + ": no Sleigh, no calendar, no picker (saved choice and ?dash=sleigh ignored)");
  await p.screenshot({path: S + `/shots/out-${n}.png`});
  await p.evaluate(() => { PRIZE.list = [{key: "dash-2026-12-05", week: "dash-2026-12-05", place: "1", token: 3101, label: "Advent Dash day 5", status: "offered"}]; menu(); });
  ok(await p.locator("#app").innerText().then(t => /Advent Dash day 5/i.test(t)), n + ": an open Advent prize still shows in the Dash tab");
  await p.evaluate(() => { PRIZE.list = []; menu(); });
  await p.click("#dashGo"); await p.waitForFunction(() => DASH.g, null, {timeout: 10000}); await p.waitForTimeout(700);
  ok(await p.evaluate(() => DASH.g.th === "rocket"), n + ": play starts the Rocket"); await p.screenshot({path: S + `/shots/out-${n}-run.png`});
}));
ok(!errs.length, "no page errors " + errs.join(" | "));
await br.close(); console.log(fails ? fails + " FAILED" : "ALL PASS"); bye(fails ? 1 : 0);
