// Lycee Simulator Mix — front-end (vanilla ES module, polling sync)
const $ = s => document.querySelector(s);
const API = '../server/api.php';
const TW = 1600, TH = 900;           // table logical size
const CW = 84, CH = 118;             // card size on field

// ── 官方 6 格位（AF/DF × 左中右），字母是「格持有者视角」 ──────
const SLOTS = ['G','H','I','J','K','L'];
// col: 0=左 1=中 2=右；row: 0=AF(前卫) 1=DF(后卫)。镜像只在 slotRect 里翻转一次，别处不再处理
const SLOT_POS   = { G:[0,0], H:[1,0], I:[2,0], J:[0,1], K:[1,1], L:[2,1] };
const SLOT_LABEL = { G:'前·左', H:'前·中', I:'前·右', J:'后·左', K:'后·中', L:'后·右' };
// docs/15 §2 冻结：场地 420 宽 ÷ 3 列 = **节距 140**（横放一张卡要 118，余 22）。
// 为什么是「节距 140 而不是格子 140 + 缝」：3*140 已经顶满 420，再留缝就把第三列挤出场地；
// 所以格子本体 130、缝 10，横放的卡（视觉宽 118）两侧各剩 6px，既不贴邻格也不被裁。
// 纵向不动（2*170+24=364 在 420 内居中）—— 这次只收列宽，行高与格子高度没要求改。
const CELL_W = 130, CELL_GAP = 10;    // 列节距 = CELL_W + CELL_GAP = 140 → 3*130+2*10 = 410，居中余 5px
const CELL_H = 170, CELL_VGAP = 24;   // 行节距 = CELL_H + CELL_VGAP = 194 → 2*170+24 = 364

// ── zone layout (2P top / 1P bottom) ──────────────────────────
// v2.3（docs/16）：对称性**拆成两层**，二者必须共存，混用任何一种都会让格位语义错位。
//   第 1 层 · 区域矩形 = **上下轴镜像**：x 不变，y' = 900 - y - h。
//        → 双方手牌都在左侧同一条长边的外侧栏、卡组/墓地都在右侧同一列（官方实拍格局），
//          不再像 v1.0 那样随座位沿对角线漂移。
//   第 2 层 · 场地格位 = **仍严格点对称**：见 slotRect() 里的 colS / rowS。
//        → 格子必须「面对面」：1P 的 A 列在左、2P 的 A 列在右（同列/相邻判定依赖 colS）。
// 布局：左长条=手牌（贴自己那条外边框），右侧竖列=卡组在上 / 墓地在下，
// 中偏右=场地 3 列 × 2 行，手牌与中线之间的托盘行=横置（左半）+ 除外（右半）。
// 横置/除外官方实拍里没有（除外是本项目自制）：两者填进托盘行并排，谁也不挤占到中线另一侧。
// 横置区（键名仍是 tapped，见 docs/13）**不是场地的一部分**，而是卡效「横に置く」的暂存区。
// 它与「已行动」状态无关 —— 已行动＝场上角色原地 r=1（规则 499-506），横置＝任意卡的摆放方向（规则 144-145）；
// 卡效里大量「把卡横出去」的效果都落在这里，所以它必须独立存在且看得见。
const PILES = ['deck','trash','exile'];   // D1：side 已彻底删除（新几何下桌面放不下第 4 个堆）
// 横向预算（v2.3.1）：10 + 970(左列) + 30 + 420(场地) + 20 + 130(卡组列) + 20 = 1600 ✓
// 纵向预算：每半场 420 = 230(手牌) + 20(隙) + 170(托盘行)；两半场中缝 40（1P 场顶 470 / 2P 场底 430）✓
// v2.3.1（docs/16 §9）：卡组/墓地收窄成 **正好一个场地格子** 的 130×170（= CELL_W × CELL_H，不是改格子），
// 省出的 130 横向预算全部给手牌（840→970），场地整体右移 130，中缝/贴 AF·DF 格行（相差一个行节距 194）全不变。
// v2.4（docs/17 §2）：横置 / 除外收窄成 **130×170**（= 一个场地格子），省出的横向预算正好让出 650 给新的「宣言区」。
//   横向预算：10 + 130(横置) + 30 + 130(除外) + 30 + 650(宣言) = 980 = 手牌右缘 ✓
//   650 = 5 × 130 → 恰好 5 条连锁槽，槽宽 130 = 卡 84 + 左右各 23 缝
// ⚠️ hand / field / deck / trash 的四个数字**一个都没动**（除外的相对位置导致上下半场的 deck/trash 键序不同，键序不影响渲染）。
const ZR = {
  '2': { hand:[10,10,970,230],  tapped:[10,260,130,170], exile:[170,260,130,170], decl:[330,260,650,170],
         field:[1010,10,420,420], trash:[1450,38,130,170],  deck:[1450,232,130,170] },
  '1': { hand:[10,660,970,230], tapped:[10,470,130,170], exile:[170,470,130,170], decl:[330,470,650,170],
         field:[1010,470,420,420], deck:[1450,498,130,170],  trash:[1450,692,130,170] },
};
// tapped 的显示名 = 「横置区」（docs/13 契约冻结）：这块区域是卡效「横に置く」的横放暂存区，
// 与「已行动」状态无关（规则 144-145 横置 vs 499-506 已行动）。键名仍叫 tapped 是为了老房间/快照兼容。
// v2.3 后它搬到了「贴中线」的托盘行左半（不再跟随卡组/墓地所在的右侧竖列）。
const ZNAME = {deck:'卡组',trash:'墓地',exile:'除外',hand:'手牌',field:'场地',tapped:'横置区',decl:'宣言区'};
// 横置区提示文案（v2.4 收窄到 130 后改由 renderPile 渲染，但这条文案**一个字都不能丢**：
// 玩家最容易犯的错就是「角色横着 = 已行动」，而这块区只是卡效横放的暂存区）
// ⚠️ 面向玩家的文案不写规则行号（Master 2026-11-02）；规则出处只在注释与 docs/ 里。
const TAPPED_TIP = '横置区：卡效「横に置く」的暂存区，与「已行动」无关（只是摆放方向）';
// 卡号前缀 → 层级（与服务端 cardLayer 同规则）；前端只用于渲染与菜单分流，不用于裁决放置
const layerOf = cid => ({CH:'char', AR:'area', IT:'item'}[String(cid||'').slice(0,2).toUpperCase()] || 'other');
// 「已行动」只看 field 上的 char：支付 [T] 后卡**留在原格**、r=1（原地旋转 90°），道具也不搬走
// —— 规则 1282-1296 里的 [T] 只是把角色转成「已行动」，从来没有「把卡搬到另一块区域」这件事，
// 所以这里不再有 fromSlot / 来源格概念（v1.6，docs/13）。离场即丢失（0229 / 499-506）：任何 move 出 field 都归 r=0。
const isDone = c => (c.layer === 'char' || c.layer == null) && c.r === 1;
// 「ダウン」状态（规则 2654-2656）：与服务端 `dn` 标记一一对应。
// ⚠️ 它与「已行动」（r=1）是**两个独立状态**：ダウン 的卡不一定 r=1，反之亦然。
// 也与「横置」无关 —— 横置只是摆放方向（规则 144-145）。
const isDowned = c => !!(c && c.dn);

/* ── 战斗 UI（规则 0850）─────────────────────────────────────────────────
 * 三层入口，各管一段，互不越权：
 *   ① 右键「⚔ 攻击」 —— 发起战斗（本文件 canAttackWith 控显隐）
 *   ② 战斗状态条     —— 显示「谁在打谁 / 轮到谁」，并给当前该动的人按钮
 *   ③ 防御者选择浮层 —— 守方指定防御者（复用 modal()，不造第二套浮层）
 *
 * ⚠️ 前端一律只做「提示 + 收集输入」，判据全在服务端：
 *    battleAttackCheck / battleDefendCheck / battleResolve。
 *    重复判据不是冗余 —— 前端置灰只是提示，越过它直接发包太容易（AGENTS 里同一条纪律）。
 */

// 这个角色现在能不能发起攻击？与服务端 battleAttackCheck() 的判据对齐。
// 返回 '' = 可以；非空 = 为什么不行（用于置灰与 title，**不含规则行号**）。
function attackBlockedReason(c) {
  if (!c || !isCharCard(c)) return '只有角色可以攻击';
  const b = S && S.battle;
  if (b) return '正在进行一场战斗';
  if (S && S.chain) return '连锁进行中';
  if (c.r === 1) return '已经行动过，唤醒后才能再攻击';
  /* 登場ターン制限（规则 1428-1438）：刚登场的角色本回合不能攻击，到自己回合开始才解除。
     ⚠️ 与上面 r=1 是两条不同的原因，文案必须分开：
        叫玩家去「唤醒」一个刚登场的角色是没有用的（唤醒解除的是 r=1，不是这个限制）。 */
  if (c.jt) return '刚登场，本回合不能攻击（到自己回合开始时才解除）';
  const slot = String(c.slot || '');
  if (!['G', 'H', 'I'].includes(slot)) return '只有前卫（AF）的角色可以攻击';
  const t = (S && S.turn) || {};
  if (String(t.tp || '1') !== mySeat()) return '只有在自己的回合才能攻击';
  if (String(t.phase || '') !== 'main') return '只能在主要阶段攻击';
  return '';
}
function canAttackWith(c) { return attackBlockedReason(c) === ''; }

/* ── T-065 有效数值读取（唯一口径 = 服务端 sanitize 下发的只读字段 c.bs）──────
 * 契约（与 server/api.php 的 sanitize / hideCard 对齐，2026 冻结）：
 *   · bs = { ap, dp, sp } 只出现在场上**正面角色**上（服务端按 battleStat() 算：
 *     原始值 + md + 常時 continuous + 叠放 + サポート 修正，上限 127）。
 *   · **缺键 = 该属性无数据**（服务端不放 0）⇒ 前端也不许默认 0。
 *   · bs 缺失（旧服务端 / 旧房间 / 盖伏 / 非角色）⇒ 回退 cards.json 的卡面原值，不报错、不猜修正。
 *     ⚠️ 前端**绝不**自己重算光环 / 道具 / 常時 / 支援 —— 两份判据必然漂移（AGENTS §5 第 1 条）。 */
function fieldCardByI(id) {
  const n = Number(id);
  if (!(n > 0) || !S || !S.zones) return null;
  for (const s of ['1', '2']) {
    for (const c of (((S.zones[s] || {}).field) || [])) {
      if (c && Number(c.i) === n) return c;
    }
  }
  return null;
}
// 卡面原始值（cards.json）。缺字段 / null / 非数字 ⇒ null（**绝不 default 成 0**）
function cardBaseStat(cid, key) {
  const info = cid ? CARDS[cid] : null;
  const v = info ? info[key] : null;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : null;
}
// 当前有效数值：优先 c.bs（含 md / 常時 / 支援修正），缺键回退卡面原值；两者都没有 ⇒ null
function effStatOf(card, cid, key) {
  const bs = (card && card.bs && typeof card.bs === 'object') ? card.bs : null;
  const base = cardBaseStat(cid, key);
  const cur = bs ? bs[key] : null;
  if (typeof cur === 'number' && Number.isFinite(cur)) return { v: cur, base, from: 'bs' };
  if (base !== null) return { v: base, base, from: 'card' };
  return null;
}

// 战斗状态条：显示在哪、轮到谁、该做什么。
// 挂在宣言区的区名行上（与 paintChainBar 同一个落点），保证两套状态提示不会各占一块地方。
function paintBattleBar(dz, p) {
  if (!dz || p !== mySeat()) return;          // 只画自己那半边
  const b = S && S.battle;
  if (!b) return;                             // 没有战斗 ⇒ 静默不画
  const bar = document.createElement('div');
  bar.className = 'decl-chain-bar hud-action-bar battle-bar';   // 保留 decl-chain-bar（测试断言依赖），hud-action-bar 提供 HUD 样式
  bar.id = 'battleBar';
  bar.dataset.phase = String(b.ph || '');
  bar.dataset.priority = String(b.pri || '');
  const label = document.createElement('span');
  label.className = 'decl-chain-text';
  const who = b.seat === '1' ? 'P1' : 'P2';
  const foeSeatName = b.seat === '1' ? 'P2' : 'P1';
  // 文案只说「是什么」：不写规则行号（AGENTS §4）
  const pend = Number(b.pendingDmg) || 0;
  label.textContent = b.ph === 'defend'
    ? `战斗中：${who} 攻击中 · 等待 ${foeSeatName} 指定防御者`
    : (b.ph === 'damage'
        ? `战斗伤害待处理 · 剩余 ${pend} 点 · ${foeSeatName} 选择「用盾代受」或「破弃牌库」`
        : (b.ph === 'battle'
            ? `战斗中：${who} 攻击中 · ${b.pri === mySeat() ? '轮到你表态' : '等待对方表态'}`
            : `战斗结果待结算 · ${b.pri === mySeat() ? '轮到你结算' : '等待对方结算'}`));
  label.title = '战斗流程：攻击宣言 → 防守方指定同列、未行动的后卫（可不指定）→ 双方结束表态 → 结算。'
    + '不指定防御者时，攻击直接对牌库造成伤害；对方有盾时可以逐点选择「用盾代受」或「破弃牌库」。'
    + '卡面效果给出「優先」情報时，可用「标记優先」让本场战斗按優先判定。';
  bar.appendChild(label);
  // T-065（P0-3 / Q1=A）：双方实时 AP/DP + 伤害预览内嵌在同一根战斗条里（不再单开一块浮层）。
  paintBattlePreview(bar, b);

  const mkBtn = (id, text, tip, fn, primary) => {
    const x = document.createElement('button');
    x.type = 'button'; x.id = id;
    x.className = 'decl-chain-btn' + (primary ? ' primary' : '');  // primary 只给推进当前流程的那一个
    x.textContent = text; x.title = tip;
    x.onpointerdown = e => e.stopPropagation();      // 区容器挂着右键菜单，按钮不能把事件冒上去
    x.onclick = e => { e.stopPropagation(); fn(); };
    bar.appendChild(x);
    return x;
  };

  const mine = b.pri === mySeat();
  // 「優先」情報的入口（规则 1864-1902）：只给**本场战斗的参加者**显示，且还没标记过时。
  // 为什么由玩家点：優先 只出现在卡面效果的自由文本里，cards.json 没有结构化字段，
  // 引擎不能解析（不猜）—— 所以让玩家把卡面已经给出的情報录进状态。
  if (b.ph === 'battle' || b.ph === 'result') {
    const myCharId = (mySeat() === b.seat) ? Number(b.a) : Number(b.d);
    const already = !!(b.prioInfo && (b.prioInfo[mySeat()] === true || (b.prioInfo[mySeat()] && b.prioInfo[mySeat()][myCharId])));
    if (myCharId > 0 && !already && (mySeat() === b.seat || Number(b.d) > 0)) {
      mkBtn('btnBattlePrio', '标记「優先」', '本场战斗中这个角色持有卡面效果赋予的「優先」情報；标记后结算按優先 → 通常两段判定',
        () => op({ op: 'battlePrio', ids: [myCharId] }));
    }
  }
  if (b.ph === 'defend') {
    // 只有守方能动作；且**必须给「不指定」这个出口**（规则 1845 明确允许不指定）
    if (mine && mySeat() !== b.seat) {
      mkBtn('btnDefendPick', '指定防御者', '选一个与自己后卫（DF）、与攻击者同列、且未行动的角色来挡',
        () => battleDefendMenu(), true);
      mkBtn('btnDefendNone', '不指定', '不指定防御者：这次攻击会直接对牌库造成伤害，但你场上的角色不会因此倒下',
        () => op({ op: 'defend', ids: [] }));
    }
  } else if (b.ph === 'damage') {
    /* 战斗伤害逐点处理（规则 2338）：只有**受伤害的一方**（守方）能表态。
       用盾是「可以」不是「必须」，所以「破弃牌库」永远可用；盾空了不显示用盾按钮。 */
    const hurtSeat = b.seat === '1' ? '2' : '1';
    if (mySeat() === hurtSeat) {
      const shields = ((S.zones[mySeat()] || {}).shield || []).length;
      if (shields > 0) {
        mkBtn('btnDmgShield', '用盾代受 1 点', '破弃 1 张盾：这张盾进墓地，牌库不减，但仍算受到 1 点伤害',
          () => op({ op: 'battleDamage', via: 'shield', times: 1 }), true);
      }
      mkBtn('btnDmgDeck', '破弃牌库 1 张', '这一点伤害直接破弃自己牌库顶 1 张（对应的卡进墓地）',
        () => op({ op: 'battleDamage', via: 'deck', times: 1 }));
      if (pend > 1) {
        mkBtn('btnDmgDeckAll', '破弃牌库剩余', '剩余 ' + pend + ' 点全部用牌库承受（不再逐点询问）',
          () => op({ op: 'battleDamage', via: 'deck', times: pend }));
      }
    }
  } else if (b.ph === 'battle') {
    if (mine) {
      mkBtn('btnBattlePass', '结束表态', '结束你在这次战斗中的表态。双方都结束后进入结算窗口',
        () => op({ op: 'battlePass' }), true);
      // サポート 的主入口在**场上卡的右键菜单**（点「要支援的那张卡」），
      // 这里只放一条提示，不重复给按钮 —— 两个入口做同一件事只会让人犹豫点哪个。
      const hint = document.createElement('span');
      hint.className = 'decl-chain-text';
      hint.style.cssText = 'opacity:.75;font-weight:400';
      hint.textContent = '· 支援：右键点你要加强的角色';
      bar.appendChild(hint);
    }
  } else if (b.ph === 'result') {
    if (mine) {
      mkBtn('btnBattleResolve', '结算战斗', '按 AP / DP 判定胜负，并按攻击者的伤害值打对方牌库；结果由服务端逐条写进日志',
        () => op({ op: 'battleResolve' }), true);
    }
  }
  // P0-2.1：挂到独立 HUD 宿主，不再挤在宣言区 16px 标题行。
  // 宿主取不到（旧缓存 / 第三方页面）时优雅降级回 dz，避免「桌面整个不渲染」。
  const host = document.getElementById('hudActionHost') || dz;
  host.appendChild(bar);
}

/* ── T-065 战斗条预览：双方实时 AP/DP + 伤害预览（P0-3，Q1=A）───────────────
 * 三条口径，一条都不许自作主张：
 *   ① 当前有效值优先读 c.bs（服务端 battleStat 派生）；缺 bs 回退 cards.json 原值 —— 不报错。
 *   ② 伤害预览取**攻击者的原始 DMG**（cards.json 的 dmg 优先、ap 兜底）：伤害不吃修正/支援，
 *      与服务端「伤害用元のＡＰ」同一口径；前端只照抄，不拿 bs 的当前 AP 冒充伤害。
 *   ③ 数据缺失时**不写 0**（那会写成一个真伤害值），明确提示「按卡面手动处理」。
 * 战斗结束 / battle 为空时整根条都不在（renderTable 每帧重建 DOM）⇒ 预览自动消失，无需清理钩子。 */
function paintBattlePreview(bar, b) {
  if (!bar || !b || typeof bar.appendChild !== 'function') return null;
  const wrap = document.createElement('div');
  wrap.className = 'battle-preview';
  wrap.id = 'battlePreview';
  const seatName = s => (s === '1' ? 'P1' : 'P2');
  const atkSeat = b.seat === '2' ? '2' : '1';
  const defSeat = atkSeat === '1' ? '2' : '1';
  // 单侧：名字 + AP/DP（值不同源时标 bp-mod，与场上数值条同一套「被修正」语义）
  const mkSide = (cls, label, card, cid, seat) => {
    const el = document.createElement('span');
    el.className = 'bp-side ' + cls;
    el.appendChild(document.createTextNode(label + ' ' + seatName(seat) + (cid ? ' ' + cname(cid) : '') + '：'));
    for (const k of ['ap', 'dp']) {
      const st = effStatOf(card, cid, k);
      const mod = !!(st && st.from === 'bs' && st.base !== null && st.base !== st.v);
      const v = document.createElement('span');
      v.className = 'bp-val bp-' + k + (mod ? ' bp-mod' : '');
      v.textContent = ' ' + k.toUpperCase() + ' ' + (st ? st.v : '—');
      el.appendChild(v);
    }
    wrap.appendChild(el);
    return el;
  };
  const atkCard = fieldCardByI(b.a);
  const atkCid = (atkCard && atkCard.c) ? atkCard.c : '';
  mkSide('bp-atk', '攻方', atkCard, atkCid, atkSeat);
  const defId = Number(b.d) || 0;
  if (defId > 0) {
    const defCard = fieldCardByI(defId);
    mkSide('bp-def', '守方', defCard, (defCard && defCard.c) ? defCard.c : '', defSeat);
  } else {
    const none = document.createElement('span');
    none.className = 'bp-side bp-def bp-none';
    none.textContent = '守方：不指定防御者（伤害直击牌库）';
    wrap.appendChild(none);
  }
  // 伤害预览：攻击者的原始 DMG（dmg 优先、ap 兜底；两者都缺 ⇒ 不写 0）
  const info = atkCid ? CARDS[atkCid] : null;
  let rawDmg = null;
  if (info) {
    if (typeof info.dmg === 'number' && Number.isFinite(info.dmg)) rawDmg = info.dmg;
    else if (typeof info.ap === 'number' && Number.isFinite(info.ap)) rawDmg = info.ap;
  }
  const dmgEl = document.createElement('span');
  dmgEl.className = 'bp-dmg' + (rawDmg === null ? ' bp-dmg-unknown' : '');
  if (rawDmg === null) {
    dmgEl.textContent = '伤害预览：—（缺少伤害数据，请按卡面手动处理）';
  } else {
    dmgEl.textContent = '伤害预览：' + rawDmg;
    dmgEl.dataset.dmg = String(rawDmg);
  }
  wrap.appendChild(dmgEl);
  bar.appendChild(wrap);
  return wrap;
}

/* ── シールド区数量角标（规则 0450）───────────────────────────────────────
 * 为什么是「角标」而不是「第八个区」：
 *   桌面几何已经排满（右侧卡组列只放 deck+trash，exile/tapped 在左侧托盘行），
 *   再塞一个区会破坏 L-04「每座位恰好七个合法区」与 L-09「卡组列只剩两块」两条既有断言。
 *   而シールド区的实际信息只需要「有几张」—— 卡本身是公开的，点开列表能看到，不需要它占一块地。
 *
 * 三条实现约束（都是踩过的坑）：
 *   ① 用**非区语义**的 class `.shield-badge`（不带 `.zone` / 不带 `data-zone`）→ 不会被 L-04 计入第八个区。
 *   ② 独立 appendChild 到 `#table`，**不塞进 renderPile** —— renderPile 负责标准区矩形与事件绑定，
 *      改它等于动既有 DOM 结构。
 *   ③ absolute + left/right 只写一边（这里写 right），避免「两边同时钉住把盒子拉伸」（AGENTS §5 第 3 条同类坑）。
 *
 * N=0 时不渲染：无盾是常态，零值角标只是视觉噪音。
 */
function paintShieldBadge(t, p, cards) {
  const n = Array.isArray(cards) ? cards.length : 0;
  if (n <= 0) return;                                  // 无盾 → 什么都不画
  const [dx, dy, dw] = ZR[slotOf(p)].deck;             // 贴在卡组堆的右上角
  const b = document.createElement('div');
  b.className = 'shield-badge';
  b.dataset.seat = p;
  b.textContent = '盾 ' + n;
  // 定位：卡组堆右上角往内收 4px。只写 right/top，不写 left（见上文约束③）
  b.style.cssText = `right:${Math.max(2, 1600 - (dx + dw) + 4)}px;top:${dy + 4}px`;
  b.title = '盾区（シールド）：' + n + ' 张。受到战斗伤害时可以选择用这里的 1 张代替牌库破弃'
    + '（代替后牌库不减，但仍算受到伤害）。卡是公开的，双方都能看到卡号。'
    + '要用盾代受伤害，右键自己的**卡组堆** →「用盾代受 1 点伤害」。';
  /* ⚠️ 这里**故意不挂点击/右键**：`.shield-badge` 在 style.css 里是 `pointer-events:none`
     （SB-01 钉着这条），因为角标压在卡组堆右上角，可点就会挡住卡组自己的拖拽与菜单。
     往 pointer-events:none 的节点挂交互 = 死代码（AGENTS §4 已记同类坑）。
     伤害相关的入口放在**卡组堆的右键菜单**里（见 pileMenu 的 zn==='deck' 分支）。 */
  t.appendChild(b);
}

/* ── サポート（规则 0817 / docs/36 p15）──────────────────────────────────
 * 交互设计：**以「对象」为起点**，不让人先去挑主要素。
 *   玩家想的是「我要加强这张卡」，而不是「我要派哪张卡去支援」——
 *   后者是规则视角（主要素 = 付费的那个），不是打牌时的思考方式。
 *
 * 为什么可以这样做：规则只要求
 *   ・主要素 = 与**バトル参加キャラ隣接**的己方角色、未行动
 *   ・对象   = 主要素隣接 / バトル参加キャラ / **自己场上的角色**
 * 即对象不限位置，而「与战斗角色相邻的己方角色」通常就那么一两个。
 * 所以：点对象 → 前端算出候选主要素 → **唯一就直接执行**，多个才让玩家选。
 *
 * ⚠️ 前端只做候选过滤与提示，判据全在服务端 supportMainCheck()：
 *    相邻关系、未行动、ダウン、是否有战斗，服务端会全部再判一次。
 */
function supportMainCandidates() {
  const b = S && S.battle;
  if (!b) return [];
  const me = mySeat();
  const myField = ((S.zones || {})[me] || {}).field || [];
  // 战斗参加角色（攻方 + 守方，可能守方未指定 d=0）
  const parts = [b.a, b.d].filter(x => x && Number(x) > 0).map(Number);
  if (!parts.length) return [];
  // 相邻格位（与服务端 supportAdjacentSlots 同表：同列上下 + 同排左右）
  const ADJ = {
    G: ['H', 'J'], H: ['G', 'I', 'K'], I: ['H', 'L'],
    J: ['G', 'K'], K: ['H', 'J', 'L'], L: ['I', 'K'],
  };
  // 战斗参加角色所占的格位
  const partSlots = new Set();
  for (const s of ['1', '2']) {
    for (const c of (((S.zones || {})[s] || {}).field || [])) {
      if (c && parts.includes(Number(c.i))) partSlots.add(String(c.slot || ''));
    }
  }
  if (!partSlots.size) return [];
  // 候选 = 自己场上、未行动、非ダウン、且与某个战斗参加角色相邻的角色
  return myField.filter(c => {
    if (!c || !isCharCard(c) || c.r === 1 || c.dn) return false;
    const adj = ADJ[String(c.slot || '')] || [];
    return adj.some(sl => partSlots.has(sl));
  });
}

/* ── T-064 战斗支援（サポーター）高亮：可支援友军（= 主要素候选）────────────
 * 复用 supportMainCandidates()（与服务端 supportMainCheck 同一组判据的展示侧）：
 * 与战斗参加角色相邻（曼哈顿 1 邻，表在服务端 supportAdjacentSlots）+ 未行动 + 非倒地 + 自己场上。
 * 只在「有战斗且未进结算窗口」时亮 —— 结算窗口里服务端已拒绝支援，亮着等于骗人。
 * 只是高亮：能不能支援、加到哪个能力值，全由服务端 supportMainCheck / supportApply 裁决。 */
function supportHighlightOn() {
  const b = S && S.battle;
  return !!(b && b.ph !== 'result');
}
function supportCandIds() {
  const out = new Set();
  if (!supportHighlightOn()) return out;
  for (const c of supportMainCandidates()) out.add(Number(c.i));
  return out;
}

// 给指定的「对象」发起サポート。$targetI 是玩家想加强的那张卡的实例 id。
function supportForTarget(targetI) {
  const b = S && S.battle;
  if (!b) return toast('现在没有进行中的战斗，无法使用支援');
  const cand = supportMainCandidates().filter(c => c.i !== targetI);
  if (!cand.length) {
    return toast('没有可用的支援者：需要一张与战斗角色相邻、未行动的角色（不能是目标自己）');
  }
  // 唯一候选 → 直接执行（最常见的情况，不让人多点一次）
  if (cand.length === 1) {
    op({ op: 'ability', name: 'サポーター', ids: [cand[0].i, targetI] });
    return true;
  }
  // 多个候选 → 让玩家挑
  modal(`<h3>支援 · 选择支援者</h3>
    <div class="hint">支援者会支付「已行动」作为费用；加到目标上的数值 = 它的 SP</div>
    <div class="rowwrap" style="max-height:52vh;overflow:auto;display:block"></div>`, bx => {
    const w = bx.querySelector('.rowwrap');
    for (const c of cand) {
      const x = document.createElement('button');
      x.className = 'mitem';
      x.textContent = `${cname(c.c)}（${c.slot} · 卡 ${c.i}）`;
      x.title = '选它作为支援者：会支付它的行动状态';
      x.onclick = () => { closeModal(); op({ op: 'ability', name: 'サポーター', ids: [c.i, targetI] }); };
      w.appendChild(x);
    }
  });
  return true;
}

// 守方选防御者：列出「自己 DF 上、与攻击者同列、未行动」的角色。
// 复用 modal()；一条都没有时不弹，改为 toast 说明原因（比弹一个空列表好）。
function battleDefendMenu() {
  const b = S && S.battle;
  if (!b) return toast('当前没有进行中的战斗');
  if (b.ph !== 'defend') return toast('现在不是指定防御者的时机');
  const zs = (S.zones && S.zones[mySeat()]) || {};
  const field = Array.isArray(zs.field) ? zs.field : [];
  // 攻击者的列 → 我需要同列的 DF 格
  const atk = ((S.zones || {})[b.seat] || {}).field || [];
  const atkCard = atk.find(x => x && x.i === b.a);
  const colMap = { G: 'J', H: 'K', I: 'L' };
  const needSlot = atkCard ? (colMap[String(atkCard.slot || '')] || '') : '';
  if (!needSlot) return toast('攻击者已不在场上，这场战斗无法继续');
  const cand = field.filter(x => x && isCharCard(x) && String(x.slot || '') === needSlot && x.r !== 1);
  if (!cand.length) {
    return toast(`你在 ${needSlot} 格没有未行动的角色可以防御：可以选择「不指定」`);
  }
  modal(`<h3>指定防御者</h3>
    <div class="hint">只能选 <b>${esc(needSlot)}</b> 格（与攻击者同列）、且未行动的角色</div>
    <div class="rowwrap" style="max-height:52vh;overflow:auto"></div>`, bx => {
    const wrap = bx.querySelector('.rowwrap');
    wrap.style.display = 'block';
    for (const c of cand) {
      const x = document.createElement('button');
      x.className = 'mitem';
      x.textContent = `${cname(c.c)}（${c.slot} · 卡 ${c.i}）`;
      x.title = '指定它作为防御者：会与攻击者比较 AP / DP，可能因此倒下';
      x.onclick = () => { closeModal(); op({ op: 'defend', ids: [c.i] }); };
      wrap.appendChild(x);
    }
  });
  return true;
}
const isCharCard = c => c.layer === 'char' || c.layer == null;   // 无 layer 的旧数据按角色处理
// 场容器里「属于某张卡」的 DOM（卡图 + 各类角标）：右键落在这些上面一律交给卡自己的菜单，
// 只写 .cardimg 会漏掉角标（角标是 .cardimg 的**兄弟**节点，不是子节点）
// 场上卡的 DOM 选择器（右键命中判定用）。**每加一种角标都必须补进这里**，
// 否则右键落在角标上会被当成「空白格」→ 弹错菜单、把卡自己的菜单盖掉（本项目踩过）。
// T-065 新增 `.stat-bar`（有效数值条，底部叠加）—— 与其它角标同为卡图兄弟节点，必须在这里。
const CARD_DOM_SEL = '.cardimg,.marker-badge,.rule-badge,.fromslot-badge,.badge-done,.badge-sideways,.rotate-badge,.badge-down,.badge-status,.stat-bar';

// 某座位某格位的屏幕矩形 [x,y,w,h]
// 格位仍 **严格点对称**（v2.3 两层契约的第 2 层，docs/16 §3.2）—— 镜像就在下面两行，**两行一个字符都别改**：
// 上面的 ZR 区域矩形是「上下轴镜像」，这里是「点对称」，两者故意不同，混成任何一种都会让同列/相邻判定错位。
function slotRect(seat, slot) {
  const vs = slotOf(seat);                       // 屏幕槽位：'1'=下半屏  '2'=上半屏
  const [fx, fy, fw, fh] = ZR[vs].field;
  const [col, row] = SLOT_POS[slot];
  const colS = vs === '1' ? col : (2 - col);     // 上半屏水平镜像
  const rowS = vs === '1' ? row : (1 - row);     // 下半屏格内上=AF 下=DF；上半屏相反
  const gx = fx + (fw - (3*CELL_W + 2*CELL_GAP)) / 2;
  const gy = fy + (fh - (2*CELL_H + CELL_VGAP)) / 2;
  return [gx + colS*(CELL_W+CELL_GAP), gy + rowS*(CELL_H+CELL_VGAP), CELL_W, CELL_H];
}
// 命中测试：优先于 zoneAt 调用，因为 field 容器矩形包含全部 6 个子格
function slotAt(x, y) {
  for (const p of ['2','1']) for (const s of SLOTS) {
    const [rx,ry,rw,rh] = slotRect(p, s);
    if (x>=rx && x<=rx+rw && y>=ry && y<=ry+rh) return { seat:p, slot:s };
  }
  return null;
}
const ATTRS = ['Star','Snow','Moon','Flower','Sky','Sun'];
// 日文属性名 → cards.json cost 的英文值域（cost 存英文，日文别名在 jp 字段）
const COST_JP = { '雪':'Snow', '月':'Moon', '花':'Flower', '宙':'Sky', '日':'Sun', '星':'Star' };
const costNorm = s => (s||'').replace(/[雪月花宙日星]/g, ch => COST_JP[ch]);
const ATTRC = {Star:'#8f8f9c',Snow:'#5aa7e8',Moon:'#e8c84e',Flower:'#e86a9a',Sky:'#7ecbe0',Sun:'#e8793f'};

let CARDS = {};                       // cid -> {n,t,a,ex,k}
let POSLIMIT = null;                  // cid -> "RRR/wRw"（docs/32 §2.1；null = 数据未加载 ⇒ 全部放行）
let me = { seat:'s', token:'', room:'', pass:'' };
let S = null;                         // latest state
let polling = null;
let netFail = 0, netFlagged = false;   // 轮询连续失败次数 / 是否已显示中断标记
let needFullSync = true;               // 置位时下一次 state 请求强制 rev=0 全量
// 双份「当前卡组」按座位隔离（§14.3）：此前只有一份 deck，双人演练时两边看到同一份，
// 且它从不从房间回填 —— 于是「牌堆有卡但构筑器卡组是空的」。localStorage 模板库仍共享（合理）。
const deckBySeat = { '1': [], '2': [] };
const myDeck = () => deckBySeat[mySeat()];
const setDeck = list => { deckBySeat[mySeat()] = Array.isArray(list) ? list : []; };
// 已回填过的「房间+座位」：避免用户刻意清空卡组后又被每次渲染填回来
let deckBackfillKey = '';
// 已提示过「先选卡组」的「房间+座位」：每个座位进房只摆一次选卡组面板，关掉后不再骚扰
let deckPromptKey = '';
let qPage = 0, qPage2 = 0;
let drag = null;                      // {ids, ox, oy, ghost}
let selected = new Set();

// ── 卡图: CDN 优先(官方原图), 本地导出兜底 ───────────────────
// 命名规则 (实测): CH-5629B -> ch_5629B_l.webp / EV-0639 -> ev_0639_l.webp
// 2027-01-01 换源: bcebos jpg → moetcg.club webp；本地 cards/*.jpg 兜底链不变
const CDN = 'https://www.moetcg.club/Public/lycee-img';
function cdnUrl(cid) {
  const m = /^([A-Z]+)-(\d+)([A-Z]*)$/.exec(cid);
  return m ? `${CDN}/${m[1].toLowerCase()}_${m[2]}${m[3]}_l.webp` : null;
}
const img = cid => cdnUrl(cid) || `cards/${encodeURIComponent(cid)}.jpg`;
// 官方属性图标 (cr_icon_01..05 = 雪月花宙日, 06 = 星, 08 = 無/0, 09 = T)
const ICON = {
  Snow:'cr_icon_01.gif', Moon:'cr_icon_02.gif', Flower:'cr_icon_03.gif',
  Sky:'cr_icon_04.gif', Sun:'cr_icon_05.gif', None:'cr_icon_08.gif',
  Star:'cr_icon_06.gif',
};
const attrIcon = a => `icons/${ICON[a] || ICON.None}`;
// 默认卡背：web/cardback.webp（Master 2027-01-02 指定的深蓝金徽记版，400x560 cover 裁切）
const back = 'cardback.webp';

async function api(params, body) {
  const r = await fetch(API + (params?'?'+new URLSearchParams(params):''),
    body ? {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)} : undefined);
  return r.json();
}

