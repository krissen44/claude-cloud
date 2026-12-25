// Frame grabs of the fight effects and the Rocket Dash (visual check of the v41 look) + frame-time numbers
// Usage: node tools/test/fx-shots.mjs <scratch dir> [outdir] [fight|dash|all] [desk|phone]
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs";
const S = process.argv[2], OUT = process.argv[3] || S + "/fx", WHAT = process.argv[4] || "all", DEV = process.argv[5] || "desk";
const PORT = 3900 + Math.floor(Math.random() * 90); fs.mkdirSync(OUT, {recursive: true});
const srv = spawn("node", [new URL("./live.mjs", import.meta.url).pathname], {env: {...process.env, PORT: String(PORT), DATA_DIR: OUT + "/data", ISSUER: "rI", TAXON: "369"}, stdio: "ignore"});
const bye = c => { try { srv.kill(); } catch {} process.exit(c); };
setTimeout(() => { console.log("TIMEOUT"); bye(1); }, 170000); process.on("uncaughtException", e => { console.log("ERR", e.message); bye(1); });
await new Promise(r => setTimeout(r, 1500));
const br = await chromium.launch({executablePath: process.env.CHROMIUM || undefined});
const phone = DEV === "phone";
const p = await br.newPage({viewport: phone ? {width: 390, height: 844} : {width: 860, height: 760}, deviceScaleFactor: phone ? 2 : 1});
const errs = []; p.on("pageerror", e => errs.push(e.message));
await p.route(u => !u.href.startsWith("http://127.0.0.1"), r => r.abort());
await p.goto(`http://127.0.0.1:${PORT}/`); await p.waitForTimeout(600);
const shot = async (sel, name) => { const b = await p.locator(sel).first().boundingBox(); await p.screenshot({path: `${OUT}/${DEV}-${name}.png`, clip: b}); };
const perf = () => p.evaluate(() => new Promise(r => { const t = []; let l = performance.now(), n = 0; const f = x => { t.push(x - l); l = x; ++n < 90 ? requestAnimationFrame(f) : r(+(t.reduce((a, b) => a + b) / t.length).toFixed(1)); }; requestAnimationFrame(f); }));
if (WHAT !== "dash") {
  const scenes = (process.env.SCENES || "meadow,rain,snow,autumn,beach,desert,night,blossom,swamp,canyon").split(",");
  for (const [i, th] of scenes.entries()) {
    await p.evaluate(([th, i]) => { fightIx = FIGHT_SCENES.indexOf(th) - 1; const F = DATA.fighters; startFight(F[i % F.length], F[(i * 3 + 4) % F.length], false, 5); }, [th, i]);
    await p.waitForFunction(() => !busy, null, {timeout: 9000});
    await p.evaluate(th => { const st = document.querySelector(".stage"); if (!st.classList.contains("th-" + th)) console.log("scene?"); }, th);
    await p.waitForTimeout(700); await shot(".stage", `${th}-0idle`);
    const evs = {
      bite: [{t: "moves", l: "bite", r: "taunt"}, {t: "hit", who: "r", n: 8, kind: "big"}],
      guard: [{t: "moves", l: "guard", r: "bite"}, {t: "float", who: "l", cls: "", txt: "BLOCK"}, {t: "hit", who: "r", n: 2, kind: "counter"}],
      beam: [{t: "laser", from: "l", to: "r"}, {t: "hit", who: "r", n: 5, kind: "x"}, {t: "burn", who: "l"}],
      bolt: [{t: "bolt", from: "r", to: "l"}, {t: "hit", who: "l", n: 5, kind: "x"}]};
    const k = Object.keys(evs)[i % 4];
    p.evaluate(e => { ev = e; play(); }, evs[k]);
    for (let n = 1; n <= (process.env.N ? +process.env.N : 4); n++) { await p.waitForTimeout(n === 1 ? 120 : 60); await shot(".stage", `${th}-${k}${n}`); }
    await p.waitForFunction(() => !busy, null, {timeout: 9000});
  }
  console.log("fight ms/frame", await perf());
  await p.evaluate(() => { E.hp = 0; over = true; koFx("l"); }); await p.waitForTimeout(350); await shot(".stage", "ko1"); await p.waitForTimeout(700); await shot(".stage", "ko2");
}
if (WHAT !== "fight") {
  await p.evaluate(() => { DASH.skin = "rocket"; dashPlay(DATA.fighters[2]); const G = DASH.g; G.state = "run"; dashOverlay(G); G.shield = true;
    G.pilot = setInterval(() => { if (DASH.g !== G) return clearInterval(G.pilot); if (G.state !== "run") return;
      let top = 300; for (const h of G.houses) if (h.x < DASH_PX + 110 && h.x + h.w > DASH_PX - 24) top = Math.min(top, h.top - h.ch); G.want = G.y > Math.min(120, top - 34); G.shield = G.t < 24; if (Math.random() < .03) G.pendingDrop = true; }, 16); });
  for (let n = 1; n <= 9; n++) { await p.waitForTimeout(n === 1 ? 900 : 1700); await shot("#dashCv", "dash" + n); }
  console.log("dash ms/frame", await perf());
  await p.evaluate(() => { const G = DASH.g; if (G.state === "run"){ G.over = true; dashOver(G); } });
  for (let n = 1; n <= 4; n++) { await p.waitForTimeout(n === 1 ? 90 : 220); await shot("#dashCv", "crash" + n); }
}
console.log("errors:", errs.length ? errs : "none"); await br.close(); bye(errs.length ? 1 : 0);
