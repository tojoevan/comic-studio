/* 生成 favicon 全套资源（黄色太空人）
 *
 * 浏览器兼容矩阵：
 *   favicon.svg               Chrome 80+ / Firefox 41+ / Edge 79+（矢量，任意尺寸清晰）
 *   favicon.ico               IE11 / 旧 Edge / 传统 favicon（16+32+48+64，BMP 格式，最兼容）
 *   favicon-16x16.png         不支持 SVG favicon 的浏览器兜底
 *   favicon-32x32.png         同上
 *   apple-touch-icon.png      iOS Safari 180×180（必须不透明，iOS 自己加圆角）
 *   site.webmanifest          Android Chrome（可安装到桌面）
 *   favicon-192x192.png       Android / PWA
 *   favicon-512x512.png       Android / PWA
 *   favicon-512-maskable.png  Android 自适应图标（主体须缩在中心 80% 安全区内）
 *   browserconfig.xml         Windows 任务栏固定
 *
 * 本机没有 PIL / ImageMagick / node-canvas，
 * 所以用 Playwright 渲染 SVG 到 canvas，再同时拿到两种数据：
 *   toDataURL()      → PNG（二进制 PNG 各尺寸）
 *   getImageData()   → RGBA 原始像素（用于手写 ICO 里的 BMP 条目）
 * ICO 用 BMP 而非 PNG 编码，是为了兼容 IE11 及更早的解析器。
 */
const { chromium } = require('/Users/joevan/.workbuddy/plugins/cache/codebuddy-plugins-official/playwright-cli/0.1.0/node_modules/playwright');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

/* 太空人身体路径直接取自 assets.js，避免两处维护漂移 */
const CREW_BODY = (() => {
  const code = fs.readFileSync(path.join(ROOT, 'assets.js'), 'utf8');
  const ctx = { console };
  vm.createContext(ctx);
  vm.runInContext(code + '\n;globalThis.__CB = CREW_BODY;', ctx);
  return ctx.__CB;
})();

const YELLOW = '#f2c518';
const VISOR = '#fdf7de';
const INK = '#222';

/* 主图标：透明底，太空人 + 描边略加粗（16px 下 0.64px 才看得清）。
   面罩比素材本体放大一点、描边细一档：16px 时描边占比过高会把
   面罩糊成灰色，放大后白色区域才留得住 */
const svgMain = `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
<path d="${CREW_BODY}" fill="${YELLOW}" stroke="${INK}" stroke-width="3.5" stroke-linejoin="round"/>
<ellipse cx="41" cy="29" rx="15" ry="11.5" fill="#fffdf5" stroke="${INK}" stroke-width="3"/>
</svg>`;

/* iOS：必须不透明，iOS 会对透明区域填黑。方形铺满，iOS 自己加圆角。
   viewBox 收紧到内容外接框 + 边距，让太空人占满又不顶边 */
const svgApple = `<svg viewBox="15 -1 70 108" xmlns="http://www.w3.org/2000/svg">
<rect x="15" y="-1" width="70" height="108" fill="#fff6df"/>
<path d="${CREW_BODY}" fill="${YELLOW}" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/>
<ellipse cx="41" cy="29" rx="14" ry="10" fill="${VISOR}" stroke="${INK}" stroke-width="4"/>
</svg>`;

/* Android maskable：背景铺满，主体缩进中心 80% 安全区（viewBox 放大到 138） */
const svgMaskable = `<svg viewBox="-19 -16 138 138" xmlns="http://www.w3.org/2000/svg">
<rect x="-19" y="-16" width="138" height="138" fill="${YELLOW}"/>
<path d="${CREW_BODY}" fill="${YELLOW}" stroke="${INK}" stroke-width="5" stroke-linejoin="round"/>
<ellipse cx="41" cy="29" rx="14" ry="10" fill="${VISOR}" stroke="${INK}" stroke-width="5"/>
</svg>`;

/* Safari mask-icon 专用：只取 alpha 通道当遮罩，颜色由 link 的 color 属性决定，
   所以必须是单色剪影。面罩用 evenodd 镂空（子路径相交会挖洞）。 */
const VISOR_PATH = 'M26 29a15 11.5 0 1 0 30 0a15 11.5 0 1 0-30 0z';
const svgMask = `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
<path fill="#000" fill-rule="evenodd" d="${CREW_BODY} ${VISOR_PATH}"/>
</svg>`;