/* ══════════ data ══════════ */
async function loadCards() {
  const j = await (await fetch('cards.json')).json();
  CARDS = j.cards;
  // 首页卡池概览：数字直接来自当前卡池，不写死（卡池变动自动跟着变）
  const statCards = document.getElementById('statCards');
  if (statCards) statCards.textContent = Object.keys(CARDS).length.toLocaleString('en-US');
  const statWorks = document.getElementById('statWorks');
  if (statWorks) statWorks.textContent = String(new Set(Object.values(CARDS).map(c => c.orig).filter(Boolean)).size);
  // 规则引擎的同名/换装判定与主界面共用同一份卡池，避免两处各读一次产生漂移
  if (window.LyceeEngine && window.LyceeEngine.validate && window.LyceeEngine.validate.setCards) {
    window.LyceeEngine.validate.setCards(CARDS);
  }
  // docs/32 §2.1：站位限制点阵走公开接口（data/ 不在 /web/ 门禁内，不能开静态目录）。
  // 软辅助：拉取失败 / 响应无数据 ⇒ POSLIMIT=null，缺记录一律放行，绝不把正常操作变死键。
  try {
    const p = await (await fetch(API + '?act=poslimit')).json();
    POSLIMIT = (p && p.poslimit && typeof p.poslimit === 'object' && !Array.isArray(p.poslimit))
      ? p.poslimit : null;
  } catch (e) {
    POSLIMIT = null;
    console.warn('站位限制数据未加载，已放行所有格位', e);
  }
}
const cname = cid => CARDS[cid]?.n ?? cid;
const ctype = cid => CARDS[cid]?.t ?? '';

/* ══════════ 轻量提示（toast）══════════ */
// 背景：多个操作（保存卡组/刷新房间/复制导出）实际已生效但界面零反馈，
// 用户体感为「点了没反应 / 点不了」。统一用 toast 给出一次可见回执。
let TOAST_TIMER = null;
function toast(msg, ms) {
  let t = document.getElementById('lyceeToast');
  if (!t) {
    t = document.createElement('div'); t.id = 'lyceeToast';
    t.style.cssText = 'position:fixed;left:50%;bottom:30px;transform:translateX(-50%);z-index:99999;' +
      'padding:9px 18px;border-radius:10px;background:var(--hud-bg,rgba(18,24,32,.95));color:var(--tx,#e9eff7);font-size:13px;' +
      'box-shadow:var(--hud-shadow,0 6px 22px rgba(0,0,0,.4));pointer-events:none;opacity:0;transition:opacity .18s;' +
      'border:1px solid var(--hud-bd,rgba(255,255,255,.12));max-width:70vw;text-align:center';
    document.body.appendChild(t);
  }
  t.textContent = msg; t.style.opacity = '1';
  clearTimeout(TOAST_TIMER);
  TOAST_TIMER = setTimeout(() => { t.style.opacity = '0'; }, ms || 1900);
}

/* ══════════ 门户路由与登录态门控（方案 A）══════════ */
// 三视图由 body.dataset.view 驱动；play / deck 仅登录后可见，未登录直访拦截回首页并弹登录框。
// 保留 applyLobbyTab 兼容入口：旧调用代理到 hash 路由，不再直接拨面板 .hidden。
const LOBBY_TAB_KEY = 'lycee_lobby_tab';
const PROTECTED_VIEWS = new Set(['play', 'deck']);
let pendingHash = null;

function isLoggedIn() {
  const A = window.LyceeAuth;
  if (A && typeof A.isLoggedIn === 'function') return !!A.isLoggedIn();
  return document.body.dataset.auth === 'in';
}
function openLoginModal() {
  const A = window.LyceeAuth;
  if (A && typeof A.open === 'function') { A.open(); return; }
  const ov = document.getElementById('authOverlay');
  if (ov) ov.hidden = false;     // auth.js 缺席时的兜底（集成测试也靠它观察拦截弹窗）
}
function parseViewFromHash(rawHash = location.hash) {
  const clean = String(rawHash || '').replace(/^#\/?/, '').split('?')[0].toLowerCase();
  return (clean === 'play' || clean === 'deck' || clean === 'home') ? clean : 'home';
}
function syncViewFromHash() {
  const target = parseViewFromHash(location.hash);
  if (PROTECTED_VIEWS.has(target) && !isLoggedIn()) {
    pendingHash = location.hash || `#${target}`;
    document.body.dataset.view = 'home';
    if (location.hash !== '#home') history.replaceState(null, '', '#home');
    openLoginModal();
    return;
  }
  document.body.dataset.view = target;
  const tab = target === 'deck' ? 'builder' : 'online';
  const lobby = document.getElementById('lobby');
  if (lobby) lobby.dataset.tab = tab;      // 兼容旧选择器
  for (const b of document.querySelectorAll('#lobby .lg-tab')) {
    const on = b.dataset.pane === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  for (const p of document.querySelectorAll('#lobby .lg-pane')) p.hidden = p.dataset.pane !== tab;
  try { localStorage.setItem(LOBBY_TAB_KEY, tab); } catch (e) { /* 隐私模式不可写，忽略 */ }
  if (target === 'play') refreshRooms(true).catch(() => {});
}
function applyLobbyTab(name) {
  const next = (name === 'builder' || name === 'deck') ? 'deck' : 'play';
  if (location.hash !== `#${next}`) location.hash = `#${next}`;
  else syncViewFromHash();
}
function initPortalRouter() {
  window.addEventListener('hashchange', syncViewFromHash);
  document.addEventListener('click', e => {
    const nav = e.target && e.target.closest ? e.target.closest('[data-nav]') : null;
    if (!nav) return;
    e.preventDefault();
    const target = nav.dataset.nav;
    if (location.hash !== `#${target}`) location.hash = `#${target}`;
    else syncViewFromHash();
  });
  const loginBtn = document.getElementById('btn-home-login');
  if (loginBtn) loginBtn.addEventListener('click', () => {
    pendingHash = '#play';
    openLoginModal();
  });
  window.addEventListener('lycee:auth-change', ev => {
    const loggedIn = !!(ev && ev.detail && ev.detail.isLoggedIn);
    if (loggedIn) {
      if (pendingHash) {
        const target = pendingHash;
        pendingHash = null;
        if (location.hash !== target) { location.hash = target; return; }
      }
      syncViewFromHash();
    } else if (PROTECTED_VIEWS.has(document.body.dataset.view)) {
      pendingHash = null;
      if (location.hash !== '#home') location.hash = '#home';
      else syncViewFromHash();
    }
  });
  syncViewFromHash();
}
async function refreshRooms(quiet) {
  hookAuthNick();                     // 大厅每次刷新顺手补一刀：auth.js 后加载也能补上订阅
  const j = await api({act:'list'});
  const el = $('#roomList'); el.innerHTML = '';
  for (const r of (j.rooms||[])) {
    const d = document.createElement('div');
    d.className = 'roomitem';
    d.innerHTML = `<span class="rid">${r.id}</span><span>${esc(r.name)}</span>
      <span style="color:var(--tx2)">${esc(r.p1??'—')} vs ${esc(r.p2??'—')}</span>
      ${r.hasPass?'<span>🔒</span>':''}<span style="margin-left:auto;color:var(--tx2)">#${r.rev}</span>`;
    d.onclick = () => { $('#joinRoom').value = r.id; joinRoom(); };
    el.appendChild(d);
  }
  if (!j.rooms?.length) {
    // 空列表是首屏最常见状态：给一个能直接点的入口，并说明「一人也能开局」
    el.innerHTML = `<div class="roomempty">
      <div class="re-title">还没有房间</div>
      <div class="re-desc">自己一人也能开局演练（摆卡 / 掷骰都正常）</div>
      <button class="primary" id="btnCreateFromEmpty">创建房间</button>
    </div>`;
    const b = el.querySelector('#btnCreateFromEmpty');
    // 等价于 #btnDoCreate：createBox 未展开也能建（房名留空 → 未命名房间）
    if (b) b.onclick = () => createRoom();
  }
  if (!quiet) toast(`已刷新 · ${(j.rooms||[]).length} 个房间`);
}
async function createRoom() {
  // 修复：建房密码取「建房框」的 #roomPass，此前误取加入框的 #joinPass，
  // 导致建房时填的密码完全不生效（UI 有输入框但被忽略）
  const pass = $('#roomPass') ? $('#roomPass').value : '';
  /* 规则模式随建房一起定（服务端 mode）：顶栏开关是玩家的选择，建房时把它变成房间状态，
     双方才共享同一个模式。默认开 → auto（服务端按规则守门）。 */
  const mode = autoResolveOn() ? 'auto' : 'manual';
  const j = await api({act:'create'}, {player: name(), name: $('#roomName').value || '未命名房间', pass, mode});
  if (!j.ok) return toast(j.err || '创建失败');
  $('#createBox').hidden = true;
  toast(`房间 ${j.room} 已创建${pass ? ' · 已设密码' : ''}`);
  enterTable(j, pass);
}
async function joinRoom() {
  const rid = $('#joinRoom').value.trim().toUpperCase();
  if (!rid) return toast('请先填房间号（或点列表里的房间）');
  const j = await api({act:'join'}, {player: name(), room: rid, pass: $('#joinPass').value});
  if (!j.ok) return toast(j.err || '加入失败');
  toast(`已加入房间 ${j.room}`);
  enterTable(j);
}
// 联机昵称（Master 2026-12-06）：**登录后恒用账号昵称**，不再让玩家重复输入一遍。
// 账号昵称 = LyceeAuth.user().nick（注册留空时服务端已回填 username），没登录才回退到输入框。
// 只读窗口不写账号：这里只决定「坐进房间时报什么名字」，不落任何账号数据。
const accountNick = () => {
  const A = window.LyceeAuth;
  const u = (A && typeof A.user === 'function') ? A.user() : null;
  return (u && (u.nick || u.username)) || '';
};
const name = () => accountNick() || $('#myName').value.trim() || 'P';
// 登录态变化时同步大厅：有账号昵称就把「昵称」输入整行收起来并回填（保留旧路径可用），
// 登出再放出来 —— 否则登出后玩家会看到一个被隐藏但仍是上次账号名的输入框，改都没法改。
function syncNameField() {
  const f = $('#myName'), row = $('#myNameRow');
  const nk = accountNick();
  if (nk) {
    if (f) { f.value = nk; f.title = '联机昵称已使用账号昵称，无需再填'; }
    if (row) row.hidden = true;
  } else if (row) {
    row.hidden = false;
    if (f) f.title = '';
  }
}
// ⚠️ 订阅**不能只在 init() 里做一次**：脚本加载顺序不保证 auth.js 已求值
//    （测试夹具就是先 inject app.js 再 inject auth.js），那时 window.LyceeAuth 还不存在，
//    一次性的 `if (LyceeAuth) {...}` 会静默漏订阅 —— 表现是「登录了但昵称行不收」。
//    所以：能订就订并标记，订不到就等下一个宏任务再试；大厅每次刷新也顺手补一刀。
let authNickHooked = false;
function hookAuthNick() {
  const A = window.LyceeAuth;
  if (!A || typeof A.onChange !== 'function') return false;
  if (!authNickHooked) { authNickHooked = true; A.onChange(syncNameField); }
  syncNameField();
  return true;
}

/* ══════════ M7 会话持久化 / 断线重连 ══════════ */
// 说明：存档含房间密码（明文存本机 localStorage），仅为免重新输入；
//      信息隐藏仍由服务端 sanitize 保证，前端不做任何绕过式预处理。
const SESSKEY = 'lycee_mix_session';
const SESS_TTL = 24 * 3600 * 1000;          // 存档有效期 24h
const seatText = s => s === '1' ? '1P' : s === '2' ? '2P' : '观战';
function saveSession() {
  if (!me.room || !me.token) return;
  try {
    localStorage.setItem(SESSKEY, JSON.stringify(
      { room: me.room, token: me.token, pass: me.pass, seat: me.seat, name: name(), ts: Date.now() }));
  } catch (e) { /* 隐私模式下 localStorage 不可写，静默跳过 */ }
}
function clearSession() { try { localStorage.removeItem(SESSKEY); } catch (e) { /* 同上 */ } }
function loadSession() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(SESSKEY) || 'null'); } catch (e) { s = null; }
  if (!s || !s.room || !s.token) return null;
  if (!s.ts || Date.now() - s.ts > SESS_TTL) { clearSession(); return null; }
  return s;
}
// 服务端 err 文案有限，前端映射成人话
function errReason(j) {
  if (!j) return '无法连接服务端';
  const e = String(j.err || '');
  if (/不存在|归档/.test(e)) return '房间不存在或已被归档（6 小时无操作会被清理）';
  if (/密码/.test(e)) return '房间密码不正确';
  return e || '服务端未返回状态';
}
// 空桌面 state：用于「房间自创建后无任何 op（rev=0）」的重连场景
function emptyZones() {
  return { deck: [], hand: [], trash: [], exile: [], field: [], tapped: [] };
}
// 大厅顶部提示条：上次没打完的对局可一键回到桌面
function showSessionBar(s) {
  const lobby = $('#lobby'); if (!lobby) return;
  $('#reconnBar')?.remove();
  const bar = document.createElement('div');
  bar.id = 'reconnBar';
  bar.style.cssText = 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:12px 0 0;padding:8px 12px;' +
    'border:1px solid rgba(90,167,232,.5);border-radius:10px;background:rgba(90,167,232,.12);font-size:13px';
  bar.innerHTML = `<span>上次在房间 <b>${esc(s.room)}</b>（${seatText(s.seat)}）</span>
    <button id="reconnGo" class="primary">重新连接</button><button id="reconnIgnore">忽略</button>`;
  lobby.prepend(bar);
  bar.querySelector('#reconnIgnore').onclick = () => { bar.remove(); clearSession(); toast('已忽略上次会话'); };
  bar.querySelector('#reconnGo').onclick = () => doReconnect(s, bar);
}
// 重连失败：告知具体原因并清除存档（房间已归档 / 房间不存在 / token 失效）
function dropSession(reason, bar) {
  clearSession();
  if (bar) bar.remove();
  toast(`重连失败：${reason}`);
  refreshRooms(true).catch(() => {});
}
// 用存档 token 直连：必须 rev=0 全量拉取，避免增量丢失导致界面与服务端脱节
async function doReconnect(s, bar) {
  const btn = bar && bar.querySelector('#reconnGo');
  if (btn) { btn.disabled = true; btn.textContent = '连接中…'; }
  let j = null;
  try { j = await api({ act: 'state', room: s.room, pass: s.pass || '', token: s.token, rev: 0 }); }
  catch (e) { j = null; }
  if (!j || j.err) return dropSession(errReason(j), bar);
  // rev=0 返回 same:true ⇒ 服务端 rev 也是 0（房间自创建后无任何 op），
  // 属「无变化」而非失败：直接以空 state 进桌（本来就是空的，符合预期）
  if (j.same) {
    S = { rev: 0, first: null, players: {}, log: [], tokensUi: [],
          zones: { '1': emptyZones(), '2': emptyZones() } };
    needFullSync = false;
    enterTable({ room: s.room, token: s.token, seat: s.seat }, s.pass || '');
    renderTable();
    if (bar) bar.remove();
    toast(`已重新连接 · 房间 ${s.room}（${seatText(s.seat)}）`);
    return;
  }
  if (!j.zones) return dropSession('服务端未返回状态', bar);
  // 服务端按 token 反查座位：玩家 token 失效会退化成观战 s
  if (s.seat !== 's' && j.seat !== s.seat) return dropSession('凭证已失效（该座位已不属于你）', bar);
  $('#joinRoom').value = s.room;
  $('#joinPass').value = s.pass || '';
  if (s.name) $('#myName').value = s.name;
  S = j; needFullSync = false;          // 刚拉到的就是全量，无需再全量同步一次
  enterTable({ room: s.room, token: s.token, seat: j.seat || s.seat }, s.pass || '');
  renderTable();                          // startPolling 的首轮会因 rev 相同时直接返回，此处先渲染
  if (bar) bar.remove();
  toast(`已重新连接 · 房间 ${s.room}（${seatText(j.seat || s.seat)}）`);
}
// URL 观战链接：?room=XXXX[&pass=xxxx]，第三人进入自动成为观战
const urlRoom = () => {
  try { return ((new URL(location.href)).searchParams.get('room') || '').trim().toUpperCase(); }
  catch (e) { return ''; }
};
// 生成只读链接：只带 room（+有密码时带 pass），不含 token/seat，拿到的人是独立身份
function watchLink() {
  if (!me.room) return null;
  try {
    const u = new URL(location.href);
    const q = new URLSearchParams();
    q.set('room', me.room);
    if (me.pass) q.set('pass', me.pass);
    // 去掉 index.html，目录索引（localhost / PHP 内置服务器）可直接打开
    return `${u.origin}${u.pathname.replace(/index\.html$/i, '')}?${q}`;
  } catch (e) { return `${location.origin}/web/?room=${encodeURIComponent(me.room)}${me.pass ? '&pass=' + encodeURIComponent(me.pass) : ''}`; }
}
function copyWatchLink() {
  const link = watchLink();
  if (!link) return toast('尚未加入房间');
  // 剪贴板不可用时（非安全上下文 / 无权限）降级为弹窗展示
  const fallback = () => modal(`<h3>观战链接（只读）</h3>
    <textarea class="decko" readonly>${esc(link)}</textarea>
    <div class="row"><button class="primary" id="watchClose">关闭</button></div>`,
    b => { b.querySelector('#watchClose').onclick = closeModal; });
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(link)
    .then(() => toast('观战链接已复制到剪贴板')).catch(fallback);
  else fallback();
}
async function joinRoomByUrl(rm) {
  let ps = '';
  try { ps = (new URL(location.href)).searchParams.get('pass') || ''; } catch (e) { ps = ''; }
  $('#joinRoom').value = rm; $('#joinPass').value = ps;
  let j = null;
  try { j = await api({ act: 'join' }, { player: name(), room: rm, pass: ps }); } catch (e) { j = null; }
  if (!j || !j.ok) return toast(`房间链接无效：${errReason(j || null)}`);
  enterTable(j, ps);
  toast(`已加入房间 ${j.room}（${seatText(j.seat)}）`);
}
// 启动后的恢复逻辑：URL 观战链接优先，其次提示上次会话重连
async function resumeSession() {
  try {
    const rm = urlRoom();
    if (rm) {
      const s = loadSession();
      // 链接与本地会话同属一个房间时直接续会话，避免重复 join 抢占另一侧座位
      if (s && String(s.room).toUpperCase() === rm) await doReconnect(s, null);
      else await joinRoomByUrl(rm);
      return;
    }
    const s = loadSession();
    if (s) showSessionBar(s);
  } catch (e) { console.warn('会话恢复失败', e); }
}

/* ══════════ deck builder ══════════ */
const DECKKEY = 'lycee_mix_decks';
const decks = () => JSON.parse(localStorage.getItem(DECKKEY) || '{}');
const saveDecks = d => localStorage.setItem(DECKKEY, JSON.stringify(d));

function deckStats(list) {
  const st = {total:list.length, CH:0,EV:0,IT:0,AR:0, ex:{0:0,1:0,2:0,3:0}, attr:{}};
  for (const a of ATTRS) st.attr[a]=0;
  const cnt = {};
  for (const cid of list) {
    const c = CARDS[cid]; if (!c) continue;
    st[c.t]++; st.ex[c.ex]=(st.ex[c.ex]||0)+1;
    for (const a of c.a) st.attr[a]++;
    cnt[cid]=(cnt[cid]||0)+1;
  }
  st.dup = Object.entries(cnt).filter(([k,v])=>v>4).map(([k])=>k);
  return st;
}
function renderStats(el) {
  const s = deckStats(myDeck());
  const maxa = Math.max(1,...ATTRS.map(a=>s.attr[a]));
  // cost 曲线: 1..5, 6+（费用 = 卡 cost 数组长度）
  const cb=[0,0,0,0,0,0];
  for (const cid of myDeck()){ const c=CARDS[cid]; const L=c&&c.cost?c.cost.length:0; if(L) cb[Math.min(L,6)-1]++; }
  const maxb=Math.max(1,...cb);
  const curve=`<div class="costcurve">`+
    cb.map((v,i)=>`<div class="ccol"><span class="cval">${v}</span><span class="cbar" style="height:${Math.round(v/maxb*56)}px;background:var(--acc2)"></span><span class="clab">${i<5?i+1:'6+'}</span></div>`).join('')+
    `</div>`;
  el.innerHTML =
    `<div>总数 <b>${s.total}</b> ｜ CH ${s.CH} · EV ${s.EV} · IT ${s.IT} · AR ${s.AR}
     ${s.dup.length?`<span style="color:var(--acc)">⚠ 超4张: ${s.dup.length} 种</span>`:'<span style="color:var(--ok)">✓ 无超4张</span>'}</div>
     <div>EX: ${[0,1,2,3].map(e=>`<b>${e}</b>×${s.ex[e]||0}`).join(' · ')}
      ${ATTRS.map(a=>`${a} <b>${s.attr[a]}</b><span class="bar" style="width:${s.attr[a]/maxa*40}px;background:${ATTRC[a]}"></span>`).join(' ')}</div>
     <div class="curvewrap"><span class="clabel">费用曲线</span>${curve}</div>`;
}
// 搜索: 卡号/卡名/效果/画师/原作 全文; 支持 `ap>=4` `ex:2` `cost:月` 等高级语法
function searchCards(q,ft,fa,fe) {
  q = (q||'').trim().toLowerCase();
  let adv = null, apMin=null, dpMin=null, spMin=null, exq=null, costq=null;
  // 解析高级 token
  const toks = q.split(/\s+/).filter(Boolean);
  const plain = [];
  for (const t of toks) {
    let m;
    if ((m = /^(ap|dp|sp)([:><=]+)(\d+)$/.exec(t))) {
      const v = +m[3];
      if (m[1]==='ap') apMin = v; else if (m[1]==='dp') dpMin = v; else spMin = v;
    } else if ((m = /^ex:(\d)$/.exec(t))) exq = +m[1];
    else if ((m = /^cost:(.+)$/.exec(t))) costq = costNorm(m[1]);
    else plain.push(t);
  }
  const kw = plain.join(' ');
  const res = Object.entries(CARDS).filter(([cid,c]) => {
    if (ft && c.t!==ft) return false;
    if (fa && !(c.a||[]).includes(fa)) return false;
    if (fe!=='' && fe!==undefined && fe!==null && String(c.ex)!==String(fe)) return false;
    if (exq!==null && c.ex!==exq) return false;
    if (apMin!==null && !(c.ap!=null && c.ap>=apMin)) return false;
    if (dpMin!==null && !(c.dp!=null && c.dp>=dpMin)) return false;
    if (spMin!==null && !(c.sp!=null && c.sp>=spMin)) return false;
    if (costq) { const w = costq.toLowerCase();
      if (!(c.cost||[]).some(a=>a.toLowerCase().startsWith(w))) return false; }
    if (!kw) return true;
    return cid.toLowerCase().includes(kw) || (c.n||'').toLowerCase().includes(kw)
        || (c.eff||'').toLowerCase().includes(kw)
        || (c.ill||'').toLowerCase().includes(kw)
        || (c.orig||'').toLowerCase().includes(kw);
  });
  res.sort((a,b)=>a[0]<b[0]?-1:1);
  return res;
}

/* ── 变体基础号 / 折叠 / 近似搜索 辅助 ── */
function meetsFilter(c, ft, fa, fe) {
  if (ft && c.t!==ft) return false;
  if (fa && !(c.a||[]).includes(fa)) return false;
  if (fe!=='' && fe!==undefined && fe!==null && String(c.ex)!==String(fe)) return false;
  return true;
}
// 编辑距离 (单列 DP, O(n))
function lev(a,b){ const m=a.length,n=b.length; if(!m)return n; if(!n)return m;
  if(Math.abs(m-n)>2) return 3;   // 早退: 长度差即决定距离>2
  let p=new Array(n+1); for(let i=0;i<=n;i++)p[i]=i;
  for(let i=1;i<=m;i++){ let prev=p[0]; p[0]=i;
    for(let j=1;j<=n;j++){ const tmp=p[j]; p[j]=Math.min(p[j]+1,p[j-1]+1,prev+(a[i-1]===b[j-1]?0:1)); prev=tmp; } }
  return p[n];
}
// 提取纯关键词 (去掉高级语法 token)
function plainKw(q){ q=(q||'').trim().toLowerCase();
  return q.split(/\s+/).filter(Boolean)
    .filter(t=>!/^(ap|dp|sp)([:><=]+)(\d+)$/.test(t)&&!/^ex:\d$/.test(t)&&!/^cost:/.test(t)).join(' ');
}
// 近似卡名搜索: 长度差≤2 且 首字符相同 预筛, 再算编辑距离≤2 (按距离升序, 上限 200)
function fuzzyName(kw, ft, fa, fe){ const L=kw.length; const tmp=[];
  for (const [cid,c] of Object.entries(CARDS)){
    if(!meetsFilter(c,ft,fa,fe)) continue;
    const n=(c.n||''); if(!n) continue;
    if(Math.abs(n.length-L)>2) continue;
    if(kw[0] && n[0]!==kw[0]) continue;
    const d=lev(kw,n); if(d<=2) tmp.push([cid,c,d]);
  }
  tmp.sort((a,b)=>a[2]-b[2]||(a[0]<b[0]?-1:1));
  return tmp.slice(0,200).map(([cid,c])=>[cid,c]);
}
// 变体基础号: CH-0001A -> CH-0001
function baseId(cid){ const m=/^([A-Z]+-\d+)[A-Z]*$/.exec(cid); return m?m[1]:cid; }
// 折叠变体: 同基础号只留主卡, 其余收进 variants
function foldVariants(list, on){
  if(!on) return list.map(e=>({single:true,e}));
  const groups={}, order=[];
  for(const e of list){ const b=baseId(e[0]); if(!groups[b]){groups[b]=[];order.push(b);} groups[b].push(e); }
  return order.map(b=>{ const arr=groups[b];
    if(arr.length===1) return {single:true,e:arr[0]};
    const main=arr.find(([cid])=>cid===b)||arr[0];
    return {single:false,e:main,variants:arr.filter(x=>x!==main)};
  });
}

// 行结构 = 7 个 grid 单元：缩略图 | 卡号 | 卡名 | 属性 | AP/DP/SP | EX | 行尾操作
// extra 只能给最后一格（.cextra），不能拼在行尾任意位置，否则尾部宽度逐行不同（根因 5）
function cardRow([cid,c], onclick, extra='', variant=false) {
  const d = document.createElement('div'); d.className='crow';
  // CDN 失败 -> 本地导出图 -> 占位卡背, 三级降级
  const local = `cards/${encodeURIComponent(cid)}.jpg`;
  // EV/IT/AR 没有数值也要占位：少一列会让 EX/操作区整行左移（根因 2）
  const pvp = (c.t==='CH' && c.ap!=null)
    ? `<span class="pvp">${c.ap}/${c.dp}/${c.sp}</span>`
    : `<span class="pvp pvp-na">—/—/—</span>`;
  // 变体行的缩进改由首列前沿的 .vindent 标记表示（CSS 里绝对定位），不再用 padding-left 整体偏移（根因 3）
  d.innerHTML =
    `${variant?'<span class="vindent"></span>':''}
    <img loading="lazy" src="${img(cid)}" data-local="${local}" onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src=this.dataset.local;}else{this.src='${back}';}">
    <span class="cid">${esc(cid)}${c.k?'✦':''}</span><span class="cname">${esc(c.n)}</span>
    <span class="attrs">${(c.a||[]).map(a=>`<img class="ai" src="${attrIcon(a)}" title="${a}">`).join('')}</span>${pvp}<span class="tg">EX${c.ex}</span><span class="cextra">${extra}</span>`;
  d.onclick = onclick;                              // 点击行 = 加入卡组（hover 不干扰）
  d.onmouseenter = e => showCardTip(cid, e);         // 左侧列表行 hover 出详情 tip（D4 只删了卡组网格的）
  d.onmousemove  = e => moveCardTip(e);
  d.onmouseleave = hideCardTip;
  return d;
}
function renderCardList(el, page, groups, add, opts) {
  el.innerHTML = '';
  const per = 60, pages = Math.max(1, Math.ceil(groups.length/per));
  const p = Math.max(0, Math.min(page|0, pages-1));
  const slice = groups.slice(p*per,(p+1)*per);
  for (const g of slice) {
    if (g.single) {
      el.appendChild(cardRow(g.e, ()=>add(g.e[0]), nearTag(opts, g.e[0])));
    } else {
      const expanded = opts.expanded.has(g.e[0]);
      const extra = `<button class="expbtn" data-exp>${expanded?'▴':'▾'}</button><span class="vcount">${g.variants.length+1} 变体</span>`+nearTag(opts, g.e[0]);
      const row = cardRow(g.e, ()=>add(g.e[0]), extra);  // 点主卡行 = 加主卡(与单卡一致)
      const exp = row.querySelector('.expbtn');
      if (exp) exp.onclick = e => { e.stopPropagation();   // 展开/收起: 独立按钮, 不冒泡加成卡
        if (opts.expanded.has(g.e[0])) opts.expanded.delete(g.e[0]); else opts.expanded.add(g.e[0]);
        renderCardList(el, p, groups, add, opts);
      };
      el.appendChild(row);
      if (expanded) for (const ve of g.variants) {
        const vrow = cardRow(ve, ()=>add(ve[0]), `<span class="vtag">变体</span>`+nearTag(opts, ve[0]), true);
        vrow.classList.add('vrow'); el.appendChild(vrow);
      }
    }
  }
  return p; // 实际生效的页码（已 clamp），供调用方回写
}
function nearTag(opts, cid){ return (opts&&opts.nearSet&&opts.nearSet.has(cid))?' <span class="neartag">近似</span>':''; }
function addToDeck(cid) { const d = myDeck(); if (d.length>=99) return; d.push(cid); deckChanged(); }
function removeFromDeck(idx) { myDeck().splice(idx,1); deckChanged(); }
/* ── 卡组以「大卡图 × 数量」网格呈现; 悬停出卡名/编号/大图/效果 ── */
function deckTile(cid, cnt) {
  const d = document.createElement('div'); d.className='dtile';
  d.innerHTML =
    `<img loading="lazy" src="${img(cid)}" data-local="cards/${encodeURIComponent(cid)}.jpg" onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src=this.dataset.local;}else{this.src='${back}';}">
     <span class="dcnt">×${cnt}</span>`;
  // D4：卡组网格不再弹大图浮窗 —— 原来 hover 就弹出 #cardTip 并一直杵在右半屏挡视线
  // （DOM 结构 / .dcnt 计数一律不动：gallery.js 的 deckCounts() 与 extras.js 的右键菜单都反读它）
  d.oncontextmenu = ev => { ev.preventDefault();
    const idxs = myDeck().map((x,j)=>x===cid?j:-1).filter(j=>j>=0);
    removeFromDeck(idxs[idxs.length-1]); hideCardTip(); };
  return d;
}
function deckChanged() {
  renderStats($('#stats')); renderStats($('#stats2'));
  const d = myDeck();
  const cnt={}; d.forEach(c=>cnt[c]=(cnt[c]||0)+1);
  const seen=new Set(); const uniq=[];
  d.forEach(cid=>{ if(!seen.has(cid)){seen.add(cid); uniq.push(cid);} });
  for (const elId of ['#deckList','#deckList2']) {   // 大厅与对局内构筑器两处同步渲染
    const el = $(elId); if (!el) continue;
    el.innerHTML='';
    uniq.forEach(cid=>el.appendChild(deckTile(cid, cnt[cid])));
    if (!uniq.length) el.innerHTML = '<div class="dempty">卡组为空 — 从左侧点卡加入</div>';
  }
}

/* ── 悬浮卡详情 ── */
let TIP = null;
function ensureTip() {
  if (TIP) return TIP;
  TIP = document.createElement('div'); TIP.id='cardTip'; TIP.hidden = true;
  document.body.appendChild(TIP); return TIP;
}
function tipHTML(cid, c) {
  const ai = a => `<img class="ai" src="${attrIcon(a)}" title="${a}">`;
  const pvp = (c.t==='CH' && c.ap!=null)
    ? `<div class="tip-pvp"><span>AP <b>${c.ap}</b></span><span>DP <b>${c.dp}</b></span><span>SP <b>${c.sp}</b></span></div>` : '';
  const cost = (c.cost && c.cost.length)
    ? `<div class="tip-line">cost ${c.cost.map(ai).join('')}</div>` : '';
  return `<img class="tip-img" src="${img(cid)}" data-local="cards/${encodeURIComponent(cid)}.jpg" onerror="if(!this.dataset.fb){this.dataset.fb=1;this.src=this.dataset.local;}else{this.src='${back}';}">
    <div class="tip-body">
      <div class="tip-title">${esc(c.n)} <span class="tip-cid">${esc(cid)}${c.k?' ✦':''}</span></div>
      <div class="tip-line">${c.t} · EX${c.ex} · ${(c.a||[]).map(ai).join('')}</div>
      ${pvp}${cost}
      ${c.eff ? `<div class="tip-eff">${esc(c.eff)}</div>` : '<div class="tip-eff dim">（无效果文本）</div>'}
      ${c.orig ? `<div class="tip-meta">原作 ${esc(c.orig)}${c.ill?' ／ 画师 '+esc(c.ill):''}</div>` : ''}
    </div>`;
}
function showCardTip(cid, ev) {
  const c = CARDS[cid]; if (!c) return;
  const t = ensureTip();
  t.innerHTML = tipHTML(cid, c);
  t.hidden = false; moveCardTip(ev);
}
function moveCardTip(ev) {
  if (!TIP || TIP.hidden) return;
  const w = TIP.offsetWidth, h = TIP.offsetHeight, pad = 16;
  let x = ev.clientX + pad, y = ev.clientY + pad;
  if (x + w > innerWidth  - 8) x = ev.clientX - w - pad;
  if (y + h > innerHeight - 8) y = Math.max(8, innerHeight - h - 8);
  TIP.style.left = Math.max(8, x) + 'px';
  TIP.style.top  = Math.max(8, y) + 'px';
}
function hideCardTip() { if (TIP) TIP.hidden = true; }
function refreshDeckSel() {
  const ds = decks(); const names = Object.keys(ds);
  for (const [sel,sel2] of [[$('#deckSel'),0],[$('#deckSel2'),0]]) {
    sel.innerHTML = names.map(n=>`<option>${esc(n)}</option>`).join('') || '<option value="">（无卡组）</option>';
  }
}
function loadDeckByName(n) {
  const d = decks()[n]; if (!d) return;
  setDeck([...d.cards]); deckChanged();
}

/* ── 卡组导入 / 导出 (文本格式 CH-0003x3) ── */
function parseDeck(text){
  const lines = (text||'').split(/[\n,]+/).map(s=>s.trim()).filter(Boolean);
  const cards=[]; const errors=[]; const notes=[];
  lines.forEach((raw,idx)=>{
    const m=/^([A-Za-z]+-\d+[A-Za-z]?)\s*[x×*]\s*(\d+)$|^([A-Za-z]+-\d+[A-Za-z]?)$/.exec(raw);
    if(!m){ errors.push({line:idx+1,raw}); return; }
    const cid=(m[1]||m[3]).toUpperCase();
    const n=m[2]?+m[2]:1;
    if(!CARDS[cid]){ errors.push({line:idx+1,raw:`${cid}（卡号不存在）`}); return; }
    for(let i=0;i<n;i++) cards.push(cid);
  });
  if(cards.length>99){ notes.push(`卡组 ${cards.length} 张超过 99 上限，已截取前 99 张`); cards.length=99; }
  return {cards, errors, notes};
}
function doImport(){
  modal(`<h3>导入卡组（替换当前卡组）</h3><textarea id="impTxt" class="decko" placeholder="CH-0003x3, EV-0010x2  （逗号或换行分隔）"></textarea>
    <div class="row"><button class="primary" id="impDo">解析并导入</button><button id="impClose">取消</button></div>
    <div id="impMsg" class="impmsg"></div>`, b=>{
    const ta=b.querySelector('#impTxt'), msg=b.querySelector('#impMsg');
    b.querySelector('#impClose').onclick=closeModal;
    b.querySelector('#impDo').onclick=()=>{
      const r=parseDeck(ta.value);
      if(r.cards.length===0){   // 仅当 0 张合法才整体拒绝
        msg.innerHTML=`<span class="err">未解析到任何合法卡。${r.errors.map(e=>'第'+e.line+'行：'+esc(e.raw)).join('；')}</span>`;
        return;
      }
      setDeck([...r.cards]); deckChanged();   // 有合法卡即导入(含截断), 非法行仅作警告
      const warn=r.notes.concat(r.errors.map(e=>'第'+e.line+'行无效：'+esc(e.raw)));
      msg.innerHTML=`<span class="ok">已导入 ${r.cards.length} 张${warn.length?' ｜ '+warn.join('；'):''}</span>`;
      toast(`已导入 ${r.cards.length} 张${warn.length?'（'+warn.length+' 行无效）':''}`);
    };
  });
}
function doExport(){
  const cnt={}; myDeck().forEach(c=>cnt[c]=(cnt[c]||0)+1);
  const txt=Object.keys(cnt).sort().map(cid=>`${cid}x${cnt[cid]}`).join('\n');
  if(navigator.clipboard) navigator.clipboard.writeText(txt).catch(()=>{});
  modal(`<h3>导出卡组（已尝试复制到剪贴板）</h3><textarea class="decko" readonly>${esc(txt)}</textarea>
    <div class="row"><button class="primary" id="expCopy">再复制一次</button><button id="expClose">关闭</button></div>`, b=>{
    b.querySelector('#expClose').onclick=closeModal;
    b.querySelector('#expCopy').onclick=()=>{ if(navigator.clipboard) navigator.clipboard.writeText(txt).catch(()=>{}); toast('已复制到剪贴板'); };
  });
}

