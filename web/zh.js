// zh.js — M4 中文卡名覆盖机制
// 加载可选的 cards.zh.json（格式 {"CH-0003":"藤林杏"}）。缺失/404/解析错误一律静默跳过。
// 加载后：卡名显示中文（主显），原日文以小字 <small> 保留。
// 通过 MutationObserver 改写已有 DOM（app.js 渲染的 .cname / hover tip 的 .tip-title），不修改 app.js。
(function () {
  'use strict';

  let map = null;     // null=尚未加载；{} = 已加载但可能为空
  let scheduled = false;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, m =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }
  function getCards() {
    return (window.LyceeApp && typeof window.LyceeApp.getCards === 'function') ? window.LyceeApp.getCards() : {};
  }

  // 返回中文卡名 HTML（含日文小字）；无覆盖返回空串
  function nameHTML(cid) {
    if (!map || !Object.prototype.hasOwnProperty.call(map, cid)) return '';
    const zh = map[cid];
    const jp = getCards()[cid] ? getCards()[cid].n : '';
    return `${esc(zh)}<small class="zh-jp">${esc(jp)}</small>`;
  }

  function load() {
    // 静默：任何失败都不抛出、不打断页面
    fetch('cards.zh.json', { cache: 'no-cache' })
      .then(r => { if (!r.ok) return null; return r.json(); })
      .then(j => { map = (j && typeof j === 'object') ? j : {}; applyAll(); })
      .catch(() => { map = {}; });
  }

  // 改写单个元素；用 dataset.zh 标记避免与自身改写造成的 mutation 死循环
  function rewriteCname(el) {
    const crow = el.closest('.crow'); if (!crow) return;
    const cidSpan = crow.querySelector('.cid'); if (!cidSpan) return;
    const m = /([A-Z]+-\d+[A-Z]*)/.exec(cidSpan.textContent); if (!m) return;
    const cid = m[1];
    if (!map || !Object.prototype.hasOwnProperty.call(map, cid)) return;
    if (el.dataset.zh === cid) return;
    el.dataset.zh = cid;
    el.innerHTML = nameHTML(cid);
  }
  function rewriteTitle(el) {
    const cidSpan = el.querySelector('.tip-cid'); if (!cidSpan) return;
    const m = /([A-Z]+-\d+[A-Z]*)/.exec(cidSpan.textContent); if (!m) return;
    const cid = m[1];
    if (!map || !Object.prototype.hasOwnProperty.call(map, cid)) return;
    if (el.dataset.zh === cid) return;
    el.dataset.zh = cid;
    el.innerHTML = nameHTML(cid) + cidSpan.outerHTML;
  }

  function applyAll() {
    if (!map) return;
    document.querySelectorAll('.cname').forEach(rewriteCname);
    const tip = document.querySelector('#cardTip');
    if (tip) tip.querySelectorAll('.tip-title').forEach(rewriteTitle);
  }
  function scheduleApply() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; applyAll(); });
  }

  function init() {
    // 单一 body observer（childList + subtree）：一处覆盖全部列表重渲染，
    // 并且能捕获 app.js 懒创建的 #cardTip（首次 hover 才出现，init 时 querySelector 拿不到，见 #6）。
    // 沿 dataset.zh 守卫避免自身改写引发的二次 mutation 死循环。
    if (!document.body) { document.addEventListener('DOMContentLoaded', () => { attachObserver(); load(); }); return; }
    attachObserver();
    load();
  }
  let bodyObserver = null;
  function attachObserver() {
    if (bodyObserver || !document.body) return;
    bodyObserver = new MutationObserver(scheduleApply);
    bodyObserver.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.LyceeZh = { nameHTML, load, get map() { return map; } };
})();
