#!/usr/bin/env node
/* 特殊能力结构化标注工具（B 路线）
 *
 * ⚠️ 本文件由 gemini-web 通道生成，主控（DSH）做了三处必要修正才可用：
 *   ① **`cards.json` 顶层是 {ver, attr, cards}**，原版直接遍历顶层 → 抽出 0 条。已改为 `$data['cards']`。
 *   ② **模块风格统一为 CommonJS**：项目其它 tools 全是 `require`，ESM 会触发
 *      `MODULE_TYPELESS_PACKAGE_JSON` 警告并重解析。
 *   ③ **模板命中率过低**（原版 4/12044 = 0.03%）：它的正则只认「自分はカードをN枚引く。」这类
 *      教科书句式，而真实卡面写法极其多样。已改为**优先复用 `ast.php` 的成熟解析结果**
 *      （服务端实测已能完整解析 18.4%），模板只作为 ast 解析不出时的补充。
 *
 * 设计原则（沿用项目「不猜」纪律）：
 *   status=candidate 只是**候选**，不等于可执行。引擎只认 status==='verified' && auto_resolvable===true。
 *   人工审核过的条目靠 raw_text 指纹保护，文本变了会自动降级回 candidate（防数据漂移）。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT, 'data', 'ability_annotations.json');
const REVIEW_FILE = path.join(ROOT, 'data', 'ability_annotations_review.json');
const LLM_FILE = path.join(ROOT, 'data', 'ability_annotations_llm.json');
const BATCH_DIR = path.join(ROOT, 'data', 'annotation_batches');

/* raw_text 的稳定指纹（前 16 位）。
   为什么用哈希而不是原文当键：原文含换行/半角全角数字，手写 JSON 极易打错一个字符就失配。
   哈希对「文本完全一致」敏感、对「JSON 排版」免疫。 */
function textHash(s, role = null, cardType = null) {
  const payload = ((cardType === 'IT' || cardType === 'AR') && role)
    ? `${String(s)}\0${role}`
    : String(s);
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

// 从卡牌 ID 前缀推断卡牌类型：'CH'|'EV'|'IT'|'AR'，默认回退 'CH'
function inferCardType(cid) {
  const s = String(cid ?? '').trim().toUpperCase();
  const m = s.match(/^(CH|EV|IT|AR)(?:[-_0-9]|$)/);
  if (m) return m[1];
  if (s.startsWith('EV')) return 'EV';
  if (s.startsWith('IT')) return 'IT';
  if (s.startsWith('AR')) return 'AR';
  if (s.startsWith('CH')) return 'CH';
  return 'CH';
}

// 读人工审核表：{ rules: { <id>: { hash, decision, expect?, sample, reason } } }
// 返回 hash -> rule 的索引，便于 O(1) 查。
function loadReview() {
  if (!fs.existsSync(REVIEW_FILE)) return new Map();
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(REVIEW_FILE, 'utf8')); } catch (e) { return new Map(); }
  const map = new Map();
  for (const [id, r] of Object.entries((raw && raw.rules) || {})) {
    if (!r || typeof r.hash !== 'string' || r.hash === 'PLACEHOLDER') continue;
    map.set(r.hash, { id, ...r });
  }
  return map;
}

// 效果数组的「语义比较」：只比 op / n / from / who 这四个已确定的字段，
// 忽略字段顺序与 undefined。ast 以后多出别的字段不该让审核失效。
function effectsKey(list) {
  if (!Array.isArray(list)) return '';
  return list.map(e => JSON.stringify([
    String(e.op ?? ''), e.n ?? null, e.from ?? null, e.who ?? null])
  ).join('|');
}

/* P7h：`seq` / 单步 AST 记录没有 `effects` 字段（效果在 ast.steps 里）。
   审核比对若只读 `effects`，seq 的 expect 会恒等于空串 → 「验证」变成无校验信任。
   这里把 AST 的步骤摊平成与 effects 同形的 op 列表，供 effectsKey 比对。
   ⚠️ 只摊平 draw/discard/trash/rest/wakeup；含 trigger/choice 等复杂节点时返回空
   （空 = 不比对 → 审核表应写 manual，不许 verified）。 */
function astEffectOps(res) {
  const eff = Array.isArray(res.effects) ? res.effects : [];
  if (eff.length) return eff;
  const ast = (res.ast && typeof res.ast === 'object') ? res.ast : {};
  const flat = (st) => {
    if (!st || typeof st !== 'object') return null;
    const t = String(st.type ?? '');
    if (!['draw', 'discard', 'trash', 'rest', 'wakeup'].includes(t)) return null;
    return { op: t, n: st.n ?? null, from: st.from ?? null, who: st.who ?? null };
  };
  if (ast.type === 'seq' && Array.isArray(ast.steps)) {
    const out = [];
    for (const st of ast.steps) {
      const one = flat(st);
      if (one === null) return [];
      out.push(one);
    }
    return out;
  }
  const one = flat(ast);
  return one ? [one] : [];
}