/* ══════════ table ══════════ */
// passOverride：建房时用的密码（#roomPass）。此前一律取加入框 #joinPass，
// 一旦建房设了密码，房主自身后续 op 会带空密码被服务端拒绝（掷骰/硬币/撤销全失效）
function enterTable(j, passOverride) {
  me = {seat:j.seat, token:j.token, room:j.room, pass: passOverride !== undefined ? passOverride : $('#joinPass').value};
  viewFlipped = false; applyFlipViewBtn();  // 换房/重连：本地视角还原（只读状态，不发请求）
  needFullSync = true;                      // 进桌（含重连）一律全量，避免沿用上一个房间的 rev
  netFail = 0; clearNetFlag();
  saveSession();                            // 写会话存档，断线后可一键回桌
  $('#reconnBar')?.remove();
  $('#lobby').hidden = true; $('#tableScreen').hidden = false;
  $('#roomLabel').textContent = `房间 ${j.room}`;
  $('#seatLabel').textContent = j.seat==='s' ? '（观战）' : `（${j.seat==='1'?'1P':'2P'}）`;
  applySeatGating();                        // 观战门禁：进桌即生效，不等到点了才拦
  deckBackfillKey = '';                     // 换了房间/座位 → 允许重新回填一次
  deckPromptKey = '';                       // 换了房间/座位 → 允许重新提示选卡组
  applyLogPanel();
  refreshLoadDeckButtons();
  startPolling();
}
/* ── 观战门禁 ──
 * 集中一处按 me.seat 决定「玩家专属操作」的可用性，进桌调用一次即可。
 * 双向可切：观战 → 玩家（座位被别人让出后重连坐上）时按钮会重新启用。
 * 服务端仍独立拒绝观战 op（第二道防线），此处只做「别让用户白点」。
 */
const SEAT_GATE_TIP = '观战者无法操作（可由 1P/2P 玩家席执行，或建房后自己操作）';
// 统一的座位判定：任何需要玩家权限的入口都走这里，避免各处重复写 me.seat==='1'||me.seat==='2'
const isSeatPlayer = () => me.seat === '1' || me.seat === '2';
function applySeatGating() {
  const isPlayer = isSeatPlayer();
  // 前 6 个是固定 id；掷骰/硬币/撤销是顶栏动态追加的，同样给了 id
  const ids = ['btnCreator', 'btnLoadDeck', 'btnJanken', 'btnRestart', 'btnToken', 'btnUndo', 'btnDice', 'btnCoin', 'btnSurrender'];
  for (const id of ids) {
    const b = document.getElementById(id);
    if (!b) continue;
    if (b.dataset.tip === undefined) b.dataset.tip = b.title || '';   // 首次进入时记下原始 title
    b.disabled = !isPlayer;
    if (!isPlayer) {
      b.title = SEAT_GATE_TIP;
      b.setAttribute('aria-disabled', 'true');
    } else {
      b.removeAttribute('aria-disabled');
      b.title = b.dataset.tip;
    }
  }
  // 顶栏「观战中」徽章：仅观战身份且在桌内时显示
  const badge = $('#watchBadge');
  if (badge) badge.hidden = isPlayer || !me.room;
  // 观战者若正开着构筑 overlay，一并关掉（里面的「装入卡组并上场」已不可用）
  if (!isPlayer) { const ov = $('#creatorOverlay'); if (ov && !ov.hidden) ov.hidden = true; }
}
/* ── 离开房间 ──
 * 释放服务端座位 + 清本地会话 + 回大厅。服务端 act=leave 未上线时也必须能脱身：
 * 失败不阻塞，仅 toast 文案区分，本地会话照清。
 */
async function leaveRoom() {
  if (!me.room) return backToLobby();
  if (!await modalConfirm('确定离开房间？座位会被释放')) return;
  const room = me.room, token = me.token;
  let res = null, err = null;
  try {
    res = await api({act:'leave'}, {room, token});
  } catch (e) { err = e; }
  // 本地状态先清干净：无论服务端是否响应，用户都必须能回到大厅
  clearSession();
  me = { seat:'s', token:'', room:'', pass:'' };
  S = null;
  backToLobby();
  if (res && res.ok) toast(res.seat === 's' ? '已离开房间（观战身份无需释放座位）' : `已离开房间，${res.seat}P 座位已释放`);
  else if (res && res.err) toast(`已离开（服务端：${res.err}）`);
  else toast('已离开（服务端未响应）');
}
function backToLobby() {
  clearInterval(polling); polling=null;
  netFail = 0; clearNetFlag();
  viewFlipped = false; applyFlipViewBtn();   // 离桌 / 切房：本地视角复原
  $('#tableScreen').hidden = true; $('#lobby').hidden = false;
  refreshRooms(true);   // 回大厅静默刷新，不弹「已刷新」
  // 会话存档保留：刷新/误关页面后仍可从大厅「重新连接」回桌
  // （leaveRoom 走的是「显式离开」，它已在调用前 clearSession，这里读不到存档即不再显示重连条）
  $('#reconnBar')?.remove();
  const s = loadSession();
  if (s) showSessionBar(s);
}

function startPolling() {
  if (polling) clearInterval(polling);   // 防重入：重复 enterTable（如重连）不得叠加计时器
  polling = setInterval(pollState, 700); pollState();
}
/* ── 连接状态：失败计数 / 顶栏红色标记 ── */
function showNetFlag(n) {
  // 顶栏分两层后（docs/18 §2.3）#topbar 是 block 容器，直挂进去会独占一整行
  // （断网时顶栏从 2 行涨到 3 行，#tableWrap 被压矮 21px）。挂在 #tbMain 的 flex 流里才不破坏排版。
  const bar = $('#tbMain') || $('#topbar'); if (!bar) return;
  let el = document.getElementById('netFlag');
  if (!el) { el = document.createElement('span'); el.id = 'netFlag'; bar.appendChild(el); }
  el.textContent = `● 连接中断 · 重试中（第 ${n} 次）`;
  el.style.cssText = 'color:var(--acc,#ff5a6a);font-weight:700;margin-left:8px';
  netFlagged = true;
}
function clearNetFlag() {
  document.getElementById('netFlag')?.remove();
  netFlagged = false;
}
// 失败要区分「请求异常」与「服务端返回 err」；正常无变化（same）绝不计入
function pollFailed(err) {
  netFail++;
  needFullSync = true;                      // 恢复后强制 rev=0 全量，防增量丢失
  if (netFail >= 3) showNetFlag(netFail);    // 连续 3 次（约 2.1s）才提示，避免单次抖动误报
  console.warn(err ? `轮询失败（服务端错误）：${err}` : '轮询失败（请求异常）');
}
/* ── 房间 → 构筑器回填（§14.3）──
 * 之前的 bug：牌堆里明明有卡，构筑器却是空的 —— 本地 deck 只由 localStorage 填充，从不读房间。
 * ⚠️ 只能回填**自己**座位：服务端 hideCard 已把对手 deck 的 c 脱敏成 null，照抄会得到一串 null。
 */
function backfillDeckFromRoom() {
  if (!isSeatPlayer()) return;
  const key = `${me.room}:${mySeat()}`;
  if (key === deckBackfillKey) return;                 // 每个「房间+座位」只回填一次
  if (myDeck().length) { deckBackfillKey = key; return; }
  const zs = S && S.zones ? S.zones[mySeat()] : null;
  const ids = ((zs && zs.deck) || []).map(c => c.c).filter(Boolean);
  if (!ids.length) return;                             // 房间还没装卡组，下次 poll 再试
  deckBackfillKey = key;
  setDeck(ids); deckChanged();
  toast(`已从房间回填卡组 ${ids.length} 张（${seatText(mySeat())}）`);
}
/* ── 装入卡组：只装**自己的座位**（不做「替对手装载」）──
 * 每位玩家进房后自己选卡组、手动装到自己的 P 位。替对手装载会把对手的卡组定死，
 * 对手进房时还会被 backfillDeckFromRoom 回填成这套牌 —— 等于系统替他选了卡组。
 * 服务端 init 仍保留 dstSeat（AI / 测试用），但正常对局 UI 永远只传自己的座位。
 */
function loadDeckTo() {
  if (!isSeatPlayer()) return toast('观战者不能操作');
  const target = mySeat();
  const cards = myDeck();
  if (!cards.length) return toast('卡组为空');
  op({op:'init', cards, dstSeat: target});
  const ov = $('#creatorOverlay'); if (ov) ov.hidden = true;
}
function refreshLoadDeckButtons() {
  const host = $('#btnLoadDeck'); if (!host) return;
  document.getElementById('btnLoadDeck2')?.remove();   // 清掉旧版残留的「装载到对侧」按钮
  // 目标座位写进按钮文案：几 P 就装到几 P，只有一个入口，不存在「给对面装」的选项
  host.textContent = isSeatPlayer() ? `装入卡组并上场（${seatText(mySeat())}）` : '装入卡组并上场';
}
/* ── 进房先选卡组：自己座位还空着 → 自动摆出构筑器（只提示，不代装）──
 * Master 2026-12-10：进入房间应该先选择卡组、再手动装入自己的座位。
 * 这里只把「选卡组」这一步摆到面前；装不装、装哪套都由玩家点按钮决定。
 */
function maybeOfferDeckLoad() {
  if (!isSeatPlayer() || !S || !S.zones) return;
  const seat = mySeat();
  const key = `${me.room}:${seat}`;
  if (key === deckPromptKey) return;
  deckPromptKey = key;
  const zs = S.zones[seat] || {};
  if (((zs.deck || []).length + ((zs.hand || []).length)) > 0) return;   // 已装过 → 不打扰
  const ov = $('#creatorOverlay'); if (!ov) return;
  if (!myDeck().length) {                       // 构筑器空着 → 同步下拉里当前选中的卡组
    const sel = $('#deckSel2');
    if (sel && sel.value) loadDeckByName(sel.value);
  }
  const hint = $('#creatorHint');
  if (hint) {
    const hasAny = Object.keys(decks()).length > 0;
    hint.textContent = hasAny
      ? `请选择卡组 → 装入 ${seatText(seat)}（只装自己的座位）`
      : '还没有保存的卡组 —— 先用「导入」或搜索卡牌构筑一套';
  }
  ov.hidden = false;
}
/* ── 日志面板显隐（DOM/CSS 由 hy4-log 负责，这里只管状态与滚动）── */
const LOG_OPEN_KEY = 'lycee_log_open';                  // 默认 'true'（未写过即展开）
function logPanelOpen() {
  try { return localStorage.getItem(LOG_OPEN_KEY) !== 'false'; } catch (e) { return true; }
}
function applyLogPanel() {
  const open = logPanelOpen();
  const lp = document.getElementById('logPanel');
  if (lp) lp.hidden = !open;
  // 两个挂点都加上：hy4-log 的 CSS 无论挂在 body 还是 #tableWrap 上都能命中
  document.body.classList.toggle('log-open', open);
  document.getElementById('tableWrap')?.classList.toggle('log-open', open);
  const btn = document.getElementById('btnLog');
  if (btn) btn.textContent = open ? '日志 ▸' : '日志 ◂';
  const lc = document.getElementById('logContent');
  if (lc && open) lc.scrollTop = lc.scrollHeight;
}
function toggleLogPanel() {
  try { localStorage.setItem(LOG_OPEN_KEY, logPanelOpen() ? 'false' : 'true'); } catch (e) { /* 隐私模式忽略 */ }
  applyLogPanel();
}
async function pollState() {
  if (!me.room || !me.token) return;
  let j;
  try {
    j = await api({act:'state', room:me.room, pass:me.pass, token:me.token, rev: needFullSync ? 0 : (S?S.rev:0)});
  } catch (e) { return pollFailed(null); }   // 请求异常：网络中断 / 非 JSON 响应
  // 成功响应为完整 state（无 err）；仅错误带 err。对带 ok 的旧服务端同样兼容
  if (!j || j.err) return pollFailed((j && j.err) || 'state 返回为空');
  if (netFail) { netFail = 0; if (netFlagged) { clearNetFlag(); toast('已重新连接'); } }
  if (j.same) { needFullSync = false; return; }   // same = 我们 rev 已与服务端最新一致，无需再全量
  S = j; needFullSync = false;
  backfillDeckFromRoom(); refreshLoadDeckButtons(); maybeOfferDeckLoad();
  renderTable();
  window.LyceeRules?.onState?.(S, me);   // 跨 agent 钩子（规则辅助层，可选）
}
function op(...ops) {
  // 网络失败在此包装层兜底（api() 仍按契约 throw，pollState 靠它计失败数）：
  // catch 后 toast 提示并返回 null —— 与下方「服务端返回 err」分支同为 null，
  // 调用方（doUndo / janken / showPeek 链）均已按 null=失败 处理，语义兼容
  return api({act:'op'}, {room:me.room, pass:me.pass, token:me.token, ops}).then(j=>{
    if (!j || j.err) { toast((j && j.err) || '操作失败'); return null; }
    // 服务端会把「被拒的操作」放进 secret.warn（如已行动角色禁止 rotate：提示改走唤醒、规则 997）。
    // 它不入 log / 不改 rev，前端必须用 toast 明示，否则玩家只会觉得「点了没反应」。
    for (const w of (j.secret && j.secret.warn) || []) {
      console.info('[op warn]', w);                     // 不用 error：这不是前端故障
      toast(w.msg || `操作 ${w.op || ''} 被忽略`);
    }
    S = j; renderTable(); return j;
  }).catch(()=>{
    toast('网络异常，请重试');
    return null;
  });
}
// undo 被服务端拒绝时返回 HTTP 200 + 完整 state（无 err），只在 log 末尾写「…期间有其他操作，无法撤销」
// 故成功判定需额外查 log，否则用户会误以为撤销成功
function doUndo() {
  return op({op:'undo'}).then(j => {
    if (!j) return;
    const last = (j.log||[]).slice(-1)[0];
    const m = last ? (last.m||'') : '';
    // 两种拒绝原因文案不同，须分别提示，避免「无可撤销」被误报成「期间有其他操作」
    // ⚠️ 这里刻意保留原生 alert：e2e F-01/F-02 钉住 dialogs 里的 alert 文案作为契约。
    // P2 弹窗清零不包含这两处（改 toast 会让 F-01/F-02 必红，且撤销失败是需要打断注意的阻断性提示）。
    if (/无可撤销/.test(m)) alert('暂无可撤销的操作');
    else if (/无法撤销|期间有其他操作/.test(m)) alert('撤销失败：期间有其他操作');
  });
}
const isMine = p => me.seat === p;
/* 自己盾区有几张（0 = 没有盾，界面不提供「用盾代受」—— 服务端会正当拒绝）。
   盾区是公开区，所以界面上「有没有盾」是公开信息，不是私密推断。 */
const myShieldCount = () => {
  if (me.seat !== '1' && me.seat !== '2') return 0;
  const sh = (((S || {}).zones || {})[me.seat] || {}).shield;
  return Array.isArray(sh) ? sh.length : 0;
};
const mySeat = () => (me.seat==='1'||me.seat==='2') ? me.seat : '1';
// 布局槽位：'1' = 屏幕下半屏（恒为「我」）· '2' = 屏幕上半屏（恒为「对手」）
// 只用于屏幕几何；真实 seat 仍用于 S.zones[seat] / isMine() / dataset.seat / op 提交。
// ⚠️ 必须声明在 mySeat 之后（const 箭头函数有 TDZ），否则首次渲染就抛 ReferenceError。
// 本地视角翻转（P3）：纯本地只读状态，不发任何网络 op；leaveRoom / 切房时复原为 false。
let viewFlipped = false;
const slotOf = p => ((p === mySeat()) !== viewFlipped ? '1' : '2');
// P3：视角切换按钮文案与 viewFlipped 同步
function applyFlipViewBtn() {
  const b = $('#btnFlipView');
  if (b) b.textContent = viewFlipped ? '还原视角' : '切换视角';
}
// 对手那半屏的卡图要倒过来（面对面桌面）。角度**累加**：已行动/横置的 90° 要变 270°。
const flipDeg = p => (slotOf(p) === '2' ? 180 : 0);
const cardRot = (p, deg) => {
  const d = (deg || 0) + flipDeg(p);
  return d ? `rotate(${d}deg)` : '';
};

/* ══════════ 自动结算（v4.0，docs/28 §2 / §3）══════════
 * 边界（AGENTS.md §0）：默认**开启**；顶栏 #btnAutoResolve 可退回纯手动桌面。
 * 两条路互不交叉 —— 开关关掉时下面所有逻辑一律不生效，判据只有一处：autoResolveOn()。
 * 手动桌面的 declAdd / declCost / declPay / declClear 入口一个都不删（关掉时正是靠它们）。
 * 前端只发意图（declare / pass / resolve）；窗口、优先权、结算结果一律以服务端 chain 为唯一真源：
 * 这里**不自己算**「该谁动」，也**不写日志**（日志由服务端写进 log，前端再编一份必然漂移）。 */
const AUTO_RESOLVE_KEY = 'lycee_auto_resolve';   // 'false' = 关；缺省或其它值 = 开（默认开）
function autoResolveOn() {
  try { return localStorage.getItem(AUTO_RESOLVE_KEY) !== 'false'; } catch (e) { return true; }
}
// 房间级规则模式（服务端 state.mode）：auto = 服务端按规则守门，manual = 纯手动桌面。
// 缺键（老房间）= manual —— 与后端 ensureMode() 同一口径，绝不把老房间当成 auto 去拦操作。
function roomModeAuto() { return !!(S && S.mode === 'auto'); }
/* ── T-035（docs/46 §2.4 裁决 2-A/2-B）：auto 模式下把「与自动路径重复的手动入口」**不渲染** ──
 * 判据还是上面那两个（不新造第三份）：
 *   autoResolveOn() = 玩家顶栏开关（关掉 = 退回纯手动桌面，裁决 2-D：旧入口一个都不能少）
 *   roomModeAuto()  = 房间规则模式（服务端真的在按自动规则执行）
 * **两把锁都开才隐藏**：只判 localStorage 那个开关的话，「本地开着 / 房间却是 manual」
 * （观战进房、别人建的 manual 房、测试脚本直接 act=create）会出现
 * 「按钮没了、服务端又不自动抽牌」的死局。只要房间是 manual，旧入口一律保留。
 * web/rules.js 走 window.LyceeApp.hideManualEntries() 拿同一份结论，**不许自己再判一遍**。
 * 隐藏方式 = 条件渲染（裁决 2-B），不是 CSS display:none。 */
function hideManualEntries() { return autoResolveOn() && roomModeAuto(); }
// P1：根容器模式类（与 hideManualEntries() 同一真相源）—— .mode-auto 下 .manual-only 由 style.css 统一收起。
// 切开关 / 轮询收到对端 setMode / 首次进房都要同步，所以挂在 applyAutoResolveBtn() 与 renderTable() 两处。
function syncTableModeClass() {
  const scr = $('#tableScreen');
  if (!scr) return;
  const auto = hideManualEntries();
  scr.classList.toggle('mode-auto', auto);
  scr.classList.toggle('mode-manual', !auto);
  // P3：手动 / 裁判修正模式徽标（仅房间 manual / 开关关闭时显示，切回 auto 自动隐藏）
  const mb = $('#manualModeBadge');
  if (mb) mb.hidden = auto;
}
// 按钮的 aria-pressed / 文案必须与 localStorage 一致，否则刷新后开关会骗人
function applyAutoResolveBtn() {
  const b = $('#btnAutoResolve');
  if (!b) { syncTableModeClass(); return; }
  const on = autoResolveOn();
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.textContent = on ? '自动结算：开' : '自动结算：关';
  b.title = on
    ? '自动结算已开启：手牌拖进宣言区 = 宣言，服务端询问对应后才结算；点此退回手动桌面'
    : '手动桌面：宣言区只当费用位，判定与结算全由你手动做；点此开启自动结算';
  syncTableModeClass();
}
function toggleAutoResolve() {
  const next = !autoResolveOn();
  try { localStorage.setItem(AUTO_RESOLVE_KEY, next ? 'true' : 'false'); } catch (e) { /* 隐私模式忽略 */ }
  applyAutoResolveBtn();
  /* 2026-12-10：服务端也有一个房间级 mode（auto/manual），它决定**规则守门**的开关
     （阶段/宣言权、费用原子化、手牌搬运收敛）。只改 localStorage 的话，
     玩家点「退回手动桌面」后服务端仍在按自动规则拒操作 —— 开关就成了骗人的按钮。
     所以坐在房间里时同步发给服务端；不在房间/观战者不发（没有可改的对象）。 */
  if (S && me && me.room && isSeatPlayer()) {
    // 只在房间模式真的要变时才发：同模式的 setMode 会被服务端正当拒绝（弹一条无意义的 toast）
    const want = next ? 'auto' : 'manual';
    if (!S.mode || S.mode !== want) op({ op: 'setMode', mode: want });
  }
  if (S) renderTable();                 // 提示条随开关出现 / 消失
  toast(next ? '自动结算已开启' : '已退回手动桌面（宣言区只做费用位）');
}
// 宣言区顶部那条「当前窗口 + 谁有优先权」的提示（docs/28 §3.1 的 window / priority）。
// 只在**自己**那半边画：chain 是双方共用的同一条串，画两遍只是噪音。
// chain === null（或旧房间缺该键）⇒ 整块不画，不许报错。
const CHAIN_WIN_TEXT = { declare: '宣言中', response: '等待对应', resolve: '结算' };
function chainBarLabel(ch) {
  const mine = ch.priority === mySeat();
  const who = mine ? '我优先' : '对方优先';
  const win = CHAIN_WIN_TEXT[ch.window] || CHAIN_WIN_TEXT.declare;
  // 「等待对应」的括号里本来就该写「谁该回应」，其余两步把优先权接在后面
  return ch.window === 'response' ? `${win}（${who}）` : `${win} · ${who}`;
}
// 按钮一律只发意图，不改本地任何状态：拒绝由服务端放进 secret.warn，op() 已统一 toast
// pass 的效果随服务端口径走（非链主放弃对应 → 直接进结算），所以回执按**返回的 state** 说，
// 不在这里替服务端猜「要不要再点一次」：window 变了就提示可以结算了。
function chainPass() {
  if (!autoResolveOn()) return;
  if (!isSeatPlayer()) return toast('观战者不能操作');
  if (!S || !S.chain) return toast('当前没有进行中的连锁');
  return op({ op: 'pass' }).then(j => {
    if (!j) return;
    const ch = j.chain || null;
    toast(ch && ch.window === 'resolve' ? '已确认无对应：进入结算窗口' : '已表示无对应，等待对方', 2400);
  });
}
function chainResolve() {
  if (!autoResolveOn()) return;
  if (!isSeatPlayer()) return toast('观战者不能操作');
  if (!S || !S.chain) return toast('当前没有进行中的连锁');
  // 双保险：按钮已经置灰，这里再挡一次（禁用态被脚本派发 / 键盘触发时也不该发出一条注定被拒的 op）
  if ((S.chain.items || []).some(it => it && it.paid !== true))
    return toast('还有宣言没付清费用，先付完再结算', 2800);
  return op({ op: 'resolve' }).then(j => {
    if (!j) return;
    // 只给一行回执：抽了几张 / 弃了几张这类细节由服务端写进日志，前端不再复述
    toast(j.chain ? '已结算 1 条连锁，还有连锁等待结算' : '这条连锁已结算完毕（明细见日志）', 2600);
  });
}
/* ══════════ 能力对应（第四期 P2-b，docs/32 §9；规则 1105 的第一/第二类）══════════
 * 与「从手牌选卡对应」的本质差异：能力对应是**场上已有角色 → 使用它的能力 → 卡不移动**
 * （规则 1462 明写宣言的卡不进宣言区）。所以它是一条**不带卡的支路**：
 *   wire 上发 {op:'respond', ability:{i:<角色实例 id>, n:<能力序号，从 0 起>}}，ids 为空。
 *
 * 🚨 能力条目的解析**只在服务端**（server/rules/abilities.php 的 lycee_card_abilities）。
 * 前端绝不在 CARDS[cid].eff 上再写一遍：AGENTS §5 第 1 条 —— 凭印象写进契约的分支会整条变死代码、
 * 而且不报错。这里只做一件事：把服务端给的条目画出来。
 *
 * 缓存：按卡号缓存整份条目表（卡面数据不随对局变化，一次拉过就不重拉）。
 * 失败口径与 POSLIMIT 同一条软辅助纪律：拉不到 ⇒ 当作「这张卡没有可对应能力」，
 * 绝不把正常操作变死键，也不弹假的能力条目。 */
const ABILITY_CACHE = Object.create(null);   // cid -> 条目数组（拉过才有键）
const ITEM_GRANT_CACHE = Object.create(null); // itemCid -> G1 授予能力 spec 或 null
let BASIC_DECL_NAMES = ['ステップ', 'サイドステップ', 'オーダーステップ', 'ジャンプ', 'タッチ', 'エスケープ'];
const NON_DECL_BASIC_NAMES = new Set([
  'アグレッシブ', 'ダッシュ', 'アタッカー', 'ディフェンダー', 'サイドアタック',
  'タックス・ウェイクアップ', 'タックス・トラッシュ', 'エンゲージ', 'アシスト', 'サプライズ',
  'リカバリー', 'ターンリカバリー', 'ペナルティ', 'ガッツ', 'ボーナス', 'デッキ・ボーナス',
  'チャージ', 'プリンシパル', 'サポーター', 'コンバート',
]);
let ABILITY_PENDING = null;                  // 进行中的一次批量请求（同一帧内多个调用共用）
let ABILITY_FAIL_AT = 0;                     // 上次失败的时刻：失败后 30s 内不再重试
// 批量拉取（服务端上限 40 张）：只问**还没缓存过**的卡号，拉回来整批写缓存。
// 失败不写缓存（之后还能重试），也不抛 —— 与 POSLIMIT 同一条软辅助纪律。
// ⚠️ 失败必须有退避：renderTable 会随轮询反复进来，无退避的话一次接口故障就变成每 700ms 一次请求风暴。
function fetchAbilities(cids) {
  const need = [...new Set((cids || []).filter(c => c && !ABILITY_CACHE[c]))].slice(0, 40);
  if (!need.length) return Promise.resolve();
  if (ABILITY_PENDING) return ABILITY_PENDING;         // 同一时间只发一批
  if (Date.now() - ABILITY_FAIL_AT < 30000) return Promise.resolve();
  ABILITY_PENDING = api({ act: 'abilities', cids: need.join(',') }).then(j => {
    const map = (j && j.abilities) || {};
    const ig = (j && j.itemGrants) || {};
    if (j && Array.isArray(j.basicDeclNames) && j.basicDeclNames.length) {
      BASIC_DECL_NAMES = j.basicDeclNames.slice();
    }
    // 服务端漏给的卡号也写空数组（= 确实没有能力），否则每一帧都会重拉同一张
    for (const c of need) {
      ABILITY_CACHE[c] = Array.isArray(map[c]) ? map[c] : [];
      ITEM_GRANT_CACHE[c] = (ig && ig[c] && typeof ig[c] === 'object') ? ig[c] : null;
    }
    return j;
  }).catch(() => {
    ABILITY_FAIL_AT = Date.now();
    console.warn('能力条目未加载，本帧不显示能力对应入口');
    return null;
  }).then(r => { ABILITY_PENDING = null; return r; });
  return ABILITY_PENDING;
}
// 自己场上「有可宣言能力」的角色：返回 [{card, list:[条目…]}]。只读状态，不碰任何区。
// 这条能力现在能不能用（前端软辅助，与服务端 chainAbilityEntry 的五条判据对齐）。
// 返回 '' = 可用；非空 = 给玩家看的原因（**不带规则行号**，AGENTS §4）。
// ⚠️ 这是**提示**不是门禁：服务端仍会独立判一次（《铁律》说「前端置灰只是提示，越过它直接发包太容易」）。
//    所以这里宁可少拦 —— 拿不准就返回 '' 放行，让服务端做权威判定，别把合法操作变成死键。
function abilityBlockedReason(card, a) {
  // ① [T] 要求角色未行动（规则 1289-1290 / 1293）：r=1 = 已行动
  const cost = Array.isArray(a && a.cost) ? a.cost : [];
  if (cost.indexOf('T') >= 0 && Number(card && card.r) === 1) return '已行动，[T] 付不出：先唤醒';
  // ② 印刷特殊能力被 gr[] 标记失能（lose special / allSpecial）
  if (!(a && a.__itemSrc)) {
    const abName = String((a && a.name) || '');
    for (const g of (Array.isArray(card && card.gr) ? card.gr : [])) {
      if (!g || g.m !== 'lose') continue;
      if (g.k === 'allSpecial' || (g.k === 'special' && abName && g.n === abName)) return '该特殊能力已失能';
    }
  }
  // ③ 次数上限（规则 1143-1144 / 1949）：只认「１ターンに N 回まで使用可能」
  const txt = String((a && a.text) || '');
  const m = txt.match(/１ターンに([０-９0-9]+)回まで使用可能/);
  if (m) {
    const n = Number(String(m[1]).replace(/[０-９]/g, ch => String(ch.charCodeAt(0) - 0xFF10)));
    if (n > 0) {
      // 使用记录按「回合|座位|角色实例|序号」存，键与服务端一致（换回合自然归零）
      const used = Number(((S && S.abilityUse) || {})[[S && S.turn ? S.turn.no : 1, mySeat(), card.i, a.__n].join('|')] || 0);
      if (used >= n) return '本回合已用 ' + used + ' 次（上限 ' + n + ' 次）';
    }
  }
  return '';
}

function cardEquippedItems(seat, charI) {
  const field = ((S && S.zones && S.zones[seat]) || {}).field || [];
  return field.filter(x => x && x.c && (x.layer || layerOf(x.c)) === 'item' && Number(x.host) === Number(charI));
}
function cardItemGrants(seat, card) {
  const out = [];
  for (const it of cardEquippedItems(seat, card.i)) {
    const spec = ITEM_GRANT_CACHE[it.c];
    if (spec) out.push({ item: it, spec });
  }
  return out;
}
function cardActiveBasicAbilities(card) {
  if (!card || !card.c) return [];
  const gr = Array.isArray(card.gr) ? card.gr : [];
  const lostAll = gr.some(g => g && g.m === 'lose' && g.k === 'allBasic');
  if (lostAll) return [];
  const lostNames = new Set(gr.filter(g => g && g.m === 'lose' && g.k === 'basic').map(g => String(g.n || '')));
  const declSet = new Set(BASIC_DECL_NAMES);
  const found = [];
  const add = nm => {
    if (!nm || !declSet.has(nm) || lostNames.has(nm) || found.includes(nm)) return;
    found.push(nm);
  };
  for (const a of (ABILITY_CACHE[card.c] || [])) {
    if (a && a.name) add(String(a.name));
  }
  for (const g of gr) {
    if (g && g.m === 'grant' && g.k === 'basic' && g.n) add(String(g.n));
  }
  return found;
}
function cardDeclarableSpecials(seat, card) {
  const declSet = new Set(BASIC_DECL_NAMES);
  const list = ABILITY_CACHE[card.c] || [];
  const out = [];
  for (let n = 0; n < list.length; n++) {
    const a = list[n];
    if (!a || a.declarable !== true) continue;
    const nm = String(a.name || '');
    if (declSet.has(nm) || NON_DECL_BASIC_NAMES.has(nm)) continue;
    out.push({ a, n, itemSrc: null, blocked: abilityBlockedReason(card, Object.assign({ __n: n }, a)) });
  }
  for (const { item, spec } of cardItemGrants(seat, card)) {
    const a = { name: spec.name || cname(item.c), cost: spec.cost || [], text: spec.text || '', declarable: true };
    const itemSrc = { src: 'item', srcI: Number(item.i), itemCid: item.c };
    out.push({ a, n: 0, itemSrc, blocked: abilityBlockedReason(card, Object.assign({ __n: 0, __itemSrc: itemSrc }, a)) });
  }
  return out;
}

function myFieldAbilities() {
  const seat = mySeat();
  const zs = (S && S.zones) ? S.zones[seat] : null;
  const field = (zs && Array.isArray(zs.field)) ? zs.field : [];
  const out = [];
  for (const c of field) {
    if (!c || !c.c) continue;
    if ((c.layer || layerOf(c.c)) !== 'char') continue;   // 只有角色有「能力」这回事
    const ok = cardDeclarableSpecials(seat, c);
    if (!ok.length) continue;
    out.push({ card: c, list: ok });
  }
  return out;
}
// 统一特殊能力宣言/对应发包（T-057）：空链发 declare、响应窗口发 respond。
// auto 模式下自动收集 [T] → tapIds 与属性手牌代偿 → costIds（含同能力兼具两者、以及 G1 道具授予能力 src:'item'）。
// manual 模式保持旧行为，代偿由玩家手动处理。
async function chainUseSpecialAbility(mode, cardId, n, ability, itemSrc) {
  if (!autoResolveOn()) return;
  if (!isSeatPlayer()) return toast('观战者不能操作');
  if (mode === 'respond' && (!S || !S.chain)) return toast('当前没有进行中的连锁');
  const cost = (ability && Array.isArray(ability.cost)) ? ability.cost : [];
  const nm = (ability && ability.name) ? ability.name : `能力 ${Number(n) + 1}`;
  const needTap = cost.indexOf('T') >= 0;
  const attrCost = cost.filter(x => x && x !== 'T' && x !== '0');
  let tapId = null;
  let costIds = null;
  if (roomModeAuto()) {
    if (needTap) {
      tapId = await pickTapCost(nm);
      if (!tapId) return null;
    }
    if (attrCost.length > 0) {
      costIds = await chainPickCost(attrCost.length, nm, '', attrCost);
      if (!costIds) return null;
    }
  }
  const abObj = { i: Number(cardId), n: Number(n) };
  if (itemSrc && itemSrc.src === 'item') {
    abObj.src = 'item';
    abObj.srcI = Number(itemSrc.srcI);
  }
  const body = { op: mode, ability: abObj };
  if (tapId) body.tapIds = [tapId];
  if (costIds && costIds.length) body.costIds = costIds;
  return op(body).then(j => {
    if (!j) return null;
    toast(mode === 'respond'
      ? '已用这条能力对应（卡留在场上，等待对方应对）'
      : '已宣言特殊能力（卡留在场上，等待对方对应）', 2600);
    return j;
  });
}
function chainRespondAbility(cardId, n, ability, itemSrc) {
  return chainUseSpecialAbility('respond', cardId, n, ability, itemSrc);
}
// 能力选择浮层：**复用现有 modal()**，不造第二套浮层（AGENTS §5 第 2 条的同一纪律）。
// 一条能力都没有时返回 false（调用方据此不弹），有则弹并返回 true。
function chainRespondAbilityMenu() {
  if (!autoResolveOn()) return false;
  const groups = myFieldAbilities();
  if (!groups.length) return false;
  modal(`<h3>用角色能力对应</h3>
    <div class="hint">能力对应不改动场上的卡：选一条能力，它会作为一条无卡宣言进链。</div>
    <div class="rowwrap" style="max-height:52vh;overflow:auto"></div>`, b => {
    const wrap = b.querySelector('.rowwrap');
    wrap.style.display = 'block';
    for (const g of groups) {
      // 角色抬头：卡名来自对局状态 -> 一律 esc()（SEC-1）
      const head = document.createElement('div');
      head.className = 'row';
      head.style.cssText = 'margin:6px 0 2px;font-weight:700;font-size:12px;color:var(--tx2)';
      head.textContent = `${cname(g.card.c)}（场上 · 卡 ${g.card.i}）`;
      wrap.appendChild(head);
      for (const one of g.list) {
        const x = document.createElement('button');
        x.className = 'mitem';
        // 能力名可能为空（卡面以正文开头）：不编名字，直接写「能力 N」（AGENTS §4：只说是什么）
        const baseNm = one.a && one.a.name ? one.a.name : `能力 ${one.n + 1}`;
        const nm = one.itemSrc ? `${baseNm}（装备：${cname(one.itemSrc.itemCid)}）` : baseNm;
        // 用不了的能力**照样列出来但置灰**：直接藏掉会让玩家以为「这张角色没有这条能力」，比置灰更难理解。
        const blocked = String(one.blocked || '');
        x.textContent = nm + (blocked ? `（不可用：${blocked}）` : '（→ 对应）');
        // title 只描述**是什么**，绝不写规则行号（AGENTS §4）
        x.title = blocked || '这条能力作为一次对应进链：卡留在场上不动';
        if (blocked) {
          x.disabled = true;
          x.style.opacity = '0.55';
          x.style.cursor = 'not-allowed';
        } else {
          x.onclick = () => { closeModal(); chainRespondAbility(g.card.i, one.n, one.a, one.itemSrc); };
        }
        wrap.appendChild(x);
      }
    }
  });
  return true;
}
/* 支付费用（payCost）：从自己手牌挑费用卡挂到**自己那条未付清的宣言**上。
 * 没有这个入口，链上的宣言永远 paid=false，而 resolve 又不校验 paid —— 费用等于可以白嫖。
 * 选择界面沿用 stackMenu 那套 .rowwrap + .peekcard 多选 + 确认按钮，不另造控件。 */
