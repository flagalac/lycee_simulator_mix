// detail.js — M3 点击常驻大图详情面板（与 app.js 的 hover tip 区分）
// 集成契约：不修改 app.js / style.css；仅通过 window.LyceeDetail 暴露，并被动读取 window.LyceeApp。
// 中文卡名优先委托 window.LyceeZh.nameHTML；效果文本 [雪]/[月] 等占位符替换为官方图标。
(function () {
  'use strict';

  // 中文占位符 → 官方图标（web/icons/）
  const ICON_ZH = {
    '雪': 'cr_icon_01.gif', '月': 'cr_icon_02.gif', '花': 'cr_icon_03.gif',
    '宙': 'cr_icon_04.gif', '日': 'cr_icon_05.gif', '無': 'cr_icon_06.gif', '星': 'cr_icon_08.gif'
  };
  const ATTR_ZH = { Star: '星', Snow: '雪', Moon: '月', Flower: '花', Sky: '宙', Sun: '日' };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, m =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  }
  // 卡图 URL：优先复用 app 的 img()，否则本地兜底
  function lyceeImg(cid) {
    if (window.LyceeApp && typeof window.LyceeApp.img === 'function') return window.LyceeApp.img(cid);
    const m = /^([A-Z]+)-(\d+)([A-Z]*)$/.exec(cid || '');
    const CDN = 'https://moetcg-card.hkg.bcebos.com/lycee-img';
    return m ? `${CDN}/${m[1].toLowerCase()}_${m[2]}${m[3]}_l.jpg`
             : 'cards/' + encodeURIComponent(cid) + '.jpg';
  }
  // 属性图标：优先复用 app 的 attrIcon()
  function aIcon(a) {
    if (window.LyceeApp && typeof window.LyceeApp.attrIcon === 'function') return window.LyceeApp.attrIcon(a);
    const map = { Star: 'cr_icon_08.gif', Snow: 'cr_icon_01.gif', Moon: 'cr_icon_02.gif', Flower: 'cr_icon_03.gif', Sky: 'cr_icon_04.gif', Sun: 'cr_icon_05.gif' };
    return 'icons/' + (map[a] || 'cr_icon_06.gif');
  }
  // 效果占位符替换（括号内可为一个或多个属性字符，如 [雪] 或 [宙宙]；仅替换已知中文属性，其余原样保留）
  function effIcons(eff) {
    if (!eff) return '';
    return esc(eff).replace(/\[([雪月花宙日無星]+)\]/g,
      (m, group) => group.split('').map(ch => `<img class="ai" src="icons/${ICON_ZH[ch]}" title="${ch}" alt="${ch}">`).join(''));
  }
  // 卡背（信息隐藏铁律：盖伏卡只显示它）
  const back = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="280">' +
    '<rect width="200" height="280" rx="10" fill="#26303d"/>' +
    '<circle cx="100" cy="140" r="54" fill="none" stroke="#4a5a70" stroke-width="4"/>' +
    '<text x="100" y="152" font-size="34" text-anchor="middle" fill="#4a5a70">L</text></svg>');

  function getCards() {
    return (window.LyceeApp && typeof window.LyceeApp.getCards === 'function') ? window.LyceeApp.getCards() : {};
  }
  function getState() {
    return (window.LyceeApp && typeof window.LyceeApp.getState === 'function') ? window.LyceeApp.getState() : null;
  }
  // 取得中文卡名 HTML（无覆盖则回退空串，由调用方处理）
  function zhName(cid) {
    return (window.LyceeZh && typeof window.LyceeZh.nameHTML === 'function') ? window.LyceeZh.nameHTML(cid) : '';
  }

  let panel = null;
  function ensure() {
    if (panel) return panel;
    panel = document.createElement('div');
    panel.id = 'detailPanel';
    panel.hidden = true;
    panel.innerHTML =
      '<div class="dp-box">' +
      '<button class="dp-close" title="关闭 (Esc)">✕</button>' +
      '<div class="dp-content"></div></div>';
    document.body.appendChild(panel);
    panel.querySelector('.dp-close').onclick = close;
    panel.addEventListener('click', e => { if (e.target === panel) close(); });
    return panel;
  }

  // 打开详情；opts.facedown 为真或拿不到卡数据时只显示卡背
  function open(cid, opts) {
    opts = opts || {};
    const p = ensure();
    const body = p.querySelector('.dp-content');
    // 常驻面板打开时，先收掉 extras.js 的临时 hover tip（两者不共存）
    if (window.LyceeExtras && typeof window.LyceeExtras.hideTip === 'function') window.LyceeExtras.hideTip();
    const c = cid ? getCards()[cid] : null;
    if (opts.facedown || !c) {
      body.innerHTML =
        '<div class="dp-backwrap"><img class="dp-back" src="' + back + '">' +
        '<div class="dp-backtxt">盖伏卡（信息隐藏，不显示任何内容）</div></div>';
      p.hidden = false;
      return;
    }
    const ai = a => `<img class="ai" src="${aIcon(a)}" title="${a}">`;
    const pvp = (c.t === 'CH' && c.ap != null)
      ? `<div class="tip-pvp"><span>AP <b>${c.ap}</b></span><span>DP <b>${c.dp}</b></span><span>SP <b>${c.sp}</b></span></div>` : '';
    const cost = (c.cost && c.cost.length)
      ? `<div class="tip-line">cost ${c.cost.map(ai).join('')}</div>` : '';
    const nameHTML = zhName(cid) || `${esc(c.n)}`;
    body.innerHTML =
      '<div class="cardinfo">' +
      `<img class="dp-img" src="${lyceeImg(cid)}" onerror="this.src='${back}'">` +
      '<div class="ci-body">' +
      `<div class="tip-title">${nameHTML} <span class="tip-cid">${cid}${c.k ? ' ✦' : ''}</span></div>` +
      `<div class="tip-line">${c.t} · EX${c.ex} · ${(c.a || []).map(ai).join('')}</div>` +
      `${pvp}${cost}` +
      (c.eff ? `<div class="tip-eff">${effIcons(c.eff)}</div>` : '<div class="tip-eff dim">（无效果文本）</div>') +
      (c.orig ? `<div class="tip-meta">原作 ${esc(c.orig)}${c.ill ? ' ／ 画师 ' + esc(c.ill) : ''}</div>` : '') +
      (c.qa ? `<div class="tip-qa"><b>Q&amp;A</b> ${esc(c.qa)}</div>` : '') +
      '</div></div>';
    p.hidden = false;
  }
  function close() { if (panel) panel.hidden = true; }
  // 供 extras.js 的 hover tip 判定「常驻面板是否已打开」，避免两者同时弹出互相打架
  function isOpen() { return !!(panel && !panel.hidden); }

  // ── 拖拽抑制（#7）──
  // 拖拽 pointerup 后浏览器仍会派发 click，会被下面的捕获阶段委托截获并弹出面板。
  // 记录按下/抬起的位移，超过阈值视为拖拽，抑制其后短窗口内的 click（纯点击不受影响）。
  const DRAG_PX = 5, SUPPRESS_MS = 200;
  let pressAt = null, suppressClickUntil = 0;
  document.addEventListener('pointerdown', e => {
    if (e.button !== 0) { pressAt = null; return; }
    pressAt = { x: e.clientX, y: e.clientY };
  }, true);
  document.addEventListener('pointerup', e => {
    if (!pressAt) return;
    const dx = e.clientX - pressAt.x, dy = e.clientY - pressAt.y;
    pressAt = null;
    if (dx * dx + dy * dy > DRAG_PX * DRAG_PX) suppressClickUntil = Date.now() + SUPPRESS_MS;
  }, true);
  document.addEventListener('pointercancel', () => { pressAt = null; }, true);

  // ── 点击委托（捕获阶段，避免与列表行“加卡”冲突）──
  document.addEventListener('click', e => {
    if (Date.now() < suppressClickUntil) return;   // 拖拽派生的 click：忽略，不弹面板
    // 卡组 tile（deckTile，仅有 hover tip，无左键动作）
    const dt = e.target.closest('.dtile');
    if (dt) { const cid = cidFromEl(dt); if (cid) open(cid); return; }
    // 桌面卡
    const ci = e.target.closest('.cardimg');
    if (ci) { handleTableCard(ci); return; }
    // 构筑器列表卡图片（点图看详情，阻止冒泡以免误加卡）
    const im = e.target.closest('.crow img');
    if (im) {
      const cid = cidFromEl(im.closest('.crow'));
      if (cid) { e.stopPropagation(); open(cid); }
      return;
    }
  }, true);

  function parseCid(src) {
    if (!src) return null;
    let m = /([A-Z]+)-(\d+)([A-Z]*)/.exec(src); if (m) return m[0];
    m = /([a-z]+)_(\d+)([A-Z]?)_l\.jpg/.exec(src); if (m) return m[1].toUpperCase() + '-' + m[2] + m[3];
    return null;
  }
  function cidFromEl(el) {
    if (!el) return null;
    if (el.dataset && el.dataset.cid) return el.dataset.cid;
    const cidSpan = el.querySelector && el.querySelector('.cid');
    if (cidSpan) { const m = /([A-Z]+-\d+[A-Z]*)/.exec(cidSpan.textContent); if (m) return m[1]; }
    const im = el.querySelector && el.querySelector('img');
    if (im) return parseCid(im.getAttribute('src'));
    return null;
  }
  function findCidByI(S, i) {
    if (!S || !S.zones) return null;
    for (const p of ['1', '2']) {
      const z = S.zones[p]; if (!z) continue;
      for (const zn of ['hand', 'field', 'trash', 'exile', 'deck', 'side']) {
        const arr = z[zn]; if (!arr) continue;
        for (const c of arr) if (String(c.i) === String(i)) return c.c;
      }
    }
    return null;
  }
  function handleTableCard(ci) {
    // 信息隐藏铁律：任何盖伏卡只显示卡背，绝不因本地缓存泄露
    if (ci.classList.contains('facedown')) { open(null, { facedown: true }); return; }
    let cid = ci.dataset && ci.dataset.cid;
    if (!cid && ci.dataset && ci.dataset.cardid) cid = findCidByI(getState(), ci.dataset.cardid);
    if (cid && getCards()[cid]) open(cid);
    else open(null, { facedown: true }); // 拿不到信息（如对方暗牌）也只显示卡背
  }

  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });

  window.LyceeDetail = { open, close, isOpen };
})();
