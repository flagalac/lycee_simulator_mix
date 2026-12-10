#!/usr/bin/env node
/**
 * tools/parse_coverage_report.js —— T7-1：未解析池的「效果家族」粗聚（只读）
 *
 * 目的：`docs/41` 的 T7 专项要先知道「82.74% 没被 AST 解析的记录里，到底有哪些效果家族」。
 * 本工具只做**子句级文本聚类**，不判断可执行性、不改任何数据。
 *
 * ⚠️ 条数是「文本命中」，不是「可执行量」：
 *   · 同一句可能同时命中多个家族（例：「デッキを破棄する。カードを引く」拆句后各自命中）；
 *   · 嵌套在 `[ペナルティ:…]` 等括号里的句子也会被计入，需 T7-2 人工裁决；
 *   · 只有 T7-3/T7-5 的「解析 + 人工验证」通过后，才能升为可执行。
 *
 * 用法：
 *   node tools/parse_coverage_report.js            # 生成 data/parse_coverage_report.json
 *   node tools/parse_coverage_report.js --stdout   # 只打印摘要
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'parse_coverage_report.json');

const { extractAbilitiesFromPhp, classifyAbilityRecords } = require('./annotate_effects.js');

/** 效果家族表：顺序无意义（每句独立测试全部模式），key 用于聚合。 */
const FAMILIES = [
  { key: 'draw', label: '抽牌', re: /ドローする|カードを[０-９0-9１-９]+枚引く/ },
  { key: 'discard_deck', label: '牌库破弃', re: /デッキを[０-９0-9１-９]+枚(?:破棄|捨てる)/ },
  { key: 'discard_hand', label: '手牌破弃', re: /手札を[０-９0-9１-９]+枚(?:破棄|捨てる)|手札を全て破棄/ },
  { key: 'shuffle', label: '洗牌', re: /シャッフルする/ },
  { key: 'look_deck', label: '看牌库', re: /デッキの(?:内容|上|下)[^。]*見/ },
  { key: 'deck_bottom', label: '置牌库底', re: /デッキの一番下に(?:置|移動|戻)/ },
  { key: 'deck_top', label: '置牌库顶', re: /デッキの一番上に(?:置|移動|戻)/ },
  { key: 'exile', label: '除外', re: /ゲームから取り除く/ },
  { key: 'rest_self', label: '自身横置', re: /このキャラを[^。]*行動済み状態にする/ },
  { key: 'wake_self', label: '自身唤醒', re: /このキャラを[^。]*未行動状態にする/ },
  { key: 'rest_other', label: '他人横置', re: /(?:キャラ|味方|相手)[^。]*を[^。]*行動済み状態にする/ },
  { key: 'wake_other', label: '他人唤醒', re: /(?:キャラ|味方|相手)[^。]*を[^。]*未行動状態にする/ },
  { key: 'trash_self', label: '自身破弃', re: /この(?:キャラ|アイテム|エリア)を破棄する/ },
  { key: 'trash_other', label: '他人破弃', re: /(?:キャラ|カード|アイテム|エリア)[^。]*を破棄する/ },
  { key: 'appear', label: '登场', re: /登場させる|を登場する/ },
  { key: 'move', label: '移动', re: /移動する|移す/ },
  { key: 'equip', label: '装备', re: /装備する/ },
  { key: 'declare', label: '宣言', re: /宣言する/ },
  { key: 'modify_stat', label: '能力值修正', re: /[ＡＰＤＰＳＰ]＋|[ＡＰＤＰＳＰ]－|修正する/ },
  { key: 'gain_ability', label: '获得能力', re: /を得る|を与える/ },
  { key: 'cost', label: '支付代价', re: /支払う/ },
  { key: 'damage', label: '伤害', re: /ダメージ/ },
  { key: 'heal', label: '回复', re: /回復する/ },
  { key: 'shield', label: '盾', re: /シールド/ },
  { key: 'token', label: '衍生物/标记', re: /トークン/ },
];

const CHOICE = /選ぶ|選んで|好きな|まで|対象に指定|１体|１枚|全て|すべて|どちらか/;
const TIMING = /とき|時/;
const OPPONENT = /相手/;
const NEGATE = /できない|されない/;