function chainPayCost(seq) {
  if (!autoResolveOn()) return;
  if (!isSeatPlayer()) return toast('观战者不能操作');
  const zs = S && S.zones ? S.zones[mySeat()] : null;
  const hand = (zs && Array.isArray(zs.hand)) ? zs.hand : [];
  if (!hand.length) return toast('手牌是空的：没有可以当费用的卡');
  modal(`<h3>支付费用 · 宣言 #${seq}</h3>
    <div class="hint">从手牌选费用卡（可多选）：选中的卡挂到这条宣言上，结算后进墓地</div>
    <div class="rowwrap" style="max-height:44vh;overflow:auto"></div>
    <div class="row"><button class="primary" id="payCostGo">确认支付</button><button id="payCostCancel">取消</button></div>`, b => {
    const wrap = b.querySelector('.rowwrap');
    const pick = new Set();
    for (const c of hand) {
      const dd = document.createElement('div');
      dd.className = 'peekcard'; dd.style.cursor = 'pointer';
      // 卡名来自对局状态 -> 一律 esc()（SEC-1）
      dd.innerHTML = `<img src="${c.c ? img(c.c) : back}" onerror="this.src='${back}'"><div>${c.c ? esc(cname(c.c)) : '??'}</div>`;
      dd.onclick = () => {
        if (pick.has(c.i)) { pick.delete(c.i); dd.style.outline = ''; }
        else { pick.add(c.i); dd.style.outline = '2px solid var(--acc)'; }
      };
      wrap.appendChild(dd);
    }
    b.querySelector('#payCostCancel').onclick = closeModal;
    b.querySelector('#payCostGo').onclick = () => {
      const ids = [...pick];
      if (!ids.length) return toast('先在列表里选至少 1 张费用卡');
      closeModal();
      op({ op: 'payCost', seq, ids }).then(j => {
        if (!j) return;                       // 被拒：secret.warn 的 msg 已由 op() 原样 toast
        toast(`已支付 ${ids.length} 张费用卡（挂在该条宣言上，结算后进墓地）`, 2800);
      });
    };
  });
}
/* 手牌 → 宣言区 / 格位（自动结算开）：发 declare。
 * 契约：**一次宣言 = 一张卡 = 一条 item**（规则 0810/0814）。角色登场与道具装备是两个行动：
 * 角色结算落场之后，道具才作为另一条 declare 指定场上的角色（host=角色实例 id）。
 * 落点决定 dst（declare 时一次定死，结算照着送）：
 *   · 拖到**宣言区空白处**（decl.hitTest 的 seq=null）：**不带 slot** → 结算时卡留在宣言区、
 *     服务端日志提示「请手动登场」。不替玩家猜格位（AGENTS §0）。
 *   · 拖到**场上的格位**：带 slot（'G'..'L'）—— 落格意图由玩家自己表达，服务端照着送。
 *   · 道具单独宣言：走 host = 自己场上那张角色的实例 id（规则 0814）。
 * declare 成功 = 卡**立刻离开手牌进 zones.decl（dq=seq）**，所以这里绝不能假设「宣言后手牌不变」，
 * 也不要自己再补 declAdd（服务端已经写好了）。
 * ⚠️ 这里**不替服务端判时机**（不提「不是我的宣言时机」这类前置）：前端只发意图，
 *    拒绝口径与文案全在服务端的 secret.warn 里，两处各判一次迟早分叉。 */
/* ── 使用代偿 [T] 的角色选择（规则 0603 / 1164 / 1282-1296，2026-12-11）────────
   能力条目的 cost 里含 'T' 时，auto 房间要求**宣言/对应时当场指定 1 个未行动的己方场上角色**
   （服务端 chainAtomicCostError 的口径）。以前前端不发 tapIds → 这类能力在 auto 下必被拒，
   玩家只会看到「请指定 1 个……」却没有任何可选入口。这里补上唯一的合法入口。
   候选条件与服务端 paySplit 对齐：己方 field、layer=char、r!==1、有正式格位、非刚登场（jt）。
   属性/费用匹配仍由服务端判，前端只收集「哪一张」，绝不自己算能不能付。 */
function pickTapCost(abilityName) {
  return new Promise(resolve => {
    if (!(S && S.zones)) return resolve(null);
    const zs = S.zones[mySeat()] || {};
    const field = (Array.isArray(zs.field) ? zs.field : []).filter(c => {
      if (!c || !c.c) return false;
      const lay = c.layer || layerOf(c.c);
      if (lay !== 'char') return false;
      if (Number(c.r) === 1) return false;                       // 已行动：付不出 [T]
      if (c.jt) return false;                                    // 刚登场：本回合不能付 [T]
      if (!['G', 'H', 'I', 'J', 'K', 'L'].includes(String(c.slot || ''))) return false;
      return true;
    });
    if (!field.length) {
      toast('没有可支付 [T] 的角色（需要未行动、非刚登场、在格位上的己方角色）');
      return resolve(null);
    }
    let settled = false;
    const finish = v => { if (settled) return; settled = true; modalCancelHook = null; resolve(v); };
    modal(`<h3>支付 [T] · ${esc(abilityName || '能力')}</h3>
      <div class="hint">这条能力的使用代偿要支付 [T]：请选 1 个未行动、非刚登场的己方场上角色。选中的角色会当场转为「已行动」。</div>
      <div class="rowwrap" style="max-height:44vh;overflow:auto"></div>
      <div class="row"><button class="primary" id="tapCostGo">确认支付</button><button id="tapCostCancel">取消</button></div>`, b => {
      const wrap = b.querySelector('.rowwrap');
      let picked = 0;
      for (const c of field) {
        const dd = document.createElement('div');
        dd.className = 'peekcard'; dd.style.cursor = 'pointer';
        dd.dataset.i = String(c.i); dd.dataset.cid = String(c.c || '');
        // 卡名来自对局状态 -> 一律 esc()（SEC-1）
        // P1a：补格位标签（G·前左 … L·后右），场上有同名卡 / 同画师卡时能分辨。
        // 复用全局 SLOT_LABEL（{G:'前·左'…}），不再另建同名常量遮蔽它。
        const slotTxt = c.slot ? `${c.slot}·${SLOT_LABEL[c.slot] || ''}` : '';
        dd.innerHTML = `<img src="${c.c ? img(c.c) : back}" onerror="this.src='${back}'"><div>${esc(cname(c.c))}</div>`
          + (slotTxt ? `<div class="peekcard-meta">${esc(slotTxt)}</div>` : '');
        dd.onclick = () => {
          picked = c.i;
          for (const el of wrap.children) el.style.outline = '';
          dd.style.outline = '2px solid var(--acc)';
        };
        wrap.appendChild(dd);
      }
      b.querySelector('#tapCostCancel').onclick = () => { finish(null); closeModal(); };
      b.querySelector('#tapCostGo').onclick = () => {
        if (!picked) return toast('请先选 1 个要支付 [T] 的角色');
        finish(picked);
        closeModal();
      };
      modalCancelHook = () => finish(null);
    });
  });
}

/* ── 费用卡的「宣言时一次选齐」（规则 0603 / 1197，2026-12-10）────────────
   规则 0603 的宣言手顺里，使用代偿是在**宣言成立前**支付的；1197 说费用卡在宣言处理时就已经
   进墓地。所以前端必须在发 declare 的同一次请求里带上 costIds（手牌实例 id 数组），
   而不是先宣言、再走 payCost 两步。服务端 auto 模式下也会拒绝不带 costIds 的付费宣言。
   属性够不够由服务端判（costMatchError），前端只收集「哪几张」，绝不自己算匹配 ——
   两份判据必然漂移，而漂移的表现是「界面说能付、服务端拒」。 */
let modalCancelHook = null;   // closeModal 时回调（未确认就关弹窗 → 视同取消）
function cardCostCountOf(cid) {
  const c = cid ? CARDS[cid] : null;
  return (c && Array.isArray(c.cost)) ? c.cost.length : 0;
}
function chainPickCost(costN, titleName, targetCid, needOverride) {
  return new Promise(resolve => {
    if (!(S && S.zones)) return resolve(null);
    const zs = S.zones[mySeat()] || {};
    const hand = Array.isArray(zs.hand) ? zs.hand : [];
    if (hand.length < 1) { toast('手牌不足：支付费用需要至少 1 张手牌'); return resolve(null); }
    // P1a：目标卡/能力所需属性序列（只读展示，匹配仍由服务端 costMatchError 按 EX 点数裁决 —— 前端不写第二份判据）。
    const needArr = Array.isArray(needOverride)
      ? needOverride
      : ((targetCid && CARDS[targetCid] && Array.isArray(CARDS[targetCid].cost)) ? CARDS[targetCid].cost : []);
    const needHtml = needArr.length
      ? '<span class="cost-need-icons">所需费用：' + needArr.map(a =>
          `<img class="cost-attr-ico" src="${attrIcon(a)}" alt="${esc(a)}">`
        ).join('') + '</span>'
      : '';
    // T-064（P0-2）：EX 点数实时汇总 —— 确认按钮上的「共 EX K 点」= 已选支付卡的 cards.json `ex` 之和。
    // 只做提示：够不够付仍由服务端 costMatchError 裁决（button 的 disabled 只看「有没有选卡」，不看点数）。
    const exOf = c => {
      const info = (c && c.c) ? CARDS[c.c] : null;
      const v = info ? Number(info.ex) : NaN;
      return (Number.isFinite(v) && v > 0) ? v : 0;      // 缺 ex / 非法值按 0，不猜
    };
    const exById = new Map(hand.map(c => [c.i, exOf(c)]));
    let settled = false;
    const finish = v => { if (settled) return; settled = true; modalCancelHook = null; resolve(v); };
    modal(`<h3>支付费用 · ${esc(titleName || '宣言')}</h3>
      <div class="hint">${needHtml}需要 ${costN} 点属性费用（按所选手牌 EX 点数支付）：请选择要支付的手牌，是否满足由服务端判定。</div>
      <div class="rowwrap" style="max-height:44vh;overflow:auto"></div>
      <div class="row"><button class="primary" id="declCostGo" disabled>确认宣言 (已选 0 张 · 共 EX 0 点 · 需 ${costN} 点)</button><button id="declCostCancel">取消</button></div>`, b => {
      const wrap = b.querySelector('.rowwrap');
      const goBtn = b.querySelector('#declCostGo');
      const pick = new Set();
      // EX 总和每次现算（不维护增量，避免增删不同步）—— 从已选集合求值，天然不会漂
      const exTotal = () => { let n = 0; for (const id of pick) n += (exById.get(id) || 0); return n; };
      const syncBtn = () => {
        goBtn.textContent = `确认宣言 (已选 ${pick.size} 张 · 共 EX ${exTotal()} 点 · 需 ${costN} 点)`;
        goBtn.disabled = pick.size < 1;
      };
      for (const c of hand) {
        const dd = document.createElement('div');
        // T-064：EX 0 的手牌置灰并给出可见标记（仍可点选 —— 前端只提示、不拦截，也不替玩家做选择）
        const exNum = exOf(c);
        dd.className = 'peekcard' + (exNum === 0 ? ' cost-ex-zero' : '');
        dd.style.cursor = 'pointer';
        // P1a：每张手牌叠属性图标 + EX 角标（卡数据来自本地 cards.json，非服务端私密区）。
        const info = c.c ? CARDS[c.c] : null;
        const attrs = (info && Array.isArray(info.a)) ? info.a : [];
        const exTag = exNum === 0
          ? '<span class="cost-ex-tag cost-ex-zero-tag">EX 0 · 不能支付</span>'
          : ((info && info.ex != null) ? `<span class="cost-ex-tag">${esc('EX:' + info.ex)}</span>` : '');
        const metaHtml = attrs.map(a => `<img class="cost-attr-ico" src="${attrIcon(a)}" alt="${esc(a)}">`).join('')
          + exTag;
        if (exNum === 0) dd.title = 'EX 点数为 0：这张卡付不出属性费用（只是提示；够不够仍由服务端判定）';
        // 卡名来自对局状态 -> 一律 esc()（SEC-1）
        dd.innerHTML = `<img src="${c.c ? img(c.c) : back}" onerror="this.src='${back}'"><div>${c.c ? esc(cname(c.c)) : '??'}</div>`
          + (metaHtml ? `<div class="peekcard-meta">${metaHtml}</div>` : '');
        dd.onclick = () => {
          if (pick.has(c.i)) { pick.delete(c.i); dd.style.outline = ''; }
          else { pick.add(c.i); dd.style.outline = '2px solid var(--acc)'; }
          syncBtn();
        };
        wrap.appendChild(dd);
      }
      b.querySelector('#declCostCancel').onclick = () => { finish(null); closeModal(); };
      goBtn.onclick = () => {
        if (pick.size < 1) return toast('请至少选择 1 张费用卡');
        const picked = [...pick];
        finish(picked);
        closeModal();
      };
      modalCancelHook = () => finish(null);
    });
  });
}
function chainDeclareSend(ids, slot, extra) {
  const list = (Array.isArray(ids) ? ids : []).filter(n => Number.isFinite(n));
  const card = handCardsOf(list)[0] || null;
  const costN = cardCostCountOf(card && card.c);
  const send = costIds => {
    const body = Object.assign({ op: 'declare', ids: list }, extra || {});
    if (slot) body.slot = slot;                    // 不带 slot = 结算时留区、提示手动登场
    if (costIds && costIds.length) body.costIds = costIds;
    return op(body).then(j => {
      if (!j) return false;                        // 被拒：secret.warn 的 msg 已由 op() 原样 toast
      toast('已宣言 1 张卡（已进宣言区），等待对方对应', 2600);
      return true;
    });
  };
  if (!costN) return send(null);
  // 纯手动桌面（房间 mode=manual）保留旧的两步互动：先宣言、再走 payCost。
  // auto 房间才强制「宣言时一次选齐费用卡」（服务端同样只在这个模式下拒绝不带 costIds 的付费宣言）。
  if (!roomModeAuto()) return send(null);
  // 付费卡：先选齐费用卡再一次发出（原子支付）
  return chainPickCost(costN, card ? cname(card.c) : '', card ? card.c : '').then(picked => {
    if (!picked) return false;
    return send(picked);
  });
}
function chainDeclareDrop(ids, slot) {
  if (!autoResolveOn()) return;
  if (!isSeatPlayer()) return toast('观战者不能操作');
  const list = (Array.isArray(ids) ? ids : []).filter(n => Number.isFinite(n));
  if (list.length !== 1) return toast('自动结算一次只能宣言一张卡：请单独拖一张');
  const card = handCardsOf(list)[0] || null;
  const layer = (card && card.layer) || layerOf(card && card.c);
  // 规则 0814：道具的目标必须是**已经登场的角色**，不是这次一起拖进来的角色。
  if (layer === 'item') return chainDeclareItem(list[0]);
  // 角色 / 场地：只宣言这一张。道具以后单独拖，绝不在角色宣言里附带。
  return chainDeclareSend(list, slot);
}
/* 道具宣言：host = 自己场上一个角色的实例 id（规则 0814 的目标条件）。
 * 0 条 → 先别宣言（否则结算时卡没人收）；1 条 → 直接装它（最常见，别为唯一解多弹一层）；
 * 多条 → 让玩家自己选。服务端 chainDst / fieldPlacement 会再复查 host 的合法性。 */
function chainDeclareItem(id) {
  const zs = (S && S.zones) ? S.zones[mySeat()] : null;
  const field = (zs && Array.isArray(zs.field)) ? zs.field : [];
  const busy = new Set(field.filter(c => c && (c.layer || layerOf(c.c)) === 'item')
    .map(c => Number(c.host)).filter(n => Number.isFinite(n)));
  const hosts = field.filter(c => c && Number(c.i) > 0
    && (c.layer || layerOf(c.c)) === 'char' && !busy.has(Number(c.i)));
  if (!hosts.length) return toast('道具要装到自己场上的角色：先宣言角色并结算落场', 2800);
  const pick = host => chainDeclareSend([id], null, { host: Number(host.i) });
  if (hosts.length === 1) return pick(hosts[0]);
  modal('<h3>道具宣言 · 装到哪个角色</h3><div class="hint">选一个自己场上已登场的角色作为装备目标</div>', b => {
    for (const it of hosts) {
      const x = document.createElement('button');
      x.className = 'mitem'; x.textContent = `${it.slot || '?'} · ${cname(it.c) || it.c}`;
      x.onclick = () => { closeModal(); pick(it); };
      b.appendChild(x);
    }
  });
}
/* 手牌 → **自己那条还没付清的宣言槽** = 支付费用（docs/28 §3.2 的 payCost）。
 * 判据与后端 chainCostIndex() 对齐：同一个槽（dq=seq）里能查到「自己 + paid!==true」的条目。
 * ⚠️ 一次拖几张就**一次发完**：后端判「已付清」只看这一次 ids 是否全部付掉（api.php:1705），
 *    拆成多次 payCost 就永远拿不到 paid=true —— 玩家会看到按钮赖着不走。 */
function chainOwnUnpaidAt(seq) {
  if (!autoResolveOn()) return null;
  if (seq === null || seq === undefined) return null;
  const ch = S && S.chain;
  if (!ch || !Array.isArray(ch.items)) return null;
  // needsCost=false（卡库 cost 为空）的条目**永远不用付**：拖卡到它的槽不是付费，而是新宣言。
  // 旧房间没有这个字段（undefined）→ 按「要付」处理，避免老局面卡在 paid=false 付不了。
  return ch.items.find(it => it && Number(it.seq) === Number(seq)
    && it.seat === mySeat() && it.needsCost !== false && it.paid !== true) || null;
}
function chainPayCostDrop(seq, ids) {
  if (!autoResolveOn()) return;
  if (!isSeatPlayer()) return toast('观战者不能操作');
  // 只认手牌里的实例 id：拖出来的是本方手牌，但多选里可能混进别处的卡，先过滤再发
  const mine = handCardsOf(ids).map(c => Number(c.i)).filter(n => Number.isFinite(n));
  if (!mine.length) return toast('费用卡只能从自己手牌出：请把手牌拖到自己的宣言槽');
  return op({ op: 'payCost', seq: Number(seq), ids: mine }).then(j => {
    if (!j) return;      // 被拒：secret.warn 的 msg 已由 op() 原样 toast，不另编中文
    toast(`已支付 ${mine.length} 张 → 墓地`, 2600);
  });
}
// 链上条目的卡实例 id 集合：decl 区里同时住着**旧幻影/费用卡**和**链上的真卡**，
// 老菜单（确认支付 / 移除幻影）与拖出对链卡一律不生效 —— 链卡的撤销只能走链的 op。
function chainCardIds() {
  const set = new Set();
  if (!autoResolveOn()) return set;                  // 手动桌面：整块旧逻辑原样
  const ch = S && S.chain;
  if (ch && Array.isArray(ch.items)) for (const it of ch.items) {
    // 能力对应的条目 i===0（没有卡）—— 显式跳过：卡实例 id 从 1 起（服务端 nextId），
    // 把 0 放进集合虽不会误命中任何卡，但会让「链上有几张卡」这类后续判断莫名多一条。
    if (Number(it.i) > 0) set.add(Number(it.i));
    // cards[] 里的卡也是链上的真卡（现在恒为一张，保留数组形状兼容旧数据）：
    // 漏掉它们的话，那张卡在宣言区里既能被拖走也能吃旧右键菜单（declPay / declClear）。
    if (Array.isArray(it.cards)) for (const m of it.cards) set.add(Number(m && m.i));
  }
  return set;
}
function paintChainBar(dz, p) {
  if (!dz || p !== mySeat()) return;                       // 只画自己那半边
  if (!autoResolveOn()) return;                            // 开关关掉：整块不出现（手动桌面一字不变）
  const ch = S && S.chain;
  if (!ch || !Array.isArray(ch.items) || !ch.items.length) return;   // 空链 / 旧房间 ⇒ 静默不画
  const mine = ch.priority === mySeat();
  const bar = document.createElement('div');
  bar.className = 'decl-chain-bar hud-action-bar';   // 保留 decl-chain-bar（测试断言依赖）
  bar.dataset.window = String(ch.window || '');
  bar.dataset.priority = String(ch.priority || '');
  const label = document.createElement('span');
  label.className = 'decl-chain-text';
  label.textContent = chainBarLabel(ch);                   // 文案走 textContent：chain 数据来自服务端状态
  label.title = '自动结算：宣言 → 支付费用 → 询问对应 → 放弃对应后结算；'
    + '「优先」表示下一步该谁做（宣言 / 对应 / 结算）。结算顺序与结果以服务端日志为准。';
  bar.appendChild(label);
  const mkBtn = (id, text, tip, fn, primary) => {
    const b = document.createElement('button');
    b.type = 'button'; b.id = id;
    b.className = 'decl-chain-btn' + (primary ? ' primary' : '');
    b.textContent = text; b.title = tip;
    // 区容器上挂着右键菜单，按钮不能把 pointerdown 冒上去
    b.onpointerdown = e => e.stopPropagation();
    b.onclick = e => { e.stopPropagation(); fn(); };
    bar.appendChild(b);
    return b;
  };
  // 自己那条「**要钱且还没付清**」的宣言 → 给「支付费用」入口。
  // needsCost=false 的条目（卡库 cost 为空）服务端当场写 paid=true：既不该显示这个按钮，
  // 也不该允许把卡拖到它的槽上当付费（后端 payCost 会拒，前端先拦一道免得白点）。
  // 旧房间缺 needsCost（undefined）按「要付」处理 —— 否则老局面 paid=false 却永远付不了。
  const ownUnpaid = (ch.items || []).find(it => it && it.seat === mySeat()
    && it.needsCost !== false && it.paid !== true) || null;
  if (ownUnpaid) {
    mkBtn('btnPayCost', '支付费用', '从手牌选费用卡挂到宣言 #' + ownUnpaid.seq
      + '；结算后随该条宣言进墓地。也可以直接把费用卡拖到那条宣言槽上',
      () => chainPayCost(Number(ownUnpaid.seq)), true);
  }
  // 「放弃对应」只在**对应窗口 + 轮到自己**时出现；进入结算窗口后必须消失（否则点了只会被后端拒）
  if (ch.window === 'response' && mine) {
    mkBtn('btnNoRespond', '无对应', '本步不宣言对应：放弃对应后这条连锁进入结算', chainPass, true);
    // 能力对应入口（P2-b）：放在「无对应」**旁边**，只有自己场上真有可宣言能力时才出现。
    // 能力条目是异步从服务端拿的（act=abilities）；还没拿到的那一帧先不画，拉到之后下一次渲染自然出现，
    // 绝不在这里现编条目 —— 前端一旦自己解析 eff，就出现两份解析器（AGENTS §5 第 1 条）。
    const field = (S.zones[mySeat()] || {}).field || [];
    const want = field.filter(c => c && c.c && ['char', 'item'].includes(c.layer || layerOf(c.c)) && !ABILITY_CACHE[c.c]).map(c => c.c);
    if (want.length) fetchAbilities(want).then(() => { if (S) renderTable(); });
    // 链卡隔离：链进行中一律不弹旧 decl 菜单（第一期的隔离规则），能力入口也只在窗口对上时才挂
    if (myFieldAbilities().length) {
      mkBtn('btnUseAbility', '用能力对应', '选一条自己场上角色的能力作为对应进链：卡留在场上不动，'
        + '结算时只提示能力原文，效果与使用代偿由你手动处理',
        () => { if (chainRespondAbilityMenu() !== true) toast('自己场上没有可宣言的能力'); });
    }
  }
  if (ch.window === 'resolve' && mine) {
    // 任一 entry 没付清 → 结算按钮**禁用**并写明原因（docs/31 §2.4：服务端同样会拒）。
    // 让玩家在按下之前就知道差什么，而不是点一下再收一条 secret.warn。
    const unpaid = (ch.items || []).filter(it => it && it.paid !== true).length;
    const rb = mkBtn('btnChainResolve', '结算', '按逆序结算这条连锁（最后宣言的先结算）；结果由服务端执行并写入日志', chainResolve, true);
    if (unpaid > 0) {
      rb.disabled = true;
      rb.title = '还有宣言没付清费用，先付完再结算';   // 与后端 resolve 前置的文案逐字一致
      rb.onclick = null;                         // 禁用态不给回调：连派发都不该发出一条 resolve
      label.textContent = chainBarLabel(ch) + ' · 还有 ' + unpaid + ' 条没付清费用';
    }
  }
  // P0-2.1：样式交给 style.css 的 .hud-action-bar（原 16px 内联窄条已废弃）。
  // 保留 .decl-chain-bar class 与全部按钮 id / dataset —— 测试断言依赖它们。
  const host = document.getElementById('hudActionHost') || dz;
  host.appendChild(bar);
}
// 公开徽标（👁）由 extras.js 实现（读 state.revealedIds，服务端仅回传给 reveal 操作者本人）；
// 此处无需重复实现。reveal 功能本身由服务端双视角保证，正常可用。

/* 胜负提示条（规则 0502：牌库降到 0 张即分胜负，服务端把它写在 S.over）。
 * 只做**显示**：服务端不替玩家清盘，所以这里也绝不改动任何状态。
 * 文案不带规则行号（AGENTS §4）；用 textContent 拼接，不拼 HTML（座位名来自房间状态）。 */
function paintOverBanner(host) {
  const ov = S && S.over;
  if (!ov || !host) return;
  const bar = document.createElement('div');
  bar.id = 'overBanner';
  bar.className = 'over-banner';
  const loser = String(ov.loser || '');
  const iWin = loser !== mySeat() && (mySeat() === '1' || mySeat() === '2');
  const who = loser === '1' ? 'P1' : (loser === '2' ? 'P2' : '有一方');
  // 胜负原因只说「是什么」，不引用规则编号
  const why = ov.reason === 'deck-empty' ? '卡组已经抽空' : '对局已结束';
  if (ov.reason === 'surrender') {
    // P3：认输胜负横幅（P1/P2 认输 · 对手获胜）；玩家席用第二人称，观战给双方座位名
    const winner = loser === '1' ? '2' : (loser === '2' ? '1' : '');
    const whoW = winner === '1' ? 'P1' : (winner === '2' ? 'P2' : '对手');
    bar.textContent = isSeatPlayer()
      ? ((mySeat() === loser) ? `对局结束：你认输了（${whoW} 获胜）` : '对局结束：对手认输，你获胜')
      : `对局结束：${who} 认输 · ${whoW} 获胜`;
  } else {
    bar.textContent = isSeatPlayer()
      ? ((mySeat() === loser) ? `对局结束：${why}，你输了` : `对局结束：对手${why}，你赢了`)
      : `对局结束：${who} 的${why}`;
  }
  bar.title = '这张提示由服务端按对局状态给出；桌面上的卡不会被自动清空，你可以继续手动整理或重新装载卡组开新局';
  if (isSeatPlayer()) bar.dataset.win = iWin ? '1' : '0';
  host.appendChild(bar);
}

function renderTable() {
  if (!S) return;
  syncTableModeClass();   // P1：根容器模式类与当前 state.mode 实时同步（切开关 / 对端 setMode / 首次进房）
  // 先攻文案已移交 #ruleTurn（docs/18 §5：同屏只留一处）。#firstLabel 已从 index.html 删除，
  // 保留这条可选链是因为**老缓存/第三方页面**可能还带着该节点 —— 直接 `$('#firstLabel').textContent`
  // 会在节点缺失时抛 TypeError，而 renderTable() 的异常会被上层 catch 吞掉，
  // 表现为「桌面整个不渲染」的静默失效（本项目最臭名昭著的坑，见 docs/06 §5.2 第 1 条）。
  const fl = $('#firstLabel'); if (fl) fl.textContent = '';
  const t = $('#table'); const keep = drag?.el;
  t.innerHTML = '';
  // P0-2.1：战斗 / 连锁主操作条的独立宿主。必须建在 #table（1600×900 逻辑坐标）内，
  // 由 fit() 的 transform:scale 一起缩放；不能放 #tableWrap（那是屏幕像素坐标，缩放后会错位）。
  // 每次 renderTable() 都清空 #table，所以宿主只能在这里重建，不能只放 index.html 静态节点。
  const hudHost = document.createElement('div');
  hudHost.id = 'hudActionHost';
  t.appendChild(hudHost);
  paintOverBanner(t);
  // zones — 先画对手那半屏、最后画自己那半屏，保证自己的 DOM 在上层
  // （槽位与真实座位号解耦：屏幕上下半屏只取决于「我 / 对手」，见 slotOf）
  const drawOrder = ['1','2'].filter(p => p !== mySeat()).concat(mySeat());
  for (const p of drawOrder) {
    const zs = S.zones[p];
    for (const zn of PILES) renderPile(t, p, zn, zs[zn] || [],
      zn === 'exile' ? '除外区：移出游戏（ゲームから取り除く）的卡，不能再回到任何区域' : '');
    renderHand(t, p, zs.hand);
    renderField(t, p, zs.field);
    // v2.4：横置区收窄到 130×170 后与 deck/trash 同排版（只显示顶张），改由 renderPile 统一渲染；
    // 卡片本身的拖拽 / 右键菜单在 renderPile 内单独补回（否则 130 宽下横置的卡再也拿不出来）
    renderPile(t, p, 'tapped', zs.tapped || [], TAPPED_TIP);
    // 宣言区（docs/17 §4.4）：渲染与槽位命中归 decl.js，菜单/列表/op 仍留在本文件（不造第二套浮层）
    const dz = window.LyceeDecl?.render?.(t, p, zs.decl || [], ZR[slotOf(p)].decl) || null;   // 第 2 参仍是真实 seat
    bindDeclZone(dz, p, zs.decl || []);
    paintChainBar(dz, p);   // v4.0 自动结算：区名那一行显示「当前窗口 + 谁有优先权」（chain 空则什么都不画）
    paintBattleBar(dz, p);  // v4.0 战斗：显示「谁在打谁 / 轮到谁」并给出当前该做的动作（无战斗则什么都不画）
    paintShieldBadge(t, p, zs.shield || []);   // v4.0 シールド区：卡组列上的「盾 N」数量角标
  }
  for (const tk of S.tokensUi||[]) renderToken(t, tk);
  // labels：放在两个场地区之间那条 430–470 的空白横带里，避免压住新布局下左/右两侧的个人竖栏
  // 座位名标签按**槽位**落位：上方恒给上半屏（对手），下方恒给下半屏（我）
  const pl = S.players||{};
  // 按屏幕槽位反查座位（视角翻转后「上半屏/下半屏」跟着 slotOf 走，不能写死对手在下、我在上）
  const upSeat = slotOf('1') === '2' ? '1' : '2';
  const loSeat = upSeat === '1' ? '2' : '1';
  // 座位名是「谁在上面/谁在下面」的标识，必须跟着槽位上下排，不能左右并列
  addLabel(t, 30, TH/2-24, `${pl[upSeat]??'空位'} （${upSeat}P）`, 16);
  addLabel(t, 30, TH/2+2,  `${pl[loSeat]??'空位'} （${loSeat}P）`, 16);
  // 能力结算日志按三桶加前缀：服务端在命中结算的日志 entry 上带 k 枚举，前端只做中文桶名展示
  // 未知 / 缺省 k 一律不显示前缀；前缀只用桶名，不带任何行号或编号（文案铁律）
  const KM = {activation:'起动', trigger:'誘発', continuous:'常時'};
  const lc = $('#logContent');
  if (lc) {
    lc.innerHTML = (S.log||[]).map(l=>
      `<div><span class="tg">${l.p==='sys'?'系统':esc(pl[l.p]||l.p)}</span>${KM[l.k] ? '['+KM[l.k]+']' : ''}：${esc(l.m)}</div>`).join('');
    if (!lc.hidden && lc.offsetParent) lc.scrollTop = lc.scrollHeight;   // 每次重写 innerHTML，需显式滚到底
  }
  // P1b：SVG 攻击连线。renderTable 每次 t.innerHTML='' 会连旧线一起清掉，
  // 所以必须在这里每次重建（不能只在战斗开始时画一次）；无战斗时函数直接返回、不产节点。
  paintBattleArrow(t);
  window.LyceeRules?.onState?.(S, me);   // 跨 agent 钩子（规则辅助层，可选）
  autoJankenPanel();                     // 双方卡组就位 → 自动弹出猜拳面板（同房只弹一次）
  maybeSelectionPrompt();                // 服务端下发 selection → 弹选目标浮层（docs/45 §4.5）
  maybeWakeupPrompt();                   // T-035：回合开始的重置确认（S.turn.pending，T-034 契约）
  // P3：拖拽中 renderTable 重绘保活起拖高亮（防 700ms 轮询重绘冲掉 .slot-legal/.decl-legal 等）
  if (drag) {
    const dc = drag.src === 'hand' ? handCardsOf(drag.ids)[0] : drag.fc;
    paintLegalDropTargets(dc || null, drag.src);
  }
}
// P1b：战斗攻击指示线。🚨 坐标必须用 #table 的逻辑坐标（1600×900），不能用 getBoundingClientRect()——
// 卡经 fit() 的 transform:scale 缩放，屏幕像素画进 viewBox 会整体错位。
// 卡 img 的 style.left/top 是相对其 zone 容器的偏移，zone.style.left/top 是相对 #table 的偏移，两者相加即逻辑坐标。
function paintBattleArrow(t) {
  const b = S && S.battle;
  if (!b || !t) return;
  const aEl = t.querySelector(`img.cardimg[data-cardid="${Number(b.a)}"]`);
  if (!aEl) return;
  const centerOf = el => {
    const z = el.closest('.zone');
    const zx = z ? (parseFloat(z.style.left) || 0) : 0;
    const zy = z ? (parseFloat(z.style.top) || 0) : 0;
    const x = zx + (parseFloat(el.style.left) || 0) + (parseFloat(el.style.width) || 0) / 2;
    const y = zy + (parseFloat(el.style.top) || 0) + (parseFloat(el.style.height) || 0) / 2;
    return [x, y];
  };
  const [ax, ay] = centerOf(aEl);
  let dx = ax, dy = ay;
  if (Number(b.d) > 0) {
    const dEl = t.querySelector(`img.cardimg[data-cardid="${Number(b.d)}"]`);
    if (!dEl) return;
    [dx, dy] = centerOf(dEl);
  } else {
    // 未指定防御者：箭头指向守方牌库中心（逻辑坐标直接取 ZR，不碰 DOM）。
    const defSeat = b.seat === '1' ? '2' : '1';
    const deckBox = ZR[slotOf(defSeat)] && ZR[slotOf(defSeat)].deck;
    if (!deckBox) return;
    dx = deckBox[0] + deckBox[2] / 2;
    dy = deckBox[1] + deckBox[3] / 2;
  }
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'battle-arrow-layer');
  svg.setAttribute('viewBox', '0 0 1600 900');
  // 箭头 marker id 固定：每次重绘都是新 SVG，旧 marker 随 innerHTML='' 一起消失，不会重复定义。
  svg.innerHTML = `<defs><marker id="btlArrowHead" markerWidth="10" markerHeight="10" refX="7" refY="3.5" orient="auto">
    <polygon points="0 0, 8 3.5, 0 7" fill="var(--acc,#e8543f)"/></marker></defs>
    <line x1="${ax}" y1="${ay}" x2="${dx}" y2="${dy}" stroke="var(--acc,#e8543f)" stroke-width="3"
      stroke-dasharray="8 5" stroke-linecap="round" marker-end="url(#btlArrowHead)"/>`;
  t.appendChild(svg);
}
// 猜拳面板自动提示：双方卡组就位 + 先攻未定 + 我还没出拳 → 自动弹出。
// 只自动弹一次/房间（jankenAutoKey 记忆），否则玩家手动关掉后会被下一次轮询弹回来。
let jankenAutoKey = '';
function autoJankenPanel() {
  if (!S || !isSeatPlayer()) return;              // 观战不弹
  const p = $('#jankenPanel'); if (!p) return;
  const z = S.zones || {};
  const ready = ((z['1'] && (z['1'].deck || []).length) ? 1 : 0)
              + ((z['2'] && (z['2'].deck || []).length) ? 1 : 0);
  const first = Number(S.first || 0);
  const jk = S.janken || {};
  const key = `${me.room}:${mySeat()}`;

  // 先攻已定 或 我已出拳 → 收起并重置记忆（下一局/下一房可再弹）
  // 只收起「本程序自动弹出」的那次：玩家在局中手动打开面板时不能被下一次轮询关掉。
  if (first !== 0 || jk[mySeat()]) {
    if (jankenAutoKey === key) {
      if (!p.hidden) p.hidden = true;
      jankenAutoKey = '';
    }
    return;
  }
  if (ready < 2) return;                          // 还有一方没装卡组
  if (jankenAutoKey === key) return;              // 本房已自动弹过
  jankenAutoKey = key;
  p.hidden = false;
  const st = $('#jankenState'); if (st) st.textContent = '双方卡组就位 · 猜拳决定先攻';
}
/* ── 特殊能力 / 诱发：目标选择（docs/45 §4.5，S1「玩家选目标 → 服务端执行」闭环）──
   服务端下发 S.selection（玩家明确选目标 → 服务端才执行，AGENTS §0 不猜目标）：
   轮询 state → renderTable() → 这里只在该我答、且该 id 没弹过时弹一次；
   shownSelIds 去重，否则每次轮询都会重建弹窗、打断玩家点选。
   取消 / Esc / 点遮罩：不回传任何 op，把 id 从 Set 摘掉 → 下一轮可再次弹出（玩家能重选）。
   选中：发 {op:'selectTarget',ids:[i]}，服务端校验后执行 ctx 并清 selection。 */
