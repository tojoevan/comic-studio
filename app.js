/* 四格漫画工作台 —— 主逻辑（零依赖，原生 DOM） */
(() => {
  'use strict';

  const LS_KEY = 'comic-studio-v1';
  const uid = () => Math.random().toString(36).slice(2, 9);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const $ = (s, r = document) => r.querySelector(s);
  // 素材有两种形态：内联 SVG，或从原图裁剪的透明底 PNG
  /* SVG 的 id 是文档全局的：同一素材插入多处会撞 id。页签隐藏（display:none）后，
     先插入的那份 clipPath 不可渲染，其它实例引用它就会失去裁剪（纹理铺满方块）。
     所以每次插入生成唯一前缀，id 与引用成对唯一。 */
  let assetSeq = 0;
  const assetHTML = a => {
    if (a.img) return `<img src="${a.img}" alt="" draggable="false">`;
    if (a.svg.indexOf('id="') < 0) return a.svg;
    const p = 'c' + (++assetSeq);
    return a.svg
      .replace(/id="([\w:.-]+)"/g, (_, n) => `id="${p}_${n}"`)
      .replace(/(url\(#|href="#)([\w:.-]+)/g, (m, pre, n) => pre + p + '_' + n);
  };
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  /* ---------------- 状态 ---------------- */
  const DEFAULT_OPTS = { title: '', showCaption: true, border: 'square' };
  const state = {
    panels: Array.from({ length: 4 }, () => ({ items: [], caption: '' })),
    sel: null,                 // { panel, id }
    opts: { ...DEFAULT_OPTS },  // 整幅设置：总标题 / 是否显示描述 / 边框风格
  };
  const history = [];
  const redoStack = [];

  /* 整幅设置：容错读取，旧存档缺字段时用默认值 */
  function normalizeOpts(o) {
    const b = o && o.border;
    return {
      title: (o && typeof o.title === 'string') ? o.title : '',
      showCaption: o && typeof o.showCaption === 'boolean' ? o.showCaption : true,
      border: b === 'round' || b === 'rough' ? b : 'square',
    };
  }

  /* ---------------- 持久化 ---------------- */
  /* 服务端 SQLite 为唯一真源；localStorage 只留一份本机副本作兜底 */
  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      localStorage.setItem(LS_KEY, JSON.stringify({ panels: state.panels, opts: state.opts }));
      updateDraftStatus();
      API.putCanvas(state.panels, state.opts).catch(e => console.warn('[canvas] 保存失败：' + e.message));
    }, 250);
  }
  async function load() {
    let data = null;
    try {
      const r = await API.getCanvas();
      data = r.canvas;
    } catch (e) {
      console.warn('[canvas] 服务端读取失败：' + e.message);
    }
    if (!data) {
      try { data = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch { data = null; }
    }
    if (!data || !Array.isArray(data.panels) || data.panels.length !== 4) return false;
    state.opts = normalizeOpts(data.opts);
    state.panels = data.panels.map(p => ({
      caption: p.caption || '',
      items: (p.items || []).map(it => ({
        id: it.id || uid(),
        assetId: it.assetId,
        x: +it.x || 50, y: +it.y || 50, s: +it.s || 1,
        rot: +it.rot || 0, flipX: !!it.flipX, flipY: !!it.flipY,
        bubble: {
          text: (it.bubble && it.bubble.text) || '',
          side: (it.bubble && it.bubble.side) || 'top',
          ox: (it.bubble && typeof it.bubble.ox === 'number') ? it.bubble.ox : null,
          oy: (it.bubble && typeof it.bubble.oy === 'number') ? it.bubble.oy : null,
        },
      })),
    }));
    return true;
  }

  /* ---------------- 撤销 / 重做 ---------------- */
  /* 快照同时包含整幅设置（标题 / 描述开关 / 边框风格） */
  function snapshot() {
    history.push(JSON.stringify({ panels: state.panels, opts: state.opts }));
    if (history.length > 60) history.shift();
    redoStack.length = 0;
  }
  function undo() {
    if (!history.length) return;
    redoStack.push(JSON.stringify({ panels: state.panels, opts: state.opts }));
    const s = JSON.parse(history.pop());
    state.panels = s.panels;
    state.opts = normalizeOpts(s.opts);
    state.sel = null;
    renderAll();
  }
  function redo() {
    if (!redoStack.length) return;
    history.push(JSON.stringify({ panels: state.panels, opts: state.opts }));
    const s = JSON.parse(redoStack.pop());
    state.panels = s.panels;
    state.opts = normalizeOpts(s.opts);
    state.sel = null;
    renderAll();
  }

  /* ---------------- 素材库 ---------------- */
  let curCat = '全部';

  /* 图标密度：普通（每行 4 个，显示名称）/ 小图标（每行更多，只显示图标）
     偏好存本机 localStorage，与账号无关，换设备仍是各自的设置 */
  const ICON_MODE_KEY = 'comic-studio-icon-mode';
  let iconCompact = false;
  try { iconCompact = localStorage.getItem(ICON_MODE_KEY) === 'compact'; } catch { /* 无痕模式等 */ }

  function applyIconMode() {
    $('#paletteGrid').classList.toggle('compact', iconCompact);
    const btn = $('#btnIconMode');
    btn.setAttribute('aria-pressed', iconCompact ? 'true' : 'false');
    btn.title = iconCompact ? '普通模式：每行 4 个，显示素材名' : '小图标模式：每行显示更多素材';
  }

  $('#btnIconMode').addEventListener('click', () => {
    iconCompact = !iconCompact;
    try { localStorage.setItem(ICON_MODE_KEY, iconCompact ? 'compact' : 'normal'); } catch { /* 无痕模式等 */ }
    applyIconMode();
  });

  function renderPalette() {
    const cats = ['全部', ...new Set(ASSETS.map(a => a.cat))];
    if (!cats.includes(curCat)) curCat = '全部';
    $('#cats').innerHTML = cats.map(c =>
      `<div class="cat${c === curCat ? ' on' : ''}" data-cat="${c}">${c}</div>`).join('');
    $('#assetCount').textContent = `${ASSETS.length} 个`;

    const list = curCat === '全部' ? ASSETS : ASSETS.filter(a => a.cat === curCat);
    $('#paletteGrid').innerHTML = list.map(a => `
      <div class="asset${a.img ? ' photo' : ''}" draggable="true" data-asset="${a.id}" title="${a.name}${a.img ? '（实拍裁剪）' : ''}">
        ${assetHTML(a)}<span>${a.name}</span>
        ${a.own ? `<button class="asset-del" data-del="${a.id}" title="删除这个素材">×</button>` : ''}
      </div>`).join('');
  }

  /* 删除自己上传的素材（内置素材不可删） */
  $('#paletteGrid').addEventListener('click', e => {
    const del = e.target.closest('[data-del]');
    if (!del) return;
    e.preventDefault(); e.stopPropagation();
    const id = del.dataset.del;
    const a = ASSET_MAP[id];
    if (!a || !confirm(`删除素材「${a.name}」？用到了它的画布里会少掉这个素材。`)) return;
    API.deleteAsset(id).then(() => {
      setAssets(ASSETS.filter(x => x.id !== id));
      renderPalette();
      renderAll();
    }).catch(err => alert('删除失败：' + err.message));
  });

  $('#cats').addEventListener('click', e => {
    const t = e.target.closest('.cat');
    if (!t) return;
    curCat = t.dataset.cat;
    renderPalette();
  });

  $('#paletteGrid').addEventListener('dragstart', e => {
    const el = e.target.closest('.asset');
    if (!el) return;
    e.dataTransfer.setData('text/plain', JSON.stringify({ kind: 'new', assetId: el.dataset.asset }));
    e.dataTransfer.effectAllowed = 'copy';
  });

  /* ---------------- 草稿区 ---------------- */
  const DRAFT_KEY = 'comic-studio-drafts-v1';
  const CUR_DRAFT_KEY = 'comic-studio-cur-draft';
  const DRAFT_MAX = 30;
  let drafts = [];
  let currentDraftId = null;        // 当前正在编辑的草稿：保存时更新它，而不是新增一条

  /* 草稿以服务端为准；本机遗留的旧草稿（升级前留下）一次性询问导入 */
  function readLocalDrafts() {
    try {
      const arr = JSON.parse(localStorage.getItem(DRAFT_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter(d => d && d.id && Array.isArray(d.panels)) : [];
    } catch { return []; }
  }
  async function loadDrafts() {
    let arr = [];
    try {
      const r = await API.getDrafts();
      arr = r.drafts || [];
    } catch (e) {
      console.warn('[drafts] 服务端读取失败：' + e.message);
    }
    if (!arr.length) {
      const local = readLocalDrafts();
      if (local.length && confirm(`本机浏览器里还有 ${local.length} 条旧草稿（升级前留下的），要导入到你的账号吗？`)) {
        arr = local;
        saveDrafts();
      } else {
        localStorage.removeItem(DRAFT_KEY);
      }
    }
    drafts = arr.filter(d => d && d.id && Array.isArray(d.panels));
    const cur = localStorage.getItem(CUR_DRAFT_KEY);
    currentDraftId = drafts.some(d => d.id === cur) ? cur : null;
    if (currentDraftId) {
      const input = $('#draftName');
      if (input) input.value = drafts.find(d => d.id === currentDraftId).name;
    }
  }
  /* 记住正在编辑哪条草稿，刷新后继续编辑同一条 */
  function persistCurDraft() {
    if (currentDraftId) localStorage.setItem(CUR_DRAFT_KEY, currentDraftId);
    else localStorage.removeItem(CUR_DRAFT_KEY);
  }
  function saveDrafts() {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts));
    } catch {
      alert('草稿保存失败：浏览器存储空间不足，请先删除一些草稿');
    }
    API.putDrafts(drafts).catch(e => console.warn('[drafts] 保存失败：' + e.message));
  }
  const clonePanels = p => JSON.parse(JSON.stringify(p));
  const pad2 = n => String(n).padStart(2, '0');
  function fmtTime(ts) {
    const d = new Date(ts);
    return `${d.getMonth() + 1}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function defaultDraftName() {
    const d = new Date();
    return `草稿 ${d.getMonth() + 1}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function draftStats(panels) {
    const items = panels.reduce((n, p) => n + ((p.items && p.items.length) || 0), 0);
    const caps = panels.filter(p => (p.caption || '').trim()).length;
    return { items, caps };
  }

  function renderDrafts() {
    const box = $('#draftList');
    const badge = $('#draftBadge');
    if (badge) { badge.textContent = drafts.length; badge.hidden = !drafts.length; }
    if (!drafts.length) {
      box.innerHTML = '<div class="empty">还没有草稿。<br>画到满意的一版，在上面点「保存」留个存档点。</div>';
      updateDraftStatus();
      return;
    }
    box.innerHTML = drafts.map(d => {
      const st = draftStats(d.panels);
      const tip = `${d.name} · ${st.items} 个素材 · ${st.caps} 格描述 · ${fmtTime(d.ts)}，点击载入`;
      const on = d.id === currentDraftId ? ' on' : '';
      return `<div class="draft${on}" data-id="${d.id}" title="${escapeHtml(tip)}">
        <div class="draft-top">
          <div class="draft-name">${escapeHtml(d.name)}</div>
          <div class="draft-ops">
            <button class="mini" data-act="rename">改名</button>
            <button class="mini del" data-act="delete">删除</button>
          </div>
        </div>
        <div class="draft-meta">${st.items} 素材 · ${fmtTime(d.ts)}${d.id === currentDraftId ? ' · 编辑中' : ''}</div>
      </div>`;
    }).join('');
    updateSaveBtn();
    updateDraftStatus();
  }

  /* 保存按钮：编辑已有草稿时显示「更新草稿」 */
  function updateSaveBtn() {
    const btn = $('#btnSaveDraft');
    if (!btn) return;
    btn.textContent = drafts.some(d => d.id === currentDraftId) ? '更新草稿' : '保存';
  }

  /* 当前画布概况，方便对照草稿 */
  function updateDraftStatus() {
    const el = $('#draftCur');
    if (!el) return;
    const st = draftStats(state.panels);
    const cur = drafts.find(d => d.id === currentDraftId);
    el.textContent = `当前画布：${st.items} 个素材 · ${st.caps} 格描述`
      + (cur ? `　（正在编辑「${cur.name}」，保存会更新它）` : '');
  }

  /* 保存草稿：有正在编辑的草稿就原地更新它，没有才新增 */
  function saveDraft() {
    const input = $('#draftName');
    const cur = drafts.find(d => d.id === currentDraftId);
    const name = input.value.trim() || (cur ? cur.name : defaultDraftName());

    if (cur) {
      const dup = drafts.find(d => d.id !== cur.id && d.name === name);
      if (dup) { alert(`已存在同名草稿「${name}」，请换个名字`); return; }
      cur.name = name;
      cur.panels = clonePanels(state.panels);
      cur.opts = { ...state.opts };
      cur.ts = Date.now();
    } else {
      const exist = drafts.find(d => d.name === name);
      if (exist) {
        if (!confirm(`已存在同名草稿「${name}」，用当前画布覆盖它？`)) return;
        exist.panels = clonePanels(state.panels);
        exist.opts = { ...state.opts };
        exist.ts = Date.now();
        currentDraftId = exist.id;
      } else {
        if (drafts.length >= DRAFT_MAX) { alert(`草稿最多 ${DRAFT_MAX} 条，请先删除旧草稿`); return; }
        const d = { id: uid(), name, ts: Date.now(), panels: clonePanels(state.panels), opts: { ...state.opts } };
        drafts.unshift(d);
        currentDraftId = d.id;
      }
    }
    saveDrafts();
    persistCurDraft();
    input.value = name;
    renderDrafts();
    const btn = $('#btnSaveDraft');
    btn.textContent = '已保存';
    setTimeout(updateSaveBtn, 1200);
  }

  /* 载入草稿：进入「编辑这条草稿」状态，保存时更新它 */
  function loadDraft(id) {
    const d = drafts.find(x => x.id === id);
    if (!d) return;
    snapshot();                       // 载入可 ⌘Z 撤销
    state.panels = clonePanels(d.panels);
    state.opts = normalizeOpts(d.opts);
    state.sel = null;
    currentDraftId = d.id;
    const input = $('#draftName');
    if (input) input.value = d.name;
    persistCurDraft();
    renderAll(); save(); renderDrafts();
  }

  function renameDraft(id) {
    const d = drafts.find(x => x.id === id);
    if (!d) return;
    const name = prompt('草稿名称', d.name);
    if (name === null) return;
    const n = name.trim();
    if (!n) return;
    d.name = n;
    if (d.id === currentDraftId) {
      const input = $('#draftName');
      if (input) input.value = n;
    }
    saveDrafts(); renderDrafts();
  }

  function deleteDraft(id) {
    const d = drafts.find(x => x.id === id);
    if (!d) return;
    if (!confirm(`删除草稿「${d.name}」？此操作不可撤销。`)) return;
    drafts = drafts.filter(x => x.id !== id);
    if (d.id === currentDraftId) {
      currentDraftId = null;
      const input = $('#draftName');
      if (input) input.value = '';
    }
    saveDrafts(); persistCurDraft(); renderDrafts();
  }

  /* 画布内容被整体替换（新画布 / 示例 / 导入）时，脱离当前草稿，保存将新增一条 */
  function detachDraft() {
    currentDraftId = null;
    const input = $('#draftName');
    if (input) input.value = '';
    persistCurDraft();
    renderDrafts();
  }

  /* 左栏页签：素材库 / 草稿 */
  function switchTab(name) {
    $$('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
    $$('.tab-body').forEach(b => { b.hidden = b.dataset.panel !== name; });
    /* 数量与图标密度切换只对素材库有意义，草稿页签整组隐藏 */
    $('#assetHeadRight').hidden = name !== 'assets';
  }

  $('.tabs').addEventListener('click', e => {
    const t = e.target.closest('.tab');
    if (!t) return;
    switchTab(t.dataset.tab);
  });
  $('#btnSaveDraft').addEventListener('click', saveDraft);
  $('#draftName').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); saveDraft(); }
  });
  $('#draftList').addEventListener('click', e => {
    const row = e.target.closest('.draft');
    if (!row) return;
    const act = e.target.closest('[data-act]');
    if (act) {
      e.stopPropagation();
      if (act.dataset.act === 'rename') renameDraft(row.dataset.id);
      else deleteDraft(row.dataset.id);
      return;
    }
    loadDraft(row.dataset.id);
  });

  /* ---------------- 面板渲染 ---------------- */
  function buildPanels() {
    $('#comic').innerHTML = state.panels.map((p, i) => {
      const sk = sketchSVG(i);
      return `
      <div class="panel" data-panel="${i}">
        <div class="panel-art" data-panel="${i}">
          <div class="panel-no">${i + 1}</div>
          ${sk.sep}
        </div>
        <textarea class="caption" data-panel="${i}" rows="1"
          placeholder="第 ${i + 1} 格文字描述…">${escapeHtml(p.caption)}</textarea>
        ${sk.frame}
      </div>`;
    }).join('');
    applyChrome();
  }

  /* 整幅标题：显示在四格上方，未填写时不占位 */
  function applyTitle() {
    const el = $('#comicTitle');
    if (!el) return;
    const t = (state.opts.title || '').trim();
    el.textContent = t;
    el.hidden = !t;
  }

  /* 外框样式：是否显示描述 + 边框风格（直角 / 圆角 / 手绘描边） */
  function applyChrome() {
    const o = state.opts;
    $$('.panel').forEach(el => {
      el.classList.toggle('no-cap', !o.showCaption);
      el.classList.toggle('bd-round', o.border === 'round');
      el.classList.toggle('bd-rough', o.border === 'rough');
    });
    applyTitle();
  }

  /* ---------------- 手绘边框 ---------------- */
  /* 固定种子伪随机，保证每次渲染的抖动一致（不会闪） */
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  /* 生成 0..100 归一化坐标下的抖动矩形：四角 + 每边一条带法向抖动的二次曲线 */
  function roughFrame(seed) {
    const rnd = mulberry32((seed * 2654435761) >>> 0);
    const jit = a => (rnd() * 2 - 1) * a;
    const m = 3.2;
    const corners = [[m, m], [100 - m, m], [100 - m, 100 - m], [m, 100 - m]];
    const pts = corners.map(([x, y]) => [x + jit(1.3), y + jit(1.3)]);
    const segs = [];
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const len = Math.hypot(dx, dy) || 1;
      const k = jit(2.8);
      segs.push({ a, c: [mx - dy / len * k, my + dx / len * k], b });
    }
    return segs;
  }
  /* 手绘分隔线：画面与描述之间的抖动横线，归一化坐标 x 0..100、y 以 5 为中心（0..10 空间）
     x 范围与墨线内缩一致，避免伸出格外 */
  function roughLinePoints(seed, x0 = 4, x1 = 96) {
    const rnd = mulberry32((seed * 40503 + 7) >>> 0);
    const jit = a => (rnd() * 2 - 1) * a;
    const pts = [];
    const N = 6;
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      pts.push([x0 + t * (x1 - x0), 5 + jit(1.4)]);
    }
    return pts;
  }
  function roughLineD(pts) {
    let d = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i], q = pts[i - 1];
      d += ` Q${((p[0] + q[0]) / 2).toFixed(2)} ${p[1].toFixed(2)} ${p[0].toFixed(2)} ${p[1].toFixed(2)}`;
    }
    return d;
  }
  function roughD(segs) {
    const p = segs[0].a;
    let d = `M${p[0].toFixed(2)} ${p[1].toFixed(2)}`;
    for (const s of segs) d += ` Q${s.c[0].toFixed(2)} ${s.c[1].toFixed(2)} ${s.b[0].toFixed(2)} ${s.b[1].toFixed(2)}`;
    return d + ' Z';
  }
  /* 画布上的手绘边框覆盖层（默认隐藏，由 .bd-rough 打开）
     三层：纸白底在下（包整格），墨线在上（压素材），画面底边另有一条手绘分隔线 */
  function sketchSVG(seed) {
    const segs = roughFrame(seed);
    const d = roughD(segs);
    const sep = roughLineD(roughLinePoints(seed));
    return {
      frame: `<svg class="bd-paper" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d="${d}" fill="#fff"/>
      </svg>
      <svg class="bd-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d="${d}" fill="none" stroke="#222" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
        <path d="${d}" fill="none" stroke="#222" stroke-width="1.3" stroke-linecap="round" opacity=".6" vector-effect="non-scaling-stroke" transform="translate(1.1 1.4) scale(.994)"/>
      </svg>`,
      sep: `<svg class="bd-sep" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
        <path d="${sep}" fill="none" stroke="#222" stroke-width="2.4" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      </svg>`,
    };
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* 气泡箭头方向：有自定义偏移则按偏移判定，否则用 side */
  function bubbleDir(it) {
    const b = it.bubble;
    if (b.ox == null || b.oy == null) return b.side || 'top';
    if (Math.abs(b.oy) >= Math.abs(b.ox)) return b.oy < 0 ? 'top' : 'bottom';
    return b.ox < 0 ? 'left' : 'right';
  }

  /* 气泡定位：默认四向锚点；被拖动后改为自由偏移（相对素材尺寸的百分比） */
  function renderItems(pi) {
    const art = $(`.panel-art[data-panel="${pi}"]`);
    const no = art.querySelector('.panel-no');
    art.querySelectorAll('.item, .bubble').forEach(n => n.remove());
    state.panels[pi].items.forEach(it => {
      const a = ASSET_MAP[it.assetId];
      if (!a) return;
      const el = document.createElement('div');
      el.className = 'item' + (state.sel && state.sel.panel === pi && state.sel.id === it.id ? ' sel' : '');
      el.dataset.item = it.id;
      el.dataset.panel = pi;
      el.style.left = it.x + '%';
      el.style.top = it.y + '%';
      el.style.setProperty('--s', it.s);
      el.style.setProperty('--rot', (it.rot || 0) + 'deg');
      el.style.setProperty('--fx', it.flipX ? -1 : 1);
      el.style.setProperty('--fy', it.flipY ? -1 : 1);
      el.innerHTML = `<div class="art" draggable="false" title="${a.name}">${assetHTML(a)}</div>`;
      art.appendChild(el);
    });
    // 气泡是格内独立元素：宽度不受素材尺寸约束，位置按实测尺寸计算
    state.panels[pi].items.forEach(it => {
      if (!it.bubble.text) return;
      const b = document.createElement('div');
      b.className = 'bubble side-' + bubbleDir(it);
      b.dataset.bubble = it.id;
      b.dataset.panel = pi;
      b.textContent = it.bubble.text;
      art.appendChild(b);
      placeBubble(pi, it);
    });
    if (no) art.appendChild(no);
  }

  /* 把气泡摆到该在的位置：素材中心 + 偏移（偏移量以素材尺寸的百分比计） */
  function placeBubble(pi, it) {
    const panelEl = $(`.panel-art[data-panel="${pi}"]`);
    if (!panelEl) return;
    const el = panelEl.querySelector(`.bubble[data-bubble="${it.id}"]`);
    const itemEl = panelEl.querySelector(`.item[data-item="${it.id}"]`);
    const artEl = itemEl && itemEl.querySelector('.art');
    if (!el || !artEl) return;
    const pr = panelEl.getBoundingClientRect();
    // 素材尺寸用布局盒（offsetWidth），不用 getBoundingClientRect：旋转后后者是外接矩形，会让气泡偏移
    const ar = { width: artEl.offsetWidth, height: artEl.offsetHeight };
    const br = el.getBoundingClientRect();
    const c = bubbleCenterPx(it, pr, ar, br);
    // 窄屏格子变小后，贴边的气泡会被 .panel-art 的 overflow:hidden 裁掉。
    // 把中心 clamp 在格内（留 4px），保证整段文字完整可见。
    const pad = 4;
    // 底部额外留白：避免气泡贴住画面与描述的分隔线（导出侧同样处理，保持一致）
    const padBottom = 32;
    const x = Math.max(br.width / 2 + pad, Math.min(pr.width - br.width / 2 - pad, c.x));
    const y = Math.max(br.height / 2 + pad, Math.min(pr.height - br.height / 2 - padBottom, c.y));
    el.style.left = (x / pr.width * 100) + '%';
    el.style.top = (y / pr.height * 100) + '%';
  }

  /* 气泡中心在格内的像素坐标：自由定位用偏移，四向时贴素材外沿 */
  function bubbleCenterPx(it, pr, ar, br) {
    const b = it.bubble;
    const cx = it.x / 100 * pr.width, cy = it.y / 100 * pr.height;
    if (b.ox != null && b.oy != null) {
      return { x: cx + b.ox / 100 * ar.width, y: cy + b.oy / 100 * ar.height };
    }
    const side = b.side || 'top';
    if (side === 'top') return { x: cx, y: cy - ar.height / 2 - br.height / 2 - 8 };
    if (side === 'bottom') return { x: cx, y: cy + ar.height / 2 + br.height / 2 + 8 };
    if (side === 'left') return { x: cx - ar.width / 2 - br.width / 2 - 8, y: cy };
    return { x: cx + ar.width / 2 + br.width / 2 + 8, y: cy };
  }

  /* 格宽 / 素材尺寸变化后重新摆一遍所有气泡 */
  function relayoutBubbles() {
    for (let pi = 0; pi < 4; pi++) {
      state.panels[pi].items.forEach(it => { if (it.bubble.text) placeBubble(pi, it); });
    }
  }

  function renderAll() {
    buildPanels();
    for (let i = 0; i < 4; i++) renderItems(i);
    applySelection();
    renderInspector();
  }

  /* 只切换选中态，不重建 DOM（避免打断拖拽） */
  function applySelection() {
    $$('.item').forEach(el => {
      const on = state.sel && +el.dataset.panel === state.sel.panel && el.dataset.item === state.sel.id;
      el.classList.toggle('sel', !!on);
    });
  }

  /* ---------------- 选中与右栏 ---------------- */
  function selectedItem() {
    if (!state.sel) return null;
    const p = state.panels[state.sel.panel];
    return p ? p.items.find(i => i.id === state.sel.id) || null : null;
  }

  /* 整幅设置分组（标题 / 描述开关 / 边框风格），在右栏顶部常驻 */
  function globalGroup() {
    const o = state.opts;
    return `
      <div class="ins-group">
        <div class="ins-label">漫画设置</div>
        <input class="ins-text" data-f="title" placeholder="漫画标题，如「打工人的一天」" value="${escapeHtml(o.title)}">
        <div class="ins-row" style="margin-top:8px">
          <label>描述</label>
          <label class="chk"><input type="checkbox" data-f="showCaption"${o.showCaption ? ' checked' : ''}><span>显示下方描述</span></label>
        </div>
        <div class="ins-row">
          <label>边框</label>
          <select data-f="border">
            ${[['square', '直角'], ['round', '圆角'], ['rough', '手绘风格']].map(([v, t]) =>
              `<option value="${v}"${o.border === v ? ' selected' : ''}>${t}</option>`).join('')}
          </select>
        </div>
      </div>`;
  }

  function renderInspector() {
    const box = $('#inspectorBody');
    const it = selectedItem();
    const g = globalGroup();
    if (!it) {
      box.innerHTML = g + `
        <div class="ins-group">
          <div class="ins-label">当前状态</div>
          <div class="empty">
            未选中素材。<br>
            · 从左侧素材库拖到格子里<br>
            · 点格子里的素材即可编辑<br>
            · 双击气泡可直接改字
          </div>
        </div>
        <div class="ins-group">
          <div class="ins-label">快捷键</div>
          <div class="empty">
            <kbd>Del</kbd> 删除选中 · <kbd>Esc</kbd> 取消选中<br>
            <kbd>⌘</kbd>+<kbd>Z</kbd> 撤销 · <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>Z</kbd> 重做
          </div>
        </div>
        <div class="ins-group">
          <div class="ins-label">操作</div>
          <div class="btn-row">
            <button class="mini" data-act="demo">载入示例</button>
            <button class="mini" data-act="clear">清空素材</button>
          </div>
        </div>`;
      return;
    }
    const a = ASSET_MAP[it.assetId];
    box.innerHTML = g + `
      <div class="ins-group">
        <div class="ins-title">${a ? assetHTML(a) : ''}<span>${a ? a.name : it.assetId}</span></div>
        <div class="ins-label">冒泡文字</div>
        <textarea class="ins-text" data-f="bubble" rows="3" placeholder="写在素材上方的话…">${escapeHtml(it.bubble.text)}</textarea>
      </div>
      <div class="ins-group">
        <div class="ins-row">
          <label>气泡位置</label>
          <select data-f="side">
            ${['top', 'bottom', 'left', 'right'].map(s => `<option value="${s}"${it.bubble.side === s ? ' selected' : ''}>${{ top: '上方', bottom: '下方', left: '左侧', right: '右侧' }[s]}</option>`).join('')}
          </select>
        </div>
        <div class="ins-row">
          <label>大小</label>
          <input type="range" data-f="s" min="0.4" max="2" step="0.05" value="${it.s}">
          <span class="muted" id="sVal">${Math.round(it.s * 100)}%</span>
        </div>
        <div class="ins-hint">可直接拖动画布上的素材与气泡调整位置</div>
      </div>
      <div class="ins-group">
        <div class="ins-label">变换</div>
        <div class="ins-row">
          <label>旋转</label>
          <input type="range" data-f="rot" min="-180" max="180" step="1" value="${it.rot || 0}">
          <span class="muted" id="rotVal">${it.rot || 0}°</span>
        </div>
        <div class="ins-row">
          <label>镜像</label>
          <label class="chk"><input type="checkbox" data-f="flipX"${it.flipX ? ' checked' : ''}><span>水平</span></label>
          <label class="chk"><input type="checkbox" data-f="flipY"${it.flipY ? ' checked' : ''}><span>垂直</span></label>
        </div>
      </div>
      <div class="ins-group">
        <div class="ins-label">操作</div>
        <div class="btn-row">
          <button class="mini" data-act="bubble-empty">清空气泡</button>
          <button class="mini" data-act="front">置于顶层</button>
          <button class="mini" data-act="back">置于底层</button>
          <button class="mini del" data-act="delete">删除素材</button>
        </div>
      </div>`;
  }

  $('#inspectorBody').addEventListener('focusin', e => {
    const f = e.target.dataset.f;
    if (f === 'bubble' || f === 's' || f === 'rot' || f === 'title') e.target.dataset.snap = '0';
  });

  $('#inspectorBody').addEventListener('input', e => {
    const f = e.target.dataset.f;
    if (!f) return;
    // 整幅设置：标题
    if (f === 'title') {
      if (e.target.dataset.snap !== '1') { e.target.dataset.snap = '1'; snapshot(); }
      state.opts.title = e.target.value;
      applyTitle();
      save();
      return;
    }
    const it = selectedItem();
    if (!it) return;
    if ((f === 'bubble' || f === 's' || f === 'rot') && e.target.dataset.snap !== '1') {
      e.target.dataset.snap = '1';
      snapshot();
    }
    if (f === 'bubble') {
      it.bubble.text = e.target.value;
      renderItems(state.sel.panel);
      save();
    } else if (f === 's') {
      it.s = +e.target.value;
      const lbl = $('#sVal');
      if (lbl) lbl.textContent = Math.round(it.s * 100) + '%';
      renderItems(state.sel.panel);
      save();
    } else if (f === 'rot') {
      it.rot = +e.target.value;
      const lbl = $('#rotVal');
      if (lbl) lbl.textContent = it.rot + '°';
      renderItems(state.sel.panel);
      save();
    }
  });

  $('#inspectorBody').addEventListener('change', e => {
    const f = e.target.dataset.f;
    // 整幅设置：描述开关 / 边框风格
    if (f === 'showCaption') {
      snapshot();
      state.opts.showCaption = e.target.checked;
      applyChrome();
      save();
      return;
    }
    if (f === 'border') {
      snapshot();
      state.opts.border = e.target.value;
      applyChrome();
      save();
      return;
    }
    const it = selectedItem();
    if (!it) return;
    if (f === 'side') {
      snapshot();
      it.bubble.side = e.target.value;
      it.bubble.ox = null; it.bubble.oy = null;   // 回到四向吸附定位
    } else if (f === 'flipX' || f === 'flipY') {
      snapshot();
      it[f] = e.target.checked;
    } else return;
    renderItems(state.sel.panel);
    save();
  });

  $('#inspectorBody').addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const it = selectedItem();
    if (act === 'demo') { loadDemo(); return; }
    if (act === 'clear') { clearAssets(); return; }
    if (!it) return;
    snapshot();
    const p = state.panels[state.sel.panel];
    if (act === 'delete') {
      p.items = p.items.filter(x => x.id !== it.id);
      state.sel = null;
    } else if (act === 'bubble-empty') {
      it.bubble.text = '';
    } else if (act === 'front' || act === 'back') {
      p.items = p.items.filter(x => x.id !== it.id);
      if (act === 'front') p.items.push(it); else p.items.unshift(it);
    }
    renderAll();
    save();
  });

  /* ---------------- 拖放：素材进格（HTML5 DnD，仅素材库→格子） ---------------- */
  const comic = $('#comic');

  comic.addEventListener('dragover', e => {
    const panel = e.target.closest('.panel-art');
    if (!panel) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    panel.classList.add('drop-hover');
  });

  comic.addEventListener('dragleave', e => {
    const panel = e.target.closest('.panel-art');
    if (panel && !panel.contains(e.relatedTarget)) panel.classList.remove('drop-hover');
  });

  comic.addEventListener('drop', e => {
    const panel = e.target.closest('.panel-art');
    if (!panel) return;
    e.preventDefault();
    panel.classList.remove('drop-hover');
    let data;
    try { data = JSON.parse(e.dataTransfer.getData('text/plain')); } catch { return; }
    if (!data || data.kind !== 'new') return;

    const pi = +panel.dataset.panel;
    const rect = panel.getBoundingClientRect();
    const x = clamp((e.clientX - rect.left) / rect.width * 100, 0, 100);
    const y = clamp((e.clientY - rect.top) / rect.height * 100, 0, 100);

    snapshot();
    const item = { id: uid(), assetId: data.assetId, x, y, s: 1, rot: 0, flipX: false, flipY: false, bubble: { text: '', side: 'top' } };
    state.panels[pi].items.push(item);
    state.sel = { panel: pi, id: item.id };
    renderAll();
    save();
  });

  /* ---------------- 指针拖拽：素材移动 / 气泡定位 ---------------- */
  let drag = null;

  comic.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    if (e.target.closest('textarea')) return;          // 气泡就地编辑中，不触发拖拽
    const bubbleEl = e.target.closest('.bubble');
    const itemEl = e.target.closest('.item');
    if (bubbleEl) { startDrag(e, 'bubble', bubbleEl); return; }
    if (itemEl) { startDrag(e, 'item', itemEl); return; }
    const panel = e.target.closest('.panel-art');
    if (panel) {
      state.sel = null;
      applySelection();
      renderInspector();
    }
  });

  function startDrag(e, kind, el) {
    const panelEl = el.closest('.panel-art');
    if (!panelEl) return;
    const pi = +panelEl.dataset.panel;
    const id = kind === 'item' ? el.dataset.item : el.dataset.bubble;
    const it = state.panels[pi].items.find(x => x.id === id);
    if (!it) return;
    const itemEl = kind === 'item' ? el : panelEl.querySelector(`.item[data-item="${id}"]`);
    const artEl = itemEl && itemEl.querySelector('.art');
    if (!artEl) return;

    state.sel = { panel: pi, id };
    applySelection();
    renderInspector();

    // 偏移基准：素材拖拽用素材中心，气泡拖拽用气泡自身中心（保证不跳位）
    const base = kind === 'item' ? artEl : el;
    const br = base.getBoundingClientRect();
    drag = {
      kind, el, pi, id, it, panelEl, artEl,
      bubbleEl: kind === 'bubble' ? el : panelEl.querySelector(`.bubble[data-bubble="${id}"]`),
      moved: false,
      before: JSON.stringify({ panels: state.panels, opts: state.opts }),   // 拖拽前的状态，结束时才入栈
      offX: e.clientX - (br.left + br.width / 2),
      offY: e.clientY - (br.top + br.height / 2),
      startX: e.clientX, startY: e.clientY,
    };
    window.addEventListener('pointermove', onDragMove, { passive: false });
    window.addEventListener('pointerup', onDragUp);
    window.addEventListener('pointercancel', onDragUp);
  }

  function onDragMove(e) {
    if (!drag) return;
    if (!drag.moved) {
      if (Math.abs(e.clientX - drag.startX) < 3 && Math.abs(e.clientY - drag.startY) < 3) return;
      drag.moved = true;
      document.body.classList.add('is-dragging');
    }
    e.preventDefault();
    if (drag.kind === 'item') moveItem(e); else moveBubble(e);
  }

  function onDragUp() {
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragUp);
    window.removeEventListener('pointercancel', onDragUp);
    document.body.classList.remove('is-dragging');
    if (drag && drag.moved) {
      history.push(drag.before);
      if (history.length > 60) history.shift();
      redoStack.length = 0;
      save();
    }
    drag = null;
  }

  /* 指针下方所在的格子：命中元素往上找最近的 .panel-art */
  function panelAtPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el !== document.body) {
      if (el.classList && el.classList.contains('panel-art')) return el;
      el = el.parentElement;
    }
    return null;
  }

  /* 素材移动：可跨格，落点按指针相对素材中心的偏移 */
  function moveItem(e) {
    const panelEl = panelAtPoint(e.clientX, e.clientY) || drag.panelEl;
    const newPi = +panelEl.dataset.panel;

    if (newPi !== drag.pi) {                    // 跨格：搬运 DOM 与状态
      const from = state.panels[drag.pi];
      const idx = from.items.findIndex(x => x.id === drag.id);
      const [item] = from.items.splice(idx, 1);
      state.panels[newPi].items.push(item);
      panelEl.appendChild(drag.el);
      drag.el.dataset.panel = newPi;
      if (drag.bubbleEl) {                      // 气泡是格内独立元素，一并搬运
        panelEl.appendChild(drag.bubbleEl);
        drag.bubbleEl.dataset.panel = newPi;
      }
      drag.pi = newPi; drag.it = item; drag.panelEl = panelEl;
      state.sel = { panel: newPi, id: drag.id };
      applySelection();
      renderInspector();
    }

    const rect = panelEl.getBoundingClientRect();
    const x = clamp(((e.clientX - drag.offX) - rect.left) / rect.width * 100, 0, 100);
    const y = clamp(((e.clientY - drag.offY) - rect.top) / rect.height * 100, 0, 100);
    drag.it.x = x; drag.it.y = y;
    drag.el.style.left = x + '%';
    drag.el.style.top = y + '%';
    if (drag.bubbleEl) placeBubble(drag.pi, drag.it);   // 气泡跟着素材走
  }

  /* 气泡定位：自由摆放，偏移量以素材尺寸的百分比保存 */
  function moveBubble(e) {
    const it = drag.it;
    const pr = drag.panelEl.getBoundingClientRect();
    const ar = drag.artEl.getBoundingClientRect();
    const br = drag.el.getBoundingClientRect();
    // 气泡中心跟随指针，并限制在格内
    const minX = pr.left + br.width / 2, maxX = pr.left + pr.width - br.width / 2;
    const minY = pr.top + br.height / 2, maxY = pr.top + pr.height - br.height / 2;
    const cx = clamp(e.clientX - drag.offX, minX, Math.max(minX, maxX));
    const cy = clamp(e.clientY - drag.offY, minY, Math.max(minY, maxY));
    // 换算成相对素材中心的偏移（素材尺寸的百分比）
    it.bubble.ox = (cx - (ar.left + ar.width / 2)) / ar.width * 100;
    it.bubble.oy = (cy - (ar.top + ar.height / 2)) / ar.height * 100;
    it.bubble.side = bubbleDir(it);              // 箭头方向跟随新位置
    drag.el.className = 'bubble side-' + it.bubble.side;
    placeBubble(drag.pi, it);
    const sel = $('#inspectorBody select[data-f="side"]');
    if (sel) sel.value = it.bubble.side;
  }

  /* ---------------- 气泡内联编辑（双击） ---------------- */
  comic.addEventListener('dblclick', e => {
    const bubble = e.target.closest('.bubble');
    if (!bubble) return;
    e.preventDefault();
    const pi = +bubble.dataset.panel;
    const id = bubble.dataset.bubble;
    const it = selectedItemOf(pi, id);
    if (!it) return;
    const ta = document.createElement('textarea');
    ta.value = it.bubble.text;
    bubble.textContent = '';
    bubble.appendChild(ta);
    ta.focus(); ta.select();
    const commit = () => {
      if (ta.dataset.done) return;
      ta.dataset.done = '1';
      const val = ta.value.trim();
      if (val !== it.bubble.text) {        // 文字没变就不产生快照
        snapshot();
        it.bubble.text = val;
      }
      renderItems(pi);
      renderInspector();
      save();
    };
    ta.addEventListener('blur', commit);
    ta.addEventListener('keydown', ev => {
      ev.stopPropagation();
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); ta.blur(); }
      if (ev.key === 'Escape') { ta.value = it.bubble.text; ta.blur(); }
    });
  });

  function selectedItemOf(pi, id) {
    const p = state.panels[pi];
    return p ? p.items.find(i => i.id === id) : null;
  }

  /* ---------------- 文字描述 ---------------- */
  comic.addEventListener('focusin', e => {
    const ta = e.target.closest('.caption');
    if (ta) ta.dataset.snap = '0';          // 本轮尚未产生快照
  });
  comic.addEventListener('input', e => {
    const ta = e.target.closest('.caption');
    if (!ta) return;
    if (ta.dataset.snap !== '1') {           // 只在真正改动时快照一次
      ta.dataset.snap = '1';
      snapshot();
    }
    state.panels[+ta.dataset.panel].caption = ta.value;
    save();
  });

  /* ---------------- 键盘 ---------------- */
  document.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA)$/.test(e.target.tagName) || e.target.isContentEditable;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
      return;
    }
    if (typing) return;
    if (e.key === 'Escape') { state.sel = null; renderAll(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && state.sel) {
      e.preventDefault();
      snapshot();
      const p = state.panels[state.sel.panel];
      p.items = p.items.filter(x => x.id !== state.sel.id);
      state.sel = null;
      renderAll(); save();
    }
  });

  /* ---------------- 顶栏动作 ---------------- */
  $('#btnClear').addEventListener('click', clearAssets);
  $('#btnNew').addEventListener('click', newCanvas);
  $('#btnDemo').addEventListener('click', loadDemo);
  $('#btnExportJson').addEventListener('click', () => {
    download('comic.json', JSON.stringify({ panels: state.panels, opts: state.opts }, null, 2), 'application/json');
  });
  $('#btnImportJson').addEventListener('click', () => $('#fileJson').click());
  $('#fileJson').addEventListener('change', e => {
    const f = e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!Array.isArray(data.panels) || data.panels.length !== 4) throw new Error('格式不对');
        snapshot();
        state.panels = data.panels.map(p => ({
          caption: p.caption || '',
          items: (p.items || []).map(it => ({
            id: it.id || uid(), assetId: it.assetId,
            x: +it.x || 50, y: +it.y || 50, s: +it.s || 1,
            rot: +it.rot || 0, flipX: !!it.flipX, flipY: !!it.flipY,
            bubble: {
              text: (it.bubble && it.bubble.text) || '',
              side: (it.bubble && it.bubble.side) || 'top',
              ox: (it.bubble && typeof it.bubble.ox === 'number') ? it.bubble.ox : null,
              oy: (it.bubble && typeof it.bubble.oy === 'number') ? it.bubble.oy : null,
            },
          })),
        }));
        state.opts = normalizeOpts(data.opts);
        state.sel = null;
        detachDraft();
        renderAll(); save();
      } catch (err) { alert('导入失败：' + err.message); }
    };
    reader.readAsText(f);
    e.target.value = '';
  });
  $('#btnExportPng').addEventListener('click', exportPNG);

  function download(name, content, type) {
    const blob = new Blob([content], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /* 新建画布：清空四格内容与描述，回到空白画布（整幅设置保留） */
  function newCanvas() {
    const hasContent = state.panels.some(p => p.items.length || p.caption.trim());
    if (hasContent && !confirm('新建画布会清空当前四格内容与文字描述，确定继续？\n（可用 ⌘Z 撤销）')) return;
    snapshot();
    state.panels = Array.from({ length: 4 }, () => ({ items: [], caption: '' }));
    state.sel = null;
    detachDraft();
    renderAll(); save();
    const first = document.querySelector('.caption[data-panel="0"]');
    if (first) first.focus();
  }

  /* 清空素材：只删素材，保留每格的文字描述 */
  function clearAssets() {
    if (!state.panels.some(p => p.items.length)) return;
    snapshot();
    state.panels.forEach(p => { p.items = []; });
    state.sel = null;
    detachDraft();
    renderAll(); save();
  }
  /* ---------------- 示例 ---------------- */
  function loadDemo() {
    snapshot();
    const mk = (assetId, x, y, s, text, side) => ({
      id: uid(), assetId, x, y, s: s || 1, rot: 0, flipX: false, flipY: false,
      bubble: { text: text || '', side: side || 'top' },
    });
    state.panels = [
      { caption: '早上 9:00，截稿日。', items: [mk('house', 18, 40, .9), mk('boy', 62, 55, 1.1, '今天一定要画完！')] },
      { caption: '打开文档，白纸黑字。', items: [mk('office', 55, 55, 1.2), mk('cloud', 20, 25, .8), mk('boy', 25, 62, 1, '灵感呢？！', 'bottom')] },
      { caption: 'AI 机器人登场。', items: [mk('robot', 68, 45, 1.2, '交给 AI 吧，我来！'), mk('star', 25, 25, .7), mk('boy', 24, 65, 1, '真的假的？', 'bottom')] },
      { caption: '十秒后，稿件完成。', items: [mk('boom', 55, 45, 1.1), mk('heart', 22, 25, .8), mk('boy', 24, 70, 1, '太棒了！', 'bottom')] },
    ];
    state.sel = null;
    renderAll(); save();
  }

  /* ---------------- 导出 PNG ---------------- */
  function svgToImage(svg) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }
  function loadImg(src) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => rej(new Error('素材加载失败: ' + src));
      img.src = src;
    });
  }
  function wrap(ctx, text, maxW) {
    const out = [];
    String(text).split('\n').forEach(para => {
      let line = '';
      for (const ch of para) {
        if (ctx.measureText(line + ch).width > maxW && line) { out.push(line); line = ch; }
        else line += ch;
      }
      out.push(line);
    });
    return out;
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
    else {
      ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    }
  }

  /* 导出用的手绘描边路径：与画布 roughFrame 同一套几何，按导出尺寸换算 */
  function sketchPath(ctx, x, y, w, h, seed) {
    const segs = roughFrame(seed);
    const sx = w / 100, sy = h / 100;
    ctx.beginPath();
    ctx.moveTo(x + segs[0].a[0] * sx, y + segs[0].a[1] * sy);
    for (const s of segs) {
      ctx.quadraticCurveTo(x + s.c[0] * sx, y + s.c[1] * sy, x + s.b[0] * sx, y + s.b[1] * sy);
    }
    ctx.closePath();
  }

  async function exportPNG() {
    const btn = $('#btnExportPng');
    btn.disabled = true; btn.textContent = '导出中…';
    try {
      const PW = 600, PH = 450, GAP = 14, M = 14, S = 2;
      const o = state.opts;
      const CAP = o.showCaption ? 44 : 0;            // 描述区高度（单行）：整幅统一
      const title = (o.title || '').trim();
      const TH = title ? 72 : 0;                    // 标题区高度
      const W = PW * 2 + GAP + M * 2, H = TH + (PH + CAP) * 2 + GAP + M * 2;
      const cv = document.createElement('canvas');
      cv.width = W * S; cv.height = H * S;
      const ctx = cv.getContext('2d');
      ctx.scale(S, S);
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);

      // 标题
      if (title) {
        ctx.fillStyle = '#1f2430';
        ctx.font = '700 30px -apple-system, "PingFang SC", sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(title, W / 2, M + TH / 2 - 6);
        ctx.textAlign = 'left';
      }

      const K = PW / (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--panel-w')) || 420);
      const artBase = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--art-base')) || 88;
      for (let pi = 0; pi < 4; pi++) {
        const col = pi % 2, row = (pi / 2) | 0;
        const ox = M + col * (PW + GAP), oy = M + TH + row * (PH + CAP + GAP);
        const p = state.panels[pi];
        const rough = o.border === 'rough';

        // 画面底色（手绘风格先铺白卡，描边留到最后画，避免被素材盖住）
        ctx.fillStyle = '#fff'; ctx.fillRect(ox, oy, PW, PH);
        if (rough) sketchPath(ctx, ox, oy, PW, PH + CAP, pi), ctx.fillStyle = '#fff', ctx.fill();

        // 序号：页面由 .panel-no 渲染，导出是纯 Canvas 重绘，需单独补画
        // 位置对齐 CSS：普通 6px / 圆角 12px（避开弧线）/ 手绘 7% 9%
        // 按设计格宽 420 缩放，不能用 K（=PW/--panel-w）：单列下 --panel-w 虚高会让序号偏内。
        const noK = PW / 420;
        const noInset = (o.border === 'round' ? 12 : 6) * noK;
        ctx.fillStyle = '#737b8a';
        ctx.font = '18px -apple-system, "PingFang SC", sans-serif';
        ctx.textBaseline = 'top'; ctx.textAlign = 'left';
        ctx.fillText(String(pi + 1), rough ? ox + PW * 0.07 : ox + noInset,
                     rough ? oy + PH * 0.09 : oy + noInset);

        // 素材
        for (const it of p.items) {
          const a = ASSET_MAP[it.assetId];
          if (!a) continue;
          const img = a.img ? await loadImg(a.img) : await svgToImage(a.svg);
          const size = artBase * it.s * K;
          const cx = ox + (it.x / 100) * PW, cy = oy + (it.y / 100) * PH;
          // 位图素材按原比例内接（SVG 统一是正方形，直接铺满）
          const ratio = (img.width || 1) / (img.height || 1);
          const dw = ratio >= 1 ? size : size * ratio;
          const dh = ratio >= 1 ? size / ratio : size;
          // 变换顺序与画布 CSS 一致：rotate → scaleX/scaleY（矩阵 R·S）
          ctx.save();
          ctx.translate(cx, cy);
          if (it.rot) ctx.rotate(it.rot * Math.PI / 180);
          if (it.flipX) ctx.scale(-1, 1);
          if (it.flipY) ctx.scale(1, -1);
          ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
          ctx.restore();
        }

        // 气泡
        ctx.font = '600 15px -apple-system, "PingFang SC", sans-serif';
        ctx.textBaseline = 'top';
        for (const it of p.items) {
          if (!it.bubble.text) continue;
          const size = artBase * it.s * K;
          const cx = ox + (it.x / 100) * PW, cy = oy + (it.y / 100) * PH;
          const lines = wrap(ctx, it.bubble.text, 170);
          const tw = Math.max(...lines.map(l => ctx.measureText(l).width));
          const bw = tw + 20, bh = lines.length * 21 + 12;
          const b = it.bubble;
          let bx, by;
          if (b.ox != null && b.oy != null) {
            // 自由定位：偏移量是素材尺寸的百分比，导出时按素材实际尺寸换算
            bx = cx + (b.ox / 100) * size - bw / 2;
            by = cy + (b.oy / 100) * size - bh / 2;
          } else {
            const side = b.side || 'top';
            if (side === 'bottom') { bx = cx - bw / 2; by = cy + size / 2 + 10; }
            else if (side === 'left') { bx = cx - size / 2 - bw - 10; by = cy - bh / 2; }
            else if (side === 'right') { bx = cx + size / 2 + 10; by = cy - bh / 2; }
            else { bx = cx - bw / 2; by = cy - size / 2 - bh - 10; }
          }
          bx = clamp(bx, ox + 4, ox + PW - bw - 4);
          // 底部多留 12px：气泡贴着画面/描述分隔线不好看（页面侧同样留白，保持一致）
          by = clamp(by, oy + 4, oy + PH - bh - 28);
          ctx.fillStyle = '#fff'; ctx.strokeStyle = '#222'; ctx.lineWidth = 2.5;
          roundRect(ctx, bx, by, bw, bh, 12); ctx.fill(); ctx.stroke();
          ctx.fillStyle = '#111';
          lines.forEach((l, i) => ctx.fillText(l, bx + 10, by + 7 + i * 21));
        }

        // 文字描述（整幅统一开关）
        if (o.showCaption) {
          const cy0 = oy + PH;
          if (!rough) { ctx.fillStyle = '#fbfbfc'; ctx.fillRect(ox, cy0, PW, CAP); }
          ctx.fillStyle = '#1f2430'; ctx.font = '15px -apple-system, "PingFang SC", sans-serif';
          // 手绘边框内缩约 3%，文字起始位置要让开墨线
          const pad = rough ? 28 : 12;
          const capLines = wrap(ctx, p.caption || '', PW - pad * 2);
          capLines.slice(0, 1).forEach((l, i) => ctx.fillText(l, ox + pad, cy0 + 9 + i * 21));
        }

        // 外框：手绘描边 / 圆角 / 直角，统一在内容之后画，避免被素材盖住
        ctx.strokeStyle = '#222'; ctx.lineWidth = 3;
        if (rough) {
          sketchPath(ctx, ox, oy, PW, PH + CAP, pi); ctx.stroke();
        } else if (o.border === 'round') {
          roundRect(ctx, ox + 1.5, oy + 1.5, PW - 3, PH + CAP - 3, 18 * K); ctx.stroke();
        } else {
          ctx.strokeRect(ox + 1.5, oy + 1.5, PW - 3, PH + CAP - 3);
        }
        // 画面与描述之间的分隔线
        if (o.showCaption) {
          ctx.strokeStyle = '#222'; ctx.lineWidth = 3;
          if (rough) {
            const pts = roughLinePoints(pi);
            ctx.beginPath();
            pts.forEach((pt, i) => {
              const px = ox + pt[0] / 100 * PW;
              const py = oy + PH + (pt[1] - 5) * 0.8;   // 以画面底边为中心，上下抖动约 ±1px
              i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
            });
            ctx.stroke();
          } else {
            ctx.beginPath(); ctx.moveTo(ox, oy + PH); ctx.lineTo(ox + PW, oy + PH); ctx.stroke();
          }
        }
      }

      try {
        cv.toBlob(blob => {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'comic.png';
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        });
      } catch (err) {
        alert('PNG 导出失败：位图素材污染了画布。请通过本地 HTTP 服务打开（python3 -m http.server 8788），不要直接双击 index.html。');
      }
    } finally {
      btn.disabled = false; btn.textContent = '导出 PNG';
    }
  }

  /* ---------------- 自适应缩放：四格等比缩放，永不产生滚动条 ---------------- */
  const MAX_PANEL = 560, MIN_PANEL = 170;
  let lastPanelW = 0;
  function fitComic() {
    const stage = $('.stage');
    if (!stage) return;
    const cs = getComputedStyle(stage);
    const availW = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);

    const gap = 16, CAP = 36, BORDER = 4;
    // 高度反推宽度：2*(artH+60)+gap <= availH，artH = (w-4)*0.75
    const artH = (availH - gap) / 2 - CAP - BORDER;
    const wFromH = artH / 0.75 + BORDER;
    const wFromW = (availW - gap) / 2;
    const w = Math.max(MIN_PANEL, Math.min(MAX_PANEL, Math.floor(Math.min(wFromW, wFromH))));
    if (w === lastPanelW) return;
    lastPanelW = w;
    document.documentElement.style.setProperty('--panel-w', w + 'px');
    relayoutBubbles();
  }
  // 素材基准尺寸跟随实际渲染出的格宽（窄屏 fluid 布局下同样准确）
  const artRO = new ResizeObserver(entries => {
    const w = entries[0].contentRect.width;
    if (w > 0) {
      document.documentElement.style.setProperty('--art-base', Math.round(w * 0.21) + 'px');
      relayoutBubbles();
    }
  });
  window.addEventListener('resize', fitComic);

  /* ---------------- 素材上传 / 退出登录 ---------------- */
  $('#btnUpload').addEventListener('click', () => $('#fileAsset').click());
  $('#fileAsset').addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) { alert('图片不能超过 4MB'); return; }
    const name = file.name.replace(/\.[^.]+$/, '').slice(0, 30) || '新素材';
    const dataUrl = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = rej;
      fr.readAsDataURL(file);
    });
    const cat = prompt('这个素材归到哪一类？', '道具');
    if (cat === null) return;
    try {
      await API.uploadAsset(name, cat, dataUrl);
      const r = await API.getAssets();
      setAssets(r.assets || []);
      renderPalette();
    } catch (err) {
      alert('上传失败：' + err.message);
    }
  });
  $('#btnLogout').addEventListener('click', async () => {
    /* 服务端会删掉会话并通过 Set-Cookie 清掉浏览器里的 cookie，
       前端没有任何本地凭据需要清理 */
    try { await API.logout(); } catch { /* 忽略 */ }
    location.reload();
  });

  /* ---------------- 启动（登录完成后才进工作台） ---------------- */
  async function boot() {
    try {
      const r = await API.getAssets();
      setAssets(r.assets || []);
    } catch (e) {
      console.warn('[assets] 读取失败：' + e.message);
    }
    renderPalette();
    applyIconMode();
    if (!await load()) loadDemo();
    await loadDrafts();
    renderAll();
    renderDrafts();
    fitComic();
    const firstPanel = document.querySelector('.panel');
    if (firstPanel) artRO.observe(firstPanel);
    const who = document.getElementById('whoami');
    if (who && API.user) who.textContent = API.user.username;
  }
  document.addEventListener('comic:ready', boot);
  window.__comic = { state, renderAll, save, fitComic, boot };
})();