function splitSentences(rawText) {
  return String(rawText || '')
    .replace(/[｜|]/g, '\n')
    .split(/[。\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

function main() {
  const stdoutOnly = process.argv.includes('--stdout');
  const abilities = extractAbilitiesFromPhp();

  const unparsed = [];
  for (const item of abilities) {
    for (const rec of classifyAbilityRecords(item)) {
      if (rec.ast && rec.ast.type) continue; // 已解析 → 不是本报告的输入
      unparsed.push({ item, rec });
    }
  }

  const fam = new Map(); // key -> stats
  for (const f of FAMILIES) {
    fam.set(f.key, {
      key: f.key,
      label: f.label,
      records: new Set(),
      texts: new Set(),
      sentences: 0,
      choice: 0,
      timing: 0,
      opponent: 0,
      negate: 0,
      examples: [],
    });
  }

  let sentenceCount = 0;
  let matchedSentenceCount = 0;
  let recordsWithFamily = new Set();
  const unparsedTexts = new Set();
  const unparsedKeys = new Set();

  for (const { item, rec } of unparsed) {
    const text = String(item.raw_text || '');
    unparsedTexts.add(text);
    // ⚠️ 键必须带 record_role：IT/AR 同一能力会拆成 action + effect 两条记录，
    //    只用 cid#idx 会让 75 条双记录在计数里被吞掉（2026-12-10 复核实测）。
    const recKey = `${item.cid}#${item.ability_index ?? 0}#${rec.record_role || 'single'}`;
    unparsedKeys.add(recKey);
    for (const s of splitSentences(text)) {
      sentenceCount++;
      const hits = FAMILIES.filter((f) => f.re.test(s));
      if (!hits.length) continue;
      matchedSentenceCount++;
      for (const f of hits) {
        const st = fam.get(f.key);
        st.sentences++;
        st.records.add(recKey);
        st.texts.add(s);
        if (CHOICE.test(s)) st.choice++;
        if (TIMING.test(s)) st.timing++;
        if (OPPONENT.test(s)) st.opponent++;
        if (NEGATE.test(s)) st.negate++;
        if (st.examples.length < 3) st.examples.push(s.slice(0, 90));
        recordsWithFamily.add(recKey);
      }
      // 记录也可能同时命中多族；这里不去重，保留每族独立计数。
      void rec;
    }
  }

  const families = [...fam.values()]
    .filter((st) => st.sentences > 0)
    .map((st) => ({
      key: st.key,
      label: st.label,
      records: st.records.size,
      unique_texts: st.texts.size,
      sentences: st.sentences,
      choice_sentences: st.choice,
      timing_sentences: st.timing,
      opponent_sentences: st.opponent,
      negate_sentences: st.negate,
      examples: st.examples,
    }))
    .sort((a, b) => b.records - a.records || b.sentences - a.sentences);

  const totals = {
    unparsed_records: unparsed.length,
    unparsed_unique_keys: unparsedKeys.size,
    unparsed_unique_texts: unparsedTexts.size,
    sentences: sentenceCount,
    matched_sentences: matchedSentenceCount,
    records_with_family: recordsWithFamily.size,
    records_without_family: unparsed.length - recordsWithFamily.size,
  };

  const result = {
    $schema_version: 1,
    $generated_at: new Date().toISOString().slice(0, 10),
    $source: 'tools/parse_coverage_report.js',
    $note: '粗聚：条数是文本命中，不是可执行量；嵌套能力句与多族同句都会重复计数，需 T7-2 人工裁决。',
    totals,
    families,
  };

  if (!stdoutOnly) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n', 'utf8');
  }

  console.log('=== 未解析池效果家族粗聚（T7-1） ===');
  console.log(`无 AST 记录 ${totals.unparsed_records}（唯一键 ${totals.unparsed_unique_keys}`
    + ` / 唯一文本 ${totals.unparsed_unique_texts}）`
    + ` · 子句 ${totals.sentences}，命中 ${totals.matched_sentences}`
    + ` · 命中至少一族的记录 ${totals.records_with_family}，未命中 ${totals.records_without_family}`);
  console.log('');
  console.log('家族'.padEnd(18) + '记录'.padStart(7) + '唯一文本'.padStart(9) + '子句'.padStart(7)
    + '含选择'.padStart(7) + '含时机'.padStart(7) + '含对方'.padStart(7));
  for (const f of families) {
    console.log(
      `${f.label}(${f.key})`.padEnd(18)
      + String(f.records).padStart(7)
      + String(f.unique_texts).padStart(9)
      + String(f.sentences).padStart(7)
      + String(f.choice_sentences).padStart(7)
      + String(f.timing_sentences).padStart(7)
      + String(f.opponent_sentences).padStart(7)
    );
  }
  console.log('');
  console.log('⚠️ 这些是「文本命中」，不是可执行类别；T7-2 逐族裁决 zero-choice / needs-choice / needs-timing。');
  if (!stdoutOnly) console.log(`报告：${OUT}`);
}

if (require.main === module) main();
