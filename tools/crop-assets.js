/* 从手绘图裁剪元素 → 透明底 PNG 素材（v3）
 * v1 的问题：照片有光照渐变，按裁剪框外圈取纸色中位数会采到阴影区，
 *   导致真正的纸面被误判成前景（喷射器上出现灰白方块）。
 * v2：先建「纸色场」——全图分块取低彩度亮像素的中位色作为该块的纸色，
 *   空洞用邻近块补齐，再双线性插值到每个像素，逐像素算色差 → alpha。
 *   外圈连通纸面 → 全透明；被笔画围住的封闭纸面 → 白色不透明（面罩等）。
 * v3：输出改成正方形画布，内容缩放到与「对应手绘 SVG 版」相同的可见占比。
 *   原因：SVG 版画在 100×100 viewBox 里，可见内容只占 62~95%（均值 83%）；
 *   而 v2 的 PNG 是紧边界裁剪，铺满整张图 → 同一缩放值下实拍版比手绘版
 *   大一圈，缩放滑块对两版含义不同。归一化后同元素两版可互换。
 */
const { chromium } = require('/Users/joevan/.workbuddy/plugins/cache/codebuddy-plugins-official/playwright-cli/0.1.0/node_modules/playwright');
const fs = require('fs');
const path = require('path');

const SRC = '/Users/joevan/Downloads/微信图片_20261205173021_77_38.jpg';
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'assets-img');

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
  // 取 assets.js 里的手绘 SVG 版，用于对齐视觉占比
  const assetsSrc = fs.readFileSync(path.join(ROOT, 'assets.js'), 'utf8');
  const ASSETS = new Function(assetsSrc + '; return ASSETS;')();
  const SVG_MAP = Object.fromEntries(ASSETS.filter(a => a.svg).map(a => [a.id, a.svg]));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await page.setContent('<html><body></body></html>');

  const res = await page.evaluate(async ({ b64, els, W, H, GW, GH, svgs }) => {
    const img = new Image();
    await new Promise((r, j) => { img.onload = r; img.onerror = j; img.src = 'data:image/jpeg;base64,' + b64; });

    // ---- 1.5) 测对应 SVG 手绘版的可见范围（渲染后扫 alpha，clipPath 也准）----
    const visMap = {};
    for (const e of els) {
      const svg = svgs[e.id];
      if (!svg) continue;
      const im = new Image();
      await new Promise((r, j) => { im.onload = r; im.onerror = j; im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); });
      const c0 = document.createElement('canvas'); c0.width = 100; c0.height = 100;
      const x0 = c0.getContext('2d');
      x0.drawImage(im, 0, 0, 100, 100);
      const d0 = x0.getImageData(0, 0, 100, 100).data;
      let ax0 = 100, ay0 = 100, ax1 = -1, ay1 = -1;
      for (let i = 0; i < 100 * 100; i++) {
        const p = i * 4;
        if (d0[p + 3] > 10) {
          const xx = i % 100, yy = (i / 100) | 0;
          if (xx < ax0) ax0 = xx; if (xx > ax1) ax1 = xx;
          if (yy < ay0) ay0 = yy; if (yy > ay1) ay1 = yy;
        }
      }
      if (ax1 < 0) continue;
      visMap[e.id] = { w: ax1 - ax0 + 1, h: ay1 - ay0 + 1, frac: Math.max(ax1 - ax0 + 1, ay1 - ay0 + 1) / 100 };
    }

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

      // 归一化：输出正方形画布，内容缩放到「对应 SVG 手绘版」的可见占比
      // （SVG 版画在 100×100 viewBox 里，内容只占其中一部分；PNG 若是紧裁贴边，
      //   同一缩放值下会比 SVG 版大一圈，缩放滑块对两版含义就不同了）
      const vis = visMap[e.id];
      const MAX = 360;
      const cw = maxX - minX + 1, ch = maxY - minY + 1;
      // 目标：内容最大边占画布的比例 = SVG 版的可见占比
      const targetFrac = vis ? vis.frac : 0.85;
      const k = (MAX * targetFrac) / Math.max(cw, ch);
      const dw = Math.max(1, Math.round(cw * k)), dh = Math.max(1, Math.round(ch * k));
      const o = document.createElement('canvas'); o.width = MAX; o.height = MAX;
      const oc = o.getContext('2d');
      oc.imageSmoothingEnabled = true; oc.imageSmoothingQuality = 'high';
      oc.drawImage(c, minX, minY, cw, ch, (MAX - dw) / 2, (MAX - dh) / 2, dw, dh);
      out.push({ id: e.id, name: e.name, w: MAX, h: MAX, frac: +targetFrac.toFixed(3), url: o.toDataURL('image/png') });
    }
    return out;
  }, { b64, els: ELEMENTS, W: 4096, H: 3072, GW: 128, GH: 96, svgs: SVG_MAP });

  fs.mkdirSync(OUT, { recursive: true });
  for (const r of res) {
    if (r.error) { console.log('✗', r.id, r.error); continue; }
    const f = path.join(OUT, r.id + '.png');
    fs.writeFileSync(f, Buffer.from(r.url.split(',')[1], 'base64'));
    console.log(`✓ ${r.id.padEnd(14)} ${r.w}×${r.h}  内容占比 ${(r.frac * 100).toFixed(0)}%  ${(fs.statSync(f).size / 1024).toFixed(1)}KB`);
  }
  await browser.close();
})();
