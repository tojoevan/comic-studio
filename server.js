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

/* 会话有效期（秒 / 毫秒）
   COOKIE_MAX_AGE：cookie 的空闲超时，滑动续期（每次成功鉴权都重新下发）
   SESSION_ABS_MAX：服务端会话的绝对上限，防止无限累积 */
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30;      // 30 天空闲
const SESSION_ABS_MAX = 90 * 24 * 60 * 60 * 1000;  // 90 天绝对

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
    ts INTEGER NOT NULL,
    exp INTEGER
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

/* 老库迁移：sessions 增加 exp 列（绝对过期时间戳） */
try { db.exec('ALTER TABLE sessions ADD COLUMN exp INTEGER'); } catch { /* 已存在 */ }
/* 历史会话没有 exp，按创建时间补一个绝对过期点 */
db.exec('UPDATE sessions SET exp = ts + ' + SESSION_ABS_MAX + ' WHERE exp IS NULL');

const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT id, username FROM users WHERE id = ?'),
  insertUser: db.prepare('INSERT INTO users (username, pass_hash, salt, ts) VALUES (?, ?, ?, ?)'),
  insertSession: db.prepare('INSERT INTO sessions (token, owner, ts, exp) VALUES (?, ?, ?, ?)'),
  sessionByToken: db.prepare('SELECT owner, exp FROM sessions WHERE token = ?'),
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
/* 标准方案：单一 HttpOnly Cookie 承载会话。
   前端不保存 token，浏览器对同源请求自动带上 cookie；
   <img src> 这类浏览器直接发起的请求也因此能通过鉴权。
   保留 Bearer 头解析是为了兼容旧的本地调试方式，不作为主通道。 */
const hashPassword = (pwd, salt) =>
  crypto.scryptSync(pwd, salt, 64).toString('hex');
function newToken() { return crypto.randomBytes(32).toString('hex'); }

function tokenFromCookie(req) {
  const c = req.headers.cookie || '';
  const cm = /(?:^|;\s*)comic_token=([A-Za-z0-9]+)/.exec(c);
  return cm ? cm[1] : null;
}
function tokenFromHeader(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return m ? m[1] : null;
}

/* 返回 { user, token } 或 null。token 一并返回，是为了让调用方
   能做滑动续期（把 cookie 的过期时间往后推）。 */
function authUser(req) {
  let token = tokenFromCookie(req) || tokenFromHeader(req);
  if (!token) return null;
  const row = q.sessionByToken.get(token);
  if (!row) return null;
  /* 服务端会话的绝对过期：到点即失效，不管 cookie 还在不在 */
  if (row.exp && row.exp < Date.now()) {
    q.delSession.run(token);
    return null;
  }
  const user = q.userById.get(row.owner) || null;
  if (!user) return null;
  return { user, token };
}

/* HttpOnly + SameSite=Lax + Secure：JS 读不到、跨站不携带、
   只走 HTTPS。Max-Age 每次成功鉴权都重新下发，实现滑动续期。 */
const cookie = (token, maxAge, secure) =>
  `comic_token=${token}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${maxAge}`;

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

/* 判断这次请求是不是走 HTTPS。直连是明文，反代后面看 X-Forwarded-Proto / X-Scheme。
   cookie 的 Secure 标志按此决定：线上加，本地 http 调试不加。 */
function isHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  const p = String(req.headers['x-forwarded-proto'] || req.headers['x-scheme'] || '')
    .split(',')[0].trim().toLowerCase();
  return p === 'https';
}

/* 同源校验：写操作（POST/PUT/DELETE）检查 Origin 是否与 Host 同源。
   SameSite=Lax 已经在浏览器层挡住了跨站写请求，这里是第二道防线。
   没有 Origin 头的（非浏览器客户端，如 curl）放行。 */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let oHost;
  try { oHost = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  const hHost = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  return !!hHost && oHost === hHost;
}

async function handleAPI(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  /* 健康检查：前端用它确认「连的是不是真服务」，
     避免页面被静态服务器托管时只看到一个无解的 404 */
  if (p === '/api/ping' && method === 'GET') {
    return sendJSON(res, 200, { ok: true, service: 'comic-studio', time: Date.now() });
  }

  /* 写操作先过同源校验 */
  if (method !== 'GET' && method !== 'HEAD' && !originAllowed(req)) {
    return sendJSON(res, 403, { error: '跨站请求已拒绝' });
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
    const uid = Number(info.lastInsertRowid);
    const token = newToken();
    q.insertSession.run(token, uid, Date.now(), Date.now() + SESSION_ABS_MAX);
    /* 只下发 cookie，不回传 token：JS 不需要也不该持有会话凭据 */
    return sendJSON(res, 200, { user: { id: uid, username: name } },
      { 'Set-Cookie': cookie(token, COOKIE_MAX_AGE, isHttps(req)) });
  }

  if (p === '/api/login' && method === 'POST') {
    const { username, password } = await readJSON(req);
    const u = q.userByName.get(String(username || '').trim());
    if (!u) return sendJSON(res, 401, { error: '用户名或密码不正确' });
    if (hashPassword(String(password || ''), u.salt) !== u.pass_hash) return sendJSON(res, 401, { error: '用户名或密码不正确' });
    const token = newToken();
    q.insertSession.run(token, u.id, Date.now(), Date.now() + SESSION_ABS_MAX);
    return sendJSON(res, 200, { user: { id: u.id, username: u.username } },
      { 'Set-Cookie': cookie(token, COOKIE_MAX_AGE, isHttps(req)) });
  }

  if (p === '/api/logout' && method === 'POST') {
    const token = tokenFromCookie(req) || tokenFromHeader(req);
    if (token) q.delSession.run(token);
    return sendJSON(res, 200, { ok: true },
      { 'Set-Cookie': cookie('', 0, isHttps(req)) });
  }

  /* 以下全部需要登录 */
  const sess = authUser(req);
  if (!sess) {
    /* 会话失效时顺手让浏览器丢掉过期 cookie，避免反复带废凭据 */
    return sendJSON(res, 401, { error: '未登录' },
      { 'Set-Cookie': cookie('', 0, isHttps(req)) });
  }
  const user = sess.user;
  const uid = user.id;

  /* 滑动续期：只要用户还在用，就一直续 cookie 的空闲有效期。
     图片接口是只读且并发量大，不重复下发。 */
  if (!p.endsWith('/image')) {
    res.setHeader('Set-Cookie', cookie(sess.token, COOKIE_MAX_AGE, isHttps(req)));
  }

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
