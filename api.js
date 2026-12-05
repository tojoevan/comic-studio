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
        throw new Error(msg);
      }
      return data;
    },

    register(username, password) {
      return API.req('POST', '/api/register', { username, password });
    },
    login(username, password) {
      return API.req('POST', '/api/login', { username, password });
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
  const errBox = $('#authErr');
  const warnBox = $('#authWarn');
  const switchBtn = $('#authSwitch');
  const submitBtn = $('#authSubmit');
  let mode = 'login';   // login | register

  function setMode(m) {
    mode = m;
    switchBtn.textContent = m === 'login' ? '没有账号？去注册' : '已有账号？去登录';
    errBox.textContent = '';
    errBox.hidden = true;
    $('#authTitle').textContent = m === 'login' ? '登录' : '注册';
    passInput.setAttribute('autocomplete', m === 'login' ? 'current-password' : 'new-password');
    updateSubmitBtn();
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
    if (!username || !password) return showError('请填写用户名和密码');
    submitBtn.disabled = true;
    submitBtn.textContent = '处理中…';
    try {
      const r = mode === 'login' ? await API.login(username, password) : await API.register(username, password);
      /* 登录/注册的响应已经通过 Set-Cookie 下发了会话凭据，
         前端什么都不用存 —— 这是单一凭据方案的关键 */
      API.user = r.user;
      passInput.value = '';
      gate.hidden = true;
      showError('');
      document.dispatchEvent(new CustomEvent('comic:ready', { detail: API.user }));
    } catch (err) {
      let msg = err.message;
      /* 首次使用最容易停在「登录」模式却以为在注册，给一句指路 */
      if (mode === 'login' && msg.includes('用户名或密码')) msg += '；首次使用请点下方「去注册」';
      if (mode === 'register' && msg.includes('已被占用')) msg += '；可直接点下方「去登录」';
      showError(msg);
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
