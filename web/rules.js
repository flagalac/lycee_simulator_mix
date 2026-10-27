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
  function aIcon(a) {
    if (window.LyceeApp && typeof window.LyceeApp.attrIcon === 'function') return window.LyceeApp.attrIcon(a);
    const map = { Star: 'cr_icon_08.gif', Snow: 'cr_icon_01.gif', Moon: 'cr_icon_02.gif', Flower: 'cr_icon_03.gif', Sky: 'cr_icon_04.gif', Sun: 'cr_icon_05.gif' };
    return 'icons/' + (map[a] || 'cr_icon_06.gif');
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, m =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  }
  const $ = s => document.querySelector(s);

  // ── 总开关 & 顶栏指示器注入 ──
  function buildBar() {
    bar = document.createElement('span');
    bar.id = 'ruleBar';
    bar.innerHTML =
      '<label class="rule-toggle"><input type="checkbox" id="ruleChk"> 规则辅助</label>' +
      '<span id="ruleTurn" class="rule-ind" hidden></span>' +
      '<span id="ruleDeck" class="rule-ind" hidden></span>' +
      '<button id="ruleSort" class="rule-btn" hidden>整理</button>';
    const top = $('#topbar');
    if (top) top.appendChild(bar);
    const chk = $('#ruleChk');
    if (chk) { chk.checked = enabled; chk.onchange = e => setEnabled(e.target.checked); }
    const sort = $('#ruleSort');
    if (sort) sort.onclick = doSort;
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
    if (bar) {
      const t = $('#ruleTurn'), d = $('#ruleDeck'), s = $('#ruleSort');
      if (t) t.hidden = true;
      if (d) d.hidden = true;
      if (s) s.hidden = true;
    }
  }

  // 状态指纹：用于同一状态的重复触发早退（BLOCKER-1 附带）
  // 含 renderSeq —— 保证 renderTable 重建 DOM 后一定会重画角标（否则会被重渲染抹掉）
  function stateKey(S, seat) {
    const parts = [renderSeq, uiEpoch, dismissed.size, turnOverride || '-', seat,
      S.first || '-', (S.log || []).length];
    const zp = S.zones || {};
    for (const p of ['1', '2']) {
      const z = zp[p] || {};
      const hand = z.hand || [], field = z.field || [];
      parts.push('h' + p + ':' + hand.length + ':' + hand.map(c => c.i).join(','));
      parts.push('f' + p + ':' + field.length + ':' +
        field.map(c => `${c.i},${c.x || 0},${c.y || 0},${c.f ? 1 : 0}${c.r ? 1 : 0}`).join(','));
      for (const zn of ['trash', 'exile', 'deck', 'tapped']) parts.push(zn[0] + p + ((z[zn] || []).length));
    }
    return parts.join('|');
  }

  // ── 状态更新主入口 ──
  // app.js 在 pollState 与 renderTable 两处调用 onState，叠加 #table MutationObserver 兜底，
  // 单次状态更新会触发 3 次：rAF 合并 + 指纹去重后实际只算 1 次。
  function update(force) {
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
    updateTurn(S);
    updateDeck(S, seat);
    updateAssist(S, seat);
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

  // 卡组剩余张数预警
  function updateDeck(S, seat) {
    const n = (S.zones[seat] && S.zones[seat].deck) ? S.zones[seat].deck.length : 0;
    const el = $('#ruleDeck');
    if (!el) return;
    el.hidden = false;
    if (n === 0) { el.className = 'rule-ind warn0'; el.textContent = `牌堆 0（已空）`; }
    else if (n <= 5) { el.className = 'rule-ind warn5'; el.textContent = `牌堆 ${n}（将尽）`; }
    else { el.className = 'rule-ind'; el.textContent = `牌堆 ${n}`; }
  }

  // 在 #table 的某张卡容器（zone）上叠加角标；坐标与卡图一致（同属 zone，绝对定位）
  function addBadge(im, cls, html, title, onClick) {
    const zone = im.parentElement;
    if (!zone) return;
    const b = document.createElement('div');
    b.className = 'rule-badge ' + cls;
    b.dataset.rulesDom = '1';
    b.style.left = im.style.left;
    b.style.top = im.style.top;
    if (title) b.title = title;
    b.innerHTML = html;
    if (onClick) b.onclick = onClick;
    zone.appendChild(b);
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

  // 登场费用校验提示（启发式，非阻断）+ 战斗 AP/DP 对比浮窗
  function updateAssist(S, seat) {
    // 幂等：重画前先清掉本层上一次注入的全部 DOM（角标 / 浮动提示），避免重复触发叠加
    clearInjected($('#table'));
    const cards = getCards();
    const imgs = Array.from(document.querySelectorAll('#table .cardimg'));

    // 收集双方场地/横置区的正面 CH（用于战斗配对 & 费用可用属性池）
    const myFieldCH = [], oppFieldCH = [];
    for (const im of imgs) {
      const cardid = im.dataset && im.dataset.cardid; if (!cardid) continue;
      const f = findCardObj(S, cardid); if (!f) continue;
      const cd = cards[f.c.c]; if (!cd || cd.t !== 'CH') continue;
      const faceUp = !im.classList.contains('facedown');
      if ((f.zone === 'field' || f.zone === 'tapped') && faceUp) {
        // 格位化后 field 卡不再有 x/y，改用「所属列」：0=左 1=中 2=右（**各自视角**）
        // 横置区的角色按其 fromSlot 折算所在列 —— 它与对面同列的对手仍是合法的攻防对手
        const col = COL_OF[f.c.slot || f.c.fromSlot];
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
    // 横置区的卡由服务端单独维护 fromSlot，卷进整理会把「已行动」标记洗掉 → 整体排除。
    // （新服务端下它们已不在 field 里，这个过滤纯属防御旧快照 / 竞态中间态）
    const tappedIds = new Set(((zs.tapped) || []).map(c => String(c.i)));
    const field = ((zs.field) || []).filter(c => !tappedIds.has(String(c.i)));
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
    }
    if (!ops.length) { alert('你的场地上没有需要整理的卡'); return; }
    const tip = overflow
      ? `按 6 格整理（属性序 Star→Snow→Moon→Flower→Sky→Sun，前卫 G/H/I 优先）：\n` +
        `${ops.length - overflow} 张移入对应格位，超出的 ${overflow} 张将退回手牌` +
        `（角色离开场地时，它装备的道具按规则一并破棄）。是否执行？`
      : `按 6 格整理（属性序 Star→Snow→Moon→Flower→Sky→Sun，前卫 G/H/I 优先），将发送 ${ops.length} 个移动操作。是否执行？`;
    if (!confirm(tip)) return;
    const op = lyceeOp();
    if (op) op(...ops);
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
    if (table) new MutationObserver(() => { renderSeq++; scheduleUpdate(); })
      .observe(table, { childList: true });
    // 监听大厅/桌面切换
    const ts = $('#tableScreen');
    if (ts) new MutationObserver(scheduleUpdate).observe(ts, { attributes: true, attributeFilter: ['hidden'] });
    update();   // 初次尝试（大厅时会被 clearAll 收掉）
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.LyceeRules = { onState, setEnabled, isEnabled };
})();