/* ---------------- ICO 编码（BMP 条目） ---------------- */
function encodeICO(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);          // reserved
  header.writeUInt16LE(1, 2);          // type = icon
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(16 * entries.length);
  const images = [];
  let offset = 6 + dir.length;

  entries.forEach((e, i) => {
    const { w, h, rgba } = e;
    const xor = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {          // BMP 是 bottom-up
      const srcY = h - 1 - y;
      for (let x = 0; x < w; x++) {
        const s = (srcY * w + x) * 4;
        const d = (y * w + x) * 4;
        xor[d] = rgba[s + 2];              // B
        xor[d + 1] = rgba[s + 1];          // G
        xor[d + 2] = rgba[s];              // R
        xor[d + 3] = rgba[s + 3];          // A
      }
    }
    /* AND 掩码：1bpp，全 0（透明由 alpha 通道表达） */
    const and = Buffer.alloc(Math.ceil(w / 32) * 4 * h);

    const bih = Buffer.alloc(40);
    bih.writeUInt32LE(40, 0);              // biSize
    bih.writeInt32LE(w, 4);                // biWidth
    bih.writeInt32LE(h * 2, 8);            // biHeight = XOR + AND
    bih.writeUInt16LE(1, 12);              // biPlanes
    bih.writeUInt16LE(32, 14);             // biBitCount
    bih.writeUInt32LE(0, 16);              // biCompression = BI_RGB
    bih.writeUInt32LE(xor.length + and.length, 20);

    const img = Buffer.concat([bih, xor, and]);
    images.push(img);

    const o = i * 16;
    dir.writeUInt8(w >= 256 ? 0 : w, o);
    dir.writeUInt8(h >= 256 ? 0 : h, o + 1);
    dir.writeUInt8(0, o + 2);              // 调色板数
    dir.writeUInt8(0, o + 3);              // reserved
    dir.writeUInt16LE(1, o + 4);           // planes
    dir.writeUInt16LE(32, o + 6);          // bitCount
    dir.writeUInt32LE(img.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += img.length;
  });

  return Buffer.concat([header, dir, ...images]);
}

/* ---------------- 主流程 ---------------- */
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();

  /* 在浏览器里渲染：一次拿到 PNG 与 RGBA */
  const render = async (svg, size) => await page.evaluate(async ({ svg, size }) => {
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await img.decode();
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, size, size);
    const d = ctx.getImageData(0, 0, size, size);
    return {
      png: c.toDataURL('image/png').split(',')[1],
      rgba: Array.from(d.data),
    };
  }, { svg, size });

  const writePNG = (name, b64) => {
    fs.writeFileSync(path.join(ROOT, name), Buffer.from(b64, 'base64'));
    console.log('  ✓', name);
  };

  console.log('生成 favicon：');

  /* --- 矢量 SVG --- */
  fs.writeFileSync(path.join(ROOT, 'favicon.svg'), svgMain);
  console.log('  ✓ favicon.svg');
  fs.writeFileSync(path.join(ROOT, 'favicon-mask.svg'), svgMask);
  console.log('  ✓ favicon-mask.svg');

  /* --- PNG 各尺寸 --- */
  const pngSizes = [
    ['favicon-16x16.png', svgMain, 16],
    ['favicon-32x32.png', svgMain, 32],
    ['apple-touch-icon.png', svgApple, 180],
    ['favicon-192x192.png', svgMain, 192],
    ['favicon-512x512.png', svgMain, 512],
    ['favicon-512-maskable.png', svgMaskable, 512],
  ];
  for (const [name, svg, size] of pngSizes) {
    const r = await render(svg, size);
    writePNG(name, r.png);
  }

  /* --- ICO（16/32/48/64，BMP 条目） --- */
  const icoSizes = [16, 32, 48, 64];
  const entries = [];
  for (const size of icoSizes) {
    const r = await render(svgMain, size);
    entries.push({ w: size, h: size, rgba: Uint8Array.from(r.rgba) });
  }
  fs.writeFileSync(path.join(ROOT, 'favicon.ico'), encodeICO(entries));
  console.log('  ✓ favicon.ico  (' + icoSizes.join('/') + ')');

  /* --- PWA manifest --- */
  fs.writeFileSync(path.join(ROOT, 'site.webmanifest'), JSON.stringify({
    name: '四格漫画工作台',
    short_name: '四格漫画',
    description: '零构建四格漫画编辑器：素材拖放、整幅设置、PNG 导出',
    start_url: '/index.html',
    scope: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: YELLOW,
    icons: [
      { src: '/favicon-192x192.png', sizes: '192x192', type: 'image/png' },
      { src: '/favicon-512x512.png', sizes: '512x512', type: 'image/png' },
      { src: '/favicon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }, null, 2) + '\n');
  console.log('  ✓ site.webmanifest');

  /* --- Windows 任务栏固定 --- */
  fs.writeFileSync(path.join(ROOT, 'browserconfig.xml'),
`<?xml version="1.0" encoding="utf-8"?>
<browserconfig>
  <msapplication>
    <tile>
      <square150x150logo src="/favicon-192x192.png"/>
      <TileColor>${YELLOW}</TileColor>
    </tile>
  </msapplication>
</browserconfig>
`);
  console.log('  ✓ browserconfig.xml');

  await browser.close();
})();
