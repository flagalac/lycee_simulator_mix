// Lycee Simulator Mix — extras.js（M1/M2/M3 收尾增强层，classic script）
// 职责：① 公开徽标 👁  ② 桌面卡 hover tip（与列表行一致，盖伏只显卡背）③ 卡组 tile 右键「删除此卡全部」
//       ④ S5 撤销入口常驻化（接管 app.js 顶栏 #btnUndo：启用态样式 + 无可撤销置灰）⑤ S5 观战者桌面只读标记
// 约束：不修改 app.js / rules.js / gallery.js / index.html；样式写在 style.css（本文件独占域），
//       仅通过 window.LyceeApp 契约与 DOM 观察接入。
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
    const map = { Star: 'cr_icon_06.gif', Snow: 'cr_icon_01.gif', Moon: 'cr_icon_02.gif', Flower: 'cr_icon_03.gif', Sky: 'cr_icon_04.gif', Sun: 'cr_icon_05.gif' };
    return 'icons/' + (map[a] || 'cr_icon_08.gif');
  };
  const esc = s => (window.LyceeApp && typeof window.LyceeApp.esc === 'function')
    ? window.LyceeApp.esc(s)
    : String(s == null ? '' : s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const $ = s => document.querySelector(s);

  // 卡背（与 app.js 同款 cardback.webp；用于盖伏卡与未知的对手暗牌）
  const BACK = 'cardback.webp';
  // 兼容两代卡背标记：旧版 SVG data URI 与新版 cardback.* 文件
  const isBackSrc = src => !!src && (String(src).indexOf('data:image/svg+xml') === 0
    || /(^|\/)cardback\.(webp|png|jpg)$/.test(String(src)));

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
      for (const zn of ['hand', 'field', 'trash', 'exile', 'deck', 'tapped']) {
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
    requestAnimationFrame(() => { badgeScheduled = false; updateBadges(); updateS5(); });
  }

  /* ══════════ ④ S5-a 撤销入口常驻化 ══════════ */
  // app.js 已把「↩撤销」作为常驻顶栏按钮追加（init() 里 mkTop(..., 'btnUndo')，见 app.js MK-TOP 段），
  // 因此本层**不重复造第二个按钮**：重复 id 非法，且会让 QA 的「死按钮扫描」多出一个必须有回执的可点元素。
  // 职责收缩为两点：① 给它加上高对比的 .extras-undo 样式 class（常驻可见 ≠ 淹没在一排灰按钮里）
  //               ② 无可撤销操作时置灰 + 写明原因的 title（原实现只有点击后的 alert）。
  const lyceeOp = () => (window.LyceeApp && typeof window.LyceeApp.op === 'function') ? window.LyceeApp.op : null;
  const UNDO_REFUSE = /无可撤销|期间有其他操作|无法撤销/;

  // 服务端的撤销栈 `hist` 在 sanitize() 里被 unset，前端拿不到真实栈深，只能从 log 反推。
  // ⚠️ 这里**刻意偏向「亮着」**：一个 op 常常写多条 log（同一次 move 里的多行动作附注都会 addLog），
  //    所以计数只会偏多不会偏少。宁可点下去由 app.js 提示「暂无可撤销的操作」，
  //    也绝不在真的还能撤销时把按钮置灰 —— 后者才是功能倒退。
  // 'restart' 会把双方 hist 清空，故遇到重新开局的日志本座位的计数必须跟着归零。
  function undoDepth(S, seat) {
    const log = (S && Array.isArray(S.log)) ? S.log : [];
    let d = 0;
    for (const e of log) {
      if (!e) continue;
      const m = String(e.m || '');
      if (/重新开局/.test(m)) { d = 0; continue; }
      if (e.p !== seat) continue;
      if (UNDO_REFUSE.test(m)) continue;                    // 被拒的 undo：不入栈，也不消耗一层
      if (/撤销上一步/.test(m)) d = d > 0 ? d - 1 : 0;      // 成功撤销：弹出一帧
      else d++;
    }
    return d;
  }

  // 顶层 mkTop 一次追加三个按钮（掷骰/硬币/撤销），故「#btnUndo 存在」= app.js 这一轮已经跑完。
  const findUndoBtn = () => document.getElementById('btnUndo');
  // #btnDice 存在但 #btnUndo 缺席 = app.js 已执行完却不再提供撤销按钮，此时才值得补一个兜底；
  // 少了这个前置条件，会在 app.js（module defer）执行之前误注入，等它跑完就变成两个撤销按钮。
  function undoBtnMissing() {
    return !findUndoBtn() && !!document.getElementById('btnDice') && !!$('#topbar');
  }
  function ensureUndoFallback() {
    // 顶栏分两层后（docs/18 §2.3）#topbar 是 block 容器：直挂进去的兜底按钮会另起一行，
    // 把断网时的顶栏顶成 3 行。挂进 #tbMain 才和 app.js 的 mkTop 落在同一条 flex 流里。
    const tb = $('#tbMain') || $('#topbar');
    if (!tb) return null;
    const b = document.createElement('button');
    b.id = 'btnUndoExtras'; b.className = 'extras-undo';
    b.textContent = '↩ 撤销'; b.title = '撤销本座位上一步';
    b.onclick = () => { const op = lyceeOp(); if (op) op({ op: 'undo' }); };   // 与 app.js doUndo 同协议路径
    tb.appendChild(b);
    return b;
  }

  function updateUndoBtn() {
    if (undoBtnMissing()) ensureUndoFallback();
    const btn = findUndoBtn();
    if (!btn) return;
    btn.classList.add('extras-undo');                       // 常驻入口要一眼可见
    const S = getState(), me = getMe();
    const screen = $('#tableScreen');
    if (!S || !me || !screen || screen.hidden) return;      // 大厅态：维持 app.js 的初始状态
    // 观战位必须保持 app.js applySeatGating() 置的灰（含它改写的门禁 title）——本层绝不重新启用，
    // 否则等于把 K 段「观战者玩家专属按钮进桌即禁用」的门禁拆掉。
    if (me.seat !== '1' && me.seat !== '2') return;
    const canUndo = undoDepth(S, me.seat) > 0;
    const wanted = canUndo ? (btn.dataset.tip || '撤销本座位上一步')
                           : '暂无可撤销的操作（本座位还没有产生过可撤销的操作）';
    // 只在真的变化时写：#topbar 的 MutationObserver 监听 disabled，无条件赋值会自激（写→观察→写→…）
    if (btn.disabled === canUndo) btn.disabled = !canUndo;
    if (btn.title !== wanted) btn.title = wanted;
  }

  /* ══════════ ⑤ S5-b 观战者只读标记（桌面水印）═════════ */
  // 顶栏已有 #watchBadge「观战中」小徽章（index.html + app.js applySeatGating），
  // 但眼睛落在桌布上时看不见它 —— 这里补一个桌面角标，避免误以为还能拖卡。
  let VEIL = null;
  function ensureVeil() {
    if (VEIL) return VEIL;
    const host = $('#tableWrap');
    if (!host) return null;                                  // #tableWrap 在 index.html 里，脚本位于 body 末故必存在
    VEIL = document.createElement('div');
    VEIL.id = 'specVeil'; VEIL.hidden = true;
    VEIL.innerHTML = '<span class="spec-tag">观战中 · 只读</span>' +
      '<span class="spec-sub">第三人视角：全部操作入口已禁用</span>';
    // ⚠️ 挂在 #tableWrap 而不是 #table：renderTable() 每次 renderTable 都 `t.innerHTML=''`，
    //    挂在 #table 里会被下一次重渲染抹掉。
    host.appendChild(VEIL);
    return VEIL;
  }
  function updateVeil() {
    const v = ensureVeil();
    if (!v) return;
    const me = getMe(), screen = $('#tableScreen');
    const inTable = !!screen && !screen.hidden && !!me && !!me.room;
    const spec = inTable && me.seat !== '1' && me.seat !== '2';   // 观战 seat='s'
    v.hidden = !spec;
  }

  /* ══════════ ⑥ v1.3 §12-A 回合・阶段按钮（兜底注入 + 状态同步 + 观战门禁）══════════
     契约：面包屑 `#turnBar` / `.turn-phase` 等 DOM 由 rules.js（代理 C）产出；
     本层只负责「三个按钮一定存在」+「置灰判定」+「观战门禁」，样式一律在 style.css。

     ── #turnBar 的写入归属（已登记缺陷「关掉规则辅助后 #turnBar 每帧闪一下」的修法）──
     同一个容器只能有一个「建节点的人」：
       · rules.js 在场且辅助开着 → 它**建**结构（每帧比对状态签名，签名不变就复用节点、零写入）
       · rules.js 缺席 / 辅助被关 → 本层**建**那三个按钮（带 data-extras-turn="1" 作归属标记）
     本层从此只改**自己建的**按钮的 disabled/title，绝不 remove 容器里的任何节点、绝不改它的 hidden
     （hidden 由 rules 管；rules 不在时由本层末尾那段 inTable 逻辑管）。
     之前两边都在同一次 tick 里写同一个容器（rules 清空 → 本层重建 → 下一 tick 再清空），
     节点 identity 每帧换一次，肉眼就是闪一下 —— 归属说清楚之后这条链自然断了。
     ── 绝不自动 warmup ──
     Master 2026-10-30 裁决：抽牌 ＝ 提示 + 一键。本层只给按钮绑 click，
     不监听 turnPass / phaseNext / 轮询回调去代劳抽牌（规则 1007 的「強制」约束的是玩家
     不能跳过，不是软件必须代抽）。 */
  const TURN_BTNS = [
    { id: 'btnPhaseNext', text: '下一阶段 ▸', op: 'phaseNext',
      tip: '宣布进入下一阶段（开始→主要→结束）。不是裁决器，对手有异议仍走手动' },
    { id: 'btnTurnPass', text: '回合结束', op: 'turnPass',
      tip: 'TP 交棒给对手、回合数 +1' },
    { id: 'btnWarmup', text: '抽牌（强制）', op: 'warmup',
      tip: '开始阶段的强制手順：从卡组抽 2 张（先攻第 1 回合抽 1）—— 需手动点，不会自动抽；一回合一次' },
  ];
  // lyceeOp() 复用 ④ 段（S5-a 撤销）已有的封装，不重复声明

  /* ── T-035：auto 模式下「与自动路径重复的手动入口」**条件渲染**（不输出节点，不是 CSS 隐藏）──
     判据只有一处，在 app.js：window.LyceeApp.hideManualEntries()（= autoResolveOn() && roomModeAuto()）。
     本层**不重新实现**那份判据 —— 两处各判一次迟早分叉（一处分叉就会出现「抽牌没了但下一阶段还在」
     这种半吊子状态）。取不到就 false：宁可不藏，也不把入口藏死。
     隐藏条件（最终口径）：hideManual() && turn.pending 存在。
       · turn.pending = 服务端已接管本回合的开始阶段（等玩家回答「是否自动重置全部」/ 正处 partial）。
       · 🚨 #btnPhaseNext **只在 pending 存在时**才不渲染 —— 没有 pending 时（主阶段 / 结束阶段）
         它是「主阶段 → 结束阶段」的唯一发送路径（服务端不会自动推），藏掉 = 死局。
     #btnTurnPass 永不在隐藏名单里（裁决 2-B 明确保留：对手时机的推进必须玩家点）。 */
  function hideManual() {
    const A = window.LyceeApp;
    const fn = (A && typeof A.hideManualEntries === 'function') ? A.hideManualEntries : null;
    if (fn) { try { const r = fn(); if (typeof r === 'boolean') return r; } catch (e) { /* 走兜底 */ } }
    return false;
  }
  function turnPendingOn() {
    const S = getState();
    const pd = (S && S.turn && S.turn.pending) || null;
    return !!(pd && typeof pd === 'object');
  }
  function hideTurnBtn() { return hideManual() && turnPendingOn(); }
  // 该被藏掉的按钮 id（#btnTurnPass 不在列：它是玩家唯一的交棒入口）
  const HIDEABLE_TURN_IDS = ['btnPhaseNext', 'btnWarmup'];
  // P1：auto 模式全量拒绝 warmup → 总是隐藏；btnPhaseNext 仍只在 pending 存在时隐藏（防 main→end 死局）
  const isHiddenTurnBtn = id => {
    if (!hideManual()) return false;
    if (id === 'btnWarmup') return true;
    return hideTurnBtn();
  };

    // 容器同样是「存在就用」：C 若已建 #turnBar，按钮就挂进它那条面包屑里，不另起一条
  function ensureTurnBar() {
    const exist = document.getElementById('turnBar');
    if (exist) return exist;
    // 同 ensureUndoFallback：进 #tbMain 的 flex 流，不留 block 独占行（docs/18 §2.3）
    const top = $('#tbMain') || $('#topbar');
    if (!top) return null;                       // 顶栏在 index.html 里静态存在，取不到说明不在桌面页
    const bar = document.createElement('span');
    bar.id = 'turnBar';
    bar.className = 'turn-bar';
    top.appendChild(bar);
    return bar;
  }
  // 容器是否归 rules.js：以「条里已经站着本层的兜底按钮」为事实优先判据
  // （本层一旦接管就不再让位，否则会跟 rules 抢同一个容器），否则看规则辅助是否开着。
  // 用 isEnabled() 而不是「有没有 #btnPhaseNext」：大厅态 rules 会把内容清空，
  // 那时若按按钮存在性判定，本层就会在大厅里凭空造出三枚灰按钮。
  function rulesOwnsBar() {
    const tb = document.getElementById('turnBar');
    if (!tb) return false;
    if (tb.querySelector('[data-extras-turn]')) return false;      // 本层已接管
    const R = window.LyceeRules;
    return !!(R && typeof R.isEnabled === 'function' && R.isEnabled());
  }
  function ensureTurnBtns() {
    /* 归属判据只有 rulesOwnsBar() 一份（= 容器里没有本层的兜底节点 + 规则辅助开着）。
       ⚠️ 旧版这里判的是「#btnPhaseNext 或 #btnTurnPass 在不在 DOM 里」。T-035 之后 #btnPhaseNext
          在「auto 模式 + turn.pending」这一档**根本不渲染**（rules.js 按条件渲染）—— 拿它当在场判据，
          pending 期间会误判成「rules 缺席」→ 本层兜底建出本来该藏起来的那两枚按钮，等于白藏。
          改用 rulesOwnsBar() 之后：rules 在场就一个都不建（它自己按同一判据渲染）。 */
    if (rulesOwnsBar()) return;
    const bar = ensureTurnBar();
    if (!bar) return;
    for (const d of TURN_BTNS) {
      if (document.getElementById(d.id)) continue;          // 已存在（谁建的都算）→ 不重复造
      if (isHiddenTurnBtn(d.id)) continue;                  // T-035：条件渲染 —— 根本不建这个节点
      const b = document.createElement('button');
      b.id = d.id; b.type = 'button';
      b.className = 'turn-btn';
      b.dataset.extrasTurn = '1';                           // 本层自建标记：接管范围只限这些
      b.textContent = d.text;
      b.dataset.tip = d.tip;
      b.title = d.tip;
      b.onclick = e => { e.stopPropagation(); if (b.disabled) return; const op = lyceeOp(); if (op) op({ op: d.op }); };
      bar.appendChild(b);
    }
  }

  // 置灰判定：S.turn.tp === me.seat 才可推进/交棒（契约冻结）；观战位一律置灰。
  // ⚠️ state.turn 缺失（旧房间 / 服务端尚未上线）时**也置灰**并写明原因：
  //    宁可让人看到「服务端未下发回合状态」，也不要让按钮在注定失败时亮着。
  function updateTurnUI() {
    /* T-035：auto 模式 + turn.pending → 本层自建的「抽牌 / 下一阶段」要从 DOM 里摘掉。
       条件渲染的真正含义就是「DOM 里查不到这个节点」（不是 display:none）——
       兜底创建方也必须把它撤下去，否则「规则辅助关掉 + auto 模式」时按钮照样冒出来。
       只摘本层自建的（data-extras-turn="1"）：rules.js 建的那些归它自己按同一判据重画。 */
    const bar0 = document.getElementById('turnBar');
    if (bar0 && hideManual()) {
      for (const id of HIDEABLE_TURN_IDS) {
        if (!isHiddenTurnBtn(id)) continue;
        const b = bar0.querySelector('#' + id + '[data-extras-turn]');
        if (b) b.remove();
      }
    }
    // 归属仲裁放在最前面：容器归 rules.js 时本层连一个属性都不写（详见本段开头的契约）。
    const bar1 = document.getElementById('turnBar');
    const mineInBar = !!(bar1 && bar1.querySelector('[data-extras-turn]'));
    if (!mineInBar && rulesOwnsBar()) return;
    /* 补按钮（幂等）：rules 缺席 / 辅助关闭时兜底注入；pending 消失后要把刚才被摘掉的两枚建回来。
       容器归 rules.js 的早退在上面 —— 那时 ensureTurnBtns 自己也会因为 rulesOwnsBar() 立刻返回。 */
    ensureTurnBtns();
    // 只接管本层自建的按钮；C 在场时 owned 为空 → 直接返回，一个 DOM 属性都不碰
    const owned = [];
    for (const d of TURN_BTNS) {
      const b = document.getElementById(d.id);
      if (b && b.dataset.extrasTurn === '1') owned.push({ d, b });
    }
    if (!owned.length) return;
    const S = getState(), me = getMe();
    const screen = $('#tableScreen');
    const inTable = !!screen && !screen.hidden;
    const isPlayer = !!me && (me.seat === '1' || me.seat === '2');
    const turn = (S && S.turn) || null;
    const tp = turn && turn.tp;
    const isTp = !!tp && isPlayer && tp === me.seat;
    const phase = turn && turn.phase;
    for (const { d, b } of owned) {
      if (!b.classList.contains('turn-btn')) b.classList.add('turn-btn');
      let on = isTp;
      // 只有开始阶段、且本回合还没抽过才有抽牌（规则 1005：一回合一次）
      if (d.op === 'warmup') on = on && phase === 'start' && !(turn && turn.drawn);
      const autoEndOnly = d.op === 'turnPass' && hideManual() && phase !== 'end';
      if (autoEndOnly) on = false;
      const disabled = !inTable || !on;
      // 只在变化时写：#topbar 上有 MutationObserver 监听 disabled，无条件赋值会自激
      if (b.disabled !== disabled) b.disabled = disabled;
      const tip = !disabled ? d.tip
        : !isPlayer ? '观战者无法操作（回合・阶段的推进由 1P/2P 玩家执行）'
        : !turn ? '服务端尚未下发回合状态（state.turn），暂不可用'
        : !isTp ? '只有回合玩家（TP）才能推进阶段 / 交棒'
        : autoEndOnly ? '自动模式下需先推进至结束阶段再交棒'
        : (turn.drawn ? '本回合已经抽过牌了（一回合一次）'
                           : '抽牌只在开始阶段执行');
      if (b.title !== tip) b.title = tip;
    }
    const bar = document.getElementById('turnBar');
    if (bar) {
      if (bar.hidden === inTable) bar.hidden = !inTable;
      const spec = inTable && !!me && !isPlayer;
      if (bar.classList.contains('turn-spec') !== spec) bar.classList.toggle('turn-spec', spec);
    }
  }

  function updateS5() { updateUndoBtn(); updateVeil(); updateTurnUI(); }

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
    m = /([a-z]+)_(\d+)([A-Z]?)_l\.(?:webp|jpg)/.exec(src); if (m) return m[1].toUpperCase() + '-' + m[2] + m[3];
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
    // 顶栏是运行时追加的（app.js 的 mkTop），#btnUndo 出现/被换掉的时机晚于本文件；
    // 且 applySeatGating() 会改写 disabled/title —— 两者都要在这边重新对齐。
    // ⚠️ 必须 subtree:true：顶栏分两层后（docs/18 §2.3）动态按钮都挂在 #tbMain 里，
    //    只观察 #topbar 的直接子节点收不到「#btnUndo 被插入 / disabled 被改写」，徽章会永远停在旧状态。
    const tb = $('#topbar');
    if (tb) new MutationObserver(scheduleBadges).observe(tb, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    updateBadges();
    updateS5();
    scheduleBadges();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.LyceeExtras = {
    update: () => { badgeKeyLast = null; updateBadges(); updateS5(); },
    hideTip, isTipOpen, closeMenu,
    removeCopies, tileCid, tileCount,
    undoDepth, updateUndoBtn, updateVeil,      // S5：供 QA / 其他层自查（纯读 + 幂等重画）
    updateTurnUI, ensureTurnBtns               // v1.3 §12-A：回合按钮的注入与置灰判定
  };
})();
