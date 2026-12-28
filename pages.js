/**
 * Pages the server renders itself (v43): every dog's career page /dog/<token>, the link preview tags of a challenge
 * link /vs/<token>, and the 1200×630 preview pictures for X, Discord & co. No npm packages: the PNGs are read and
 * written with node:zlib, the lettering is a 5×7 bitmap font, the dog is the NFT's own picture in whole pixel steps.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const RAR = {Mythic: "#c56cff", Legendary: "#ffc53d", Epic: "#a66bff", Rare: "#3fa7ff", Uncommon: "#5fd38a", Common: "#b8c2d3"};
const SITE = "https://scrappyxrp.fun";

/* ------------------------------------------------------------------ PNG in and out */
export function readPng(buf) {
  if (buf.length < 57 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a png");
  let o = 8, w = 0, h = 0, type = 0, pal = null; const idat = [];
  while (o + 8 <= buf.length) {
    const n = buf.readUInt32BE(o), k = buf.toString("latin1", o + 4, o + 8), d = buf.subarray(o + 8, o + 8 + n);
    if (k === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); type = d[9]; if (d[8] !== 8 || d[12]) throw new Error("png format"); }
    else if (k === "PLTE") pal = d; else if (k === "IDAT") idat.push(d); else if (k === "IEND") break;
    o += 12 + n;
  }
  const ch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[type];
  if (!ch || !w || !h || w * h > 4096 * 4096) throw new Error("png format");
  const raw = zlib.inflateSync(Buffer.concat(idat), {maxOutputLength: (w * ch + 1) * h + 64}), st = w * ch, px = Buffer.alloc(st * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (st + 1)], a = y * (st + 1) + 1, b = y * st;
    for (let x = 0; x < st; x++) {
      const L = x >= ch ? px[b + x - ch] : 0, U = y ? px[b + x - st] : 0, C = y && x >= ch ? px[b + x - st - ch] : 0;
      let p = 0;
      if (f === 1) p = L; else if (f === 2) p = U; else if (f === 3) p = (L + U) >> 1;
      else if (f === 4) { const q = L + U - C, i = Math.abs(q - L), j = Math.abs(q - U), l = Math.abs(q - C); p = i <= j && i <= l ? L : j <= l ? U : C; }
      px[b + x] = raw[a + x] + p;
    }
  }
  return {w, h, at(x, y) { const i = y * st + x * ch;
    if (type === 3) { const k = px[i] * 3; return [pal[k], pal[k + 1], pal[k + 2]]; }
    return ch < 3 ? [px[i], px[i], px[i]] : [px[i], px[i + 1], px[i + 2]]; }};
}
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function chunk(k, d) {
  const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(k, 4, "latin1"); d.copy(b, 8);
  let c = 0xffffffff; for (let i = 4; i < 8 + d.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  b.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + d.length); return b;
}
class Pic {
  constructor(w, h) { this.w = w; this.h = h; this.d = Buffer.alloc(w * h * 3); }
  set(x, y, c, a = 1) { if (x < 0 || y < 0 || x >= this.w || y >= this.h) return; const i = (y * this.w + x) * 3; for (let k = 0; k < 3; k++) this.d[i + k] = a === 1 ? c[k] : Math.round(this.d[i + k] * (1 - a) + c[k] * a); }
  rect(x, y, w, h, c, a) { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.set(i, j, c, a); }
  text(s, x, y, k, c, shadow) {
    s = String(s).toUpperCase();
    for (const [dx, col] of shadow ? [[Math.max(2, k >> 1), shadow], [0, c]] : [[0, c]])
      [...s].forEach((ch, n) => { const g = FONT[ch]; if (g) g.forEach((row, j) => { for (let i = 0; i < 5; i++) if (row >> (4 - i) & 1) this.rect(x + dx + (n * 6 + i) * k, y + dx + j * k, k, k, col); }); });
  }
  png() {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let y = 0; y < this.h; y++) this.d.copy(raw, y * (this.w * 3 + 1) + 1, y * this.w * 3, (y + 1) * this.w * 3);
    const hd = Buffer.alloc(13); hd.writeUInt32BE(this.w, 0); hd.writeUInt32BE(this.h, 4); hd[8] = 8; hd[9] = 2;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk("IHDR", hd), chunk("IDAT", zlib.deflateSync(raw, {level: 7})), chunk("IEND", Buffer.alloc(0))]);
  }
}
/* 5×7 letters, one number per row (bits left to right) */
const FONT = Object.fromEntries(Object.entries({
  A: "14,17,17,31,17,17,17", B: "30,17,17,30,17,17,30", C: "15,16,16,16,16,16,15", D: "30,17,17,17,17,17,30", E: "31,16,16,30,16,16,31", F: "31,16,16,30,16,16,16",
  G: "15,16,16,19,17,17,15", H: "17,17,17,31,17,17,17", I: "31,4,4,4,4,4,31", J: "7,2,2,2,2,18,12", K: "17,18,20,24,20,18,17", L: "16,16,16,16,16,16,31", M: "17,27,21,21,17,17,17",
  N: "17,25,21,19,17,17,17", O: "14,17,17,17,17,17,14", P: "30,17,17,30,16,16,16", Q: "14,17,17,17,21,18,13", R: "30,17,17,30,20,18,17", S: "15,16,16,14,1,1,30", T: "31,4,4,4,4,4,4",
  U: "17,17,17,17,17,17,14", V: "17,17,17,17,17,10,4", W: "17,17,17,21,21,27,17", X: "17,17,10,4,10,17,17", Y: "17,17,10,4,4,4,4", Z: "31,1,2,4,8,16,31",
  0: "14,17,19,21,25,17,14", 1: "4,12,4,4,4,4,14", 2: "14,17,1,2,4,8,31", 3: "31,2,4,2,1,17,14", 4: "2,6,10,18,31,2,2", 5: "31,16,30,1,1,17,14", 6: "6,8,16,30,17,17,14",
  7: "31,1,2,4,8,8,8", 8: "14,17,17,14,17,17,14", 9: "14,17,17,15,1,2,12", "#": "10,10,31,10,31,10,10", "!": "4,4,4,4,4,0,4", "?": "14,17,1,2,4,0,4", ".": "0,0,0,0,0,12,12",
  "-": "0,0,0,31,0,0,0", "/": "1,1,2,4,8,16,16", "'": "4,4,8,0,0,0,0", ":": "0,12,12,0,12,12,0", "&": "12,18,20,8,21,18,13", "%": "24,25,2,4,8,19,3",
}).map(([k, v]) => [k, v.split(",").map(Number)]));
const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const fit = (s, k, w) => { while (k > 2 && (String(s).length * 6 - 1) * k > w) k--; return k; };

