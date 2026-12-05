/* 四格漫画工作台 —— 前端 API 客户端 + 登录门
   服务端提供账号与 SQLite 持久化；未登录时不进入工作台 */
(() => {
  'use strict';
  const TOKEN_KEY = 'comic-studio-token';
  const USER_KEY = 'comic-studio-user';

  const API = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    user: null,
    async req(method, path, body) {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (API.token) headers['Authorization'] = 'Bearer ' + API.token;
      let res, data = {}, raw = '';
      try {
        res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch { throw new Error('连不上服务端，请确认 node server.js 正在运行'); }
      try { raw = await res.text(); data = JSON.parse(raw); } catch { /* 非 JSON 响应 */ }
      if (!res.ok) {
        if (res.status === 401) API.token = '';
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
  try { API.user = JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch { API.user = null; }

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
      API.token = r.token;
      API.user = r.user;
      localStorage.setItem(TOKEN_KEY, API.token);
      localStorage.setItem(USER_KEY, JSON.stringify(API.user));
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

  /* 有 token 就先试一次；失效则回到登录门 */
  async function tryRestore() {
    if (!API.token) return false;
    try {
      const r = await API.me();
      API.user = r.user;
      return true;
    } catch {
      API.token = '';
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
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
