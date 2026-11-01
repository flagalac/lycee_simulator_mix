// decl.js — v2.4「宣言区」渲染 + 槽位命中（docs/17 §4.4 / §4.5）
// 只做两件事：把 state.zones[seat].decl 的卡数组画出来、把桌面坐标换算成「第几条连锁」。
// 菜单 / 列表浮层 / op 一律留在 app.js（那边已有 modal() / showList() / op()）——
// 本文件不造第二套浮层，也就不引入第二个 XSS 转义面：**全部文字走 textContent / title 属性**，
// 整个文件没有一处 innerHTML 拼接（所以也不需要 esc()）。
//
// 接口：window.LyceeDecl = {
//   render(t, seat, cards, rect) -> 容器元素 | null
//     t    = #table；rect = ZR[seat].decl（**几何由 app.js 独占**，本文件不重复定义坐标，避免两处漂移）
//   hitTest(x, y) -> { seat, seq:number|null } | null
//     seq=null 表示「落在宣言区矩形里，但不在任何有内容的槽上」——调用方据此吞掉落点，不发任何 op
// }
//
// 数据结构（服务端保证，这里只读）：
//   幻影卡 {i,c,g:1,ref,dq,pd?}   g=1 表示不是真卡，ref 指向 field/trash 里那张真卡，pd=1 表示已支付
//   费用卡 {i,c,dq}               真卡，暂时停在这里，declPay 时进 trash
(function () {
  'use strict';

  const PH_W = 84, PH_H = 118;    // 幻影卡 = 场地卡原尺寸
  const CO_W = 40, CO_H = 56;     // 费用卡：小一号，叠在幻影右下
  const CO_MAX = 3;               // 最多露 3 张，其余折成 +N
  const CO_STEP = 12;             // 每张向右错开的距离
  const BASE_SLOTS = 5;           // 650 ÷ 130 = 5 条基准槽
  const BASE_W = 130;             // 基准槽宽
  const MIN_W = 90;               // >5 条时的槽宽下限（7 × 90 = 630 ≤ 650）
  const MAX_SEQ = 7;              // 第 8 条起不渲染，改标 +N

  const A = () => window.LyceeApp || {};

  // 最近一次渲染的几何。拖拽落点判定发生在两次渲染之间，所以必须留一份（每个座位一份）。
  const LAY = {};                 // seat -> { rect, w, seqs:Set<number> }

  const intOf = v => (Number.isInteger(v) ? v : (Number.isInteger(Number(v)) ? Number(v) : NaN));

  // 幻影的来源小字：按 ref 那张真卡当前所在的区给标签（field→「登场」、trash→「事件」）。
  // 查不到（本体已被移走/老数据）就不挂标签 —— 标错来源比不标更误导。
  function refLabel(seat, ref) {
    const S = A().getState?.();
    const id = intOf(ref);
    if (!S || !S.zones || !Number.isFinite(id)) return '';
    for (const p of [seat, seat === '1' ? '2' : '1']) {
      const zs = S.zones[p] || {};
      if ((zs.field || []).some(c => c.i === id)) return '登场';
      if ((zs.trash || []).some(c => c.i === id)) return '事件';
    }
    return '';
  }

  function el(tag, cls, css) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (css) n.style.cssText = css;
    return n;
  }

  // 一个槽的内容：幻影（g=1，最多一张）+ 费用卡（真卡，横向错开叠放）
  // w = 本槽实际宽度：130 时幻影居中的 23 与费用卡的 66 与 docs/17 §4.4 的冻结值完全一致；
  // 连锁 >5 条时槽会收窄（最低 90），横向位置随之收敛，避免 84 宽的幻影压到隔壁槽。
  function fillSlot(slot, seat, list, w) {
    const phantom = list.find(c => c.g === 1);
    const costs = list.filter(c => c.g !== 1);
    const phLeft = Math.max(2, Math.round((w - PH_W) / 2));
    const coLeft = Math.min(66, Math.max(2, w - CO_W - 2));

    if (phantom) {
      const im = el('img', 'decl-phantom',
        `left:${phLeft}px;top:24px;width:${PH_W}px;height:${PH_H}px;opacity:.85;pointer-events:none`);
      im.src = phantom.c ? (A().img?.(phantom.c) || '') : '';
      im.alt = '';
      // 幻影不是真卡：显式再写一次 pointer-events，防止样式表缺失时被当成可拖的卡
      im.style.pointerEvents = 'none';
      slot.appendChild(im);

      const src = refLabel(seat, phantom.ref);
      if (src) {
        const tag = el('span', 'decl-src', `left:${phLeft + 2}px;top:${24 + PH_H - 17}px`);
        tag.textContent = src;                   // 来源标签是本文件自造的常量串，仍走 textContent
        slot.appendChild(tag);
      }
      if (phantom.pd === 1) {
        const ok = el('span', 'decl-paid', `left:${phLeft + PH_W - 3}px;top:26px;transform:translateX(-100%)`);
        ok.textContent = '✓';
        ok.title = '已支付：该条连锁的费用已送入墓地，幻影保留作标记（规则 1168：宣言失败费用也不退）';
        slot.appendChild(ok);
      }
    }

    // 费用卡：真实卡，可拖出（拖拽由 app.js 的 bindDeclZone 接线，本文件只给 data-cardid）
    const vis = costs.slice(0, CO_MAX);
    vis.forEach((c, i) => {
      const im = el('img', 'decl-cost',
        `left:${coLeft + i * CO_STEP}px;top:86px;width:${CO_W}px;height:${CO_H}px`);
      im.src = c.c ? (A().img?.(c.c) || '') : '';
      im.dataset.cardid = c.i;
      im.dataset.cid = c.c || '';
      im.title = c.c ? String(c.c) : '';          // 卡名由 app.js/showList 提供，这里不猜（避免与 cards.json 不同步）
      if (c.c && A().getCards) {
        const meta = A().getCards()[c.c];
        if (meta && meta.n) im.title = meta.n;
      }
      im.draggable = false;
      slot.appendChild(im);
    });
    if (costs.length > CO_MAX) {
      // 超出 3 张：在最后一张露出的费用卡右上角标 +N（N = 没显示出来的张数）
      const more = el('span', 'decl-more',
        `left:${coLeft + (CO_MAX - 1) * CO_STEP + CO_W - 2}px;top:80px;transform:translateX(-100%)`);
      more.textContent = '+' + (costs.length - CO_MAX);
      more.title = `另有 ${costs.length - CO_MAX} 张费用卡未展开（右键槽可查看全部）`;
      slot.appendChild(more);
    }
  }

  function render(t, seat, cards, rect) {
    if (!t || !rect) return null;
    cards = Array.isArray(cards) ? cards : [];
    const [rx, ry, rw, rh] = rect;

    // 按 dq 分组（升序）。dq 是服务端现算的「跨两座位最大连锁号」，中间可能有空洞
    // （清掉第 2 条后剩 1、3），所以槽位按 dq 本身定位、**不压缩** —— 编号与位置永远对得上。
    const bySeq = new Map();
    for (const c of cards) {
      const dq = intOf(c && c.dq);
      if (!Number.isFinite(dq) || dq < 1) continue;    // 坏数据不入槽：一条脏数据不该毁掉整个区
      if (!bySeq.has(dq)) bySeq.set(dq, []);
      bySeq.get(dq).push(c);
    }
    const maxSeq = bySeq.size ? Math.max(...bySeq.keys()) : 0;
    // 槽宽：≤5 条固定 130；更多时按 650/条数收缩，但不低于 90（7 条 × 90 = 630 仍装得下）
    const w = maxSeq <= BASE_SLOTS ? BASE_W : Math.max(MIN_W, Math.floor(rw / maxSeq));
    const slotCount = Math.max(BASE_SLOTS, Math.min(maxSeq, MAX_SEQ));
    let hiddenSeqs = 0;
    for (let dq = MAX_SEQ + 1; dq <= maxSeq; dq++) if (bySeq.has(dq)) hiddenSeqs++;

    const zone = el('div', 'zone decl-zone',
      `left:${rx}px;top:${ry}px;width:${rw}px;height:${rh}px`);
    zone.dataset.zone = 'decl';
    zone.dataset.seat = seat;

    const label = el('span', 'zlabel');
    label.textContent = '宣言区' + (seat === '2' ? ' ↑' : ' ↓');
    label.title = '宣言区（docs/17）：手牌拖到某条连锁槽 = 为该条连锁支付费用；'
      + '卡片拖到场上/墓地后会自动生成一张「幻影」留在这里，方便双方看清这轮宣言用掉了什么。'
      + '右键槽：确认支付 / 移除幻影 / 查看该条费用卡；双击空白处可看整区列表。'
      + '本区不做自动判定，连锁编号 1..7 只供玩家自行逆序处理（规则 0602 步骤 7）。';
    zone.appendChild(label);

    const cnt = el('span', 'zcount');
    cnt.textContent = String(cards.length);
    cnt.title = '宣言区里的条目数（幻影 + 费用卡）';
    zone.appendChild(cnt);

    if (hiddenSeqs) {
      // 第 8 条起不渲染：右上角标 +N，点不到也不骗人（hover 说明还有几条）
      const more = el('span', 'decl-more', 'right:8px;top:18px');
      more.textContent = '+' + hiddenSeqs;
      more.title = `还有 ${hiddenSeqs} 条连锁超出显示上限（只显示前 ${MAX_SEQ} 条）`;
      zone.appendChild(more);
    }

    for (let dq = 1; dq <= slotCount; dq++) {
      const has = bySeq.has(dq);
      // ⚠️ 槽从 top:18 起，不是 top:0 —— 区名标签「宣言区 ↓」由 app.js 的 .zlabel 画在区左上角（y 2..16），
      // 槽若从 0 开始，第 1 槽的「宣言1」正好压在区名上（实测 getBoundingClientRect 完全重叠）。
      // 18px 是「标签行」的保留带：槽高随之从 rh 收到 rh-18，槽内元素全是相对槽定位，不需要各自下移。
      const SLOT_TOP = 18;
      const slot = el('div', 'decl-slot' + (has ? ' has' : ''),
        `left:${(dq - 1) * w}px;top:${SLOT_TOP}px;width:${w}px;height:${rh - SLOT_TOP}px`);
      slot.dataset.seq = String(dq);
      const num = el('span', 'decl-num');
      // 用阿拉伯数字而非 ①②③：部分字体缺圆形数字（docs/17 §4.4）
      num.textContent = '宣言' + dq;
      slot.appendChild(num);
      zone.appendChild(slot);
      if (has) {
        try { fillSlot(slot, seat, bySeq.get(dq), w); }
        catch (err) { console.warn('[LyceeDecl] 槽渲染失败', dq, err); }   // 一个槽坏掉不连累其它槽
      }
    }

    if (!cards.length) {
      const hint = el('span', 'decl-hint', `left:8px;top:${rh - 22}px;right:8px`);
      hint.textContent = '空：把手牌拖进某个槽 = 为那条连锁支付费用';
      zone.appendChild(hint);
    }

    LAY[seat] = { rect, w, seqs: new Set([...bySeq.keys()].filter(dq => dq <= MAX_SEQ)) };
    t.appendChild(zone);
    return zone;
  }

  function hitTest(x, y) {
    for (const seat of ['2', '1']) {
      const L = LAY[seat];
      if (!L || !L.rect) continue;
      const [rx, ry, rw, rh] = L.rect;
      if (x < rx || x > rx + rw || y < ry || y > ry + rh) continue;
      const dq = Math.floor((x - rx) / L.w) + 1;
      return { seat, seq: L.seqs.has(dq) ? dq : null };
    }
    return null;
  }

  window.LyceeDecl = { render, hitTest };
})();