let plate = null;                                   // the arena backdrop, dimmed, made once
function backdrop(root, W, H) {
  if (!plate) {
    plate = new Pic(W, H);
    let art = null; try { art = readPng(fs.readFileSync(path.join(root, "public", "art", "arena.png"))); } catch {}
    const k = art ? Math.max(W / art.w, H / art.h) : 1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const c = art ? art.at(Math.min(art.w - 1, Math.floor((x + (art.w * k - W) / 2) / k)), Math.min(art.h - 1, Math.floor((y + (art.h * k - H) / 2) / k))) : [18, 30, 26];
      plate.set(x, y, c.map((v, i) => Math.round(v * .24 + [8, 13, 18][i])));
    }
  }
  const p = new Pic(W, H); plate.d.copy(p.d); return p;
}
/* kind "dog" (career) or "vs" (challenge). img = the NFT's picture (a PNG buffer). */
export function cardPng(root, kind, d, img) {
  const W = 1200, H = 630, p = backdrop(root, W, H), c = rgb(RAR[d.rarity] || RAR.Common), white = [255, 255, 255], ink = [8, 12, 16], mute = [168, 184, 178], gold = [240, 193, 74];
  const src = readPng(img), G = 96, K = 6, X = 27, Y = 27;
  p.rect(X - 9, Y - 9, G * K + 18, G * K + 18, ink); p.rect(X - 6, Y - 6, G * K + 12, G * K + 12, c);
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) p.rect(X + x * K, Y + y * K, K, K, src.at(Math.floor((x + .5) * src.w / G), Math.floor((y + .5) * src.h / G)));
  const L = 648, R = W - L - 30, no = "#" + d.t, line = (s, y, k, col, sh) => p.text(s, L, y, fit(s, k, R), col, sh === false ? null : ink);
  const tag = (s, y) => { const k = 3, w = (s.length * 6 - 1) * k + 24; p.rect(L, y, w, 37, c); p.text(s, L + 12, y + 8, k, ink); };
  const o = d.legendary ? 0 : -40;                          // no name line: the rest moves up, the footer line stays
  if (kind === "vs") {
    line("CAN YOU BEAT", 48, 7, white);
    line(no + "?", 122, 15, gold);
    if (d.legendary) line(d.name, 252, 5, white);
    tag(d.rarity.toUpperCase(), 304 + o);
    line("BOND " + d.lvl, 366 + o / 2, 7, white);
    line(d.guests.w ? d.guests.w + (d.guests.w === 1 ? " CHALLENGER" : " CHALLENGERS") + " BEATEN" : "FIGHT IT IN YOUR BROWSER", 436, 4, mute);
    line("FREE - NO WALLET NEEDED", 482, 4, white);
  } else {
    line("BARK ARENA CAREER", 48, 5, mute);
    line(no, 102, 15, gold);
    if (d.legendary) line(d.name, 232, 5, white);
    tag(d.rarity.toUpperCase(), 284 + o);
    line("BOND " + d.lvl, 346 + o / 2, 8, white);
    line(d.fights ? d.w + " WINS  " + d.l + " LOSSES" : "READY FOR ITS FIRST FIGHT", 424, 4, white);
    if (d.titles[0]) line(d.titles[0].n, 470, 4, gold);
  }
  p.rect(L, 540, R, 3, c);
  line("GAME.SCRAPPYXRP.FUN/" + kind + "/" + d.t, 562, 3, mute, false);
  return p.png();
}

