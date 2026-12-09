// web/engine/validate.js — LYCEE 规则引擎 · 校验（软辅助，block 也不阻断）
// 契约：docs/19-rule-engine-plan.md §3.4 / §1（解释器不是裁判：只提示，玩家仍可强行操作）
// 统一返回：{ ok:bool, level:'ok'|'warn'|'block', reasons:[{code,msg,rule}] }
//   rule 是规则行号字符串（rule/lycee_verture_rule_text_all.txt 的行号）；msg 用中文。
// 本文件**不重复实现几何**：只用 snapshot 的 Cell 形状 + geom 的 toRR/relations。
(function (g) {
  'use strict';
  // 跨模块取用（docs/19 §3.0）：Node 下 require('./geom.js')，浏览器下取 window.LyceeEngine.geom
  // （index.html 保证 geom 在本文件之前引入；本文件只用 geom，Cell 形状直接按 snap.cells 的字段读）
  var G = (typeof require === 'function' && typeof module !== 'undefined')
    ? require('./geom.js')
    : (g.LyceeEngine || {}).geom;

  var api = (function () {
    // 规则 629-638 配置例Ｂ 的字母表：rr*3+rxc → Ａ..Ｌ（只用于人读的说明文本，不是坐标运算）
    var REL_LABELS = 'ABCDEFGHIJKL';
    var BAD = '—';   // 引擎自身输入错误（没有对应的规则行），reason.rule 仍保证非空

    // ⚠️ ok 的唯一判据 = level 是否为 block（主控裁决，契约 §3.4）：warn 是软提示，规则上仍然允许。
    //    不要在调用点各写各的 —— 曾出现 canPlace(item→无角色) 给 ok:false+warn、canAct(盖伏) 给
    //    ok:true+warn，同一个字段两种含义，调用方无法统一处理。故 ok 一律由 level 反推，参数保留只为可读。
    function res(ok, level, reasons) { return { ok: level !== 'block', level: level, reasons: reasons || [] }; }
    function why(code, msg, rule) { return { code: code, msg: msg, rule: rule }; }
    function isObj(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }
    function isCharCard(c) { return !!c && (c.layer === 'char' || c.layer == null); }

    // ── 同名判定（2026-12-06）────────────────────────────────────────────
    // 卡池由调用方注入：Node 测试/AI 直接传 cards.json.cards；浏览器由 app.js 注入。
    // 没注入时同名检查静默跳过（引擎是软辅助，不能因为没有卡池就误伤合法操作）。
    var CARDS = null;
    var ALIAS = null;

    function setCards(cards) { CARDS = isObj(cards) ? cards : null; ALIAS = null; }

    // 采集数据里「リ-スリット」与「リースリット」混用（CH-5153C），合并这一处已知 OCR 变体。
    // 其余卡名严格按原文判定：假名/汉字/片假名各自不同
    // （规则 256-257「同名（同カード名）　記載が同一であれば、同名と判定します」）。
    function normName(s) {
      if (typeof s !== 'string') return '';
      return s === 'リ-スリット・ノエル' ? 'リースリット・ノエル' : s;
    }

    function buildAlias() {
      var parent = {};
      function find(x) {
        if (parent[x] === undefined) parent[x] = x;
        while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
        return x;
      }
      function union(a, b) {
        if (!a || !b || a === b) return;
        var ra = find(a), rb = find(b);
        if (ra !== rb) parent[rb] = ra;
      }
      var ids = Object.keys(CARDS || {});
      for (var i = 0; i < ids.length; i++) {
        var c = CARDS[ids[i]] || {};
        if (c.n) union(normName(c.n), normName(c.n));
        // 旧版コンバージョン：在场期间与构成角色视为同姓同名（docs/08 §6.3-3）。
        var m = String(c.eff || '').match(/コンバージョン\s*([^\s\[\]]+)/);
        if (m) union(normName(c.n), normName(m[1]));
      }
      union('リ-スリット・ノエル', 'リースリット・ノエル');
      return parent;
    }

    function nameKey(cid) {
      if (!cid || !CARDS) return null;
      var c = CARDS[cid];
      if (!c || !c.n) return null;
      if (!ALIAS) ALIAS = buildAlias();
      var n = normName(c.n);
      var k = n;
      while (ALIAS[k] !== undefined && ALIAS[k] !== k) k = ALIAS[k];
      return k;
    }

    function sameName(a, b) {
      var ka = nameKey(a), kb = nameKey(b);
      return !!ka && !!kb && ka === kb;
    }

    // 取格：快照缺失 / 键不存在一律 block + 说明，不抛异常
    function cellOf(snap, key) {
      if (!isObj(snap) || !isObj(snap.cells)) return { err: why('E_SNAP', '快照不可用，无法判定', BAD) };
      var cell = snap.cells[key];
      if (!isObj(cell)) return { err: why('E_CELL', '格位不存在：' + String(key), BAD) };
      return { cell: cell };
    }

    // 占位判定：盖伏的角色 char 为 null，但它**仍然占格**（§3.3），所以还要扫 all
    function charObj(cell) {
      if (cell.char) return cell.char;
      for (var i = 0; i < (cell.all || []).length; i++) {
        if (isCharCard(cell.all[i])) return cell.all[i];
      }
      return null;
    }
    // 盖伏判据（§3.3 v3.0.1）：真实字段是 `f`（boolean），`f === false` = 背面/盖伏。
    // 不要判 `c == null`：自己的盖伏卡 `f:false` 但 `c` 有值（hideCard 只置空对手那份）。
    function isHidden(cell) {
      var c = charObj(cell);
      return !!(c && c.f === false);
    }

    // ── 放置 ───────────────────────────────────────────────────────────────
    function canPlace(snap, key, layer, cid) {
      var r = cellOf(snap, key);
      if (r.err) return res(false, 'block', [r.err]);
      var cell = r.cell;

      if (layer === 'char') {
        // 规则 698「フィールド１つには、キャラクターカード１枚と…」→ 角色上限 1
        if (charObj(cell)) return res(false, 'block', [why('CHAR_LIMIT', '该格已有角色，场地 1 格只能放 1 张角色', '规则 698')]);
        // 规则 1406「自分の場に同名のキャラクターカードが登場していないキャラクターカード」：
    // 己方场不得已有同名角色，**不同编号但同卡名仍算同名**（判定依据是卡名文字列，
    // 见规则 256-257；角色卡的「同名」＝ サブネーム与キャラクター名两者都一致，见 262）。
    // ⚠️ 2026-12-09 更正引用：原先这里写「（0211）」，但 0211 是**卡名字段定义**
    //    （「■カード：共通項目：カード名」+ 上限 128 字），并不规定同名禁令 —— 引错了。
    //    真正的禁令是 1406；「按卡名不按卡号」的依据是 256-257 / 262。
        // コンバージョン角色与其构成角色在场期间也视为同名（docs/08 §6.3-3）。
        var nk = nameKey(cid);
        if (nk && isObj(snap) && isObj(snap.cells)) {
          for (var k in snap.cells) {
            if (!Object.prototype.hasOwnProperty.call(snap.cells, k) || k === key) continue;
            var other = snap.cells[k];
            if (!isObj(other) || String(other.seat) !== String(cell.seat)) continue;
            var oc = charObj(other);
            var ocid = oc && (oc.c || oc.cid);   // 真实 state 用 c；engine_check 的夹具用 cid
            if (ocid && nameKey(ocid) === nk) {
              return res(false, 'block', [why('SAME_NAME', '己方场上已有同名角色，不能再次登场', '规则 1406')]);
            }
          }
        }
        return res(true, 'ok', []);
      }
      if (layer === 'item') {
        // 规则 519-522（0240）道具上限：1 角色 1 张道具
        if ((cell.items || []).length >= 1) return res(false, 'block', [why('ITEM_LIMIT', '该格已有道具，1 个角色只能装备 1 张道具', '规则 519-522')]);
        // 规则 519-522：道具必须给角色 —— 空格放道具只是 warn（可能先放道具后放角色）
        if (!charObj(cell)) return res(false, 'warn', [why('NO_HOST', '该格没有角色，道具必须装备于角色', '规则 519-522')]);
        return res(true, 'ok', []);
      }
      if (layer === 'area') {
        // 规则 596 / 698：场地卡 1 张（且不占角色位，规则 596 明说没角色也能处理）
        if (cell.area) return res(false, 'block', [why('AREA_LIMIT', '该格已有场地卡，场地卡 1 格 1 张', '规则 596')]);
        return res(true, 'ok', []);
      }
      if (layer === 'other') return res(true, 'ok', []);   // 未分类层：无规则上限，放行
      return res(false, 'block', [why('E_LAYER', '未知层级：' + String(layer), BAD)]);
    }

    // ── 行动 / [T] ────────────────────────────────────────────────────────
    // 规则 1282-1296：支付 [T] = 把该角色转成「已行动」；规则 1289：已行动的角色不能被指定
    function canAct(snap, key) {
      var r = cellOf(snap, key);
      if (r.err) return res(false, 'block', [r.err]);
      var cell = r.cell;
      if (isHidden(cell)) return res(true, 'warn', [why('HIDDEN', '盖伏，无法判定', '规则 694-695')]);
      var c = charObj(cell);
      if (!c) return res(false, 'block', [why('NO_CHAR', '该格没有角色，无法行动', '规则 698-701')]);
      if (c.r === 1) return res(false, 'block', [why('ALREADY_ACTED', '该角色已行动（行動済み），本回合不能再行动', '规则 1289')]);
      return res(true, 'ok', []);
    }

    function canT(snap, key) {
      var r = cellOf(snap, key);
      if (r.err) return res(false, 'block', [r.err]);
      var cell = r.cell;
      if (isHidden(cell)) return res(true, 'warn', [why('HIDDEN', '盖伏，无法判定', '规则 694-695')]);
      var c = charObj(cell);
      if (!c) return res(false, 'block', [why('NO_CHAR', '该格没有角色，[T] 无可指定的角色', '规则 1282-1296')]);
      if (c.r === 1) return res(false, 'block', [why('ALREADY_ACTED', '已行动的角色不能被指定为 [T] 的支付', '规则 1289')]);
      return res(true, 'ok', []);
    }

    // ── 人读的几何说明 ─────────────────────────────────────────────────────
    // geom 由调用方传入（契约签名 explainRelations(geom, me, seat, slot)），缺省用本模块的 G
    // ⚠️ 字母用**固定屏幕坐标系**（gm.scrOf，等价 me='1' 的读法），不能用 toRR(me,...)：
    //    配置例Ｂ 的字母表钉在物理桌面上，若按 me 视角的 rr/rxc 取字母，me='2' 时会整体错位。
    function labelOf(gm, p) {
      var t = gm.scrOf(p.seat, p.slot);        // 复用 geom，不自己算坐标
      if (!t) return '';
      return REL_LABELS.charAt(t.y * 3 + t.x);
    }
    function names(gm, list) {
      var out = [];
      for (var i = 0; i < (list || []).length; i++) {
        var s = labelOf(gm, list[i]);
        if (s) out.push(s);
      }
      return out.join(' ');
    }

    function explainRelations(geom, me, seat, slot) {
      var gm = (geom && typeof geom.relations === 'function') ? geom : G;
      if (!gm || typeof gm.relations !== 'function') return { lines: [] };
      var rel = gm.relations(me, seat, slot);
      if (!rel || !rel.self) return { lines: [] };
      return {
        lines: [
          '同列（规则 640-658）：' + names(gm, rel.col),
          '同オーダー（规则 660-673）：' + names(gm, rel.order),
          '隣接（规则 684-687）：' + names(gm, rel.adj)
        ]
      };
    }

    return {
      setCards: setCards,
      nameKey: nameKey,
      sameName: sameName,
      canPlace: canPlace,
      canAct: canAct,
      canT: canT,
      explainRelations: explainRelations
    };
  })();

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { (g.LyceeEngine = g.LyceeEngine || {}).validate = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
