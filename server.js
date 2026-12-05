/* 四格漫画工作台 —— 本地服务端：静态文件 + 账号 + SQLite 持久化
   零 npm 依赖：node:http + node:sqlite（Node 22+ 自带）
   启动：node server.js
   端口优先级：PORT 环境变量 > port.conf 文件 > 8788
   （宝塔 Node 项目管理器不支持自定义环境变量，只能走 port.conf） */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');

function readPort() {
  if (process.env.PORT) return Number(process.env.PORT);
  // 宝塔：项目根目录放 port.conf，内容就是端口号
  try {
    const txt = fs.readFileSync(path.join(ROOT, 'port.conf'), 'utf8').trim();
    const n = Number(txt);
    if (n > 0 && n < 65536) return n;
  } catch { /* 没有配置文件就用默认值 */ }
  return 8788;
}
const PORT = readPort();
const MAX_BODY = 12 * 1024 * 1024;   // 上传素材用 base64，留足余量

/* ---------------- 数据库 ---------------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'comic.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL COLLATE NOCASE,
    pass_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions(
    token TEXT PRIMARY KEY,
    owner INTEGER NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS canvases(
    owner INTEGER PRIMARY KEY,
    panels TEXT NOT NULL,
    opts TEXT NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS drafts(
    id TEXT PRIMARY KEY,
    owner INTEGER NOT NULL,
    name TEXT NOT NULL,
    panels TEXT NOT NULL,
    opts TEXT NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS assets(
    id TEXT PRIMARY KEY,
    owner INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    cat TEXT NOT NULL,
    svg TEXT,
    img_path TEXT,
    img_blob BLOB,
    mime TEXT,
    ts INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_drafts_owner ON drafts(owner);
  CREATE INDEX IF NOT EXISTS idx_assets_owner ON assets(owner);
`);

const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT id, username FROM users WHERE id = ?'),
  insertUser: db.prepare('INSERT INTO users (username, pass_hash, salt, ts) VALUES (?, ?, ?, ?)'),
  insertSession: db.prepare('INSERT INTO sessions (token, owner, ts) VALUES (?, ?, ?)'),
  sessionByToken: db.prepare('SELECT owner FROM sessions WHERE token = ?'),
  delSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
  canvas: db.prepare('SELECT panels, opts FROM canvases WHERE owner = ?'),
  putCanvas: db.prepare('INSERT INTO canvases (owner, panels, opts, ts) VALUES (?, ?, ?, ?) ON CONFLICT(owner) DO UPDATE SET panels=excluded.panels, opts=excluded.opts, ts=excluded.ts'),
  draftsOf: db.prepare('SELECT id, name, panels, opts, ts FROM drafts WHERE owner = ? ORDER BY ts DESC'),
  delDraftsNotIn: db.prepare('DELETE FROM drafts WHERE owner = ? AND id NOT IN (SELECT value FROM json_each(?))'),
  upsertDraft: db.prepare('INSERT INTO drafts (id, owner, name, panels, opts, ts) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, panels=excluded.panels, opts=excluded.opts, ts=excluded.ts'),
  delDraft: db.prepare('DELETE FROM drafts WHERE id = ? AND owner = ?'),
  assetsOf: db.prepare('SELECT id, owner, name, cat, svg, img_path, mime FROM assets WHERE owner = 0 OR owner = ?'),
  assetById: db.prepare('SELECT id, owner, name, cat, svg, img_path, img_blob, mime FROM assets WHERE id = ?'),
  insertAsset: db.prepare('INSERT INTO assets (id, owner, name, cat, svg, img_path, img_blob, mime, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  delAsset: db.prepare('DELETE FROM assets WHERE id = ? AND owner = ?'),
};

/* ---------------- 内置素材种子 ---------------- */
/* assets.js 是浏览器脚本，用 vm 在隔离 context 里执行一次取出 ASSETS 常量，
   避免把 44 条素材定义复制到服务端造成两份真源 */