/* ------------------------------------------------------------------ link preview tags */
const metaTags = (o) => `<meta name="description" content="${esc(o.desc)}">
<link rel="canonical" href="${esc(o.url)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Bark Arena"><meta property="og:url" content="${esc(o.url)}">
<meta property="og:title" content="${esc(o.title)}"><meta property="og:description" content="${esc(o.desc)}">
<meta property="og:image" content="${esc(o.img)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${esc(o.title)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(o.title)}"><meta name="twitter:description" content="${esc(o.desc)}"><meta name="twitter:image" content="${esc(o.img)}">`;
// the picture's address changes with the dog's record, so X and Discord fetch a fresh one
const cardUrl = (base, kind, d) => `${base}card/${kind}/${d.t}.png?v=${d.lvl}-${d.fights}-${d.guests.w}`;
const called = d => d.legendary ? `${d.name} (#${d.t})` : `Pixel Scrappy #${d.t}`;

/* The game page for a challenge link: the same file, with the preview tags of this dog. */
export function vsPage(html, d, base) {
  const o = {title: `Can you beat ${called(d)}?`, url: base + "vs/" + d.t, img: cardUrl(base, "vs", d),
    desc: `${d.rarity} · Bond ${d.lvl}${d.owner ? " · trained by " + d.owner : ""}. Fight this Pixel Scrappy right in your browser — free, no wallet needed.`};
  return html.replace("<head>", `<head>\n<base href="/">`).replace(/<title>[^<]*<\/title>/, () => `<title>${esc(o.title)} — Bark Arena</title>\n${metaTags(o)}`);
}

/* ------------------------------------------------------------------ the career page */
const KIND = {ranked: "ranked fight", arena: "arena", club: "Fight Club"};
export function dogPage(d, base) {
  const c = RAR[d.rarity] || RAR.Common, url = base + "dog/" + d.t, rate = d.fights ? Math.round(100 * d.w / d.fights) : 0;
  const o = {title: `${called(d)} — Bark Arena career`, url, img: cardUrl(base, "dog", d),
    desc: `${d.rarity} · Bond ${d.lvl} · ${d.fights ? `${d.w} wins, ${d.l} losses` : "ready for its first fight"}${d.titles[0] ? " · " + d.titles[0].n : ""}. The bond stays with the NFT.`};
  const as = {owner: "current owner", loan: "borrowed it", starter: "had it as a starter dog", past: "earlier trainer"};
  const xt = `https://x.com/intent/post?text=${encodeURIComponent(`${called(d)} · Bond ${d.lvl}${d.fights ? ` · ${d.w} wins` : ""} 🐾\nIts whole Bark Arena career:`)}&url=${encodeURIComponent(url)}`;
  const nb = t => t < 1 ? 5000 : t > 5000 ? 1 : t;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(o.title)}</title>
