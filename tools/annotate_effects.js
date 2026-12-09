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

/* raw_text 的稳定指纹（前 16 位）。
   为什么用哈希而不是原文当键：原文含换行/半角全角数字，手写 JSON 极易打错一个字符就失配。
   哈希对「文本完全一致」敏感、对「JSON 排版」免疫。 */
function textHash(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex').slice(0, 16);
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

function classifyAbility(item) {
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
  console.log('');
  console.log('⚠️ 覆盖率 ≠ 可执行：引擎只认 status===\'verified\' && auto_resolvable===true。');
  console.log('   candidate 必须人工审核后才能被执行（项目「不猜」纪律）。');
}

function main() {
  const args = process.argv.slice(2);
  const existing = loadExisting();

  if (args.includes('--stats')) {
    printStats(existing);
    return;
  }

  const abilities = extractAbilitiesFromPhp();
  const review = loadReview();
  const nextAnnotations = {};
  let preservedCount = 0;
  let autoCount = 0;
  let unclassified = 0;
  let verifiedCount = 0;
  let manualCount = 0;
  let mismatchCount = 0;

  for (const item of abilities) {
    const key = `${item.cid}#${item.ability_index}`;
    const prev = existing.annotations[key];
    // 若已人工审核（verified / manual_only）且原文未变化，绝对保留人工结果（防数据漂移覆盖人工成果）
    if (prev && (prev.status === 'verified' || prev.status === 'manual_only') && prev.raw_text === item.raw_text) {
      nextAnnotations[key] = prev;
      preservedCount++;
      if (prev.auto_resolvable) autoCount++;
      if (prev.status === 'verified') verifiedCount++;
      else manualCount++;
      continue;
    }
    const res = classifyAbility(item);

    /* ★ 人工审核表覆盖自动判定。
       这是「不猜」纪律的落点：机器只提候选，**能不能执行由人决定**。
       并且做一道**期望效果比对**：审核时确认过 expect（例如 discard 1 from opp deck），
       若 ast.php 以后改了解析、结果和 expect 不一致 → 自动降级回 candidate 并记 reason。
       这样「解析器悄悄变了、结论却还是 verified」这种最危险的漂移会被拦住。 */
    const rule = review.get(textHash(item.raw_text));
    if (rule) {
      if (rule.decision === 'manual') {
        res.status = 'manual_only';
        res.auto_resolvable = false;
        res.unresolvable_reason = res.unresolvable_reason || 'human_manual_only';
        res.reviewed_by = rule.id;
        res.review_reason = rule.reason || '';
        nextAnnotations[key] = res;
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
          nextAnnotations[key] = res;
          verifiedCount++;
          autoCount++;
        } else {
          // 审核时的期望与当前解析不一致 → 不许执行，退回候选并说明
          res.status = 'candidate';
          res.auto_resolvable = false;
          res.unresolvable_reason = 'review_expect_mismatch';
          res.reviewed_by = rule.id;
          res.review_reason = `期望 ${want} / 实际 ${got}`;
          nextAnnotations[key] = res;
          mismatchCount++;
        }
        continue;
      }
    }

    if (res.auto_resolvable) { nextAnnotations[key] = res; autoCount++; }
    else unclassified++;
    /* ⚠️ **只落盘有信息量的条目**：可执行的 + 人工审核过的。
       「未分类」是缺省状态 —— 不写进 JSON 就等于「未分类」，下次跑工具照样重新判定。
       原版把 11800 多条 unclassified 也写进去，文件 8.78 MB；只留有信息量的降到 ~650 KB，
       而且 diff 干净（一次标注只改真正变化的条目）。 */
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
      human_reviewed: preservedCount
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