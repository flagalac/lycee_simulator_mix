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
  // 非模态浮层状态：锚点（点击位置）/ 移出延迟关闭定时器 / 刚打开的时间戳（用于排除打开那一次点击）
  let anchor = null, lastPointer = null;
  let leaveTimer = null, openedAt = 0;
  const LEAVE_MS = 280, PAD = 12, ANCHOR_GAP = 14;

  function clearLeave() { if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; } }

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
    // 鼠标移出面板 → 延迟关闭；延迟内移回 → 取消（非模态浮层的核心交互）
    const box = panel.querySelector('.dp-box');
    box.addEventListener('mouseleave', () => {
      clearLeave();
      leaveTimer = setTimeout(() => { leaveTimer = null; close(); }, LEAVE_MS);
    });
    box.addEventListener('mouseenter', clearLeave);
    // 卡图加载后尺寸才确定：重新夹一次，避免按 0 尺寸定位导致溢出视口
    panel.addEventListener('load', e => { if (e.target && e.target.tagName === 'IMG') place(); }, true);
    return panel;
  }

  // 把 .dp-box 放到锚点附近并夹进视口（右/下不够时翻转/上移），不再用 flex 居中
  function place() {
    if (!panel || panel.hidden) return;
    const box = panel.querySelector('.dp-box');
    if (!box) return;
    const w = box.offsetWidth || 0, h = box.offsetHeight || 0;
    const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
    const vh = window.innerHeight || document.documentElement.clientHeight || 768;
    const ax = anchor ? anchor.x : vw / 2, ay = anchor ? anchor.y : vh / 2;
    let left = ax + ANCHOR_GAP;
    if (left + w > vw - PAD) left = ax - w - ANCHOR_GAP;          // 右侧空间不够 → 翻到左侧
    left = Math.min(Math.max(PAD, left), Math.max(PAD, vw - w - PAD));
    let top = ay - 20;
    if (top + h > vh - PAD) top = vh - h - PAD;                   // 底部不够 → 上移
    top = Math.min(Math.max(PAD, top), Math.max(PAD, vh - h - PAD));
    box.style.left = Math.round(left) + 'px';
    box.style.top = Math.round(top) + 'px';
  }

  // ── Q&A 折叠状态：按卡号记在 localStorage（隐私模式下读写失败即降级为不记忆）──
  const QA_KEY = 'lycee_qa_open';
  function qaOpenSet() {
    try {
      const raw = window.localStorage.getItem(QA_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr.map(String) : []);
    } catch (e) { return new Set(); }
  }
  function qaSaveOpen(cid, on) {
    try {
      const s = qaOpenSet();
      if (on) s.add(String(cid)); else s.delete(String(cid));
      window.localStorage.setItem(QA_KEY, JSON.stringify(Array.from(s)));
    } catch (e) { /* 隐私模式/超配额：放弃持久化，不影响本次交互 */ }
  }
  function qaHTML(qa) {
    return '<div class="dp-qa">' +
      '<button type="button" class="dp-qa-toggle" aria-expanded="false" aria-controls="dpQaBody">Q&amp;A（点击展开）</button>' +
      '<div class="dp-qa-body" id="dpQaBody" hidden>' + esc(qa) + '</div></div>';
  }
  function bindQa(body, cid) {
    const tog = body.querySelector('.dp-qa-toggle'), qb = body.querySelector('.dp-qa-body');
    if (!tog || !qb) return;
    const apply = on => {
      qb.hidden = !on;
      tog.setAttribute('aria-expanded', on ? 'true' : 'false');
      tog.textContent = on ? 'Q&A（点击收起）' : 'Q&A（点击展开）';
    };
    apply(qaOpenSet().has(String(cid)));
    place();                         // 若上次是展开状态，先按展开高度定位
    tog.addEventListener('click', () => {
      const on = qb.hidden;
      apply(on);
      qaSaveOpen(cid, on);
      place();                       // 展开/收起后高度变化，重新夹进视口
    });
  }

  // 打开详情；opts.facedown 为真或拿不到卡数据时只显示卡背
  // opts.x / opts.y：调用方传入的锚点坐标（点击位置），决定浮层出现位置
  function open(cid, opts) {
    opts = opts || {};
    const p = ensure();
    const body = p.querySelector('.dp-content');
    clearLeave();
    anchor = (opts.x != null || opts.y != null)
      ? { x: opts.x != null ? opts.x : (lastPointer ? lastPointer.x : 0),
          y: opts.y != null ? opts.y : (lastPointer ? lastPointer.y : 0) }
      : (lastPointer ? { x: lastPointer.x, y: lastPointer.y } : null);
    openedAt = Date.now();
    // 常驻面板打开时，先收掉 extras.js 的临时 hover tip（两者不共存）
    if (window.LyceeExtras && typeof window.LyceeExtras.hideTip === 'function') window.LyceeExtras.hideTip();
    const c = cid ? getCards()[cid] : null;
    if (opts.facedown || !c) {
      body.innerHTML =
        '<div class="dp-backwrap"><img class="dp-back" src="' + back + '">' +
        '<div class="dp-backtxt">盖伏卡（信息隐藏，不显示任何内容）</div></div>';
      p.hidden = false;
      place();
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
      (c.qa && String(c.qa).trim() ? qaHTML(c.qa) : '') +
      '</div></div>';
    p.hidden = false;
    place();
    bindQa(body, cid);
  }
  function close() {
    clearLeave();
    if (panel) panel.hidden = true;
  }
  // 供 extras.js 的 hover tip 判定「常驻面板是否已打开」，避免两者同时弹出互相打架
  function isOpen() { return !!(panel && !panel.hidden); }

  // ── 拖拽抑制（#7）──
  // 拖拽 pointerup 后浏览器仍会派发 click，会被下面的捕获阶段委托截获并弹出面板。
  // 记录按下/抬起的位移，超过阈值视为拖拽，抑制其后短窗口内的 click（纯点击不受影响）。
  const DRAG_PX = 5, SUPPRESS_MS = 200;
  let pressAt = null, suppressClickUntil = 0;
  document.addEventListener('pointerdown', e => {
    lastPointer = { x: e.clientX, y: e.clientY };   // 无显式锚点时的兜底定位依据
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
  const at = e => ({ x: e.clientX, y: e.clientY });   // 锚点：让浮层贴着点击位置出现
  let openEvent = null;                                // 触发本次打开的那个 click（供外部点击关闭排除）
  document.addEventListener('click', e => {
    if (Date.now() < suppressClickUntil) return;   // 拖拽派生的 click：忽略，不弹面板
    // 卡组 tile（deckTile，仅有 hover tip，无左键动作）
    const dt = e.target.closest('.dtile');
    if (dt) { const cid = cidFromEl(dt); if (cid) { open(cid, at(e)); openEvent = e; } return; }
    // 桌面卡
    const ci = e.target.closest('.cardimg');
    if (ci) { handleTableCard(ci, e); openEvent = e; return; }
    // 构筑器列表卡图片（点图看详情，阻止冒泡以免误加卡）
    const im = e.target.closest('.crow img');
    if (im) {
      const cid = cidFromEl(im.closest('.crow'));
      if (cid) { e.stopPropagation(); open(cid, at(e)); openEvent = e; }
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
      // 'tapped' 必须显式列出（它不在服务端 ZONES 常量里）：漏了会让点击横置区卡片取不到卡号，
      // 只能显示卡背而非详情（详情面板是权威唯一救兵，务必保持全区域可达）
      for (const zn of ['hand', 'field', 'trash', 'exile', 'deck', 'side', 'tapped']) {
        const arr = z[zn]; if (!arr) continue;
        for (const c of arr) if (String(c.i) === String(i)) return c.c;
      }
    }
    return null;
  }
  function handleTableCard(ci, e) {
    const o = e ? at(e) : undefined;
    // 信息隐藏铁律：任何盖伏卡只显示卡背，绝不因本地缓存泄露
    if (ci.classList.contains('facedown')) { open(null, Object.assign({ facedown: true }, o)); return; }
    let cid = ci.dataset && ci.dataset.cid;
    if (!cid && ci.dataset && ci.dataset.cardid) cid = findCidByI(getState(), ci.dataset.cardid);
    if (cid && getCards()[cid]) open(cid, o);
    else open(null, Object.assign({ facedown: true }, o)); // 拿不到信息（如对方暗牌）也只显示卡背
  }

  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });

  // ── 点面板外部关闭（冒泡阶段；面板内部点击不关）──
  // 排除「刚打开面板的那一次点击」：该 click 在捕获阶段完成 open()，同一个事件对象随后
  // 冒泡到这里——用事件身份比对（openEvent === e）直接跳过，再以 openedAt 时间阈值兜底。
  document.addEventListener('click', e => {
    if (!isOpen()) return;
    if (e === openEvent) return;                      // 就是打开面板的那一次点击
    if (Date.now() - openedAt < 60) return;           // 同一点击的兜底阈值
    if (e.target.closest && e.target.closest('.dp-box')) return;
    close();
  });

  // 视口尺寸变化时重新夹紧，避免浮层跑到屏幕外
  window.addEventListener('resize', place);

  window.LyceeDetail = { open, close, isOpen };
})();
