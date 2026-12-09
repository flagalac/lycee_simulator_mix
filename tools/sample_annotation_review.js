#!/usr/bin/env node
/* T2-1 分层抽样：从三桶 + 卡种 + 关键能力关键词中抽复核样本。
 *
 * 用途：给 T2-2 审核代理一份**可复核的清单**（原文 + cid + 机器标定字段），
 *      逐条核对准确率 ≥95% 才把规则写进 review 表。
 * 纪律：本工具只读，不改 annotations / review 表；抽不到就如实记 0，不造样本。 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const ANN = path.join(ROOT, 'data', 'ability_annotations.json');
const OUT = path.join(ROOT, 'data', 'annotation_review_sample.json');

const db = JSON.parse(fs.readFileSync(ANN, 'utf8'));
const entries = Object.entries(db.annotations || {}).map(([key, v]) => ({ key, ...v }));

// 确定性采样：按 key 排序后等距取，保证每次跑结果一致（可复现）
function pickEven(pool, n) {
  if (pool.length <= n) return pool.slice();
  const sorted = pool.slice().sort((a, b) => a.key.localeCompare(b.key));
  const step = (sorted.length - 1) / (n - 1);
  const seen = new Set();
  const out = [];
  for (let i = 0; i < n; i++) {
    const idx = Math.round(i * step);
    if (!seen.has(idx)) { seen.add(idx); out.push(sorted[idx]); }
  }
  return out;
}
function brief(e) {
  return {
    key: e.key, cid: e.cid, ability_index: e.ability_index,
    ability_name: e.ability_name || null, raw_text: e.raw_text,
    status: e.status, auto_resolvable: e.auto_resolvable,
    runtime_kind: e.runtime_kind, card_type: e.card_type,
    era: e.era, src_type: e.src_type, process: e.process,
    timing: e.timing, modifiers: e.modifiers || [], record_role: e.record_role,
  };
}

const sections = [];
const pickedKeys = new Set();
function addSection(name, why, pool, n) {
  const picked = pickEven(pool, n);
  for (const e of picked) pickedKeys.add(e.key);
  sections.push({ section: name, why, pool_size: pool.length, sampled: picked.length, samples: picked.map(brief) });
}

const BUCKETS = ['activation', 'trigger', 'continuous'];
for (const rk of BUCKETS) {
  const pool = entries.filter(e => e.runtime_kind === rk);
  addSection('bucket:' + rk, '三桶各抽 10–20 条核对调度归类是否正确', pool, Math.min(20, Math.max(10, pool.length)));
}
for (const ct of ['EV', 'IT', 'AR']) {
  const pool = entries.filter(e => e.card_type === ct);
  addSection('card_type:' + ct, 'docs/39 §2.1 卡种处理（EV 起动 / IT·AR 双记录）', pool, Math.min(15, pool.length));
}
const MUST = [
  ['タックス', 'tax 需玩家付代价，不得自动'],
  ['ボーナス', '旧常時型瞬間的処理，应归 trigger'],
  ['ペナルティ', '旧常時型瞬間的処理，应归 trigger'],
  ['デッキ・ボーナス', '战斗结果时机，应归 trigger'],
  ['サイドアタック', '分型冲突，era/process 应 ambiguous'],
  ['空想具現化', 'EV 无宣言 modifier'],
];
for (const [kw, why] of MUST) {
  const pool = entries.filter(e =>
    String(e.raw_text || '').includes(kw) || String(e.ability_name || '').includes(kw));
  addSection('keyword:' + kw, why, pool, Math.min(10, pool.length));
}
// 人工标 manual_only 的全部纳入（核对「不可自动」判定是否仍成立）
addSection('status:manual_only', '人工已判不可自动，全量纳入核对',
  entries.filter(e => e.status === 'manual_only'), entries.filter(e => e.status === 'manual_only').length);

const result = {
  $schema_version: '1.0',
  $source: 'data/ability_annotations.json',
  $generated_at: new Date().toISOString().slice(0, 10),
  $note: '关键样本在已落盘数据中可能为 0（candidate 未落盘）——如实记 0，不造样本。T2-2 需回 unclassified 源补查。',
  source_total: entries.length,
  unique_sampled: pickedKeys.size,
  sections,
};
fs.writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n', 'utf8');
const missing = MUST.filter(([kw]) => !sections.find(s => s.section === 'keyword:' + kw).sampled)
  .map(([kw]) => kw);
console.log(`复核样本已生成: ${OUT}`);
console.log(`  源条目 ${entries.length} · 去重后抽样 ${pickedKeys.size} · 分组 ${sections.length}`);
console.log(`  ⚠️ 落盘中缺失的关键样本: ${missing.length ? missing.join('、') : '无'}`);