${metaTags(o)}
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap" rel="stylesheet">
<style>
:root{--c:${c};--mute:#9db0a4;--gold:#f0c14a}
*{box-sizing:border-box}body{margin:0;background:#0c1210;color:#f4f7f2;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif}
a{color:inherit}a:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid var(--gold);outline-offset:2px}
.w{max-width:880px;margin:0 auto;padding:16px 16px 48px}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px;flex-wrap:wrap}
.logo{font:14px 'Press Start 2P',monospace;text-decoration:none}
.find{display:flex;gap:6px}.find input{width:120px}
input,button,.b{font:inherit;font-weight:700;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.07);color:#fff;padding:10px 16px;text-decoration:none;cursor:pointer;min-height:44px;display:inline-flex;align-items:center;justify-content:center}
.b.go{background:var(--gold);color:#1a1408;border-color:transparent}
.hero{display:grid;grid-template-columns:288px 1fr;gap:26px;align-items:center;background:linear-gradient(rgba(9,14,12,.72),rgba(9,14,12,.86)),url(/art/arena.png) center/cover;border-radius:20px;padding:22px}
.pic{width:288px;height:288px;border:4px solid var(--c);border-radius:6px;image-rendering:pixelated;display:block;background:#1b2622}
h1{font:24px/1.35 'Press Start 2P',monospace;margin:10px 0 8px;overflow-wrap:anywhere}h1 small{display:block;font-size:12px;color:var(--mute);margin-top:6px}
h2{font-size:17px;margin:28px 0 10px}
.tag{display:inline-block;background:var(--c);color:#10140f;font-weight:800;font-size:12px;letter-spacing:.06em;text-transform:uppercase;padding:4px 10px;border-radius:4px}
.nums{display:flex;gap:26px;flex-wrap:wrap;margin:14px 0}.nums b{display:block;font-size:30px;line-height:1.1;font-variant-numeric:tabular-nums}.nums span{color:var(--mute);font-size:13px}
.act{display:flex;gap:8px;flex-wrap:wrap}
.m{color:var(--mute)}ul{list-style:none;margin:0;padding:0}
.ti{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:8px}.ti li{display:flex;gap:12px;align-items:center;background:rgba(255,255,255,.05);border-radius:12px;padding:12px}.ti i{font-style:normal;font-size:26px}.ti b{display:block}
.rows li{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid rgba(255,255,255,.1);min-height:44px}
.rows img{width:48px;height:48px;border-radius:4px;image-rendering:pixelated}.rows .l{display:flex;gap:12px;align-items:center;min-width:0}
.tr{display:flex;gap:6px;flex-wrap:wrap}.tr li{background:rgba(255,255,255,.06);border-radius:8px;padding:6px 10px;font-size:13.5px}.tr span{color:var(--mute)}
.nx{display:flex;justify-content:space-between;gap:8px;margin-top:28px}
@media(max-width:640px){.hero{grid-template-columns:1fr;justify-items:center;padding:16px}.hero>div{width:100%}h1{font-size:19px}.nums{gap:20px}.act .b{flex:1 1 44%}}
</style></head><body><div class="w">
<div class="top"><a class="logo" href="/">BARK ARENA</a>
<form class="find" action="/dog"><input name="t" inputmode="numeric" pattern="[0-9]{1,4}" maxlength="4" placeholder="Dog no." aria-label="Number of another Pixel Scrappy, 1 to 5000" required><button>Look up</button></form></div>
<main><section class="hero"><img class="pic" src="${esc(d.img)}" width="288" height="288" alt="${esc(called(d))}">
<div><span class="tag">${esc(d.rarity)}</span>
<h1>${d.legendary ? `${esc(d.name)}<small>#${d.t}</small>` : `#${d.t}<small>Pixel Scrappy</small>`}</h1>
<div class="nums"><div><b>${d.lvl}</b><span>bond level</span></div><div><b>${d.w}</b><span>wins</span></div><div><b>${d.l}</b><span>losses</span></div>${d.fights ? `<div><b>${rate} %</b><span>won</span></div>` : ""}</div>
<div class="act"><a class="b go" href="/vs/${d.t}">🥊 Fight this dog</a><a class="b" href="${esc(xt)}" target="_blank" rel="noopener">Post on X</a><a class="b" href="${esc(d.shop)}" target="_blank" rel="noopener">View on xrp.cafe</a></div>
<p class="m" style="margin:12px 0 0">The bond belongs to the NFT: whoever owns this dog keeps its training.</p></div></section>

<h2>Titles</h2>
${d.titles.length ? `<ul class="ti">${d.titles.map(t => `<li><i>${t.i}</i><div><b>${esc(t.n)}</b><span class="m">${esc(t.d)}</span></div></li>`).join("")}</ul>`
    : `<p class="m">No title yet. A dog earns them with arena wins, beaten Legendaries, a high bond and a place on the week's podium.</p>`}

<h2>Best fights</h2>
${d.best.length ? `<ul class="rows">${d.best.map(f => `<li><div class="l">${f.vs.t ? `<img src="/api/public/dogimg?t=${+f.vs.t}" alt="" loading="lazy" width="48" height="48">` : ""}<div><b>Beat ${esc(f.vs.rarity)}${f.vs.t ? " #" + (+f.vs.t) : ""}</b>${f.vs.who ? ` <span class="m">from ${esc(f.vs.who)}</span>` : ""}<div class="m">Bond ${+f.vs.lvl || 1} · ${f.stage === 2 ? "arena final" : KIND[f.kind] || "fight"} · ${new Date(f.at).toISOString().slice(0, 10)}</div></div></div><a class="b" href="/clip?id=${esc(f.id)}">▶ Watch</a></li>`).join("")}</ul>`
    : `<p class="m">No recorded win yet.</p>`}

<h2>Challenge link</h2>
<p style="margin:0">${d.guests.w + d.guests.l ? `<b>${d.guests.w}</b> of ${d.guests.w + d.guests.l} visitors lost to this dog.` : "Nobody has taken this dog on through its link yet."} <a href="/vs/${d.t}">Try it yourself</a>. It's free and needs no wallet.</p>

<h2>Trainers</h2>
${d.trainers.length ? `<ul class="rows">${d.trainers.map(t => `<li><div><b>${esc(t.name)}</b> <span class="m">${as[t.as]}</span></div><span class="m">${t.w + t.l ? `${t.w} W · ${t.l} L` : ""}</span></li>`).join("")}</ul>
<p class="m" style="font-size:13px">Wins per trainer are counted since 28 December 2026.</p>` : `<p class="m">No trainer has brought this dog into the arena yet.</p>`}
${d.traits.length ? `<h2>Traits</h2><ul class="tr">${d.traits.map(t => `<li><span>${esc(t.t)}</span> ${esc(t.v)}</li>`).join("")}${d.set ? `<li><span>Set</span> ${esc(d.set)} ${d.setMatch || ""}</li>` : ""}</ul>` : ""}
<div class="act" style="margin-top:28px"><a class="b go" href="${SITE}/barkarena/?src=dog#mint">🐾 Get your own dog</a><a class="b" href="/">Open Bark Arena</a></div>
<div class="nx"><a class="b" href="/dog/${nb(d.t - 1)}">← #${nb(d.t - 1)}</a><a class="b" href="/dog/${nb(d.t + 1)}">#${nb(d.t + 1)} →</a></div>
</main></div>
<script>try{navigator.sendBeacon("/api/public/hit",JSON.stringify({src:"dog",ev:"dogview"}));if(!localStorage.ba_src)localStorage.ba_src=JSON.stringify({src:"dog",at:Date.now()})}catch(e){}</script>
</body></html>`;
}
export const lostPage = (msg) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Bark Arena</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c1210;color:#f4f7f2;font:16px/1.5 system-ui,sans-serif;text-align:center;padding:24px}a{color:#f0c14a}</style></head><body><div><h1>🐾</h1><p>${esc(msg)}</p><p><a href="/">Open Bark Arena</a></p></div></body></html>`;
