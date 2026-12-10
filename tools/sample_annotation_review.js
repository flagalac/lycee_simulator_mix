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

/* ── P7 补：全量池抽样源 ────────────────────────────────────────────────────
   根因：原工具只读「已落盘」的 annotations，而落盘的只有 1626 条（source_total 12044 的 13.5%）。
   未落盘的 10918 条 `auto_resolvable=false` → 不落盘 → **任何分组都抽不到它们**。
   后果（P7 实测）：continuous 桶 1676 条**一条都抽不到**（pool=0），
   IT/AR/サイドアタック/空想具現化 同理 —— 这些分组从来没被复核过。
   修法：直接调分类器跑全量池，另开一组「unlanded:」抽样。
   ⚠️ 全量池需要 PHP（extractAbilitiesFromPhp）；取不到就跳过该组，不造样本。 */
let fullPool = [];
let fullPoolErr = null;
try {
  const ann = require(path.join(ROOT, 'tools', 'annotate_effects.js'));
  const abilities = ann.extractAbilitiesFromPhp();
  for (const item of abilities) {
    const recs = ann.classifyAbilityRecords(item);
    recs.forEach((r, i) => {
      const role = r.record_role || 'single';
      const key = role === 'single' ? `${item.cid}#${item.ability_index}` : `${item.cid}#${item.ability_index}@${role}`;
      fullPool.push({
        key, cid: item.cid, ability_index: item.ability_index,
        ability_name: item.ability_name || null,
        /* 🚨 P7c 修：这里必须用**记录自己的** raw_text，不是整条原文。
           IT/AR 拆文本后，动作记录只含「装備/配置/使用」声明形子句，效果记录只含其余子句。
           旧写法给所有记录都填整条原文 → 审核代理拿动作记录去比「整条文本里有触发语义」，
           判成错 —— 上一轮 14 条桶错**全部**是这个展示口径造成的假错（实测）。 */
        raw_text: r.raw_text,
        full_raw_text: item.raw_text,
        status: 'unlanded', auto_resolvable: r.auto_resolvable,
        runtime_kind: r.runtime_kind, card_type: r.card_type,
        era: r.era, src_type: r.src_type, process: r.process,
        timing: r.timing, modifiers: r.modifiers || [], record_role: role,
        unresolvable_reason: r.unresolvable_reason || null
      });
    });
  }
} catch (e) {
  fullPoolErr = e && e.message ? e.message : String(e);
}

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
    /* 整条原文（仅 IT/AR 拆文本记录与原文不同，供对照） */
    full_raw_text: e.full_raw_text || null,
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

/* ── P7 补：未落盘部分（真正没被复核过的那 86.5%）────────────────────────
   落盘组只覆盖 13.5%。这一组直接从全量池抽，让 continuous / IT / AR 这些
   pool=0 的分组第一次进入复核视野。 */
if (fullPool.length) {
  const landedKeys = new Set(entries.map(e => e.key));
  const unlanded = fullPool.filter(e => !landedKeys.has(e.key));

  for (const rk of BUCKETS) {
    const pool = unlanded.filter(e => e.runtime_kind === rk);
    addSection('unlanded:bucket:' + rk, '【未落盘】全量池中该桶的记录 —— 落盘组永远抽不到的部分',
      pool, Math.min(20, Math.max(10, pool.length)));
  }
  for (const ct of ['EV', 'IT', 'AR']) {
    const pool = unlanded.filter(e => e.card_type === ct);
    addSection('unlanded:card_type:' + ct, '【未落盘】docs/39 §2.1 卡种处理',
      pool, Math.min(15, pool.length));
  }
  /* ── P7c 补：IT/AR 动作记录全量纳入 ───────────────────────────────────────
     P7c 把 IT/AR 改成「按文本拆」：动作记录只保留「装備/配置/使用」**声明形**子句，
     全池只有 82 条 —— 数量小但正是上一轮审核 14 条全错的所在。
     所以这一组**不抽样、全量纳入**（每条都要有人看过）。 */
  {
    const pool = unlanded.filter(e => e.record_role === 'action');
    addSection('unlanded:record_role:action', '【未落盘】IT/AR 装备/配置/使用**声明形**子句（数量少，全量纳入）',
      pool, pool.length);
  }
  {
    const pool = unlanded.filter(e => e.record_role === 'effect');
    addSection('unlanded:record_role:effect', '【未落盘】IT/AR 效果本体（自身分桶，非硬编码 continuous）',
      pool, Math.min(40, pool.length));
  }
  for (const [kw, why] of MUST) {
    const pool = unlanded.filter(e =>
      String(e.raw_text || '').includes(kw) || String(e.ability_name || '').includes(kw));
    addSection('unlanded:keyword:' + kw, '【未落盘】' + why,
      pool, Math.min(10, pool.length));
  }
}

const result = {
  $schema_version: '1.1',
  $source: 'data/ability_annotations.json',
  $generated_at: new Date().toISOString().slice(0, 10),
  $note: '「unlanded:」开头的分组来自全量池（source_total 12044 条）而非落盘文件 —— '
    + '落盘只有 1626 条（13.5%），continuous/IT/AR 等分组在落盘池里恒为 0，从未被复核。'
    + '关键样本若在两侧都为 0，如实记 0，不造样本。',
  source_total: entries.length,
  full_pool_total: fullPool.length,
  full_pool_error: fullPoolErr,
  unique_sampled: pickedKeys.size,
  sections,
};
fs.writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n', 'utf8');
const missing = MUST.filter(([kw]) => !sections.find(s => s.section === 'keyword:' + kw).sampled)
  .map(([kw]) => kw);
console.log(`复核样本已生成: ${OUT}`);
console.log(`  源条目 ${entries.length} · 去重后抽样 ${pickedKeys.size} · 分组 ${sections.length}`);
console.log(`  ⚠️ 落盘中缺失的关键样本: ${missing.length ? missing.join('、') : '无'}`);
