/* 四格漫画工作台 —— 主逻辑（零依赖，原生 DOM） */
(() => {
  'use strict';

  const LS_KEY = 'comic-studio-v1';
  const uid = () => Math.random().toString(36).slice(2, 9);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  /* ---------------- 状态 ---------------- */
  const state = {
    panels: Array.from({ length: 4 }, () => ({ items: [], caption: '' })),
    sel: null,                 // { panel, id }
  };
  const history = [];
  const redoStack = [];

  /* ---------------- 持久化 ---------------- */
  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      localStorage.setItem(LS_KEY, JSON.stringify({ panels: state.panels }));
    }, 250);
  }
  function load() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (!Array.isArray(data.panels) || data.panels.length !== 4) return false;
      state.panels = data.panels.map(p => ({
        caption: p.caption || '',
        items: (p.items || []).map(it => ({
          id: it.id || uid(),
          assetId: it.assetId,
          x: +it.x || 50, y: +it.y || 50, s: +it.s || 1,
          bubble: { text: (it.bubble && it.bubble.text) || '', side: (it.bubble && it.bubble.side) || 'top' },
        })),
      }));
      return true;
    } catch { return false; }
  }

  /* ---------------- 撤销 / 重做 ---------------- */
  function snapshot() {
    history.push(JSON.stringify(state.panels));
    if (history.length > 60) history.shift();
    redoStack.length = 0;
  }
  function undo() {
    if (!history.length) return;
    redoStack.push(JSON.stringify(state.panels));
    state.panels = JSON.parse(history.pop());
    state.sel = null;
    renderAll();
  }
  function redo() {
    if (!redoStack.length) return;
    history.push(JSON.stringify(state.panels));
    state.panels = JSON.parse(redoStack.pop());
    state.sel = null;
    renderAll();
  }

  /* ---------------- 素材库 ---------------- */
  let curCat = '全部';
  function renderPalette() {
    const cats = ['全部', ...new Set(ASSETS.map(a => a.cat))];
    $('#cats').innerHTML = cats.map(c =>
      `<div class="cat${c === curCat ? ' on' : ''}" data-cat="${c}">${c}</div>`).join('');
    $('#assetCount').textContent = `${ASSETS.length} 个`;

    const list = curCat === '全部' ? ASSETS : ASSETS.filter(a => a.cat === curCat);
    $('#paletteGrid').innerHTML = list.map(a => `
      <div class="asset" draggable="true" data-asset="${a.id}" title="${a.name}">
        ${a.svg}<span>${a.name}</span>
      </div>`).join('');
  }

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

  /* ---------------- 面板渲染 ---------------- */
  function buildPanels() {
    $('#comic').innerHTML = state.panels.map((p, i) => `
      <div class="panel" data-panel="${i}">
        <div class="panel-art" data-panel="${i}">
          <div class="panel-no">${i + 1}</div>
        </div>
        <textarea class="caption" data-panel="${i}" rows="2"
          placeholder="第 ${i + 1} 格文字描述…">${escapeHtml(p.caption)}</textarea>
      </div>`).join('');
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderItems(pi) {
    const art = $(`.panel-art[data-panel="${pi}"]`);
    const no = art.querySelector('.panel-no');
    art.querySelectorAll('.item').forEach(n => n.remove());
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
      el.innerHTML = `
        <div class="art" draggable="true" title="${a.name}">${a.svg}</div>
        ${it.bubble.text ? `<div class="bubble side-${it.bubble.side}" data-bubble="${it.id}">${escapeHtml(it.bubble.text)}</div>` : ''}`;
      art.appendChild(el);
    });
    if (no) art.appendChild(no);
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

  function renderInspector() {
    const box = $('#inspectorBody');
    const it = selectedItem();
    if (!it) {
      box.innerHTML = `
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
    box.innerHTML = `
      <div class="ins-group">
        <div class="ins-title">${a ? a.svg : ''}<span>${a ? a.name : it.assetId}</span></div>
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
    if (f === 'bubble' || f === 's') e.target.dataset.snap = '0';
  });

  $('#inspectorBody').addEventListener('input', e => {
    const f = e.target.dataset.f;
    const it = selectedItem();
    if (!f || !it) return;
    if ((f === 'bubble' || f === 's') && e.target.dataset.snap !== '1') {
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
    }
  });

  $('#inspectorBody').addEventListener('change', e => {
    if (e.target.dataset.f !== 'side') return;
    const it = selectedItem();
    if (!it) return;
    snapshot();
    it.bubble.side = e.target.value;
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

  /* ---------------- 拖放：素材进格 / 格内移动 ---------------- */
  const comic = $('#comic');

  comic.addEventListener('dragstart', e => {
    const art = e.target.closest('.art');
    if (!art) return;
    const item = art.closest('.item');
    e.dataTransfer.setData('text/plain', JSON.stringify({ kind: 'move', panel: +item.dataset.panel, id: item.dataset.item }));
    e.dataTransfer.effectAllowed = 'move';
  });

  comic.addEventListener('dragover', e => {
    const panel = e.target.closest('.panel-art');
    if (!panel) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = e.dataTransfer.types.includes('text/plain') ? 'copy' : 'none';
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
    if (!data) return;

    const pi = +panel.dataset.panel;
    const rect = panel.getBoundingClientRect();
    const x = clamp((e.clientX - rect.left) / rect.width * 100, 0, 100);
    const y = clamp((e.clientY - rect.top) / rect.height * 100, 0, 100);

    snapshot();
    if (data.kind === 'new') {
      const item = { id: uid(), assetId: data.assetId, x, y, s: 1, bubble: { text: '', side: 'top' } };
      state.panels[pi].items.push(item);
      state.sel = { panel: pi, id: item.id };
    } else if (data.kind === 'move') {
      const from = state.panels[data.panel];
      const idx = from.items.findIndex(i => i.id === data.id);
      if (idx < 0) return;
      const [item] = from.items.splice(idx, 1);
      item.x = x; item.y = y;
      state.panels[pi].items.push(item);
      state.sel = { panel: pi, id: item.id };
    }
    renderAll();
    save();
  });

  /* ---------------- 点选 / 气泡内联编辑 ---------------- */
  comic.addEventListener('mousedown', e => {
    const bubble = e.target.closest('.bubble');
    const item = e.target.closest('.item');
    if (bubble) { e.stopPropagation(); return; }          // 点气泡不触发选中变化
    if (item) {
      const pi = +item.dataset.panel;
      state.sel = { panel: pi, id: item.dataset.item };
      applySelection();                                     // 不能重绘，否则会打断正在进行的拖拽
      renderInspector();
      return;
    }
    const panel = e.target.closest('.panel-art');
    if (panel) {
      state.sel = null;
      applySelection();
      renderInspector();
    }
  });

  comic.addEventListener('dblclick', e => {
    const bubble = e.target.closest('.bubble');
    if (!bubble) return;
    e.preventDefault();
    const item = bubble.closest('.item');
    const it = selectedItemOf(+item.dataset.panel, item.dataset.item);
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
      renderItems(+item.dataset.panel);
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
    download('comic.json', JSON.stringify({ panels: state.panels }, null, 2), 'application/json');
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
            bubble: { text: (it.bubble && it.bubble.text) || '', side: (it.bubble && it.bubble.side) || 'top' },
          })),
        }));
        state.sel = null;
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

  /* 新建画布：清空四格内容与描述，回到空白画布 */
  function newCanvas() {
    const hasContent = state.panels.some(p => p.items.length || p.caption.trim());
    if (hasContent && !confirm('新建画布会清空当前四格内容与文字描述，确定继续？\n（可用 ⌘Z 撤销）')) return;
    snapshot();
    state.panels = Array.from({ length: 4 }, () => ({ items: [], caption: '' }));
    state.sel = null;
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
    renderAll(); save();
  }
  /* ---------------- 示例 ---------------- */
  function loadDemo() {
    snapshot();
    const mk = (assetId, x, y, s, text, side) => ({
      id: uid(), assetId, x, y, s: s || 1, bubble: { text: text || '', side: side || 'top' },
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

  async function exportPNG() {
    const btn = $('#btnExportPng');
    btn.disabled = true; btn.textContent = '导出中…';
    try {
      const PW = 600, PH = 450, CAP = 60, GAP = 14, M = 14, S = 2;
      const W = PW * 2 + GAP + M * 2, H = (PH + CAP) * 2 + GAP + M * 2;
      const cv = document.createElement('canvas');
      cv.width = W * S; cv.height = H * S;
      const ctx = cv.getContext('2d');
      ctx.scale(S, S);
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);

      const K = PW / (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--panel-w')) || 420);
      const artBase = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--art-base')) || 88;
      for (let pi = 0; pi < 4; pi++) {
        const col = pi % 2, row = (pi / 2) | 0;
        const ox = M + col * (PW + GAP), oy = M + row * (PH + CAP + GAP);
        const p = state.panels[pi];

        // 画面
        ctx.fillStyle = '#fff'; ctx.fillRect(ox, oy, PW, PH);
        ctx.strokeStyle = '#222'; ctx.lineWidth = 3;
        ctx.strokeRect(ox + 1.5, oy + 1.5, PW - 3, PH - 3);

        // 素材
        for (const it of p.items) {
          const a = ASSET_MAP[it.assetId];
          if (!a) continue;
          const img = await svgToImage(a.svg);
          const size = artBase * it.s * K;
          const cx = ox + (it.x / 100) * PW, cy = oy + (it.y / 100) * PH;
          ctx.drawImage(img, cx - size / 2, cy - size / 2, size, size);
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
          let bx, by;
          if (it.bubble.side === 'bottom') { bx = cx - bw / 2; by = cy + size / 2 + 10; }
          else if (it.bubble.side === 'left') { bx = cx - size / 2 - bw - 10; by = cy - bh / 2; }
          else if (it.bubble.side === 'right') { bx = cx + size / 2 + 10; by = cy - bh / 2; }
          else { bx = cx - bw / 2; by = cy - size / 2 - bh - 10; }
          bx = clamp(bx, ox + 4, ox + PW - bw - 4);
          by = clamp(by, oy + 4, oy + PH - bh - 4);
          ctx.fillStyle = '#fff'; ctx.strokeStyle = '#222'; ctx.lineWidth = 2.5;
          roundRect(ctx, bx, by, bw, bh, 12); ctx.fill(); ctx.stroke();
          ctx.fillStyle = '#111';
          lines.forEach((l, i) => ctx.fillText(l, bx + 10, by + 7 + i * 21));
        }

        // 文字描述
        const cy0 = oy + PH;
        ctx.fillStyle = '#fbfbfc'; ctx.fillRect(ox, cy0, PW, CAP);
        ctx.strokeStyle = '#222'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(ox, cy0); ctx.lineTo(ox + PW, cy0); ctx.stroke();
        ctx.strokeRect(ox + 1.5, oy + 1.5, PW - 3, PH + CAP - 3);
        ctx.fillStyle = '#1f2430'; ctx.font = '15px -apple-system, "PingFang SC", sans-serif';
        const capLines = wrap(ctx, p.caption || '', PW - 24);
        capLines.slice(0, 3).forEach((l, i) => ctx.fillText(l, ox + 12, cy0 + 10 + i * 21));
      }

      cv.toBlob(blob => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'comic.png';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      });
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

    const gap = 16, CAP = 56, BORDER = 4;
    // 高度反推宽度：2*(artH+60)+gap <= availH，artH = (w-4)*0.75
    const artH = (availH - gap) / 2 - CAP - BORDER;
    const wFromH = artH / 0.75 + BORDER;
    const wFromW = (availW - gap) / 2;
    const w = Math.max(MIN_PANEL, Math.min(MAX_PANEL, Math.floor(Math.min(wFromW, wFromH))));
    if (w === lastPanelW) return;
    lastPanelW = w;
    document.documentElement.style.setProperty('--panel-w', w + 'px');
  }
  // 素材基准尺寸跟随实际渲染出的格宽（窄屏 fluid 布局下同样准确）
  const artRO = new ResizeObserver(entries => {
    const w = entries[0].contentRect.width;
    if (w > 0) document.documentElement.style.setProperty('--art-base', Math.round(w * 0.21) + 'px');
  });
  window.addEventListener('resize', fitComic);

  /* ---------------- 启动 ---------------- */
  renderPalette();
  if (!load()) loadDemo();
  renderAll();
  fitComic();
  const firstPanel = document.querySelector('.panel');
  if (firstPanel) artRO.observe(firstPanel);
  window.__comic = { state, renderAll, save, fitComic };
})();
