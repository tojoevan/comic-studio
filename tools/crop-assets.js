/* 从手绘图裁剪元素 → 透明底 PNG 素材（v2）
 * v1 的问题：照片有光照渐变，按裁剪框外圈取纸色中位数会采到阴影区，
 *   导致真正的纸面被误判成前景（喷射器上出现灰白方块）。
 * v2：先建「纸色场」——全图分块取低彩度亮像素的中位色作为该块的纸色，
 *   空洞用邻近块补齐，再双线性插值到每个像素，逐像素算色差 → alpha。
 *   外圈连通纸面 → 全透明；被笔画围住的封闭纸面 → 白色不透明（面罩等）。
 */
const { chromium } = require('/Users/joevan/.workbuddy/plugins/cache/codebuddy-plugins-official/playwright-cli/0.1.0/node_modules/playwright');
const fs = require('fs');
const path = require('path');

const SRC = '/Users/joevan/Downloads/微信图片_20261205173021_77_38.jpg';
const OUT = '/Users/joevan/WorkBuddy/projects/comic-studio/assets-img';

const ELEMENTS = [
  { id: 'crew-black',   name: '黑色太空人', rect: [42, 188, 178, 378] },
  { id: 'card-purple',  name: '紫色卡牌',   rect: [198, 215, 298, 355] },
  { id: 'jet-purple',   name: '紫色喷射器', rect: [312, 110, 568, 428] },
  { id: 'crew-blue',    name: '蓝色太空人', rect: [556, 192, 698, 380] },
  { id: 'can-blue',     name: '蓝色小罐',   rect: [750, 228, 828, 350] },
  { id: 'jet-blue',     name: '蓝色喷射器', rect: [855, 135, 1052, 435] },
  { id: 'crew-yellow',  name: '黄色太空人', rect: [65, 442, 205, 633] },
  { id: 'dagger',       name: '匕首',       rect: [242, 442, 298, 612] },
  { id: 'hatch-stick',  name: '黄纹棍',     rect: [385, 428, 450, 652] },
  { id: 'crew-striped', name: '彩条太空人', rect: [515, 442, 648, 612] },
  { id: 'sword-green',  name: '绿紫剑',     rect: [680, 425, 782, 638] },
];

