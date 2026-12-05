/* 四格漫画工作台 —— 前端 API 客户端 + 登录门
   服务端提供账号与 SQLite 持久化；未登录时不进入工作台

   会话凭据只有一份：服务端下发的 HttpOnly Cookie。
   浏览器对同源请求自动携带，JS 既读不到也无需保存；
   这样 API 与 <img src> 图片请求共用同一套鉴权，不会各有一半过期。 */
(() => {
  'use strict';

  const API = {
    user: null,
    async req(method, path, body) {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      let res, data = {}, raw = '';
      try {
        /* credentials: 'same-origin' 是 fetch 的默认值，显式写出来是为了
           让人一眼看出「凭据靠 cookie 自动带」，而不是靠手动塞请求头 */
        res = await fetch(path, {
          method, headers,
          credentials: 'same-origin',
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch { throw new Error('连不上服务端，请确认 node server.js 正在运行'); }
      try { raw = await res.text(); data = JSON.parse(raw); } catch { /* 非 JSON 响应 */ }
      if (!res.ok) {
        if (res.status === 401) API.user = null;
        let msg = data.error;
        if (!msg) {
          /* 非 JSON 的错误响应：真服务一律返回 JSON，这说明请求打到了
             没有 API 的静态服务器（直接打开 html 文件 / 静态托管预览） */
          msg = '请求失败（HTTP ' + res.status + '）· ' + location.origin + path;
          if (location.protocol === 'file:') msg += ' · 当前是本地文件，请改用 http://127.0.0.1:8788/ 打开';
          else msg += ' · 页面不是由 node server.js 提供';
        }
        const err = new Error(msg);
        /* 带上原始响应体：人机验证失败时服务端会顺带返回一张新题 */
        err.data = data;
        throw err;
      }
      return data;
    },

    register(username, password, password2, human) {
      return API.req('POST', '/api/register', { username, password, password2, ...human });
    },
    login(username, password, human) {
      return API.req('POST', '/api/login', { username, password, ...human });
    },
    challenge(purpose) {
      return API.req('GET', '/api/challenge?purpose=' + encodeURIComponent(purpose));
    },
    logout() { return API.req('POST', '/api/logout'); },
    me() { return API.req('GET', '/api/me'); },

    getCanvas() { return API.req('GET', '/api/canvas'); },
    putCanvas(panels, opts) { return API.req('PUT', '/api/canvas', { panels, opts }); },

    getDrafts() { return API.req('GET', '/api/drafts'); },
    putDrafts(drafts) { return API.req('PUT', '/api/drafts', { drafts }); },

    getAssets() { return API.req('GET', '/api/assets'); },
    uploadAsset(name, cat, dataUrl) { return API.req('POST', '/api/assets', { name, cat, dataUrl }); },
    deleteAsset(id) { return API.req('DELETE', '/api/assets/' + encodeURIComponent(id)); },
  };
  window.API = API;

  /* ---------------- 登录门 ---------------- */
  const $ = s => document.querySelector(s);
  const gate = $('#authGate');
  const form = $('#authForm');
  const userInput = $('#authUser');
  const passInput = $('#authPass');
  const pass2Input = $('#authPass2');
  const errBox = $('#authErr');
  const warnBox = $('#authWarn');
  const switchBtn = $('#authSwitch');
  const submitBtn = $('#authSubmit');
  const humanQ = $('#authHumanQ');
  const answerInput = $('#authAnswer');
  const honeyInput = $('#authHoney');
  let mode = 'login';   // login | register

  /* 当前人机挑战：token 由服务端签发，答案只在服务端比对。
     题目一次性，失败后服务端会连同错误一起发一张新题（见 applyChallenge）。 */
  let challenge = null;

  function applyChallenge(ch) {
    if (!ch || !ch.token) return;
    challenge = ch;
    humanQ.textContent = ch.question;
    answerInput.value = '';
    answerInput.placeholder = '请输入上面算式的结果';
  }

  async function loadChallenge(purpose) {
    try {
      const r = await API.challenge(purpose);
      applyChallenge(r.challenge);
    } catch {
      humanQ.textContent = '题目加载失败，请刷新页面重试';
      challenge = null;
    }
  }

  function setMode(m) {
    mode = m;
    const isReg = m === 'register';
    switchBtn.textContent = isReg ? '已有账号？去登录' : '没有账号？去注册';
    errBox.textContent = '';
    errBox.hidden = true;
    $('#authTitle').textContent = isReg ? '注册' : '登录';
    $('#authSub').textContent = isReg
      ? '注册后画布、草稿和素材会存到你的账号里'
      : '账号用于把画布、草稿和素材同步到你的 SQLite 库';
    passInput.setAttribute('autocomplete', isReg ? 'new-password' : 'current-password');
    /* 注册才需要确认密码 */
    pass2Input.hidden = !isReg;
    passInput.placeholder = isReg ? '密码（至少 6 位）' : '密码';
    pass2Input.placeholder = '再输一次密码';
    answerInput.value = '';
    honeyInput.value = '';
    updateSubmitBtn();
    /* 题目与用途绑定（登录的题不能拿去注册），切模式必须换题 */
    loadChallenge(m);
  }

  /* 只更新提交按钮文字。单独拆出来：setMode 会清空错误提示，
     提交失败后若再调 setMode，刚显示的错误会被立刻抹掉 */
  function updateSubmitBtn() {
    submitBtn.textContent = mode === 'login' ? '登录' : '注册并登录';
  }

  function showError(msg) {
    errBox.textContent = msg;
    errBox.hidden = !msg;
  }

  async function submitAuth(e) {
    e.preventDefault();
    const username = userInput.value.trim();
    const password = passInput.value;
    const password2 = pass2Input.value;
    if (!username || !password) return showError('请填写用户名和密码');
    /* 注册：两次密码必须一致。这条在前端也拦一道，给即时反馈，
       服务端还会再校验一次（前端校验只是体验，不是安全边界） */
    if (mode === 'register' && password !== password2) {
      return showError('两次输入的密码不一致');
    }
    if (!challenge) return showError('人机验证题目没加载出来，请刷新页面重试');
    const answer = answerInput.value.trim();
    if (!answer) return showError('请先回答人机验证题目');

    submitBtn.disabled = true;
    submitBtn.textContent = '处理中…';
    const human = { challenge: challenge.token, answer, honey: honeyInput.value };
    try {
      const r = mode === 'login'
        ? await API.login(username, password, human)
        : await API.register(username, password, password2, human);
      /* 登录/注册的响应已经通过 Set-Cookie 下发了会话凭据，
         前端什么都不用存 —— 这是单一凭据方案的关键 */
      API.user = r.user;
      passInput.value = '';
      pass2Input.value = '';
      answerInput.value = '';
      honeyInput.value = '';
      gate.hidden = true;
      showError('');
      document.dispatchEvent(new CustomEvent('comic:ready', { detail: API.user }));
    } catch (err) {
      let msg = err.message;
      /* 首次使用最容易停在「登录」模式却以为在注册，给一句指路 */
      if (mode === 'login' && msg.includes('用户名或密码')) msg += '；首次使用请点下方「去注册」';
      if (mode === 'register' && msg.includes('已被占用')) msg += '；可直接点下方「去登录」';
      showError(msg);
      /* 题目一次性：失败后旧题已作废。服务端在失败响应里带了新题，
         直接换上；没带（比如网络错误）就重新取一张。 */
      if (err.data && err.data.challenge) applyChallenge(err.data.challenge);
      else loadChallenge(mode);
      /* 答案输入清空，强制重新作答 */
      answerInput.value = '';
    }
    submitBtn.disabled = false;
    updateSubmitBtn();
  }

  /* 恢复登录态：直接问服务端要 /api/me。
     同源 fetch 会自动带上 HttpOnly cookie，不需要本地任何凭据。 */
  async function tryRestore() {
    try {
      const r = await API.me();
      API.user = r.user;
      return true;
    } catch {
      API.user = null;
      return false;
    }
  }

  /* 健康检查：确认连的是不是真服务。
     页面被静态服务器托管（直接开 html、静态预览）时，
     API 全是 404，光看报错无从下手，这里提前把话说清楚 */
  async function ping() {
    try {
      const r = await fetch('/api/ping', { cache: 'no-store' });
      const j = await r.json();
      return !!(j && j.ok);
    } catch { return false; }
  }

  function showWarn(msg) {
    warnBox.textContent = msg;
    warnBox.hidden = !msg;
  }

  switchBtn.addEventListener('click', () => setMode(mode === 'login' ? 'register' : 'login'));
  form.addEventListener('submit', submitAuth);

  window.addEventListener('DOMContentLoaded', async () => {
    const ok = await tryRestore();
    if (ok) {
      gate.hidden = true;
      document.dispatchEvent(new CustomEvent('comic:ready', { detail: API.user }));
    } else {
      gate.hidden = false;
      setMode('login');
      if (!(await ping())) {
        showWarn(location.protocol === 'file:'
          ? '当前是本地文件方式打开，没有应用服务器。请在项目目录运行 node server.js，然后访问 http://127.0.0.1:8788/'
          : '连不上应用服务器（当前地址 ' + location.origin + '）。请在项目目录运行 node server.js，并访问 http://127.0.0.1:8788/');
      }
      userInput.focus();
    }
  });
})();