// 1. 通过 PHP 直接调用生产环境的 lycee_card_abilities($cid)，保证拆分边界零偏差
function extractAbilitiesFromPhp() {
  const phpCode = `
    require_once '${ROOT.replace(/\\/g, '/')}/server/rules/abilities.php';
    require_once '${ROOT.replace(/\\/g, '/')}/server/rules/ast.php';
    require_once '${ROOT.replace(/\\/g, '/')}/server/rules/effects.php';
    $data = json_decode(file_get_contents('${ROOT.replace(/\\/g, '/')}/web/cards.json'), true);
    // ⚠️ cards.json 顶层是 {ver, attr, cards:{...}}，必须取 $data['cards']。
    //    直接遍历顶层只会拿到 ver/attr/cards 三个键，$card['eff'] 全是空 → 抽出 0 条（实测踩到）。
    $cards = $data['cards'] ?? [];
    $out = [];
    foreach ($cards as $cid => $card) {
      if (empty($card['eff'])) continue;
      $abs = lycee_card_abilities($cid);
      foreach ($abs as $idx => $ab) {
        $text = trim($ab['text'] ?? '');
        if ($text === '') continue;
        // ★ 关键：直接复用生产解析器 ast.php 的结果当候选。
        //   它已能完整解析 18.4%（2216 条），远超本地正则模板（实测只有 4 条）。
        //   标记为 candidate 而不是 verified —— 候选仍需人工确认才能执行。
        $ast = lycee_ast_parse_text($text);
        $brief = $ast;
        unset($brief['raw']);
        $out[] = [
          'cid' => (string)$cid,
          'ability_index' => $idx,
          'ability_name' => $ab['name'] ?? null,
          'cost' => $ab['cost'] ?? null,
          'raw_text' => $text,
          'ast' => $brief
        ];
      }
    }
    echo json_encode($out, JSON_UNESCAPED_UNICODE);
  `;
  const raw = execFileSync('php', ['-r', phpCode], { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(raw.toString('utf8'));
}

// 2. 高置信度正则模板规则（宁漏勿错，凡含选择/条件/不确定性一律标为 candidate + manual_only）
const TEMPLATES = [
  {
    name: 'trigger_enter_draw',
    re: /^(?:このキャラが登場した時、)?自分はカードを(\d+)枚引く。$/,
    build: (m, raw) => ({
      auto_resolvable: true,
      unresolvable_reason: null,
      trigger: { timing: raw.startsWith('このキャラが登場した時') ? 'on_enter' : 'activated', condition: { type: 'none', params: {} } },
      effects: [{ op: 'draw', target: { owner: 'self', zone: 'deck', filter: 'any', selection: 'fixed', count: Number(m[1]) }, params: {} }]
    })
  },
  {
    name: 'self_wakeup',
    re: /^(?:このキャラが登場した時、)?このキャラを未行動にする。$/,
    build: (_, raw) => ({
      auto_resolvable: true,
      unresolvable_reason: null,
      trigger: { timing: raw.startsWith('このキャラが登場した時') ? 'on_enter' : 'activated', condition: { type: 'none', params: {} } },
      effects: [{ op: 'wakeup', target: { owner: 'self', zone: 'field', filter: 'self_card', selection: 'fixed', count: 1 }, params: {} }]
    })
  },
  {
    name: 'self_rest',
    re: /^(?:このキャラが登場した時、)?このキャラを行動済みにする。$/,
    build: (_, raw) => ({
      auto_resolvable: true,
      unresolvable_reason: null,
      trigger: { timing: raw.startsWith('このキャラが登場した時') ? 'on_enter' : 'activated', condition: { type: 'none', params: {} } },
      effects: [{ op: 'rest', target: { owner: 'self', zone: 'field', filter: 'self_card', selection: 'fixed', count: 1 }, params: {} }]
    })
  },
  {
    name: 'self_trash',
    re: /^このキャラを破棄する。$/,
    build: () => ({
      auto_resolvable: true,
      unresolvable_reason: null,
      trigger: { timing: 'activated', condition: { type: 'none', params: {} } },
      effects: [{ op: 'trash', target: { owner: 'self', zone: 'field', filter: 'self_card', selection: 'fixed', count: 1 }, params: {} }]
    })
  },
  {
    name: 'choice_target_detect',
    re: /(1体|1枚|2体|2枚)を(?:指定|選ぶ|選び)/,
    build: () => ({
      auto_resolvable: false,
      unresolvable_reason: 'player_choice_target',
      trigger: { timing: null, condition: { type: 'none', params: {} } },
      effects: []
    })
  }
];

const AUTO_OPS = new Set(['draw', 'discard', 'rest', 'wakeup', 'trash']);

const OLD_ONLY_NAMES = [
  // 长名优先（detectAbilityKeyword 用 includes，短名会吃掉长名）
  'タックス・ウェイクアップ', 'タックスウェイクアップ', 'タックストラッシュ',
  'タックス・トラッシュ',
  'デッキ・ボーナス', 'デッキ・ボ-ナス',
  'サイドステップ', 'オーダーステップ',
  'ボーナス', 'ボ-ナス',   // ボ-ナス = OCR 半角连字符变体（reviewer 实证）
  'ペナルティ', 'ダッシュ',
  'アグレッシブ', 'アタッカー', 'ディフェンダー',
  'ステップ', 'エスケープ', 'オーダーチェンジ', 'ジャンプ', '創作'
];

/* 分型真源是 ability_name，不是 raw_text（raw_text 多为「相手のデッキを1枚破棄する」这类无型文本）。
   映射依据：docs/37:1144-1252（旧使用型）/ docs/37:1270-1295（旧常時型瞬间处理）/ docs/08:104-124（LO 5 型）。
   P6 reviewer 实证 CH-2510/2762/0004/3623 等 20 条因缺此表被误落 continuous。 */
const NAME_TO_SRCTYPE = {
  'ステップ': '使用型', 'サイドステップ': '使用型', 'オーダーステップ': '使用型',
  'オーダーチェンジ': '宣言型', 'ジャンプ': '使用型', 'エスケープ': '使用型',
  '創作': '使用型',                       // [T] 代价能力，走起动（ast_rules.json:31）
  'サポーター': 'コスト型', 'コンバート': '宣言型',
  /* P7e 主控自审：`ブースト` 是「满足条件时追加支付使用代偿」的**コスト型**能力
     （例「相手キャラが４体以上の場合、[花][花]を支払う」），docs/39 §2 规定コスト型→activation。
     旧版没这条映射 → 344 条全落 continuous（continuous 抽样 20 条里 10 条是这个，
     占该桶样本 50%）。`アクアブースト` 经 srcTypeFromName 的 includes 一并命中。 */
  'ブースト': 'コスト型',
  'タックス・トラッシュ': '常時型', 'タックストラッシュ': '常時型',
  'タックス・ウェイクアップ': '常時型', 'タックスウェイクアップ': '常時型',
  'ボーナス': '常時型', 'ボ-ナス': '常時型',
  'デッキ・ボーナス': '常時型', 'デッキ・ボ-ナス': '常時型',
  'ペナルティ': '常時型', 'ダッシュ': '常時型',
  'アグレッシブ': '常時型', 'アタッカー': '常時型', 'ディフェンダー': '常時型',
  'リカバリー': '誘発型', 'ターンリカバリー': '誘発型', 'チャージ': '誘発型',
  'ガッツ': '誘発型', 'プリンシパル': '誘発型',
  'エンゲージ': '特殊型', 'アシスト': '特殊型', 'サプライズ': '特殊型'
};
function srcTypeFromName(abilityName) {
  // P7g：OCR 半角中点变体（`タックス･トラッシュ`）归一成 `・`，否则名称映射整条失效。
  const n = String(abilityName || '').trim().replace(/[･·]/g, '・');
  if (!n) return null;
  if (NAME_TO_SRCTYPE[n]) return NAME_TO_SRCTYPE[n];
  for (const [k, v] of Object.entries(NAME_TO_SRCTYPE)) if (n.includes(k)) return v;
  return null;
}

/* P7 修：raw_text 兜底查分型时，**只认「整行就是一个能力名」的情况**。
   旧实现对全文做 includes 匹配 → 「このキャラはターン終了時まで[ダッシュ]を得る」这类
   **被授予**的能力名会被当成该能力自己的分型（src=常時型）→ 桶判错、落入 continuous 兜底。
   实测误判样本：CH-2878A#2 お説教モード / CH-0810A#0 / CH-4624#2 / CH-1595#1 /
                 CH-0925#0 抑止役 / CH-1373A#0 寶藏院流槍術 等。
   收紧后的行首判定仍覆盖 P6 需要的复合脏记录（「[タックス・トラッシュ」独占一行）。 */
function srcTypeFromRawText(rawText) {
  const lines = String(rawText || '').split('\n').map(s => s.trim()).filter(Boolean);
  for (const line of lines) {
    // 整行 = 可选左括号 + 能力名 + 可选右括号（后面不能有别的内容）
    const m = line.match(/^\[?([^\[\]【】()（）:：\s、。]{1,24})\]?$/);
    if (!m) continue;
    const t = srcTypeFromName(m[1]);
    if (t) return t;
  }
  return null;
}

const LO_ONLY_NAMES = [
  'ターンリカバリー',
  'リカバリー',
  'チャージ',
  'ガッツ',
  'エンゲージ',
  'アシスト',
  'プリンシパル',
  'サプライズ',
  'コンバート',
  'オーダーチェンジ',
  'サポーター'
];

function extractSrcType(rawText) {
  const m = String(rawText).match(/^[\[［【(（]?(使用型|常時型|宣言型|誘発型|特殊型|コスト型)[\]］】)）：:\s]*/);
  if (m) return m[1];
  const anyM = String(rawText).match(/(使用型|常時型|宣言型|誘発型|特殊型|コスト型)/);
  return anyM ? anyM[1] : 'unknown';
}

/* P7 修：keyword 判定**只认「能力自身是这个名字」**，不认「文本里提到过这个名字」。
   旧实现对全文做 includes → 「…[ボーナス:…]を得る。」「…[ペナルティ]を得る。」这类
   **被授予**的能力名被当成该能力自己的类型 → era=old + keyword=ボーナス →
   连带 timing 写成 on_bonus、桶被 hasInstantKw 翻成 trigger（审核代理实测 13 条误判）。
   判定口径与 srcTypeFromRawText 一致：**整行就是一个能力名**才算。 */
function detectAbilityKeyword(rawText, abilityName) {
  // P7g：与 srcTypeFromName 同一份归一化（半角中点 `･` / `·` → `・`），否则
  // `タックス･トラッシュ` 这种 OCR 变体会绕过 keyword 判定 → era/timing 全错。
  const norm = (s) => String(s || '').replace(/[･·]/g, '・');
  const n = norm(abilityName).trim();
  if (n) {
    for (const k of OLD_ONLY_NAMES) if (n === k || n.includes(k)) return { era: 'old', keyword: k };
    for (const k of LO_ONLY_NAMES) if (n === k || n.includes(k)) return { era: 'lo', keyword: k };
  }
  // raw_text 兜底：整行独占的能力名（复合脏记录「[タックス・トラッシュ」独占一行）
  const lines = String(rawText || '').split('\n').map(s => norm(s).trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^\[?([^\[\]【】()（）:：\s、。]{1,24})\]?$/);
    if (!m) continue;
    for (const k of OLD_ONLY_NAMES) if (m[1] === k || m[1].includes(k)) return { era: 'old', keyword: k };
    for (const k of LO_ONLY_NAMES) if (m[1] === k || m[1].includes(k)) return { era: 'lo', keyword: k };
  }
  return { era: 'ambiguous', keyword: null };
}

/* ── P7：文本信号判定（continuous 兜底桶的根因修复）───────────────────────
   实测（P7b）：continuous 桶 7000 条里只有 122 条（1.7%）真的是「持续生效」，
   其余全是**兜底**——分不出就被塞进 continuous。原因有两个：
     ① 时机正则只认汉字「時、/時,」，漏掉日文卡文里绝大多数的**平假名「とき」**
        （continuous 桶里 3135 条只含「とき」、不含「時、」）。
     ② 完全没判「使用する」——continuous 桶里 2198 条含「使用する/使用でき」
        （如「自ターン中に使用する。…」「バトル中に使用する。…」）明显是起动型。
   修法：把信号提成可复用函数，**按句**（不是按行）取主句，避免从句干扰。
   ⚠️ 优先级铁律（P7 定稿，审核代理复核确认）：**首句「とき」> 首句「使用」> 全文「使用」> 全文「とき」**。
      - 「〜を使用できる。破棄したとき、…」→ 首句无「とき」→ activation（主效果是使用）
      - 「このキャラを攻撃キャラに指定したとき、…使用することができる。」→ 首句有「とき」→ trigger
      - 若把「使用」排在「とき」前面，后者的主时机就被从句里的「使用」盖住（实测 CH-5107B#2）。 */
/* P7 修：primaryLine 原本按「行」切，但绝大多数 raw_text 是**单行**（用「。」「｜」分句），
   于是 primaryLine == 全文 → 「使用することができる」这种从句里的使用信号
   反过来盖住首句的「〜とき」（审核代理实测 CH-5107B#2 判错）。
   改成按**句**切：取第一个句号/换行之前的内容。
   ⚠️ 「このキャラを攻撃キャラに指定したとき、…」这类首句本身就是效果句 → 判 trigger ✓。 */
function primaryLine(rawText) {
  const t = String(rawText || '').replace(/[｜|]/g, '\n');
  const seg = t.split(/[。\n]/).map(s => s.trim()).filter(Boolean);
  return seg.length ? seg[0] : '';
}

/* P7i（审核代理 7 条错误·规则②）：**授予能力名括号里的动词/时机不是外层效果信号**。
   「キャラ全てはターン終了時まで[デッキ・ボーナス:…一番上に置く。]を得る」里的「置く」
   属于被授予的能力内容，不能驱动外层的 one-shot / 使用 / とき 判定（CH-1611 误落 activation）。
   这里只做保守剥离：把 `[ ... ]`（含一层嵌套、允许未闭合）整段去掉，不动全角 `（...）`。
   只用于信号判定；src_type / keyword / timing 元数据仍走原文，不受影响。 */
function stripGrantedBrackets(text) {
  // 逐句剥离：未闭合的 `[` 不允许吃掉下一句（AR-0008 的
  // 「[タックス・トラッシュ：[…破棄する。]を得る。…指定したとき…」曾整条被吞 → 漏掉外层时机）。
  return String(text || '')
    .split(/(?<=[。\n])/)
    // OCR 常见「[サポーター］」这种 ASCII 开括号 + 全角闭括号，必须一并吃掉，
    // 否则 CH-5651#1 的「…を使用したとき」整句被当成括号内容吞掉 → 漏判 trigger。
    .map(seg => seg.replace(/[\[［][^\[\]［］]*(?:[\[［][^\[\]［］]*[\]］][^\[\]［］]*)*[\]］]?/g, ''))
    .join('');
}
/** 明确的起动宣言动词——不含「使用できる / 使用可能」这类**许可/次数上限**表达。
 *  P7i 规则③：「このキャラのサポートは…使用できる」是许可，不是宣言；
 *  无明确「使用する」且有 〜とき → trigger（CH-2229）。 */
function hasExplicitUseDecl(rawText) {
  const t = stripGrantedBrackets(String(rawText || '')).replace(/[｜|]/g, '\n');
  for (const s of t.split(/[。\n]/)) {
    if (/使えない|使わない|用いない|使用できない/.test(s)) continue;
    if (/使用する|使用します|使う|用いる/.test(s)) return true;
  }
  return false;
}
/** 使用/起动信号：玩家主动宣言使用 → activation（首行级）
 *  ⚠️ 「使用できない」是**否定**（限制），不能当使用信号 → 用 (?!ない) 排除。
 *  P7f：`使う` / `用いる` 是「使用する」的口语/文语同义形
 *   （例「このキャラの参加しているバトル中に使う。バトルを中断する。」），
 *   旧版只认「使用する」→ 2 条误落 continuous 兜底。否定形 `使えない/使わない/用いない` 仍排除。 */
function hasUseSignal(rawText) {
  const head = primaryLine(rawText);
  if (/使えない|使わない|用いない/.test(head)) return false;
  return /使用する|使用でき(?!ない)|使用します|使う|用いる/.test(head);
}
/** 使用型后缀标记：「（１ターンに１回まで使用可能）」——使用型的标准尾巴 */
function hasUsePossible(rawText) {
  return /使用可能/.test(String(rawText || ''));
}
/** 自我使用限制句：「バトル中に使用できない」「相手の宣言に対応して使用できない」
 *  —— 禁止的是**这个能力自身**的使用时机，说明该能力本来就有「宣言使用」这件事 → 起动型。
 *  ⚠️ 必须排除**按卡名限制别人**的句子：「ターン終了時まで自分の「話題の美人広報」は使用できない」
 *     是被授予效果的内容，不是自身类型（CH-5006 / CH-5006B / CH-5006K）。
 *  ⚠️ 与 hasUseSignal 相反：那里「使用できない」是否定（不是使用宣言），这里它反而是
 *     起动型的**正面证据** —— 两者不矛盾，一个是「有没有宣言动作」，一个是「有没有使用这件事」。 */
function hasSelfUseRestriction(rawText) {
  const t = stripGrantedBrackets(String(rawText || '')).replace(/[｜|]/g, '\n');
  for (const s of t.split(/[。\n]/)) {
    if (!/使用できない/.test(s)) continue;
    if (/」は使用できない/.test(s)) continue;      // 按卡名限制他人 → 效果内容
    return true;
  }
  return false;
}
/** 时机/誘発信号：条件满足时触发 → trigger（首行级）
 *  只看首行 → 避免「效果句的次级从句」里的「とき」把起动型误判成誘発型。 */
function hasTimingSignal(rawText) {
  const head = primaryLine(rawText);
  return /とき|時[、,]/.test(head);
}
/** 全文级信号：首行两级都没命中时才用 */
function hasUseSignalAnywhere(rawText) {
  const t = String(rawText || '').replace(/[｜|]/g, '\n');
  /* P7f 修：否定形只跳过**所在句**，不能再像第一版那样「全文出现 使わない 就废弃整条」。
     否则「…使わない場合、…」这种尾部条件会把前面的「使用する／使う」一起反噬（实测 8 条 activation→continuous 回归）。 */
  for (const s of t.split(/[。\n]/)) {
    if (/使えない|使わない|用いない|使用できない/.test(s)) continue;
    if (/使用する|使用でき(?!ない)|使用します|使う|用いる/.test(s)) return true;
  }
  return hasUsePossible(t);
}
function hasTimingSignalAnywhere(rawText) {
  return /とき|時[、,]/.test(String(rawText || ''));
}

/** 一次性 op：破棄/移動/取り除く/行動済みにする/配置する/ドロー…
 *  持续修正（能力值 ±N / 〜できない / 在场即生效）不命中这里。
 *  用途：兜底分支区分「一次性动作」（起动）vs「持续生效」（常時）。
 *  P7 修（审核代理实测 4 条漏判）：动词表补「〜に入れる/〜に置く/〜に戻す/ドローし」，
 *  并补「宣言/可选执行」语言（docs/39 §2：宣言型/コスト型 → activation）。 */
const ONE_SHOT_VERBS = /破棄する|移動する|取り除く|ゲームから取り除く|除外する|行動済み状態にする|未行動状態にする|配置する|登場させる|装備する|ドローする|ドロ[-－]する|ドローし|公開する|指定する|に入れる|に置く|に戻す|除去する|破壊する|好きな値にする|好きな数にする/;
/** 宣言/可选执行语言 → activation（宣言型・コスト型） */
const DECLARE_SIGNAL = /として宣言する|を宣言する|宣言する。|ことができる|できる。|できる$|宣言する$/;
function hasOneShotOp(rawText) {
  const t = String(rawText || '').replace(/[｜|]/g, '\n');
  /* P7f：旧版「全文只要出现 できない 就返回 false」太宽 —— 40 条记录同时含
     一次性动作和「使用できない／指定できない」（如「自分のデッキを１枚破棄する。
     ターン進行中のキャラ全ては攻撃キャラに指定できない。」）被整条压进 continuous。
     改成按句判定：含 `できない` 的从句只表示限制，跳过；其他句子仍有一次动作就判 activation。
     纯限制句（「バトル中に使用できない。サポートの使用を宣言できない。」）没有动作句，仍落 continuous。 */
  for (const s of t.split(/[。\n]/)) {
    if (/できない/.test(s)) continue;
    if (ONE_SHOT_VERBS.test(s) || DECLARE_SIGNAL.test(s)) return true;
  }
  return false;
}

/* P7 修（审核代理实测 6 条 timing 错 + 223 条落泛化 'triggered'）：
   ① **字形**：卡文写「ダウン**する**とき」（す+る）而正则只写「ダウン**した**とき」（し+た）——
      两者不是同一串 → on_down 永不触发。同类：登場**する**とき / 場を離れるとき / 破棄**される**とき。
      修法：动词词干 + `(した|する|され|され)` 两种活用都收。
   ② **时长 vs 时机**：「ターン終了時まで…得る」是持续到某时点，不是触发时机 → 用 `(?!まで)` 排除。
   ③ **顺序**：回合时机优先于登场/离场（CH-2280#1「自ターン開始時、…登場したとき、…」主时机是前者）。
   ④ **范围**：先扫**首句**（避免从句抢走主时机），首句无信号再扫全文（避免漏掉次句的时机）。
   ⑤ **拆分**：「破棄された」= 卡组/卡被破弃，与「場を離れた」（离场）不是一回事 → 独立 on_discard。
   ⚠️ 引擎不读标注里的 timing 取值（server/api.php 的 triggerRegister 用自己的串）→ 扩充安全。 */

/* ── P7c：时机的「动词邻近配对」写法（治泛化 triggered 的主因）───────────────
   上一轮实测：泛化 'triggered' 剩 214 条（占 trigger 桶 4.1%），逐条看几乎全是**同一类漏法**：
     · 取り除**いた**とき / 置**いた**とき / 指定**された**とき / 支払**った**とき
     · ダメージを**受ける**とき / 未行動状態に**なった**とき
   根因：逐条枚举动词活用形必然漏（日文动词有五段/一段/サ变，活用形还分已然/未然/连用/终止）。
   修法：**不再枚举活用形**，改用日文触发句的固定语序「动词 … とき/時」做**邻近配对**——
     动词词干后 14 字内出现「とき/時」即判定该时机。
     14 字上限同时防误配：「登場を宣言するためのコストとして支払ったとき」（18 字）不会
     被 on_enter 的「登場」抢走，会落到 on_declare 的「支払」✓。
   ⚠️ 配对不允许跨句（`[^。\n]`）—— 否则「…破棄する。取り除いたとき、…」里的「破棄」会串到下一句。 */
function nearToki(stem, gap = 14) {
  return new RegExp(stem + '[^。\\n]{0,' + gap + '}?(?:とき|時)');
}
const TIMING_RULES = [
  ['decl_fail',     /宣言の解決は失敗/],
  ['on_turn_start', /ターン開始時(?!まで)/],
  ['on_turn_end',   /ターン終了時(?!まで)/],
  ['on_phase_start', /(?:メインフェイズ|投票フェイズ|准备フェイズ)開始時/],
  /* 破棄/除去/取り除く/置かれる —— 与「場を離れた」（离场）分开算 */
  ['on_discard',    nearToki('(?:破棄|破壊|除去|取り除|ゴミ箱に置|手札に置|デッキに置)')],
  ['on_down',       nearToki('ダウン')],
  ['on_enter',      nearToki('(?:登場|出現|場に出|を配置)')],
  ['on_equip',      nearToki('(?:装備|配置)')],
  ['on_leave',      nearToki('(?:場を離|を離|から離|を手札へ)')],
  ['on_attack',     nearToki('(?:攻撃(?:を)?宣言|アタック)')],
  ['on_block',      nearToki('(?:防御(?:を)?宣言|ブロック)')],
  ['on_battle_end', nearToki('(?:バトル終了時|バトルの結果|対戦キャラ(?:は|が)|バトルに参加)')],
  /* 🚨 on_declare 必须排在 on_move / on_use 之前（审核代理终轮裁决）：
     「〜を宣言したとき、〜を使用することができる」的主时机是「宣言」，不是「使用」/
     「移動」——排在后面会被抢走（实测 32+8 条）。 */
  ['on_declare',    nearToki('(?:指定|宣言|配置|装備|支払|行動済み状態|未行動状態|状態にな|置|入)')],
  ['on_move',       nearToki('(?:移動|移ろ|場に入る|手札に入る)')],
  ['on_use',        nearToki('(?:使用|行使)')],
  ['on_damage',     nearToki('(?:ダメージ(?:を)?(?:受け|与え)|被弾)')],
  ['on_draw',       nearToki('(?:ドロー|引く)')],
  ['on_exile',      nearToki('(?:除外)')],
  ['on_tax',        nearToki('(?:タックス|税)')],
  ['on_bonus',      nearToki('(?:ボーナス|加成)')]
];
function inferTriggerTiming(rawText, keyword) {
  const text = String(rawText || '');
  if (keyword && keyword.startsWith('タックス')) return 'on_tax';
  if (keyword === 'ボーナス' || keyword === 'ボ-ナス' || keyword === 'デッキ・ボーナス' || keyword === 'デッキ・ボ-ナス') return 'on_bonus';
  if (keyword === 'ペナルティ') return 'on_penalty';
  const head = primaryLine(text);
  for (const [name, re] of TIMING_RULES) if (re.test(head)) return name;
  for (const [name, re] of TIMING_RULES) if (re.test(text)) return name;
  return 'triggered';
}

function parseBaseCandidate(item) {
  const base = {
    cid: item.cid,
    ability_index: item.ability_index,
    ability_name: item.ability_name,
    raw_text: item.raw_text,
    status: 'candidate',
    cost: { source: 'abilities_php', override: null }
  };

  /* ① **优先采信 ast.php 的解析结果**（生产解析器，已被 480 条断言钉住）。
     ast 的 safe 条件与 effects.php 的 effectStep 完全一致：
       · type 必须是我们能执行的动作（draw/discard/rest/wakeup/trash，或 costed 包着这些）
       · **不能有 unparsed 残留子句**（任一子句没解析出来 → 整条不许自动结算）
     costed 要把 requires 原样保留：那正是「费用/代价」那一半，丢了就会绕过代价执行。 */
  const ast = item.ast || null;
  if (ast && ast.type && ast.type !== 'unknown' && ast.type !== 'choice') {
    const isCosted = ast.type === 'costed';
    const steps = isCosted ? (ast.steps || []) : [ast];
    const allAuto = steps.length > 0 && steps.every(s => AUTO_OPS.has(String(s.type)));
    if (allAuto && !(ast.unparsed && ast.unparsed.length)) {
      return {
        ...base,
        auto_resolvable: true,
        unresolvable_reason: null,
        source: 'ast_php',
        ast,
        trigger: { timing: 'activated', condition: { type: 'none', params: {} } },
        effects: steps.map(s => ({ op: s.type, n: s.n ?? null, from: s.from ?? null, who: s.who ?? null }))
      };
    }
    // ast 解析出了东西但不可安全自动执行 → 如实记录原因
    const why = (ast.unparsed && ast.unparsed.length) ? 'unparsed_clause'
      : (ast.type === 'choice') ? 'player_choice_target'
      : 'non_auto_op';
    return { ...base, auto_resolvable: false, unresolvable_reason: why, source: 'ast_php', ast };
  }

  /* ② ast 解析不出 → 再用本地正则模板兜底（覆盖率低，但能捞到少数漏网的简单句） */
  for (const tpl of TEMPLATES) {
    const m = item.raw_text.match(tpl.re);
    if (m) {
      const parsed = tpl.build(m, item.raw_text);
      return { ...base, ...parsed, source: 'template:' + tpl.name, reviewer_note: `auto_template:${tpl.name}` };
    }
  }

  /* ③ 都不行 → 明确标记「未分类」，引擎一律降级为提示原文 */
  return {
    ...base,
    auto_resolvable: false,
    unresolvable_reason: 'unclassified_pattern',
    source: 'none',
    trigger: { timing: null, condition: { type: 'none', params: {} } },
    effects: [],
    reviewer_note: ''
  };
}

/* ── P7c：单段文本分析（分型/时代/关键词/修饰）与桶判定可复用化 ────────────
   IT/AR 双记录要按文本拆成两段各自判定 → 分析与判定必须能对「任意一段文本」跑，
   不能只对整条 raw_text 跑一次。 */
function analyzeText(text, abilityName, cardType) {
  const t = String(text ?? '');
  // P6 修：分型真源是能力名（ability_name，docs/37/08）。
  // 部分老卡 ability_name 为空，能力名写在 raw_text 的方括号里（如「[タックス・トラッシュ」），
  // 故二次用文本查名字映射；仍未命中才回落 extractSrcType(正则锚点) → unknown（合法元数据）。
  let srcType = srcTypeFromName(abilityName) || srcTypeFromRawText(t) || extractSrcType(t);
  const { era: detectedEra, keyword } = detectAbilityKeyword(t, abilityName);
  const hay = `${abilityName || ''}\n${t}`;
  const isSideAttack = hay.includes('サイドアタック');
  const isTax = Boolean(keyword && keyword.startsWith('タックス'));
  const isOldInstantKeyword = Boolean(
    keyword && (
      keyword.startsWith('タックス') ||
      keyword === 'ボーナス' || keyword === 'ボ-ナス' ||
      keyword === 'ペナルティ' ||
      keyword === 'デッキ・ボーナス' || keyword === 'デッキ・ボ-ナス'
    )
  );
  let era = isSideAttack ? 'ambiguous' : detectedEra;
  const modifiers = [];
  const addMod = (m) => { if (!modifiers.includes(m)) modifiers.push(m); };
  if (hay.includes('エンゲージ')) addMod('resolve_trigger');
  if (hay.includes('アシスト') || hay.includes('サポーター')) addMod('cost_override');
  if (hay.includes('サプライズ')) addMod('timing_expand');
  // 严格口径（docs/39 §2.1 FAQ 1567-1575）：仅「空想具現化」类 EV 由效果代用使用宣言。
  // 不可放宽为「文本无『宣言』字样」——那会把几乎所有 EV 误标成无宣言。
  if (cardType === 'EV' && hay.includes('空想具現化')) addMod('no_declaration');
  return { srcType, era, keyword, isTax, isSideAttack, isOldInstantKeyword, modifiers, hay };
}

/** 桶判定（activation / trigger / continuous）。对任意一段文本独立可跑。 */
function decideBucket(a, t, cardType) {
  let runtimeKind = 'continuous';
  let processVal = 'n/a';
  let srcType = a.srcType;
  let era = a.era;
  const hay = a.hay;
  // P7i 规则②：信号判定一律用「剥掉授予能力名括号」后的文本，避免括号内的
  // 置く / 使用する / とき 驱动外层桶（CH-1611、IT-0071）。元数据仍用原文。
  const sigText = stripGrantedBrackets(t);
  /* 审核代理明确要求：自失型（「この特殊能力は…失われる」）**保持原判**，不随纯授予整族
     翻成 continuous。这类卡的一次性动词虽写在授予括号里，语义仍是一次性起动。 */
  const oneShotText = SELF_LOST_GRANT.test(t) ? t : sigText;

  if (cardType === 'EV') {
    runtimeKind = 'activation';
    processVal = era === 'old' ? 'instant' : 'n/a';
  } else if (srcType === '宣言型' || srcType === 'コスト型' || srcType === '使用型') {
    runtimeKind = 'activation';
    if (srcType === '使用型' && era === 'ambiguous') era = 'old';
    processVal = era === 'old' ? 'instant' : 'n/a';
  } else if (srcType === '誘発型') {
    runtimeKind = 'trigger';
    processVal = era === 'old' ? 'instant' : 'n/a';
  } else if (srcType === '常時型') {
    if (era === 'old') {
      if (a.isSideAttack) {
        runtimeKind = 'continuous';
        processVal = 'ambiguous';
      } else if (a.isOldInstantKeyword || hasTimingSignal(sigText)) {
        runtimeKind = 'trigger';
        processVal = 'instant';
      } else if (hasUseSignal(sigText) || hasUsePossible(sigText)) {
        /* P7 修：旧时常型里也有「○大中可以使用」的使用型（使用代偿 + 使用宣言）。
           判据：分型说是常时型，但文本明写「使用」→ 实为使用型 → activation。
           典型：CH-2878A#2 お説教モード「バトル中に使用する。…」、CH-1373A#0 寶藏院流槍術 */
        runtimeKind = 'activation';
        processVal = 'instant';
      } else {
        runtimeKind = 'continuous';
        processVal = 'sustained';
      }
    } else {
      runtimeKind = 'continuous';
      processVal = 'n/a';
    }
  } else if (srcType === '特殊型') {
    if (hay.includes('エンゲージ')) {
      runtimeKind = 'trigger';
    } else if (hay.includes('サプライズ')) {
      runtimeKind = 'activation';
    } else if (hay.includes('アシスト') || hay.includes('サポーター')) {
      runtimeKind = 'continuous';
    } else {
      runtimeKind = hasTimingSignal(sigText) ? 'trigger' : 'continuous';
    }
    processVal = era === 'old' ? 'ambiguous' : 'n/a';
  } else {
    /* P7 修（continuous 兜底桶根因）：
       这一支是 src_type=unknown 的大头 —— 分不出分型就全塞 continuous。
       实测 continuous 桶 7000 条里只有 122 条真是「持续生效」，全是兜底误落。
       补两个文本信号（顺序即优先级）：
         ① 使用信号（自/相手/バトル中に使用する…）→ activation（起动）
         ② 时机信号（首行含「とき」「時、」）→ trigger（誘発）
       ⚠️ 两者都没命中才落 continuous —— 那才是真正的「持续生效/分不出」。 */
    if (a.isOldInstantKeyword) {
      runtimeKind = 'trigger';
      processVal = 'instant';
    } else if (hay.includes('サプライズ')) {
      runtimeKind = 'activation';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (hasSelfUseRestriction(sigText)) {
      /* ①-b 自我使用限制句 → activation（起动型）
         「バトル中に使用できない」「相手の宣言に対応して使用できない」禁止的是自身的使用时机，
         说明该能力本来就要宣言使用 → 起动型。这类卡的后续「〜したとき」多是**刚做完的一次性
         动作的次级从句**（「行動済み状態にする。行動済み状態にしたとき、…」），不是主时机。
         P7l 实测（2026-12-14）：正则③改成 `/使用できる/` 后仍有 8 条落 trigger
         （CH-1914#1 / CH-2496#1 / CH-2491#0 / CH-2384#1 / CH-2384A#1 / CH-5525#2 /
          CH-1106#0 / CH-4748#2）—— 它们根本没走正则③，而是被**全文级时机分支**吃掉。
         另修 12 条同类：动作动词不在 ONE_SHOT_VERBS 里（与える/入れ替える/変更する/
         登場する/ＤＰ－１する）→ 原本落 continuous（CH-0934#0 / CH-1622#1 / CH-4299#1 等）。
         ⚠️ 必须排在全文级时机分支之前：否则次级从句的「とき」会抢走主判定。
         ⚠️ 必须排除按卡名限制他人的句子 → 见 hasSelfUseRestriction 注释（3 条 CH-5006 系）。 */
      runtimeKind = 'activation';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (hasTimingSignal(sigText)) {
      /* ① 首句明写时机（「〜とき」「〜時、」）→ trigger
         ⚠️ 必须排在「使用」之前：首句的「とき」才是主效果时机，
         后面的「使用することができる」只是从句（审核代理实测 CH-5107B#2）。 */
      runtimeKind = 'trigger';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (!hasExplicitUseDecl(sigText) && !hasUsePossible(sigText)
               && /使用できる/.test(sigText) && hasTimingSignalAnywhere(sigText)) {
      /* P7i 规则③：没有明确「使用する」宣言、也没有「（…使用可能）」次数标记，
         只有「〜使用できる」（许可）且全文有 〜とき → 主时机是「〜とき」→ trigger
         （CH-2229「サポートは…使用できる。…宣言したとき…」）。
         ⚠️ 必须排除「使用可能」：那是起动型的标准尾巴，其后的「破棄したとき…」只是
         起动效果的次级从句（实测 368 条 activation 被此分支误翻，CH-0414/CH-3881 等）。
         ⚠️ 必须用 `/使用できる/` 而**不是** `/使用でき/`：后者会吃掉否定形「使用できない」
         （340 条里绝大多数是禁止条件「バトル中に使用できない」），把起动型能力误判成 trigger。
         实测（2026-12-14）8 条误判：CH-1914#1 / CH-2496#1 / CH-2491#0 / CH-2384#1 / CH-2384A#1 /
         CH-5525#2 / CH-1106#0 / CH-4748#2 —— 它们的「使用できない」是禁止而非许可，应为 activation。
         卡池「使用でき」只有两种形态：`使用できない`(340) / `使用できる。`(32)，无省略形，故 `/使用できる/` 完备。
         ⚠️ 必须排在 hasUseSignal 之前，否则「使用できる」会被当成起动宣言。 */
      runtimeKind = 'trigger';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (hasUseSignal(sigText)) {
      /* ② 首句明写「使用」→ activation */
      runtimeKind = 'activation';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (hasUseSignalAnywhere(sigText)) {
      /* ③ 全文级使用信号（「自ターン中に使用する。」出现在第 2 句等）→ activation */
      runtimeKind = 'activation';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (hasTimingSignalAnywhere(sigText)) {
      /* ④ 全文级时机信号 → trigger */
      runtimeKind = 'trigger';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (hay.includes('エンゲージ')) {
      runtimeKind = 'trigger';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (hasOneShotOp(oneShotText)) {
      /* ⑤ 一次性 op（破棄/移動/取り除く/行動済みにする/配置する…）→ activation
         审核代理指出：兜底桶把「宣言式一次性 op」全判成 continuous。
         持续修正的判据是「能力值修正 / 限制（〜できない）/ 在场即生效」，
         一次性动作不满足 → 归起动（实际执行时要选目标，多数仍不可自动）。 */
      runtimeKind = 'activation';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else {
      /* ⑥ 兜底 = 持续修正 / 限制 / 能力值修正 → continuous */
      runtimeKind = 'continuous';
      processVal = era === 'old' ? (a.isSideAttack ? 'ambiguous' : 'sustained') : 'n/a';
    }
  }

  if (a.isSideAttack && era === 'old') {
    processVal = 'ambiguous';
  }

  /* P6b 修（审核代理点名 CH-0303/1936/2672）：复合脏记录 ability_name 为空、raw_text 把多个
     能力拼成一条（「エスケープ:[0]]\n[タックス・トラッシュ\n…」）。srcTypeFromName(rawText)
     命中首个使用型关键词（エスケープ/ステップ）→ 落 activation，但 timing 又按后续诱発关键词
     写成 on_tax/on_penalty，产生 activation+trigger-timing 自相矛盾。
     铁律：诱発关键词（需时机触发）优先于使用型关键词 —— 与 timing 判定保持同一口径。
     P7 修（审核代理实测 11 条误判）：
       ① 关键词必须来自「能力自身」（detectAbilityKeyword 已改成整行独占判定），
          不能是文本里**被授予**的「[ボーナス:…]を得る」—— 那种是授予，不是自身类型。
       ② 🚨 **EV 不得被翻成 trigger**（docs/39 §2.1：EV 只有 activation）。
          旧实现用全文 includes 命中「[タックス・ウェイクアップ]」→ 把 EV 翻成 trigger。 */
  const hasInstantKw = a.keyword && (
    a.keyword.startsWith('タックス') || a.keyword === 'ペナルティ' ||
    a.keyword === 'ボーナス' || a.keyword === 'ボ-ナス' ||
    a.keyword === 'デッキ・ボーナス' || a.keyword === 'デッキ・ボ-ナス'
  ) && era === 'old';
  if (hasInstantKw && cardType !== 'EV' && runtimeKind !== 'trigger') {
    runtimeKind = 'trigger';
    processVal = 'instant';
    /* P7 修：src_type 是元数据，桶是调度依据 —— 两者不能自相矛盾。
       这 4 条复合脏记录原本 src_type=使用型（命中首个使用型关键词 エスケープ/ステップ），
       但桶已按诱発关键词判为 trigger。src_type 必须跟着桶走，否则审核与诊断会被误导。 */
    if (srcType === '使用型' || srcType === '宣言型' || srcType === 'コスト型' || srcType === 'unknown') {
      srcType = '常時型';
    }
  }
  return { runtimeKind, processVal, srcType, era };
}

/* ── P7c：IT/AR 双记录重定义（按文本拆，docs/39 §2.1 修订）──────────────────
   旧口径：IT/AR 一律「动作 activation + 效果 continuous」，两条记录**共用同一段全文**。
   实测（P7 终轮审核）：493 条 IT/AR 里 348 条含触发语义、244 条含持续语义；
   抽样 21 条 action 记录错 14 条 —— 硬编码的 activation 与文本实际语义矛盾。
   新口径：**按句拆成两段，各自分桶**
     · 动作段 = 「装備/配置/使用」的**声明形**子句（不含「〜とき/〜時」触发形）→ activation
     · 效果段 = 其余子句 → **自身分桶**（continuous / trigger / activation）
   无声明形子句时 → 只产出效果段一条记录（装备/配置本身隐含在卡种里，无需独立记录）。
   ⚠️ 落盘安全：落盘 1626 条全是 CH/EV，IT/AR 落盘 0 条；人工审核表 24 条规则命中 IT/AR 0 条
      → 拆文本不碰任何人工结论。 */
const GRANT_MARKER = /次の(?:特殊|基本)能力を得る|次の能力を得る/;
function splitSentencesKeep(rawText) {
  const t = String(rawText || '').replace(/[｜|]/g, '\n');
  return t.match(/[^。\n]+。?/g) || [];
}
/** 声明形：「〜を装備する」「〜に配置する」「〜を使用する」——排除触发形与「装備しないとき」
 *  P7d：只查「动作动词紧邻 とき」会漏掉**后果句**——
 *    「このアイテムが破棄されたとき、…このアイテムを…装備する。」
 *    动作动词在句尾，触发标记在句首，原判据两个条件都命中不到 → 整句被当成声明形。
 *    实测 82 条动作记录里 8 条是这种触发句。修法：只要句内出现任何 `とき/時`，
 *    这句就是「条件成立时做什么」，不是「宣言式使用」，一律归效果段。 */
function isActionDeclSentence(s) {
  if (!/(?:装備|配置|使用)(?:する|します)/.test(s)) return false;
  if (/とき|時/.test(s)) return false;
  if (/(?:装備|配置|使用)(?:した|されて|して|しない)/.test(s)) return false;
  return true;
}
function splitDualText(rawText) {
  const parts = splitSentencesKeep(rawText);
  const action = [];
  const effect = [];
  let inGrant = false;
  for (const s of parts) {
    if (GRANT_MARKER.test(s)) { inGrant = true; effect.push(s); continue; }
    if (!inGrant && isActionDeclSentence(s)) { action.push(s); continue; }
    effect.push(s);
  }
  const actionText = action.join('');
  const effectText = effect.join('');
  return {
    actionText,
    effectText: effectText || rawText,
    split: Boolean(actionText) && effectText !== rawText
  };
}

/* ── P7g：IT/AR「纯授予型」效果段 = continuous ────────────────────────────────
   实测（2026-12-10 复核）：493 条 IT/AR 效果记录里约 99 条是
   「このキャラは[ボーナス:…]を得る。」「次の特殊能力を得る。…」这类**授予**，
   却因为授予内容里含「破棄する/使用する」等一次性动词被判成 activation。
   运行时语义：装备/配置期间**持续**授予该能力 → 必须归 continuous（派生重算），
   否则 engine 只执行一次，授予会消失。

   只改「纯授予」：授予出现在句首（前面没有一次性动作），且不是
   「この特殊能力は…失われる」的自失型。混合效果（先一次性、后授予）
   与自失型保持原判 —— 它们的语义需要逐条裁决，不能整族放。 */
const GRANT_EFFECT = /このキャラは[\s\S]*?を得る|キャラ全ては[\s\S]*?を得る|キャラ[０-９0-9１-９]*体は[\s\S]*?を得る|次の(?:特殊|基本)能力を得る/;
const SELF_LOST_GRANT = /この特殊能力は[^。]*失われる/;
function isPureGrantEffect(text) {
  const t = String(text || '');
  const m = t.match(GRANT_EFFECT);
  if (!m) return false;
  if (SELF_LOST_GRANT.test(t)) return false;
  const before = stripGrantedBrackets(t.slice(0, m.index));
  // 授予之前已有一次性动作 / 时点条件 → 混合效果或时点授予，保持原判（逐条裁决）。
  if (/破棄する|移動する|取り除く|除外する|行動済み|登場|ドロー|配置する|使用する|装備する/.test(before)) return false;
  if (/とき|時[、,]/.test(before)) return false;
  /* P7i 规则①：授予句**之后**（同一句结束之后）的外层句子仍可能带时机信号。
     「このキャラは[タッチ…]を得る。このアイテムが破棄されたとき、…装備する」（IT-0170）/
     「…[タックス・トラッシュ…]を得る。…指定したとき、…取り除く」（AR-0008）
     的 〜とき 属于外层效果，不能被纯授予吞掉 → 交回 decideBucket 判 trigger。
     ⚠️ 「次の特殊能力を得る」形的授予（IT-0153B/IT-0022）后面整段都是**被授予能力正文**，
     其中的 〜とき 不算外层时机，故跳过这段检查。 */
  // ⚠️ 用全文判断「次の特殊能力を得る」：IT-0081 先有一句 [ボーナス] 授予、
  // 之后才是「次の特殊能力を得る」+ 被授予能力正文，若只看 m[0] 会把授予正文的
  // 「〜とき」误当外层时机 → 整条从 continuous 翻成 activation。
  if (!GRANT_MARKER.test(t)) {
    const tail = t.slice(m.index + m[0].length);
    const cut = tail.search(/[。\n]/);
    if (cut >= 0) {
      const outer = stripGrantedBrackets(tail.slice(cut + 1));
      if (/とき|時[、,]/.test(outer)) return false;
    }
  }
  return true;
}

function classifyAbilityRecords(rawTextOrItem, cidArg) {
  const item = (typeof rawTextOrItem === 'object' && rawTextOrItem !== null)
    ? rawTextOrItem
    : {
        cid: String(cidArg ?? ''),
        ability_index: 0,
        ability_name: null,
        cost: null,
        raw_text: String(rawTextOrItem ?? ''),
        ast: null
      };

  const rawText = String(item.raw_text ?? '');
  const cid = String(item.cid ?? cidArg ?? '');
  const cardType = inferCardType(cid);

  const analysis = analyzeText(rawText, item.ability_name, cardType);
  const parsedFull = parseBaseCandidate({ ...item, cid, raw_text: rawText });

  /** 生成一条记录。scope 段（IT/AR 拆文本用）决定：用哪段文本解析、哪套元数据。
   *  ⚠️ hash 始终用**整条 raw_text**（review 键 + 双记录区分都靠它），不随 scope 变。 */
  const finalizeRecord = (overrides, scope) => {
    const scopeText = (scope && typeof scope.text === 'string') ? scope.text : rawText;
    const scopeAnalysis = (scope && scope.analysis) ? scope.analysis : analysis;
    const base = (scopeText === rawText)
      ? parsedFull
      : parseBaseCandidate({ ...item, cid, raw_text: scopeText, ast: null });

    const rec = {
      ...base,
      ...overrides,
      status: 'candidate',
      card_type: cardType,
      era: scopeAnalysis.era,
      src_type: scopeAnalysis.srcType,
      modifiers: [...scopeAnalysis.modifiers]
    };
    rec.hash = textHash(rawText, rec.record_role, cardType);

    if (scopeAnalysis.isTax) {
      rec.auto_resolvable = false;
      // 税务卡必须带明确原因码（审计需要区分「代偿需玩家选择」和「解析失败」）。
      rec.unresolvable_reason = 'tax_requires_player_choice'
        + (rec.unresolvable_reason ? '+' + rec.unresolvable_reason : '');
    }
    if (scopeAnalysis.isSideAttack) {
      rec.auto_resolvable = false;
      rec.unresolvable_reason = rec.unresolvable_reason || 'ambiguous_side_attack';
    }
    if (rec.runtime_kind === 'trigger') {
      // P6 修：原写法 `(rec.trigger?.timing) || inferTriggerTiming()` 被 ast 分支写死的
      // 'activated' 吃掉，on_tax/on_bonus/on_penalty 细分永不执行（1591/1591 全 activated）。
      // 正确顺序：能力名/原文派生的细分优先，仅当细分返回 null 才回落 ast 的候选值。
      const inferred = inferTriggerTiming(scopeText, scopeAnalysis.keyword);
      const t = inferred || (rec.trigger && rec.trigger.timing) || 'triggered';
      rec.timing = t;
      rec.trigger = {
        timing: t,
        condition: (rec.trigger && rec.trigger.condition) || { type: 'none', params: {} }
      };
    } else {
      rec.timing = null;
    }
    return rec;
  };

  if (cardType === 'IT' || cardType === 'AR') {
    /* P7c：按文本拆（docs/39 §2.1 修订）——
       旧口径是「动作 activation + 效果 continuous」两条记录共用同一段全文，
       而 IT/AR 文本里 348/493 条含触发语义、244 条含持续语义 → 硬编码必错。
       新口径：动作段（声明形）→ activation；效果段 → 自身分桶。 */
    const split = splitDualText(rawText);
    const recs = [];
    if (split.actionText) {
      recs.push(finalizeRecord({
        runtime_kind: 'activation',
        process: analysis.era === 'old' ? 'instant' : 'n/a',
        record_role: 'action'
      }, { text: split.actionText }));
    }
    const effAnalysis = analyzeText(split.effectText, item.ability_name, cardType);
    const effBucket = decideBucket(effAnalysis, split.effectText, cardType);
    // P7g：纯授予型效果段按运行时语义归 continuous（见 isPureGrantEffect 注释）。
    if (isPureGrantEffect(split.effectText)) {
      effBucket.runtimeKind = 'continuous';
      effBucket.processVal = effBucket.era === 'old' ? 'sustained' : 'n/a';
    }
    recs.push(finalizeRecord({
      runtime_kind: effBucket.runtimeKind,
      process: effBucket.processVal,
      record_role: 'effect'
    }, {
      text: split.effectText,
      analysis: { ...effAnalysis, era: effBucket.era, srcType: effBucket.srcType }
    }));
    return recs;
  }

  const bucket = decideBucket(analysis, rawText, cardType);
  return [
    finalizeRecord({
      runtime_kind: bucket.runtimeKind,
      process: bucket.processVal,
      record_role: 'single'
    }, {
      analysis: { ...analysis, era: bucket.era, srcType: bucket.srcType }
    })
  ];
}

function classifyAbility(item) {
  return classifyAbilityRecords(item, item && item.cid)[0];
}

/* ── LLM 批量标注通道（导出 / 导入）────────────────────────────────────────
   为什么需要它：实测未解析的特殊能力有 **9749 条 / 6760 种不同长文本**（平均 1.44 条/文本），
   模板与人工逐条都不可行。可行路径是让 LLM 读日文效果文本、产出结构化 JSON。
   本工具的职责是**把这件事变成可校验的流水线**，而不是直接相信 LLM：

     ① `--export N` 把「还没解析出的唯一文本」按 N 条一批导出到 data/annotation_batches/，
        每项带 text / count / sampleCids，方便 LLM 逐条产出 effects。
     ② `--import <file>` 校验 LLM 的产出（schema、op 白名单、数量范围），
        合格才写入 data/ability_annotations_llm.json，状态一律 **llm_candidate**。
     ③ **llm_candidate 不执行**：引擎只认 verified。LLM 的产出必须经人工抽查后，
        由人把该文本写进 review 表升为 verified —— 这就是「不猜」纪律的闸门。 */

// 导出待标注的文本批次（只导「解析不出且不在审核表里」的唯一文本）
function exportBatches(batchSize) {
  const abilities = extractAbilitiesFromPhp();
  const review = loadReview();
  const seen = new Map();       // raw_text -> { count, cids[] }
  for (const item of abilities) {
    if (review.has(textHash(item.raw_text))) continue;      // 已审过的不再导
    const ast = item.ast || {};
    const t = String(ast.type || 'unknown');
    const auto = (t !== 'unknown' && t !== 'choice' && !(ast.unparsed && ast.unparsed.length));
    if (auto) continue;                                      // 已能解析的不需要标注
    const cur = seen.get(item.raw_text) || { count: 0, cids: [] };
    cur.count++;
    if (cur.cids.length < 3) cur.cids.push(`${item.cid}#${item.ability_index}`);
    seen.set(item.raw_text, cur);
  }
  const texts = [...seen.entries()].sort((a, b) => b[1].count - a[1].count);
  fs.mkdirSync(BATCH_DIR, { recursive: true });
  let n = 0, total = 0;
  for (let i = 0; i < texts.length; i += batchSize) {
    const slice = texts.slice(i, i + batchSize);
    const out = {
      $schema_version: '1.0',
      $hint: '请为每条 text 产出 effects 数组（op 只能是 draw/discard/rest/wakeup/trash）。'
        + '无法确定时填 op:"noop" 并在 note 说明原因——宁可不结算，也不要猜。',
      items: slice.map(([text, meta]) => ({
        hash: textHash(text), text, count: meta.count, sampleCids: meta.cids
      }))
    };
    const f = path.join(BATCH_DIR, `batch_${String(n).padStart(3, '0')}.json`);
    fs.writeFileSync(f, JSON.stringify(out, null, 2) + '\n', 'utf8');
    total += slice.length;
    n++;
  }
  console.log(`已导出 ${n} 个批次、共 ${total} 种唯一文本 → ${BATCH_DIR}`);
  console.log(`（覆盖未解析条目 ${texts.reduce((s, x) => s + x[1].count, 0)} 条）`);
  return total;
}

// 导入 LLM 产出：严格校验，合格才落盘，状态一律 llm_candidate（不执行）
function importBatch(file) {
  if (!fs.existsSync(file)) { console.error(`找不到文件：${file}`); process.exitCode = 1; return; }
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.error(`不是合法 JSON：${file}`); process.exitCode = 1; return;
  }
  const items = Array.isArray(raw) ? raw : (raw.items || []);
  const db = fs.existsSync(LLM_FILE)
    ? JSON.parse(fs.readFileSync(LLM_FILE, 'utf8'))
    : { $schema_version: '1.0', items: {} };

  let ok = 0, skipped = 0;
  const problems = [];
  for (const it of items) {
    const text = String(it.text ?? '');
    const hash = String(it.hash ?? '') || textHash(text);
    const eff = Array.isArray(it.effects) ? it.effects : null;
    if (!text || !eff || !eff.length) { skipped++; problems.push(`${hash}: 缺 text/effects`); continue; }
    // 只接受引擎真能执行的动作；noop 允许（表示「我判不出/不该自动」）
    const bad = eff.filter(e => !e || (!AUTO_OPS.has(String(e.op)) && String(e.op) !== 'noop'));
    if (bad.length) { skipped++; problems.push(`${hash}: 非法 op ${bad.map(b => b.op).join(',')}`); continue; }
    // 数量护栏：n 必须在 1..10（与 EFFECT_BATCH_MAX 一致），越界说明模型看错了
    const badN = eff.filter(e => e.op !== 'noop' && (e.n != null && (!Number.isInteger(e.n) || e.n < 1 || e.n > 10)));
    if (badN.length) { skipped++; problems.push(`${hash}: n 越界`); continue; }
    const resolvable = eff.every(e => String(e.op) !== 'noop');
    db.items[hash] = {
      text, effects: eff, status: 'llm_candidate', auto_resolvable: resolvable,
      source: 'llm', note: String(it.note ?? ''), imported_at: new Date().toISOString().slice(0, 10)
    };
    ok++;
  }
  fs.writeFileSync(LLM_FILE, JSON.stringify(db, null, 2) + '\n', 'utf8');
  console.log(`导入完成：接受 ${ok} 条 · 跳过 ${skipped} 条 → ${LLM_FILE}`);
  console.log('⚠️ 状态为 llm_candidate，**不会执行**。抽查后把文本写进 review 表升为 verified 才生效。');
  if (problems.length) {
    console.log(`校验问题（前 8 条）：`);
    problems.slice(0, 8).forEach(p => console.log('  - ' + p));
  }
}

function loadExisting() {
  if (!fs.existsSync(OUT_FILE)) return { $schema_version: '1.0', annotations: {} };
  return JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
}

function printStats(db) {
  const entries = Object.values(db.annotations || {});
  const g = db.$generated || {};
  const total = Number(g.source_total || 0);
  const autoInFile = entries.filter(e => e.auto_resolvable).length;
  const verified = entries.filter(e => e.status === 'verified').length;
  const manualOnly = entries.filter(e => e.status === 'manual_only').length;
  const candidates = entries.filter(e => e.status === 'candidate' && e.auto_resolvable).length;

  console.log('');
  console.log('=== 特殊能力结构化标注统计 ===');
  if (!total) {
    console.log('（还没有生成过标注数据；先直接运行本脚本生成）');
    return;
  }
  const pct = n => ((n / total) * 100).toFixed(2);
  console.log(`带文本能力条目总数   : ${total}`);
  console.log(`落盘条目（有信息量） : ${entries.length} (${pct(entries.length)}%)`);
  console.log(`  其中自动可执行     : ${autoInFile} (${pct(autoInFile)}%)  ← 当前覆盖率`);
  console.log(`    · 待人工确认     : ${candidates}`);
  console.log(`    · 已人工确认可执行: ${verified}`);
  console.log(`  人工确认不可自动结算 : ${manualOnly}`);
  console.log(`未分类（不落盘）     : ${g.unclassified ?? (total - entries.length)}`);

  const entryTotal = entries.length;
  const entryPct = n => (entryTotal ? ((n / entryTotal) * 100).toFixed(2) : '0.00');
  const rkCounts = { activation: 0, trigger: 0, continuous: 0, unknown: 0 };
  const ctCounts = { CH: 0, EV: 0, IT: 0, AR: 0, unknown: 0 };
  const rrCounts = { single: 0, action: 0, effect: 0, unknown: 0 };

  for (const e of entries) {
    const rk = e.runtime_kind ?? 'unknown';
    if (Object.prototype.hasOwnProperty.call(rkCounts, rk)) rkCounts[rk]++;
    else rkCounts.unknown++;

    const ct = e.card_type ?? inferCardType(e.cid);
    if (Object.prototype.hasOwnProperty.call(ctCounts, ct)) ctCounts[ct]++;
    else ctCounts.unknown++;

    const rr = e.record_role ?? 'single';
    if (Object.prototype.hasOwnProperty.call(rrCounts, rr)) rrCounts[rr]++;
    else rrCounts.unknown++;
  }

  console.log('');
  console.log('三桶运行类型分布（落盘条目）:');
  console.log(`  activation         : ${rkCounts.activation} (${entryPct(rkCounts.activation)}%)`);
  console.log(`  trigger            : ${rkCounts.trigger} (${entryPct(rkCounts.trigger)}%)`);
  console.log(`  continuous         : ${rkCounts.continuous} (${entryPct(rkCounts.continuous)}%)`);
  if (rkCounts.unknown) {
    console.log(`  unknown            : ${rkCounts.unknown} (${entryPct(rkCounts.unknown)}%)`);
  }
  console.log(`卡牌类型分布         : CH ${ctCounts.CH} · EV ${ctCounts.EV} · IT ${ctCounts.IT} · AR ${ctCounts.AR}`);
  console.log(`记录角色分布         : single ${rrCounts.single} · action ${rrCounts.action} · effect ${rrCounts.effect}`);
  console.log('');
  console.log('⚠️ 覆盖率 ≠ 可执行：引擎只认 status===\'verified\' && auto_resolvable===true。');
  console.log('   candidate 必须人工审核后才能被执行（项目「不猜」纪律）。');
}

function recordPersistenceKey(cid, abilityIndex, recordRole) {
  if (recordRole === 'action') return `${cid}#${abilityIndex}@action`;
  if (recordRole === 'effect') return `${cid}#${abilityIndex}@effect`;
  return `${cid}#${abilityIndex}`;
}

/* 元数据回填（P2 补空 → P6 刷新）。
   P2 版只补空字段：T1-1 之前的老记录没三桶字段时补上即可。
   P6 修：preserved 记录里若已有**旧分类器产出的错误元数据**（src_type=unknown /
   timing=activated / runtime_kind 误落 continuous），补空逻辑不会覆盖 → 审核代理
   reviewer 实证 20 条 continuous 误标、67 条 timing=activated 全在这批 preserved 记录。
   元数据（runtime_kind/card_type/era/src_type/process/timing/modifiers/record_role）是
   机器派生的分类结论，不是人工审核结论，可随分类器升级刷新。
   **绝不碰** status/auto_resolvable/hash/effects/reviewed_by/review_reason —— 人工裁决保持。 */
const META_FIELDS = ['runtime_kind', 'card_type', 'era', 'src_type', 'process', 'timing', 'modifiers', 'record_role'];
function backfillMeta(preserved, classified) {
  const out = { ...preserved };
  if (!classified) return out;
  for (const f of META_FIELDS) {
    if (f in classified && classified[f] !== undefined && classified[f] !== null) {
      out[f] = classified[f];   // P6：刷新（含纠正旧错误），非仅补空
    }
  }
  // タックス例外：_code 在 P1 已把 isTax 判为 auto=false，但 preserved 分支保留旧 auto=true。
  // 税务代偿需玩家选牌（不猜铁律）→ 无论人工裁决为何，强制关闭自动执行。
  // 只收紧（true→false），不放宽；不改 status/hash/effects。
  const isTaxRecord = (String(classified.unresolvable_reason || '').includes('tax_requires_player_choice'));
  if (isTaxRecord && out.auto_resolvable) {
    out.auto_resolvable = false;
    out.unresolvable_reason = 'tax_requires_player_choice';
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const existing = loadExisting();

  if (args.includes('--help') || args.includes('-h')) {
    console.log(`用法：
  node tools/annotate_effects.js                 生成/刷新 data/ability_annotations.json
  node tools/annotate_effects.js --stats         只看统计，不重新生成
  node tools/annotate_effects.js --export [N]    导出「未解析且未审」的唯一文本，每批 N 条（默认 40）
  node tools/annotate_effects.js --import <file> 导入 LLM 产出（严格校验，状态 llm_candidate，不执行）

纪律：引擎只认 status==='verified'。candidate / llm_candidate 一律不执行。`);
    return;
  }

  if (args.includes('--stats')) {
    printStats(existing);
    return;
  }

  const impIdx = args.indexOf('--import');
  if (impIdx >= 0) {
    const f = args[impIdx + 1];
    if (!f) { console.error('--import 需要一个文件参数'); process.exitCode = 1; return; }
    importBatch(path.isAbsolute(f) ? f : path.join(ROOT, f));
    return;
  }

  if (args.includes('--export')) {
    const ei = args.indexOf('--export');
    const nArg = args[ei + 1];
    const size = (nArg && /^\d+$/.test(nArg)) ? Math.max(1, Number(nArg)) : 40;
    exportBatches(size);
    return;
  }

  const abilities = extractAbilitiesFromPhp();
  const review = loadReview();
  const existingAnnotations = existing.annotations || {};
  const nextAnnotations = {};
  let preservedCount = 0;
  let autoCount = 0;
  let unclassified = 0;
  let verifiedCount = 0;
  let manualCount = 0;
  let mismatchCount = 0;
  let dualRecordCards = 0;

  for (const item of abilities) {
    const legacyKey = `${item.cid}#${item.ability_index}`;
    const legacyPrev = existingAnnotations[legacyKey];
    const hasLegacyPreserved = Boolean(
      legacyPrev &&
      (legacyPrev.status === 'verified' || legacyPrev.status === 'manual_only') &&
      legacyPrev.raw_text === item.raw_text
    );

    const cardType = inferCardType(item.cid);
    const isDualType = (cardType === 'IT' || cardType === 'AR');

    // 先分类，供回填元数据与 dual 计数共用（原版计数在 early-continue 之后，会漏计已 preserved 的 IT/AR）
    const recs = classifyAbilityRecords(item);
    if (isDualType && recs.length === 2) {
      dualRecordCards++;
    }

    if (!isDualType && hasLegacyPreserved) {
      const merged = backfillMeta(legacyPrev, recs[0]);
      nextAnnotations[legacyKey] = merged;
      preservedCount++;
      if (merged.auto_resolvable) autoCount++;
      if (merged.status === 'verified') verifiedCount++;
      else manualCount++;
      continue;
    }

    const rule = review.get(textHash(item.raw_text));

    for (const res of recs) {
      const role = res.record_role || 'single';
      const defaultKey = recordPersistenceKey(item.cid, item.ability_index, role);

      // 向后兼容：若旧版无后缀键 `${cid}#${ability_index}` 已是 verified / manual_only 且原文未变，
      // 保留在原键下（不迁移到 @action），IT/AR 的 @effect 则作为新的 candidate 照常生成。
      if ((role === 'single' || role === 'action') && hasLegacyPreserved) {
        const merged = backfillMeta(legacyPrev, res);
        nextAnnotations[legacyKey] = merged;
        preservedCount++;
        if (merged.auto_resolvable) autoCount++;
        if (merged.status === 'verified') verifiedCount++;
        else manualCount++;
        continue;
      }

      const prev = existingAnnotations[defaultKey];
      // 若已人工审核（verified / manual_only）且原文未变化，绝对保留人工结果（防数据漂移覆盖人工成果）
      if (prev && (prev.status === 'verified' || prev.status === 'manual_only') && prev.raw_text === item.raw_text) {
        const merged = backfillMeta(prev, res);
        nextAnnotations[defaultKey] = merged;
        preservedCount++;
        if (merged.auto_resolvable) autoCount++;
        if (merged.status === 'verified') verifiedCount++;
        else manualCount++;
        continue;
      }

      /* ★ 人工审核表覆盖自动判定。
         这是「不猜」纪律的落点：机器只提候选，**能不能执行由人决定**。
         并且做一道**期望效果比对**：审核时确认过 expect（例如 discard 1 from opp deck），
         若 ast.php 以后改了解析、结果和 expect 不一致 → 自动降级回 candidate 并记 reason。
         这样「解析器悄悄变了、结论却还是 verified」这种最危险的漂移会被拦住。 */
      if (rule) {
        if (rule.decision === 'manual') {
          res.status = 'manual_only';
          res.auto_resolvable = false;
          res.unresolvable_reason = res.unresolvable_reason || 'human_manual_only';
          res.reviewed_by = rule.id;
          res.review_reason = rule.reason || '';
          nextAnnotations[defaultKey] = res;
          manualCount++;
          continue;
        }
        if (rule.decision === 'verified') {
          const want = effectsKey(rule.expect);
          // P7h：seq/单步 AST 没有 effects 字段，从 ast 摊平后再比对（见 astEffectOps）。
          const got = effectsKey(astEffectOps(res));
          if (want === got) {
            res.status = 'verified';
            res.auto_resolvable = true;
            res.reviewed_by = rule.id;
            res.review_reason = rule.reason || '';
            nextAnnotations[defaultKey] = res;
            verifiedCount++;
            autoCount++;
          } else {
            // 审核时的期望与当前解析不一致 → 不许执行，退回候选并说明
            res.status = 'candidate';
            res.auto_resolvable = false;
            res.unresolvable_reason = 'review_expect_mismatch';
            res.reviewed_by = rule.id;
            res.review_reason = `期望 ${want} / 实际 ${got}`;
            nextAnnotations[defaultKey] = res;
            mismatchCount++;
          }
          continue;
        }
      }

      if (res.auto_resolvable) { nextAnnotations[defaultKey] = res; autoCount++; }
      else unclassified++;
      /* ⚠️ **只落盘有信息量的条目**：可执行的 + 人工审核过的。
         「未分类」是缺省状态 —— 不写进 JSON 就等于「未分类」，下次跑工具照样重新判定。
         原版把 11800 多条 unclassified 也写进去，文件 8.78 MB；只留有信息量的降到 ~650 KB，
         而且 diff 干净（一次标注只改真正变化的条目）。 */
    }
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const result = {
    $schema_version: '1.0',
    $generated: {
      source_total: abilities.length,     // 带文本能力条目总数（统计基数）
      auto_resolvable: autoCount,
      verified: verifiedCount,
      manual_only: manualCount,
      review_mismatch: mismatchCount,
      unclassified,
      human_reviewed: preservedCount,
      dual_record_cards: dualRecordCards
    },
    annotations: nextAnnotations
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(`标注文件已生成: ${OUT_FILE}`);
  console.log(`  条目总数 ${abilities.length} · 自动可执行 ${autoCount} · 已核 verified ${verifiedCount}`
    + ` · 已核 manual ${manualCount} · 期望不符 ${mismatchCount} · 未分类 ${unclassified}（不落盘）`);
  printStats(result);
}

/* 直接运行时执行 main()；被 require 时只导出函数（供抽样/诊断工具复用，
   避免它们用 vm 沙箱重复加载一份代码 —— 那会让规则改动有两处真源）。 */
if (require.main === module) main();

module.exports = {
  main,
  textHash,
  inferCardType,
  extractSrcType,
  srcTypeFromName,
  srcTypeFromRawText,
  detectAbilityKeyword,
  inferTriggerTiming,
  parseBaseCandidate,
  classifyAbilityRecords,
  classifyAbility,
  extractAbilitiesFromPhp,
  primaryLine,
  hasUseSignal,
  hasUsePossible,
  hasTimingSignal,
  hasUseSignalAnywhere,
  hasTimingSignalAnywhere
};