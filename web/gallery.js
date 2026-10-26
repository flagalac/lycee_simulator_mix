// gallery.js — 构筑器「瀑布流卡图视图」增强层（新增模块，不修改 app.js / detail.js / extras.js）
// - 只读 window.LyceeApp（getCards / img / esc），只读 #cardList / #cardList2 里 app.js 已渲染好的 .crow 行
// - 瀑布流模式：隐藏 .crow 行，在同一容器内注入 .gcard 卡图（不重写搜索/过滤/分页）
// - 点卡图 = 复用行自身的 onclick（即 app.js 的 addToDeck），hover = 调 window.LyceeDetail.open
(function () {
  'use strict';

  const KEY = 'lycee_builder_view';        // list | gallery（两套构筑器共用同一个全局偏好）
  const CID_RE = /[A-Z]+-\d+[A-Z]*/;
  const HOVER_MS = 220;                    // hover 出详情前的延迟（扫过整墙时不闪烁）
  const CLOSE_MS = 340;                    // 鼠标离开卡图后关闭详情的宽限（够移动到面板上）
  const BACK = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="126" height="176">' +
    '<rect width="126" height="176" rx="8" fill="#26303d"/>' +
    '<circle cx="63" cy="88" r="32" fill="none" stroke="#4a5a70" stroke-width="3"/>' +
    '<text x="63" y="97" font-size="26" text-anchor="middle" fill="#4a5a70">L</text></svg>');

  let mode = readMode();
  let hoverTimer = null, closeTimer = null, ourCid = null, overPanel = false, toastTimer = null;

  /* ══════════ 基础设施 ══════════ */
  function readMode() {
    try { return localStorage.getItem(KEY) === 'gallery' ? 'gallery' : 'list'; } catch (e) { return 'list'; }
  }
  function writeMode(m) { try { localStorage.setItem(KEY, m); } catch (e) { /* 隐私模式：本次仍生效 */ } }
  const A = () => window.LyceeApp || null;
  function cards() {
    const a = A();
    return (a && typeof a.getCards === 'function') ? a.getCards() : {};
  }
  function esc(s) {
    const a = A();
    if (a && typeof a.esc === 'function') return a.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  }
  function imgUrl(cid) {
    const a = A();
    if (a && typeof a.img === 'function') return a.img(cid);
    return 'cards/' + encodeURIComponent(cid) + '.jpg';
  }
  // CDN 名 (ch_5629B_l.jpg) / 本地名 (CH-5629B.jpg) → 卡号
  function parseCid(src) {
    if (!src) return null;
    let m = /([A-Z]+-\d+[A-Z]*)/.exec(src); if (m) return m[1];
    m = /([a-z]+)_(\d+)([A-Z]?)_l\.jpg/i.exec(src); if (m) return m[1].toUpperCase() + '-' + m[2] + m[3];
    return null;
  }
  // app.js 没有导出 toast，这里自建一个极轻的（独立 id，不与 app 的 #lyceeToast 抢）
  function toast(msg) {
    let el = document.getElementById('gToast');
    if (!el) {
      el = document.createElement('div'); el.id = 'gToast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 1600);
  }
  // 卡组当前张数：app.js 未导出 deck 数组，从 #deckList 的 tile（.dcnt）反读，两个构筑器共用同一 deck
  function deckCounts() {
    const out = {};
    const box = document.getElementById('deckList');
    if (!box) return out;
    const tiles = box.querySelectorAll('.dtile');
    for (const t of tiles) {
      const im = t.querySelector('img');
      const cid = parseCid(im && im.getAttribute('src'));
      if (!cid) continue;
      const badge = t.querySelector('.dcnt');
      const m = /(\d+)/.exec((badge && badge.textContent) || '');
      out[cid] = m ? +m[1] : 1;
    }
    return out;
  }
  function deckTotal() {
    const c = deckCounts();
    let n = 0;
    for (const k in c) n += c[k];
    return n;
  }

  /* ══════════ 详情面板（复用 detail.js，不自造面板）══════════ */
  // 只给 .dp-box 追加自己的 mouseenter/mouseleave 监听，避免「鼠标移到面板上就被判定离开卡图」
  function bindPanelHover() {
    const box = document.querySelector('#detailPanel .dp-box');
    if (!box || box.__gBound) return;
    box.__gBound = true;
    box.addEventListener('mouseenter', () => { overPanel = true; clearTimeout(closeTimer); });
    box.addEventListener('mouseleave', () => { overPanel = false; scheduleClose(); });
  }
  function openDetail(cid, el) {
    const d = window.LyceeDetail;
    if (!d || typeof d.open !== 'function') return;
    let x = 0, y = 0;
    try { const r = el.getBoundingClientRect(); x = r.right + 8; y = r.top; } catch (e) { /* jsdom 无布局 */ }
    clearTimeout(closeTimer); clearTimeout(hoverTimer); hoverTimer = null;
    ourCid = cid; overPanel = false;
    // detail.js 实际读 opts.x / opts.y（不是 opts.anchor），两个都传以兼容契约写法
    d.open(cid, { x: x, y: y, anchor: { x: x, y: y } });
    bindPanelHover();
  }
  function scheduleClose() {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      const d = window.LyceeDetail;
      if (overPanel || !ourCid) return;
      if (d && typeof d.isOpen === 'function' && d.isOpen()) d.close();
      ourCid = null;
    }, CLOSE_MS);
  }

  /* ══════════ 卡图单元 ══════════ */
  function cidOfRow(row) {
    const sp = row.querySelector('.cid');
    const m = sp && CID_RE.exec(sp.textContent || '');
    return m ? m[0] : null;
  }

  function makeCard(cid, row, cnt) {
    const d = document.createElement('div');
    d.className = 'gcard';
    d.dataset.cid = cid;
    const c = cards()[cid];
    d.title = (c && c.n ? c.n + ' · ' : '') + cid;
    d.innerHTML =
      '<img loading="lazy" alt="' + esc(cid) + '" src="' + esc(imgUrl(cid)) +
      '" data-local="cards/' + encodeURIComponent(cid) + '.jpg">' +
      (cnt > 0 ? '<span class="gcnt">×' + cnt + '</span>' : '');
    const im = d.querySelector('img');
    // 三级降级与 .crow 一致：CDN → 本地导出图 → 卡背
    im.addEventListener('error', () => {
      if (!im.dataset.fb) { im.dataset.fb = '1'; im.src = im.dataset.local; }
      else im.src = BACK;
    });
    // 点卡图 = 点行：直接调用 app.js 挂在该行上的 onclick（即 addToDeck），逻辑零重写
    d.addEventListener('click', () => {
      const before = deckTotal();
      try { row.click(); } catch (e) { /* 行已被回收 */ }
      const after = deckTotal();
      if (after > before) toast('已加入卡组 · 共 ' + after + ' 张');
      else toast('卡组已满（99 张）');
      refreshBadges();
    });
    d.addEventListener('mouseenter', () => {
      clearTimeout(closeTimer);
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => openDetail(cid, d), HOVER_MS);
    });
    d.addEventListener('mouseleave', () => {
      clearTimeout(hoverTimer); hoverTimer = null;
      scheduleClose();
    });
    return d;
  }

  function refreshBadges() {
    const cnt = deckCounts();
    const els = document.querySelectorAll('.gcard');
    for (const g of els) {
      const cid = g.dataset.cid;
      let b = g.querySelector('.gcnt');
      const n = cnt[cid] || 0;
      if (!n) { if (b) b.remove(); continue; }
      if (!b) { b = document.createElement('span'); b.className = 'gcnt'; g.appendChild(b); }
      b.textContent = '×' + n;
    }
  }

  /* ══════════ 接管显示（方案 A：复用 app.js 渲染结果）══════════ */
  function isCrow(n) { return !!(n && n.nodeType === 1 && n.classList && n.classList.contains('crow')); }
  function isOurs(n) { return !!(n && n.nodeType === 1 && n.classList && (n.classList.contains('gcard') || n.classList.contains('gempty'))); }

  function sync(el) {
    if (!el || el.__gBusy) return;
    el.__gBusy = true;
    try {
      const rows = [];
      for (const n of Array.from(el.children)) if (isCrow(n)) rows.push(n);
      // 先撤掉上一次注入的卡图 / 空提示
      for (const n of Array.from(el.children)) if (isOurs(n)) n.remove();

      if (mode !== 'gallery') {                       // 列表模式：行恢复显示即可
        for (const r of rows) r.style.removeProperty('display');
        return;
      }
      for (const r of rows) r.style.display = 'none';  // 瀑布流模式：行隐藏，保留在 DOM 里（onclick 仍可调用）
      if (!rows.length) {
        const d = document.createElement('div');
        d.className = 'gempty';
        d.textContent = '没有匹配的卡';
        el.appendChild(d);
        return;
      }
      const cnt = deckCounts();
      const frag = document.createDocumentFragment();
      for (const r of rows) {
        const cid = cidOfRow(r);
        if (!cid) continue;
        frag.appendChild(makeCard(cid, r, cnt[cid] || 0));
      }
      el.appendChild(frag);
    } finally {
      el.__gBusy = false;
    }
  }

  // 只看 childList，不看 attributes（我们写 style.display 不会触发回调）；
  // 回调里再按「是否触摸到 .crow」过滤：纯 .gcard 增删一律判为自己造成，直接丢弃。
  function watch(el) {
    if (!el || el.__gWatch) return;
    el.__gWatch = true;
    const mo = new MutationObserver(records => {
      if (el.__gBusy) return;                 // 第 1 重：注入中
      let real = false;
      for (const r of records) {
        if (r.type !== 'childList') continue;
        for (const n of r.addedNodes) if (isCrow(n)) { real = true; break; }
        if (!real) for (const n of r.removedNodes) if (isCrow(n)) { real = true; break; }
        if (real) break;
      }
      if (!real) return;                      // 第 2 重：.crow 没动 = 自己注入的回声
      sync(el);                               // 第 3 重：sync 幂等（先撤后建），多跑一次也不出错
    });
    mo.observe(el, { childList: true });
  }

  /* ══════════ 视图切换 ══════════ */
  const TARGETS = [
    { list: 'cardList', btn: 'btnView1' },
    { list: 'cardList2', btn: 'btnView2' },
  ];
  function paintButtons() {
    for (const t of TARGETS) {
      const b = document.getElementById(t.btn);
      if (!b) continue;
      const gal = mode === 'gallery';
      b.textContent = gal ? '☰ 列表' : '🖼 卡图';
      b.setAttribute('aria-pressed', gal ? 'true' : 'false');
      b.title = gal ? '切回列表视图' : '切换为瀑布流卡图视图';
    }
  }
  function applyMode() {
    for (const t of TARGETS) {
      const el = document.getElementById(t.list);
      if (!el) continue;
      el.classList.toggle('gmv', mode === 'gallery');
      sync(el);
    }
    paintButtons();
  }
  function toggle() {
    mode = mode === 'gallery' ? 'list' : 'gallery';
    writeMode(mode);
    applyMode();
    toast(mode === 'gallery' ? '瀑布流视图（点卡图加入卡组）' : '列表视图');
  }

  function init() {
    if (init.__done) return;
    init.__done = true;
    for (const t of TARGETS) {
      const b = document.getElementById(t.btn);
      if (b && !b.__gBound) { b.__gBound = true; b.addEventListener('click', toggle); }
      watch(document.getElementById(t.list));
    }
    applyMode();
    // 兜底：app.js 是 ES module，首屏行可能在本脚本之后才渲染（fetch cards.json 异步）
    window.addEventListener('load', applyMode);
    setTimeout(applyMode, 0);
  }

  // 脚本在 body 末尾：容器一定已解析；若仍处于解析早期则等 DOMContentLoaded
  if (document.getElementById('cardList')) init();
  else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // 供其他模块/测试只读查询（不影响契约）
  window.LyceeGallery = {
    getMode: () => mode,
    toggle,
    sync: () => { for (const t of TARGETS) sync(document.getElementById(t.list)); },
  };
})();
