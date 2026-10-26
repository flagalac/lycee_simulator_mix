// Lycee Simulator Mix — extras.js（M1/M2/M3 收尾增强层，classic script）
// 职责：① 公开徽标 👁  ② 桌面卡 hover tip（与列表行一致，盖伏只显卡背）③ 卡组 tile 右键「删除此卡全部」
// 约束：不修改 app.js / detail.js / index.html / style.css；仅通过 window.LyceeApp 契约与 DOM 观察接入。
// 注意：app.js 是 module（defer），本文件先于它执行，因此所有契约一律惰性读取，并做好未就绪兜底。
// 信息隐藏铁律：hover tip / 徽标只依据服务端已 sanitize 的 state 判定，绝不读取本地未授权缓存。
(function () {
  'use strict';

  /* ── 契约惰性读取（app.js 未就绪时全部安全降级）── */
  const getState = () => (window.LyceeApp && typeof window.LyceeApp.getState === 'function') ? window.LyceeApp.getState() : null;
  const getMe = () => (window.LyceeApp && typeof window.LyceeApp.getMe === 'function') ? window.LyceeApp.getMe() : null;
  const getCards = () => (window.LyceeApp && typeof window.LyceeApp.getCards === 'function') ? window.LyceeApp.getCards() : {};
  const lyceeImg = cid => (window.LyceeApp && typeof window.LyceeApp.img === 'function')
    ? window.LyceeApp.img(cid) : 'cards/' + encodeURIComponent(cid) + '.jpg';
  const aIcon = a => {
    if (window.LyceeApp && typeof window.LyceeApp.attrIcon === 'function') return window.LyceeApp.attrIcon(a);
    const map = { Star: 'cr_icon_08.gif', Snow: 'cr_icon_01.gif', Moon: 'cr_icon_02.gif', Flower: 'cr_icon_03.gif', Sky: 'cr_icon_04.gif', Sun: 'cr_icon_05.gif' };
    return 'icons/' + (map[a] || 'cr_icon_06.gif');
  };
  const esc = s => (window.LyceeApp && typeof window.LyceeApp.esc === 'function')
    ? window.LyceeApp.esc(s)
    : String(s == null ? '' : s).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  const $ = s => document.querySelector(s);

  // 卡背（与 app.js/detail.js 同款；用于盖伏卡与未知的对手暗牌）
  const BACK = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="280">' +
    '<rect width="200" height="280" rx="10" fill="#26303d"/>' +
    '<circle cx="100" cy="140" r="54" fill="none" stroke="#4a5a70" stroke-width="4"/>' +
    '<text x="100" y="152" font-size="34" text-anchor="middle" fill="#4a5a70">L</text></svg>');
  const isBackSrc = src => !!src && String(src).indexOf('data:image/svg+xml') === 0;

  /* ── 样式注入：不动 style.css，仅补本层新增的两个浮层 ── */
  function ensureStyle() {
    if (document.getElementById('extrasStyle')) return;
    const s = document.createElement('style');
    s.id = 'extrasStyle';
    s.textContent = [
      // 与 #cardTip 同规格（style.css:53），独立 id 以免与 app.js 懒建的 #cardTip 抢 querySelector
      '#extrasTip{position:fixed;z-index:200;width:560px;display:flex;gap:12px;background:var(--panel,#1f232b);border:1px solid var(--acc2,#f0917b);border-radius:12px;padding:12px;box-shadow:0 10px 34px #000b;pointer-events:none;line-height:1.6}',
      '#extrasTip[hidden]{display:none}',
      '#extrasTip .tip-img{width:200px;flex:none;border-radius:8px;align-self:flex-start}',
      '#extrasTip .tip-body{flex:1;min-width:0;font-size:12px}',
      '#extrasMenu{position:fixed;z-index:300;min-width:190px;background:var(--panel,#1f232b);border:1px solid var(--acc2,#f0917b);border-radius:8px;padding:6px;box-shadow:0 8px 24px #000a}',
      '#extrasMenu[hidden]{display:none}',
      '#extrasMenu .em-title{color:var(--tx2,#9aa3b2);font-size:11px;font-family:monospace;padding:2px 8px 6px}',
      '#extrasMenu .em-item{display:block;width:100%;text-align:left;background:none;border:0;color:var(--tx,#e8eaf0);padding:6px 8px;border-radius:6px;cursor:pointer;font-size:13px}',
      '#extrasMenu .em-item:hover{background:var(--acc,#e8543f)}',
      '#extrasMenu .em-cancel{color:var(--tx2,#9aa3b2)}'
    ].join('');
    document.head.appendChild(s);
  }

  /* ══════════ ② 桌面卡 hover tip（点击仍走 detail.js 常驻面板）══════════ */
  let TIP = null, tipEl = null, tipKey = '';
  function ensureTip() {
    if (TIP) return TIP;
    TIP = document.createElement('div');
    TIP.id = 'extrasTip'; TIP.hidden = true;
    document.body.appendChild(TIP);
    return TIP;
  }
  function isTipOpen() { return !!(TIP && !TIP.hidden); }
  function hideTip() { if (TIP) { TIP.hidden = true; tipEl = null; tipKey = ''; } }

  // 常驻详情面板是否已打开（优先用 detail.js 暴露的 isOpen，退化到 DOM 判定）
  function detailOpen() {
    if (window.LyceeDetail && typeof window.LyceeDetail.isOpen === 'function') return window.LyceeDetail.isOpen();
    const p = document.getElementById('detailPanel');
    return !!(p && !p.hidden);
  }

  // 从服务端已 sanitize 的 state 反查卡号：对手暗牌 c 为 null → 返回 null（绝不泄露）
  function findCidByI(S, i) {
    if (!S || !S.zones || i == null) return null;
    for (const p of ['1', '2']) {
      const z = S.zones[p]; if (!z) continue;
      // ⚠️ 'tapped' 必须显式列出：它不在服务端的 ZONES 常量里，按 6 区遍历会漏掉整个横置区，
      // 结果是横置卡 hover 无预览（不报错，只当陌生卡给卡背，极难定位）
      for (const zn of ['hand', 'field', 'trash', 'exile', 'deck', 'side', 'tapped']) {
        const arr = z[zn]; if (!arr) continue;
        for (const c of arr) if (String(c.i) === String(i)) return c.c || null;
      }
    }
    return null;
  }
  // 盖伏判定：显式的 .facedown 类，或图源是卡背（对手手牌未公开时 app.js 也画卡背）
  function isFacedown(im) {
    if (im.classList && im.classList.contains('facedown')) return true;
    return isBackSrc(im.getAttribute && im.getAttribute('src'));
  }
  function resolveCid(im) {
    if (im.dataset && im.dataset.cid) return im.dataset.cid;
    return findCidByI(getState(), im.dataset ? im.dataset.cardid : null);
  }

  // hover tip 只做速览：不含 Q&A（Q&A 是查询行为，只在 detail.js 的折叠详情里提供）
  function tipHTML(cid, c) {
    const ai = a => '<img class="ai" src="' + aIcon(a) + '" title="' + esc(a) + '">';
    const pvp = (c.t === 'CH' && c.ap != null)
      ? '<div class="tip-pvp"><span>AP <b>' + esc(c.ap) + '</b></span><span>DP <b>' + esc(c.dp) + '</b></span><span>SP <b>' + esc(c.sp) + '</b></span></div>' : '';
    const cost = (c.cost && c.cost.length) ? '<div class="tip-line">cost ' + c.cost.map(ai).join('') + '</div>' : '';
    return '<img class="tip-img" src="' + lyceeImg(cid) + '">' +
      '<div class="tip-body">' +
      '<div class="tip-title">' + esc(c.n) + ' <span class="tip-cid">' + esc(cid) + (c.k ? ' ✦' : '') + '</span></div>' +
      '<div class="tip-line">' + esc(c.t) + ' · EX' + esc(c.ex) + ' · ' + (c.a || []).map(ai).join('') + '</div>' +
      pvp + cost +
      (c.eff ? '<div class="tip-eff">' + esc(c.eff) + '</div>' : '<div class="tip-eff dim">（无效果文本）</div>') +
      (c.orig ? '<div class="tip-meta">原作 ' + esc(c.orig) + (c.ill ? ' ／ 画师 ' + esc(c.ill) : '') + '</div>' : '') +
      '</div>';
  }
  // 盖伏 / 未知卡：只给卡背，不给卡名、卡号、卡图 URL（信息隐藏铁律）
  function backTipHTML() {
    return '<img class="tip-img" src="' + BACK + '">' +
      '<div class="tip-body"><div class="tip-title">盖伏卡</div>' +
      '<div class="tip-line">（信息隐藏：不显示卡名与效果）</div>' +
      '<div class="tip-eff dim">背面状态的卡不向任何一方展示卡面</div></div>';
  }

  function moveTip(ev) {
    if (!TIP || TIP.hidden || !ev) return;
    const w = TIP.offsetWidth || 560, h = TIP.offsetHeight || 260, pad = 16;
    let x = ev.clientX + pad, y = ev.clientY + pad;
    if (x + w > window.innerWidth - 8) x = ev.clientX - w - pad;
    if (y + h > window.innerHeight - 8) y = Math.max(8, window.innerHeight - h - 8);
    TIP.style.left = Math.max(8, x) + 'px';
    TIP.style.top = Math.max(8, y) + 'px';
  }
  function showTip(im, ev) {
    if (!im || detailOpen() || dragBusy()) { hideTip(); return; }
    const t = ensureTip();
    const cid = isFacedown(im) ? null : resolveCid(im);
    const c = cid ? getCards()[cid] : null;
    const key = (c ? cid : 'back') + '|' + (im.dataset && im.dataset.cardid ? im.dataset.cardid : '');
    if (tipEl === im && tipKey === key && !t.hidden) { moveTip(ev); return; }   // 同一张卡只定位，不重绘
    t.innerHTML = c ? tipHTML(cid, c) : backTipHTML();
    t.hidden = false;
    tipEl = im; tipKey = key;
    moveTip(ev);
  }

  // ── 拖拽抑制：拖拽中不弹 tip，拖拽结束后短窗口内也不弹（与 detail.js 的 click 抑制同阈值）──
  const DRAG_PX = 5, SUPPRESS_MS = 200;
  let downPt = null, dragging = false, dragEndAt = 0;
  function dragBusy() { return dragging || (Date.now() - dragEndAt) < SUPPRESS_MS; }
  document.addEventListener('pointerdown', e => {
    if (e.button !== 0) { downPt = null; return; }
    downPt = { x: e.clientX, y: e.clientY }; dragging = false;
  }, true);
  document.addEventListener('pointermove', e => {
    if (!downPt) return;
    const dx = e.clientX - downPt.x, dy = e.clientY - downPt.y;
    if (!dragging && dx * dx + dy * dy > DRAG_PX * DRAG_PX) { dragging = true; hideTip(); }
  }, true);
  document.addEventListener('pointerup', () => {
    if (dragging) dragEndAt = Date.now();
    downPt = null; dragging = false;
  }, true);
  document.addEventListener('pointercancel', () => { downPt = null; dragging = false; }, true);

  // ── 事件委托（桌面卡每次 renderTable 都重建，委托优于逐个绑定）──
  const closestCard = t => (t && t.closest) ? t.closest('.cardimg') : null;
  document.addEventListener('mouseover', e => {
    const im = closestCard(e.target);
    if (im) showTip(im, e);
  });
  document.addEventListener('mousemove', e => {
    if (!isTipOpen()) return;
    const im = closestCard(e.target);
    if (im && im === tipEl && !detailOpen()) moveTip(e);
    else if (im) showTip(im, e);
    else hideTip();
  });
  document.addEventListener('mouseout', e => {
    const im = closestCard(e.target);
    if (!im) return;
    const to = e.relatedTarget;
    if (to && im.contains && im.contains(to)) return;
    hideTip();
  });

  /* ══════════ ① 公开徽标 👁（仅渲染本人发起公开的卡）══════════ */
  let badgeSeq = 0, badgeScheduled = false, badgeKeyLast = null;
  function clearBadges() {
    const t = $('#table');
    if (t && t.querySelectorAll) t.querySelectorAll('[data-extras-dom]').forEach(e => e.remove());
  }
  function addRevealBadge(im) {
    const zone = im.parentElement; if (!zone) return;
    const b = document.createElement('div');
    b.className = 'reveal-badge';        // style.css:145 已预留
    b.dataset.extrasDom = '1';
    b.textContent = '👁';
    b.title = '已公开给对手';
    b.style.left = im.style.left || '0px';
    b.style.top = im.style.top || '0px';
    zone.appendChild(b);
  }
  function badgeFingerprint(S, seat) {
    const ids = (S && Array.isArray(S.revealedIds)) ? S.revealedIds.slice().sort((a, b) => a - b).join(',') : '';
    return [badgeSeq, seat, ids, (S && S.log) ? S.log.length : 0].join('|');
  }
  function updateBadges() {
    const S = getState(), me = getMe();
    const screen = $('#tableScreen');
    if (!S || !screen || screen.hidden) { clearBadges(); badgeKeyLast = null; return; }
    const seat = (me && (me.seat === '1' || me.seat === '2')) ? me.seat : 's';
    const key = badgeFingerprint(S, seat);
    if (key === badgeKeyLast) return;                 // 指纹去重：同状态不重画
    badgeKeyLast = key;
    clearBadges();                                    // 幂等：先清本层上一次注入的 DOM
    const ids = Array.isArray(S.revealedIds) ? S.revealedIds : [];
    if (!ids.length) return;                          // 观战/对手视角无此字段 → 零注入
    const set = new Set(ids.map(String));
    const t = $('#table'); if (!t) return;
    t.querySelectorAll('.cardimg').forEach(im => {
      const id = im.dataset && im.dataset.cardid;
      if (id && set.has(String(id))) addRevealBadge(im);
    });
  }
  function scheduleBadges() {
    if (badgeScheduled) return;
    badgeScheduled = true;
    requestAnimationFrame(() => { badgeScheduled = false; updateBadges(); });
  }

  /* ══════════ ③ 卡组 tile 右键菜单：删除 1 张 / 删除此卡全部（N）══════════ */
  let MENU = null;
  function ensureMenu() {
    if (MENU) return MENU;
    MENU = document.createElement('div');
    MENU.id = 'extrasMenu'; MENU.hidden = true;
    document.body.appendChild(MENU);
    return MENU;
  }
  function closeMenu() { if (MENU) { MENU.hidden = true; MENU.innerHTML = ''; } }
  function parseCid(src) {
    if (!src) return null;
    let m = /([A-Z]+)-(\d+)([A-Z]*)/.exec(src); if (m) return m[0];
    m = /([a-z]+)_(\d+)([A-Z]?)_l\.jpg/.exec(src); if (m) return m[1].toUpperCase() + '-' + m[2] + m[3];
    return null;
  }
  const tileCid = t => {
    if (!t) return null;
    if (t.dataset && t.dataset.cid) return t.dataset.cid;
    const im = t.querySelector ? t.querySelector('img') : null;
    return im ? parseCid(im.getAttribute('src')) : null;
  };
  function tileCount(t) {
    const s = t && t.querySelector ? t.querySelector('.dcnt') : null;
    const m = s ? /(\d+)/.exec(s.textContent || '') : null;
    return m ? +m[1] : 1;
  }
  // 复用 tile 自带的删除入口（app.js removeFromDeck 未导出）：触发一次 = 删 1 张并触发 deckChanged
  function removeOne(cid) {
    const tiles = document.querySelectorAll('#deckList .dtile, #deckList2 .dtile');
    for (const t of tiles) {
      if (tileCid(t) !== cid) continue;
      if (typeof t.oncontextmenu !== 'function') return false;
      t.oncontextmenu({ preventDefault() {}, stopPropagation() {}, target: t, currentTarget: t });
      return true;
    }
    return false;
  }
  function removeCopies(cid, n) {
    hideTip();
    for (let i = 0; i < n; i++) if (!removeOne(cid)) break;   // 每次都会重渲染，故逐次重新查询
  }
  function showDeckMenu(cid, n, x, y) {
    const m = ensureMenu();
    m.innerHTML =
      '<div class="em-title">' + esc(cid) + ' ×' + n + '</div>' +
      '<button class="em-item" data-act="one">删除 1 张</button>' +
      '<button class="em-item" data-act="all">删除此卡全部（' + n + '）</button>' +
      '<button class="em-item em-cancel" data-act="cancel">取消</button>';
    m.hidden = false;
    const w = m.offsetWidth || 190, h = m.offsetHeight || 100;
    m.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
    m.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + 'px';
    m.querySelectorAll('.em-item').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        const act = b.dataset.act;
        closeMenu();
        if (act === 'one') removeCopies(cid, 1);
        else if (act === 'all') removeCopies(cid, n);
      };
    });
  }
  // 捕获阶段拦截：先于 tile 自带的 oncontextmenu 执行，改由菜单决定删除张数
  document.addEventListener('contextmenu', e => {
    const t = (e.target && e.target.closest) ? e.target.closest('.dtile') : null;
    if (!t) { closeMenu(); return; }
    const cid = tileCid(t);
    if (!cid) return;                       // 认不出卡号：不拦截，交回 app.js 原行为
    e.preventDefault();
    e.stopPropagation();
    hideTip();
    showDeckMenu(cid, tileCount(t), e.clientX, e.clientY);
  }, true);
  document.addEventListener('click', () => { closeMenu(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });

  /* ══════════ 启动 ══════════ */
  function init() {
    ensureStyle();
    // 桌面重渲染（renderTable 重置 #table 子节点）→ 重画徽标；只听直接子节点，避免自身注入回环
    const table = $('#table');
    if (table) new MutationObserver(() => { badgeSeq++; scheduleBadges(); }).observe(table, { childList: true });
    const ts = $('#tableScreen');
    if (ts) new MutationObserver(() => { badgeKeyLast = null; scheduleBadges(); }).observe(ts, { attributes: true, attributeFilter: ['hidden'] });
    updateBadges();
    scheduleBadges();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.LyceeExtras = {
    update: () => { badgeKeyLast = null; updateBadges(); },
    hideTip, isTipOpen, closeMenu,
    removeCopies, tileCid, tileCount
  };
})();
