/* 人机验证 + 密码二次确认 端到端验证
   用法：node tools/test-human-verify.js http://127.0.0.1:8791

   限速计数按 IP 存在库里，跑一轮就会触发，所以开跑前先清干净，
   保证脚本可以反复执行、结果稳定。 */
const BASE = process.argv[2] || 'http://127.0.0.1:8791';
const path = require('node:path');
const fs = require('node:fs');

function resetLocalState() {
  const dbPath = path.resolve(__dirname, '..', 'data', 'comic.db');
  if (!fs.existsSync(dbPath)) return;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('DELETE FROM auth_guard');
    db.exec('DELETE FROM human_challenges');
    db.exec("DELETE FROM users WHERE username LIKE 'tv_%'");
    db.exec("DELETE FROM sessions WHERE owner NOT IN (SELECT id FROM users)");
    db.close();
    console.log('（已清理本地库里的限速计数、挑战题与测试账号）');
  } catch (e) {
    console.log('（跳过本地库清理：' + e.message + '）');
  }
}
resetLocalState();

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, extra === undefined ? '' : JSON.stringify(extra)); }
}

/* 一个会话 = 一份 cookie jar */
function newJar() { return { comic_chal: '', comic_token: '' }; }
function cookieHeader(jar) {
  return Object.entries(jar).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
}
function absorb(jar, res) {
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of sc) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i < 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (v === '') delete jar[k]; else jar[k] = v;
  }
}

