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
  const n = String(abilityName || '').trim();
  if (!n) return null;
  if (NAME_TO_SRCTYPE[n]) return NAME_TO_SRCTYPE[n];
  for (const [k, v] of Object.entries(NAME_TO_SRCTYPE)) if (n.includes(k)) return v;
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

function detectAbilityKeyword(rawText, abilityName) {
  const hay = `${abilityName || ''}\n${rawText || ''}`;
  for (const k of OLD_ONLY_NAMES) {
    if (hay.includes(k)) return { era: 'old', keyword: k };
  }
  for (const k of LO_ONLY_NAMES) {
    if (hay.includes(k)) return { era: 'lo', keyword: k };
  }
  return { era: 'ambiguous', keyword: null };
}

function inferTriggerTiming(rawText, keyword) {
  const text = String(rawText || '');
  if (keyword && keyword.startsWith('タックス')) return 'on_tax';
  if (keyword === 'ボーナス' || keyword === 'ボ-ナス' || keyword === 'デッキ・ボーナス' || keyword === 'デッキ・ボ-ナス') return 'on_bonus';
  if (keyword === 'ペナルティ') return 'on_penalty';
  if (/登場した時|場に出た時/.test(text)) return 'on_enter';
  if (/破棄された時|場を離れた時/.test(text)) return 'on_leave';
  if (/攻撃宣言した時|アタックした時/.test(text)) return 'on_attack';
  if (/防御宣言した時|ブロックした時/.test(text)) return 'on_block';
  if (/ターン開始時/.test(text)) return 'on_turn_start';
  if (/ターン終了時/.test(text)) return 'on_turn_end';
  if (/ダメージを受けた時/.test(text)) return 'on_damage';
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
  // P6 修：分型真源是能力名（ability_name，docs/37/08）。
  // 部分老卡 ability_name 为空，能力名写在 raw_text 的方括号里（如「[タックス・トラッシュ」），
  // 故二次用 rawText 查名字映射；仍未命中才回落 extractSrcType(正则锚点) → unknown（合法元数据）。
  let srcType = srcTypeFromName(item.ability_name) || srcTypeFromName(rawText) || extractSrcType(rawText);
  const { era: detectedEra, keyword } = detectAbilityKeyword(rawText, item.ability_name);
  const hay = `${item.ability_name || ''}\n${rawText}`;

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
  if (cardType === 'EV' && hay.includes('空想具現化')) {
    addMod('no_declaration');
  }

  const parsed = parseBaseCandidate({ ...item, cid, raw_text: rawText });

  const finalizeRecord = (overrides) => {
    const rec = {
      ...parsed,
      ...overrides,
      status: 'candidate',
      card_type: cardType,
      era,
      src_type: srcType,
      modifiers: [...modifiers]
    };
    rec.hash = textHash(rawText, rec.record_role, cardType);

    if (isTax) {
      rec.auto_resolvable = false;
      // 税务卡必须带明确原因码（审计需要区分「代偿需玩家选择」和「解析失败」）。
      rec.unresolvable_reason = 'tax_requires_player_choice'
        + (rec.unresolvable_reason ? '+' + rec.unresolvable_reason : '');
    }
    if (isSideAttack) {
      rec.auto_resolvable = false;
      rec.unresolvable_reason = rec.unresolvable_reason || 'ambiguous_side_attack';
    }
    if (rec.runtime_kind === 'trigger') {
      // P6 修：原写法 `(rec.trigger?.timing) || inferTriggerTiming()` 被 ast 分支写死的
      // 'activated' 吃掉，on_tax/on_bonus/on_penalty 细分永不执行（1591/1591 全 activated）。
      // 正确顺序：能力名/原文派生的细分优先，仅当细分返回 null 才回落 ast 的候选值。
      const inferred = inferTriggerTiming(rawText, keyword);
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
    const processVal = era === 'old' ? 'sustained' : 'n/a';
    const actionRec = finalizeRecord({
      runtime_kind: 'activation',
      process: era === 'old' ? 'instant' : 'n/a',
      record_role: 'action'
    });
    const effectRec = finalizeRecord({
      runtime_kind: 'continuous',
      process: processVal,
      record_role: 'effect'
    });
    return [actionRec, effectRec];
  }

  let runtimeKind = 'continuous';
  let processVal = 'n/a';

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
      if (isSideAttack) {
        runtimeKind = 'continuous';
        processVal = 'ambiguous';
      } else if (isOldInstantKeyword || /時[、,]/.test(rawText)) {
        runtimeKind = 'trigger';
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
      runtimeKind = /時[、,]/.test(rawText) ? 'trigger' : 'continuous';
    }
    processVal = era === 'old' ? 'ambiguous' : 'n/a';
  } else {
    if (isOldInstantKeyword) {
      runtimeKind = 'trigger';
      processVal = 'instant';
    } else if (hay.includes('サプライズ')) {
      runtimeKind = 'activation';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (hay.includes('エンゲージ') || /時[、,]/.test(rawText)) {
      runtimeKind = 'trigger';
      processVal = era === 'old' ? 'instant' : 'n/a';
    } else if (/[＋+\-－]\d+|AP|DP|SP/.test(rawText)) {
      runtimeKind = 'continuous';
      processVal = era === 'old' ? 'sustained' : 'n/a';
    } else {
      runtimeKind = 'continuous';
      processVal = era === 'old' ? (isSideAttack ? 'ambiguous' : 'sustained') : 'n/a';
    }
  }

  if (isSideAttack && era === 'old') {
    processVal = 'ambiguous';
  }

  /* P6b 修（审核代理点名 CH-0303/1936/2672）：复合脏记录 ability_name 为空、raw_text 把多个
     能力拼成一条（「エスケープ:[0]]\n[タックス・トラッシュ\n…」）。srcTypeFromName(rawText)
     命中首个使用型关键词（エスケープ/ステップ）→ 落 activation，但 timing 又按后续诱発关键词
     写成 on_tax/on_penalty，产生 activation+trigger-timing 自相矛盾。
     铁律：诱発关键词（需时机触发）优先于使用型关键词 —— 与 timing 判定保持同一口径。 */
  const hasInstantKw = /タックス|ペナルティ|ボーナス|ボ-ナス/.test(hay);
  if (hasInstantKw && era === 'old' && runtimeKind !== 'trigger') {
    runtimeKind = 'trigger';
    processVal = 'instant';
    /* P7 修：src_type 是元数据，桶是调度依据 —— 两者不能自相矛盾。
       这 4 条复合脏记录原本 src_type=使用型（命中首个使用型关键词 エスケープ/ステップ），
       但桶已按诱発关键词判为 trigger。src_type 必须跟着桶走，否则审核与诊断会被误导。 */
    if (srcType === '使用型' || srcType === '宣言型' || srcType === 'コスト型' || srcType === 'unknown') {
      srcType = '常時型';
    }
  }

  return [
    finalizeRecord({
      runtime_kind: runtimeKind,
      process: processVal,
      record_role: 'single'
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
          const got = effectsKey(res.effects);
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

main();