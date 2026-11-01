// web/engine/geom.js — LYCEE 规则引擎 · 纯几何内核（零 state、零 DOM）
// 规则依据：rule/lycee_verture_rule_text_all.txt 600-701（0300 場 / 0310 フィールド）
// 契约：docs/19-rule-engine-plan.md §2.2 / §3.1
// ⚠️ 本文件是**全项目唯一的坐标实现**。别处（rules.js / snapshot.js / validate.js）一律调用这里，
//    copy-paste 一份 rr/rxc 公式就会漂移，而这类漂移在界面上表现为「高亮偏一格」，最难查。
(function (g) {
  'use strict';
  var api = (function () {

    // 规则 607-622 配置例Ａ：６つのフィールド = AF/DF × 左中右，字母是「格持有者视角」
    // 与 web/app.js:10 的 SLOT_POS **逐字一致**（值是 [col,row]）。col:0=左 1=中 2=右 / row:0=AF 1=DF
    var SLOTS = ['G', 'H', 'I', 'J', 'K', 'L'];
    var SLOT_POS = { G: [0, 0], H: [1, 0], I: [2, 0], J: [0, 1], K: [1, 1], L: [2, 1] };
    var SLOT_LABEL = { G: '前·左', H: '前·中', I: '前·右', J: '后·左', K: '后·中', L: '后·右' };

    // 相对行 rr 0..3（规则 629-638 配置例Ｂ：0=相手DF 1=相手AF 2=自分AF 3=自分DF）
    // 相对列 rxc 0..2（me 视角的左中右）
    var N_RR = 4, N_RXC = 3;

    // ── 小工具（全部防御式，非法输入返回 null / 空数组，绝不抛异常）──────────
    function isSeat(s) { return s === '1' || s === '2'; }
    function isSlot(sl) { return typeof sl === 'string' && Object.prototype.hasOwnProperty.call(SLOT_POS, sl); }
    function isInt(n) { return typeof n === 'number' && n % 1 === 0; }
    function inBoard(rr, rxc) { return isInt(rr) && isInt(rxc) && rr >= 0 && rr < N_RR && rxc >= 0 && rxc < N_RXC; }

    // ── 座位 ────────────────────────────────────────────────────────────────
    // 规则 626-628：相手の場は自分の場に対して点対称に配置される。
    // 只有两个对局座位；观战 's' 没有「对方座位」，返回 null（调用方自己降级）
    function foe(seat) {
      if (seat === '1') return '2';
      if (seat === '2') return '1';
      return null;
    }

    // ── 单格 → 屏幕坐标（固定坐标系：以座位 '1' 在下方 = 配置例Ｂ 的读法）────
    // x 0..2 = 屏幕左中右；y 0..3 = 屏幕上到下的四行（0=相手DF ... 3=自分DF）
    // 本函数与 me 无关，是「物理桌面」坐标；rr/rxc 是它的别名（固定系下 rr=y, rxc=x）
    function scrOf(seat, slot) {
      if (!isSeat(seat) || !isSlot(slot)) return null;
      var p = SLOT_POS[slot];
      // 与 web/app.js:71-72 slotRect() 的 colS / rowS 同源：seat!=='1' 时水平 2-col、垂直 1-row
      var x = (seat === '1') ? p[0] : (2 - p[0]);
      var y = (seat === '1') ? (2 + p[1]) : (1 - p[1]);
      return { x: x, y: y, rr: y, rxc: x };
    }

    // ── 单格 → 相对 me 的坐标（docs/19 §2.2 原文四式，照抄）────────────────
    //   x = (seat===me) ? col : 2-col
    //   y = (seat===me) ? row : 1-row
    //   rr = (seat===me) ? 2+y : y
    //   rxc = x
    function toRR(me, seat, slot) {
      if (!isSeat(me) || !isSeat(seat) || !isSlot(slot)) return null;
      var p = SLOT_POS[slot];
      var same = (seat === me);
      var x = same ? p[0] : (2 - p[0]);
      var y = same ? p[1] : (1 - p[1]);
      var rr = same ? (2 + y) : y;
      return { rr: rr, rxc: x };
    }

    // 反查：SLOT_POS 的逆映射（同一张表，不另立规则）
    function slotOf(col, row) {
      for (var i = 0; i < SLOTS.length; i++) {
        var s = SLOTS[i], p = SLOT_POS[s];
        if (p[0] === col && p[1] === row) return s;
      }
      return null;
    }

    // ── (rr,rxc) → (seat,slot) ─────────────────────────────────────────────
    // §3.1：rr 0,1 恒属敌方；rr 2,3 恒属我方。rxc 是 **me 视角** 的列，
    //        反推对方格位必须翻成 2-rxc（对方自己的 col 与 me 视角列是镜像关系）。
    function fromRR(me, rr, rxc) {
      if (!isSeat(me) || !inBoard(rr, rxc)) return null;
      var mine = (rr >= 2);
      var seat = mine ? me : foe(me);
      if (!seat) return null;
      var y = mine ? (rr - 2) : rr;          // 本半场内的行 0=AF 1=DF
      var row = mine ? y : (1 - y);          // 对方要翻回它自己的 row（§2.2 y=1-row 的逆）
      var col = mine ? rxc : (2 - rxc);      // 对方要翻回它自己的 col（§2.2 x=2-col 的逆）
      var slot = slotOf(col, row);
      return slot ? { seat: seat, slot: slot } : null;
    }

    // ── 相对坐标的便捷包装 ──────────────────────────────────────────────────
    function relOf(me, seat, slot) {
      var t = toRR(me, seat, slot);
      if (!t) return null;
      return { rr: t.rr, rxc: t.rxc, seat: seat, slot: slot };
    }

    // ── 键 ─────────────────────────────────────────────────────────────────
    function key(seat, slot) {
      if (!isSeat(seat) || !isSlot(slot)) return null;
      return seat + '|' + slot;
    }
    function parseKey(k) {
      if (typeof k !== 'string') return null;
      var i = k.indexOf('|');
      if (i < 0) return null;
      var seat = k.slice(0, i), slot = k.slice(i + 1);
      if (!isSeat(seat) || !isSlot(slot)) return null;
      return { seat: seat, slot: slot };
    }

    // ── 关系：同列 ─────────────────────────────────────────────────────────
    // 规则 640-658「ＡＤＧＪ，ＢＥＨＫ，ＣＦＩＬ はそれぞれ同列」→ 4 格（含自己），按 rr 升序
    function sameCol(me, seat, slot) {
      var t = toRR(me, seat, slot);
      if (!t) return [];
      var out = [];
      for (var rr = 0; rr < N_RR; rr++) {
        var p = fromRR(me, rr, t.rxc);
        if (p) out.push(p);
      }
      return out;
    }

    // ── 关系：同オーダー ───────────────────────────────────────────────────
    // 规则 660-673「ＡＢＣ，ＤＥＦ，ＧＨＩ，ＪＫＬ はそれぞれ同オーダー」→ 3 格（含自己），按 rxc 升序
    // 必须限同 seat：原文四行分别是 相手DF / 相手AF / 自分AF / 自分DF，一行三格同属一方
    function sameOrder(me, seat, slot) {
      var t = toRR(me, seat, slot);
      if (!t) return [];
      var out = [];
      for (var rxc = 0; rxc < N_RXC; rxc++) {
        var p = fromRR(me, t.rr, rxc);
        if (p) out.push(p);
      }
      return out;
    }

    // ── 关系：隣接 ─────────────────────────────────────────────────────────
    // 规则 684-687「フィールドの前後左右１マス」= 曼哈顿距离 1，**不含对角**
    // 规则 687 NOTES：Ｅに隣接したマスはＢＤＦＨ／ＡＣＧＩは隣接しない
    // 排序按 (rr 升序, rxc 升序) = 屏幕由上到下、左到右，与原文 ＢＤＦＨ 的写法一致
    function neighbors(me, seat, slot) {
      var t = toRR(me, seat, slot);
      if (!t) return [];
      var cand = [[t.rr - 1, t.rxc], [t.rr + 1, t.rxc], [t.rr, t.rxc - 1], [t.rr, t.rxc + 1]];
      var tmp = [];
      for (var i = 0; i < cand.length; i++) {
        if (inBoard(cand[i][0], cand[i][1])) tmp.push({ rr: cand[i][0], rxc: cand[i][1] });
      }
      tmp.sort(function (a, b) { return (a.rr - b.rr) || (a.rxc - b.rxc); });
      var out = [];
      for (var j = 0; j < tmp.length; j++) {
        var p = fromRR(me, tmp[j].rr, tmp[j].rxc);
        if (p) out.push(p);
      }
      return out;
    }

    // ── 关系：八个方向（射线，不是单格）─────────────────────────────────────
    // 规则 675-687：前後左右 + 左前/右前/左後/右後（前方から時計回りに 45/135/225/315 度）
    // 规则 678「この場合、そのフィールドは含みません」→ dir.* 不含自己
    // 从 (rr0,rxc0) 沿 (drr,drxc) 逐格外推，越界即止
    function ray(rr0, rxc0, drr, drxc) {
      var out = [], k = 1;
      while (true) {
        var rr = rr0 + drr * k, rxc = rxc0 + drxc * k;
        if (!inBoard(rr, rxc)) break;
        out.push({ rr: rr, rxc: rxc });
        k++;
      }
      return out;
    }
    function dirOf(me, seat, slot) {
      var t = toRR(me, seat, slot);
      if (!t) return null;
      var rr0 = t.rr, rxc0 = t.rxc;
      // 排序：**按距离升序**（§3.1「每项 [{seat,slot}]，按距离升序」），即 k 由近及远。
      // ⚠️ 契约 §2.5 表格把 front(K) 写成「ＢＥＨ」（由远及近）、却又把 fl(I) 写成「ＥＡ」（由近及远），
      //    两个写法互相矛盾，任何单一排序都无法同时满足；这里以 §3.1 的接口条款为准（tools/engine_check.js
      //    G-01b 也是这个口径），集合语义仍与原文 682 行完全一致（G-01 通过）。
      var specs = [
        ['front', -1, 0],   // 规则 676 前方
        ['back', 1, 0],     // 规则 676 後方
        ['left', 0, -1],    // 规则 676 左方
        ['right', 0, 1],    // 规则 676 右方
        ['fl', -1, -1],     // 规则 680 左前方（315 度）
        ['fr', -1, 1],      // 规则 680 右前方（45 度）
        ['bl', 1, -1],      // 规则 680 左後方（225 度）
        ['br', 1, 1]        // 规则 680 右後方（135 度）
      ];
      var res = {};
      for (var i = 0; i < specs.length; i++) {
        var src = ray(rr0, rxc0, specs[i][1], specs[i][2]);   // k 由 1 递增 = 距离升序
        var arr = [];
        for (var j = 0; j < src.length; j++) {
          var p = fromRR(me, src[j].rr, src[j].rxc);
          if (p) arr.push(p);
        }
        res[specs[i][0]] = arr;
      }
      return res;
    }

    function directions(me, seat, slot) {
      var d = dirOf(me, seat, slot);
      return d || { front: [], back: [], left: [], right: [], fl: [], fr: [], bl: [], br: [] };
    }

    // ── 合集（§3.1：col/order/adj **含自己**，dir.* **不含自己**）───────────
    // 非法输入返回空壳而不是 null：调用方（rules.js）直接取属性也不会炸
    function relations(me, seat, slot) {
      var t = toRR(me, seat, slot);
      if (!t) {
        return { self: null, col: [], order: [], adj: [], dir: directions(null, null, null) };
      }
      return {
        self: { seat: seat, slot: slot, rr: t.rr, rxc: t.rxc },
        col: sameCol(me, seat, slot),
        order: sameOrder(me, seat, slot),
        adj: neighbors(me, seat, slot),
        dir: directions(me, seat, slot)
      };
    }

    return {
      SLOTS: SLOTS,
      SLOT_POS: SLOT_POS,
      SLOT_LABEL: SLOT_LABEL,
      foe: foe,
      scrOf: scrOf,
      relOf: relOf,
      key: key,
      parseKey: parseKey,
      toRR: toRR,
      fromRR: fromRR,
      sameCol: sameCol,
      sameOrder: sameOrder,
      neighbors: neighbors,
      directions: directions,
      relations: relations
    };
  })();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { (g.LyceeEngine = g.LyceeEngine || {}).geom = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
