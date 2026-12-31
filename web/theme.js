/* theme.js — 多主题切换器（独立 IIFE 模块，暴露 window.LyceeTheme）
 * 持久化键：localStorage['lycee_theme']
 * 挂点：
 *   1. 大厅 #authBar 左侧插入主题下拉框（#themeSel）
 *   2. 桌面 #tbMoreMenu 末尾插入菜单项（#btnThemeCycle），不改动 #tbMain 既有按钮文案
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'lycee_theme';
  const THEMES = [
    { id: 'tcg-dark', label: '日系精工' },
    { id: 'cyber',    label: '战术赛博' },
    { id: 'tabletop', label: '实体绒布' },
    { id: 'classic',  label: '原版经典' },
  ];
  const VALID_IDS = new Set(THEMES.map(t => t.id));
  const DEFAULT_ID = 'tcg-dark';

  function readSaved() {
    try {
      const v = localStorage.getItem(STORAGE_KEY);
      if (v && VALID_IDS.has(v)) return v;
    } catch (_) {}
    return DEFAULT_ID;
  }

  function writeSaved(id) {
    try { localStorage.setItem(STORAGE_KEY, id); } catch (_) {}
  }

  function labelOf(id) {
    const item = THEMES.find(t => t.id === id);
    return item ? item.label : THEMES[0].label;
  }

  let current = document.documentElement.dataset.theme;
  if (!VALID_IDS.has(current)) current = readSaved();

  let lobbySel = null;
  let menuBtn = null;

  function syncControls() {
    if (lobbySel && lobbySel.value !== current) lobbySel.value = current;
    if (menuBtn) menuBtn.textContent = '🎨 主题：' + labelOf(current);
  }

  function set(id) {
    const nextId = VALID_IDS.has(id) ? id : DEFAULT_ID;
    current = nextId;
    document.documentElement.dataset.theme = nextId;
    writeSaved(nextId);
    syncControls();
    return nextId;
  }

  function next() {
    const idx = THEMES.findIndex(t => t.id === current);
    const nextItem = THEMES[(idx + 1) % THEMES.length];
    return set(nextItem.id);
  }

  function mountLobbyControl() {
    const bar = document.getElementById('authBar');
    if (!bar || document.getElementById('themeSel')) return;

    const wrap = document.createElement('label');
    wrap.className = 'theme-sel-wrap';
    wrap.textContent = '风格 ';

    const sel = document.createElement('select');
    sel.id = 'themeSel';
    sel.setAttribute('aria-label', '页面美术风格');
    for (const t of THEMES) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.label;
      sel.appendChild(opt);
    }
    sel.value = current;
    sel.addEventListener('change', () => set(sel.value));

    wrap.appendChild(sel);
    bar.insertBefore(wrap, bar.firstChild);
    lobbySel = sel;
  }

  function mountTableControl() {
    const menu = document.getElementById('tbMoreMenu');
    if (!menu || document.getElementById('btnThemeCycle')) return;

    const btn = document.createElement('button');
    btn.id = 'btnThemeCycle';
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.title = '点击切换页面美术风格（日系精工 / 战术赛博 / 实体绒布 / 原版经典）';
    btn.addEventListener('click', () => { next(); });

    menu.appendChild(btn);
    menuBtn = btn;
    syncControls();
  }

  function init() {
    document.documentElement.dataset.theme = current;
    mountLobbyControl();
    mountTableControl();
    syncControls();
  }

  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY && e.newValue && VALID_IDS.has(e.newValue)) {
      current = e.newValue;
      document.documentElement.dataset.theme = current;
      syncControls();
    }
  });

  window.LyceeTheme = {
    list: () => THEMES.map(t => ({ ...t })),
    get: () => current,
    set,
    next,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