async function api(jar, method, path, body, extraHeaders) {
  const headers = { ...(extraHeaders || {}) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const ck = cookieHeader(jar);
  if (ck) headers['Cookie'] = ck;
  const res = await fetch(BASE + path, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  absorb(jar, res);
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON */ }
  return { status: res.status, data, headers: res.headers };
}

/** 取一道题，并算出答案（模拟真人读题） */
async function takeChallenge(jar, purpose) {
  const r = await api(jar, 'GET', '/api/challenge?purpose=' + purpose);
  const q = r.data && r.data.challenge;
  if (!q) return null;
  const m = /^(\d+) \+ (\d+)$/.exec(q.question);
  return { token: q.token, answer: m ? String(Number(m[1]) + Number(m[2])) : null };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('\n【1】注册：两次密码不一致 → 拒绝');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'register');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/register', {
      username: 'tv_a1', password: 'secret123', password2: 'secret124',
      challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('返回 400', r.status === 400, r.status);
    check('错误码 password-mismatch', r.data && r.data.code === 'password-mismatch', r.data);
    check('响应里带新题', !!(r.data && r.data.challenge && r.data.challenge.token), r.data);
  }

  console.log('\n【2】注册：缺少人机验证 → 拒绝');
  {
    const jar = newJar();
    const r = await api(jar, 'POST', '/api/register', {
      username: 'tv_a2', password: 'secret123', password2: 'secret123',
    });
    check('返回 400', r.status === 400, r.status);
    check('错误码 missing', r.data && r.data.code === 'missing', r.data);
  }

  console.log('\n【3】注册：人机验证答案错误 → 拒绝');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'register');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/register', {
      username: 'tv_a3', password: 'secret123', password2: 'secret123',
      challenge: ch.token, answer: '999', honey: '',
    });
    check('返回 400', r.status === 400, r.status);
    check('错误码 wrong-answer', r.data && r.data.code === 'wrong-answer', r.data);
  }

  console.log('\n【4】注册：蜜罐被填 → 拒绝');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'register');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/register', {
      username: 'tv_a4', password: 'secret123', password2: 'secret123',
      challenge: ch.token, answer: ch.answer, honey: 'http://spam.example',
    });
    check('返回 400', r.status === 400, r.status);
    check('错误码 honey', r.data && r.data.code === 'honey', r.data);
  }

  console.log('\n【5】注册：答得太快（脚本） → 拒绝');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'register');
    const r = await api(jar, 'POST', '/api/register', {
      username: 'tv_a5', password: 'secret123', password2: 'secret123',
      challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('返回 400', r.status === 400, r.status);
    check('错误码 too-fast', r.data && r.data.code === 'too-fast', r.data);
  }

  console.log('\n【6】注册：跨站请求（Origin 不匹配） → 403');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'register');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/register', {
      username: 'tv_a6', password: 'secret123', password2: 'secret123',
      challenge: ch.token, answer: ch.answer, honey: '',
    }, { Origin: 'https://evil.example' });
    check('返回 403', r.status === 403, r.status);
  }

  console.log('\n【7】注册：人机验证题目重放 → 拒绝');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'register');
    await sleep(1100);
    const body = {
      username: 'tv_a7', password: 'secret123', password2: 'secret123',
      challenge: ch.token, answer: ch.answer, honey: '',
    };
    const r1 = await api(jar, 'POST', '/api/register', body);
    check('第一次成功', r1.status === 200, r1);
    /* 同一张题再提交一次（cookie 也还是旧的） */
    const jar2 = newJar();
    jar2.comic_chal = ch.token;
    const r2 = await api(jar2, 'POST', '/api/register', {
      username: 'tv_a7b', password: 'secret123', password2: 'secret123',
      challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('重放被拒', r2.status === 400, r2.status);
    check('错误码 gone', r2.data && r2.data.code === 'gone', r2.data);
  }

  console.log('\n【8】注册：正常流程 → 成功并下发会话 cookie');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'register');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/register', {
      username: 'tv_ok1', password: 'secret123', password2: 'secret123',
      challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('返回 200', r.status === 200, r);
    check('返回用户名', r.data && r.data.user && r.data.user.username === 'tv_ok1', r.data);
    check('下发 comic_token cookie', !!jar.comic_token, Object.keys(jar));
    check('清了挑战 cookie', !jar.comic_chal, Object.keys(jar));

    /* 登录态应立即可用 */
    const me = await api(jar, 'GET', '/api/me');
    check('会话可用（/api/me 200）', me.status === 200, me.status);
  }

  console.log('\n【9】登录：不带人机验证 → 拒绝');
  {
    const jar = newJar();
    const r = await api(jar, 'POST', '/api/login', { username: 'tv_ok1', password: 'secret123' });
    check('返回 400', r.status === 400, r.status);
    check('错误码 missing', r.data && r.data.code === 'missing', r.data);
  }

  console.log('\n【10】登录：密码错 → 拒绝（且不泄露用户是否存在）');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'login');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/login', {
      username: 'tv_ok1', password: 'wrongpass', challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('返回 400', r.status === 400, r.status);
    check('错误码 bad-credential', r.data && r.data.code === 'bad-credential', r.data);

    /* 不存在的用户，报错文案要一样 */
    const jar2 = newJar();
    const ch2 = await takeChallenge(jar2, 'login');
    await sleep(1100);
    const r2 = await api(jar2, 'POST', '/api/login', {
      username: 'no_such_user_xyz', password: 'wrongpass', challenge: ch2.token, answer: ch2.answer, honey: '',
    });
    check('文案与密码错时一致', r2.data && r2.data.error === r.data.error, [r.data, r2.data]);
  }

  console.log('\n【11】登录：正常流程 → 成功');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'login');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/login', {
      username: 'tv_ok1', password: 'secret123', challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('返回 200', r.status === 200, r);
    check('下发 comic_token cookie', !!jar.comic_token, Object.keys(jar));
    const me = await api(jar, 'GET', '/api/me');
    check('会话可用', me.status === 200 && me.data.user.username === 'tv_ok1', me.data);
  }

  console.log('\n【12】登录：题目用途绑定（用登录题去注册 → 拒绝）');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'login');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/register', {
      username: 'tv_purpose', password: 'secret123', password2: 'secret123',
      challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('返回 400', r.status === 400, r.status);
    check('错误码 purpose', r.data && r.data.code === 'purpose', r.data);
  }

  console.log('\n【13】登录失败后补发的新题可以立即作答（不惩罚正常用户）');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'login');
    await sleep(1100);
    /* 第一次故意答错 */
    const r1 = await api(jar, 'POST', '/api/login', {
      username: 'tv_ok1', password: 'nope', challenge: ch.token, answer: '999', honey: '',
    });
    check('第一次失败', r1.status === 400, r1.status);
    const ch2 = r1.data.challenge;
    check('带回新题', !!(ch2 && ch2.token), r1.data);
    /* 新题应当可以立刻作答（原题已过 1 秒下限，新题沿用 not-before） */
    const m = /^(\d+) \+ (\d+)$/.exec(ch2.question);
    const r2 = await api(jar, 'POST', '/api/login', {
      username: 'tv_ok1', password: 'secret123',
      challenge: ch2.token, answer: String(Number(m[1]) + Number(m[2])), honey: '',
    });
    check('第二次立即提交成功', r2.status === 200, r2);
  }

  console.log('\n【14】登出 → 清 cookie');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'login');
    await sleep(1100);
    await api(jar, 'POST', '/api/login', {
      username: 'tv_ok1', password: 'secret123', challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('登录后有 cookie', !!jar.comic_token, Object.keys(jar));
    const r = await api(jar, 'POST', '/api/logout');
    check('登出 200', r.status === 200, r.status);
    check('cookie 已清', !jar.comic_token, Object.keys(jar));
    const me = await api(jar, 'GET', '/api/me');
    check('登出后会话失效', me.status === 401, me.status);
  }

  /* 放最后：限速一旦触发，后续同 IP 的登录都会被拦 */
  console.log('\n【15】密码错误限速（按用户名计）→ 连续失败后被拦');
  {
    const jar = newJar();
    let blocked = false, blockedCode = null;
    for (let i = 0; i < 25; i++) {
      const ch = await takeChallenge(jar, 'login');
      await sleep(1100);
      const r = await api(jar, 'POST', '/api/login', {
        username: 'tv_ok1', password: 'bad', challenge: ch.token, answer: ch.answer, honey: '',
      });
      if (r.status === 400 && r.data.code === 'rate-limited') { blocked = true; blockedCode = r.data.code; break; }
    }
    check('触发限速', blocked, blockedCode);
  }

  console.log('\n【16】限速按用户名隔离：换个用户名不受牵连');
  {
    const jar = newJar();
    const ch = await takeChallenge(jar, 'login');
    await sleep(1100);
    const r = await api(jar, 'POST', '/api/login', {
      username: 'tv_other_user', password: 'bad', challenge: ch.token, answer: ch.answer, honey: '',
    });
    check('未被限速（错误码是 bad-credential 而非 rate-limited）',
      r.data && r.data.code === 'bad-credential', r.data);
  }

  console.log(`\n=== 通过 ${pass} 项，失败 ${fail} 项 ===\n`);
  process.exit(fail ? 1 : 0);
})();
