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
  /* 人机验证：挑战题一次性，guard 按 IP+用途记失败次数 */
  CREATE TABLE IF NOT EXISTS human_challenges(
    token TEXT PRIMARY KEY,
    purpose TEXT NOT NULL,
    a INTEGER NOT NULL,
    b INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    nb INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_guard(
    id TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    window_start INTEGER NOT NULL
  );
  /* 重置登记：忘记密码的人留下用户名+邮箱，由管理员手工核对后发邮件。
     不收新密码、不自动改密、不自动发信——服务端只做记录。 */
  CREATE TABLE IF NOT EXISTS reset_requests(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    email TEXT NOT NULL,
    ts INTEGER NOT NULL,
    done INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_drafts_owner ON drafts(owner);
  CREATE INDEX IF NOT EXISTS idx_assets_owner ON assets(owner);
`);

/* 老库迁移：sessions 增加 exp 列（绝对过期时间戳） */
try { db.exec('ALTER TABLE sessions ADD COLUMN exp INTEGER'); } catch { /* 已存在 */ }
/* 老库迁移：human_challenges 增加 nb 列（最早允许提交时刻） */
try { db.exec('ALTER TABLE human_challenges ADD COLUMN nb INTEGER'); } catch { /* 已存在 */ }
/* 历史会话没有 exp，按创建时间补一个绝对过期点 */
db.exec('UPDATE sessions SET exp = ts + ' + SESSION_ABS_MAX + ' WHERE exp IS NULL');
/* 历史挑战题没有 nb，补一个「立即可提交」的值 */
db.exec('UPDATE human_challenges SET nb = ts WHERE nb IS NULL');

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
  /* 人机验证：挑战题一次性，guard 按 IP+用途记失败次数 */
  insertChallenge: db.prepare('INSERT INTO human_challenges (token, purpose, a, b, ts, nb) VALUES (?, ?, ?, ?, ?, ?)'),
  challengeByToken: db.prepare('SELECT purpose, a, b, ts, nb FROM human_challenges WHERE token = ?'),
  delChallenge: db.prepare('DELETE FROM human_challenges WHERE token = ?'),
  pruneChallenges: db.prepare('DELETE FROM human_challenges WHERE ts < ?'),
  getGuard: db.prepare('SELECT failures, window_start FROM auth_guard WHERE id = ?'),
  setGuard: db.prepare('INSERT INTO auth_guard (id, failures, window_start) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET failures=excluded.failures, window_start=excluded.window_start'),
  insertReset: db.prepare('INSERT INTO reset_requests (username, email, ts) VALUES (?, ?, ?)'),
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

/* ---------------- 人机验证 ---------------- */
/* 思路：服务端生成一道简单算术题（如 3 + 5），答案只存在服务端。
   客户端只拿到 token 与题面，提交时把 token 和答案一起送回。
   - token 一次性：用完即删，防重放
   - cookie 绑定：token 必须与浏览器里的 comic_chal cookie 一致，
     防止把别处解出的答案搬过来
   - 最短作答时间：拿到题立刻提交的一律判失败，挡掉纯脚本
   - 蜜罐字段：真人看不见，脚本会填
   - 失败限速：分两类计数
       · 机器人信号（蜜罐/答太快/算错/缺题）按 IP 计，阈值高
       · 密码错误按「用户名」计，阈值高
     分开是因为混在一起会导致「手滑输错几次密码 + 算错两道题」
     就把正常用户锁死；而同一账号被撞库时，按用户名计才拦得住 */

const CHALLENGE_TTL_MS = 5 * 60 * 1000;   // 题目 5 分钟有效
const CHALLENGE_MIN_MS = 1000;            // 至少停留 1 秒再提交
const BOT_WINDOW_MS = 10 * 60 * 1000;     // 机器人信号计数窗口
const BOT_MAX_FAILS = 15;                 // 窗口内允许的机器人信号次数
const CRED_WINDOW_MS = 15 * 60 * 1000;    // 密码错误计数窗口
const CRED_MAX_FAILS = 20;                // 窗口内允许的密码错误次数
const CHAL_WINDOW_MS = 10 * 60 * 1000;    // 出题频率计数窗口
const CHAL_MAX_FAILS = 120;               // 窗口内允许的出题次数
const CHALLENGE_COOKIE = 'comic_chal';

function cookieValue(req, name) {
  const c = req.headers.cookie || '';
  const cm = new RegExp('(?:^|;\\s*)' + name + '=([^;]*)').exec(c);
  return cm ? decodeURIComponent(cm[1]) : null;
}

/** 生成一道新题。
    nb = 最早允许提交的时刻。失败后补发的新题沿用原题的 nb，
    这样「至少停留 1 秒」只在第一次答题时生效，
    用户改完密码再提交不会被自己拦下来。 */
function newChallenge(purpose, nb) {
  q.pruneChallenges.run(Date.now() - CHALLENGE_TTL_MS * 2);
  const token = crypto.randomBytes(16).toString('hex');
  const a = 2 + Math.floor(Math.random() * 8);
  const b = 2 + Math.floor(Math.random() * 8);
  const now = Date.now();
  const notBefore = nb || (now + CHALLENGE_MIN_MS);
  q.insertChallenge.run(token, purpose, a, b, now, notBefore);
  return { token, question: `${a} + ${b}` };
}

const challengeCookie = (token, secure) =>
  `${CHALLENGE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${Math.ceil(CHALLENGE_TTL_MS / 1000)}`;
const clearChallengeCookie = (secure) =>
  `${CHALLENGE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=0`;

/** 取来源 IP。反代后面 X-Forwarded-For 的最后一段才是真实客户端。 */
function clientIp(req) {
  const list = String(req.headers['x-forwarded-for'] || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  if (list.length) return list[list.length - 1].slice(0, 64);
  return String(req.socket.remoteAddress || 'unknown').slice(0, 64);
}

/** 限速键：kind 区分「机器人信号」「密码错误」「出题频率」三类计数 */
function guardKey(req, kind, scope) {
  let raw;
  if (kind === 'cred') raw = `cred:${String(scope || '').toLowerCase()}`;
  else if (kind === 'chal') raw = `chal:${clientIp(req)}`;
  else raw = `bot:${clientIp(req)}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}
function guardState(key, windowMs) {
  const row = q.getGuard.get(key);
  if (!row || Date.now() - row.window_start > windowMs) {
    return { failures: 0, window_start: Date.now() };
  }
  return { failures: row.failures, window_start: row.window_start };
}
function bumpGuard(key, windowMs) {
  const g = guardState(key, windowMs);
  q.setGuard.run(key, g.failures + 1, g.window_start);
}
function resetGuard(key) {
  q.setGuard.run(key, 0, Date.now());
}

/** 各限速维度的窗口与阈值 */
const GUARD_SPEC = {
  bot: [BOT_WINDOW_MS, BOT_MAX_FAILS],
  cred: [CRED_WINDOW_MS, CRED_MAX_FAILS],
  chal: [CHAL_WINDOW_MS, CHAL_MAX_FAILS],
};

/** 是否已被限速。返回剩余等待分钟数，0 表示没被限。 */
function guardRemaining(req, kind, scope) {
  const [win, max] = GUARD_SPEC[kind] || GUARD_SPEC.bot;
  const g = guardState(guardKey(req, kind, scope), win);
  if (g.failures < max) return 0;
  return Math.ceil((win - (Date.now() - g.window_start)) / 60000);
}

/** 校验一次登录/注册提交携带的人机挑战。
    返回 { ok, msg, code, nb }，nb 供失败后补发新题时沿用。 */
function verifyChallenge(req, purpose, body) {
  const token = String(body.challenge || '');
  const answer = String(body.answer || '').trim();
  const honey = String(body.honey || '').trim();
  if (honey) return { ok: false, msg: '人机验证未通过', code: 'honey' };
  if (!token || !answer) return { ok: false, msg: '请先完成人机验证', code: 'missing' };

  const cookieToken = cookieValue(req, CHALLENGE_COOKIE);
  if (!cookieToken || cookieToken !== token) {
    return { ok: false, msg: '人机验证会话已失效，请重新作答', code: 'bind' };
  }
  const row = q.challengeByToken.get(token);
  if (!row) return { ok: false, msg: '人机验证已失效，请重新作答', code: 'gone' };
  q.delChallenge.run(token);   // 一次性：用掉即废
  const nb = row.nb;
  if (row.purpose !== purpose) {
    return { ok: false, msg: '人机验证与当前操作不匹配，请重新作答', code: 'purpose', nb };
  }
  const age = Date.now() - row.ts;
  if (age > CHALLENGE_TTL_MS) return { ok: false, msg: '人机验证已超时，请重新作答', code: 'expired', nb };
  if (Date.now() < nb) return { ok: false, msg: '请先看一眼题目再提交', code: 'too-fast', nb };
  if (answer !== String(row.a + row.b)) {
    return { ok: false, msg: '人机验证答案不正确', code: 'wrong-answer', nb };
  }
  return { ok: true };
}

/** 认证失败时顺带发一张新题，前端可以立刻重试，不必再单独取题。 */
function authFail(res, req, purpose, msg, code, nb) {
  const ch = newChallenge(purpose, nb);
  return sendJSON(res, 400, { error: msg, code, challenge: ch },
    { 'Set-Cookie': challengeCookie(ch.token, isHttps(req)) });
}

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

  /* --- 人机验证：取一道新题 ---
     同源校验：跨站页面虽然因 CORS 读不到响应，但不该无成本地
     让服务器不停生成挑战题（会往库里写行）。 */
  if (p === '/api/challenge' && method === 'GET') {
    if (!originAllowed(req)) return sendJSON(res, 403, { error: '跨站请求已拒绝' });
    /* 出题频率也限一下，避免被当成写库接口刷 */
    const chalKey = guardKey(req, 'chal');
    const chalWait = guardRemaining(req, 'chal');
    if (chalWait) return sendJSON(res, 429, { error: `请求过于频繁，请 ${chalWait} 分钟后再试` });
    bumpGuard(chalKey, CHAL_WINDOW_MS);
    const want = url.searchParams.get('purpose');
    const purpose = want === 'register' || want === 'reset' ? want : 'login';
    const ch = newChallenge(purpose);
    return sendJSON(res, 200, { challenge: ch },
      { 'Set-Cookie': challengeCookie(ch.token, isHttps(req)) });
  }

  /* --- 账号 --- */
  if (p === '/api/register' && method === 'POST') {
    const body = await readJSON(req);
    const { username, password } = body;
    const name = String(username || '').trim();
    const pwd = String(password || '');
    const pwd2 = String(body.password2 || '');

    /* 限速分两类：机器人信号按 IP 计，密码错误按用户名计。
       这里先查机器人信号那一类（注册的用户名可能还不存在，
       不能拿用户名当限速维度）。 */
    const botKey = guardKey(req, 'bot');
    const botWait = guardRemaining(req, 'bot');
    if (botWait) {
      return authFail(res, req, 'register', `尝试次数过多，请 ${botWait} 分钟后再试`, 'rate-limited');
    }
    /* 人机验证先过。题目一次性，无论成败都会消耗掉，
       所以失败时必须顺带发一张新题，前端才能立刻重试。 */
    const cv = verifyChallenge(req, 'register', body);
    if (!cv.ok) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'register', cv.msg, cv.code, cv.nb);
    }

    if (!/^[一-龥A-Za-z0-9_-]{2,20}$/.test(name)) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'register', '用户名需为 2-20 位中英文、数字、下划线或短横线', 'bad-username', cv.nb);
    }
    if (pwd.length < 6) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'register', '密码至少 6 位', 'short-password', cv.nb);
    }
    if (pwd !== pwd2) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'register', '两次输入的密码不一致', 'password-mismatch', cv.nb);
    }
    if (q.userByName.get(name)) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'register', '用户名已被占用', 'name-taken', cv.nb);
    }
    resetGuard(botKey);
    const salt = crypto.randomBytes(16).toString('hex');
    const info = q.insertUser.run(name, hashPassword(pwd, salt), salt, Date.now());
    const uid = Number(info.lastInsertRowid);
    const token = newToken();
    q.insertSession.run(token, uid, Date.now(), Date.now() + SESSION_ABS_MAX);
    /* 只下发 cookie，不回传 token：JS 不需要也不该持有会话凭据 */
    return sendJSON(res, 200, { user: { id: uid, username: name } },
      { 'Set-Cookie': [cookie(token, COOKIE_MAX_AGE, isHttps(req)), clearChallengeCookie(isHttps(req))] });
  }

  if (p === '/api/login' && method === 'POST') {
    const body = await readJSON(req);
    const { username, password } = body;
    const name = String(username || '').trim();

    /* 密码错误按用户名限速：撞库针对的是具体账号，
       同 IP 的其他人不会因为一次手滑被连带锁死。 */
    const credKey = guardKey(req, 'cred', name);
    const credWait = guardRemaining(req, 'cred', name);
    if (credWait) {
      return authFail(res, req, 'login', `尝试次数过多，请 ${credWait} 分钟后再试`, 'rate-limited');
    }
    const botKey = guardKey(req, 'bot');
    const botWait = guardRemaining(req, 'bot');
    if (botWait) {
      return authFail(res, req, 'login', `尝试次数过多，请 ${botWait} 分钟后再试`, 'rate-limited');
    }

    const cv = verifyChallenge(req, 'login', body);
    if (!cv.ok) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'login', cv.msg, cv.code, cv.nb);
    }

    const u = q.userByName.get(name);
    if (!u || hashPassword(String(password || ''), u.salt) !== u.pass_hash) {
      bumpGuard(credKey, CRED_WINDOW_MS);
      return authFail(res, req, 'login', '用户名或密码不正确', 'bad-credential', cv.nb);
    }
    resetGuard(credKey);
    resetGuard(botKey);
    const token = newToken();
    q.insertSession.run(token, u.id, Date.now(), Date.now() + SESSION_ABS_MAX);
    return sendJSON(res, 200, { user: { id: u.id, username: u.username } },
      { 'Set-Cookie': [cookie(token, COOKIE_MAX_AGE, isHttps(req)), clearChallengeCookie(isHttps(req))] });
  }

  /* 重置登记：只记录用户名+邮箱，供管理员手工核对发信。
     不检查用户名是否存在（避免账号枚举），不收密码，不改库里的凭据。 */
  if (p === '/api/reset-request' && method === 'POST') {
    if (!originAllowed(req)) return sendJSON(res, 403, { error: '跨站请求已拒绝' });
    const body = await readJSON(req);
    const botKey = guardKey(req, 'bot');
    const botWait = guardRemaining(req, 'bot');
    if (botWait) return sendJSON(res, 429, { error: `尝试次数过多，请 ${botWait} 分钟后再试` });

    const cv = verifyChallenge(req, 'reset', body);
    if (!cv.ok) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'reset', cv.msg, cv.code, cv.nb);
    }

    const name = String(body.username || '').trim();
    const email = String(body.email || '').trim();
    if (!/^[一-龥A-Za-z0-9_-]{2,20}$/.test(name)) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'reset', '用户名需为 2-20 位中英文、数字、下划线或短横线', 'bad-username', cv.nb);
    }
    if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      bumpGuard(botKey, BOT_WINDOW_MS);
      return authFail(res, req, 'reset', '请填写有效的邮箱地址', 'bad-email', cv.nb);
    }
    resetGuard(botKey);
    /* 同一用户名+邮箱短时间内重复提交只留一条，避免刷库 */
    const recent = db.prepare('SELECT id FROM reset_requests WHERE username = ? AND email = ? AND ts > ?').get(name, email, Date.now() - 24 * 60 * 60 * 1000);
    if (!recent) q.insertReset.run(name, email, Date.now());
    return sendJSON(res, 200, { ok: true });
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
