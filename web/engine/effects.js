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
    // posSpecs 仍只存原文片段，不解释语义（契约 §6 / E-01 依赖）。
    var RE_POS      = /\[[○●－／\/\s]+\]/g;
    var RE_POS_MARK = /[○●－]/;   // 排除纯空白的 [+]

    // 位置记法「结构化解析」专用：全部顶层预编译，parse()/parsePosSpec() 内不复建 RegExp。
    // 白名单只含 ○ ● － ／ / 与空白；[ ] 仅作片段定界符先剥除，残留即判未知字符。
    var RE_POS_TRIM    = /^\s+|\s+$/g;
    var RE_POS_ALLOWED = /^[○●－／\/\s]+$/;
    var RE_POS_ROW_SEP = /[／\/]/;      // 行分隔符：全角 ／ 或半角 /
    var RE_POS_WS      = /\s/g;         // 排版空白，剔除（不占格）
    var RE_POS_MARKS   = /^[○●－]+$/;   // 每行去空白后只允许三种标记

    // 语义层命名常量（Master 2026-11-06 裁决）：左段 = 前列、右段 = 后列；每段 3 格
    var BAND_NAMES = ['front', 'back'];
    var COL_NAMES  = ['left', 'center', 'right'];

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
        posSpecs: [],
        posGrids: []
      };
    }

    /* 语义裁决：Master 2026-11-06 裁决结构（／分前后列 × 左中右）；
     * Master 2026-11-07 裁决「官方记法不统一」这一关键事实（契约 v4）。
     * ⚠️ 仍待确认：「哪一方的场地」—— 它只影响 band/col 的语义与「能否映射 A~L 字母」，
     *    不影响下面的「能出 / 不能出」判定，故与 v4 实施互不阻塞。
     * （规则书全文原无该图形记法定义：658/673 指列 / オーダー基准，且以「効果の使用者」为基准；
     *   416 行「○－無限大」是数学符号。官方卡面 CH-3229 实印为「登場場所」＝这张卡能站哪几格。）
     * 读法：以 ／ 或 / 分两段 → 左段 = 前列(front)，右段 = 后列(back)；
     * 每段第 0/1/2 字符 = 左列(left) / 中列(center) / 右列(right)。
     *
     * 能出 / 不能出（契约 v4）：官方在同一套记法里用了**不统一**的符号约定 ——
     *   [○－○／○－○]（CH-3229）、[○○○／－○－]（CH-3228/K/B）：○ = 能出、－ = 不能出
     *   [●○●/○●○]（CH-4626）：● = 能出、○ = 不能出
     *   → **不能**全局固定「● 恒能出」（那会让 CH-3229 / CH-3228 系得出「0 格能出」）。
     *     判定规则（覆盖全库 5 张卡 / 3 种片段）：
     *       `－` 恒不能出；
     *       片段含 `●` → `●` 能出、`○` 不能出；
     *       片段不含 `●` → `○` 能出。
     * unknown 恒空（无未定义标记）。
     * bands 仅在 2 段 × 3 列时 = ['front','back']；其它合法形状 bands=[]，
     * 三组数组的 band/col 填 null、r/c 照填（不臆造列位）。
     * 全库 9728 卡仅 5 张 / 3 种片段，均为 2 段 × 3 列。
     * validCount / invalidCount 是纯语法计数（○ 与 ● 合计 / － 的个数），与「可否出场」无关，
     * 不改名、不改口径；语义一律看 placeable / forbidden。
     * 边界：不映射 A~L 字母、不点亮桌面格子、不做任何规则判定、不输出 seat/slot。
     * 非法输入（null / 非字符串 / 空串 / 行列数不等 / 无有效标记 / 未知字符）
     * 一律返回 ok:false 的安全默认值，绝不抛异常；三个语义数组保持为空。
     */
    function parsePosSpec(raw) {
      var res = {
        raw: typeof raw === 'string' ? raw : '',
        ok: false,
        nRows: 0, nCols: 0,
        rows: [], cells: [],
        validCount: 0, invalidCount: 0,
        bands: [], placeable: [], forbidden: [], unknown: []
      };
      if (typeof raw !== 'string' || raw.length === 0) return res;

      var s = raw.replace(RE_POS_TRIM, '');
      if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') s = s.slice(1, -1);
      if (!s || !RE_POS_ALLOWED.test(s)) return res;   // 空内容 / 含未知字符

      var parts = s.split(RE_POS_ROW_SEP);
      var rows = [], colCount = -1, i, j, line, rowChars;
      for (i = 0; i < parts.length; i++) {
        line = parts[i].replace(RE_POS_WS, '');
        if (!RE_POS_MARKS.test(line)) return res;      // 空行 / 残留未知字符
        rowChars = line.split('');
        if (colCount === -1) colCount = rowChars.length;
        else if (rowChars.length !== colCount) return res;   // 行数列数不等
        rows.push(rowChars);
      }
      if (colCount <= 0) return res;                  // 无列

      var cells = [], validCount = 0, invalidCount = 0, mark;
      for (i = 0; i < rows.length; i++) {
        for (j = 0; j < rows[i].length; j++) {
          mark = rows[i][j];
          cells.push({ r: i, c: j, mark: mark });   // ⚠️ 待确认：mark 保留原字符以区分 ○ 与 －
          // 纯语法计数，与「可否出场」无关；语义一律看 placeable / forbidden（口径 v1 起不变）
          if (mark === '○' || mark === '●') validCount++;
          else if (mark === '－') invalidCount++;
        }
      }
      if (validCount === 0) return res;               // 无有效标记

      res.ok = true;
      res.nRows = rows.length;
      res.nCols = colCount;
      res.rows = rows;
      res.cells = cells;
      res.validCount = validCount;
      res.invalidCount = invalidCount;

      // 语义层（契约 v4 · Master 2026-11-07 裁决）：官方记法**不统一** —— 不能全局固定「● 恒能出」。
      //   `－` 恒不能出；片段含 `●` → `●` 能出、`○` 不能出；片段不含 `●` → `○` 能出。
      // 仅「2 段 × 3 列」给 band=front/back、col=left/center/right；其它合法形状 bands 为空，
      // 三组数组的 band/col 填 null、r/c 照填。cells 保持 v1 原样（未追加 band/col）。
      var isGrid23 = (res.nRows === 2 && res.nCols === 3);
      if (isGrid23) res.bands = BAND_NAMES.slice();
      var hasFilled = false, hr, hc;
      for (hr = 0; hr < rows.length && !hasFilled; hr++) {
        for (hc = 0; hc < rows[hr].length; hc++) {
          if (rows[hr][hc] === '●') { hasFilled = true; break; }
        }
      }
      var placeable = [], forbidden = [], unknown = [], item, r, c, mk;
      for (r = 0; r < rows.length; r++) {
        for (c = 0; c < rows[r].length; c++) {
          mk = rows[r][c];
          item = {
            band: isGrid23 ? BAND_NAMES[r] : null,
            col:  isGrid23 ? COL_NAMES[c] : null,
            r: r, c: c
          };
          if (mk === '－') forbidden.push(item);
          else if (mk === '●') { if (hasFilled) placeable.push(item); else forbidden.push(item); }
          else if (mk === '○') { if (hasFilled) forbidden.push(item); else placeable.push(item); }
          // 白名单已挡住其它字符，unknown 保持为空数组
        }
      }
      res.placeable = placeable;
      res.forbidden = forbidden;
      res.unknown = unknown;
      return res;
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
          if (RE_POS_MARK.test(pm[i])) {
            out.posSpecs.push(pm[i]);
            out.posGrids.push(parsePosSpec(pm[i]));   // 与 posSpecs 等长同序
          }
        }
      }

      return out;
    }

    function relationsOf(card) {
      return parse(card).rels;
    }

    return { parse: parse, relationsOf: relationsOf, parsePosSpec: parsePosSpec };
  })();

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { (g.LyceeEngine = g.LyceeEngine || {}).effects = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