let shownSelIds = new Set();
function maybeSelectionPrompt() {
  const sel = S && S.selection;
  if (!sel || !isSeatPlayer()) return;
  if (String(sel.seat) !== mySeat()) return;     // 唯一合法回答者才弹；对手 / 观战静默
  const id = String(sel.id || '');
  if (!id || shownSelIds.has(id)) return;
  const modalEl = $('#modal');
  if (!modalEl || !modalEl.hidden) return;      // 已有弹窗开着不抢占：等下一轮（此刻 id 还没记）
  const cands = Array.isArray(sel.candidates) ? sel.candidates : [];
  if (!cands.length) return;                    // 没有候选不弹空框（文案/判据全在服务端）
  shownSelIds.add(id);                          // 先记，防同轮/下一轮重复弹

  const ab = (sel.ctx && sel.ctx.ability) || {};
  // 能力名空写「能力 N」不编名（docs/45 §4.3 / AGENTS §4，沿用 chainRespondAbilityMenu 范式）
  const abName = ab.name ? String(ab.name) : `能力 ${(Number(ab.n) + 1) || 1}`;
  const prompt = String(sel.prompt || '');
  const raw = String(sel.raw || '');
  let settled = false;
  const finish = () => { if (settled) return; settled = true; modalCancelHook = null; };

  // T-049：selection.kind='slot'（mode='col'）选列弹窗（左 / 中 / 右三列按钮，发 {op:'selectTarget', cols:[col]}）
  if (sel.kind === 'slot' && sel.mode === 'col') {
    modal(`<h3>选择一列 · ${esc(abName)}</h3>
      <div class="hint">${esc(prompt)}</div>
      ${raw ? `<div class="hint" style="white-space:pre-line">${esc(raw)}</div>` : ''}
      <div class="rowwrap sel-col-wrap"></div>
      <div class="row"><button id="selTargetCancel">取消</button></div>`, b => {
      const wrap = b.querySelector('.sel-col-wrap');
      for (const cd of cands) {
        const col = Number(cd && cd.col);
        const btn = document.createElement('button');
        btn.className = 'sel-col-btn';
        btn.dataset.col = String(col);
        btn.textContent = `${String((cd && cd.label) || `列 ${col}`)}（${Number((cd && cd.count) || 0)} 名正面角色）`;
        btn.onclick = () => {
          if (settled) return;
          finish();
          closeModal();
          op({ op: 'selectTarget', cols: [col] }).then(j => {
            if (!j) shownSelIds.delete(id);
          });
        };
        wrap.appendChild(btn);
      }
      b.querySelector('#selTargetCancel').onclick = () => closeModal();
      modalCancelHook = () => { if (settled) return; settled = true; shownSelIds.delete(id); };
    });
    return;
  }

  // T-066（Q2=A）：selection.kind='slot'（mode='cell'）选格弹窗
  // （位移系基本能力：ステップ / サイドステップ / オーダーステップ / ジャンプ / タッチ 等）
  // 候选只来自服务端给的合法格位；点击发 {op:'selectTarget', cells:[slot]}（不传 ids/cols）。
  if (sel.kind === 'slot' && sel.mode === 'cell') {
    modal(`<h3>选择格位 · ${esc(abName)}</h3>
      <div class="hint">${esc(prompt)}</div>
      ${raw ? `<div class="hint" style="white-space:pre-line">${esc(raw)}</div>` : ''}
      <div class="rowwrap sel-cell-wrap"></div>
      <div class="row"><button id="selTargetCancel">取消</button></div>`, b => {
      const wrap = b.querySelector('.sel-cell-wrap');
      for (const cd of cands) {
        const slot = String((cd && cd.slot) || '');
        if (!slot) continue;
        const btn = document.createElement('button');
        btn.className = 'sel-cell-btn';
        btn.dataset.slot = slot;
        btn.textContent = `${slot} · ${SLOT_LABEL[slot] || String((cd && cd.label) || slot)}`;
        btn.onclick = () => {
          if (settled) return;
          finish();
          closeModal();
          op({ op: 'selectTarget', cells: [slot] }).then(j => {
            if (!j) shownSelIds.delete(id);
          });
        };
        wrap.appendChild(btn);
      }
      b.querySelector('#selTargetCancel').onclick = () => closeModal();
      modalCancelHook = () => { if (settled) return; settled = true; shownSelIds.delete(id); };
    });
    return;
  }

  modal(`<h3>选择目标 · ${esc(abName)}</h3>
    <div class="hint">${esc(prompt)}</div>
    ${raw ? `<div class="hint" style="white-space:pre-line">${esc(raw)}</div>` : ''}
    <div class="rowwrap" style="max-height:44vh;overflow:auto"></div>
    <div class="row"><button id="selTargetCancel">取消</button></div>`, b => {
    const wrap = b.querySelector('.rowwrap');
    for (const cd of cands) {
      const i = cd && cd.i;
      const dd = document.createElement('div');
      dd.className = 'peekcard'; dd.style.cursor = 'pointer';
      dd.dataset.i = String(i);
      // c 只在公开区下发；私密区没 c —— 只显示区域 + 实例号，绝不编卡名（docs/45 §4.5）
      const label = (cd && cd.c)
        ? esc(cname(cd.c))
        : `${esc(ZNAME[cd && cd.zone] || String((cd && cd.zone) || ''))} · 卡 ${esc(String(i))}`;
      dd.innerHTML = `<img src="${cd && cd.c ? img(cd.c) : back}" onerror="this.src='${back}'"><div>${label}</div>`;
      dd.title = cd && cd.c ? '选它作为这次能力的目标' : '这是未公开区域的卡：只显示区域与编号，选它作为目标';
      dd.onclick = () => {
        if (settled) return;
        finish();
        closeModal();
        op({ op: 'selectTarget', ids: [i] }).then(j => {
          if (!j) shownSelIds.delete(id);       // 被拒 / 网络失败：允许下一轮重新弹出再选
        });
      };
      wrap.appendChild(dd);
    }
    b.querySelector('#selTargetCancel').onclick = () => closeModal();
    // 取消按钮 / Esc / 点遮罩都走 closeModal → 这里摘 id 让下一轮能再弹（不回传任何 op）
    modalCancelHook = () => { if (settled) return; settled = true; shownSelIds.delete(id); };
  });
}
/* ── 回合开始 · 重置确认（T-035 / docs/46 §3.4 裁决 3-C/3-D；服务端契约见 T-034）──────────
   状态字段（冻结）：S.turn.pending = { type:'wakeup'|'partial', seat:'1'|'2', ts:<int> } | null
     type='wakeup'  → 等玩家回答「是否自动重置全部」→ 发 wakeupAll / wakeupSkip / wakeupDone
     type='partial' → 玩家选了部分重置：逐张右键「唤醒」可用，回合条上给「重置完毕，进入主要阶段」
   判据只有这一处（契约冻结，不许第二份）：pending 存在 + type='wakeup' + seat 是我。
   ⚠️ seat 在服务端被规整成**字符串** '1'/'2'（ensureTurn 的 $pSeat 只认 '1'/'2'），
      所以必须 String(pending.seat) === mySeat()；直接写 === mySeat() 恒假 = 弹窗永远不出现。
   ⚠️ 与 maybeSelectionPrompt 同一套去重纪律：已有弹窗开着不抢占、按 pending 指纹只自动弹一次，
      玩家 Esc 掉之后由回合条上的「重置确认…」按钮（rules.js 的 #btnWakeupAsk）重新打开 ——
      否则「关掉弹窗」= 「再也发不出 wakeupAll/Skip/Done」= 死局（服务端此时拒绝 phaseNext）。
   ⚠️ 弹窗里全是 #modalBox 内的按钮，没有「点桌面」交互 —— 不需要 capture pointerdown + rect 反算
      （AGENTS §5.2 那条针对的是点桌面的落点交互，例如 #btnToken）。 */
