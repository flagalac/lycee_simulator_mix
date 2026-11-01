// web/engine/snapshot.js — LYCEE 规则引擎 · state → 格位视图
// 契约：docs/19-rule-engine-plan.md §3.3
// 只读：本文件**不写** state、不发 op、不碰服务端（docs/19 §1）。取数只走 state.zones[seat].field。
(function (g) {
  'use strict';
  // 跨模块取用（docs/19 §3.0 允许的兼容写法）：Node 下 require，浏览器下取已加载的 window.LyceeEngine.geom。
  // index.html 保证 geom 在自己之前引入；万一缺失，本模块所有入口返回 null（静默降级，不抛异常）。
  var G = (typeof require === 'function' && typeof module !== 'undefined')
    ? require('./geom.js')
    : (g.LyceeEngine || {}).geom;

  var api = (function () {
    var SEATS = ['1', '2'];

    function isObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

    // 角色卡判定：规则 0310「フィールドはキャラクターカードの置き場」
    // layer 缺失的旧数据按角色处理（与 web/app.js:60 isCharCard 同判据）
    function isCharCard(c) { return !!c && (c.layer === 'char' || c.layer == null); }

    // 按格位归拢。与 web/app.js:1105-1110 的 bySlot **同语义**（否则界面与引擎会各说各话）：
    //   1) slot 合法 → 进该格
    //   2) 只有 x/y 的旧数据 → 不占格（app.js 也单独当 loose 画）
    //   3) 连 x/y 都没有 → 补进第一个空格，绝不丢卡
    function groupSeat(field) {
      var bySlot = {}, loose = [];
      var list = Array.isArray(field) ? field : [];
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!isObj(c)) continue;
        if (G.SLOTS.indexOf(c.slot) >= 0) {
          (bySlot[c.slot] = bySlot[c.slot] || []).push(c);
        } else if (c.x != null) {
          loose.push(c);
        } else {
          var s = null;
          for (var j = 0; j < G.SLOTS.length; j++) {
            var k = G.SLOTS[j];
            if (!(bySlot[k] && bySlot[k].length)) { s = k; break; }
          }
          if (!s) s = G.SLOTS[0];
          (bySlot[s] = bySlot[s] || []).push(c);
        }
      }
      return bySlot;
    }

    // 单格视图。字段形状是 §3.3 契约，别加私有键（validate 与 P4 都按这个形状取值）
    function mkCell(seat, slot, list, ref) {
      var char = null, items = [], area = null, others = [];
      for (var i = 0; i < list.length; i++) {
        var c = list[i], L = c.layer;
        if (L === 'item') items.push(c);
        else if (L === 'area') { if (!area) area = c; else others.push(c); }   // 规则 698：场地上限 1 张
        else if (L === 'other') others.push(c);
        else if (!char && isCharCard(c)) char = c;
        else others.push(c);                                                    // 第 2 个角色属非法数据，不丢
      }
      // §3.3（v3.0.1 纠正）：盖伏的**真实字段是 `f`（boolean）**，`f === false` 即背面/盖伏。
      // 不能只判 `c == null` —— 自己的盖伏卡 `f:false` 但 `c` 有值；对手的才是 `f:false` + `c:null`。
      // 盖伏仍占格、仍计数（否则能往盖伏角色身上再放一张角色）。
      var hidden = !!(char && char.f === false);
      // 规则 0229 / 499-506：已行动 = 场上角色 r===1（原地旋转，卡不搬走）。
      // ⚠️ 盖伏格的行动状态对观察者不可见 → acted 恒 false，即使服务端 r 已是 1。
      var acted = !!(char && !hidden && char.r === 1);
      var t = G.toRR(ref, seat, slot) || { rr: 0, rxc: 0 };
      var all = list.slice();
      return {
        seat: seat,
        slot: slot,
        rr: t.rr,
        rxc: t.rxc,
        char: hidden ? null : char,
        items: items,
        area: area,
        others: others,
        all: all,
        empty: all.length === 0,
        // hasT 是 acted 的别名（§3.3 明确要求别再在别处判一次）
        acted: acted,
        hasT: acted
      };
    }

    function build(state, me) {
      if (!G) return null;                                  // 引擎缺文件 → 静默降级
      var zones = isObj(state) ? state.zones : null;
      var ok = !!(isObj(zones));                            // §3.3：由 state.zones 是否存在决定
      // rr/rxc 必须有观察者：观战 's' / 非法 me 用座位 '1' 作固定参考系（物理桌面坐标）
      var ref = (me === '1' || me === '2') ? me : '1';

      var cells = {};
      for (var i = 0; i < SEATS.length; i++) {
        var seat = SEATS[i];
        var group = groupSeat(ok && isObj(zones[seat]) ? zones[seat].field : []);
        for (var j = 0; j < G.SLOTS.length; j++) {
          var slot = G.SLOTS[j];
          cells[G.key(seat, slot)] = mkCell(seat, slot, group[slot] || [], ref);
        }
      }
      return { me: me, foe: G.foe(me), cells: cells, ok: ok };   // cells 恒 12 项，空格也在
    }

    return { build: build };
  })();

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { (g.LyceeEngine = g.LyceeEngine || {}).snapshot = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
