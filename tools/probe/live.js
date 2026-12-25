/* v42 probe: the dogs play real pixel poses (PoseKit) on a whole-number grid instead of a bent picture. */
const poseDpr = () => Math.max(1, Math.min(3, devicePixelRatio || 1));
function liveSize(L){
  const B0 = L.img.offsetWidth; if (!B0) return false; if (B0 === L.B0) return true; if (!L.img.complete || !L.img.naturalWidth) return false; poseKit(L);
  const r = poseDpr(), K = Math.max(1, Math.round(B0 / 96 * r)), u = K / r, n = PoseKit.N; L.B0 = B0; L.k = K; L.u = u; L.B = 96 * u;
  L.sx = (B0 - L.B) / 2; L.sy = (B0 - L.B) * 88 / 96; const snap = v => Math.round(v * r) / r;
  const css = `width:${n * u}px;height:${n * u}px;left:${snap(L.img.offsetLeft + L.sx - PADS * u)}px;top:${snap(L.img.offsetTop + L.sy - PADS * u)}px`;
  L.c.width = L.c.height = n * K; L.c.style.cssText = css;
  if (L.kit && L.kit.hasItem){ if (!L.item){ L.item = document.createElement('canvas'); L.item.className = 'live'; L.rig.insertBefore(L.item, L.c); } L.item.width = L.item.height = n * K; L.item.style.cssText = css + (L.s === 'r' ? ';transform:scaleX(-1)' : '');
    const t = mkCv(n, n), x = L.item.getContext('2d'); t.x.putImageData(new ImageData(new Uint8ClampedArray(L.kit.ground.buffer), n, n), 0, 0); x.imageSmoothingEnabled = false; x.drawImage(t, 0, 0, n * K, n * K); }
  return true;
}
function poseKit(L){                               // the frames come from the NFT picture itself
  if (L.kit !== undefined) return L.kit;
  try { const c = mkCv(96, 96); c.x.imageSmoothingEnabled = false; c.x.drawImage(L.img, 0, 0, 96, 96);
    L.kit = PoseKit.make(new Uint32Array(c.x.getImageData(0, 0, 96, 96).data.buffer), L.f.def.traits, L.leg); L.pics = {}; } catch(e){ L.kit = null; }
  return L.kit;
}
function poseName(L){
  const s = L.s, o = PUP[s === 'l' ? 'r' : 'l'], G = LUNGE[s], A = POSE[s];
  if (L.down){ L.dn = (L.dn || 0) + 1; return L.dn < 9 ? 'hurt' : L.dn < 16 ? 'hurt2' : 'ko'; } L.dn = 0;
  if (G){ const p = G.a.effect.getComputedTiming().progress; return p == null ? 'open' : p < .2 ? 'crouch' : p < .5 ? 'leap' : o && o.flash > 0 ? 'clench' : 'open'; }
  if (A && A.__k){ const k = A.__k, p = (A.currentTime || 0) / A.effect.getTiming().duration;
    if (k === HURT) return p < .6 ? 'hurt' : 'hurt2'; if (k === CROUCH) return 'guard'; if (k === TAUNTP) return Math.floor(p * 5) % 2 ? 'taunt2' : 'taunt1';
    if (k === WINDUP || k === SLAM) return 'crouch'; if (k === RECOIL || k === THROW) return 'bark'; if (k === LIFT) return 'rise'; if (k === DODGEP) return p < .7 ? 'back' : 'land'; }
  if (L.el.classList.contains('midair')) return L.ty < -4 ? 'back' : 'land';
  if (L.canBlink && L.blink > 0) return 'blink';
  return (Math.sin(L.ph) > .1 ? 'breathe' : '') + (Math.floor(fxNow / 14) % 2 ? 'wag' : '') || 'idle';
}
function liveDraw(L){
  if (!L.img.complete || !L.img.naturalWidth || !poseKit(L)) return L.img.complete && L.kit === null ? liveDrawOld(L) : undefined;
  if (!liveSize(L) || lostCtx(L.x)){ if (L.on){ L.on = false; L.el.classList.remove('live'); } return; }
  if (!L.fur) liveFur(L);
  const n = PoseKit.N, x = L.x, name = L.pose = poseName(L);
  let F = L.pics[name]; if (!F || lostCtx(F.x)){ F = L.pics[name] = mkCv(n, n); F.x.putImageData(new ImageData(new Uint8ClampedArray(L.kit.get(name).buffer.slice(0)), n, n), 0, 0);
    const q = F.sil = mkCv(48, 48); q.x.drawImage(F, PADS, PADS, 96, 88, 0, 0, 48, 44); q.x.globalCompositeOperation = 'source-in'; q.x.fillStyle = '#05070d'; q.x.fillRect(0, 0, 48, 48); }
  L.sil = F.sil;
  // light is painted on the small picture, so its steps are dog pixels too
  const t = L.px && !lostCtx(L.px.x) ? L.px : (L.px = mkCv(n, n)), c = t.x, lk = look(), W = n, flip = L.s === 'r' ? -1 : 1;
  c.globalCompositeOperation = 'copy'; c.globalAlpha = 1; c.drawImage(F, 0, 0); c.globalCompositeOperation = 'source-atop';
  const wash = (col, a) => { c.globalAlpha = a; c.fillStyle = col; c.fillRect(0, 0, W, W); };
  wash(lk.tint[0], lk.tint[1] * .8);
  const side = (col, dir, a) => { if (a <= .02) return; const d = dir * flip; c.fillStyle = col; for (let i = 0; i < 4; i++){ c.globalAlpha = Math.min(.8, a) * .3; const w = 50 - i * 6; c.fillRect(d > 0 ? W - w : 0, 0, w, W); } };
  if (lk.two){ side(lk.two[0], -1, .3); side(lk.two[1], 1, .3); }
  for (const g of lights){ const a = g.a * (g.life / g.max) * Math.max(0, 1 - Math.hypot(g.x - L.cx, g.y - L.cy) / (g.r * 2.6)); if (a > .02) side(g.c, g.x > L.cx ? 1 : -1, a); }
  if (L.flash > 0) wash('#ffffff', L.flash > 5 ? .9 : .35);
  if (L.down && name === 'ko') wash('#2a3140', .28);
  x.setTransform(1, 0, 0, 1, 0, 0); x.globalCompositeOperation = 'source-over'; x.globalAlpha = 1; x.imageSmoothingEnabled = false; x.clearRect(0, 0, L.c.width, L.c.height); x.drawImage(t, 0, 0, n * L.k, n * L.k);
  const m = L.m, st = v => Math.round(v / L.u) * L.u, dx = L.down || !m ? 0 : st(m.e), dy = L.down || !m ? 0 : Math.min(0, st(m.f));
  L.c.style.transform = `translate(${dx}px,${dy}px) scaleX(${flip})`;
  if (!L.on){ L.on = true; L.el.classList.add('live'); }
}