let wakeupAskedKey = '';          // 已自动弹过的那一次 pending 的指纹（type|seat|ts）
function wakeupPending() {
  const pd = (S && S.turn && S.turn.pending) || null;
  if (!pd || typeof pd !== 'object') return null;
  const type = (pd.type === 'wakeup' || pd.type === 'partial') ? pd.type : null;
  const seat = String(pd.seat == null ? '' : pd.seat);
  if (!type || (seat !== '1' && seat !== '2')) return null;
  return { type, seat, ts: Number(pd.ts) || 0 };
}
// 轮到我自己回答「是否重置」时自动弹（type='wakeup'）
function maybeWakeupPrompt() {
  const pd = wakeupPending();
  if (!pd || pd.type !== 'wakeup' || !isSeatPlayer() || pd.seat !== mySeat()) { wakeupAskedKey = ''; return; }
  const key = `${pd.type}|${pd.seat}|${pd.ts}`;
  if (wakeupAskedKey === key) return;            // 这一次已经弹过（关掉了也不自动重弹）
  const modalEl = $('#modal');
  if (!modalEl || !modalEl.hidden) return;       // 已有弹窗开着不抢占：等下一轮（此刻 fingerprint 还没记）
  wakeupAskedKey = key;
  openWakeupPrompt();
}
function openWakeupPrompt() {
  const pd = wakeupPending();
  if (!pd || pd.type !== 'wakeup') return;
  if (!isSeatPlayer()) return toast('观战者不能操作');
  if (pd.seat !== mySeat()) return;              // 只有 pending.seat 本人能回答（服务端也会拒）
  modal(`<h3>回合开始 —— 是否自动重置全部角色？</h3>
    <div class="hint">「重置」= 把已行动的角色恢复成「未行动」：原地立回、不搬道具，摆放方向也不变。</div>
    <div class="hint">选「部分重置」后：在每个已行动角色的右键菜单里逐张点「唤醒」，
      弄完再点回合条上的「重置完毕，进入主要阶段」。</div>
    <div class="row wakeup-actions">
      <button type="button" id="wakeupAskAll">全部重置并进入主要阶段</button>
      <button type="button" id="wakeupAskSkip" class="primary">部分重置（我自选）</button>
      <button type="button" id="wakeupAskDone">不重置，直接进入主要阶段</button>
    </div>`, b => {
    const go = o => { closeModal(); op(o); };
    b.querySelector('#wakeupAskAll').onclick = () => go({ op: 'wakeupAll' });
    b.querySelector('#wakeupAskSkip').onclick = () => go({ op: 'wakeupSkip' });
    // ⚠️ 契约缺口（已在交接单登记）：T-034 的 wakeupDone 语义是「partial 完毕 → 进 main」，
    //    而「不重置直接进 main」在服务端没有专属 op → 这里复用 wakeupDone，不擅自造第四个 op 名。
    b.querySelector('#wakeupAskDone').onclick = () => go({ op: 'wakeupDone' });
    // 默认焦点 = 「部分重置（我自选）」（裁决 3-C：默认否，不替玩家做「全部唤醒」这个有后果的选择）
    b.querySelector('#wakeupAskSkip').focus?.();
  });
}
function addLabel(t,x,y,txt,fs){
  const d=document.createElement('div'); d.style.cssText=`position:absolute;left:${x}px;top:${y}px;font-size:${fs||20}px;font-weight:700;color:#ffffff22;pointer-events:none;letter-spacing:3px`;
  d.textContent=txt; t.appendChild(d);
}
// 区上快捷条（§3.2 / D3）：抽牌、洗牌等功能早就实现了，只是藏在右键菜单里，玩家根本发现不了。
// 尺寸与配色由 style.css 的 .pile-actions / .pile-btn 定义，这里只负责产出 DOM。
const PILE_ACTIONS = {
  deck: [['抽1', () => op({op:'draw',n:1})],
         ['抽5', () => op({op:'draw',n:5})],
         ['洗',  () => op({op:'shuffle',zone:'deck'})],
         ['看顶', () => op({op:'see',n:5,from:'top'}).then(j=>j&&showPeek('卡组顶 5 张', j.secret?.see, 'deck','top'))]],
  trash:[['回手', c => op({op:'move', ids:[c[0].i], zone:'hand'})],
         ['回顶', c => op({op:'move', ids:[c[0].i], zone:'deck', where:'top'})],
         ['列表', c => showList(c)]],
  // v2.4：横置区收窄到 130 后只画得下顶张，其余张数靠这个「列表」逐张取用
  // （不能只留顶张可拖 —— 那样第 2 张起就变成「看不见也点不到」的卡）
  tapped:[['列表', (c, p) => tappedListMenu(p, c)]],
};
// P1：各堆快捷条里只在手动桌面可用的按钮（auto 模式由服务端规则引擎托管，这些 op 会被拒）
const PILE_MANUAL_ONLY = {
  deck: ['抽1', '抽5', '洗', '看顶'],
  trash: ['回手', '回顶'],
};
function renderPileActions(d, p, zn, cards) {
  const defs = PILE_ACTIONS[zn];
  if (!defs || !isMine(p)) return;
  const box = document.createElement('div');
  box.className = 'pile-actions';
  const manualOnlyLabels = PILE_MANUAL_ONLY[zn] || [];
  for (const [label, fn] of defs) {
    const manualOnly = manualOnlyLabels.includes(label);
    // auto 模式：抽/洗/看顶、回手/回顶都在 P0 后端被拒 —— 条件渲染（hideManualEntries 下不渲染），
    // 同时带 .manual-only 给 .mode-auto .manual-only 兜底（双保险）
    if (manualOnly && hideManualEntries()) continue;
    // 墓地为空时三个按钮都没有意义；卡组即使为空也保留（玩家正需要看到「这里能装/能抽」）
    if (zn !== 'deck' && !cards.length) continue;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'pile-btn' + (manualOnly ? ' manual-only' : ''); b.textContent = label;
    b.dataset.pileBtn = zn;
    // 必须用 click + stopPropagation：区容器的 onpointerdown 会开右键菜单，按钮不能触发它
    b.onclick = e => { e.stopPropagation(); e.preventDefault(); fn(cards, p); };
    b.onpointerdown = e => e.stopPropagation();
    b.oncontextmenu = e => { e.stopPropagation(); e.preventDefault(); };
    box.appendChild(b);
  }
  d.appendChild(box);
}
function renderPile(t, p, zn, cards, tip) {
  // v2.3.1：卡组/墓地只有 130×170（= 一个场地格子），DOM 结构不变，改由 style.css 里
  // `.pile[data-zone="deck|trash|exile|tapped"]` 那组规则把卡图收到 84×118 居中（top:20）、快捷条压成 10px 四小键贴底；
  // 标签行（top:2，左标签 ~36px / 右张数 ~14px）在 130 宽里仍放得下，故未改成纵向堆叠。
  // v2.4：exile / tapped 也收窄到 130，一并走同一套排版（tapped 由本函数渲染，见 renderTable）。
  // 第 5 参 tip = 可选的区名悬浮提示（目前只有横置区用），一律走 title 属性注入，不经 innerHTML。
  const [x,y,w,h] = ZR[slotOf(p)][zn];
  const d = document.createElement('div');
  // tapped-zone：横置区的空态说明需要换行（style.css 有对应规则），收窄后这句长文案必须能折行
  d.className = 'zone pile' + (zn==='tapped' ? ' tapped-zone' : '');
  d.dataset.zone=zn; d.dataset.seat=p; d.dataset.vslot = slotOf(p);   // vslot 仅供 CSS 兜底，seat 仍是真实座位号
  d.style.cssText=`left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
  d.innerHTML = `<span class="zlabel">${ZNAME[zn]}${slotOf(p)==='2'?' ↑':' ↓'}</span><span class="zcount">${cards.length}</span>`;
  if (tip) {
    const lb = d.querySelector('.zlabel');
    if (lb) lb.title = tip;                        // title 用 property 赋值，天然不走 HTML 解析
  }
  if (cards.length) {
    const top = cards[0];
    const im = document.createElement('img');
    // tapped 是公开区（服务端保证 f=true），必须看正面；否则横置的卡在 130 宽里只剩一张牌背
    const showFace = (zn==='trash'||zn==='exile'||zn==='tapped') && top.c;
    im.src = showFace ? img(top.c) : back;
    im.draggable=false;
    // 顶张按槽位转向：普通堆 = 对手半屏 180°；横置区自己侧保持「无内联 transform」（v2.4 契约 T-U02：
    // 90° 由 style.css 承担），只有对手侧才写 270°（180+90）。
    const ptf = zn === 'tapped'
      ? (flipDeg(p) ? 'rotate(270deg)' : '')
      : cardRot(p, 0);
    if (ptf) im.style.transform = ptf;
    // 横置区：保留 v1.6 以来的「可拖回场地/墓地 + 右键菜单」能力。renderPile 的其它堆只有顶张静态图，
    // 但横置区的卡是真卡、必须拿得出来 —— 130 宽下只画顶张是排版需要，交互不能一起砍掉。
    // 其余张数靠底部的「列表」快捷键（PILE_ACTIONS.tapped）逐张取用，不会出现「看不见也点不到」的卡。
    if (zn==='tapped') {
      im.className = 'cardimg';                   // 沿用卡片类名：cursor:grab / 选中描边等语义一致
      // ⚠️ 必须写内联 left/top：attachDrag 的 pointermove 用 parseFloat(el.style.left) 累加位移，
      // 位置全靠 CSS（left:calc(50% - 42px)）时读出来是 ''，累加结果 NaN → 一拖就跳到屏幕外。
      // 取值与 style.css 那组规则完全一致（130 宽 → 23 = (130-84)/2，top 20）。
      im.style.left = ((w - CW) / 2) + 'px';
      im.style.top = '20px';
      im.dataset.cardid = top.i;
      if (top.c) im.dataset.cid = top.c;          // extras.js 的悬浮预览靠 dataset.cid
      if (isMine(p) && !hideManualEntries()) attachDrag(im, [top.i], top, 'tapped');
      im.oncontextmenu = e => { e.preventDefault(); e.stopPropagation(); tappedCardMenu(p, top); };
    }
    d.appendChild(im);
  }
  // 横置区空态提示：文案写清「与已行动无关」，并允许折行（130 宽竖着放得下 3~4 行）
  if (zn==='tapped' && !cards.length) {
    const e0 = document.createElement('span');
    e0.className = 'slot-empty';
    // 空态文案收敛（docs/18 §5）：区名标签已经写着「横置区」，空框里唯一需要说清的只有
    // 「这里的卡不是已行动」这一件事。原 19 字「卡效横放暂存区（与「已行动」无关）」在 130 宽里
    // 要折 3~4 行，等于把规则书搬上桌面；完整说明（含规则号）留在 title 里，悬停即得。
    e0.textContent = '与「已行动」无关';
    e0.title = TAPPED_TIP;
    d.appendChild(e0);
  }
  renderPileActions(d, p, zn, cards);
  // 命中快捷条按钮时不拉开区菜单（按钮自己会 stopPropagation，这里再挡一次防冒泡顺序差异）
  d.onpointerdown = e => { if (e.button===0 && !drag && !e.target.closest('.pile-btn')) pileMenu(p,zn,cards); };
  t.appendChild(d);
}
function renderHand(t, p, cards) {
  const [x,y,w,h] = ZR[slotOf(p)].hand;
  const d = document.createElement('div');
  d.className='zone'; d.dataset.zone='hand'; d.dataset.seat=p; d.dataset.vslot = slotOf(p);
  d.style.cssText=`left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
  d.innerHTML = `<span class="zlabel">${ZNAME.hand}${slotOf(p)==='2'?' ↑':' ↓'}</span><span class="zcount">${cards.length}</span>`;
  const mine = isMine(p);
  const mode = localStorage.getItem('lycee_hand_arrange') || 'fan';   // fan=扇形 / overlap=重叠
  // v2.3.1：手牌区 840×230 → 970×230（docs/16 §9.1，吃回卡组让出的 130），卡 58×80 → CW×CH(84×118)，纵向 230 装得下。
  const baseY = (h-CH)/2 + 6;
  // 每张至少露出 30px（Master 要求：看不清卡名首字、点不到的叠法等于没放手牌）。
  // 970 宽下 n=7 得 span=(970-80)/7≈127 → 扇形取上限 110（旧 560 宽只给得起 62）；
  // n=10 → 89、n=20 → 45、n=30 → 30（29.7 被下限兜到 30），
  // 总宽 = 14 + (n-1)*step + 84，分别 758 / 899 / 944 / 968，都 ≤970 且 step ≥30 —— n=30 才到头。
  // 下限 30 只有两层作用：n 大到 span 掉到 30 以下、或窗口窄到把 w 压小时兜底；
  // 重叠模式的旧上限 34 保持不变（仍明显比扇形的 110 紧），否则「重叠」模式就没有意义了。
  const STEP_MIN = 30;
  // 手牌卡 84×118 旋转 θ 后 bbox 宽 = 84·cosθ + 118·sinθ。θ 一大就撑破区宽，
  // 所以衰减的是「最大倾斜角」而不是「每张的角度增量」—— 后者在 n 大时 off 也大，乘积照样爆炸。
  // 阶梯与验收表见 docs/18 §4.3：n≤8→12°、≤12→10°、≤18→7°、≤24→4°、更大→0°（纯平铺）。
  const n = cards.length;
  const maxTilt = n <= 8 ? 12 : n <= 12 ? 10 : n <= 18 ? 7 : n <= 24 ? 4 : 0;
  const span = n ? (w-80)/n : 110;
  const fitMax = n > 1 ? Math.max(4, Math.floor((w - CW - 16) / (n - 1))) : 110;
  const minStep = Math.min(STEP_MIN, fitMax);
  const step = mode==='overlap' ? Math.max(minStep, Math.min(34, span, fitMax))
                                : Math.max(minStep, Math.min(110, span, fitMax));
  cards.forEach((c,i)=>{
    const im = document.createElement('img');
    im.src = c.c ? img(c.c) : back;                                  // 含 reveal 公开的手牌显示正面
    im.className = 'cardimg' + (mine?'':' opp') + (selected.has(c.i)?' sel':'');
    const left = 14 + i*step;
    let top = baseY, rot = 0;
    // ⚠️ overlap 模式恒 rot=0：重叠是「叠着摆」，本来就没有扇形倾斜，只有 fan 才参与角度计算
    if (mode === 'fan' && maxTilt > 0) {
      const offMax = Math.max(1, (n - 1) / 2);
      const off = i - (n - 1) / 2;
      const rotK = maxTilt / offMax;                 // 每张角度增量（由 maxTilt 反推，不写死 3°/张）
      rot = off * rotK;
      top = baseY - Math.abs(off) * rotK * 0.6;      // 波浪起伏同样按比例收，否则 n 小横向撑高
    }
    im.style.cssText = `width:${CW}px;height:${CH}px;left:${left}px;top:${top}px`;
    const tf = cardRot(p, rot);
    if (tf) im.style.transform = tf;
    // 第 4 参 = 来源区：手牌落位后要按契约补幻影 / 落到宣言区槽时是付费（docs/17 §4.5）
    if (mine) { im.dataset.cid=c.c; im.dataset.cardid=c.i; attachDrag(im, [c.i], null, 'hand'); }
    d.appendChild(im);
    if (c.m && typeof c.m === 'object') addMarkerBadges(d, left, top, c.m, CW);
  });
  const needsAdjust = mine && roomModeAuto() && S && S.turn && S.turn.tp === mySeat()
    && S.turn.phase === 'end' && cards.length > 7;
  if (needsAdjust) {
    // 手牌区在结束阶段超限时整块高亮：按钮只在角落，玩家很容易看不到自己「交不了棒」的原因。
    // 只是视觉提示，写入口仍是 #btnHandAdjust（服务端 turnPass 的拦截才是权威）。
    d.classList.add('hand-over');
    d.title = '结束阶段手牌超过 7 张：请先完成手牌调整（弃到 7 张），否则无法交棒';
  }
  if (needsAdjust) {
    /* 手札调整（规则 1055-1060）：结束阶段把手牌弃到 7 张以下。
       以前**故意不给按钮**，因为服务端会「从头弃」= 替玩家选牌（违反不猜）；
       现在服务端支持 handAdjust 的 ids（玩家自选），这里才补上写入口。 */
    const ab = document.createElement('button');
    ab.type = 'button'; ab.id = 'btnHandAdjust'; ab.className = 'turn-btn turn-todo';
    ab.textContent = '手牌调整（弃到 7 张）';
    ab.title = '结束阶段的手札调整：由你自己选要弃哪几张；当前 ' + cards.length + ' 张，需要弃 ' + (cards.length - 7) + ' 张';
    ab.style.cssText = 'position:absolute;right:8px;bottom:8px;z-index:5;pointer-events:auto';
    ab.onpointerdown = e => e.stopPropagation();
    ab.onclick = e => { e.stopPropagation(); e.preventDefault(); openHandAdjust(cards.length - 7); };
    d.appendChild(ab);
  }
  t.appendChild(d);
}
// 手牌调整的自选弃牌弹窗（规则 1055-1060）。与费用卡选择同一套交互：
// 玩家自己点要弃的牌，服务端只验「恰好 N 张且都在自己手牌」。
function openHandAdjust(over) {
  if (!isSeatPlayer()) return toast('观战者不能操作');
  const zs = (S && S.zones) ? S.zones[mySeat()] : null;
  const hand = (zs && Array.isArray(zs.hand)) ? zs.hand : [];
  if (over <= 0) return;
  let settled = false;
  const finish = () => { if (settled) return; settled = true; modalCancelHook = null; };
  modal(`<h3>手牌调整 · 弃 ${over} 张</h3>
    <div class="hint">结束阶段要把手牌弃到 7 张以下：请自己选要弃的 ${over} 张（不选会一直被拦住交棒）。</div>
    <div class="rowwrap" style="max-height:44vh;overflow:auto"></div>
    <div class="row"><button class="primary" id="handAdjustGo" disabled>确认弃置 (0/${over})</button><button id="handAdjustCancel">取消</button></div>`, b => {
    const wrap = b.querySelector('.rowwrap');
    const goHA = b.querySelector('#handAdjustGo');
    const pick = new Set();
    const syncGo = () => {
      goHA.textContent = `确认弃置 (${pick.size}/${over})`;
      goHA.disabled = pick.size !== over;
    };
    for (const c of hand) {
      const dd = document.createElement('div');
      dd.className = 'peekcard'; dd.style.cursor = 'pointer';
      dd.innerHTML = `<img src="${c.c ? img(c.c) : back}" onerror="this.src='${back}'"><div>${c.c ? esc(cname(c.c)) : '??'}</div>`;
      dd.onclick = () => {
        if (pick.has(c.i)) { pick.delete(c.i); dd.style.outline = ''; }
        else { pick.add(c.i); dd.style.outline = '2px solid var(--acc)'; }
        syncGo();
      };
      wrap.appendChild(dd);
    }
    b.querySelector('#handAdjustCancel').onclick = () => { finish(); closeModal(); };
    b.querySelector('#handAdjustGo').onclick = () => {
      if (pick.size !== over) return toast('要选够 ' + over + ' 张');
      const ids = [...pick];
      finish(); closeModal();
      op({ op: 'handAdjust', ids }).then(j => {
        if (!j) return;
        toast('手牌调整完成：弃置 ' + ids.length + ' 张', 2600);
      });
    };
    modalCancelHook = () => finish();
  });
}
// 在场地容器内画一张卡（含叠放子卡 / 盖伏 / 角标 / 拖拽 / 右键）
// w/h 按层缩放（场地卡 0.86、道具 44×62、事件卡 48×66），z 是本层的层序基准
function drawFieldCard(d, p, c, left, top, w, h, z, cls) {
  const mine = isMine(p);
  const visible = !!(c.f && c.c);        // 盖伏（f=false）连自己也不看卡面；对手侧 c=null 由服务端保证
  const oppHidden = !mine && !c.f;        // 对手盖伏：不显示、不可交互
  const stack = Array.isArray(c.stack) ? c.stack : [];
  // 叠放子卡：偏移 3px/张 露出层次，先画子卡、父卡最后覆盖到最上层
  stack.forEach((sc, k) => {
    const ch = document.createElement('img');
    ch.src = (c.f && sc.c) ? img(sc.c) : back;   // 叠放层随父卡盖伏状态一起隐面
    ch.className = 'cardimg stacked';
    ch.style.cssText = `width:${w}px;height:${h}px;left:${left+(k+1)*3}px;top:${top+(k+1)*3}px;z-index:${z+k}`;
    const ctf = cardRot(p, 0); if (ctf) ch.style.transform = ctf;
    d.appendChild(ch);
  });
  const im = document.createElement('img');
  im.src = visible ? img(c.c) : back;
  // P1b：战斗身份外发光。只用 class 不加节点，不改 pointer-events（拖拽 / 右键照常）。
  const btl = S && S.battle;
  const btlCls = btl
    ? (Number(btl.a) === c.i ? ' battle-attacker' : (Number(btl.d) === c.i ? ' battle-defender' : ''))
    : '';
  im.className = 'cardimg' + (cls?' '+cls:'') + (c.f?'':' facedown') + (oppHidden?' opp':'')
               + (selected.has(c.i)?' sel':'') + (c.r?' rotated':'') + btlCls
               // T-064：战斗中的可支援友军（サポーター 主要素候选）——只加 class，不动任何几何/指针事件
               + ((isMine(p) && supportHighlightOn() && supportCandIds().has(Number(c.i))) ? ' support-cand' : '');
  im.style.cssText = `width:${w}px;height:${h}px;left:${left}px;top:${top}px;z-index:${z+stack.length}`;
  const tf = cardRot(p, c.r ? 90 : 0);
  if (tf) im.style.transform = tf;
  im.dataset.cardid = c.i;
  // 自己的卡：attachDrag 内部顺带处理选中（两个 onpointerdown 会互相覆盖，只能留一个）
  if (mine) attachDrag(im, [c.i], c, 'field');
  else im.onpointerdown = e => { if (e.button===0 && !drag) { selected.clear(); selected.add(c.i); } };
  im.oncontextmenu = e => { e.preventDefault(); fieldCardMenu(p, c); };
  // P3：场上卡牌双击分化（规则清单第五章）——
  //   手动模式：己方场上卡快捷横置/竖置（角色 r=1 → 唤醒；未行动且非刚登场 → 支付 [T]；非角色 → rotate）
  //   自动模式：禁止直接改横竖置 → 改为打开合法操作菜单（对手正面卡打开卡图详情）
  im.ondblclick = e => {
    e.preventDefault();
    e.stopPropagation();
    if (oppHidden) return;
    if (hideManualEntries()) {
      if (mine) fieldCardMenu(p, c);
      else if (c.c && window.LyceeDetail && typeof window.LyceeDetail.open === 'function') window.LyceeDetail.open(c.c);
      return;
    }
    if (!mine) return;
    if (isCharCard(c)) {
      if (Number(c.r) === 1) op({ op: 'wakeup', ids: [c.i] });
      else if (c.jt) toast('刚登场的角色本回合不能支付 [T]（如需物理旋转请从右键菜单处理）');
      else op({ op: 'pay', ids: [c.i] });
    } else {
      op({ op: 'rotate', ids: [c.i] });
    }
  };
  d.appendChild(im);
  // 角标（独立于旋转，保持正立，不遮挡拖拽）
  // 角标用 c.m 判定（与卡面显示无关），卡图单独用 c.f && c.c 判定
  if (c.m && typeof c.m === 'object') addMarkerBadges(d, left, top, c.m, w);
  // r=1 的两义在这里分流：角色 → 「已行动」（规则 499-506，规则状态）；非角色 → 「横置」（规则 144-145，只是摆放）
  if (isDone(c)) addDoneBadge(d, left, top, w, h);
  else if (c.r) addRotateBadge(d, left, top, h);
  // ダウン 独立于上面两者：卡可以「ダウン + 已行动」并存，也可以只有ダウン。
  // 放在最后是因为它钉左上角，不存在被覆盖的问题（右上给 marker，右下给 done/横置）。
  if (isDowned(c)) addDownBadge(d, left, top);
  // T-057：场上卡 fb[] / gr[] 禁止与能力授予/失去状态角标（左下角，仅正面卡显示）
  if (visible) addStatusBadge(d, left, top, c, w, h);
  // T-065：有效数值条（AP/DP/SP）。**只有服务端下发 c.bs 时才画** —— 没有 bs（旧服务端 / 盖伏 /
  // 非角色）时整条不出现，既有显示一字不变，也绝不拿卡面原值冒充"当前有效值"。
  if (visible && c.bs && typeof c.bs === 'object') addStatBar(d, left, top, c, w, h);
}
function renderField(t, p, cards) {
  // T-057：自己场上角色与装备道具首次落场即预拉能力表（右键菜单可直接展示主动宣言/G1 道具/基本能力）
  if (isMine(p) && Array.isArray(cards)) {
    const want = cards.filter(c => c && c.c && ['char', 'item'].includes(c.layer || layerOf(c.c)) && !ABILITY_CACHE[c.c]).map(c => c.c);
    if (want.length) fetchAbilities(want).then(() => { if (S) renderTable(); });
  }
  const [x,y,w,h] = ZR[slotOf(p)].field;
  const d = document.createElement('div');
  d.className='zone'; d.dataset.zone='field'; d.dataset.seat=p; d.dataset.vslot = slotOf(p);
  d.style.cssText=`left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
  d.innerHTML = `<span class="zlabel">${ZNAME.field}${slotOf(p)==='2'?' ↑':' ↓'}</span>`;
  // S3：空白格右键菜单。`.slot-cell` 是 pointer-events:none（为了不挡卡片拖拽），事件穿透不到格子上，
  // 所以命中只能靠已有的 slotAt() 在**场地容器**上算；落在卡图上时交给卡自己的 fieldCardMenu，不重复弹。
  d.oncontextmenu = e => {
    e.preventDefault();
    // 卡图**及其角标**（.marker-badge / .rule-badge / .badge-done / .badge-sideways / .rotate-badge）都是场容器的子节点，
    // 只认 .cardimg 的话，右键落在角标上会被当成空格 → 弹错菜单并把卡自己的菜单覆盖掉。
    if (e.target && e.target.closest && e.target.closest(CARD_DOM_SEL)) return;
    if (!isMine(p)) return;                      // 只能操作自己的格位
    const tp = toTable(e);
    const hit = slotAt(tp.x, tp.y);
    if (!hit || hit.seat !== p) return;
    emptySlotMenu(p, hit.slot);
  };

  // 按格位归拢。服务端改造上线前 field 里的卡只有 x/y、没有 slot，
  // 这类卡走下面的旧坐标兜底，既不消失也不错位；连 x/y 都没有的才补进空格
  const bySlot = {}, loose = [];
  for (const c of (cards||[])) {
    if (SLOTS.includes(c.slot)) (bySlot[c.slot] = bySlot[c.slot] || []).push(c);
    else if (c.x != null) loose.push(c);
    else { const s = SLOTS.find(k => !(bySlot[k]||[]).length) || 'G'; (bySlot[s] = bySlot[s] || []).push(c); }
  }

  for (const s of SLOTS) {
    const [sx,sy,sw,sh] = slotRect(p, s);
    const cx = sx - x, cy = sy - y;                 // 转成容器内的相对坐标
    const list = bySlot[s] || [];
    const cell = document.createElement('div');
    cell.className = 'slot-cell'; cell.dataset.slot = s; cell.dataset.seat = p;
    cell.dataset.row = ['G','H','I'].includes(s) ? 'af' : 'df';   // P1b：AF 暖 / DF 冷 底色语义
    cell.style.cssText = `left:${cx}px;top:${cy}px;width:${sw}px;height:${sh}px`;
    cell.innerHTML = `<span class="slot-label">${s} ${SLOT_LABEL[s]}</span>`;
    d.appendChild(cell);
    if (!list.length) {
      const e0 = document.createElement('span');
      e0.className = 'slot-empty'; e0.textContent = '空';
      cell.appendChild(e0);
    }
    const area   = list.find(c => c.layer === 'area');
    const char   = list.find(c => c.layer === 'char' || !c.layer);   // 无 layer 的旧数据按角色处理
    const items  = list.filter(c => c.layer === 'item');
    const others = list.filter(c => c.layer === 'other');
    // 上半带留给场地卡：有场地卡时角色下移，让场地卡露出顶部
    const charLeft = cx + (sw - CW)/2, charTop = cy + (area ? CELL_H - CH : (CELL_H - CH)/2);
    // 层序：场地卡 < 角色 < 事件卡 < 道具，保证道具不被遮住
    if (area) drawFieldCard(d, p, area, cx + (sw - CW*0.86)/2, cy + (char ? 0 : (CELL_H - CH*0.86)/2),
                            Math.round(CW*0.86), Math.round(CH*0.86), 1, 'slot-area');
    if (char) drawFieldCard(d, p, char, charLeft, charTop, CW, CH, 3, '');
    others.forEach((c,k) => drawFieldCard(d, p, c, cx + sw - 48 - 2 - k*3, cy + sh - 66 - 2, 48, 66, 5, 'slot-other'));
    // 道具贴所属角色右下角。偏移按卡图尺寸比例算，不写死像素 —— 格子尺寸一改（200×172 → 224×170）
    // 写死的偏移就会把道具顶到格外，而 CELL_W/CELL_H 派生的部分自动跟着变。
    // （道具落在格内、host 指向横置区的角色），此时必须仍按角色的名义位置把道具画出来，
    // 否则玩家会拿到一张在桌面上完全隐形、看不见也右键不到的卡（QA 复现的 BUG-1）。
    items.forEach((c,k) => {
      if (char && c.host != null && c.host !== char.i) return;
      drawFieldCard(d, p, c, charLeft + Math.round(CW*0.52) + k*3, charTop + Math.round(CH*0.58), 44, 62, 7, 'slot-item');
    });
  }
  // 旧格式兜底：只有 x/y 的卡按原自由坐标摆（改造前的房间），迁移完成后这条自动失效
  for (const c of loose) drawFieldCard(d, p, c, c.x - CW/2, (c.y||0) - CH/2, CW, CH, 3, '');
  t.appendChild(d);
}
// v2.4（docs/17 §4.2）：renderTapped 已删除 —— 横置区收窄成 130×170 后与 deck/trash 同排版，
// 由 renderPile(t, p, 'tapped', cards, TAPPED_TIP) 统一渲染（那句「与已行动无关」的文案随之搬进 TAPPED_TIP）。
// 卡片本身的拖拽 / 右键菜单在 renderPile 内对 zn==='tapped' 单独补回，能力没有丢。

/* ── 宣言区（decl.js 渲染后的交互接线）── */
// 渲染归 decl.js，这里只接线三件事：槽右键菜单、费用卡拖出、双击看列表（双击在 bindZoneDblClick 里按坐标命中）。
// 为什么菜单留在这里而不是 decl.js：modal() / showList() / op() 都在本文件，另造一套会出现第二个浮层与第二套转义面。
function bindDeclZone(d, p, cards) {
  if (!d) return;
  // 链上的真卡（id 在 chain.items[].i 里）与旧幻影/费用卡住在同一个 decl 区（docs/28 §3.1），
  // 但两者语义完全不同：链卡的移动只能由链的 op 做。所以这里按 `i` 把它们筛掉 ——
  // 右键只给只读列表，拖拽不挂（否则玩家能把宣言卡拖走，chain.items 里就留了个指向空气的索引）。
  const chainIds = chainCardIds();
  const isChainSlot = seq => (cards || []).some(c => c && Number(c.dq) === Number(seq) && chainIds.has(Number(c.i)));
  // 槽右键：确认支付 / 移除幻影 / 查看该条费用卡（仅「有内容的槽」才弹，空格右键不做事）
  d.oncontextmenu = e => {
    e.preventDefault();
    const tp = toTable(e);
    const h = window.LyceeDecl?.hitTest?.(tp.x, tp.y);
    if (!h || h.seat !== p || !h.seq) return;
    if (isChainSlot(h.seq)) {      // 链卡：旧菜单（declPay / declClear）会把它当成老式宣言区条目，一律不给
      showList((cards || []).filter(c => c && Number(c.dq) === Number(h.seq)), '宣言 #' + h.seq);
      return;
    }
    declSlotMenu(p, h.seq, cards);
  };
  // 费用卡是**真卡**：允许拖回手牌 / 墓地 / 场地（服务端 move 出 decl 时会清掉 dq/g/ref，docs/17 §3.5）。
  // 幻影卡 pointer-events:none（decl.js 里写死），所以这里只会选到 .decl-cost。
  if (!isMine(p)) return;
  for (const im of d.querySelectorAll('.decl-cost[data-cardid]')) {
    const id = Number(im.dataset.cardid);
    if (!Number.isFinite(id)) continue;
    if (chainIds.has(id)) { im.style.cursor = 'default'; continue; }   // 链卡不可拖出
    attachDrag(im, [id], null, 'decl');
  }
}
/* ── 「宣言后立即自动执行」的机械效果白名单 ──
   Master 2026-12-06 报：EV-0656 的效果「抽 1 张」没处理。
   准入判据（严格）：① 不需要玩家做任何选择 ② 不依赖延后时点（「登场したとき」「バトル中」这类） ③ 只有一个确定结果。
   只收「抽 N 张」这一类。凡是涉及目标/条件/后续时点的效果，一律**不进表** ——
   本作前端不替玩家结算，边界在 AGENTS.md §0，这张表是例外清单不是结算引擎。
   两条路都要结算（卡面原文对「使用」和「当登场费用」是同一条效果）：
     · 使用（→ 墓地）：declSlotDrop 的 useThisCard
     · 当费用（确认支付 → 墓地）：declSlotMenu 的「确认支付」 */
const AUTO_AFTER_DECLARE = {
  // 変身コスプレくん：宣言后「自分のデッキから１枚ドローする」。
  // 后半「そのキャラが登場したとき、ゴミ箱の[月]属性のアイテム１枚を…装備する」依赖登场时点 + 目标选择，不自动。
  'EV-0656': [{ op: 'draw', n: 1, note: '抽 1 张' }],
};
// 必须有可见回执：不给提示的话玩家只会看到「墓地多一张卡、手牌莫名多一张」。
function autoEffectAfterDeclare(cards) {
  const done = [];
  for (const c of (cards || [])) {
    for (const a of (AUTO_AFTER_DECLARE[c && c.c] || [])) {
      op({ op: a.op, n: a.n });
      done.push(a.note || a.op);
    }
  }
  if (done.length) toast(`已按卡面结算：${[...new Set(done)].join('、')}`, 2600);
}
function declSlotMenu(p, seq, cards) {
  const all = (cards || []).filter(c => Number(c.dq) === Number(seq));
  const costs = all.filter(c => c.g !== 1);          // 真卡（费用卡）
  const phantoms = all.filter(c => c.g === 1);       // 幻影（g=1，不是真卡）
  const paid = phantoms.some(c => c.pd === 1);
  modal(`<h3>宣言区 · 第 ${seq} 条连锁（费用 ${costs.length} 张${paid?' · 已支付':''}）</h3>`, b => {
    let n = 0;                       // 已挂的菜单项数：b.children 里还有那个 <h3>，不能拿它判「有没有菜单项」
    const mk = (label, fn, tip) => {
      const x = document.createElement('button');
      x.className = 'mitem'; x.textContent = label;
      if (tip) x.title = tip;
      x.onclick = () => { closeModal(); fn(); };
      b.appendChild(x); n++;
    };
    // 官方 0603 步骤 3 / 1160：支付本应在宣言成立时立即处理；本作把粒度延后到玩家点确认（docs/17 §5）
    // T-035（裁决 2-A）：D 类两项（declPay / declClear）在 auto 模式下**不 push**。
    // 理由（docs/46 §2.3）：auto 模式的付费走链上的原子支付（declare → 询问对应 → 结算），
    // 旧路径的 declPay 会绕过 chain 的 paid 校验，两条路都能走 = 同一件事两个真相源。
    // manual 模式（顶栏开关关掉 / 房间是 manual）照旧全量保留 —— 那里正是靠这两项在玩。
    if (isMine(p) && !hideManualEntries()) {
      if (costs.length && !paid) mk('确认支付（→ 墓地）', () => op({op:'declPay', seq}).then(j => {
        if (!j) return;                 // 支付没成功就别结算，否则效果对着一次没成的支付发生
        autoEffectAfterDeclare(costs);  // 白名单内的机械效果（EV-0656 的抽 1）随支付结算
      }),
        '该 seq 下所有费用卡移入墓地，幻影保留并标记「已支付」（宣言失败时已付费用也不退）');
      if (phantoms.length) mk('移除幻影', () => op({op:'declClear', seq}),
        '删除该条连锁的幻影；若有未支付费用卡，一并送入墓地（已付费用不退）');
    }
    if (costs.length) mk('查看该条费用卡…', () => showList(costs));
    if (!n) {
      const e = document.createElement('div');
      e.className = 'hint'; e.textContent = '（对方宣言：只能查看）';
      b.appendChild(e);
    }
  });
}
function renderToken(t, tk) {
  const d = document.createElement('div');
  d.className='token'; d.textContent = tk.text;
  d.style.left = tk.x+'px'; d.style.top = tk.y+'px';
  d.oncontextmenu = e => { e.preventDefault(); op({op:'tokenDel', id:tk.id}); };
  t.appendChild(d);
}

/* ── drag ── */
function toTable(e) {
  const r = $('#table').getBoundingClientRect();
  const scale = r.width / TW;
  return { x:(e.clientX-r.left)/scale, y:(e.clientY-r.top)/scale };
}
function zoneAt(x,y) {
  // 遍历真实座位号，但屏幕矩形按槽位取 —— 返回的 seat 仍是真实 p（op / 高亮都靠它）
  for (const p of ['2','1']) {
    const vs = slotOf(p);
    for (const zn of Object.keys(ZR[vs])) {
      const [zx,zy,zw,zh] = ZR[vs][zn];
      if (x>=zx && x<=zx+zw && y>=zy && y<=zy+zh) return {seat:p, zone:zn};
    }
  }
  return null;
}
// 登场前的软辅助拦截：① 同名（规则 1406）② 站位（docs/32 §2.2）。**只判「手牌 → 场地」**：
//   · 引擎的同名循环会把「被移动的那张卡自己」也算成「己方已有同名」——场内换位若走这里必被误伤，
//     所以调用点一律带 `src==='hand'` 作前置条件，函数内部也只认「卡确实在自己手牌里」。
//   · 两段都是软辅助（docs/19 §3.4）：引擎 / S / POSLIMIT 任一不可用 ⇒ 静默放行，
//     绝不能因为辅助数据没加载就把正常操作变成死键。
//   · 站位只对角色生效，且只在调用点给了明确格位（slot）时判 —— 宣言区留白、对方场地不判。
//   · 提示文本不带规则行号（AGENTS.md §4）。
// 返回 true = 已在本地拦下（调用方不得再发 op）。
function deployBlocked(ids, slot) {
  const zs = (S && S.zones) ? S.zones[mySeat()] : null;
  const hand = (zs && Array.isArray(zs.hand)) ? zs.hand : [];
  const list = Array.isArray(ids) ? ids : [];
  // ① 同名：依赖引擎快照，任一环缺失整段降级，不影响后面的站位判定。
  const eng = window.LyceeEngine;
  if (eng && eng.validate && eng.snapshot) {
    const seat = mySeat();
    const gk = (eng.geom && typeof eng.geom.key === 'function')
      ? (s, sl) => eng.geom.key(s, sl)
      : (s, sl) => s + '|' + sl;                      // geom 缺失时按契约拼格键 '1|G'
    let snap = null;
    for (const id of list) {
      const card = hand.find(h => h && h.i === id);
      if (!card || !card.c || layerOf(card.c) !== 'char') continue;
      if (!snap) {
        snap = eng.snapshot.build(S, seat);
        if (!snap || snap.ok !== true) break;         // 快照不可用 ⇒ 降级放行
      }
      // 同名是**全场**约束，与具体格位无关 —— 借己方第一个真正空白的格来问引擎就够
      let key = null;
      for (const sl of SLOTS) {
        const k = gk(seat, sl);
        const cell = k ? snap.cells[k] : null;
        if (cell && cell.empty === true) { key = k; break; }
      }
      if (!key) break;                               // 6 格全满 ⇒ 交给服务端报
      const v = eng.validate.canPlace(snap, key, 'char', card.c);
      if (!v || v.ok) continue;                      // ok / warn 一律放行（引擎只拦 block）
      const bad = (v.reasons || []).filter(r => r && r.code === 'SAME_NAME')[0];
      if (!bad) continue;                            // 其它 block（格已占等）不在本地抢答
      toast(bad.msg);
      return true;
    }
  }
  // ② 站位：与 tools/ai_opponent.js 的 allowedSlots() 同一判据，不依赖引擎。
  if (!slot) return false;
  for (const id of list) {
    const card = hand.find(h => h && h.i === id);
    if (!card || !card.c || layerOf(card.c) !== 'char') continue;
    const allow = posAllowedSlots(card.c);
    if (allow === null) continue;                   // 缺记录 / 格式非法 / 数据未加载 ⇒ 放行
    if (allow.indexOf(slot) < 0) {
      toast('这张卡不能登场到该格位');
      return true;
    }
  }
  return false;
}
// docs/32 §2.2：点阵 "aaa/bbb" —— 前段 AF G/H/I、后段 DF J/K/L；R = 红点可登场、w = 白点不可。
// 返回 null = 无有效记录（放行）；返回数组 = 允许集合（空数组 = 有记录但任何格都不能登场）。
function posAllowedSlots(cid) {
  if (!POSLIMIT || typeof POSLIMIT !== 'object') return null;
  const v = POSLIMIT[cid];
  if (typeof v !== 'string' || !/^[Rw]{3}\/[Rw]{3}$/.test(v)) return null;
  const out = [];
  for (let i = 0; i < SLOTS.length; i++) {
    if (v[i < 3 ? i : i + 1] === 'R') out.push(SLOTS[i]);
  }
  return out;
}
/* ── T-064 登场「合法空位」高亮（纯视觉提示；裁决仍在服务端）──────────────
 * 判据与 firstAllowedEmptySlotForMySeat() / deployBlocked() 的②段**同源**：
 *   角色层 && posAllowedSlots(cid) 命中 && 该格尚无角色（角色层的空位口径，见 firstEmptySlotForMySeat）。
 * 返回 [] 的两种情形都**不高亮**：非角色 / 没有点阵记录（POSLIMIT 未加载或该卡缺记录 = 全部放行）。
 * 为什么不硬亮「全部 6 格」：没有限制可言时点亮反而像有规则，等于给玩家假信号。
 * ⚠️ 同名拦截（deployBlocked①段）是引擎软辅助、与格位无关（同名 = 全场一条），不参与逐格高亮。 */
function deployLegalSlots(card) {
  if (!card || !card.c) return [];
  if ((card.layer || layerOf(card.c)) !== 'char') return [];
  const allow = posAllowedSlots(card.c);
  if (!allow || !allow.length) return [];
  const zs = (S && S.zones) ? S.zones[mySeat()] : null;
  const field = (zs && Array.isArray(zs.field)) ? zs.field : [];
  const hasChar = new Set();
  for (const c of field) {
    if (!c || !c.slot) continue;
    if (c.layer === 'char' || !c.layer) hasChar.add(c.slot);
  }
  return allow.filter(s => !hasChar.has(s));
}
// 给「我的场地」里对应的 .slot-cell 加 `.slot-legal`；传空数组/不传 = 全部清掉。
// 只动 class，不写任何内联几何 → L-04（七区）/ L-09（卡组列）与 1600×900 区域矩形一字不动。
function paintLegalSlots(slots) {
  const t = document.getElementById('table');
  if (!t) return 0;
  const meS = mySeat();
  const want = new Set(Array.isArray(slots) ? slots : []);
  let n = 0;
  for (const el of t.querySelectorAll('.slot-cell')) {
    const hit = !!(el.dataset && el.dataset.seat === meS && want.has(el.dataset.slot));
    if (hit) { el.classList.add('slot-legal'); n++; }
    else el.classList.remove('slot-legal');
  }
  return n;
}
/* ── P2（T-066 前端桥接）：起拖合法落点计算与高亮 ──────────────────────────
 * 仅在 hideManualEntries() 为真（auto 模式）按严格规则点亮；手动模式沿用 T-064 原逻辑
 * （只亮有 POSLIMIT 的角色空位）。权威校验始终在服务端，这里只做视觉提示与落点分流。 */
// T-066 位移基本能力的前端几何映射（仅用于起拖高亮与目标匹配，权威校验仍在服务端）
const MOVE_ABILITY_GEOM = {
  'ステップ':         { kind: 'move', rel: 'adj' },
  'サイドステップ':   { kind: 'move', rel: 'lr' },
  'オーダーステップ': { kind: 'move', rel: 'fb' },
  'ジャンプ':         { kind: 'move', rel: 'any' },
  'オーダーチェンジ': { kind: 'swap', rel: 'fb', needUnacted: false },
  'タッチ':           { kind: 'swap', rel: 'fb', needUnacted: true },
};

function geomReachSlots(fromSlot, rel) {
  const pos = { G:[0,0], H:[1,0], I:[2,0], J:[0,1], K:[1,1], L:[2,1] };
  const p = pos[fromSlot];
  if (!p) return [];
  const [c, r] = p;
  return Object.keys(pos).filter(s => {
    if (s === fromSlot) return false;
    const [pc, pr] = pos[s];
    if (rel === 'any') return true;
    if (rel === 'lr')  return pr === r && Math.abs(pc - c) === 1;
    if (rel === 'fb')  return pc === c && pr !== r;
    if (rel === 'adj') return Math.abs(pc - c) + Math.abs(pr - r) === 1;
    return false;
  });
}

// 计算场上角色通过位移系基本能力可到达的 { slot -> [abilityName, ...] } 映射
function fieldMoveAbilityMap(card) {
  const map = Object.create(null);
  if (!card || !card.slot || !S || !S.turn) return map;
  const meS = mySeat();
  if (S.turn.tp !== meS || S.turn.phase !== 'main' || S.battle) return map;
  if (Number(card.r) === 1 || isDowned(card)) return map;
  if (Array.isArray(card.fb) && card.fb.some(x => x && x.f === 'noMove')) return map;

  const field = ((S.zones && S.zones[meS]) ? S.zones[meS].field : []) || [];
  const charAt = Object.create(null);
  for (const c of field) {
    if (c && c.slot && ((c.layer || layerOf(c.c)) === 'char')) charAt[c.slot] = c;
  }

  for (const abName of cardActiveBasicAbilities(card)) {
    const spec = MOVE_ABILITY_GEOM[abName];
    if (!spec) continue;
    for (const s of geomReachSlots(card.slot, spec.rel)) {
      const target = charAt[s] || null;
      let ok = false;
      if (spec.kind === 'move') {
        ok = !target;
      } else if (spec.kind === 'swap' && target && target.i !== card.i) {
        const noMove = Array.isArray(target.fb) && target.fb.some(x => x && x.f === 'noMove');
        ok = !isDowned(target) && !noMove && (!spec.needUnacted || Number(target.r) !== 1);
      }
      if (ok) {
        if (!map[s]) map[s] = [];
        map[s].push(abName);
      }
    }
  }
  return map;
}

// 统一涂色 / 清理起拖高亮（传 null 清空全部高亮）
function paintLegalDropTargets(card, src) {
  const t = $('#table');
  if (!t) return;
  for (const el of t.querySelectorAll('.slot-cell')) {
    el.classList.remove('slot-legal', 'slot-item-legal', 'slot-move-legal');
  }
  for (const el of t.querySelectorAll('.decl-zone')) {
    el.classList.remove('decl-legal');
  }
  if (!card) return;

  const meS = mySeat();
  const auto = hideManualEntries();
  const lay = card.layer || layerOf(card.c);

  // 手动模式维持既有 T-064 行为（仅对带 POSLIMIT 的手牌角色亮空位）
  if (!auto) {
    if (src === 'hand') paintLegalSlots(deployLegalSlots(card));
    return;
  }

  const zs = (S && S.zones) ? S.zones[meS] : null;
  const field = (zs && Array.isArray(zs.field)) ? zs.field : [];

  if (src === 'hand') {
    if (lay === 'char') {
      // 自动模式：有 POSLIMIT 按允许集，无 POSLIMIT 则亮己方所有无角色的空位
      const hasChar = new Set(field.filter(c => c && c.slot && ((c.layer || layerOf(c.c)) === 'char')).map(c => c.slot));
      const allow = posAllowedSlots(card.c) || SLOTS;
      paintLegalSlots(allow.filter(s => !hasChar.has(s)));
    } else if (lay === 'area') {
      const hasArea = new Set(field.filter(c => c && c.slot && ((c.layer || layerOf(c.c)) === 'area')).map(c => c.slot));
      paintLegalSlots(SLOTS.filter(s => !hasArea.has(s)));
    } else if (lay === 'item') {
      // 仅高亮己方场上已有角色且尚未装备道具的格位
      const busyHosts = new Set(field.filter(c => c && (c.layer || layerOf(c.c)) === 'item').map(c => Number(c.host)));
      const itemSlots = new Set(
        field.filter(c => c && c.slot && (c.layer || layerOf(c.c)) === 'char' && !busyHosts.has(Number(c.i)))
          .map(c => c.slot)
      );
      for (const el of t.querySelectorAll('.slot-cell')) {
        if (el.dataset.seat === meS && itemSlots.has(el.dataset.slot)) el.classList.add('slot-item-legal');
      }
    } else {
      // 事件卡（EV / other）：仅高亮己方宣言区
      const dz = t.querySelector(`.decl-zone[data-seat="${meS}"]`);
      if (dz) dz.classList.add('decl-legal');
    }
  } else if (src === 'field' && lay === 'char') {
    const mvMap = fieldMoveAbilityMap(card);
    for (const el of t.querySelectorAll('.slot-cell')) {
      if (el.dataset.seat === meS && mvMap[el.dataset.slot]) el.classList.add('slot-move-legal');
    }
  }
}

// 自动模式严格落点分流（绝不跌落到下方的自由 move）：
// ① 宣言区 ② 格位（手牌登场 / 道具直拖角色 / 场上角色位移桥接）③ 其它区域一律拦截且不发请求。
function handleAutoModeDrop(d, st) {
  const meS = mySeat();
  const dh = window.LyceeDecl?.hitTest?.(st.x, st.y);

  // ① 命中己方宣言区
  if (dh) {
    if (d.src !== 'hand' || dh.seat !== meS) {
      toast('自动模式下只能将己方手牌拖入己方宣言区');
      return;
    }
    if (chainOwnUnpaidAt(dh.seq)) {
      chainPayCostDrop(dh.seq, d.ids);
      return;
    }
    const hc = handCardsOf(d.ids)[0];
    const lay = hc ? (hc.layer || layerOf(hc.c)) : '';
    if (lay === 'char') {
      toast('角色卡请直接拖到己方合法空位以发起出场宣言');
      return;
    }
    chainDeclareDrop(d.ids);
    return;
  }

  // ② 命中场上格位
  const hit = slotAt(st.x, st.y);
  if (hit) {
    // 2a. 手牌 → 格位
    if (d.src === 'hand') {
      if (hit.seat !== meS) {
        toast('自动模式下不能将手牌直接拖到对手场地');
        return;
      }
      if (d.ids.length !== 1) {
        toast('自动模式一次只能宣言一张卡');
        return;
      }
      const hc = handCardsOf(d.ids)[0];
      if (!hc) return;
      const lay = hc.layer || layerOf(hc.c);

      if (lay === 'char' || lay === 'area') {
        if (deployBlocked(d.ids, hit.slot)) return;
        chainDeclareDrop(d.ids, hit.slot);
        return;
      }
      if (lay === 'item') {
        // 道具直拖角色格：查找该格角色并预选为 host
        const field = ((S && S.zones && S.zones[meS]) ? S.zones[meS].field : []) || [];
        const hostChar = field.find(c => c && c.slot === hit.slot && (c.layer || layerOf(c.c)) === 'char');
        if (!hostChar) {
          toast('道具卡必须拖到已有角色的格位上才能发起装备宣言');
          return;
        }
        const alreadyEquipped = field.some(c => c && (c.layer || layerOf(c.c)) === 'item' && Number(c.host) === Number(hostChar.i));
        if (alreadyEquipped) {
          toast('该角色已装备道具，无法重复装备');
          return;
        }
        chainDeclareSend([hc.i], null, { host: Number(hostChar.i) });
        return;
      }
      toast('事件卡请拖到己方宣言区发起宣言');
      return;
    }

    // 2b. 场上角色 → 己方格位（桥接 T-066 位移基本能力）
    if (d.src === 'field' && d.fc) {
      if (hit.seat !== meS) {
        toast('自动模式下不能将场上角色移到对手场地');
        return;
      }
      if (hit.slot === d.fc.slot) return;
      const lay = d.fc.layer || layerOf(d.fc.c);
      if (lay !== 'char') {
        toast('自动模式下禁止自由移动非角色卡');
        return;
      }
      const mvMap = fieldMoveAbilityMap(d.fc);
      const abNames = mvMap[hit.slot] || [];
      if (!abNames.length) {
        toast('该角色无法移动到此格位（需主阶段、非战斗中、未行动、无禁止移动且持有对应步移能力）');
        return;
      }
      triggerFieldMoveAbility(d.fc.i, hit.slot, abNames);
      return;
    }

    toast('自动模式下禁止此区域的自由移动');
    return;
  }

  // ③ 命中其它区域（墓地 / 除外 / 卡组 / 手牌 / 横置区 / 场地空白区）一律拦截
  const z = zoneAt(st.x, st.y);
  if (!z) return;
  if (z.zone === 'trash')  return toast('自动模式下禁止手动拖入墓地');
  if (z.zone === 'exile')  return toast('自动模式下禁止手动移出游戏（除外）');
  if (z.zone === 'deck')   return toast('自动模式下禁止手动放回卡组');
  if (z.zone === 'hand')   return toast('自动模式下禁止手动回手');
  if (z.zone === 'tapped') return toast('自动模式下禁止手动拖入横置区');
  if (z.zone === 'field' && d.src === 'hand') {
    return toast('请将手牌准确拖放到目标格位（事件卡请拖到宣言区）');
  }
  toast('自动模式下禁止自由移动；如遇未自动化单卡请先临时切回手动模式');
}

// 场上角色拖拽桥接 T-066 位移基本能力（不猜：多能力覆盖同一格时由玩家选发动哪一个）
function triggerFieldMoveAbility(cardId, targetSlot, abNames) {
  const runOne = abName => {
    op({ op: 'ability', ids: [cardId], name: abName }).then(j => {
      if (!j || !j.selection) return;
      const sel = j.selection;
      if (sel.kind === 'slot' && sel.mode === 'cell' && sel.seat === mySeat()) {
        const hit = (sel.candidates || []).some(c => c && c.slot === targetSlot);
        if (hit) {
          // 直接兑现玩家拖拽指定的落点，避免再弹一次多余的选格框
          shownSelIds.add(sel.id);
          op({ op: 'selectTarget', cells: [targetSlot] }).then(j2 => {
            if (!j2) shownSelIds.delete(sel.id);
          });
        }
      }
    });
  };
  if (abNames.length === 1) {
    runOne(abNames[0]);
    return;
  }
  modal(`<h3>选择移动能力 → ${esc(targetSlot)}（${SLOT_LABEL[targetSlot] || ''}）</h3>
    <div class="hint">该角色有多个能力可以到达目标格，请选择要使用的能力：</div>`, b => {
    for (const nm of abNames) {
      const btn = document.createElement('button');
      btn.className = 'mitem';
      btn.textContent = `使用基本能力：${nm}`;
      btn.onclick = () => { closeModal(); runOne(nm); };
      b.appendChild(btn);
    }
  });
}
// src = 拖拽**来源区**（'hand' / 'field' / 'tapped' / 'decl' / undefined=未知）。
// 只有它能让落点分流知道「手牌 → 场上/墓地」要不要顺带补一张幻影，以及「手牌 → 宣言区槽」是不是付费。
function attachDrag(el, ids, fc, src) {
  el.onpointerdown = e => {
    if (drag || e.button!==0) return;
    // 选中与拖拽同源：同一个元素只能挂一个 onpointerdown，挂两个会互相覆盖（场地卡曾因此拖不动）
    if (fc && !e.ctrlKey) { selected.clear(); selected.add(fc.i); }
    e.preventDefault(); el.setPointerCapture(e.pointerId);
    const st = toTable(e);
    drag = { ids, el, sx:st.x, sy:st.y, ox:st.x, oy:st.y, fc, src, moved:false };
    // P2：手牌起拖 → 按卡种与来源点亮合法落点（auto 模式严格规则 / 手动模式沿用 T-064 登场空位高亮）。
    // 只亮不拦：落点合法性仍由服务端裁决（auto 走 handleAutoModeDrop 严格分流）。
    const dragCard = src === 'hand' ? handCardsOf(ids)[0] : fc;
    paintLegalDropTargets(dragCard || null, src);
  };
  el.onpointermove = e => {
    if (!drag || drag.el!==el) return;
    const st = toTable(e);
    if (!drag.moved && Math.hypot(st.x-drag.sx, st.y-drag.sy) < 6) return;
    drag.moved = true;
    drag.ox = st.x; drag.oy = st.y;
    const r = $('#table').getBoundingClientRect(); const scale=r.width/TW;
    let dx = st.x-drag.sx, dy = st.y-drag.sy;
    el.style.left = (parseFloat(el.style.left)+dx*scale)+'px';
    el.style.top = (parseFloat(el.style.top)+dy*scale)+'px';
    drag.sx = st.x; drag.sy = st.y;
  };
  el.onpointerup = e => {
    if (!drag || drag.el!==el) return;
    const d = drag; drag = null;
    paintLegalDropTargets(null);   // 拖拽结束（无论是否真拖动）= 撤掉全部起拖高亮
    if (!d.moved) return;         // click, not drag
    const st = toTable(e);
    // P2：auto 模式走独立的严格落点分流（绝不跌落到下方的自由 op:{op:'move'}）；
    // 无论成功或拦截都立即 renderTable() 复位被拖拽元素的内联 left/top（回弹）。
    if (hideManualEntries()) {
      handleAutoModeDrop(d, st);
      renderTable();
      return;
    }
    // ① 宣言区槽（v2.4，docs/17 §4.5）：手牌 → 某条连锁 = 付费（declCost）。先于格位判定：
    //    宣言区在 x330..980，和场地（x1010..）不重叠，但它整块都在 zoneAt 的命中表里，
    //    若不先拦截，落到槽上会退化成一次必然被服务端拒绝的 move{zone:'decl'}。
    const dh = window.LyceeDecl?.hitTest?.(st.x, st.y);
    if (dh) {
      // 只能往**自己的**宣言区付费（连锁号是双方共用的一条串，但费用只能由本方手牌出）
      if (d.src === 'hand' && dh.seat === mySeat()) {
        // v4.0：自动结算开着 → 手牌拖进宣言区 = 宣言（declare，服务端询问对应后才结算）；
        // 落点若是**自己那条还没付清的宣言槽**，这一拖是「支付费用」（payCost）而不是新宣言 ——
        // 否则链上的 paid 永远是 false，而 resolve 又不校验 paid，费用等于白嫖。
        // 关掉 → 一字不差走原路径（付费位 declCost / 「使用 or 作为费用」二选一菜单）。
        // ⚠️ 宣言成功后卡由**服务端**搬进 zones.decl（dq=seq），前端不补幻影也不自己搬卡。
        if (autoResolveOn()) {
          if (chainOwnUnpaidAt(dh.seq)) chainPayCostDrop(dh.seq, d.ids);
          else chainDeclareDrop(d.ids);
        }
        else declSlotDrop(dh.seq, d.ids);
      }
      return;                     // 非手牌来源（或空格 / 对方区）一律吞掉，不落到下面的 move 分支
    }
    // ② 三路分流，顺序不能颠倒：格位 ⊂ 场地容器矩形，先判格位才不会把落点退化成容器空白
    const hit = slotAt(st.x, st.y);
    if (hit) {
      // 手牌 → 格位：先做同名 + 站位拦截（只对手牌来源生效，场内换位不受影响）。
      // 站位只判**自己的**格位：AF/DF 是相对自己场地的登场制限，拖到对方场地是搬运不是登场。
      if (d.src === 'hand' && deployBlocked(d.ids, hit.seat === mySeat() ? hit.slot : undefined)) return;
      // v4.0 第三期（docs/31 §1 #3）：自动结算开着 + 手牌落到**自己的**格位 = **宣言**，
      // slot 在 declare 时就定死（结算时照着送），不再走 move —— move 只负责「已经在场上的卡换位」。
      // 只对「角色 / 场地」生效：道具要装到自己场上的角色（host），不是落到某个空位，
      // 事件卡固定进墓地 —— 把格位塞进它们身上会造出一条「落点没意义」的宣言。
      const leadCard = d.src === 'hand' ? handCardsOf(d.ids)[0] : null;
      const leadLayer = leadCard ? ((leadCard.layer) || layerOf(leadCard.c)) : '';
      if (autoResolveOn() && hit.seat === mySeat() && (leadLayer === 'char' || leadLayer === 'area')) {
        chainDeclareDrop(d.ids, hit.slot);
        return;
      }
      // 只报格位：host 由服务端反查写入，前端不许自选（契约 §7.0）
      const r = op({op:'move', ids:d.ids, zone:'field', dstSeat:hit.seat, slot:hit.slot});
      if (d.src === 'hand') autoPhantom(r, d.ids);       // 手牌 → 场上：落位成功后补幻影
      return;
    }
    const z = zoneAt(st.x, st.y);
    if (!z) return;
    let r;
    if (z.zone==='tapped') r = op({op:'move', ids:d.ids, zone:'tapped', dstSeat:z.seat});
    else if (z.zone==='field') {
      // 容器空白 → 服务端自动补空；手牌来源要先过同名 / 站位拦截，否则「拖到场地空白处」是条漏网入口。
      // docs/32 §2.3：有站位记录的角色必须显式挑一个允许且空着的格并带 slot 发 op，
      // 不能再让服务端 firstEmptySlot 猜出非法格。对方场地 / 非手牌来源一字不改走旧路径。
      let s0 = null, blocked0 = false;
      if (d.src === 'hand' && z.seat === mySeat()) {
        const lead0 = handCardsOf(d.ids)[0];
        if (lead0) {
          const pick0 = firstAllowedEmptySlotForMySeat(lead0.c, lead0.i, null);
          if (pick0 === false) blocked0 = true;
          else s0 = pick0;
        }
      }
      if (blocked0) { toast('这张卡不能登场到该格位'); return; }
      if (d.src === 'hand' && deployBlocked(d.ids, s0 || undefined)) return;
      r = op({op:'move', ids:d.ids, zone:'field', dstSeat:z.seat, ...(s0?{slot:s0}:{})});
    }
    else r = op({op:'move', ids:d.ids, zone:z.zone, dstSeat:z.seat});
    // 手牌 → 墓地 = 「事件/弃牌落墓」，按契约也补一张幻影（其它组合一律不补：docs/17 §4.5 的 ⚠️）
    if (d.src === 'hand' && (z.zone==='field' || z.zone==='trash')) autoPhantom(r, d.ids);
  };
  // 触摸被系统打断（滚动 / 手势取消）时 pointerup 不会来：这里兜一道，别让高亮留在桌上
  el.onpointercancel = () => { paintLegalDropTargets(null); };
}
// 落位成功后自动生成幻影（docs/17 §4.5）：服务端按 ref 去重，重复调用安全；
// op() 失败时返回 null —— 此时**不发** declAdd，否则会为一次没成的搬运凭空造出幻影。
function autoPhantom(p, ids) {
  if (!p || typeof p.then !== 'function') return;
  p.then(j => { if (!j) return; for (const id of ids) op({op:'declAdd', id}); });
}
/* ── 宣言区落点（docs/17 §4.5）：带「コストとして宣言する」卡面文本的卡要先问「使用 还是 当费用」──
   这类卡（Master 2026-12-06 报的 EV-0656「変身コスプレくん」就是）**既能当登场宣言的费用、也能被使用**，
   以前拖到付费位一律压成 declCost，玩家无从表达意图。
   判据看**卡面文本**而不是卡类型：全库命中 241 张，按层分散（CH 185 / EV 31 / IT 19 / AR 6）——
   角色卡也带这句，所以「角色卡也会弹窗」是正常的，不是异常。
   正则必须带 \s*（容排版空格）且以「する」收尾：写成 /コストとして宣言/ 会误伤 EV-0292 乱入
   （原文「コストとして宣言**されている**カード1枚を破棄する」，它是在引用别人的卡，自己不是费用宣言）。 */
// 命中：有内容的槽 → 二选一；空槽（seq=null）→ 只问「使用」一项（付费得先有一条连锁可挂）。
// 未命中：角色 / 道具 / 场地等 → **照旧静默 declCost，不弹窗**（每次付费多一步纯干扰）；空槽仍静默吞掉。
const COST_DECLARE_RE = /コスト\s*として宣言する/;
const isCostDeclare = cid => COST_DECLARE_RE.test(String((CARDS[cid] || {}).eff || ''));
function handCardsOf(ids) {
  const zs = (S && S.zones) ? S.zones[mySeat()] : null;
  const hand = (zs && Array.isArray(zs.hand)) ? zs.hand : [];
  return (Array.isArray(ids) ? ids : []).map(id => hand.find(c => c && c.i === id)).filter(Boolean);
}
function declSlotDrop(seq, ids) {
  const picked = handCardsOf(ids);
  const hitCount = picked.filter(c => c.c && isCostDeclare(c.c)).length;   // 混拖时只要有一张命中就弹
  if (!hitCount) {
    // 未命中：原行为原样（有槽才付费用，空槽静默吞掉）
    if (seq) op({op:'declCost', seq, ids});
    return;
  }
  // 卡名进 modal 一律 esc()（SEC-1：卡号来自对局状态，cname 查不到时会原样回卡号）。
  // 这里只拼原始名，落进模板时统一 esc 一次 —— 逐张 esc 再整体 esc 会把 & 转成 &amp;amp;
  const names = picked.filter(c => c.c).map(c => cname(c.c)).join('、');
  // 「使用」= **只**进墓地（不发 declCost、也不发 declAdd）：卡若停在费用位就等于又「挂在那儿」了，
  // 与「使用」相反；也不补幻影。落墓成功后按白名单结算「不需要选择的」机械效果（抽 1 这类）。
  const useThisCard = () => op({op:'move', ids, zone:'trash'}).then(j => {
    if (!j) return;                       // move 失败就别结算，否则效果对着一次没成的搬运发生
    autoEffectAfterDeclare(picked);
  });

  const mk = (b, label, tip, fn) => {
    const x = document.createElement('button');
    x.className = 'mitem'; x.textContent = label;
    if (tip) x.title = tip;
    x.onclick = () => { closeModal(); fn(); };
    b.appendChild(x);
  };
  if (seq === null) {
    modal(`<h3>宣言区 · 空槽</h3>
      <div class="hint">${esc(names)}：这一格还没有连锁，只能「使用」它。</div>`, b => {
      mk(b, '使用这张卡（→ 墓地）', '卡进墓地，不进宣言区（不生成幻影）；卡面里的「抽 N 张」会自动结算，其余你自己处理', useThisCard);
    });
    return;
  }
  modal(`<h3>宣言区 · 第 ${seq} 条连锁</h3>
    <div class="hint">${esc(names)}：这张卡既能当这条连锁的费用，也能被「使用」。</div>`, b => {
    mk(b, '作为费用支付（挂到这条连锁）', '卡留在费用位，确认支付后才进墓地；不结算卡面效果',
      () => op({op:'declCost', seq, ids}));
    mk(b, '使用这张卡（→ 墓地）', '卡进墓地，不进宣言区（不生成幻影）；卡面里的「抽 N 张」会自动结算，其余你自己处理', useThisCard);
  });
}
window.addEventListener('pointermove', e => { if (drag?.moved) e.preventDefault(); }, {passive:false});

/* ── menus ── */
// 「点桌面落标记」当前武装中的 capture 监听（用于精确摘除）。
// 为什么需要它：#btnToken 的监听只在**成功落点**时自摘，玩家按 Esc / 点内容盒取消时它留在 #modal 上 ——
// 之后任意一次「点遮罩关闭菜单」的 pointerdown 都会被残留监听当成落标记（凭空多一个 token）。
// 且不能用布尔 flag 兜：残留监听和新的会同时通过 flag 判定，一按落两个。
// modal() 每次打开都先按引用摘掉旧的，顺序天然正确（它同步执行，mount 里随后才重新武装）。
let tokenDown = null;
function modal(html, mount) {
  const prev = tokenDown; tokenDown = null;
  if (prev) { const mm = $('#modal'); if (mm) mm.removeEventListener('pointerdown', prev, true); }
  $('#modal').hidden = false;
  const b = $('#modalBox'); b.innerHTML = html;
  // 遮罩点击的监听**不挂在这里**，而是 init 时一次性绑在 #modal 上（bindModalDismiss）：
  // 以前把 onclick 挂在内容盒上，可点范围只有 #modalBox 自己的 padding（几像素），
  // 玩家体会是「点好几下偶尔关一次」—— 这才是 docs/15 §3 那条 bug 的根因。
  if (mount) mount(b);
}
/* ── P2-4.3 统一确认 / 输入弹窗（替代浏览器原生 confirm / prompt）──────────
   基于现有 modal() / closeModal()。关键：未确认就关闭（遮罩 / Esc）= 取消，Promise 必须 settle，
   不能悬挂 —— closeModal() 里的 modalCancelHook 就是为这类「收集输入」流程准备的。 */
function modalConfirm(msg) {
  return new Promise(resolve => {
    let settled = false;
    const finish = v => { if (settled) return; settled = true; modalCancelHook = null; resolve(v); };
    modal(`<h3>请确认</h3>
      <div class="hint" id="modalConfirmText">${esc(String(msg || ''))}</div>
      <div class="row"><button class="primary" id="modalConfirmYes">确定</button><button id="modalConfirmNo">取消</button></div>`, b => {
      b.querySelector('#modalConfirmYes').onclick = () => { finish(true); closeModal(); };
      b.querySelector('#modalConfirmNo').onclick = () => { finish(false); closeModal(); };
      b.querySelector('#modalConfirmYes').focus?.();
      modalCancelHook = () => finish(false);
    });
  });
}
function modalPrompt(title, defaultVal) {
  return new Promise(resolve => {
    let settled = false;
    const finish = v => { if (settled) return; settled = true; modalCancelHook = null; resolve(v); };
    modal(`<h3>${esc(String(title || ''))}</h3>
      <div class="row"><input id="modalPromptInput" type="text" value="${esc(String(defaultVal ?? ''))}" style="flex:1"></div>
      <div class="row"><button class="primary" id="modalPromptOk">确定</button><button id="modalPromptCancel">取消</button></div>`, b => {
      const inp = b.querySelector('#modalPromptInput');
      const ok = () => { finish(inp.value); closeModal(); };
      b.querySelector('#modalPromptOk').onclick = ok;
      b.querySelector('#modalPromptCancel').onclick = () => { finish(null); closeModal(); };
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
      inp.focus?.(); inp.select?.();
      modalCancelHook = () => finish(null);
    });
  });
}
function closeModal(){
  // 所有关闭路径（点遮罩 / Esc / 菜单项 / #btnToken 落点后自关）都经过这里，所以
  // 「武装中的落标记监听」必须在这里摘掉。只在 modal() 开头摘是不够的：
  // 按 Esc 关掉之后、下次打开之前那段窗口里，残留监听会把任意一次「点遮罩关菜单」
  // 当成落标记 —— 凭空多一个 token，且没人看得出它是哪来的（实测复现：Esc 取消后点遮罩 +1）。
  if (tokenDown) { const m = $('#modal'); if (m) m.removeEventListener('pointerdown', tokenDown, true); tokenDown = null; }
  // 费用卡选择等「用弹窗收集输入」的流程：未确认就关闭弹窗 = 取消（否则 Promise 永远不 settle）
  if (modalCancelHook) { const h = modalCancelHook; modalCancelHook = null; h(); }
  $('#modal').hidden = true;
}
// 遮罩关闭：只在「按在遮罩本身上」时关。
// 用 pointerdown 而不是 click —— 右键菜单同样走 #modal，且卡片被拖到桌面外松手时 pointerup/click
// 会落在遮罩上；click 是 down+up 合成的，那一下就会把玩家正在读的菜单关掉，而 pointerdown 只表示「按下」。
function bindModalDismiss() {
  const m = $('#modal');
  if (!m) return;
  m.addEventListener('pointerdown', e => {
    if (e.target === m) { closeModal(); return; }
    // 内容盒内部一律不关：部分子按钮没写 stopPropagation，靠这条兜住（否则点菜单项等于点遮罩）
    if (e.target.closest && e.target.closest('#modalBox')) return;
  });
  // Escape 关最上层：这里只处理 #modal；auth/decklib 的 Escape 各自先看 #modal 是否打开再动作
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || m.hidden) return;
    e.preventDefault();
    closeModal();
  });
}
// 横置区「逐张取用」入口（v2.4）：130 宽只画得下顶张，其余卡不能因此失去入口 ——
// 点区上的「列表」快捷键 → 逐张打开该卡自己的菜单（搬运 / 标记 / 公开）。
// 与 showList 的区别：showList 是**只读**的整区列表，这里每一项都可以继续操作。
function tappedListMenu(p, cards) {
  if (!cards || !cards.length) return;
  modal(`<h3>横置区（${cards.length} 张）— 点一张查看操作</h3>
    <div class="rowwrap" style="max-height:50vh;overflow:auto"></div>`, b => {
    const w = b.querySelector('.rowwrap');
    for (const c of cards) {
      const dd = document.createElement('div');
      dd.className = 'peekcard'; dd.style.cursor = 'pointer';
      // 卡名来自服务端状态 -> 一律 esc()（SEC-1 存储型 XSS）
      dd.innerHTML = `<img src="${c.c?img(c.c):back}" onerror="this.src='${back}'"><div>${c.c?esc(cname(c.c)):'??'}</div>`;
      dd.onclick = () => { closeModal(); tappedCardMenu(p, c); };
      w.appendChild(dd);
    }
  });
}
function pileMenu(p, zn, cards) {
  if (zn==='deck') {
    if (!cards.length) return;
    // P1：auto 模式卡组由规则引擎托管抽洗牌 —— 只给只读信息，不给一串必被后端拒绝的按钮
    if (isMine(p) && hideManualEntries()) {
      modal(`<h3>卡组（${cards.length} 张）</h3>
        <div class="hint">卡组：${cards.length} 张（自动模式下由规则引擎托管抽洗牌）</div>`);
      return;
    }
    modal(`<h3>卡组（${cards.length} 张）</h3>`, b => {
      const mk = (label, fn) => { const x=document.createElement('button'); x.className='mitem manual-only'; x.textContent=label; x.onclick=()=>{closeModal();fn();}; b.appendChild(x); };
      if (isMine(p)) {
        mk('抽 1 张', ()=>op({op:'draw',n:1}));
        mk('抽 5 张', ()=>op({op:'draw',n:5}));
        mk('洗牌', ()=>op({op:'shuffle',zone:'deck'}));
        mk('查看卡组顶…', ()=>op({op:'see',n:5,from:'top'}).then(j=>j&&showPeek('卡组顶 5 张', j.secret.see, 'deck','top')));
        mk('查看卡组底…', ()=>op({op:'see',n:5,from:'bottom'}).then(j=>j&&showPeek('卡组底 5 张', j.secret.see, 'deck','bottom')));
        /* 受到伤害（规则 2337-2340）：服务端 `damage` op 早就实现了「via:'shield' 用盾顶掉这次伤害」
           与「有盾却没表态就停下来问」，但前端从不发送 —— 于是**效果造成的伤害**在界面上无路可走，
           盾代受更是完全用不上。两条分支都摆出来让玩家选：盾是「可以」用、不是「必须」用（不猜）。 */
        mk('受到 1 点伤害（破弃牌库顶 1 张）', ()=>op({op:'damage', n:1}));
        if (myShieldCount() > 0) {
          mk('用盾代受 1 点伤害（牌库不减，仍算受伤）', ()=>op({op:'damage', n:1, via:'shield'}));
        }
      } else modal(`<h3>${p==='2'?'2P':'1P'} 卡组：${cards.length} 张（对方专属操作）</h3>`);
    });
  } else if (zn==='trash') {
    // Master 2026-12-06：单击墓地直接看卡列表，不再先弹一层「查看列表…」菜单。
    // 顶卡回手 / 回顶 / 全部除外仍在底部快捷条（PILE_ACTIONS.trash），能力没有丢。
    if (cards.length) showList(cards, '墓地');
  } else if (zn==='exile') {
    if (cards.length) showList(cards, '除外区');
  }
}
function showList(cards, title) {
  modal(`<h3>${esc(title || '区域列表')}（${cards.length}）</h3><div class="rowwrap" style="max-height:50vh;overflow:auto"></div>`, b=>{
    const w=b.querySelector('.rowwrap');
    for (const c of cards) {
      const d=document.createElement('div'); d.className='peekcard';
      d.innerHTML=`<img src="${c.c?img(c.c):back}" onerror="this.src='${back}'"><div>${c.c?esc(cname(c.c)):'??'}</div>`;
      w.appendChild(d);
    }
  });
}
// v2.4（docs/17 §4.3）：双击区矩形 → 列表浮层（复用 showList，不新写浮层）。
// 为什么挂在 document 上按**坐标**命中，而不是给区容器绑 ondblclick：
//   卡组/墓地/除外/横置的单击（onpointerdown）会立刻弹菜单，把 #modal 遮罩铺满全屏；
//   第二次点击的 target 于是变成遮罩，原生 dblclick 的 target 退化成 body —— 绑在区容器上永远收不到。
//   坐标命中（zoneAt）不受 target 影响，且**不动**任何既有的 onpointerdown（单击菜单语义原样保留）。
// deck **不做**：卡组有私有的「查看卡组顶 5 张」（op:'see'），不能让人随手翻。
const DBL_LIST_ZONES = { trash:1, exile:1, tapped:1, decl:1 };
function bindZoneDblClick() {
  document.addEventListener('dblclick', e => {
    if (!S || !S.zones) return;
    // P3：场上卡牌双击已由 drawFieldCard 的 ondblclick 处理，不穿透到区域列表逻辑
    if (e.target && e.target.closest && e.target.closest('.cardimg')) return;
    // 浮层内部的双击（连点菜单按钮等）不算「双击区」；这些容器的坐标也可能恰好压在桌面上
    if (e.target && e.target.closest &&
        e.target.closest('#modalBox, #peekPanel, #creatorOverlay, #authOverlay, #deckLibOverlay, #jankenPanel')) return;
    const tp = toTable(e);
    const z = zoneAt(tp.x, tp.y);
    if (!z || !DBL_LIST_ZONES[z.zone]) return;
    showList(S.zones[z.seat][z.zone] || [], ZNAME[z.zone] || '区域列表');
  });
}
function showPeek(title, list, zone, from) {
  if (!list || !list.length) return;
  $('#peekTitle').textContent = title;
  const w = $('#peekList'); w.innerHTML='';
  for (const c of list) {
    const d=document.createElement('div'); d.className='peekcard';
    d.innerHTML=`<img src="${img(c.c)}"><div>${esc(cname(c.c))}</div>`;
    d.onclick=()=>peekCardMenu(c, zone, from);
    w.appendChild(d);
  }
  $('#peekPanel').hidden = false;
}
function peekCardMenu(c, zone, from) {
  // SEC-1：cname() 在卡号不在卡库时会原样返回卡号，卡号又来自对局状态（对手也能写），
  // 直接拼进 modal 的 innerHTML 就是存储型 XSS —— 所有 innerHTML 里的卡名一律走 esc()
  const manualHidden = hideManualEntries();
  modal(`<h3>${esc(cname(c.c))}</h3>`, b=>{
    if (manualHidden) {
      // P1：auto 模式禁止手动搬运（move/recover 等沙盒 op 会被拒）→ 只留只读提示与卡图详情
      const h = document.createElement('div');
      h.className = 'hint';
      h.textContent = '自动模式下禁止手动搬运卡片；如需调整请临时切回手动模式';
      b.appendChild(h);
      const d = document.createElement('button');
      d.className = 'mitem';
      d.textContent = '查看卡图详情…';
      d.onclick = () => { closeModal(); if (window.LyceeDetail && typeof window.LyceeDetail.open === 'function') window.LyceeDetail.open(c.c); };
      b.appendChild(d);
      return;
    }
    const mk=(l,f,tip)=>{const x=document.createElement('button');x.className='mitem manual-only';x.textContent=l;if(tip)x.title=tip;x.onclick=()=>{closeModal();f();};b.appendChild(x);};
    // ── 回復（规则 2459）：只对**自己墓地**的卡显示 ──
    // 为什么必须是语义化入口而不是让玩家用「→ 放回顶/底」：
    //   ① 回复的终点按定义是牌库**最底**，用「→ 放回底」也能做到，但日志会记成普通搬运，
    //      复盘时分不清「効果回復」和「玩家手动拖回去」。
    //   ② 回复是规则处理，起点必须是墓地 —— 在墓地卡上给这个入口，其他地方不给。
    // ⚠️ 判断「是不是我的」不能只看 mySeat()（那恒为真）：要从 state 反查这张卡当前在谁的墓地。
    //    showList 有多种调用方（宣言区费用卡等），加座位参数会牵连一大片，反查更稳。
    const ownerSeat = (() => {
      if (!S || !S.zones) return '';
      for (const s of ['1', '2']) {
        const z = (S.zones[s] || {})[zone];
        if (Array.isArray(z) && z.some(x => x && x.i === c.i)) return s;
      }
      return '';
    })();
    if (zone === 'trash' && ownerSeat !== '' && ownerSeat === mySeat()) {
      mk('↩ 回復（→ 牌库最底）', ()=>op({op:'recover', ids:[c.i]}),
        '把这张卡放回自己牌库的最底（回復）。放进牌库后是盖着的，对手看不到');
    }
    mk('→ 手牌', ()=>op({op:'move', ids:[c.i], zone:'hand'}));
    mk('→ 放回'+(from==='top'?'顶':'底'), ()=>op({op:'move', ids:[c.i], zone:'deck', where:from}));
    mk('→ 另一端', ()=>op({op:'move', ids:[c.i], zone:'deck', where:from==='top'?'bottom':'top'}));
    // 落点改格位：空格由本地 state 现算，算不出来就不带 slot，交给服务端兜底。
    // docs/32 §2.3：有站位记录且卡确实在手牌里时，改用允许集合里的第一个空格（非手牌的 peek 沿用旧值）。
    const s0old = firstEmptySlotForMySeat(layerOf(c.c));
    const s0 = firstAllowedEmptySlotForMySeat(c.c, c.i, s0old);
    mk('→ 场地（正面）', ()=>{
      if (s0 === false) { toast('这张卡不能登场到该格位'); return; }
      if (deployBlocked([c.i], typeof s0 === 'string' ? s0 : undefined)) return;
      op({op:'move', ids:[c.i], zone:'field', f:true, ...(typeof s0 === 'string' ? {slot:s0} : {})});
    });
    mk('→ 墓地', ()=>op({op:'move', ids:[c.i], zone:'trash'}));
    mk('→ 除外', ()=>op({op:'move', ids:[c.i], zone:'exile'}));
  });
}
// 我方视角下第一个可用格位：**按层分别算可用集合**，不是找「完全空白的格」。
// 四种层的可用条件互不相同，弄混会把卡送到一个必然被破棄的落点上：
//   area  → 该格还没有场地卡（无角色也能贴，0250 NOTES 596）
//   char  → 该格还没有角色
//   item  → 该格**必须有**角色、且该角色名下道具未满 —— 挑空格等于让服务端以「无角色」把它破棄
//   other → 不占任何层，任何格都行
// 只扫 field：横置区里的卡不占格位（v1.6，docs/13 §3.2），以前那条「角色横置后仍占原格」的 fromSlot 折算已删除。
// 算不出就返回 null，调用方改为不带 slot，把选择权完整交回服务端（服务端权威）。
function firstEmptySlotForMySeat(layer) {
  const zs = S && S.zones ? S.zones[mySeat()] : null;
  const field = (zs && zs.field) || [];
  const hasChar = new Set(), hasArea = new Set(), itemOf = {};
  for (const c of field) {
    if (!c.slot) continue;
    if (c.layer === 'char' || !c.layer) hasChar.add(c.slot);   // 无 layer 的旧数据按角色处理
    else if (c.layer === 'area') hasArea.add(c.slot);
  }
  // 统计每个「宿主位置」已挂的道具数，宿主位置以角色所在格为准。
  // 道具永远跟着宿主在 field 上（[T] 只是原地旋转，不搬家），所以只需扫 field。
  for (const c of field) {
    if (c.layer !== 'item' || c.host == null) continue;
    const host = field.find(x => x.i === c.host);
    if (host && host.slot) itemOf[host.slot] = (itemOf[host.slot] || 0) + 1;
  }
  for (const s of SLOTS) {
    if (layer === 'area'  && !hasArea.has(s)) return s;
    if (layer === 'char'  && !hasChar.has(s)) return s;
    if (layer === 'item'  && hasChar.has(s) && (itemOf[s] || 0) < 1) return s;
    if (layer === 'other') return s;
  }
  return null;   // 6 格全满 / 无可用格 → 调用方不带 slot，交由服务端 firstEmptySlot 兜底
}
// docs/32 §2.3：没有显式格位的入口（拖到场地容器空白 / peek「→ 场地」）不能让服务端
// firstEmptySlot 猜出一个该角色根本不能登场的格。从允许集合里挑第一个还没角色的格并显式带 slot 发 op。
// fallback = 调用方原本会用的落点（无站位数据时一字不改地沿用，保证既有路径零变化）。
// 返回：格位字符串 / null（沿用 fallback）/ false（允许集合全被占 ⇒ 调用方拦下并提示）。
function firstAllowedEmptySlotForMySeat(cid, i, fallback) {
  const zs = S && S.zones ? S.zones[mySeat()] : null;
  const hand = (zs && Array.isArray(zs.hand)) ? zs.hand : [];
  const inHand = i == null ? true : hand.some(h => h && h.i === i);
  const allow = posAllowedSlots(cid);
  // 非手牌（peek 卡组顶 / 底）、非角色、或没有站位记录 ⇒ 沿用旧落点，不越权判定。
  if (!inHand || layerOf(cid) !== 'char' || allow === null) return fallback;
  const field = (zs && zs.field) || [];
  const hasChar = new Set();
  for (const c of field) {
    if (!c.slot) continue;
    if (c.layer === 'char' || !c.layer) hasChar.add(c.slot);
  }
  for (const s of allow) if (!hasChar.has(s)) return s;
  return false;
}
// S3：空格位右键菜单 —— 「上角色 / 贴场地卡」，手牌里挑一张直接落格。
// 手牌里某层没有卡时给「（手牌无）」而不是什么都不显示：否则玩家右键空格只见一个空菜单，会以为功能坏了。
// 层归属直接用 layerOf(卡号) 现算，与服务端 cardLayer 同规则，不依赖卡是否上过场。
function emptySlotMenu(p, slot) {
  if (!S || !S.zones || !S.zones[p]) return;
  const zs = S.zones[p];
  const inSlot = (zs.field || []).filter(c => c.slot === slot);
  // 只看 field：角色支付 [T] 后原地 r=1、仍在原格，所以「这一格有没有角色」与 r 无关；
  // 横置区里的卡不占格位（v1.6），以前按 fromSlot 折算的兜底已删除 —— 留着会让空格永远「已有角色」。
  const hasChar = inSlot.some(c => (c.layer || 'char') === 'char');
  const hasArea = inSlot.some(c => c.layer === 'area');
  const hand = (zs.hand || []).map(c => ({ c, layer: c.layer || layerOf(c.c) }));
  const opts = [
    { id: 'slot-put-char', label: '上角色', layer: 'char', ok: !hasChar },
    { id: 'slot-put-area', label: '贴场地卡', layer: 'area', ok: !hasArea },
  ];
  modal(`<h3>空格 ${esc(slot)}（${SLOT_LABEL[slot]}）— 从手牌放卡</h3>
    <div class="row" id="slotModes"></div>
    <div class="rowwrap" id="slotCards" style="max-height:50vh;overflow:auto"></div>
    <div class="row"><button id="slotCancel">取消</button></div>`, b => {
    let mode = (opts.find(o => o.ok) || {}).layer || null;
    const modes = b.querySelector('#slotModes'), wrap = b.querySelector('#slotCards');
    const render = () => {
      modes.innerHTML = '';
      opts.forEach(o => {
        const btn = document.createElement('button');
        btn.className = 'mitem'; btn.id = o.id;
        btn.textContent = o.label + (o.ok ? '' : '（该格已有）');
        btn.disabled = !o.ok;
        if (o.layer === mode) btn.style.outline = '2px solid var(--acc)';
        btn.onclick = () => { if (!o.ok) return; mode = o.layer; render(); };
        modes.appendChild(btn);
      });
      wrap.innerHTML = '';
      const list = mode ? hand.filter(h => h.layer === mode) : [];
      if (!list.length) {
        const e = document.createElement('div');
        e.className = 'hint'; e.textContent = '手牌里没有这一层的卡';
        wrap.appendChild(e); return;
      }
      list.forEach(({ c }) => {
        const dd = document.createElement('div');
        dd.className = 'peekcard'; dd.style.cursor = 'pointer';
        dd.innerHTML = `<img src="${c.c?img(c.c):back}" onerror="this.src='${back}'"><div>${c.c?esc(cname(c.c)):'??'}</div>`;
        // 落点带 slot + dstSeat：服务端只按 slot 校验占用，不再走 x/y 吸附那套旧坐标兜底
        dd.onclick = () => {
          // 手牌 → 指定格：先做同名 + 站位拦截（只判自己的格位），拦下就留在原地
          if (deployBlocked([c.i], p === mySeat() ? slot : undefined)) return;
          closeModal();
          /* 自动结算开着时，手牌上场必须走**宣言**（服务端 auto 模式也会拒 move 手牌上场）。
             这里直接复用拖拽那条 declare 路径：费用卡选择、dst.slot 全按同一套来。
             关掉开关（纯手动桌面）才走老的 move —— 两条路不交叉。 */
          if (hideManualEntries()) { chainDeclareSend([c.i], slot); return; }
          op({ op: 'move', ids: [c.i], zone: 'field', slot, dstSeat: p, f: true });
        };
        wrap.appendChild(dd);
      });
    };
    render();
    b.querySelector('#slotCancel').onclick = closeModal;
  });
}
function fieldCardMenu(p, c) {
  modal(`<h3>${c.c?esc(cname(c.c)):'??'}（${p==='2'?'2P':'1P'} 场地${c.slot?' · '+esc(c.slot):''}${c.f?'':' · 背面'}）</h3>`, b=>{
    // 第三参 = 可选 title、第四参 = 可选附加 class、第五参 = 可选分组容器（P1-3.2）。
    // [T] 支付那一项必须写清 1289 的対象限制，否则玩家会把「点了没反应」当成 bug。
    // ⚠️ 所有项都仍是 .mitem 且仍在 #modalBox 后代（测试按文案 find .mitem，不按索引）。
    const mk=(l,f,tip,cls,host)=>{const x=document.createElement('button');x.className='mitem'+(cls?' '+cls:'');x.textContent=l;if(tip)x.title=tip;x.onclick=()=>{closeModal();f();};(host||b).appendChild(x);return x;};
    // T-057：场上卡 fb[] / gr[] 状态明细（正面卡或本人可见）
    if (c.f || isMine(p)) {
      const stItems = formatCardStatusItems(c);
      if (stItems.length) {
        const sh = document.createElement('div');
        sh.className = 'hint card-status-hint';
        sh.textContent = '当前状态：' + stItems.map(x => x.full).join('；');
        b.appendChild(sh);
      }
    }
    // P1-3.2：三层视觉分组。快捷区 2 列网格承载高频规则动作；区域移动 / 微调各入一组。
    // 折叠组必须 open —— 默认折叠会把「→墓地」等高频项藏起来，且测试会向组内按钮派发 click。
    const quick=document.createElement('div');quick.className='menu-quick-grid';b.appendChild(quick);
    // T-057：自己场上正面角色的「能力使用」分组（特殊能力主动开链/响应 + G1 道具授予能力 + 基本能力）
    let abGroup = null;
    if (isMine(p) && isCharCard(c) && c.f && c.c) {
      const fillAbilities = grp => {
        grp.innerHTML = '<summary>能力使用…</summary>';
        let count = 0;
        const ch = S && S.chain;
        const canDecl = autoResolveOn() && !ch;
        const canResp = autoResolveOn() && !!ch && ch.window === 'response' && ch.priority === mySeat();
        const mode = canDecl ? 'declare' : (canResp ? 'respond' : '');
        for (const one of cardDeclarableSpecials(p, c)) {
          const baseNm = (one.a && one.a.name) ? one.a.name : `能力 ${one.n + 1}`;
          const nm = one.itemSrc ? `${baseNm}（装备：${cname(one.itemSrc.itemCid)}）` : baseNm;
          const prefix = mode === 'respond' ? '⚡ 对应：' : '⚡ 宣言：';
          const reason = one.blocked || (!autoResolveOn() ? '手动模式下不走自动连锁宣言' : (!mode ? '当前连锁窗口不可宣言' : ''));
          const btn = mk(prefix + nm + (reason ? `（不可用：${reason}）` : ''),
            () => { if (!reason && mode) chainUseSpecialAbility(mode, c.i, one.n, one.a, one.itemSrc); },
            reason || (one.a && one.a.text ? String(one.a.text) : '宣言该特殊能力进入连锁'),
            'mitem-ability', grp);
          if (one.itemSrc) btn.dataset.itemAbility = String(one.itemSrc.srcI);
          else btn.dataset.specialAbility = String(one.n);
          if (reason) {
            btn.disabled = true;
            btn.style.opacity = '0.55';
            btn.style.cursor = 'not-allowed';
            btn.onclick = null;
          }
          count++;
        }
        for (const bName of cardActiveBasicAbilities(c)) {
          const btn = mk(`基本能力：${bName}`,
            () => op({ op: 'ability', ids: [c.i], name: bName }),
            `使用基本能力「${bName}」`,
            'mitem-basic-ability', grp);
          btn.dataset.basicAbility = bName;
          count++;
        }
        grp.hidden = (count === 0);
      };
      abGroup = document.createElement('details');
      abGroup.className = 'menu-group menu-abilities';
      abGroup.open = true;
      abGroup.hidden = true;
      b.appendChild(abGroup);
      const wantCids = [c.c, ...cardEquippedItems(p, c.i).map(x => x.c)].filter(x => x && !ABILITY_CACHE[x]);
      if (wantCids.length) {
        fetchAbilities(wantCids).then(() => { if (abGroup.isConnected) fillAbilities(abGroup); });
      } else {
        fillAbilities(abGroup);
      }
    }
    // P1：auto 模式下「移动到其他区域…」整组不挂载（手动搬运 move 在 auto 被后端拒绝）；
    // 手动模式保留原有全部项，并加 .manual-only（与 .mode-auto .manual-only 双保险）。
    const manualHidden = hideManualEntries();
    const moves=document.createElement('details');moves.className='menu-group manual-only';moves.open=true;
    moves.innerHTML='<summary>移动到其他区域…</summary>';if (!manualHidden) b.appendChild(moves);
    const fine=document.createElement('details');fine.className='menu-group manual-only';fine.open=true;
    fine.innerHTML='<summary>属性与状态微调…</summary>';if (!manualHidden) b.appendChild(fine);
    if (isMine(p)) {
      mk(c.f?'翻到背面':'翻到正面', ()=>op({op:'flip', ids:[c.i]}), '', '', fine);
      // ── [T] 使用代价支付（规则 1282-1296）── 758/9728 张卡带 [T]，这是最高频的一步。
      // v1.6 起支付＝**原地旋转**：卡留在原格、r=1，道具也留在原地，所以这里不再有「搬去某区」的分支。
      // 分流只看 r（＝是否已行动，规则 499-506）：
      //   r=0 → 「支付 [T]」（op:'pay'，服务端按 1289 校验）
      //   r=1 → 「唤醒」（op:'wakeup'，规则 990/994/997）：同回合同一角色一次，超出服务端按 997 拒
      // fieldCardMenu 只由 renderField 调用 ⇒ 这里的卡必然在 field，无需再判 zone。
      // P1：auto 模式下单独 op:'pay' 被 P0 后端拒绝（[T] 代偿由能力/攻击宣言原子扣除）→ 两个支付入口隐藏。
      if (isCharCard(c)) {
        if (c.r === 1) {
          // auto 模式下「唤醒（ウェイクアップ）」仅属于自己回合的开始阶段（含部分重置 partial）；
          // 主阶段/结束阶段的立回属于卡效结算，不在右键菜单提供自由唤醒入口（manual 纯手动桌面仍保留）。
          const pdWake = S && S.turn && S.turn.pending;
          const canWakeMenu = !hideManualEntries()
            || (S && S.turn && S.turn.tp === p && S.turn.phase === 'start'
                && pdWake && pdWake.type === 'partial' && String(pdWake.seat) === String(p));
          if (canWakeMenu) {
            mk('唤醒（取消已行动）',
               ()=>op({op:'wakeup', ids:[c.i]}),
               '把「已行动」恢复为「未行动」：同一次重置内同一角色只能唤醒一次，'
               + '超出时服务端会拒绝且不改 rev。这不是 rotate —— rotate 只改摆放方向，不解除「已行动」状态',
               '', quick);
          }
        } else if (!manualHidden && c.jt) {
          /* 登場ターン制限（规则 1435-1436）：刚登场的角色本回合不能付 [T]。
             这里**先把理由摆出来**而不是让玩家点了再吃一个红字 ——
             而且必须显式说明「唤醒没用」：玩家看到「不能行动」的第一反应就是去唤醒，
             但唤醒解除的是 r=1，跟登场限制是两回事。 */
          mk('支付 [T]（本回合不可）',
             ()=>{},
             '这个角色刚登场：本回合不能支付 [T]，也**不能靠唤醒解除**（唤醒解除的是「已行动」，'
             + '不是登场回合限制）。到自己回合开始时自动解除', 'manual-only', quick);
        } else if (!manualHidden) {
          mk('支付 [T]（使用代价）',
             ()=>op({op:'pay', ids:[c.i]}),
             '对象必须是「未行动」状态的角色卡：支付后该角色**原地**转为「已行动」（转 90°），'
             + '卡不离开场地格、道具也不搬走。服务端拒绝时 rev 不变',
             'mitem-pay manual-only', quick);   // 快捷区 + 样式钩子（无对应 CSS 时外观与普通 .mitem 一致）
        }
      }
      // 非角色（道具/场地/事件）的 r=1 只是摆放方向（规则 144-145），保持 rotate 手动取消；
      // 角色的 r=1 是规则状态，服务端会拒绝 rotate（提示走唤醒），所以对角色隐藏这一项。
      if (c.r === 1 && !isCharCard(c)) {
        mk('取消横置', ()=>op({op:'rotate', ids:[c.i]}), '横置只是摆放方向，转回来不影响任何「已行动」状态', '', fine);
      }
      // ── 攻击宣言（规则 0850 / 1801-1805）──
      // 只有「自己 AF 上、未行动、自己回合的主要阶段」才显示。
      // ⚠️ 前端只做**能不能点**的提示，服务端 battleAttackCheck() 仍独立判一次 ——
      //    越过前端直接发包太容易，门禁必须在服务端。
      if (isCharCard(c) && canAttackWith(c)) {
        mk('⚔ 攻击（宣言）',
          ()=>op({op:'attack', ids:[c.i]}),
          '宣言攻击：由你选中的这个角色发起。对方接下来可以指定同列的防御者，也可以不指定（不指定则直接对你方牌库造成伤害）。'
          + '攻击后该角色会转为「已行动」，务必确认它还没行动过',
          'mitem-attack', quick);
      }
      // ── サポート（规则 0817 / docs/36 p15）──
      // 入口挂在**被加强的那张卡**上：玩家想的是「我要加强这张」，不是「派谁去支援」。
      // 只在战斗中显示 —— supportApply 的第一条前置就是「必须有一场进行中的战斗」，
      // 主阶段摆出这个按钮，玩家点了只会收到「现在没有进行中的战斗」，等于先罚一次。
      if (isCharCard(c) && S && S.battle && S.battle.ph !== 'result') {
        mk('支援（加强这张）',
          ()=>supportForTarget(c.i),
          '用一个与战斗角色相邻、且未行动的角色支援：支付它的行动状态，'
          + '给这张卡加能力值（在 AF 加 AP，在 DF 加 DP，数值 = 支援者的 SP）。修正到战斗结束时消失',
          '', quick);
      }
      // 手动横放：给「卡效要求把卡横出去」这类场景留的口子（任意 layer 都能放，横置区不挑层）。
      // 已行动（r=1）的卡不给这一项：[T] 代償的状态不能靠搬运来「伪装解除」，也不能顺手把它扔进横置区。
      if (c.r !== 1) {
        mk('→ 横置区（手动 · 卡效横放）', ()=>op({op:'move', ids:[c.i], zone:'tapped', dstSeat:p}),
           '把卡横着放进横置区（卡效「横に置く」的暂存区，与「已行动」无关；「已行动」只有付 [T] 才会产生）。'
           + '支付 [T] 代償请改用「支付 [T]」—— 那个才产出「已行动」状态', '', moves);
      }
      mk('→ 手牌', ()=>op({op:'move', ids:[c.i], zone:'hand'}), '', '', moves);
      mk('→ 我方卡组顶', ()=>op({op:'move', ids:[c.i], zone:'deck', where:'top'}), '', '', moves);
      mk('→ 墓地', ()=>op({op:'move', ids:[c.i], zone:'trash'}), '', '', moves);
      mk('→ 除外', ()=>op({op:'move', ids:[c.i], zone:'exile'}), '', '', moves);
      // シールド（盾区）：规则 0831-0845 里它是**独立卡片置き场**、表向き公开、有顺序。
      // 2026-12-09 发现：此前**没有任何界面入口**能把卡放进盾区（服务端有 shieldAdd op，前端从不发送），
      // 而开局空盾是符合规则的（只有「シールド＋１/＋Ｘ」这类效果会往里放卡），
      // 所以这等于「手工桌面下盾区永远用不了」。补一个搬运入口，走统一 move（与其它区同一实现）。
      mk('→ 盾区（シールド）', ()=>op({op:'move', ids:[c.i], zone:'shield'}),
         '把这张卡放进自己的盾区。盾区是公开区、有顺序；受到战斗伤害时可以选择用盾区 1 张代替牌库破弃'
         + '（仍算受到 1 点伤害）。开局时盾区是空的 —— 只有「シールド＋１/＋Ｘ」这类效果会往里放卡', '', moves);
      // 送对方场地沿用同一字母：格位是持有者视角，对方用自己的 G~L
      // 守卫：本菜单的卡在**己方 field** 上（fieldCardMenu 只由 renderField 调用），
      // deployBlocked 只认「手里还有这张卡」⇒ 这里恒放行；留着是防菜单被复用到手牌入口时漏拦。
      mk('→ 对方场地', ()=>{ if (deployBlocked([c.i])) return; op({op:'move', ids:[c.i], zone:'field', dstSeat:p==='1'?'2':'1', ...(c.slot?{slot:c.slot}:{})}); }, '', '', moves);
      // —— M2 新 op（仅自己的牌可操作，服务端亦校验座位）——
      mk('叠放其他卡到此…', ()=>stackMenu(p, c), '', '', fine);
      mk('加标记…', ()=>markerMenu(p, c), '', '', fine);
      /* 能力值修正（规则 0910 / 406）：服务端 `modify` op 只存**修正值**（卡上 `md`），
         原始 AP 永不改 —— 因为战斗判定用当前值、伤害用原始值，两者必须分开。
         这里给 ±1 快捷键 + 手输框：`AP＋１`/`AP－４` 这类效果很常见，点两下就完事。 */
      mk('能力值修正…', ()=>modifyMenu(p, c), '', '', fine);
      /* ダウン（规则 2654-2660）：**标记 / 解除 / 兑现** 是规则上的三个不同时点，所以分成三项。
         2026-12-09 发现：界面一直能**显示** ダウン（`addDownBadge` / `.dn` 角标），
         却**没有任何入口设置或解除它**（服务端有 `down` op，前端从不发送）——
         于是卡池里 **113 张**「造成ダウン」的卡、以及 FAQ 131-132 那个
         「ダウン但**不**被破弃、留在场上」的判例，手工桌面全都表示不出来。
         注意「标记」与「兑现」必须分开：效果造成的ダウン不一定立刻破弃（那是两个时点），
         合成一个按钮等于替玩家决定「现在就破弃」。 */
      // P1：auto 模式拒绝手动 op:'down'（ダウン标记由效果结算产生）→ 三项不在 auto 菜单出现。
      if (isCharCard(c) && !manualHidden) {
        if (!isDowned(c)) {
          mk('标记「ダウン」', ()=>op({op:'down', mode:'mark', ids:[c.i]}),
             '给这张角色标记「ダウンする情報」。卡**留在场上、不破弃** —— '
             + '效果造成的ダウン不一定立刻破弃（有些卡会在「ダウンしたとき」触发）', 'manual-only', quick);
        } else {
          mk('解除「ダウン」', ()=>op({op:'down', mode:'clear', ids:[c.i]}),
             '撤销ダウン标记（「ダウンしない」等情形）。卡仍在场上', 'manual-only', quick);
          mk('兑现ダウン → 破弃', ()=>op({op:'down', mode:'resolve', ids:[c.i]}),
             '把已标记的ダウン兑现成破弃送进墓地（战斗结果里就是这么处理的）。'
             + '「ダウンしたとき」的誘発会先登记，解决时机在战斗结束时', 'manual-only', quick);
        }
      }
      mk('公开给对手…', ()=>revealMenu(p, c), '', '', fine);
    } else {
      mk('→ 墓地', ()=>op({op:'move', ids:[c.i], zone:'trash'}), '', '', moves);
    }
    // 撤销本座位上一步（观战者无意义，故限定玩家席）
    if (me.seat==='1' || me.seat==='2') mk('↩ 撤销上一步', ()=>doUndo(), '', '', fine);
  });
}
// 横置区卡片菜单（v1.6，docs/13 §5）：这里只有**普通搬运**（回场上 / 回手牌 / 回墓地），
// 没有「唤醒」、也没有「归位到 X」——因为横置区里的卡既不是「已行动」、也没有来源格（服务端不写 fromSlot）。
// 为什么删掉唤醒：唤醒（990/997）作用对象是「已行动のキャラ」＝field 上 r=1 的角色；横置区的卡连格位都不占，
// 给它一个「唤醒」按钮只会让玩家以为横着的卡都能摇回原格（老版本正是这么误导的）。
function tappedCardMenu(p, c) {
  // 标题写死「横置区（卡效横置暂存）」并显式声明与已行动无关：否则玩家会沿用旧口径把这块区当成「已行动区」，
  // 以为横着的卡能摇醒回原格（v1.6 起横置区的卡没有来源格，也没有唤醒）。
  const kind = `${p==='2'?'2P':'1P'} 横置区（卡效横置暂存 · 与「已行动」无关）`;
  const manualHidden = hideManualEntries();
  modal(`<h3>${c.c?esc(cname(c.c)):'??'}（${kind}）</h3>`, b=>{
    if (manualHidden) {
      // P1：auto 模式禁止横置区手动搬运 → 只留只读提示与卡图详情
      const h = document.createElement('div');
      h.className = 'hint';
      h.textContent = '自动模式下横置区不可手动搬运；如需调整请临时切回手动模式';
      b.appendChild(h);
      const d = document.createElement('button');
      d.className = 'mitem';
      d.textContent = '查看卡图详情…';
      d.onclick = () => { closeModal(); if (window.LyceeDetail && typeof window.LyceeDetail.open === 'function') window.LyceeDetail.open(c.c); };
      b.appendChild(d);
      return;
    }
    const mk=(l,f)=>{const x=document.createElement('button');x.className='mitem manual-only';x.textContent=l;x.onclick=()=>{closeModal();f();};b.appendChild(x);};
    if (isMine(p)) {
      // 「回场上」＝普通 move，落格由服务端补空位（角色离场即丢失已行动状态：0229 / 499-506）。
      // 这不是唤醒 —— 唤醒只对 field 上 r=1 的角色有意义，入口在卡片自己的场地菜单里。
      // 守卫同上：横置区的卡不在手里 ⇒ deployBlocked 恒放行，避免漏拦手牌入口的「保险丝」。
      mk('→ 场上（自动补空格位）', ()=>{ if (deployBlocked([c.i])) return; op({op:'move', ids:[c.i], zone:'field', dstSeat:p}); },
         '普通搬运：服务端挑我方第一个可用格位。横置区不记来源格，所以没有「归位」这回事');
      mk('→ 手牌', ()=>op({op:'move', ids:[c.i], zone:'hand', dstSeat:p}));
      mk('→ 墓地', ()=>op({op:'move', ids:[c.i], zone:'trash'}));
      mk('加标记…', ()=>markerMenu(p, c));
      mk('公开给对手…', ()=>revealMenu(p, c));
      // 「回合结束（重置唤醒计数）」也一并删除：唤醒计数只约束 field 上的已行动角色，
      // 与横置区无关；重置入口在回合面包屑的「回合结束（交棒）」处（rules.js buildBar）。
    } else {
      mk('→ 墓地', ()=>op({op:'move', ids:[c.i], zone:'trash'}));
    }
    if (me.seat==='1' || me.seat==='2') mk('↩ 撤销上一步', ()=>doUndo());
  });
}
// 叠放：把本座位其他卡叠到目标卡（onto）上，多选
function stackMenu(p, onto) {
  const my = S.zones[p];
  const opts = [];
  // 'tapped' 必须显式列出（它不在服务端 ZONES 常量里）：漏了横置区里的卡就无法作为叠放源/目标被列出
  for (const zn of ['field','hand','deck','trash','exile','tapped'])
    (my[zn]||[]).forEach(card => { if (card.i !== onto.i) opts.push({zn, card}); });
  modal(`<h3>叠放到：${onto.c?esc(cname(onto.c)):'??'}（共 ${opts.length} 张可选，点选要叠上的卡）</h3>
    <div class="rowwrap" style="max-height:50vh;overflow:auto"></div>
    <div class="row"><button class="primary" id="stackGo">确认叠放</button><button id="stackCancel">取消</button></div>`, b=>{
    const w = b.querySelector('.rowwrap'); const pick = new Set();
    opts.forEach(({zn,card})=>{
      const dd = document.createElement('div'); dd.className='peekcard'; dd.style.cursor='pointer';
      dd.innerHTML = `<img src="${card.c?img(card.c):back}" onerror="this.src='${back}'"><div>${card.c?esc(cname(card.c)):'??'}<br><span class="zlabel">${ZNAME[zn]}</span></div>`;
      dd.onclick = () => { if (pick.has(card.i)) { pick.delete(card.i); dd.style.outline=''; } else { pick.add(card.i); dd.style.outline='2px solid var(--acc)'; } };
      w.appendChild(dd);
    });
    b.querySelector('#stackCancel').onclick = closeModal;
    b.querySelector('#stackGo').onclick = () => { closeModal(); const ids=[...pick]; if (ids.length) op({op:'stack', ids, onto:onto.i}); };
  });
}
// 能力值修正（规则 0910 / 406）：只改「修正值」，原始 AP 不动 —— 判定与伤害取的不是同一个量
function modifyMenu(p, c) {
  const md = (c && typeof c.md === 'object' && c.md) || {};
  modal(`<h3>能力值修正：${c.c?esc(cname(c.c)):'??'}</h3>
    <div class="hint">这里改的是**修正值**（叠加在卡面原始 AP/DP/SP 上）。
    战斗判定用「原始 + 修正 + 支援」，而**伤害仍取原始 AP** —— 两者是分开的，不会互相污染。</div>
    <div class="row">当前修正：<b>AP ${md.ap>0?'+':''}${md.ap||0} · DP ${md.dp>0?'+':''}${md.dp||0} · SP ${md.sp>0?'+':''}${md.sp||0}</b></div>
    <div class="row">AP：
      <button class="mitem" id="mdApP" style="width:auto;display:inline-block">+1</button>
      <button class="mitem" id="mdApM" style="width:auto;display:inline-block">-1</button>
      <button class="mitem" id="mdApR" style="width:auto;display:inline-block">清零</button>
    </div>
    <div class="row">DP：
      <button class="mitem" id="mdDpP" style="width:auto;display:inline-block">+1</button>
      <button class="mitem" id="mdDpM" style="width:auto;display:inline-block">-1</button>
      <button class="mitem" id="mdDpR" style="width:auto;display:inline-block">清零</button>
    </div>
    <div class="row">SP：
      <button class="mitem" id="mdSpP" style="width:auto;display:inline-block">+1</button>
      <button class="mitem" id="mdSpM" style="width:auto;display:inline-block">-1</button>
      <button class="mitem" id="mdSpR" style="width:auto;display:inline-block">清零</button>
    </div>
    <div class="row"><button id="mdCancel">取消</button></div>`, b=>{
    const send = (ap, dp, sp) => { closeModal(); op({op:'modify', ids:[c.i], ap, dp, sp}); };
    b.querySelector('#mdCancel').onclick = closeModal;
    b.querySelector('#mdApP').onclick = () => send(1, 0, 0);
    b.querySelector('#mdApM').onclick = () => send(-1, 0, 0);
    b.querySelector('#mdApR').onclick = () => send(-(md.ap || 0), 0, 0);
    b.querySelector('#mdDpP').onclick = () => send(0, 1, 0);
    b.querySelector('#mdDpM').onclick = () => send(0, -1, 0);
    b.querySelector('#mdDpR').onclick = () => send(0, -(md.dp || 0), 0);
    b.querySelector('#mdSpP').onclick = () => send(0, 0, 1);
    b.querySelector('#mdSpM').onclick = () => send(0, 0, -1);
    b.querySelector('#mdSpR').onclick = () => send(0, 0, -(md.sp || 0));
  });
}
// 加标记：文字 + 预设 + delta ±1
function markerMenu(p, c) {
  const presets = ['伤害','+1/+1','指示物','充能'];
  modal(`<h3>加标记：${c.c?esc(cname(c.c)):'??'}</h3>
    <div>快捷：<span id="mkPresets" class="rowwrap"></span></div>
    <div class="row">文字：<input id="mkText" class="decko" style="min-height:0;flex:1" placeholder="标记文字（≤16字）"></div>
    <div class="row"><button id="mkPlus">+1</button><button id="mkMinus">-1</button><span class="hint">计数标记 ±1（减到 0 自动移除）</span></div>`, b=>{
    const tp = b.querySelector('#mkText'); const ps = b.querySelector('#mkPresets');
    presets.forEach(t=>{ const x=document.createElement('button'); x.className='mitem'; x.style.display='inline-block'; x.style.width='auto'; x.textContent=t; x.onclick=()=>{tp.value=t;}; ps.appendChild(x); });
    b.querySelector('#mkMinus').onclick = () => { closeModal(); const t=tp.value.trim(); if (t) op({op:'marker', ids:[c.i], text:t, delta:-1}); };
    b.querySelector('#mkPlus').onclick  = () => { closeModal(); const t=tp.value.trim(); if (t) op({op:'marker', ids:[c.i], text:t, delta:1}); };
  });
}
// 公开给对手：选持续时间（默认 5s，服务端 clamp[1,1000]）
function revealMenu(p, c) {
  modal(`<h3>公开给对手：${c.c?esc(cname(c.c)):'??'}</h3>
    <div class="row">持续秒数：<input id="rvDur" type="number" min="1" max="1000" value="5" style="width:90px"></div>
    <div class="row"><button class="primary" id="rvGo">公开</button><button id="rvCancel">取消</button></div>`, b=>{
    b.querySelector('#rvCancel').onclick = closeModal;
    b.querySelector('#rvGo').onclick = () => { closeModal(); const dur=parseInt(b.querySelector('#rvDur').value)||5; op({op:'reveal', ids:[c.i], dur}); };
  });
}
/* ── 角标（独立于卡图旋转，保持正立覆盖层）── */
function addMarkerBadges(d, relx, rely, m, cw) {
  let i = 0;
  for (const [text,count] of Object.entries(m)) {
    const b = document.createElement('div'); b.className='marker-badge';
    b.textContent = `${text}×${count}`;
    b.style.left = (relx + cw - 4) + 'px'; b.style.top = (rely + 2 + i*16) + 'px';
    d.appendChild(b); i++;
  }
}
// h 默认 CH：场地卡各层尺寸不同（道具 44×62 等），角标要按实际高度贴底。
// 「横置」角标：field 上的**非角色**把卡转了 90°（规则 144-145 纯摆放方向），不代表「已行动」；
// 角色的 r=1 一律走 addDoneBadge，二者互斥（见 drawFieldCard 的 if/else），所以不会同时出现。
function addRotateBadge(d, relx, rely, h) {
  const b = document.createElement('div'); b.className='rotate-badge badge-sideways'; b.textContent='横置';
  b.title = '横置（仅摆放方向，不代表「已行动」）';
  // right:auto 硬要求：CSS 里 .badge-sideways 有 right:2px，与内联 left 同时生效会把盒子拉成整行宽
  b.style.cssText = `left:${relx + 2}px;top:${rely + (h || CH) - 20}px;right:auto`;
  d.appendChild(b);
}
// 「已行动」角标（规则 499-506）：field 上 layer=char 且 r=1。
// 它与 .pay-t 的落点分开：.pay-t 钉右上角，本角标钉右下角（贴卡缘、translateX(-100%) 收回自身宽度），
// 否则 r=1 的卡右上角还有一枚 .pay-t-off，两枚会叠成一坨。
// 定位契约（L-U21）：内联写了 left 就必须同时写 right:auto；用 translateX(-100%) 贴卡右缘，
// 这样不依赖角标自身宽度，也就不必写死 width（写死 width 会在文案变长时裁字）。
function addDoneBadge(d, relx, rely, w, h) {
  const b = document.createElement('div'); b.className='badge-done'; b.textContent = '已行动';
  b.title = '「已行动」状态：支付 [T] 或攻击后转为已行动，卡仍留在原格；'
    + '离场即丢失。唤醒可恢复为未行动（同回合每个角色一次）';
  b.style.cssText = `right:auto;left:${relx + (w || CW) - 2}px;top:${rely + (h || CH) - 20}px;`
    + 'transform:translateX(-100%)';
  d.appendChild(b);
}
/* 「ダウン」角标（规则 2654-2656 + FAQ docs/07:131-132）。
 * 为什么它必须独立存在、不能复用别的角标：
 *   ① ダウン ≠ 破弃 —— 官方判例里有「ダウン 了但没被破弃、仍留在场上」的卡；
 *   ② ダウン ≠ 已行动 —— 两者可以同时成立，也可以各自单独成立；
 *   ③ ダウン ≠ 横置 —— 横置只是摆放方向，完全不含规则状态。
 * 所以它有自己的文案、自己的颜色、自己的位置（卡片**左上**角），三枚角标永不相撞：
 *   已行动/横置 在右下，marker 在右上，ダウン 在左上。
 * 定位契约同 addDoneBadge：内联写了 left 就要写 right:auto（否则盒子被两边钉住拉伸）。
 * ⚠️ 这里只做「显示」，**点它不改变任何状态** —— 状态变更一律走服务端 op（拒绝=secret.warn）。
 */
function addDownBadge(d, relx, rely) {
  const b = document.createElement('div');
  b.className = 'badge-down';
  // 文案只说「是什么」，不写规则行号（AGENTS §4）
  // 界面标签用中文（Master 2026-12-09：按钮/标签一律中文）；日文原名放 title，方便对照卡面
  b.textContent = '倒地';
  b.title = '倒地（ダウン）：这场战斗判定为倒下，但卡尚未被破弃。'
    + '「不会倒地」（ダウンしない）的效果可以先把它救下来；没有介入时会在战斗结果里被破弃进墓地。';
  b.style.cssText = `right:auto;left:${relx + 2}px;top:${rely + 2}px`;
  d.appendChild(b);
  return b;
}
/* T-057：场上卡 fb[] / gr[] 禁止与能力授予/失去状态可视化（不含规则行号） */
const FB_SHORT = {
  noBattle: '禁战', noDefend: '禁防', noAttack: '禁攻',
  noMove: '禁移', noWakeup: '禁醒', noTargetOpp: '禁指', disableAll: '失能',
};
const FB_FULL = {
  noBattle: '不能参加战斗', noDefend: '不能防御', noAttack: '不能攻击',
  noMove: '不能移动', noWakeup: '不能唤醒', noTargetOpp: '对方不能选为目标', disableAll: '全部能力无效',
};
const DUR_ZH = { turn: '本回合', oppTurn: '至对手回合结束', nextWakeup: '至下次重置', perm: '永久' };
function formatCardStatusItems(c) {
  const out = [];
  for (const f of (Array.isArray(c && c.fb) ? c.fb : [])) {
    if (!f || !f.f) continue;
    const short = FB_SHORT[f.f] || String(f.f);
    const full = (FB_FULL[f.f] || String(f.f)) + (DUR_ZH[f.d] ? `（${DUR_ZH[f.d]}）` : '');
    out.push({ short, full });
  }
  for (const g of (Array.isArray(c && c.gr) ? c.gr : [])) {
    if (!g || !g.m) continue;
    const isLose = g.m === 'lose';
    const short = isLose ? '失能' : '授能';
    const target = g.k === 'allBasic' ? '全部基本能力' : (g.k === 'allSpecial' ? '全部特殊能力' : (g.n || '能力'));
    const full = `${isLose ? '失去' : '获得'}「${target}」` + (DUR_ZH[g.d] ? `（${DUR_ZH[g.d]}）` : '');
    out.push({ short, full });
  }
  return out;
}
function addStatusBadge(d, relx, rely, c, w, h) {
  const items = formatCardStatusItems(c);
  if (!items.length) return null;
  const b = document.createElement('div');
  b.className = 'badge-status';
  b.textContent = items.length === 1 ? items[0].short : `${items[0].short}+${items.length - 1}`;
  b.title = items.map(x => x.full).join('；');
  const shiftUp = (!isCharCard(c) && c.r) ? 18 : 0;
  b.style.cssText = `right:auto;left:${relx + 2}px;top:${rely + (h || CH) - 20 - shiftUp}px`;
  d.appendChild(b);
  return b;
}
/* ── T-065 场上角色有效数值条（底部叠加，读 c.bs）───────────────────────────
 * 为什么要它：`md` 修正 / 常時 continuous / サポート 加值都只活在服务端 battleStat() 里，
 * 卡图印的是**卡面原值** —— 支援打出去了、AP+3 生效了，桌面上完全看不出来。
 * 读数纪律：只读服务端下发的 `c.bs`；与 cards.json 原值不同 ⇒ 该格加 `.stat-mod` 变色。
 * 定位：与其它角标同族（zone 容器内绝对定位），只写 left/top + width、**不写 right**
 * （absolute 两边都钉会把盒子拉成整行，本项目踩过）。底部已有角标（已行动/横置/状态）时上移一行。
 * ⚠️ pointer-events:none（与角标一致）：不吃拖拽与右键；选择器已进 CARD_DOM_SEL，
 *    即使将来放开指针事件也不会被当成"空白格"弹出空格菜单。 */
function addStatBar(d, relx, rely, c, w, h) {
  const bs = (c && c.bs && typeof c.bs === 'object') ? c.bs : null;
  if (!bs) return null;
  const items = [];
  for (const [k, lab] of [['ap', 'AP'], ['dp', 'DP'], ['sp', 'SP']]) {
    const cur = bs[k];
    if (typeof cur !== 'number' || !Number.isFinite(cur)) continue;   // 缺键 = 无数据，不补 0
    const base = cardBaseStat(c.c, k);
    items.push({ k, lab, cur, mod: (base !== null && base !== cur) });
  }
  if (!items.length) return null;
  const b = document.createElement('div');
  b.className = 'stat-bar' + (items.some(it => it.mod) ? ' stat-bar-mod' : '');
  const barH = 14;
  // 底部被「已行动 / 横置 / 状态」占着时抬起一行，避免两枚角标叠成一坨
  const bottomBusy = !!(isDone(c) || c.r || formatCardStatusItems(c).length);
  const top = rely + (h || CH) - barH - (bottomBusy ? 19 : 3);
  b.style.cssText = `left:${relx}px;top:${top}px;width:${w || CW}px;height:${barH}px;right:auto`;
  for (const it of items) {
    const s = document.createElement('span');
    s.className = 'stat-item stat-' + it.k + (it.mod ? ' stat-mod' : '');
    s.dataset.k = it.k;
    s.dataset.v = String(it.cur);
    s.textContent = it.lab + ' ' + it.cur;
    b.appendChild(s);
  }
  d.appendChild(b);
  return b;
}
// addRevealBadge 随 isRevealed 一并移除：无 revealedIds 数据源时无法判定，避免显示错误状态

/* ══════════ boot ══════════ */
const esc = s => String(s).replace(/[&<>"']/g, m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));

function initBuilder(prefix) {
  const q = $(prefix==='2'?'#q2':'#q'), ft = $(prefix==='2'?'#fType2':'#fType'),
        fa = $(prefix==='2'?'#fAttr2':'#fAttr'), fe = prefix==='1'?$('#fEx'):null;
  const list = $(prefix==='2'?'#cardList2':'#cardList');
  const foldChk = $(prefix==='2'?'#foldChk2':'#foldChk');
  let page = 0; // 闭包持有，不再借用 window（let 声明不会挂到 window 上）
  const expanded = new Set();   // 已展开的变体组（主卡 cid）
  const upd = (reset=true) => {
    if (reset) page = 0;
    const raw = searchCards(q.value, ft.value, fa.value, fe?fe.value:'');
    const kw = plainKw(q.value);
    const nearSet = new Set();
    if (raw.length===0 && kw) {   // 精确无命中 -> 近似补充
      const fz = fuzzyName(kw, ft.value, fa.value, fe?fe.value:'');
      fz.forEach(([cid])=>nearSet.add(cid));
      raw.push(...fz);
    }
    const groups = foldVariants(raw, !foldChk.checked);  // 勾选「显示变体」= 不折叠
    page = renderCardList(list, page, groups, addToDeck, {expanded, nearSet});
    const per = 60, pages = Math.max(1, Math.ceil(groups.length/per));
    const info = $(prefix==='2'?'#pgInfo2':'#pgInfo');
    const tag = nearSet.size?` · 近似 ${nearSet.size}`:'';
    info.textContent = `${groups.length} 组 · 页 ${page+1}/${pages}${tag}`;
  };
  [q,ft,fa].forEach(x=>x.oninput=()=>upd(true)); if (fe) fe.oninput=()=>upd(true);
  if (foldChk) foldChk.onchange = ()=>upd(true);
  $(prefix==='2'?'#pgPrev2':'#pgPrev').onclick=()=>{page--;upd(false);};
  $(prefix==='2'?'#pgNext2':'#pgNext').onclick=()=>{page++;upd(false);};
  upd();
}

function init() {
  // 昵称行先同步一次（不等卡池），再挂登录态订阅；auth.js 晚于本文件求值时
  // 由 hookAuthNick 的延迟重试兜住（详见其函数注释）。
  hookAuthNick();
  setTimeout(hookAuthNick, 0);
  loadCards().then(()=>{
    initBuilder('1'); initBuilder('2'); refreshDeckSel(); deckChanged(); refreshRooms(true).catch(e=>console.warn('房间列表刷新失败', e));   // 首屏静默刷新，不弹 toast
    // 门户路由：hash 驱动三视图 + 登录态门控（applyLobbyTab 保留为兼容入口）
    initPortalRouter();
    for (const b of document.querySelectorAll('#lobby .lg-tab')) {
      b.onclick = () => applyLobbyTab(b.dataset.pane);
    }
    // lobby wiring
    $('#btnRefresh').onclick = ()=>refreshRooms();   // 注意：不能直接传函数引用，Event 会被当作 quiet
    $('#btnCreate').onclick = ()=>{ $('#createBox').hidden = !$('#createBox').hidden; };
    $('#btnDoCreate').onclick = createRoom;
    $('#btnJoin').onclick = joinRoom;
    $('#btnDeckNew').onclick = async ()=>{ const n=await modalPrompt('新卡组名',''); if(!n) return; const d=decks(); d[n]={name:n,cards:[]}; saveDecks(d); refreshDeckSel(); $('#deckSel').value=n; $('#deckName').value=n; setDeck([]); deckChanged(); toast(`已新建「${n}」（空卡组）`); };
    $('#btnDeckDel').onclick = async ()=>{ const n=$('#deckSel').value; if(!n||!await modalConfirm('删除 '+n+'?')) return; const d=decks(); delete d[n]; saveDecks(d); refreshDeckSel(); setDeck([]); deckChanged(); toast(`已删除「${n}」`); };
    $('#btnExport').onclick = doExport; $('#btnImport').onclick = doImport;
    $('#btnExport2').onclick = doExport; $('#btnImport2').onclick = doImport;
    // 保存语义：名称框留空 = 覆盖当前选中卡组；无选中卡组时才回退「我的卡组」
    const saveCur = (nameEl) => {
      let n = nameEl.value.trim() || $('#deckSel').value;
      if (!n) n = '我的卡组';
      const existed = !!decks()[n];
      const d = decks(); d[n] = {name:n, cards:[...myDeck()]}; saveDecks(d); refreshDeckSel(); $('#deckSel').value=n; $('#deckSel2').value=n;
      if (nameEl) nameEl.value = n;
      toast(`${existed?'已覆盖':'已保存'}「${n}」· ${myDeck().length} 张${myDeck().length?'':'（空卡组）'}`);
    };
    $('#btnDeckSave').onclick = ()=>saveCur($('#deckName'));
    $('#btnDeckSave2').onclick = ()=>saveCur($('#deckName2'));
    $('#deckSel').onchange = ()=>{ $('#deckName').value=$('#deckSel').value; loadDeckByName($('#deckSel').value); };
    $('#deckSel2').onchange = ()=>{ $('#deckName2').value=$('#deckSel2').value; loadDeckByName($('#deckSel2').value); };
    // table wiring
    $('#btnLobby').onclick = backToLobby;
    $('#btnLeave').onclick = leaveRoom;   // 释放座位 + 清会话 + 回大厅（act=leave 未就绪也不卡住）
    $('#btnJanken').onclick = ()=>{ $('#jankenPanel').hidden=false; $('#jankenState').textContent=''; };
    $('#jankenClose').onclick = ()=>$('#jankenPanel').hidden=true;
    $('#jankenBtns').onclick = e => {
      const b = e.target.closest('button[data-j]'); if (!b) return;
      op({op:'janken', choice:+b.dataset.j}).then(j=>{
        if (!j || j.err) return;                    // 成功 = 无 err（act=op 成功返回裸 state）
        $('#jankenState').textContent='已出拳，等待对方…';
        const p = $('#jankenPanel'); if (p) p.hidden = true;   // 出拳后面板自动收起
        toast('已出拳，等待对方…');
      });
    };
    $('#btnRestart').onclick = async ()=>{ if (await modalConfirm('清空全场并重新开局？')) op({op:'restart'}); };
    // P3：本地视角切换（只读，不发任何网络 op）—— 翻转上下半场视角并立即重绘
    const flipBtn = $('#btnFlipView');
    if (flipBtn) flipBtn.onclick = () => {
      viewFlipped = !viewFlipped;
      applyFlipViewBtn();
      if (S) renderTable();
    };
    // P3：认输（二次确认后发 surrender；胜负横幅与日志由服务端 over / log 驱动）
    const surrBtn = $('#btnSurrender');
    if (surrBtn) surrBtn.onclick = () => {
      if (!isSeatPlayer()) { toast('观战者不能操作'); return; }
      if (S && S.over) { toast('对局已经结束，无需重复认输'); return; }
      modal(`<h3>确认认输？</h3>
        <div class="hint">认输后本局立即结束并判对手获胜；之后可点「重新开局」开新局。</div>
        <div class="row"><button class="primary" id="btnSurrenderYes">确认认输</button><button id="btnSurrenderNo">取消</button></div>`, b => {
        b.querySelector('#btnSurrenderYes').onclick = () => { closeModal(); op({ op: 'surrender' }); };
        b.querySelector('#btnSurrenderNo').onclick = () => closeModal();
        b.querySelector('#btnSurrenderYes').focus?.();
      });
    };
    $('#btnLog').onclick = toggleLogPanel;
    // v4.0 自动结算开关（docs/28 §2）：默认开（index.html 里 aria-pressed="true"），
    // 实际状态以 localStorage['lycee_auto_resolve'] 为准 —— 刷新后按存档回填，否则玩家会以为开关「自己跳回去了」
    if ($('#btnAutoResolve')) $('#btnAutoResolve').onclick = toggleAutoResolve;
    applyAutoResolveBtn();
    $('#peekClose').onclick = ()=>$('#peekPanel').hidden = true;
    // 第二道防线：观战时按钮已被 applySeatGating() 禁用；此处再拦一次，
    // 防程序化派发（dispatchEvent）或极端情况绕过 disabled 直接触发 handler。
    $('#btnCreator').onclick = ()=>{ if (!isSeatPlayer()) return; $('#creatorOverlay').hidden = false; };
    $('#btnCreatorClose').onclick = ()=>$('#creatorOverlay').hidden = true;
    $('#btnLoadDeck').onclick = ()=>loadDeckTo();
    // docs/18 §3.2：**不能**再挂 $('#table').onclick —— #modal 是 position:fixed;inset:0;z-index:60
    // 的全屏遮罩，#table 在它下面，elementFromPoint 实测命中 modal，table 永远收不到事件
    // （旧实现的症状：点一下桌面只是触发 bindModalDismiss 的 closeModal，标记从没落下）。
    // 修法：在 #modal 上挂 **capture 阶段** 的 pointerdown，抢先于 bindModalDismiss 的 bubble 监听，
    // 处理完 stopPropagation 挡住它，否则同一按会被关两次 modal。
    $('#btnToken').onclick = async ()=>{
      // ⚠️ 顺序不能反：modalPrompt 内部走 modal() 会复位 tokenDown；必须等它 resolve 拿到文本后，
      // 再调下面的 modal() 挂落点 capture 监听，否则监听被后一次 modal() 清掉，落标记永远不生效（L-U49）。
      const txt = await modalPrompt('标记内容', ''); if (!txt) return;
      const t = txt.trim(); if (!t) return;
      modal(`<h3>点击桌面任意位置放置「${esc(t)}」</h3>
             <div class="hint">点桌面外空白处或按 Esc 取消</div>`, () => {
        const m = $('#modal');                 // modal() 已先置 hidden=false 并写完 #modalBox，此处取节点安全
        if (!m) return;
        const onDown = e => {
          // 按在内容盒上 = 取消：交给 bindModalDismiss 的既有逻辑，这里不拦
          if (e.target.closest && e.target.closest('#modalBox')) return;
          // 坐标反算与 toTable 同款（r.width / TW）；不能用 toTable(e) 之后再判 e.target ——
          // 遮罩下 target 恒为 #modal 本身，判不出「点到了桌面」还是「点到了遮罩空白」。
          const r = $('#table').getBoundingClientRect();
          const scale = r.width / TW;
          const inside = e.clientX >= r.left && e.clientX <= r.right
                      && e.clientY >= r.top  && e.clientY <= r.bottom;
          // 桌面之外（含顶栏、日志面板、左右留白）= 取消。不关的话玩家只有 Esc 一条退路，
          // 而提示文案写着「点空白处取消」，行为必须对得上。
          if (!inside) { closeModal(); return; }
          m.removeEventListener('pointerdown', onDown, true);
          tokenDown = null;                    // 已自摘，登记同步清空
          e.stopPropagation();                 // 别让 bindModalDismiss 再 closeModal() 一次
          const x = Math.round((e.clientX - r.left) / scale);
          const y = Math.round((e.clientY - r.top)  / scale);
          closeModal();
          op({ op: 'token', text: t, x, y });
        };
        tokenDown = onDown;
        m.addEventListener('pointerdown', onDown, true);   // capture=true 是关键，缺了抢不到
      });
    };
    // —— M2 新 op 顶栏按钮（动态追加，不动 index.html）——
    // docs/18 §2.3：顶栏拆成 #tbMain（常驻可见）+ #tbMoreMenu（下拉，默认 hidden），
    // 且两者都必须是 #topbar 的**直接子元素** —— 所以搬容器不改 id、不改文案，
    // tools/ui_flow_check.js 的 querySelectorAll('#topbar button') 仍能命中全部 16 项。
    // 并行期间代理 B 可能还没落地，故目标容器三层兜底：绝不允许「容器缺失 → 按钮没被 append」，
    // 那会连带让 applySeatGating() 按 id 找不到节点，门禁静默失效。
    const tb = $('#topbar');
    const pickHost = where => {
      // 常驻区（撤销）只退到 #topbar，**绝不**退进下拉：撤销是对局高频操作，不能藏起来
      const chain = where === '#tbMain'
        ? [$('#tbMain'), tb]
        : [$('#tbMoreMenu'), $('#tbMain'), tb];
      return chain.find(Boolean) || tb;
    };
    // data-tip 保存原始 title：观战门禁 disable 时改写 title，恢复玩家席时回填
    const mkTop = (label, title, fn, id, where) => {
      const host = pickHost(where);
      const x = document.createElement('button');
      x.textContent = label; x.title = title; x.dataset.tip = title;
      if (id) x.id = id;
      if (host && host.id === 'tbMoreMenu') x.setAttribute('role', 'menuitem');   // 契约 §2.3
      x.onclick = fn;
      if (host) host.appendChild(x);      // host 恒为真（pickHost 兜到 tb），判空只为防御
      return x;
    };
    mkTop('🔗 观战链接', '复制只读观战链接（第三人打开即自动成为观战）', copyWatchLink);
    // 三个玩家专属按钮：disabled 已由 applySeatGating() 设置；handler 内再守一道，
    // 防 dispatchEvent 等程序化调用绕过 disabled（jsdom/脚本可绕过，真实浏览器不可）。
    mkTop('🎲掷骰', '掷骰子（可指定面数 2-100）', async () => { if (!isSeatPlayer()) return; const n = await modalPrompt('骰子面数 (2-100)', '6'); if (!n) return; const v = Math.max(2, Math.min(100, parseInt(n) || 6)); op({op:'roll', n:v}); }, 'btnDice');
    mkTop('🪙硬币', '抛硬币（表/裏）', () => { if (!isSeatPlayer()) return; op({op:'coin'}); }, 'btnCoin');
    // 撤销：显式指 #tbMain（常驻区），不跟进下拉菜单
    mkTop('↩撤销', '撤销本座位上一步', () => { if (!isSeatPlayer()) return; doUndo(); }, 'btnUndo', '#tbMain');
    const arrBtn = mkTop('手牌:扇形', '切换手牌排列（扇形 / 重叠）', () => {
      const m = localStorage.getItem('lycee_hand_arrange') === 'overlap' ? 'fan' : 'overlap';
      localStorage.setItem('lycee_hand_arrange', m);
      arrBtn.textContent = '手牌:' + (m==='overlap' ? '重叠' : '扇形');
      if (S) renderTable();
    });
    arrBtn.textContent = '手牌:' + (localStorage.getItem('lycee_hand_arrange') === 'overlap' ? '重叠' : '扇形');
    // 「⋯ 更多」下拉：B 只建 DOM（#tbMore 按钮 + #tbMoreMenu 容器，两者都不绑事件），
    // 事件归本文件（与 modal / 各类菜单同一套做法，不造第二套浮层逻辑）。
    // 放在 mkTop / 动态按钮之后：要保证 #tbMore、#tbMoreMenu 已就位。
    const moreBtn = $('#tbMore'), moreMenu = $('#tbMoreMenu');
    if (moreBtn && moreMenu) {
      const setOpen = v => {
        moreMenu.hidden = !v;
        moreBtn.setAttribute('aria-expanded', v ? 'true' : 'false');
      };
      moreBtn.onclick = e => { e.stopPropagation(); setOpen(moreMenu.hidden); };
      // 点菜单里的按钮后自动收起：用委托 —— 菜单项是动态追加的，逐个绑一定会漏
      moreMenu.addEventListener('click', e => { if (e.target.closest('button')) setOpen(false); });
      // 点外部 / Esc 收起。pointerdown 而非 click：与 #modal 的既有约定一致（拖动松手不误关）
      document.addEventListener('pointerdown', e => {
        if (moreMenu.hidden) return;
        if (e.target.closest && (e.target.closest('#tbMore') || e.target.closest('#tbMoreMenu'))) return;
        setOpen(false);
      });
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && !moreMenu.hidden) setOpen(false); });
    }
    $('#table').onclick = null;
    bindModalDismiss();                    // 遮罩点击 / Escape 一次性绑定（docs/15 §3）
    bindZoneDblClick();                    // 双击 trash/exile/tapped/decl 看列表（docs/17 §4.3）
    applyLogPanel();                      // 恢复上次的日志展开状态（默认展开）
    // M7：URL 观战链接自动进桌 / 上次会话重连提示
    resumeSession();
    // table scale fit
    const fit = () => {
      const w = $('#tableWrap').clientWidth, h = $('#tableWrap').clientHeight;
      const s = Math.min(w/TW, h/TH);
      $('#table').style.transform = `translate(-50%,-50%) scale(${s})`;
    };
    new ResizeObserver(fit).observe($('#tableWrap')); fit();
  });
}
/* ══════════ 跨 agent 接口契约（M5 规则辅助层依赖） ══════════ */
// 导出稳定 API；签名必须与 docs/04-modules M2 契约一致，禁止改动键名/签名
window.LyceeApp = {
  getState: () => S,                 // 最新服务端 state（可能为 null）
  getMe:    () => me,                // {seat, token, room, pass}
  getCards: () => CARDS,             // cid -> 卡数据
  op,                                 // async (o) => state，发单个 op
  api,                                // async (params) => json
  img,                                // cid => 卡图 URL
  attrIcon,                           // attr => 图标路径
  esc,                                // 转义函数
  // v1.3 P1-A：回合/阶段面包屑的 UI 由 rules.js（代理 C）绘制，这里只提供**判定入口**，不画任何 DOM。
  // 纯函数、无副作用。phaseNext / turnPass 都要求「当前回合是本家回合」，共用同一个判据：
  //   if (LyceeApp.canTurnPass()) → 启用「阶段推进」「交棒」两个按钮，点击发 {op:'phaseNext'} / {op:'turnPass'}
  //   else → 置灰（观战者 seat==='s' 恒为 false；S 未就绪或旧房间无 S.turn 时同样 false）
  canTurnPass: () => !!S && !!S.turn && (me.seat === '1' || me.seat === '2') && S.turn.tp === me.seat,
  // docs/14 Phase 1：服务端卡组库（decklib.js）只需要「拿当前构筑」与「把某套卡组装进构筑器」两件事。
  // 故意**不**导出 deckChanged / saveDecks / decks 等内部件：新模块一旦能直接改 localStorage，
  // 就会绕过 addToDeck 的 99 张上限与 refreshDeckSel 的下拉同步，制造第二个真相源。
  getDeck: () => [...myDeck()],                 // 当前构筑（卡号数组副本，改它不影响内部状态）
  setDeckIntoBuilder: list => {                  // 装载：整份替换 + 重绘统计/清单
    setDeck(Array.isArray(list) ? list : []);
    deckChanged();
  },
  toast,                                          // 统一提示（decklib 的反馈也走它，避免双套 toast 叠在一起）
  // P2：decklib.js / rules.js 的原生 confirm/prompt 改走这两条统一弹窗（Promise，取消→false/null）
  modalConfirm,
  modalPrompt,
  // v4.0 自动结算（docs/28 §2）：开关的唯一判据。其他模块（AI 对手 / 规则辅助层）一律问它，
  // 不许自己读 localStorage['lycee_auto_resolve'] —— 两处各判一次迟早会分叉。
  autoResolveOn,
  roomModeAuto,                                   // T-035：房间规则模式（S.mode==='auto'）
  // T-035（docs/46 §2.4 裁决 2-B）：auto 模式下隐藏手动入口的**唯一判据**（自动开 + 房间 auto）。
  // rules.js 的条件渲染也问这一条，不许自己再拼一份（拼两份必然分叉：一处判 localStorage、
  // 另一处判 S.mode，就会出现「抽牌按钮没了但下一阶段还在」这种半吊子状态）。
  hideManualEntries,
  // T-035：重置确认弹窗的外部入口（回合条上的「重置确认…」按钮用它重新打开被 Esc 掉的弹窗）
  openWakeupPrompt,
};

init();
