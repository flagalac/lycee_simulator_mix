// rules.js — M5 规则辅助层（差异化核心，纯前端可选开关，软辅助、绝不阻断操作）
// 原则：所有辅助可一键全关；关闭后零计算、零 UI 残留。禁用时行为与原版手动桌面一致。
// 接口：window.LyceeRules = { onState(S,me), setEnabled(bool), isEnabled() }
//   app.js（Hy3-A）会在 pollState/renderTable 后调用 window.LyceeRules?.onState?.(S, me)
//   同时用 MutationObserver 兜底，确保 LyceeApp 尚未就绪/未接线时也不报错。
(function () {
  'use strict';

  const LS_KEY = 'lycee_rules_enabled';
  let enabled = localStorage.getItem(LS_KEY);
  enabled = (enabled === null) ? true : (enabled === '1');   // 默认开启辅助

  let bar = null;
  let dismissed = new Set();      // 被用户“点击忽略”的 cost 卡号（会话内有效）
  let turnOverride = null;        // 当前回合本地手动覆盖（仅 UI，不发 op）
  let lastScheduled = false;
  let renderSeq = 0;              // #table 重渲染序号：每次重渲染都要重画角标（否则会被 renderTable 抹掉）
  let uiEpoch = 0;                // 本地 UI 变更序号（忽略列表 / 回合覆盖 / 开关）
  let lastKey = null;             // 上一次成功 update 的状态指纹（去重）
  let lastRunAt = 0;              // 上次真正执行的时间戳（兜底心跳，防止外部数据晚到导致永久跳过）

  // 所有由本文件注入的 DOM 统一标记，便于一次性清理
  const INJECTED_SEL = '.rule-badge, [data-rules-dom]';

  // 格位字母 → 列号（0=左 1=中 2=右，各自视角）。官方 6 格：AF/DF 共用同一套列号，
  // 故 G/J 同列、H/K 同列、I/L 同列。两位玩家点对称，所以「我左列」正对「对方右列」。
  const COL_OF = { G: 0, H: 1, I: 2, J: 0, K: 1, L: 2 };

  // ══ S2 · 同序列 / 相邻 / 同列 判定 ══════════════════════════
  // 几何依据：rule/lycee_verture_rule_text_all.txt 635-687「配置例Ｂ」的 4 行 × 3 列
  //   ＡＢＣ 相手のＤＦ ／ ＤＥＦ 相手のＡＦ ／ ＧＨＩ 自分のＡＦ ／ ＪＫＬ 自分のＤＦ
  // 即：屏幕自上而下 = 相手DF / 相手AF / 自分AF / 自分DF，左右 3 列共用同一组「列」。
  // 本项目 SLOTS 是**持有者视角**标签，两位玩家屏幕左右镜像，
  // 所以「我第 c 列」的正面是「敌第 2-c 列」—— 与既有 COL_OF 的战斗配对口径同一套。
  //   ROW_OF：0=AF(前卫) 1=DF(后卫)；SLOT_GRID[行][列] → 持有者视角字母
  const ROW_OF = { G: 0, H: 0, I: 0, J: 1, K: 1, L: 1 };
  const SLOT_GRID = [['G', 'H', 'I'], ['J', 'K', 'L']];
  const foeSeat = s => (s === '1' ? '2' : '1');
  const knownSlot = s => typeof s === 'string' && Object.prototype.hasOwnProperty.call(ROW_OF, s);

  // 「这张卡名义上占着哪一格」：只有 field 上的卡有格位。
  //   场上卡 → c.slot
  //   其余一律 null —— 横置区（zones.tapped）是卡效横放暂存区，卡不占格位、也没有 fromSlot
  //   （v1.6 契约 docs/13 §3.2：已行动＝field 上 char 且 r=1，角色从来没离开过格子，所以不需要折算）
  function fieldRefOf(f) {
    const c = f.c || {};
    if (f.zone === 'field') return knownSlot(c.slot) ? { seat: f.seat, slot: c.slot } : null;
    return null;
  }

  /**
   * 某座位某格位的规则关系集合（纯几何，与 state 内容无关）。
   * P4（docs/19 §4-2）：优先走 `LyceeEngine.geom.relations()` 的统一坐标系，引擎缺失时回落到
   * 下面的 slotsRelatedLegacy（手拼实现，形状一字不改）。**签名与返回形状冻结**：
   *   slotsRelated(state, seat, slot) -> {order:[], adj:[], col:[]}
   * @param {object} state 服务端 state（仅用于保持接口形状，判定本身是纯几何）
   * @param {'1'|'2'} seat 「持有者视角」的座位：格位**归属**哪一方（不是观察者）
   * @param {string} slot G/H/I(AF左中右) 或 J/K/L(DF左中右)
   * @returns {{order:Array,adj:Array,col:Array}} 每项形如 {seat, slot}
   */
  function slotsRelated(state, seat, slot) {
    const E = engine();
    if (!E || !E.geom || typeof E.geom.relations !== 'function') return slotsRelatedLegacy(state, seat, slot);
    // ⚠️ 第一个参数是「观察者」，与本函数的 seat（格位归属座位）**不是一回事**。
    // 高亮必须落在「我看到的桌面」上（docs/19 §2.2 的 rxc 是 me 视角列），所以观察者
    // 固定取当前玩家 me.seat；没有 me（观战 's' / LyceeApp 未就绪）时退 '1'（= 配置例Ｂ 的读法）。
    // 用 ref.seat 当观察者会让「选中对手的卡」时整块高亮左右翻面、与卡片实际位置错开一格。
    const me = getMe();
    const obs = (me && (me.seat === '1' || me.seat === '2')) ? me.seat : '1';
    // 引擎必须与主流程隔离：它一旦抛错，异常会顺着 applyRelations → updateAssist → update → tick
    // 一路冒到 rAF 回调，整帧的角标 / 牌堆 / 回合条统统不刷新，且每 700ms 复现一次未捕获异常。
    // catch 到就回落手拼实现 —— 回落本身就是完整的正确降级，不要吞掉之后什么都不做。
    try {
      const rel = E.geom.relations(obs, seat, slot);
      if (rel && rel.self) return { order: rel.order, adj: rel.adj, col: rel.col };
    } catch (e) { /* 引擎内部故障 → 走下面的旧实现 */ }
    return slotsRelatedLegacy(state, seat, slot);      // 非法输入（引擎给 self:null）/ 抛错同样回落
  }

  // 原手拼实现（保留原样，引擎缺文件时的唯一依靠）：jsdom / 老缓存都可能没有 web/engine/*.js。
  function slotsRelatedLegacy(state, seat, slot) {
    const res = { order: [], adj: [], col: [] };
    if (!knownSlot(slot) || (seat !== '1' && seat !== '2')) return res;
    const col = COL_OF[slot], row = ROW_OF[slot], foe = foeSeat(seat);
    const mine = (r, c) => ({ seat, slot: SLOT_GRID[r][c] });
    const theirs = (r, c) => ({ seat: foe, slot: SLOT_GRID[r][2 - c] });   // 镜像：我的第 c 列对敌第 2-c 列
    // 同序列（660-673）：持有者视角同一行的另两格（ABC/DEF/GHI/JKL 各为一行）
    for (const s of SLOT_GRID[row]) if (s !== slot) res.order.push({ seat, slot: s });
    // 相邻（684-687「前後左右１マス」）：不含对角、不含自身。
    //   左/右：同行相邻列（到边就没有）；AF 行的前方跨过中线到对方 AF 行，DF 行的后方是桌外。
    if (col > 0) res.adj.push(mine(row, col - 1));
    if (col < 2) res.adj.push(mine(row, col + 1));
    res.adj.push(row === 0 ? theirs(0, col) : mine(0, col));   // 前：AF→敌 AF 同列 ／ DF→自己 AF 同列
    if (row === 0) res.adj.push(mine(1, col));                 // 后：AF→自己 DF 同列 ／ DF 的后方在桌外
    // 同列（640-647）：「縦方向に並んだ**４つ**の相手と自分のフィールドを列と呼称します」＋
    // 「列の指定は相手の場のフィールドも含みます」＋ 配置例Ｂ「ＡＤＧＪ，ＢＥＨＫ，ＣＦＩＬはそれぞれ同列」。
    //   即一列是**纵向 4 格**：相手DF / 相手AF / 自分AF / 自分DF —— 我方 AF 与 DF 的同列伙伴同样算同列，
    //   只标敌方格会漏掉一半（"オーダーステップ/オーダーチェンジ" 之外的纵向效果全都靠这条）。
    res.col.push(mine(1 - row, col));                 // 我自己另一行的同列伙伴（AF↔DF）
    res.col.push(theirs(0, col), theirs(1, col));     // 敌方 AF / DF 的同列两格（镜像列 2-c）
    return res;
  }

  function clearInjected(root) {
    const scope = root || document;
    if (!scope || !scope.querySelectorAll) return;
    scope.querySelectorAll(INJECTED_SEL).forEach(e => e.remove());
  }
  function touchUI() { uiEpoch++; }

  // ── 防御式读取 LyceeApp（可能未就绪）──
  const getState = () => (window.LyceeApp && typeof window.LyceeApp.getState === 'function') ? window.LyceeApp.getState() : null;
  const getMe    = () => (window.LyceeApp && typeof window.LyceeApp.getMe === 'function') ? window.LyceeApp.getMe() : null;
  const getCards = () => (window.LyceeApp && typeof window.LyceeApp.getCards === 'function') ? window.LyceeApp.getCards() : {};
  const lyceeOp  = () => (window.LyceeApp && typeof window.LyceeApp.op === 'function') ? window.LyceeApp.op : null;

  // ── 引擎桥（docs/19 §4-5 静默降级）──────────────────────────────────────
  // window.LyceeEngine 可能整块缺失：jsdom 测试用 HTML 字符串构造页面、不执行外链脚本；
  // 老缓存里也可能还是「没有 engine/ 目录」的那一版。取不到就返回 null，
  // 所有调用点必须把它当成「没有引擎」走旧逻辑 —— 不许抛错、不许 console.error。
  function engine() {
    const E = window.LyceeEngine;
    return (E && typeof E === 'object') ? E : null;
  }

  function aIcon(a) {
    if (window.LyceeApp && typeof window.LyceeApp.attrIcon === 'function') return window.LyceeApp.attrIcon(a);
    const map = { Star: 'cr_icon_06.gif', Snow: 'cr_icon_01.gif', Moon: 'cr_icon_02.gif', Flower: 'cr_icon_03.gif', Sky: 'cr_icon_04.gif', Sun: 'cr_icon_05.gif' };
    return 'icons/' + (map[a] || 'cr_icon_08.gif');
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, m =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }
  const $ = s => document.querySelector(s);

  // ── 顶栏真实高度 → CSS 变量 --tbH（P0：style.css 的 #logPanel 用 calc(var(--tbH) + 4px) 定位）──
  // 顶栏在窄屏会折成两/三行（#tbMain 的 flex-wrap），写死的 52px 会让 #logPanel 越过顶栏下沿、
  // 把整块 #ruleExpl 盖住（实测 1024×700：logPanel 的 top 52 < 顶栏实际高度）。
  // 所以高度只能实测：每次 update 写一次（顶栏内容变了高度就变），resize 再补一次。
  // ⚠️ `if (h > 0)` 不能去掉：jsdom 的 getBoundingClientRect() 恒返回 0，
  //    没这道闸就会把 --tbH 写成 0px，让日志面板直接贴到视口顶端（测试里看不出来，真机上才炸）。
  function syncTopbarH() {
    const tb = $('#topbar'); if (!tb) return;
    const h = Math.round(tb.getBoundingClientRect().height);
    if (h > 0) document.documentElement.style.setProperty('--tbH', h + 'px');
  }

  // ── 总开关 & 顶栏指示器注入 ──
  function buildBar() {
    bar = document.createElement('span');
    bar.id = 'ruleBar';
    bar.innerHTML =
      '<label class="rule-toggle"><input type="checkbox" id="ruleChk"> 规则辅助</label>' +
      '<span id="ruleTurn" class="rule-ind" hidden></span>' +
      '<span id="ruleDeck" class="rule-ind" hidden></span>' +
      '<span id="ruleRel" class="rule-rel" hidden></span>' +
      '<button id="ruleSort" class="rule-btn" hidden>整理</button>';
    // 顶栏已分两层（docs/18 §2.3）：规则条属于对局常驻区，必须进 #tbMain 而不是 #topbar，
    // 否则会排在「⋯ 更多」下拉之后、被下拉的绝对定位盖住。
    const top = $('#tbMain') || $('#topbar');
    if (top) top.appendChild(bar);

    // 顶栏防抖（docs/18 §5.3）：按卡解释 / 几何说明 / 位置指定都不参与 #topbar 流式布局，
    // 改挂 #tableWrap 右上角的只读浮层。选中卡牌时不再撑高顶栏 → fit() 缩放不再上下跳动。
    // 三者刻意做成兄弟（relIndicator() 每次整块重写 #ruleRel 的 innerHTML，塞进去会被下一帧覆盖）；
    // 整排 pointer-events:none，只用 textContent 写可见文本、绝不写 title（hover 永不触发）。
    const hint = document.createElement('div');
    hint.id = 'ruleHintFloat';
    hint.className = 'rule-hint-float';
    hint.innerHTML =
      // P4：按卡解释（docs/19 §4-3）
      '<span id="ruleExpl" class="rule-expl" hidden></span>' +
      // docs/19 §9.6：几何说明用可见文本承载（不再是 title）
      '<span id="ruleGeom" class="rule-geom" hidden></span>' +
      // T-007：位置指定只读提示
      '<span id="rulePos" class="rule-pos" hidden></span>';
    const wrap = $('#tableWrap');
    if (wrap) wrap.appendChild(hint);
    buildTurnBar(top);
    const chk = $('#ruleChk');
    if (chk) { chk.checked = enabled; chk.onchange = e => setEnabled(e.target.checked); }
    const sort = $('#ruleSort');
    if (sort) sort.onclick = doSort;
  }

  // P1-A 面包屑容器：只建一次（不随 700ms 重绘反复插入），靠 hidden + 幂等重写内容保持最新。
  // 刻意不打 data-rules-dom 标记：clearInjected(document) 会把它整个删掉，
  // 而 clearAll 只是「隐藏」，两者语义不同 —— 容器必须常驻才能被下次 update 复用。
  // 装载顺序（index.html）：rules.js 排在 extras.js 之前，所以容器通常由本层建；
  // extras.js 的 ensureTurnBar() 是「存在就用」，谁先都不至于出现两条 #turnBar。
  // 但**内容归属**另算：辅助关闭时容器归 extras（见 clearTurnBar 上方那段契约）。
  function buildTurnBar(top) {
    if (!top || $('#turnBar')) return;
    const tb = document.createElement('span');
    tb.id = 'turnBar';
    tb.className = 'turn-bar';
    tb.hidden = true;
    top.appendChild(tb);
  }

  function setEnabled(v) {
    enabled = !!v;
    localStorage.setItem(LS_KEY, enabled ? '1' : '0');
    touchUI(); lastKey = null;
    if (!enabled) clearAll();
    else update();
  }
  function isEnabled() { return enabled; }

  // 关闭 / 离开桌面：清掉所有辅助 DOM 与指示器（仅保留开关本身）
  function clearAll() {
    clearInjected(document);
    clearRelations(document);          // S2：关系高亮也必须随开关一并消失，不能残留在 .slot-cell 上
    hideRel();
    const hf = $('#ruleHintFloat');
    if (hf) hf.hidden = true;
    if (bar) {
      const t = $('#ruleTurn'), d = $('#ruleDeck'), s = $('#ruleSort');
      if (t) t.hidden = true;
      if (d) d.hidden = true;
      if (s) s.hidden = true;
    }
    clearTurnBar();
  }
  function hideRel() { const r = $('#ruleRel'); if (r) { r.hidden = true; r.innerHTML = ''; } }
  /* P1-A：关闭辅助 / 离开桌面时面包屑条整体收起并清空（不许残留任何注入内容）
     ── #turnBar 的归属契约（已登记缺陷「关掉规则辅助后 #turnBar 每帧闪一下」的修法）──
     本层（rules.js）负责：**建**面包屑结构（.turn-no/.turn-phase/#btnPhaseNext/#btnTurnPass）。
     extras.js 负责：本层缺席或辅助关闭时**兜底建**同名三按钮（带 data-extras-turn="1"），
                     并且只改自己那些按钮的 disabled/title —— 它从不碰别人的节点。
     所以本层清场前必须先看归属：条里若已经站着 extras 的兜底按钮，说明这个容器此刻不归本层，
     一个节点都不许删。否则每 tick 就是「本层 innerHTML='' → extras 重建 → 下一 tick 再 '' 」，
     节点 identity 每帧换一次，肉眼就是闪一下（700ms 轮询的频率）。 */
  function clearTurnBar() {
    const tb = $('#turnBar');
    if (!tb) return;
    if (tb.querySelector('[data-extras-turn]')) { turnBarKey = null; return; }   // 已移交 extras：不碰 DOM
    // 已经是「空的 + 收起」目标态就什么都不写：innerHTML='' 即便节点本来就是空的也算一次 childList 变更，
    // 而 #topbar 上挂着 MutationObserver，这种空写会白白打满观察回调。
    if (turnBarKey === null && tb.hidden && !tb.firstChild) return;
    turnBarKey = null;
    if (tb.firstChild) tb.innerHTML = '';
    if (!tb.hidden) tb.hidden = true;
  }

  // 状态指纹：用于同一状态的重复触发早退（BLOCKER-1 附带）
  // 含 renderSeq —— 保证 renderTable 重建 DOM 后一定会重画角标（否则会被重渲染抹掉）
  function stateKey(S, seat) {
    const parts = [renderSeq, uiEpoch, dismissed.size, turnOverride || '-', seat,
      S.first || '-', (S.log || []).length];
    // P1：回合/阶段只来自 S.turn，服务端改了它却没动任何卡时也必须重画面包屑
    // （否则「交棒后阶段变了但界面没变」）。wakeup 是私密名单，只取长度避免指纹泄露信息。
    parts.push('T:' + (S.turn ? `${S.turn.no || 0}|${S.turn.tp || '-'}|${S.turn.phase || '-'}` : '-'));
    // T-035：回合条上两枚按钮的有无取决于「auto 隐藏」开关与 turn.pending，二者都不在上面的字段里 ——
    // 不把它们算进指纹，关掉顶栏开关 / pending 从 wakeup 变 partial 时本层会早退不重画
    // （表现就是「点了开关，按钮没回来」）。
    const pd = (S.turn && S.turn.pending && typeof S.turn.pending === 'object') ? S.turn.pending : null;
    parts.push('PD:' + (pd ? `${pd.type || '-'}:${pd.seat || '-'}:${pd.ts || 0}` : '-'));
    parts.push('HM:' + (hideManual() ? 1 : 0));
    const wk = S.wakeup || {};
    parts.push('W:' + ((wk['1'] || []).length) + ':' + ((wk['2'] || []).length));
    const zp = S.zones || {};
    for (const p of ['1', '2']) {
      const z = zp[p] || {};
      const hand = z.hand || [], field = z.field || [];
      parts.push('h' + p + ':' + hand.length + ':' + hand.map(c => c.i).join(','));
      parts.push('f' + p + ':' + field.length + ':' +
        field.map(c => `${c.i},${c.x || 0},${c.y || 0},${c.f ? 1 : 0}${c.r ? 1 : 0}`).join(','));
      for (const zn of ['trash', 'exile', 'deck', 'tapped']) parts.push(zn[0] + p + ((z[zn] || []).length));
    }
    // 选中集合：app.js 的 selected 不入 state，只有把它算进指纹，
    // 「选中变了但服务端没变」这种最常见的情况才会触发关系高亮重算
    const selIds = Array.from(document.querySelectorAll('#table .cardimg.sel'))
      .map(im => (im.dataset && im.dataset.cardid) || '').sort().join(',');
    parts.push('sel:' + selIds);
    return parts.join('|');
  }

  // ── 状态更新主入口 ──
  // app.js 在 pollState 与 renderTable 两处调用 onState，叠加 #table MutationObserver 兜底，
  // 单次状态更新会触发 3 次：rAF 合并 + 指纹去重后实际只算 1 次。
  function update(force) {
    // 顶栏高度是「贴着顶栏下沿」的 #logPanel 的唯一依据，且它不归本层的状态指纹管
    // （顶栏高度变化 ≠ state 变化），所以放在所有早退分支之前，每次都测一次。
    syncTopbarH();
    if (!enabled) { lastKey = null; clearAll(); return; }   // 关闭即早退（既有语义不变）
    const S = getState(), me = getMe();
    const tableEl = $('#tableScreen');
    const inTable = tableEl && !tableEl.hidden;
    if (!inTable) { lastKey = null; clearAll(); return; }      // 大厅时完全隐藏辅助
    if (!S) return;
    const now = Date.now();
    const seat = (me && (me.seat === '1' || me.seat === '2')) ? me.seat : '1';
    const key = stateKey(S, seat);
    // 同指纹且在心跳窗口内 → 早退；2s 心跳兜底（卡表等外部数据晚到时自愈）
    if (!force && key === lastKey && (now - lastRunAt) < 2000) return;
    lastKey = key; lastRunAt = now;
    const isPlayer = !!(me && (me.seat === '1' || me.seat === '2'));
    if (bar) {
      const t = $('#ruleTurn'), d = $('#ruleDeck'), s = $('#ruleSort');
      if (t) t.hidden = false;
      if (d) d.hidden = false;
      if (s) s.hidden = !isPlayer;
    }
    const hintFloat = $('#ruleHintFloat');
    if (hintFloat) hintFloat.hidden = false;
    updateTurn(S);
    updateTurnBar(S, seat, isPlayer);   // P1-A：回合・阶段面包屑（只认 S.turn，绝不猜）
    updateDeck(S, seat);
    updateAssist(S, seat);
    // T-007：位置指定提示与「按卡解释」同刷新节奏（选中态已计入 stateKey 指纹）。
    // 关开关 / 离桌不会走到这里（上面两个早退分支会 clearAll → clearRelations → posIndicator(null)）。
    posIndicator(posSelected(S));
  }

  // 回合指示器：先攻来自 S.first（可靠）；当前回合尝试从日志识别，可手动切换（本地 UI）
  function detectCur(S) {
    const log = S.log || [];
    for (let i = log.length - 1; i >= 0; i--) {
      const m = log[i].m || '';
      if (/回合/.test(m)) {
        const p = log[i].p;
        if (p === '1' || p === '2') return p;
        if (/1P|先攻.*1|1の/.test(m)) return '1';
        if (/2P|2の/.test(m)) return '2';
      }
    }
    return null;
  }
  function updateTurn(S) {
    const first = S.first;
    const pl = S.players || {};
    const firstName = first ? (pl[first] || ('P' + first)) : '未定';
    const cur = turnOverride || detectCur(S) || first || '1';
    const el = $('#ruleTurn');
    if (!el) return;
    el.innerHTML = `先攻 <b>${esc(firstName)}</b> ｜ 当前 <b class="cur">P${cur}</b> <span class="hint">（点此切换）</span>`;
    el.onclick = () => { turnOverride = (cur === '1') ? '2' : '1'; touchUI(); update(true); };
  }

  // ══ P1-A · 回合／フェイズ 面包屑条（规则 944-1065）══════════
  // 事实来源只有 S.turn（冻结契约）。既有的 turnOverride（#ruleTurn「点此切换」，本地手动覆盖）
  // 继续只喂老指示器；两者一旦冲突，**一律以 S.turn.tp 为准** —— 本条从不读 turnOverride，
  // 也不从日志猜回合（猜错会把「下一阶段」发给错误的一方，比不显示更糟）。
  function turnInfo(S) {
    const t = S && S.turn;
    if (!t || typeof t !== 'object') return null;
    const tp = (t.tp === '1' || t.tp === '2') ? t.tp : null;
    if (!tp) return null;
    const no = Number(t.no);
    // 主阶段宣言权（规则 0522）：服务端 turn.mainPri。老房间没有这个键 → 归 TP（与后端 ensureTurn 同口径）。
    const mainPri = (t.mainPri === '1' || t.mainPri === '2') ? t.mainPri : tp;
    return {
      no: (no > 0 ? Math.floor(no) : 0),
      tp,
      mainPri,
      phase: Object.prototype.hasOwnProperty.call(PHASE_ZH, t.phase) ? t.phase : null,
      // 本回合抽牌手順是否已执行（服务端 turn.drawn）。老房间没有这个字段 → false。
      drawn: !!t.drawn,
      // T-035 / T-034 契约：回合开始的重置确认（{type:'wakeup'|'partial', seat:'1'|'2', ts:<int>}）。
      // 老房间 / manual 模式没有这个键 → null（整块不画，绝不猜）。
      // ⚠️ seat 被服务端规整成**字符串**（ensureTurn 只认 '1'/'2'），所以这里也只收字符串。
      pending: (function () {
        const pd = (t.pending && typeof t.pending === 'object') ? t.pending : null;
        if (!pd) return null;
        const ty = (pd.type === 'wakeup' || pd.type === 'partial') ? pd.type : null;
        const st = String(pd.seat == null ? '' : pd.seat);
        if (!ty || (st !== '1' && st !== '2')) return null;
        return { type: ty, seat: st, ts: Number(pd.ts) || 0 };
      })(),
    };
  }

  // 交棒权限：优先用 LyceeApp.canTurnPass（另一个代理 B 负责导出），
  // 但它可能还没上线 / 抛错 / 返回非布尔 —— 任何一种都静默兜底到 S.turn.tp === me.seat，
  // 绝不因为缺这个函数而报错或把按钮永久置灰。
  function canTurnPass(S, seat) {
    const fn = (window.LyceeApp && typeof window.LyceeApp.canTurnPass === 'function')
      ? window.LyceeApp.canTurnPass : null;
    if (fn) { try { const r = fn(); if (typeof r === 'boolean') return r; } catch (e) { /* 走兜底 */ } }
    const t = turnInfo(S);
    return !!(t && t.tp === seat);
  }

  function opSend(o) { const fn = lyceeOp(); if (fn) fn(o); }

  /* T-035（docs/46 §2.4 裁决 2-B）：auto 模式下「与自动路径重复的手动入口」**条件渲染**（不输出节点，
     不是 CSS 隐藏）。判据只在 app.js 一份：window.LyceeApp.hideManualEntries()（= autoResolveOn() &&
     roomModeAuto()）。本层**不重新实现**判据 —— 两处各判一次迟早分叉（一处分叉就会出现
     「抽牌没了但下一阶段还在」这种半吊子状态）。取不到就 false（宁可不藏，也不把入口藏死）。 */
  function hideManual() {
    const A = window.LyceeApp;
    const fn = (A && typeof A.hideManualEntries === 'function') ? A.hideManualEntries : null;
    if (fn) { try { const r = fn(); if (typeof r === 'boolean') return r; } catch (e) { /* 走兜底 */ } }
    return false;
  }

  let turnBarKey = null;    // 上次写入 #turnBar 的完整 HTML：内容未变就不重画（幂等且保焦点）
  function updateTurnBar(S, seat, isPlayer) {
    const tb = $('#turnBar');
    if (!tb) return;
    const t = turnInfo(S);
    // 服务端还没下发 S.turn（旧房间 / 未开局）：不臆测、不注入，整条收起。
    if (!t) { clearTurnBar(); return; }

    const isTP = !!isPlayer && t.tp === seat;
    const tpCls = isTP ? 'turn-tp' : 'turn-ntp';
    const sideTxt = isPlayer ? (isTP ? '自己的回合' : '对手的回合') : '观战';
    const phases = PHASES.map(p =>
      `<span class="turn-phase${t.phase === p.k ? ' turn-phase-cur' : ''}" data-phase="${p.k}">${esc(p.zh)}</span>`
    ).join('<span class="turn-arrow">→</span>');

    // 抽牌待办（スタートフェーズの手順，強制）。只提示、绝不自动抽牌：点了才发 op。
    // ⚠️ 2026-10-30 Master 反馈「强制抽牌 与 抽 2 张按钮功能重复」：
    //    旧版是「实心红 chip 说明 + 旁边一枚 '抽牌（2 枚）' 按钮」，两枚东西长得都像按钮、
    //    说的是同一件事，玩家会以为要先点提示再点按钮。现在**只留一枚** ——
    //    这枚按钮本身就是那条待办：红底、带「强制」、点了就抽；抽完换成灰 chip「本回合已抽牌」。
    let todo = '';
    if (isTP && t.phase === 'start') {
      if (t.drawn) {
        todo = `<span class="turn-done" title="${esc('本回合的抽牌手順已执行（一回合一次）；' +
          '要到下个回合的开始阶段才会再有')}">本回合已抽牌</span>`;
      } else if (hideManual()) {
        /* T-035（§0 隐藏规则最终口径）：auto 模式下抽牌由服务端在回合开始自动执行；
           P1（2026-12-31 P0 后端对齐）：auto 模式全量拒绝手动 warmup，按钮不再渲染。
           manual 模式（开关关掉 / 房间 manual）原样渲染，一字不改（裁决 2-D）。
           这里只隐藏**按钮**：上面「本回合已抽牌」那枚灰 chip 是状态回执、不是手动入口，保留。 */
        todo = '';
      } else {
        const n = (t.no === 1 && S.first === seat) ? 1 : 2;   // 規則 1011：先攻の１回合目は1 张
        todo =
          `<button type="button" id="btnWarmup" class="turn-btn turn-todo" title="${esc(
            '执行抽牌（只有点击时才抽，绝不自动执行）｜' + RULE_WARMUP + DISCLAIMER)}">` +
          `抽牌 ${n} 张（强制）</button>`;
      }
    }

    // 下一阶段：主要阶段看「谁持有主阶段宣言权」（规则 0522 双边流转），其余看 TP
    const myMainTurn = (t.phase === 'main' && t.mainPri === seat);
    let nxDis = '', nxT = '';
    if (!isPlayer) { nxDis = ' disabled'; nxT = '观战者不能推进阶段｜' + RULE_TURN + DISCLAIMER; }
    else if (!t.phase) { nxDis = ' disabled'; nxT = '阶段未知（S.turn.phase 不是 start/main/end）｜' + RULE_TURN + DISCLAIMER; }
    else if (t.phase === 'end') { nxDis = ' disabled'; nxT = '结束阶段是最后一个阶段；要结束回合请用「回合结束（交棒）」｜' + DISCLAIMER; }
    else if (t.phase === 'main' && !myMainTurn) {
      nxDis = ' disabled';
      nxT = '现在是 P' + t.mainPri + ' 的主阶段宣言时机（TP 结束后会给 NTP 一次宣言窗口）｜' + RULE_TURN + DISCLAIMER;
    } else if (!isTP && !myMainTurn) {
      nxDis = ' disabled';
      nxT = '非回合玩家（对手的回合）不能推进阶段，只有 TP 可以｜' + RULE_TP + DISCLAIMER;
    } else if (myMainTurn && !isTP) {
      nxT = '结束你的主阶段宣言窗口（结束主阶段，进入结束阶段）｜' + RULE_TURN + DISCLAIMER;
    } else {
      nxT = (t.phase === 'main'
        ? '结束主阶段宣言 → 把主阶段宣言权交给对手（对方也结束后进入结束阶段）｜'
        : '推进到下一阶段（开始 → 主要 → 结束 → 回合结束时）｜') + RULE_TURN + DISCLAIMER;
    }
    // 主阶段窗口提示：只有「权不在 TP 手上」时才需要显示（TP 自己的主阶段不用提醒）
    const mainChip = (t.phase === 'main' && t.mainPri !== t.tp)
      ? `<span class="turn-done" title="${esc('规则 0522 的主阶段双边流转：TP 已结束宣言，现在轮到 NTP 决定是否宣言或结束主阶段')}">主阶段窗口：P${t.mainPri}</span>`
      : '';

    // 回合结束（交棒）：只有 TP 可用（canTurnPass 未导出时按 S.turn.tp 兜底）
    let psDis = '', psT = '';
    if (!isPlayer) { psDis = ' disabled'; psT = '观战者不能结束回合｜' + RULE_PASS + DISCLAIMER; }
    else if (!canTurnPass(S, seat)) { psDis = ' disabled'; psT = '只有 TP（自己的回合）可以交棒｜' + RULE_TP + '／' + RULE_PASS + DISCLAIMER; }
    else if (hideManual() && t.phase !== 'end') {
      psDis = ' disabled';
      psT = '自动模式下需先推进至结束阶段再交棒（当前：' + (PHASE_ZH[t.phase] || t.phase || '?') + '）｜' + RULE_PASS;
    }
    else { psT = '结束回合并变更 TP（TP 变更＝新回合开始）｜' + RULE_PASS + DISCLAIMER; }

    /* マリガン（引き直し，规则 934-935）：开局一次性。
       出现条件严格跟服务端 mulliganPrecheck() 对齐，避免「按钮点了被拒」：
         ① 第 1 回合 + 开始阶段（规则 908 把它列为开局手順第 5 步）
         ② 自己还没用过（S.mulligan[seat]）
         ③ 还没动过牌（场/宣言/墓地/除外/盾 都为空）
         ④ 手牌非空
       ⚠️ 这四个条件都必须进下面的 html 字符串 —— 它是幂等渲染的「状态签名」，
          少一个字段就会「状态变了但按钮不出现/不消失」。 */
    let mgBtn = '';
    if (isPlayer && t.no === 1 && t.phase === 'start' && !(S.mulligan && S.mulligan[seat])) {
      const zsm = (S.zones || {})[seat] || {};
      const actedM = ['field', 'decl', 'trash', 'exile', 'shield'].some(k => ((zsm[k] || []).length > 0));
      if (!actedM && ((zsm.hand || []).length > 0)) {
        mgBtn = `<button type="button" id="btnMulligan" class="turn-btn turn-todo" title="${esc(
          '把手牌全部放回卡组、洗牌、重新抽同样张数（开局每人只能用 1 次）｜' + DISCLAIMER)}">` +
          `マリガン（换牌）</button>`;
      }
    }

    /* T-035「下一阶段」（§0 隐藏规则最终口径）：只在 `hideManual() && !!t.pending` 时不渲染 ——
       pending 存在 = 开始阶段的重置确认窗口，start → main 由 wakeupAll / wakeupDone 承担。
       🚨 **没有 pending 时必须渲染**：主阶段是双边流转，服务端不会自动推，phaseNext 的唯一发送路径
       就是这枚按钮 —— auto 模式一律藏掉 = 主阶段永远进不了结束阶段 = 死局。
       manual 模式原样保留（裁决 2-D）。
       ⚠️ 这里是**条件渲染**（不输出节点），不是 CSS 隐藏：DOM 里查不到 #btnPhaseNext 才算真的藏住了。 */
    const nxBtn = (hideManual() && t.pending) ? ''
      : `<button type="button" id="btnPhaseNext" class="turn-btn"${nxDis} title="${esc(nxT)}">下一阶段</button>`;

    /* T-035：回合开始的重置确认（T-034 契约 turn.pending）在回合条上的入口。
       · pending.type='partial'（我选了「部分重置」）→ 「重置完毕，进入主要阶段」→ {op:'wakeupDone'}
         这张卡在 partial 期间**必须有**：服务端此时拒绝 phaseNext，没有它就再也进不了 main（死局）。
       · pending.type='wakeup'（还没回答）→ 「重置确认…」→ 重新打开被 Esc / 点遮罩关掉的确认弹窗。
         弹窗本体在 app.js（openWakeupPrompt），本层只给入口，不造第二套弹窗。
       只给 pending.seat 本人（服务端也只接受本人发起的三个 op）。 */
    let pdBtn = '';
    if (isPlayer && t.pending && t.pending.seat === seat) {
      if (t.pending.type === 'partial') {
        pdBtn = `<button type="button" id="btnWakeupDone" class="turn-btn turn-todo" title="${esc(
          '部分重置已做完（或你决定就这样）→ 进入主要阶段｜' + DISCLAIMER)}">重置完毕，进入主要阶段</button>`;
      } else if (t.pending.type === 'wakeup') {
        pdBtn = `<button type="button" id="btnWakeupAsk" class="turn-btn turn-todo" title="${esc(
          '打开「是否自动重置全部角色」的确认弹窗（关闭弹窗不会替你回答，随时可以再打开）｜' + DISCLAIMER)}">重置确认…</button>`;
      }
    }

    const html =
      `<span class="turn-no">回合 <b>${t.no || '-'}</b></span>` +
      `<span class="turn-sep">│</span>` +
      `<span class="${tpCls}" title="${esc(RULE_TP + DISCLAIMER)}">TP：${t.tp}P（${esc(sideTxt)}）</span>` +
      `<span class="turn-sep">│</span>` +
      `<span class="turn-phases" title="${esc(RULE_TURN + DISCLAIMER)}">${phases}</span>` +
      mainChip +
      todo +
      mgBtn +
      pdBtn +
      nxBtn +
      `<button type="button" id="btnTurnPass" class="turn-btn"${psDis} title="${esc(psT)}">回合结束（交棒）</button>`;

    /* 幂等闸门（不要再加 opacity 过渡糊过去 —— 那只是把闪烁变成淡入淡出，根因还在）。
       上面这串 html 是本条的**状态签名**的完整形式：它只由
       {回号 t.no, TP t.tp, 阶段 t.phase, 本回合是否已抽 t.drawn, 是否 TP 视角 isTP, 是否玩家 isPlayer,
        先攻是否为本人（决定 warmup 抽 1 还是 2 张）, 是否 auto 隐藏（hideManual）, turn.pending}
       决定，一个字段变了就会拼出不同字符串，
       全都一样时拼出来的必定逐字节相同。所以「字符串相等」= 「签名不变」，
       命中就直接复用现有 DOM 节点（连 disabled 都不用重写，因为它已经在上一轮写好了）。
       额外要求 own：条里此刻必须还站着**本层**的常驻按钮且没有 extras 的兜底节点。extras 兜底接管时
       会把节点换成带 data-extras-turn 自己的，此时 html 相同也不能早退，否则本层永远收不回容器。
       ⚠️ 归属判据原来钉的是 #btnPhaseNext —— T-035 之后它在「auto 模式 + turn.pending」这一档
          根本不渲染（§0 隐藏规则最终口径），拿它当归属判据会在这段时间里退化成「每 tick 都重写
          innerHTML」（等价于把「每帧闪一下」那个已登记缺陷请回来，也会打掉 L-U31 的 childList=0）。
          #btnTurnPass 两边都常驻（裁决 2-B 明确保留交棒），改钉它。 */
    const own = !!tb.querySelector('#btnTurnPass') && !tb.querySelector('[data-extras-turn]');
    if (html === turnBarKey && own) return;
    turnBarKey = html;
    if (tb.hidden) tb.hidden = false;      // 只在真的收起时才写属性，省一次无意义的 attribute 变更
    tb.innerHTML = html;
    // 首发即绑 handler：innerHTML 一落地立刻挂上，不存在「先插入后绑定」的空窗（死按钮扫描据此通过）
    const b1 = $('#btnPhaseNext');
    if (b1) b1.onclick = e => { e.stopPropagation(); if (b1.disabled) return; opSend({ op: 'phaseNext' }); };
    const b2 = $('#btnTurnPass');
    if (b2) b2.onclick = e => { e.stopPropagation(); if (b2.disabled) return; opSend({ op: 'turnPass' }); };
    const b3 = $('#btnWarmup');
    if (b3) b3.onclick = e => { e.stopPropagation(); if (b3.disabled) return; opSend({ op: 'warmup' }); };
    const bM = $('#btnMulligan');
    if (bM) bM.onclick = e => { e.stopPropagation(); if (bM.disabled) return; opSend({ op: 'mulligan' }); };
    // T-035：partial 模式（自己选的「部分重置」）→ 收尾进主要阶段
    const bWD = $('#btnWakeupDone');
    if (bWD) bWD.onclick = e => { e.stopPropagation(); if (bWD.disabled) return; opSend({ op: 'wakeupDone' }); };
    // T-035：重新打开被 Esc / 点遮罩关掉的重置确认弹窗（弹窗本体在 app.js 的 openWakeupPrompt）
    const bWA = $('#btnWakeupAsk');
    if (bWA) bWA.onclick = e => {
      e.stopPropagation();
      const A = window.LyceeApp;
      if (A && typeof A.openWakeupPrompt === 'function') A.openWakeupPrompt();
    };
  }

  // 卡组剩余张数预警
  function updateDeck(S, seat) {
    const n = (S.zones[seat] && S.zones[seat].deck) ? S.zones[seat].deck.length : 0;
    const el = $('#ruleDeck');
    if (!el) return;
    el.hidden = false;
    // 「（已空）」与数字 0 重复，且是内部调试口径（docs/18 §5）。warn0 的红色警示类保留 —— 那才是
    // 玩家真正需要看到的信号；文案只留数字。
    if (n === 0) { el.className = 'rule-ind warn0'; el.textContent = `牌堆 0`; }
    else if (n <= 5) { el.className = 'rule-ind warn5'; el.textContent = `牌堆 ${n}（将尽）`; }
    else { el.className = 'rule-ind'; el.textContent = `牌堆 ${n}`; }
  }

  // ── S2 可视化：三个关系 class 施加到 .slot-cell ──
  // 冻结类名（不可改）：rel-order / rel-adj / rel-col
  const REL_KINDS = ['order', 'adj', 'col'];
  const REL_CLS = { order: 'rel-order', adj: 'rel-adj', col: 'rel-col' };
  // ⚠️ 面向玩家的文案一律不写规则行号（Master 2026-11-02 明确要求）。规则出处只留在
  //   代码注释与 docs/ 里给开发者看 —— 玩家读「规则 640-658」既无从核对，只是噪声。
  //   要解释某条判定，用「是什么」而不是「第几行」：同列 / 相邻 / 同序列 各自那句白话就是解释。
  const REL_TITLE = {
    order: '同序列：效果使用者视角的同一行（AF 3 格 / DF 3 格）',
    adj:   '相邻：前后左右各 1 格，不含对角、不含自身',
    col:   '同列：与对面点对称对位的列（对方 AF・DF 两格）',
  };
  const REL_LABEL = { order: '同序列', adj: '相邻', col: '同列' };   // 顶栏图例的短标签
  const DISCLAIMER = '（辅助提示，仅供参考，不代替裁定）';

  // ══ P1 · 回合／フェイズ・使用代价 ══
  const PHASES = [
    { k: 'start', zh: '开始' },
    { k: 'main',  zh: '主要' },
    { k: 'end',   zh: '结束' },
  ];
  const PHASE_ZH = { start: '开始', main: '主要', end: '结束' };
  const RULE_TURN   = '回合进行：回合开始时 → 开始阶段 → 主要阶段 → 结束阶段 → 回合结束时';
  const RULE_TP     = 'TP＝当前回合玩家（自己的回合）／NTP＝非回合玩家（对手的回合）';
  const RULE_PASS   = 'TP 变更即视为新回合开始';
  const RULE_WARMUP = '抽牌：从卡组抽 2 张（强制）。先攻玩家第 1 回合只抽 1 张';
  // 冻结 class 名（P1，交样式代理 D）：
  //   #turnBar / .turn-no / .turn-sep / .turn-tp / .turn-ntp / .turn-phases /
  //   .turn-phase / .turn-phase-cur / .turn-arrow / .turn-todo / .turn-btn /
  //   .pay-t / .pay-t-off / .pay-t-ico

  // 选中的卡来自 app.js 私有的 `selected`，只能从 DOM 上的 .cardimg.sel 反读。
  // 注意：app.js 只在 renderTable 时把 selected 写回 class，所以本层追随的是「已渲染出来的选中态」，
  // 与卡图自己的 .sel 描边完全同步（不会一个出来一个没出来）。
  // 选中项：ref（名义占格）+ 卡对象 f.c + 卡号。ref 仍由 fieldRefOf 决定（只有场地卡有格位），
  // 另外两栏是 P4 按卡解释要用的（卡号 → cards.json → 效果文本 → 关心的关系）。
  function selectedItems(S) {
    const out = [];
    const imgs = document.querySelectorAll('#table .cardimg.sel');
    for (const im of imgs) {
      const id = im.dataset && im.dataset.cardid; if (!id) continue;
      const f = findCardObj(S, id); if (!f) continue;
      const ref = fieldRefOf(f); if (!ref) continue;
      out.push({ ref, c: f.c, id });
    }
    return out;
  }

  // ── P4 · 按卡解释（docs/19 §4-3）────────────────────────────────────────
  // 这张卡的效果文本**关心**哪几类关系（LyceeEngine.effects.parse(card).rels）。
  // 返回 null = 「没有引擎 / 卡数据查不到 / 卡无 eff / 三类全 false」→ 调用方退回旧行为（三类全亮）。
  // 注意 rels 是「效果文本里出现过同列/隣接/同オーダー」的意思，不是几何结论 —— 只用来决定高亮哪几类。
  function caredKinds(card) {
    const E = engine();
    if (!E || !E.effects || typeof E.effects.parse !== 'function') return null;
    if (!card || card.c == null) return null;
    const cards = getCards();
    const cd = cards ? cards[card.c] : null;
    if (!cd) return null;
    // 同 slotsRelated：parse 目前不抛（契约 §3.2 明写「任何输入不得抛」），但这里不赌实现。
    // 抛了就当成「这张卡没有可解释的关心项」→ 调用方走旧行为（三类全亮），不影响主流程。
    let pr = null;
    try { pr = E.effects.parse(cd); } catch (e) { return null; }
    if (!pr || !pr.rels) return null;
    const r = pr.rels;
    if (!(r.col || r.adj || r.order)) return null;     // 全 false：卡没有关系类效果 → 旧行为
    return { order: !!r.order, adj: !!r.adj, col: !!r.col };
  }

  // docs/19 §9.6 遗留项：把 validate.explainRelations() 的 3 行几何说明接进「按卡解释」区域。
  // ⚠️ 文案铁律 / U-E11：引擎给的是「同列（规则 640-658）：B E H K」这类人读文本，
  //    行号只允许留在代码注释与 docs/，显示前必须先剥掉（只留「是什么」，不留「第几行」）。
  //    两段式：先整段删「（规则 …）」括号，再兜底删任何残留的「规则+数字」。
  function stripRuleNums(s) {
    return String(s == null ? '' : s)
      .replace(/[（(]\s*规则[^）)]*[）)]/g, '')
      .replace(/规则\s*[0-9０-９][0-9０-９\-\s、，,]*/g, '')
      .trim();
  }

  // 取选中卡所在格位的几何说明（同列 / 同オーダー / 隣接，字母为配置例Ｂ 的固定屏幕系）。
  // 引擎整块缺失 / validate 不在 / 任何输入异常 → 静默返回 []，绝不抛错、不 console.error。
  // ⚠️ 观察者 obs 的取法与 slotsRelated() 完全一致：me.seat 或退 '1'，否则字母表会镜像错位。
  // ⚠️ 两层护栏不混：这里是**几何层**（col/order 含自身）的人读说明，剥行号后原样展示；
  //    桌面点亮的格由 applyRelations() 单独算（不含自身），本函数一个格都不改、不减 self。
  function geomExplain(ref) {
    const E = engine();
    if (!E || !E.validate || typeof E.validate.explainRelations !== 'function' || !E.geom) return [];
    if (!ref) return [];
    const me = getMe();
    const obs = (me && (me.seat === '1' || me.seat === '2')) ? me.seat : '1';
    let ex;
    try { ex = E.validate.explainRelations(E.geom, obs, ref.seat, ref.slot); }
    catch (e) { return []; }
    const lines = (ex && Array.isArray(ex.lines)) ? ex.lines : [];
    return lines.map(stripRuleNums).filter(Boolean);
  }

  // 幂等核心：每次都对全部 12 个 .slot-cell 重算期望态并写满（有则加、无则删），
  // 不做增量累加 —— 所以 700ms 一次的全量重绘既不会残留也不会叠加。
  // P4：`want` 的算法多了「按卡过滤」这一层 —— 每张选中卡各自问 caredKinds()，
  //      命中的那几类才施加；caredKinds 返回 null（无引擎 / 卡不关心任何关系）时维持旧行为（三类全亮）。
  function applyRelations(S, mySeat) {
    const cells = Array.from(document.querySelectorAll('#table .slot-cell'));
    if (!cells.length) { relIndicator(null); explIndicator(null); return; }
    const items = selectedItems(S);
    const want = new Map();                       // "seat|slot" -> {order,adj,col}
    // 本次选中卡「关心」的并集：只喂顶栏 #ruleExpl，不参与判定。三键全 false = 没有任何一张卡声明关心项。
    const cared = { order: false, adj: false, col: false };
    for (const it of items) {
      const rel = slotsRelated(S, it.ref.seat, it.ref.slot);
      const only = caredKinds(it.c);              // null → 该卡不声明关心项，三类全亮
      for (const k of REL_KINDS) {
        if (only && !only[k]) continue;           // 卡不关心这一类：一个格都不加
        if (only) cared[k] = true;
        for (const t of rel[k]) {
          // 高亮的语义是「哪些**其他**格会被这张卡的效果影响」，不是「几何同集合里有谁」：
          // 引擎的 col/order 含自己（几何定义要求完整），但自己那格已经有 .cardimg.sel 描边，
          // 再叠 rel-col 的 inset box-shadow 会和选中态打架、并被误读成「本格也是目标」。
          // legacy 实现的 col/order 本来就不含自己 → 这个 continue 在降级路径上是 no-op，两条路都安全。
          if (t.seat === it.ref.seat && t.slot === it.ref.slot) continue;
          const key = t.seat + '|' + t.slot;
          const e = want.get(key) || { order: false, adj: false, col: false };
          e[k] = true; want.set(key, e);
        }
      }
    }
    const tally = { order: 0, adj: 0, col: 0 };
    for (const cell of cells) {
      const key = (cell.dataset.seat || '') + '|' + (cell.dataset.slot || '');
      const w = want.get(key);
      const on = [];
      for (const k of REL_KINDS) {
        const cls = REL_CLS[k], want_ = !!(w && w[k]);
        // 只在真的变化时切换：避免自己触发 #table 的 MutationObserver(class) 回环
        if (cell.classList.contains(cls) !== want_) cell.classList.toggle(cls, want_);
        if (want_) { on.push(k); tally[k]++; }
      }
      if (on.length) {
        cell.dataset.rel = on.join(' ');                   // 机器可读：QA 断言 / UI 代理复合选择器用
        cell.setAttribute('title', on.map(k => REL_TITLE[k]).join('｜') + DISCLAIMER);
      } else {
        if (cell.dataset.rel) delete cell.dataset.rel;
        if (cell.hasAttribute('title')) cell.removeAttribute('title');
      }
    }
    relIndicator(items.length ? tally : null);
    /* P1：`#ruleExpl` 只在**恰好选中 1 张**卡时出现。
       多选时 cared 是各卡关心项的并集，文案里的「此卡」已经不成立 —— 实测选中 A（关心同列）
       与 B（不关心任何关系）时，顶栏写「此卡关心：同列」，桌面却因为 B 走「三类全亮」兜底
       而亮了 adj/order，两处对不上。按 §1-3「无法准确解释时宁可不显示」，≥2 张一律收起。 */
    const showCared = (items.length === 1 && (cared.order || cared.adj || cared.col)) ? cared : null;
    // 几何说明与「此卡关心」同一出现条件（恰好 1 张且该卡声明关心项）；多选 / 引擎缺失一并收起。
    const geomLines = showCared ? geomExplain(items[0].ref) : [];
    explIndicator(showCared, geomLines);
  }

  // 清空关系 class（关开关 / 离开桌面）：必须把三个类名与 data-rel / title 一起摘干净
  function clearRelations(root) {
    const scope = root || document;
    if (!scope || !scope.querySelectorAll) return;
    scope.querySelectorAll('.slot-cell').forEach(c => {
      for (const k of REL_KINDS) c.classList.remove(REL_CLS[k]);
      if (c.dataset.rel) delete c.dataset.rel;
      if (c.hasAttribute('title')) c.removeAttribute('title');
    });
    relIndicator(null);
    explIndicator(null);       // P4：关开关 / 离开桌面时「此卡关心」也一并收起，不许残留
    posIndicator(null);        // T-007：位置指定提示同属辅助层，一并收起（hidden + textContent 归零）
  }

  // 顶栏关系图例：只写「哪一类 + 几格」（表格里的 .slot-cell 是 pointer-events:none，
  // 悬浮 tooltip 出不来，所以「看得见的依据」必须落在这里）。
  // ⚠️ 这一行整排 pointer-events:none（style.css 的 .rule-rel-chip / #ruleExpl），
  //    所以 chip 上写 title 是死代码 —— 不要为了「补一句解释」往这里加 title。
  //    文案本身不带规则行号（Master 2026-11-02），语义由 REL_LABEL 的白话承担。
  function relIndicator(tally) {
    const el = $('#ruleRel'); if (!el) return;
    if (!tally || !(tally.order || tally.adj || tally.col)) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = REL_KINDS
      .filter(k => tally[k])
      .map(k => `<span class="rule-rel-chip ${REL_CLS[k]}">${esc(REL_LABEL[k])} ${tally[k]} 格</span>`)
      .join('') + `<span class="rule-rel-note">${esc(DISCLAIMER)}</span>`;
  }

  // P4 · 按卡解释的顶栏文案（docs/19 §4-3）：「此卡关心：同列 / 相邻」。
  // 只有「选中卡的效果文本确实命中了关系类关键词」时才出现（cared 为 null 就整条 hidden）——
  // 三类全 false 的卡（含无 eff 的）说明它压根不吃几何关系，此时不该凭空多出一条说明。
  // 用 textContent 而非 innerHTML：内容里没有任何需要标记的结构，少一次 HTML 解析、也就少一个注入面。
  // docs/19 §9.6：几何说明改由兄弟节点 #ruleGeom 以**可见文本**承载（不再是 title）。
  // #ruleExpl / #ruleRel / .slot-cell 整排 pointer-events:none，往这些节点写 title 是死代码，
  // hover 永不触发；可见文本节点不依赖 pointer 事件，真正看得见，U-E11 也能直接扫到文本节点。
  function explIndicator(cared, geomLines) {
    const el = $('#ruleExpl'), geo = $('#ruleGeom');
    // 收起时两个容器一起清零：#ruleExpl 的 textContent / title 必须归零（U-E09 多选态要求
    // textContent==='' 且 title===null），#ruleGeom 的可见文本也不能残留上一张卡的格位字母。
    if (!cared || !(cared.order || cared.adj || cared.col)) {
      if (el) { el.hidden = true; el.textContent = ''; el.removeAttribute('title'); }
      if (geo) { geo.hidden = true; geo.textContent = ''; }
      return;
    }
    if (el) {
      el.hidden = false;
      el.textContent = '此卡关心：' + REL_KINDS.filter(k => cared[k]).map(k => REL_LABEL[k]).join(' / ');
      // 故意不再写 el.title：pointer-events:none 的 title 是死代码，几何说明已搬到可见的 #ruleGeom。
    }
    if (geo) {
      const lines = (geomLines && geomLines.length) ? geomLines : [];
      if (!lines.length) { geo.hidden = true; geo.textContent = ''; return; }
      geo.hidden = false;
      // 可见文本、不是 title：每行都经 geomExplain → stripRuleNums 剥过行号（U-E11 扫文本节点会命中）。
      // 同列 / 同オーダー / 隣接 是引擎 explainRelations() 的原文术语，原样保留不翻中文，
      // 既忠实于引擎结果，也不会与 #ruleExpl 的中文「同序列 / 相邻」关心项文案撞词。
      geo.textContent = '此格几何：\n' + lines.join(' ｜ ');
    }
  }

  // ══ T-007 · 位置指定结构化信息：只读软辅助提示（#rulePos）════════════════════
  // 消费 LyceeEngine.effects.parse(card).posGrids（T-007；已包含契约 v2 / v3）。
  // 语义由 Master 2026-11-06 裁决并同日修正：● 可出、○ 与 － 不可出；
  // 只做「是什么」的解释：前列/后列 × 左中右 + 可否出场，仍不讲「哪一方场地」（⚠️ 待确认）。
  // v1 基础设施（#rulePos 节点 / gating / 静默降级 / CSS）原样保留，仅文案按 v2 → v3 升级。
  // 不做 seat/slot 映射、不做格位高亮、不做规则判定、不替玩家自动结算（AGENTS.md §0）。
  // 规则书全文原无该图形记法定义（T-002 考古），语义以 Master 裁决为准。
  // ⚠️ #ruleBar 这一排 pointer-events:none，往节点写 title 是死代码（hover 永不触发）：
  //    一律用 textContent 写可见文本，U-E11 扫 body 文本节点也能直接看到。
  // 位置指定是卡效文本的属性，与卡当前是否在场（有无格位）无关，故不套用
  // selectedItems() 的 fieldRefOf 过滤 —— 那条是桌面关系高亮专用的，套上去会让
  // 手牌里的位置指定卡永远不显示提示。出现条件仍与「按卡解释」一致：
  // 同一 DOM 来源 .cardimg.sel，恰好选中 1 张。
  function posSelected(S) {
    const out = [];
    const imgs = document.querySelectorAll('#table .cardimg.sel');
    for (const im of imgs) {
      const id = im.dataset && im.dataset.cardid; if (!id) continue;
      const f = findCardObj(S, id); if (!f) continue;
      out.push({ c: f.c, id });
    }
    return out;
  }

  // 引擎整块缺失 / effects 不在 / parse 不在 / T-005 尚未落盘（parsePosSpec 未导出）
  // → 静默返回 []，绝不抛错、不 console.error，页面其余部分照常渲染。
  function posGridsOf(item) {
    const E = engine();
    if (!E || !E.effects || typeof E.effects.parse !== 'function') return [];
    if (typeof E.effects.parsePosSpec !== 'function') return [];
    if (!item || !item.c || item.c.c == null) return [];        // 盖伏 / 无卡号
    const cards = getCards();
    const cd = cards ? cards[item.c.c] : null;
    if (!cd) return [];
    let pr = null;
    try { pr = E.effects.parse(cd); } catch (e) { return []; }
    const g = pr && pr.posGrids;
    return Array.isArray(g) ? g : [];
  }

  // 契约 v2 / v3（Master 2026-11-06 裁决 + 同日修正；已包含契约 v2 / v3）：
  //   ／ 或 / 分两段 → 左段 = 前列(front)、右段 = 后列(back)；每段第 0/1/2 字符 = 左 / 中 / 右列。
  //   ● = 可以出 → placeable；○ 与 － = 不能出 → forbidden；unknown 恒 []（未知字符走 ok:false）。
  // 「可出与否」只认引擎的 placeable / forbidden / unknown，UI 不自己判字符、不臆造列位；
  // cells[].mark 仅提供原图形字符用于显示。仍不映射 A~L 字母、不讲「哪一方场地」（Master 未指定）、
  // 不点亮格子、不阻断、不替玩家自动结算（AGENTS.md §0）。
  // ⚠️ 不使用 validCount / invalidCount：那是纯语法计数，与「可否出场」无关（v3 明令）。
  const BAND_ZH = { front: '前列', back: '后列' };
  const COL_ZH  = { left: '左', center: '中', right: '右' };

  // 单个网格 → v3 语义行；返回 '' = 无法解释（引擎未落语义字段 / 形状非 2×3 / 字段不全），
  // 调用方退回「原图 + 具体格位以裁定为准」，绝不猜格位、绝不把 ● / ○ 判反。
  function posSemanticLine(g) {
    const cells = (g && Array.isArray(g.cells)) ? g.cells : [];
    if (!cells.length) return '';
    const hasSem = !!(g && (Array.isArray(g.placeable) || Array.isArray(g.forbidden) || Array.isArray(g.unknown)));
    if (!hasSem) return '';                    // 静默降级：不抛错、不 console.error、不自己判字符
    const kindOf = new Map(), bandOf = new Map(), colOf = new Map();
    const put = (arr, kind) => {
      for (const e of (arr || [])) {
        if (!e || e.r == null || e.c == null) continue;
        const k = Number(e.r) + '|' + Number(e.c);
        kindOf.set(k, kind);
        if (BAND_ZH[e.band]) bandOf.set(k, BAND_ZH[e.band]);
        if (COL_ZH[e.col]) colOf.set(k, COL_ZH[e.col]);
      }
    };
    put(g.placeable, '可出');
    put(g.forbidden, '不可出');
    put(g.unknown, '待确认');                 // v3 恒 []；防御性保留，绝不猜成可出 / 不可出
    for (const cell of cells) {
      if (!cell || typeof cell !== 'object') return '';
      const k = Number(cell.r) + '|' + Number(cell.c);
      // 任何一格缺 band/col/kind（非 2×3 形状时引擎把 band/col 填 null）→ 不臆造列位，整条退回降级文案
      if (!kindOf.has(k) || !bandOf.has(k) || !colOf.has(k)) return '';
    }
    const bands = new Map();
    for (const cell of cells) {
      const r = Number(cell.r), c = Number(cell.c), k = r + '|' + c;
      const mark = String(cell.mark == null ? '' : cell.mark);
      const band = bandOf.get(k), col = colOf.get(k), kind = kindOf.get(k);
      if (!bands.has(band)) bands.set(band, new Map());
      bands.get(band).set(c, col + mark + kind);
    }
    const lines = [];
    for (const [band, cols] of bands) {
      lines.push(band + ' ' + Array.from(cols.keys()).sort((a, b) => a - b).map(c => cols.get(c)).join(' / '));
    }
    return lines.join('；');
  }

  function posText(grids) {
    const parts = [];
    for (const g of grids) {
      if (!g || g.ok !== true) continue;
      const raw = stripRuleNums(g.raw);
      const sem = posSemanticLine(g);
      // U-E11：玩家可见字符串一律不含「规则+数字」；stripRuleNums 再兜一层。
      // 正常路径 = 带相对语义的只读提示（v3 例：位置指定：前列 左●可出 / …；后列 …）；
      // 无法解释时退回原图 + 免责，保留 v1「以裁定为准」措辞，且不误报可出格数。
      parts.push(sem || ((raw || '') + '（具体格位以裁定为准）'));
    }
    return parts.length ? stripRuleNums('位置指定：' + parts.join(' ｜ ')) : '';
  }

  // 出现条件：恰好选中 1 张、该卡 posGrids 非空且至少一项 ok===true。
  // 多选 / 引擎缺失 → 此处收起；关总开关 / 离桌 → clearRelations() 里 posIndicator(null) 收起。
  // 刻意不碰 #ruleExpl / #ruleGeom 的 textContent 语义（U-E04 / U-E09 依赖），
  // 也不改 slotsRelated() 返回形状与桌面点亮逻辑。
  function posIndicator(items) {
    const el = $('#rulePos');
    if (!el) return;
    const one = (items && items.length === 1) ? items[0] : null;
    const text = one ? posText(posGridsOf(one)) : '';
    if (!text) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = text;       // 可见文本，不是 title（整排 pointer-events:none）
  }

  // 在 #table 的某张卡容器（zone）上叠加角标；坐标与卡图一致（同属 zone，绝对定位）
  function addBadge(im, cls, html, title, onClick) {
    const zone = im.parentElement;
    if (!zone) return;
    const b = document.createElement('div');
    b.className = 'rule-badge ' + cls;
    b.dataset.rulesDom = '1';
    // ⚠️ 必须把 right 置成 auto，否则「CSS right:2px + 内联 left」同时生效且 width:auto
    //   → 盒子被左右两边同时钉住而拉伸（实测 [T] 角标宽 702px，正好是场地行宽，
    //     整条可点、吃掉底下所有拖拽起点）。只有 width 非 auto 时 right 才会被忽略，
    //    style.css 旧注释写的「ltr 下 right 会被忽略」是错的。
    // 用 translateX(-100%) 贴到卡图右缘：不依赖角标自身宽度，也就不需要写死 width。
    const cx = parseFloat(im.style.left) || 0;
    const cw = parseFloat(im.style.width) || 0;
    b.style.right = 'auto';
    b.style.left = (cw ? cx + cw - 2 : cx) + 'px';
    b.style.top = im.style.top;
    b.style.transform = 'translateX(-100%)';
    if (title) b.title = title;
    b.innerHTML = html;
    if (onClick) b.onclick = onClick;
    zone.appendChild(b);
    return b;      // P1-B：调用方要按角标类型微调定位 / pointer-events
  }

  function findCardObj(S, cardid) {
    for (const p of ['1', '2']) {
      const z = S.zones && S.zones[p]; if (!z) continue;
      // 'tapped' 必须显式列出：它不在服务端的 ZONES 常量里，漏掉会导致横置卡查不到本体
      for (const zn of ['hand', 'field', 'trash', 'exile', 'deck', 'tapped']) {
        const arr = z[zn]; if (!arr) continue;
        for (const c of arr) if (String(c.i) === String(cardid)) return { seat: p, zone: zn, c };
      }
    }
    return null;
  }

  // 登场费用校验提示（启发式，非阻断）+ 战斗 AP/DP 对比浮窗 + S2 格位关系高亮
  function updateAssist(S, seat) {
    // 幂等：重画前先清掉本层上一次注入的全部 DOM（角标 / 浮动提示），避免重复触发叠加
    clearInjected($('#table'));
    const cards = getCards();
    const imgs = Array.from(document.querySelectorAll('#table .cardimg'));

    // 收集双方**场地**上的正面 CH（用于战斗配对 & 费用可用属性池）。
    // 横置区不参与：那里的卡是卡效横放暂存，不占格位（v1.6，docs/13 §3.2），
    // 旧代码按 fromSlot 折算成「仍在原列」，会凭空造出一个不在场上的战斗对手。
    const myFieldCH = [], oppFieldCH = [];
    for (const im of imgs) {
      const cardid = im.dataset && im.dataset.cardid; if (!cardid) continue;
      const f = findCardObj(S, cardid); if (!f) continue;
      const cd = cards[f.c.c]; if (!cd || cd.t !== 'CH') continue;
      const faceUp = !im.classList.contains('facedown');
      if (f.zone === 'field' && faceUp) {
        // 格位化后 field 卡不再有 x/y，改用「所属列」：0=左 1=中 2=右（**各自视角**）
        const col = COL_OF[f.c.slot];
        if (col == null) continue;
        if (f.seat === seat) myFieldCH.push({ im, cd, col });
        else oppFieldCH.push({ im, cd, col });
      }
    }

    // 1) 费用角标：我的手牌 CH
    for (const im of imgs) {
      const cardid = im.dataset && im.dataset.cardid; if (!cardid) continue;
      const f = findCardObj(S, cardid); if (!f || f.seat !== seat || f.zone !== 'hand') continue;
      const cd = cards[f.c.c]; if (!cd || cd.t !== 'CH') continue;
      addCostBadge(im, f.c.c, cd, S, seat);
    }

    // 1b) [T] 使用代价角标（P1-B）：**只在场地**上效果文带 [T] 的角色卡。
    //     横置区不再画：那块区是卡效横放暂存（docs/13 §3.2），卡不在场上，谈不上支付 [T]。
    //     只标角色（规则 1286 の対象＝角色卡）；其余 cost 图标（属性 / [0] / [ダッシュ] 等）
    //     维持 addCostBadge 的既有装饰行为，本轮不动。
    for (const im of imgs) {
      const cardid = im.dataset && im.dataset.cardid; if (!cardid) continue;
      const f = findCardObj(S, cardid); if (!f) continue;
      if (f.zone !== 'field') continue;
      if (!f.c || f.c.c == null) continue;                  // 盖伏 / 对手侧未公开：无卡号可查
      const cd = cards[f.c.c]; if (!cd) continue;
      if (String(cd.t || '').toUpperCase() !== 'CH') continue;
      if (!hasTapCost(cd)) continue;                        // 效果文里没有 [T] 就不画
      addPayTBadge(im, f, cd, seat);
    }

    // 2) 战斗浮窗：我方场地 CH 与对方场地 CH 处于「同列」时显示 AP ▸ DP
    //    官方布局两位玩家点对称：我的 G(左) 正对着对方的 I(右)，故 mine + theirs === 2 即同列
    for (const m of myFieldCH) {
      for (const o of oppFieldCH) {
        if (m.col + o.col !== 2) continue;
        addBadge(m.im, 'battle', `AP <b>${m.cd.ap}</b> ▸ DP <b>${o.cd.dp}</b>`,
          'AP 对比 DP（仅数值对比，不做胜负判定）', null);
        break;
      }
    }

    // 3) S2 关系高亮：放在最后 —— 它要在本次重绘之后把 class 重新写到全新的 .slot-cell 上，
    //    顺序颠倒也没问题（两者互不相干），但写在这里保证「重绘刚发生」时一定会重画。
    applyRelations(S, seat);
  }

  // ── P1-B · [T] 使用代价角标（规则 1282-1296）──────────────────
  // [T] 不在卡数据的 cost（登場費用）里，只出现在 eff（特殊能力效果文）中，故按效果文匹配。
  const hasTapCost = cd => /\[T\]/.test(cd && cd.eff ? String(cd.eff) : '');
  // 角色层判定与 app.js 的 isCharCard 同口径：layer 明确为 char，或无 layer 的旧数据
  const isCharCard = c => !!(c && (c.layer === 'char' || c.layer == null));

  function addPayTBadge(im, f, cd, seat) {
    const id = f.c.i;
    // 可支付 ＝ 自己的卡 ＋ 在 field ＋ 角色层 ＋ **未行动**（r===0）。
    // 为什么必须看 r：v1.6 起支付 [T] 只是原地转 90°（docs/13 §3.1），卡**不会换区**，
    // 所以「卡还在不在 field」不再是已行动的判据 —— 只看 r 才能让角标在付完后变灰。
    const mine = f.seat === seat;
    const onField = f.zone === 'field';
    const done = f.c.r === 1;
    const canPay = mine && onField && isCharCard(f.c) && !done;
    let why = '';
    if (!canPay) {
      if (!mine) why = '对手的角色不能作为 [T] 的支付对象，只能指定自己的角色';
      else if (done) why = '已是「已行动」状态，不能再支付 [T]';
      else why = '[T] 的对象只能是角色卡';
    }
    const title = canPay
      ? '支付 [T]（使用代价）：把该角色原地转为「已行动」并转 90°；对象必须是未行动的自己的角色｜' + DISCLAIMER
      : '[T] 使用代价：' + why + '｜' + DISCLAIMER;
    const b = addBadge(im, 'pay-t' + (canPay ? '' : ' pay-t-off'), '<span class="pay-t-ico">[T]</span>', title,
      canPay ? (e => {
        // 铁律：角标可点时必须阻断冒泡，否则会吃掉卡片拖拽 / 触发区的右键菜单
        e.stopPropagation(); e.preventDefault();
        opSend({ op: 'pay', ids: [id] });
      }) : null);
    if (!b) return;
    // .rule-badge 基类是 pointer-events:none；这里显式写内联样式，
    // 保证样式代理 D 的 CSS 还没落地时也不会吃掉拖拽。禁用态必须写 none：
    // 已行动的卡上这枚角标只是「不能再付」的标记，留着可点会挡住底下卡图的拖拽与右键菜单。
    b.style.pointerEvents = canPay ? 'auto' : 'none';
    if (canPay) {
      b.style.cursor = 'pointer';
      b.setAttribute('role', 'button');
      b.onpointerdown = e => e.stopPropagation();     // 别把按下传给容器（拖拽 / 菜单）
    } else {
      b.setAttribute('aria-disabled', 'true');
    }
    // 与战斗浮窗（贴卡图左上角）错开：本角标压在卡图底部，避免互相遮挡
    const h = parseFloat(im.style.height);
    if (h > 0) b.style.top = ((parseFloat(im.style.top) || 0) + Math.max(0, h - 16)).toFixed(1) + 'px';
  }

  // 费用可支付性启发式：我方场上“正面且未横置”的卡提供属性，逐个匹配 cost 序列
  function addCostBadge(im, cid, cd, S, seat) {
    if (dismissed.has(cid)) return;
    const cards = getCards();
    const pool = {};
    for (const c of (S.zones[seat].field || [])) {
      if (c.f && !c.r) {                              // 正面且未横置
        const cdc = cards[c.c];
        if (cdc) for (const a of (cdc.a || [])) pool[a] = (pool[a] || 0) + 1;
      }
    }
    const cost = cd.cost || [];
    let ok = true; const tmp = Object.assign({}, pool);
    for (const a of cost) { if ((tmp[a] || 0) > 0) tmp[a]--; else { ok = false; break; } }
    const icons = cost.map(a => `<img class="ai" src="${aIcon(a)}" title="${a}">`).join('');
    const html = `<span class="rb-cost">${icons}</span>${ok ? '' : '<span class="rb-w">⚠</span>'}`;
    const title = '登场费用：' + (cost.join('/') || '无') +
      (ok ? '（场上可支付）' : '（场上可能不足，仅供参考）') + '（点击忽略）';
    addBadge(im, 'cost ' + (ok ? 'ok' : 'warn'), html, title, e => {
      e.stopPropagation(); dismissed.add(cid); touchUI(); const b = e.currentTarget; if (b) b.remove();
    });
  }

  // 一键整理：把场地卡按属性序排进官方 6 格位（G/H/I 前卫优先），排不下的**退回手牌**
  // 为什么必须发 slot 而不能再发 x/y：服务端 migrateZones 已把旧的自由坐标丢掉，field 的唯一排布
  // 依据是 slot；只带 x/y 的 move 会落到 slotFromXY 兜底分支，等于随机上岗。
  function doSort() {
    const S = getState(), me = getMe();
    if (!S || !me || !(me.seat === '1' || me.seat === '2')) return;
    const seat = me.seat;
    const zs = S.zones[seat] || {};
    const cards = getCards();
    // 只整理 field：横置区（卡效横放暂存）里的卡不在 field 里，也不需要整理，
    // 所以这里不再做「按 id 从 field 里剔掉横置卡」的防御过滤（那是 fromSlot 时代的补丁，v1.6 已无意义）。
    const field = (zs.field || []);
    const attrOrder = ['Star', 'Snow', 'Moon', 'Flower', 'Sky', 'Sun'];
    const SLOTS6 = ['G', 'H', 'I', 'J', 'K', 'L'];   // 与 app.js SLOTS 同序：前 3 格是前卫
    // 层决定「谁能共处一格」：一格 = 1 角色 + 1 场地 + N 事件 + 该角色身上的道具（api.php move (b)）
    const layerOfCard = c => c.layer ||
      ({ CH: 'char', AR: 'area', IT: 'item' }[String((cards[c.c] || {}).t || '').toUpperCase()] || 'other');
    const rank = { char: 0, area: 1, other: 2, item: 3 };
    const attrKey = c => { const k = attrOrder.indexOf(((cards[c.c] || {}).a || [])[0]); return k < 0 ? 99 : k; };
    // 同属性内让角色先占格，否则事件卡会把角色挤到后面、平白溢出进侧边区
    const list = field.slice().sort((a, b) =>
      (attrKey(a) - attrKey(b)) || (rank[layerOfCard(a)] - rank[layerOfCard(b)]));

    const ops = [], slotOf = {}, takenChar = new Set(), takenArea = new Set();
    let overflow = 0, otherIdx = 0;
    for (const c of list) {
      const layer = layerOfCard(c);
      // 道具不自己挑格：服务端按「目标格内有无角色」反查 host，格空就地破棄；
      // 而宿主移动时 relayItems 会把道具连地带走 —— 这里一发 op 都不生成就是最稳的写法
      if (layer === 'item') { if (slotOf[c.host] != null) slotOf[c.i] = slotOf[c.host]; continue; }
      let slot;
      if (layer === 'char') slot = SLOTS6.find(s => !takenChar.has(s));
      else if (layer === 'area') slot = SLOTS6.find(s => !takenArea.has(s));
      else slot = SLOTS6[otherIdx++ % SLOTS6.length];     // 事件卡不占层，轮流贴到各格
      if (!slot) {                                        // 该层 6 格排满 → 退回手牌
        // D1：side 区已彻底删除。溢出绝不能破棄（会平白损失一张卡），回手牌是最不破坏局面的选择
        overflow++; slotOf[c.i] = null;
        ops.push({ op: 'move', ids: [c.i], zone: 'hand' });
        continue;
      }
      if (layer === 'char') takenChar.add(slot); else if (layer === 'area') takenArea.add(slot);
      slotOf[c.i] = slot;
      if (c.slot === slot) continue;                      // 已在目标格：别制造无意义的历史快照
      ops.push({ op: 'move', ids: [c.i], zone: 'field', dstSeat: seat, slot });
      // 已行动（r=1）的角色换格时服务端会把 r 归 0（离场即丢失，0229 / 499-506），
      // 而「一键整理」不该顺手洗掉规则状态 —— 紧跟一条 rotate 把它放回横向き。
      // rotate 只在 r=0 时被接受（r=1 会被拒并提示走唤醒），所以顺序必须是 move → rotate。
      if (c.r === 1) ops.push({ op: 'rotate', ids: [c.i] });
    }
    const note = m => {
      const a = window.LyceeApp;
      if (a && typeof a.toast === 'function') a.toast(m); else window.alert(m);
    };
    if (!ops.length) { note('你的场地上没有需要整理的卡'); return; }
    const tip = overflow
      ? `按 6 格整理（属性序 Star→Snow→Moon→Flower→Sky→Sun，前卫 G/H/I 优先）：\n` +
        `${ops.length - overflow} 张移入对应格位，超出的 ${overflow} 张将退回手牌` +
        `（角色离开场地时，它装备的道具按规则一并破棄）。是否执行？`
      : `按 6 格整理（属性序 Star→Snow→Moon→Flower→Sky→Sun，前卫 G/H/I 优先），将发送 ${ops.length} 个移动操作。是否执行？`;
    // P2：统一弹窗；LyceeApp 未就绪时降级原生 confirm。doSort 改 async，onclick 不 await 也无碍。
    const ask = async () => {
      const a = window.LyceeApp;
      return (a && typeof a.modalConfirm === 'function')
        ? a.modalConfirm(tip) : window.confirm(tip);
    };
    ask().then(ok => { if (ok) { const op = lyceeOp(); if (op) op(...ops); } });
  }

  // ── #10 手牌溢出修正（overlap 模式）──
  // 根因在 app.js:454 step = Math.min(24, Math.max(14, span))，下限 14 使约 50 张时总宽≈700px 超出 zone(460)。
  // 该文件不可改，故在渲染后按 DOM 收紧 step：保证「最后一张卡的右边缘 ≤ zone 宽度」，下限 6px、
  // 否则退化为近似 fan 的等距排布；标记角标跟随同序位卡平移。
  const HAND_CW = 58, HAND_PAD = 8, HAND_MIN_STEP = 6;
  function fixHandOverflow() {
    const zones = document.querySelectorAll('#table .zone[data-zone="hand"]');
    if (!zones.length) return;
    for (const z of zones) {
      const kids = Array.from(z.children);
      const imgs = kids.filter(e => e.classList && e.classList.contains('cardimg'));
      const n = imgs.length;
      if (n < 2) continue;
      const zw = parseFloat(z.style.width);
      if (!(zw > 0)) continue;
      const lefts = imgs.map(e => parseFloat(e.style.left) || 0);
      const first = lefts[0];
      if (lefts[n - 1] + HAND_CW <= zw) continue;                 // 未溢出，原样保留
      const avail = zw - HAND_CW - HAND_PAD;                      // 末张卡允许的最大 left
      const step = Math.max(HAND_MIN_STEP, (avail - first) / (n - 1));
      if (!(step > 0)) continue;
      const shift = i => (first + i * step) - lefts[i];
      let idx = -1;
      for (const k of kids) {
        const cl = k.classList;
        if (!cl) continue;
        if (cl.contains('cardimg')) {
          idx++;
          const d = shift(idx);
          if (Math.abs(d) > 0.5) k.style.left = (lefts[idx] + d).toFixed(2) + 'px';
        } else if (cl.contains('marker-badge') && idx >= 0) {     // 标记角标跟随同序位卡
          const d = shift(idx);
          if (Math.abs(d) > 0.5) k.style.left = ((parseFloat(k.style.left) || 0) + d).toFixed(2) + 'px';
        }
      }
    }
  }

  // ── 双通道刷新：onState（app 调用）+ MutationObserver（兜底，LyceeApp 未就绪也不崩）──
  // 三个来源在同一个任务里先后触发时，经 rAF 合并为一次；状态指纹相同的再次触发直接早退。
  function scheduleUpdate() {
    if (lastScheduled) return;
    lastScheduled = true;
    requestAnimationFrame(tick);
  }
  function tick() {
    lastScheduled = false;
    fixHandOverflow();   // 布局修正：不注入任何 DOM，独立于辅助开关，防止手牌溢出 zone
    update();
  }

  function onState(S, me) { scheduleUpdate(); }

  function init() {
    buildBar();
    // 监听桌面重渲染（renderTable 会重置 #table 子节点）；只听直接子节点，避免自身注入的角标回环
    const table = $('#table');
    if (table) {
      new MutationObserver(() => { renderSeq++; scheduleUpdate(); })
        .observe(table, { childList: true });
      // S2：选中态变化（app.js 写 .cardimg 的 class）也是刷新源。
      // 只听 class —— 我们自己改的是 .slot-cell 的 class/data-rel/title，
      // 且只在「变化时才写」，所以最坏多跑一轮、第二轮必然收敛，不会自激打转。
      new MutationObserver(scheduleUpdate)
        .observe(table, { attributes: true, subtree: true, attributeFilter: ['class'] });
    }
    // 监听大厅/桌面切换
    const ts = $('#tableScreen');
    if (ts) new MutationObserver(scheduleUpdate).observe(ts, { attributes: true, attributeFilter: ['hidden'] });
    // 顶栏高度只在「窗口尺寸 / 顶栏内容」变化时才变：resize 直接补测一次。
    // ⚠️ 只在这里挂一次：本文件的 update 每 700ms 跑一轮，把 addEventListener 写进 update 会累积成
    //    几十上百个同样的监听器（每帧一次 getBoundingClientRect，性能与行为都失控）。
    window.addEventListener('resize', syncTopbarH);
    update();   // 初次尝试（大厅时会被 clearAll 收掉）
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // 对外只在既有对象上扩展：别用 `=` 覆盖，别的代理可能已经往 LyceeRules 上挂东西
  window.LyceeRules = Object.assign(window.LyceeRules || {}, {
    onState, setEnabled, isEnabled,
    // 强制重画一次（跳过状态指纹去重）。QA 用它做「连续渲染两次，结构必须零变更」的幂等断言；
    // 也是别的层在状态没变但需要立刻对齐时唯一的安全入口（内部仍受 html 签名闸门保护）。
    forceUpdate: () => update(true),
    slotsRelated,          // S2 判定：({state}, seat, slot) => {order,adj,col}
    fieldRefOf,            // 卡 → 名义占格（只有 field 的 c.slot；横置区不占格，返回 null）
    turnInfo,              // P1-A：S → {no,tp,phase} | null（只认 S.turn，不猜）
  });
})();