function builtinAssets() {
  const code = fs.readFileSync(path.join(ROOT, 'assets.js'), 'utf8');
  const ctx = { console };
  vm.createContext(ctx);
  vm.runInContext(code + '\n;globalThis.__ASSETS = ASSETS;', ctx);
  return ctx.__ASSETS || [];
}
function seedAssets() {
  const n = db.prepare('SELECT COUNT(*) AS c FROM assets WHERE owner = 0').get().c;
  if (n > 0) return;
  const now = Date.now();
  for (const a of builtinAssets()) {
    const imgPath = a.img ? '/' + a.img.replace(/^\.?\//, '') : null;
    q.insertAsset.run(a.id, 0, a.name, a.cat, a.svg || null, imgPath, null, null, now);
  }
  console.log(`[seed] 内置素材 ${builtinAssets().length} 条已入库`);
}

/* ---------------- 认证 ---------------- */
const hashPassword = (pwd, salt) =>
  crypto.scryptSync(pwd, salt, 64).toString('hex');
function newToken() { return crypto.randomBytes(32).toString('hex'); }

function authUser(req) {
  let token = null;
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (m) token = m[1];
  else {
    /* <img src> 这类浏览器直接发起的请求不会带 Authorization 头，
       所以登录时同时下发一个 HttpOnly cookie，图片请求靠它鉴权 */
    const c = req.headers.cookie || '';
    const cm = /(?:^|;\s*)comic_token=([A-Za-z0-9]+)/.exec(c);
    if (cm) token = cm[1];
  }
  if (!token) return null;
  const row = q.sessionByToken.get(token);
  if (!row) return null;
  return q.userById.get(row.owner) || null;
}
const cookie = (token, maxAge) =>
  `comic_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

/* ---------------- HTTP 辅助 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.webmanifest': 'application/manifest+json', '.xml': 'application/xml',
};
function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function sendJSON(res, code, obj, headers = {}) {
  send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJSON(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('JSON 格式错误'); }
}

/* ---------------- 素材出参统一 ---------------- */
function assetOut(row, req) {
  if (row.svg) return { id: row.id, name: row.name, cat: row.cat, svg: row.svg };
  const p = row.img_path;
  const img = p ? p : `/api/assets/${encodeURIComponent(row.id)}/image`;
  return { id: row.id, name: row.name, cat: row.cat, img, own: row.owner !== 0 };
}

/* ---------------- API ---------------- */
async function handleAPI(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  /* 健康检查：前端用它确认「连的是不是真服务」，
     避免页面被静态服务器托管时只看到一个无解的 404 */
  if (p === '/api/ping' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, service: 'comic-studio', time: Date.now() });
  }

  /* --- 账号 --- */
  if (p === '/api/register' && method === 'POST') {
    const { username, password } = await readJSON(req);
    const name = String(username || '').trim();
    if (!/^[一-龥A-Za-z0-9_-]{2,20}$/.test(name)) return sendJSON(res, 400, { error: '用户名需为 2-20 位中英文、数字、下划线或短横线' });
    if (String(password || '').length < 6) return sendJSON(res, 400, { error: '密码至少 6 位' });
    if (q.userByName.get(name)) return sendJSON(res, 409, { error: '用户名已被占用' });
    const salt = crypto.randomBytes(16).toString('hex');
    const info = q.insertUser.run(name, hashPassword(String(password), salt), salt, Date.now());
    const token = newToken();
    q.insertSession.run(token, Number(info.lastInsertRowid), Date.now());
    return sendJSON(res, 200, { token, user: { id: Number(info.lastInsertRowid), username: name } }, { 'Set-Cookie': cookie(token, 60 * 60 * 24 * 30) });
  }

  if (p === '/api/login' && method === 'POST') {
    const { username, password } = await readJSON(req);
    const u = q.userByName.get(String(username || '').trim());
    if (!u) return sendJSON(res, 401, { error: '用户名或密码不正确' });
    if (hashPassword(String(password || ''), u.salt) !== u.pass_hash) return sendJSON(res, 401, { error: '用户名或密码不正确' });
    const token = newToken();
    q.insertSession.run(token, u.id, Date.now());
    return sendJSON(res, 200, { token, user: { id: u.id, username: u.username } }, { 'Set-Cookie': cookie(token, 60 * 60 * 24 * 30) });
  }

  if (p === '/api/logout' && method === 'POST') {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (m) q.delSession.run(m[1]);
    return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
  }

  /* 以下全部需要登录 */
  const user = authUser(req);
  if (!user) return sendJSON(res, 401, { error: '未登录' });
  const uid = user.id;

  if (p === '/api/me' && method === 'GET') {
    return sendJSON(res, 200, { user: { id: uid, username: user.username } });
  }

  /* --- 画布 --- */
  if (p === '/api/canvas' && method === 'GET') {
    const row = q.canvas.get(uid);
    if (!row) return sendJSON(res, 200, { canvas: null });
    return sendJSON(res, 200, { canvas: { panels: JSON.parse(row.panels), opts: JSON.parse(row.opts) } });
  }
  if (p === '/api/canvas' && method === 'PUT') {
    const { panels, opts } = await readJSON(req);
    if (!Array.isArray(panels) || panels.length !== 4) return sendJSON(res, 400, { error: '画布数据格式错误' });
    q.putCanvas.run(uid, JSON.stringify(panels), JSON.stringify(opts || {}), Date.now());
    return sendJSON(res, 200, { ok: true });
  }

  /* --- 草稿（整体覆盖同步） --- */
  if (p === '/api/drafts' && method === 'GET') {
    const rows = q.draftsOf.all(uid);
    return sendJSON(res, 200, {
      drafts: rows.map(r => ({ id: r.id, name: r.name, panels: JSON.parse(r.panels), opts: JSON.parse(r.opts), ts: r.ts })),
    });
  }
  if (p === '/api/drafts' && method === 'PUT') {
    const { drafts } = await readJSON(req);
    if (!Array.isArray(drafts)) return sendJSON(res, 400, { error: '草稿数据格式错误' });
    const ids = drafts.map(d => String(d.id || '')).filter(Boolean);
    q.delDraftsNotIn.run(uid, JSON.stringify(ids));
    const now = Date.now();
    for (const d of drafts) {
      if (!d.id || !Array.isArray(d.panels)) continue;
      q.upsertDraft.run(String(d.id), uid, String(d.name || '未命名').slice(0, 60),
        JSON.stringify(d.panels), JSON.stringify(d.opts || {}), Number(d.ts) || now);
    }
    return sendJSON(res, 200, { ok: true, count: ids.length });
  }

  /* --- 素材库 --- */
  if (p === '/api/assets' && method === 'GET') {
    const rows = q.assetsOf.all(uid);
    return sendJSON(res, 200, { assets: rows.map(r => assetOut(r)) });
  }
  if (p === '/api/assets' && method === 'POST') {
    const { name, cat, dataUrl } = await readJSON(req);
    const nm = String(name || '').trim().slice(0, 30) || '新素材';
    const ct = String(cat || '道具').trim().slice(0, 10) || '道具';
    const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) return sendJSON(res, 400, { error: '只支持 PNG / JPEG / WebP 图片' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4 * 1024 * 1024) return sendJSON(res, 400, { error: '图片不能超过 4MB' });
    const id = 'u_' + crypto.randomBytes(6).toString('hex');
    q.insertAsset.run(id, uid, nm, ct, null, null, buf, 'image/' + m[1], Date.now());
    return sendJSON(res, 200, { asset: { id, name: nm, cat: ct, img: `/api/assets/${id}/image`, own: true } });
  }
  if (p.startsWith('/api/assets/') && p.endsWith('/image') && method === 'GET') {
    const id = decodeURIComponent(p.slice('/api/assets/'.length, -'/image'.length));
    const row = q.assetById.get(id);
    if (!row || !row.img_blob) return sendJSON(res, 404, { error: '素材不存在' });
    if (row.owner !== 0 && row.owner !== uid) return sendJSON(res, 403, { error: '无权访问该素材' });
    return send(res, 200, row.img_blob, { 'Content-Type': row.mime || 'image/png' });
  }
  if (p.startsWith('/api/assets/') && method === 'DELETE') {
    const id = decodeURIComponent(p.slice('/api/assets/'.length));
    const row = q.assetById.get(id);
    if (!row) return sendJSON(res, 404, { error: '素材不存在' });
    if (row.owner === 0) return sendJSON(res, 400, { error: '内置素材不可删除' });
    if (row.owner !== uid) return sendJSON(res, 403, { error: '只能删除自己的素材' });
    q.delAsset.run(id, uid);
    return sendJSON(res, 200, { ok: true });
  }

  return sendJSON(res, 404, { error: '接口不存在' });
}

/* ---------------- 静态文件 ---------------- */
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) {
    return send(res, 403, '403');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, '404 Not Found');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------------- 启动 ---------------- */
seedAssets();
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    handleAPI(req, res, url).catch(err => {
      console.error('[api]', err.message);
      sendJSON(res, 500, { error: err.message || '服务器错误' });
    });
    return;
  }
  serveStatic(req, res, url);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`四格漫画工作台 → http://127.0.0.1:${PORT}/`);
});
