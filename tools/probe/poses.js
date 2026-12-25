/* Pixel poses (probe for v42). Every Pixel Scrappy shares one body in a 96×96 frame, so real poses can be put together
   from the NFT picture itself: whole pixels are moved, repeated or left out — nothing is scaled, bent or blurred, and no
   colour is invented except the inside of an open mouth. Runs in the browser and in Node.
   src: Uint32Array(96*96), RGBA little endian · traits: ids · returns Uint32Array(N*N), N = 128 (16 free pixels around). */
const PoseKit = (() => {
  const W = 96, PAD = 16, N = W + PAD * 2, NECK = 61;
  const INK = 0xff1c1a1a, TEETH = 0xffffffff, THROAT = 0xff281470, TONGUE = 0xff9a80f2, solid = c => (c >>> 24) > 127;
  const HELD = /in-mouth|joint|cigarette/, COVER = /laser|glass|goggle|zombie|dollar|heart|third|glow|cry/;
  // the shared body's left and right edge, rows 36–88: whatever lies outside on the ground, or shoots out of the eyes, is not body
  const EL = [21,20,20,20,20,20,20,20,21,21,21,23,23,23,24,25,25,26,27,32,33,34,33,33,32,32,32,31,31,31,30,30,29,29,29,28,28,28,28,28,28,28,29,28,28,27,27,27,27,28,29,34,35];
  const ER = [73,74,74,74,74,74,74,74,73,73,73,71,71,71,70,69,69,68,67,62,61,61,62,62,62,63,63,64,64,64,65,65,66,66,67,72,72,73,73,73,73,73,73,72,72,71,70,69,67,66,66,60,59];
  function make(src, traits, legendary){
    const T = (traits || []).join(' '), eyesTrait = (T.match(/eyes-[\w-]+/) || [''])[0], muz = (T.match(/muzzle-[\w-]+/) || [''])[0];
    const canMouth = !legendary && !HELD.test(muz), canEyes = !legendary && !COVER.test(eyesTrait), low = /moustache|beard/.test(muz) ? 3 : 0;
    const keepEyes = /wink|sleepy|closed|side/.test(eyesTrait), cut = 51 + low, item = /ground-item/.test(T) ? (x, y) => y > 64 && x < (EL[y - 36] || 30) : () => false, beam = /laser/.test(eyesTrait) ? (x, y) => y >= 36 && y < 74 && x > ER[y - 36] + 1 : () => false, aura = /glow|aura/.test(T.replace(eyesTrait, ''));
    // what floats around the dog (bubbles, hearts, sparkles, a halo, Zzz) is not part of the body: every piece stays whole —
    // beside the head it goes with the head, lower down it stays where it is
    const part = new Int16Array(W * W).fill(-1), loose = []; if (!legendary) for (let s = 0; s < W * W; s++){ if (part[s] >= 0 || !solid(src[s]) || item(s % W, s / W | 0)) continue; const ray = beam(s % W, s / W | 0);
      const id = loose.length, st = [s], px = []; part[s] = id; let y1 = 0, body = false; while (st.length){ const i = st.pop(), X = i % W, Y = i / W | 0; px.push(i); y1 = Math.max(y1, Y); if (X > 38 && X < 58 && Y > 64 && Y < 84) body = true;
        for (let dy = -1; dy < 2; dy++) for (let dx = -1; dx < 2; dx++){ const a = X + dx, b = Y + dy, j = b * W + a; if (a >= 0 && b >= 0 && a < W && b < W && part[j] < 0 && solid(src[j]) && !item(a, b) && beam(a, b) === ray){ part[j] = id; st.push(j); } } }
      loose.push({px, head: ray || y1 < 58, body}); }
    const at = (x, y) => x < 0 || y < 0 || x >= W || y >= W || item(x, y) || (part[y * W + x] >= 0 && !loose[part[y * W + x]].body) ? 0 : src[y * W + x];
    const furAt = (x, y) => { for (let r = 0; r < 9; r++) for (const [a, b] of [[x, y - r], [x - r, y], [x + r, y], [x, y + r]]){ const c = at(a, b); if (solid(c) && (c & 255) + (c >>> 8 & 255) + (c >>> 16 & 255) > 110) return c; } return INK; };
    function frame(o){
      if (legendary) o = {lean: (o.lean || 0) * .6, trail: (o.trail || 0) * .6, hy: o.hy, lie: o.lie};      // hand-made bodies: only lean, nod and fall
      const out = new Uint32Array(N * N), put = (x, y, c) => { x += PAD; y += PAD; if (solid(c) && x >= 0 && y >= 0 && x < N && y < N) out[y * N + x] = c; };
      const D = o.drop || 0, lean = o.lean || 0, trail = o.trail || 0, jaw = canMouth ? o.jaw || 0 : 0, ear = o.ear || 0;
      // body: rows are left out (crouch) or repeated (stretch) between the chest and the paws
      let rows = []; for (let y = NECK; y < 96; y++) rows.push(y);
      if (D > 0){ const kill = new Set(); for (let i = 0; i < D; i++) kill.add(68 + Math.floor((i + .5) * 13 / D)); rows = rows.filter(y => !kill.has(y)); }
      if (D < 0){ const r = []; let k = 0; for (const y of rows){ r.push(y); if (y > 67 && y < 80 && k < -D && (y - 68) >= Math.floor(k * 12 / -D)){ r.push(y); k++; } } rows = r; }
      const top = 96 - rows.length, sh = y => Math.round(trail + (lean - trail) * Math.max(0, Math.min(1, (88 - y) / (81 - top))));
      const nx = sh(top), hx = nx + (o.hx || 0), hy = top - NECK + (o.hy || 0);
      for (let y = 5; y > 0; y--) for (let x = 34; x < 62; x++) put(x + nx, top - y, at(x, NECK - 1) === 0 ? 0 : at(x, NECK + 1));     // neck behind the head
      rows.forEach((sy, i) => { const y = top + i, wag = o.wag && sy > 70 && sy < 81 ? o.wag : 0;
        for (let x = 0; x < 66; x++) put(x + sh(y), y, at(x, sy));
        for (let x = 66; x < W; x++){ const sy = y; if (wag && x === 67) for (let k = 0; k < wag; k++) put(x + k + sh(y), y, at(x, sy)); if (sy > 68 && !(D > 0 && x < 69 && sy < 77 && !solid(out[(y + PAD) * N + x - 1 + sh(y) + PAD]))) put(x + sh(y) + (wag && x >= 67 ? wag : 0), y, at(x, sy)); } });
      if (o.reach){                                               // a front leg stretched forward: the dog's own leg, turned by exactly 90°
        const ox = 54 + nx, oy = top + 3, end = [13, 15, 16, 17, 17, 17, 17, 16, 15, 13];
        for (let b = 0; b < 10; b++) for (let a = 0; a <= end[b]; a++){ const c = at(58 - b, 71 + Math.min(a, 14)), edge = b === 0 || b === 9 || a === end[b] || (b < 9 && b > 0 && (a > end[b - 1] || a > end[b + 1])); put(ox + a, oy + b, edge ? (a > 2 || b === 9 && a > 0 ? INK : 0) : a > 13 && (b === 4 || b === 7) ? INK : solid(c) && (c & 255) > 60 ? c : furAt(52, 74)); }
      }
      // head in three parts: face above the mouth, ears, and the lower jaw with the collar
      const H = (x, y, c) => put(x + hx, y + hy, c);
      for (let y = 0; y < NECK; y++) for (let x = 0; x < W; x++){ const side = x < 33 || x > 61; if (!side && y > cut) H(x, y, at(x, y)); }
      for (let g = 0; g < jaw; g++) for (let x = 33; x < 62; x++) H(x, cut - g, x > 40 && x < 54 ? furAt(40, cut) : at(x, cut));
      for (let y = 0; y <= cut; y++) for (let x = 33; x < 62; x++) H(x, y - jaw, at(x, y));
      for (const [a, b] of [[0, 33], [62, 96]]) for (let x = a; x < b; x++){
        let y = 0; for (let sy = 0; sy < NECK; sy++){ if (ear < 0 && sy >= 44 && sy < 44 - ear) continue; H(x, y - jaw, at(x, sy)); y++; if (ear > 0 && sy === 44) for (let k = 0; k < ear; k++) H(x, y++ - jaw, at(x, sy)); } }
      if (o.eyes && canEyes && !(keepEyes && o.eyes !== 'hurt')) for (const [x0, s] of [[36, 1], [52, -1]]){
        for (let y = 39; y < 48; y++) for (let x = x0; x < x0 + 8; x++) H(x, y - jaw, y < 47 && x < x0 + 8 ? furAt(s > 0 ? 44 : 50, 38) : at(x, y));
        const m = o.eyes === 'hurt' ? ['X......', '.XX....', '...XX..', '.....XX', '...XX..', '.XX....', 'X......'] : o.eyes === 'fierce' ? ['XX.....', '.XXXX..', '..XXXXX', '..XXWXX', '..XXXXX', '...XXX.'] : ['.......', '.......', '.......', 'X.....X', 'XX...XX', '.XXXXX.'];
        m.forEach((r, j) => { for (let i = 0; i < 7; i++) if (r[i] !== '.') H(x0 + (s > 0 ? i : 6 - i), 40 + j - jaw, r[i] === 'W' ? TEETH : INK); });
      }
      if (jaw || (o.bite && canMouth)){
        const y0 = 52 + low - jaw, h = jaw + 4 - low;
        for (let y = 52; y < 55; y++) for (let x = 41; x < 54; x++) if (!low) H(x, y, furAt(41, 51));
        for (let j = 0; j < h; j++){ const e = j === 0 || j === h - 1 ? 1 : 0, a = 41 + e + (j > h - 3 ? 1 : 0), b = 53 - e - (j > h - 3 ? 1 : 0);
          for (let x = a; x <= b; x++){ const rim = j === 0 || j === h - 1 || x === a || x === b;
            H(x, y0 + j, rim ? INK : j === 1 && (x < 45 || x > 49) ? TEETH : j === 2 && (x === 43 || x === 51) ? TEETH : j >= h - 3 && x > 43 && x < 51 ? TONGUE : THROAT); } }
      } else if (o.clench && canMouth){                            // jaws shut on the target: a row of teeth
        for (let j = 0; j < 5; j++) for (let x = 41; x < 54; x++){ const rim = j === 0 || j === 4 || x === 41 || x === 53; if ((j === 0 || j === 4) && (x === 41 || x === 53)) continue; H(x, 51 + j + low, rim || j === 2 || (x - 41) % 3 === 0 ? INK : TEETH); }
      }
      if (!aura && (o.drop || lean || trail || jaw || o.hx || o.hy)) seal(out, PAD + hy - jaw + 40, PAD + top + 8);
      for (const l of loose) if (!l.body) for (const i of l.px) put(i % W + (l.head ? hx : 0), (i / W | 0) + (l.head ? hy - jaw : 0), src[i]);
      return o.lie ? lie(out) : out;
    }
    // where parts were moved apart, the silhouette gets its black outline back (cheeks, jaw, neck)
    function seal(p, y0, y1){ const e = []; for (let y = Math.max(1, y0); y < y1; y++) for (let x = PAD + 14; x < N - 14; x++){ const i = y * N + x; if (solid(p[i]) && (!solid(p[i - 1]) || !solid(p[i + 1]) || !solid(p[i + N]))) e.push(i); } e.forEach(i => { p[i] = INK; }); }
    // knocked out: the whole dog turned by exactly 90°, falling away from the rival, on the same ground line
    function lie(p){ const q = new Uint32Array(N * N); for (let y = 0; y < N; y++) for (let x = 0; x < N; x++){ const c = p[y * N + x], Y = N - x + 13; if (solid(c) && Y >= 0 && Y < N) q[Y * N + y] = c; } return q; }
    const ground = new Uint32Array(N * N); for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) if (item(x, y)) ground[(y + PAD) * N + x + PAD] = src[y * W + x];
    const cache = {}; return {N, PAD, ground, hasItem: /ground-item/.test(T), get: name => cache[name] || (cache[name] = frame(POSES[name] || {}))};
  }
  const POSES = {
    idle: {}, breathe: {hy: 1}, wag: {wag: 1}, breathewag: {hy: 1, wag: 1}, blink: {eyes: 'shut'},
    crouch: {drop: 9, ear: -1, eyes: 'fierce', lean: -3},
    leap: {drop: -3, lean: 11, trail: -7, ear: -4, reach: 1, jaw: 2, eyes: 'fierce'},
    open: {lean: 9, trail: -2, ear: -3, reach: 1, jaw: 5, eyes: 'fierce'},
    clench: {lean: 8, hx: 2, ear: 2, clench: 1, eyes: 'fierce', drop: 2},
    back: {drop: -2, lean: -6, trail: 3, ear: -3}, land: {drop: 8, ear: 3},
    hurt: {lean: -8, hx: -1, hy: 1, ear: -4, eyes: 'hurt', jaw: 3, drop: 3}, hurt2: {lean: -3, eyes: 'hurt', drop: 4, ear: 2},
    guard: {drop: 10, hy: 2, ear: 2, eyes: 'fierce'}, taunt1: {jaw: 5, hy: -1, ear: -3, wag: 2}, taunt2: {jaw: 3, drop: 4, hx: 2, ear: 2},
    bark: {jaw: 5, lean: 5, ear: -2, eyes: 'fierce'}, rise: {drop: -3, hy: -1, ear: -2}, ko: {eyes: 'shut', lie: 1}
  };
  return {make, POSES, N, PAD};
})();
if (typeof module !== 'undefined') module.exports = PoseKit;
