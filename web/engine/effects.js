/* web/engine/effects.js —— 卡面文本解析（纯字符串，零 DOM、零 IO）
 * 契约见 docs/19-rule-engine-plan.md §3.0 / §3.2
 * 全部正则预编译在模块顶层常量，parse() 内不复建 RegExp。
 */
(function (g) {
  'use strict';
  var api = (function () {

    /* ---- 预编译正则（顶层常量，勿移入 parse） ---- */
    var RE_T        = /\[T\]/;
    var RE_DECLARE  = /宣言/;

    // 关系：col / adj 直判
    var RE_COL      = /同列/;
    var RE_ADJ      = /隣接/;

    // ⚠ order 只能用「同オーダー」白名单：
    //   /オーダー(?!ステップ|チェンジ)/ 实测命中 88 张，多出的 37 张是
    //   「オーダー１つ」（指战场区域）、「チームオーダー」「トリコロールオーダー」
    //   「オーダー・ステップ」等专名，与「同オーダー」关系无关。
    //   /同オーダー/ 精确命中 51 张，与契约锚点一致。
    var RE_ORDER    = /同オーダー/;

    // 每回合/每局一次（原文用全角数字，半角也兼容）
    var RE_ONCE_TURN = /[１1]ターンに[１1]回/;
    var RE_ONCE_GAME = /[１1]ゲームに[１1]回/;

    // 位置指定原文片段，如 [○－○／○－○] / [●○●/○●○] / [○○○／－○－]
    // 本轮只提取原文，不解释语义（契约 §6）
    var RE_POS      = /\[[○●－／\/\s]+\]/g;
    var RE_POS_MARK = /[○●－]/;   // 排除纯空白的 [+]

    /* ---- keys 固定 8 个 tag，顺序即输出顺序 ---- */
    var KEY_DEFS = [
      ['acted',   /行動済み/],
      ['unacted', /未行動/],
      ['empty',   /空き/],
      ['turnEnd', /ターン終了時/],
      ['damage',  /ダメージ/],
      ['draw',    /ドロー/],
      ['remove',  /取り除く/],
      ['discard', /破棄/]
    ];

    var TYPES = { CH: 1, EV: 1, AR: 1, IT: 1 };

    function isObj(v) { return v !== null && typeof v === 'object'; }

    function safeText(v) { return typeof v === 'string' ? v : ''; }

    /* 安全默认值：每次新建，调用方可随意改，不与任何缓存共享 */
    function blank() {
      return {
        cid: null,
        type: '?',
        text: '',
        needsT: false,
        needsDeclare: false,
        costIcons: [],
        rels: { col: false, adj: false, order: false },
        keys: [],
        once: { turn: false, game: false },
        posSpecs: []
      };
    }

    function parse(card) {
      var out = blank();
      if (!isObj(card)) return out;

      var cid = card.__cid;
      if (cid !== undefined && cid !== null && cid !== '') out.cid = cid;

      var t = card.t;
      if (typeof t === 'string' && TYPES[t] === 1) out.type = t;

      if (Array.isArray(card.cost)) out.costIcons = card.cost.slice();

      var text = safeText(card.eff);
      out.text = text;
      if (!text) return out;      // 无效果：其余字段保持默认

      out.needsT = RE_T.test(text);
      out.needsDeclare = RE_DECLARE.test(text);

      out.rels.col = RE_COL.test(text);
      out.rels.adj = RE_ADJ.test(text);
      out.rels.order = RE_ORDER.test(text);

      out.once.turn = RE_ONCE_TURN.test(text);
      out.once.game = RE_ONCE_GAME.test(text);

      var i;
      for (i = 0; i < KEY_DEFS.length; i++) {
        if (KEY_DEFS[i][1].test(text)) out.keys.push(KEY_DEFS[i][0]);
      }

      // match + /g 每次重置 lastIndex，可安全复用顶层正则
      var pm = text.match(RE_POS);
      if (pm) {
        for (i = 0; i < pm.length; i++) {
          if (RE_POS_MARK.test(pm[i])) out.posSpecs.push(pm[i]);
        }
      }

      return out;
    }

    function relationsOf(card) {
      return parse(card).rels;
    }

    return { parse: parse, relationsOf: relationsOf };
  })();

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { (g.LyceeEngine = g.LyceeEngine || {}).effects = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