(async () => {
  const b64 = fs.readFileSync(SRC).toString('base64');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await page.setContent('<html><body></body></html>');

  const res = await page.evaluate(async ({ b64, els, W, H, GW, GH }) => {
    const img = new Image();
    await new Promise((r, j) => { img.onload = r; img.onerror = j; img.src = 'data:image/jpeg;base64,' + b64; });

    // ---- 1) 纸色场 ----
    const small = document.createElement('canvas'); small.width = GW; small.height = GH;
    const sc = small.getContext('2d');
    sc.drawImage(img, 0, 0, GW, GH);
    const sd = sc.getImageData(0, 0, GW, GH).data;
    const field = new Float32Array(GW * GH * 3);
    const valid = new Uint8Array(GW * GH);
    const cellW = W / GW, cellH = H / GH;
    for (let gy = 0; gy < GH; gy++) {
      for (let gx = 0; gx < GW; gx++) {
        const buckets = [[], [], []];
        let cnt = 0;
        // 每块内取若干采样点（降采样图每格 1px 不够，改从原图取样）
        const x0 = Math.floor(gx * cellW), y0 = Math.floor(gy * cellH);
        const x1 = Math.floor((gx + 1) * cellW), y1 = Math.floor((gy + 1) * cellH);
        for (let y = y0; y < y1; y += 4) for (let x = x0; x < x1; x += 4) {
          const j = (y * W + x) * 4;
          const r = sd[(Math.floor(y * GH / H) * GW + Math.floor(x * GW / W)) * 4];
          const g = sd[(Math.floor(y * GH / H) * GW + Math.floor(x * GW / W)) * 4 + 1];
          const b = sd[(Math.floor(y * GH / H) * GW + Math.floor(x * GW / W)) * 4 + 2];
          const mn = Math.min(r, g, b), mx = Math.max(r, g, b);
          if (mn > 140 && mx - mn < 45) { buckets[0].push(r); buckets[1].push(g); buckets[2].push(b); cnt++; }
        }
        const i = gy * GW + gx;
        if (cnt >= 8) {
          for (let c = 0; c < 3; c++) { buckets[c].sort((a, b) => a - b); field[i * 3 + c] = buckets[c][buckets[c].length >> 1]; }
          valid[i] = 1;
        }
      }
    }
    // 空洞用邻近有效块补齐（多轮扩散）
    for (let pass = 0; pass < 40; pass++) {
      let filled = 0;
      const nf = new Float32Array(field), nv = new Uint8Array(valid);
      for (let gy = 0; gy < GH; gy++) for (let gx = 0; gx < GW; gx++) {
        const i = gy * GW + gx;
        if (valid[i]) continue;
        let n = 0; const s = [0, 0, 0];
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = gx + dx, ny = gy + dy;
          if (nx < 0 || ny < 0 || nx >= GW || ny >= GH) continue;
          const k = ny * GW + nx;
          if (!valid[k]) continue;
          s[0] += field[k * 3]; s[1] += field[k * 3 + 1]; s[2] += field[k * 3 + 2]; n++;
        }
        if (n) { for (let c = 0; c < 3; c++) nf[i * 3 + c] = s[c] / n; nf[i * 3 + 2] = nf[i * 3 + 2]; valid[i] = 2; filled++; }
      }
      for (let i = 0; i < GW * GH; i++) if (valid[i] === 2) { field[i * 3] = nf[i * 3]; field[i * 3 + 1] = nf[i * 3 + 1]; field[i * 3 + 2] = nf[i * 3 + 2]; valid[i] = 1; }
      if (!filled) break;
    }
    // 双线性采样纸色
    const paperAt = (px, py) => {
      const gx = Math.max(0, Math.min(GW - 1.001, px / cellW - 0.5));
      const gy = Math.max(0, Math.min(GH - 1.001, py / cellH - 0.5));
      const x0 = gx | 0, y0 = gy | 0, fx = gx - x0, fy = gy - y0;
      const i00 = (y0 * GW + x0) * 3, i10 = (y0 * GW + x0 + 1) * 3, i01 = ((y0 + 1) * GW + x0) * 3, i11 = ((y0 + 1) * GW + x0 + 1) * 3;
      const out = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        const a = field[i00 + c] * (1 - fx) + field[i10 + c] * fx;
        const b = field[i01 + c] * (1 - fx) + field[i11 + c] * fx;
        out[c] = a * (1 - fy) + b * fy;
      }
      return out;
    };

    // ---- 2) 逐元素裁剪 ----
    const full = document.createElement('canvas'); full.width = W; full.height = H;
    full.getContext('2d').drawImage(img, 0, 0);

    const out = [];
    for (const e of els) {
      const sx = W / 1080, sy = H / 810;
      const x = Math.round(e.rect[0] * sx), y = Math.round(e.rect[1] * sy);
      const w = Math.round((e.rect[2] - e.rect[0]) * sx), h = Math.round((e.rect[3] - e.rect[1]) * sy);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const cc = c.getContext('2d');
      cc.drawImage(full, x, y, w, h, 0, 0, w, h);
      const d = cc.getImageData(0, 0, w, h), px = d.data, N = w * h;

      const T1 = 13, T2 = 52;
      const cand = new Uint8Array(N);
      let dSum = 0, dMax = 0;
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const p = (j * w + i) * 4;
        const pc = paperAt(x + i, y + j);
        const dd = Math.max(Math.abs(px[p] - pc[0]), Math.abs(px[p + 1] - pc[1]), Math.abs(px[p + 2] - pc[2]));
        const a = dd <= T1 ? 0 : (dd >= T2 ? 255 : Math.round((dd - T1) / (T2 - T1) * 255));
        px[p + 3] = a; cand[j * w + i] = a === 0 ? 1 : 0;
        if (dd > dSum) { dSum = dd; }
      }

      const q = new Int32Array(N); let qh = 0, qt = 0;
      const seen = new Uint8Array(N);
      const push = i => { if (cand[i] && !seen[i]) { seen[i] = 1; q[qt++] = i; } };
      for (let i = 0; i < w; i++) { push(i); push((h - 1) * w + i); }
      for (let j = 0; j < h; j++) { push(j * w); push(j * w + w - 1); }
      while (qh < qt) {
        const i = q[qh++], xx = i % w, yy = (i / w) | 0;
        if (xx > 0) push(i - 1); if (xx < w - 1) push(i + 1);
        if (yy > 0) push(i - w); if (yy < h - 1) push(i + w);
      }

      let minX = w, minY = h, maxX = -1, maxY = -1;
      for (let i = 0; i < N; i++) {
        const p = i * 4;
        if (seen[i] || px[p + 3] === 0) px[p + 3] = 0;    // 纸面（含封闭区）→ 透明
        if (px[p + 3] > 8) {
          const xx = i % w, yy = (i / w) | 0;
          if (xx < minX) minX = xx; if (xx > maxX) maxX = xx;
          if (yy < minY) minY = yy; if (yy > maxY) maxY = yy;
        }
      }
      if (maxX < 0) { out.push({ id: e.id, error: 'empty' }); continue; }
      cc.putImageData(d, 0, 0);

      const pad = 3;
      const tx = Math.max(0, minX - pad), ty = Math.max(0, minY - pad);
      const tw = Math.min(w - tx, maxX - minX + 1 + pad * 2), th = Math.min(h - ty, maxY - minY + 1 + pad * 2);
      const MAX = 360;
      const k = Math.min(1, MAX / Math.max(tw, th));
      const ow = Math.max(1, Math.round(tw * k)), oh = Math.max(1, Math.round(th * k));
      const o = document.createElement('canvas'); o.width = ow; o.height = oh;
      const oc = o.getContext('2d');
      oc.imageSmoothingEnabled = true; oc.imageSmoothingQuality = 'high';
      oc.drawImage(c, tx, ty, tw, th, 0, 0, ow, oh);
      out.push({ id: e.id, name: e.name, w: ow, h: oh, url: o.toDataURL('image/png') });
    }
    return out;
  }, { b64, els: ELEMENTS, W: 4096, H: 3072, GW: 128, GH: 96 });

  fs.mkdirSync(OUT, { recursive: true });
  for (const r of res) {
    if (r.error) { console.log('✗', r.id, r.error); continue; }
    const f = path.join(OUT, r.id + '.png');
    fs.writeFileSync(f, Buffer.from(r.url.split(',')[1], 'base64'));
    console.log(`✓ ${r.id.padEnd(14)} ${r.w}×${r.h}  ${(fs.statSync(f).size / 1024).toFixed(1)}KB`);
  }
  await browser.close();
})();
