// Builds the v42 probe: a COPY of the game page with the pixel poses. The original is only read.
// node tools/probe/build.mjs <out.html>
import fs from "node:fs";
const at = f => new URL(f, import.meta.url), out = process.argv[2]; if (!out || /public\/index\.html$/.test(out)) throw new Error("give an output file that is not the game page");
let s = fs.readFileSync(at("../../public/index.html"), "utf8");
const rep = (a, b) => { if (s.split(a).length !== 2) throw new Error("anchor: " + a.slice(0, 60)); s = s.replace(a, () => b); };
const kit = fs.readFileSync(at("./poses.js"), "utf8").replace(/if \(typeof module.*\n?/, ""), live = fs.readFileSync(at("./live.js"), "utf8");
rep("function liveSize(L){", "function liveSizeOld(L){"); rep("function liveDraw(L){", kit + live + "function liveDrawOld(L){"); rep("!liveSize(L) || lostCtx(L.x)){ if (L.on){ L.on = false; L.el.classList.remove('live'); } return; }\n  if (!L.sil", "!liveSizeOld(L) || lostCtx(L.x)){ if (L.on){ L.on = false; L.el.classList.remove('live'); } return; }\n  if (!L.sil");
rep("L.bx = L.el.offsetLeft + L.rig.offsetLeft + L.img.offsetLeft; L.by = L.el.offsetTop + L.rig.offsetTop + L.img.offsetTop;", "L.bx = L.el.offsetLeft + L.rig.offsetLeft + L.img.offsetLeft + (L.sx || 0); L.by = L.el.offsetTop + L.rig.offsetTop + L.img.offsetTop + (L.sy || 0);");
rep("  POSE[side] = a;\n  return a;", "  POSE[side] = a; a.__k = keys;\n  return a;");
rep("], {duration: ms || 480, easing: 'cubic-bezier(.2,.75,.2,1)', fill: 'forwards'})};", "], {duration: ms || 480, easing: 'cubic-bezier(.45,.12,.55,1)', fill: 'forwards'})};");   // the crouch can be seen before the leap
// dogs are only ever shown in whole steps: the camera shakes, but no longer zooms them
rep("  CAM.z += (CAM.tz - CAM.z)*k;", "  CAM.z = 1;");
rep("translate(${CAM.x.toFixed(2)}px,${CAM.y.toFixed(2)}px) scale(${CAM.z.toFixed(4)})`", "translate(${Math.round(CAM.x)}px,${Math.round(CAM.y)}px)`");
rep("for (const el of CAM.els || []){ el.style.transformOrigin = o; el.style.transform = t; }", "for (const el of CAM.els || []){ el.style.transformOrigin = o; el.style.transform = t + (el.classList.contains('scene') ? ' scale(1.05)' : ''); }");
fs.writeFileSync(out, s); console.log("wrote", out);
