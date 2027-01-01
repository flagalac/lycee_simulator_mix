'use strict';
/**
 * tools/ast_check.js — 效果 AST v1 解析器的断言脚本（第二期 · T-027，全新文件）
 *
 * 为什么是一个「只跑 PHP 自测再断言」的纯 Node 脚本：
 *   解析器在 PHP 侧（server/rules/ast.php），Node 里没有 PHP 运行时，所以 PHP 侧提供
 *   `--selftest` 输出 JSON，本脚本只负责**断言**。它不进 tools/collab.js verify 的三个脚本
 *   （第一期 e2e_check.js 还在返工，合并留到第三期，见 docs/29 §8）。
 *
 * 断言口径（每一条都是「不许放宽」的硬约束，不是风格偏好）：
 *   ① CH-0004 有 [T] 前置代价 → costed，**绝不许**被当成 draw 1 自动结算；
 *   ② EV-0656 / CH-2199 含「コストとして宣言する」→ costed，不得 auto；
 *   ③ EV-0292 的「コストとして宣言**されている**」是引用别人的代价 → 不得被误判 costed；
 *   ④ unknown / choice 必须带非空 raw（结算日志要写给玩家看，没原文等于什么都没说）；
 *   ⑤ 任何一条 case 的 ast 都必须是合法形状（可 json_encode 的数组，调用方不需判 null）。
 *
 * 用法：node tools/ast_check.js
 * 退出码：0 全绿 / 1 有失败 / 2 环境问题（php 跑不起来 / 输出不是 JSON）
 */

const path = require('path');
const { execFileSync } = require('child_process');

const PHP = process.env.PHP_BIN || 'php';
const AST_PHP = path.join(__dirname, '..', 'server', 'rules', 'ast.php');

const AUTO_TYPES = ['draw', 'discard', 'rest', 'wakeup', 'trash', 'seq'];
// AST v2（docs/32 §1 的 P3）：新增 trigger 节点（「〈条件〉とき、〈结果〉」）。
// ⚠️ trigger **不是 auto**：它的结果步只在玩家确认「条件已成立」后才处理（服务端没有时机状态机）。
//    所以它单独归一类，绝不并进 AUTO_TYPES —— 并进去就等于宣称「条件触发能自动结算」。
const ALL_TYPES = AUTO_TYPES.concat(['trigger', 'costed', 'choice', 'unknown']);
const REQ_KEYS = ['tap', 'self-rest', 'cost-declare'];

let pass = 0;
const fails = [];

function ok(name, cond, actual) {
  if (cond) { pass++; return true; }
  fails.push(`${name}\n    actual: ${JSON.stringify(actual)}`);
  return false;
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass++; return true; }
  fails.push(`${name}\n    expected: ${e}\n    actual:   ${a}`);
  return false;
}
function isIntIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
function die(msg) {
  console.log(`FAIL: ${msg}`);
  console.log('PASS 0 / FAIL 1');
  process.exit(2);
}

function runPhp(args) {
  let out;
  try {
    out = execFileSync(PHP, [AST_PHP].concat(args), {
      encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (e) {
    // --selftest 在 ok=false 时会以退出码 1 结束；此时 stdout 仍然是合法 JSON，必须照样解析
    if (e && typeof e.stdout === 'string' && e.stdout.trim() !== '') out = e.stdout;
    else die(`php 调用失败：${(e && (e.stderr || e.message)) || e}`);
  }
  try {
    return JSON.parse(out);
  } catch (e) {
    return die(`--selftest 输出不是合法 JSON：${String(out).slice(0, 300)}`);
  }
}

// ── 0. 取数据 ────────────────────────────────────────────────
const res = runPhp(['--selftest']);

// ── 1. 顶层结构 ──────────────────────────────────────────────
ok('res.ok 必须为 true（代表：无坏 AST / 无缺代表卡的 whole 规则 / 三档都出现）', res.ok === true, res.ok);
eq('res.version', res.version, 'ast-v1');
ok('res.cases 必须是数组', Array.isArray(res.cases), typeof res.cases);
if (!Array.isArray(res.cases)) die('res.cases 不是数组，无法继续断言');
ok('cases 数量 >= 40（任务卡要求 >= 40 条断言，本脚本每条 case 至少 4 条断言）', res.cases.length >= 40, res.cases.length);
ok('data/ast_rules.json 的 clause 规则 >= 10 条', res.rules && res.rules.clause >= 10, res.rules && res.rules.clause);
ok('data/ast_rules.json 的 whole 规则 >= 10 条', res.rules && res.rules.whole >= 10, res.rules && res.rules.whole);
ok('cost_marker 表非空（[T] / コストとして宣言する）', res.rules && res.rules.cost_marker >= 2, res.rules && res.rules.cost_marker);
ok('cost_prefix 表非空（このキャラを横に置く）', res.rules && res.rules.cost_prefix >= 1, res.rules && res.rules.cost_prefix);
ok('protect 表非空（静态限制 ≠ 选择）', res.rules && res.rules.protect >= 1, res.rules && res.rules.protect);
ok('choice 表非空', res.rules && res.rules.choice >= 1, res.rules && res.rules.choice);

// ── 2. 三档都必须出现（否则「三档区分」这件事没被验证） ───────
ok('selftest 覆盖 auto 档', res.tiers && res.tiers.auto > 0, res.tiers && res.tiers.auto);
ok('selftest 覆盖 costed 档', res.tiers && res.tiers.costed > 0, res.tiers && res.tiers.costed);
ok('selftest 覆盖 choice 档', res.tiers && res.tiers.choice > 0, res.tiers && res.tiers.choice);
ok('selftest 覆盖 unknown 档', res.tiers && res.tiers.unknown > 0, res.tiers && res.tiers.unknown);
eq('broken_ast 必须为空', res.broken_ast, []);
eq('missing_rep_rules 必须为空（每条 whole 规则都要在卡池里找到整段相同的代表卡）',
  res.missing_rep_rules, []);

// ── 3. 全卡池计数（事实报告，不是判据；用来防止「pool 数字凭空写」） ──
const pool = res.pool || {};
ok('pool.cards 应当等于卡池规模（>= 9000）', pool.cards >= 9000, pool.cards);
eq('pool 四档之和 == pool.cards',
  (pool.auto || 0) + (pool.costed || 0) + (pool.choice || 0) + (pool.unknown || 0), pool.cards);
ok('pool.auto 必须是实测值（本解析器 + 本表下全卡池 auto 卡数为 0，见报告）',
  Number.isInteger(pool.auto), pool.auto);

// ── 4. 每条 case 的形状不变量（形状错 = 调用方要判 null = 违约） ──
const byId = new Map();
for (const c of res.cases) {
  const id = String(c.id);
  ok(`case ${id}: id 不重复`, !byId.has(id), id);
  byId.set(id, c);

  ok(`case ${id}: kind 合法`, ['rule-whole', 'rule-clause', 'card', 'template'].includes(c.kind), c.kind);
  ok(`case ${id}: ast 必须是对象（不是 null / 不是标量）`,
    c.ast && typeof c.ast === 'object' && !Array.isArray(c.ast), c.ast);
  ok(`case ${id}: why 必须是非空说明（降级必须有理由，不许静默）`,
    typeof c.why === 'string' && c.why.length > 0, c.why);

  if (!c.ast || typeof c.ast !== 'object') continue;
  const t = c.ast.type;
  ok(`case ${id}: ast.type 合法`, ALL_TYPES.includes(t), t);

  if (t === 'unknown' || t === 'choice') {
    ok(`case ${id}: ${t} 必须带非空 raw`, typeof c.ast.raw === 'string' && c.ast.raw.length > 0, c.ast.raw);
  }
  if (t === 'draw' || t === 'discard') {
    ok(`case ${id}: ${t}.n 必须是确定数字 1..10`, isIntIn(c.ast.n, 1, 10), c.ast.n);
    // discard.from 有两个合法值：'hand'（手牌）与 'deck'（卡组）。
    // AST v2 的数量句式「〜のデッキを N 枚破棄する」产出 from:'deck'，
    // 早期这里写死 'hand' —— 那条断言在 v2 之后就成了错的，只因沙箱 EPERM 一直没跑到。
    if (t === 'discard') {
      ok(`case ${id}: discard.from 只能是 hand / deck`,
        c.ast.from === 'hand' || c.ast.from === 'deck', c.ast.from);
    }
  }
  if (t === 'rest' || t === 'wakeup' || t === 'trash') {
    eq(`case ${id}: ${t}.target`, c.ast.target, 'self');
  }
  if (t === 'seq') {
    ok(`case ${id}: seq.steps 至少 2 步`, Array.isArray(c.ast.steps) && c.ast.steps.length >= 2,
      c.ast.steps && c.ast.steps.length);
    for (const s of (c.ast.steps || [])) {
      ok(`case ${id}: seq 子步类型合法`, AUTO_TYPES.includes(s.type), s.type);
    }
  }
  if (t === 'costed') {
    ok(`case ${id}: costed.requires 非空数组`,
      Array.isArray(c.ast.requires) && c.ast.requires.length > 0, c.ast.requires);
    for (const r of (c.ast.requires || [])) {
      ok(`case ${id}: requires 键合法`, REQ_KEYS.includes(r), r);
    }
    ok(`case ${id}: costed.steps 必须是数组`, Array.isArray(c.ast.steps), c.ast.steps);
    ok(`case ${id}: costed 绝不带 raw（它不是「交回玩家」也不是「解析不了」，它是「标出来但别执行」）`,
      c.ast.raw === undefined, c.ast.raw);
    if (c.ast.unparsed !== undefined) {
      ok(`case ${id}: unparsed 必须是非空字符串数组`,
        Array.isArray(c.ast.unparsed) && c.ast.unparsed.length > 0
        && c.ast.unparsed.every(s => typeof s === 'string' && s.length > 0), c.ast.unparsed);
    }
  }
}

// ── 5. rule-whole / rule-clause 的可信度（代表卡与样本数） ─────
for (const c of res.cases) {
  if (c.kind === 'rule-whole') {
    ok(`${c.id}: whole 规则必须能在卡池里找到代表卡（reps >= 1）`, c.reps >= 1, c.reps);
    ok(`${c.id}: whole 规则必须带 cid`, typeof c.cid === 'string' && c.cid.length > 0, c.cid);
  }
  if (c.kind === 'rule-clause') {
    // 子句规则代表的是「句式」，其自身必须解析成 auto 单步（否则这条规则没意义）
    ok(`${c.id}: clause 规则自身必须是 auto 单步`, AUTO_TYPES.includes(c.ast && c.ast.type)
      && c.ast.type !== 'seq', c.ast && c.ast.type);
    ok(`${c.id}: clause 规则必须报告卡池中含该句式的卡数`, Number.isInteger(c.reps), c.reps);
  }
}

// ── 6. 4 张已知卡的定档（任务卡钦定，不许放宽） ───────────────
const KNOWN = {
  // CH-0004：带 [T] 前置 + 抽 1 → costed；**不许**当 draw 1 自动结算
  ch0004: { type: 'costed', requires: ['tap'], stepTypes: ['draw'], ns: [1] },
  // EV-0656：真实原文是「三句 + コストとして宣言する」→ 不得 auto
  ev0656: { type: 'costed', requires: ['cost-declare'], stepTypes: ['draw'], ns: [1] },
  // CH-2199：原文含「コストとして宣言する」（折叠空白后与「コスト として宣言する」同形）
  ch2199: { type: 'costed', requires: ['cost-declare'], stepTypes: [] },
  // EV-0292：「コストとして宣言されている」是引用别人的代价 → 不得 costed
  ev0292: { type: 'unknown' },
};

// 其余卡的定档（同样是「不许猜」的落点；由人复核过，写在 _notes 里）
const EXTRA = {
  ch0050:  { type: 'costed', requires: ['tap', 'cost-declare'] },
  ch0286:  { type: 'costed', requires: ['tap'], stepTypes: [] },
  it0059:  { type: 'unknown' },   // 「対象に指定できない」= 静态保护，不是选择
  ev0072:  { type: 'choice' },    // 「好きな順番」
  ev0255:  { type: 'unknown' },   // 目标是エリア
  ev0011c: { type: 'unknown' },   // 目标是「已宣言登场的角色」状态集合
  it0019:  { type: 'unknown' },   // 触发时机
  it0102:  { type: 'unknown' },   // 持续性状态改变
  ev0144:  { type: 'unknown' },   // 多句里第 1 句不认得 → 整张降级
  ev0249:  { type: 'unknown' },   // ランダム弃牌 ≠ 玩家挑一张
  ch0651:  { type: 'unknown' },   // 前两句可解析、第三句（手札上限）不可 → 整张降级，绝不只结算前两句
  zz0000:  { type: 'unknown' },   // 卡号不在卡库 → unknown(raw=无效果文本)
};

// 构造文本的形状
const TPL = {
  tpl_seq:      { type: 'seq', stepTypes: ['draw', 'discard'], ns: [1, 1] },
  tpl_tapdraw:  { type: 'costed', requires: ['self-rest'], stepTypes: ['draw'], ns: [1] },
  tpl_choice_n: { type: 'choice' },
  tpl_dekiru:   { type: 'choice' },   // ～できる 绝不当作「必须」
};

function checkPlan(id, plan) {
  const c = byId.get(id);
  if (!ok(`缺少 case: ${id}`, !!c, null)) return;
  const ast = c.ast || {};
  eq(`${id}: type`, ast.type, plan.type);
  if (plan.type === 'costed') {
    eq(`${id}: requires`, (ast.requires || []).slice().sort(), plan.requires.slice().sort());
    ok(`${id}: costed 不得被当成可自动结算的单步`, ast.type !== 'draw', ast.type);
  }
  if (plan.stepTypes) {
    eq(`${id}: steps[].type`, (ast.steps || []).map(s => s.type), plan.stepTypes);
  }
  if (plan.ns) {
    eq(`${id}: steps[].n`, (ast.steps || []).map(s => s.n), plan.ns);
  }
  if (plan.type === 'unknown' || plan.type === 'choice') {
    ok(`${id}: ${plan.type}.raw 非空`, typeof ast.raw === 'string' && ast.raw.length > 0, ast.raw);
  }
}

for (const id of Object.keys(KNOWN)) checkPlan(id, KNOWN[id]);
for (const id of Object.keys(EXTRA)) checkPlan(id, EXTRA[id]);
for (const id of Object.keys(TPL)) checkPlan(id, TPL[id]);

// 4 张已知卡的额外硬断言（防「形状对了但语义错了」）
const c0004 = byId.get('ch0004');
if (c0004 && c0004.ast) {
  ok('CH-0004 必须在 requires 里标出前置代价（[T] → tap）',
    (c0004.ast.requires || []).includes('tap'), c0004.ast.requires);
  ok('CH-0004 的 steps 里不许出现「自动结算」以外的分支（seq / choice）',
    c0004.ast.type === 'costed' && (c0004.ast.steps || []).every(s => AUTO_TYPES.includes(s.type)),
    c0004.ast);
}
const c0656 = byId.get('ev0656');
if (c0656 && c0656.ast) {
  ok('EV-0656 必须把解析不出来的句子记进 unparsed（否则等于谎报「全解析了」）',
    Array.isArray(c0656.ast.unparsed) && c0656.ast.unparsed.length >= 1,
    c0656.ast.unparsed);
  ok('EV-0656 绝不能是 draw（原文有三句 + 代价声明）', c0656.ast.type !== 'draw', c0656.ast.type);
}
const c2199 = byId.get('ch2199');
if (c2199 && c2199.ast) {
  ok('CH-2199 的 steps 必须为空（没有任何一句能整段命中 auto 词汇）',
    Array.isArray(c2199.ast.steps) && c2199.ast.steps.length === 0, c2199.ast.steps);
  ok('CH-2199 必须记录 unparsed', Array.isArray(c2199.ast.unparsed) && c2199.ast.unparsed.length > 0,
    c2199.ast.unparsed);
}
const c0292 = byId.get('ev0292');
if (c0292 && c0292.ast) {
  ok('EV-0292 不得因含「コストとして宣言」被判 costed',
    c0292.ast.type !== 'costed' && !(c0292.ast.requires || []).includes('cost-declare'), c0292.ast);
  ok('EV-0292 的 raw 必须保留原文（供结算日志提示「需手动处理」）',
    typeof c0292.ast.raw === 'string' && c0292.ast.raw.indexOf('コストとして宣言されている') >= 0,
    c0292.ast.raw);
}

// ── 6-b. AST v2：条件触发（trigger）的三条硬约束 ──────────────────
// docs/32 §1 的 P3 / docs/29 §9.2 第 2 条：给 AST 长 if/trigger 节点（拆条件触发 +1565 张）。
// 这里钉的不是「覆盖率」，而是**三条不许放宽的纪律**（AGENTS §0「不猜、不静默结算」）：
//   ① 正例：条件 + 可解析结果 → trigger，且 when 只含条件句（不许把能力名/代价行/前一句吞进来）；
//   ② 反例一：结果侧认不出 → 必须整条放弃（绝不执行半截），落回 unknown；
//   ③ 反例二：没有「とき、/場合、」边界 → 不是条件结构，不得误判成 trigger。
// ⚠️ trigger 不在 AUTO_TYPES 里：它的 then 只在玩家确认条件成立后手动处理，服务端不自动跑。
{
  const byTpl = id => (res.cases.find(c => c.id === id) || {}).ast;

  const okTrg = byTpl('tpl_trigger_ok');
  ok('AST v2 正例：条件 + 可解析结果 → type==="trigger"，when/then 都非空',
    !!okTrg && okTrg.type === 'trigger'
    && typeof okTrg.when === 'string' && okTrg.when.length > 0
    && Array.isArray(okTrg.then) && okTrg.then.length > 0,
    okTrg);
  ok('AST v2 正例：when 只含条件句（不得把前面的标题/代价行吞进来）',
    !!okTrg && okTrg.when === 'このキャラが登場したとき',
    okTrg && okTrg.when);
  ok('AST v2 正例：then 的第一步是 draw 1（结果侧确实被解析成动作，不是原文塞回去）',
    !!okTrg && Array.isArray(okTrg.then) && okTrg.then[0] && okTrg.then[0].type === 'draw' && okTrg.then[0].n === 1,
    okTrg && okTrg.then);

  const badTrg = byTpl('tpl_trigger_bad');
  ok('AST v2 反例：结果侧认不出 → 不得产出 trigger（宁可 unknown，不执行半截）',
    !!badTrg && badTrg.type !== 'trigger',
    badTrg);

  const ncTrg = byTpl('tpl_trigger_nocomma');
  ok('AST v2 反例：没有「とき、/場合、」边界 → 不是条件结构，不得误判 trigger',
    !!ncTrg && ncTrg.type !== 'trigger',
    ncTrg);

  // 全卡池里 trigger 必须真的出现（否则上面三条只是在验证一个从没被触发的分支）
  ok('AST v2：全卡池至少解析出 1 张 trigger（节点真的在跑，不是死代码）',
    (res.tiers.trigger || 0) >= 1,
    res.tiers.trigger);
}

// ── 6-c. AST v2：带数量的句式模式（整句词表装不下 N 的组合）──────────
// 只钉两件不许放宽的事：
//   ① 「する」收尾 = 确定执行，可以进 auto；
//   ② 「することができる」= **可选**效果，绝不能当必须执行（docs/29 §9.3「できる 一律不当必须」）。
{
  const byTpl = id => (res.cases.find(c => c.id === id) || {}).ast;
  const deckDisc = byTpl('tpl_num_deck');
  ok('AST v2 数量句式：「相手のデッキを N 枚破棄する」→ discard{from:"deck", who:"opp"}',
    !!deckDisc && deckDisc.type === 'discard' && deckDisc.from === 'deck' && deckDisc.who === 'opp' && deckDisc.n === 2,
    deckDisc);

  const mayDraw = byTpl('tpl_num_dekiru');
  ok('AST v2 数量句式：「〜することができる」是可选，**不得**被判成自动执行的 discard/draw（docs/29 §9.3）',
    !!mayDraw && mayDraw.type !== 'discard' && mayDraw.type !== 'draw',
    mayDraw);

  const randDisc = byTpl('tpl_num_hand');
  ok('AST v2 数量句式：「相手の手札をランダムに N 枚破棄する」→ discard{from:"hand", who:"opp", random:true}',
    !!randDisc && randDisc.type === 'discard' && randDisc.from === 'hand' && randDisc.who === 'opp'
    && randDisc.random === true && randDisc.n === 2,
    randDisc);
}

// ── 6-d. continuous 不得落入一次性 op（docs/39 §2 桶表 / docs/40 T4-4·T4-5）──
// continuous 是**运行时派生重算桶**（api.php 的 recomputeContinuous），不是一次性可结算 op。
// docs/39 §2 明写「continuous → 一次性 op（写成 op 即错，必须是派生重算）」。
// 这里做源码级守门：任何把 continuous 塞进 AST/effects 的一次性 op 白名单，
// 或把它接进 applyOps 的 case 的行为，都会让「持续能力」被当成抽/弃/破弃一次执行 → 立即红。
// ⚠️ 不靠「文档契约」猜：字段名/集合直接从真实 PHP 源码里提取再断言。
{
  const cfs = require('fs');
  const srcAst = cfs.readFileSync(path.join(__dirname, '..', 'server', 'rules', 'ast.php'), 'utf8');
  const srcFx = cfs.readFileSync(path.join(__dirname, '..', 'server', 'rules', 'effects.php'), 'utf8');
  const srcApi = cfs.readFileSync(path.join(__dirname, '..', 'server', 'api.php'), 'utf8');

  // ① ast.php 三处一次性 op 白名单（池统计 / selftest 分档 / CSV 扫描）都不得含 continuous。
  const autoLists = srcAst.match(/\$autoTypes\s*=\s*\[[^\]]*\]/g) || [];
  ok('ast.php 必须保留 $autoTypes 一次性 op 白名单（>=3 处，否则闸门锁不住）', autoLists.length >= 3, autoLists.length);
  ok('ast.php 的 $autoTypes 不得含 continuous（持续能力写成 op 即错）',
    autoLists.length >= 3 && autoLists.every(x => !/'continuous'|"continuous"/.test(x)), autoLists);

  // ② effects.php 的执行侧白名单同样不得含 continuous。
  const fxList = (srcFx.match(/const\s+EFFECT_AUTO_TYPES\s*=\s*\[[^\]]*\]/) || [''])[0];
  ok('effects.php 的 EFFECT_AUTO_TYPES 不得含 continuous',
    !!fxList && !/'continuous'|"continuous"/.test(fxList), fxList);

  // ③ 本脚本自己的「一次性 op」口径也不得含 continuous（自检一致性）。
  ok('ast_check 的 AUTO_TYPES（一次性 op 口径）不得含 continuous',
    !AUTO_TYPES.includes('continuous'), AUTO_TYPES);

  // ④ continuous 的派生重算只作为读侧函数存在，不接 applyOps 的一次性 op case。
  ok('api.php 不得存在 case continuous 一次性 op', !/case\s+'continuous'\s*:/.test(srcApi),
    (srcApi.match(/case\s+'continuous'\s*:/g) || []));
  const contCalls = srcApi.match(/recomputeContinuous\s*\(\s*\$r\s*\)/g) || [];
  // 读侧三处：battleStat 默认取数 + battleResolve 批量预计算一次后传 $contCache
  //          + sanitize 为公开场上正面角色派生只读 bs（T-065 Q1=A，同样读侧、不回写 $r）。
  // 其余任何位置（尤其 applyOps 的 case 分支）再调用就是写侧污染或重复扫场。
  const bsAt = srcApi.indexOf('function battleStat(');
  const bsEnd = bsAt < 0 ? -1 : srcApi.indexOf('\nfunction ', bsAt + 10);
  const battleStatBody = bsAt < 0 ? '' : srcApi.slice(bsAt, bsEnd < 0 ? undefined : bsEnd);
  ok('recomputeContinuous 必须是独立派生函数，且只在读侧取数（battleStat 默认 + battleResolve 预计算 + sanitize 派生 bs）',
    /function\s+recomputeContinuous\s*\(/.test(srcApi)
      && contCalls.length === 3
      && /recomputeContinuous\s*\(\s*\$r\s*\)/.test(battleStatBody)
      && !/case\s+'[^']+'[\s\S]{0,300}recomputeContinuous\s*\(/.test(srcApi),
    srcApi.match(/recomputeContinuous\s*\([^)]*\)/g) || []);
}


// ── 6-e. 分类器「自我使用限制句」守门（docs/40 P7l）──────────────────────
// 「バトル中に使用できない」「相手の宣言に対応して使用できない」禁止的是**这个能力自身的
// 使用时机** → 说明它本来就有「宣言使用」→ 起动型(activation)。
// P7l 之前这类卡被后续「〜したとき」次级从句抢走 → 误判 trigger（8 条），
// 或动作动词不在 ONE_SHOT_VERBS 里 → 误落 continuous（12 条）。两族共 20 条。
// ⚠️ 按卡名限制他人的句子（「自分の「話題の美人広報」は使用できない」）不是自身类型 → 必须排除。
// 这里用**真实卡文**现场跑分类器，而不是断言源码字符串 —— 正则改了没删函数也能被抓到。
{
  const srcAnno = require('fs').readFileSync(path.join(__dirname, 'annotate_effects.js'), 'utf8');
  ok('annotate_effects.js 必须保留 hasSelfUseRestriction（自我使用限制句判据）',
    /function\s+hasSelfUseRestriction\s*\(/.test(srcAnno), false);
  ok('decideBucket 必须调用 hasSelfUseRestriction（否则判据成为死代码）',
    /hasSelfUseRestriction\(sigText\)/.test(srcAnno), false);
  ok('hasSelfUseRestriction 必须排除按卡名限制他人的句子（」は使用できない）',
    /」は使用できない/.test(srcAnno), false);

  let anno = null;
  try { anno = require(path.join(__dirname, 'annotate_effects.js')); } catch (e) { anno = null; }
  let pool = [];
  try { pool = anno ? anno.extractAbilitiesFromPhp() : []; } catch (e) { pool = []; }
  if (!pool.length) die('读不到 server/abilities.php 的能力池，无法断言分类器桶');

  const kindOf = (cid, idx) => {
    const item = pool.find(x => x.cid === cid && x.ability_index === idx);
    if (!item) return 'MISSING';
    const recs = anno.classifyAbilityRecords(item, item.cid);
    return recs.map(r => r.runtime_kind).join('+');
  };
  // ① 自我使用限制句族 → 必须全部 activation
  const USE_RESTRICTED = [
    ['CH-1914', 1], ['CH-2496', 1], ['CH-2491', 0], ['CH-2384', 1],
    ['CH-2384A', 1], ['CH-5525', 2], ['CH-1106', 0], ['CH-4748', 2],
    ['CH-0934', 0], ['CH-1622', 1], ['CH-4299', 1], ['CH-4843', 0]
  ];
  eq('自我使用限制句族必须判 activation（不得被次级从句抢成 trigger，也不得兜底成 continuous）',
    USE_RESTRICTED.map(([c, i]) => `${c}#${i}=${kindOf(c, i)}`),
    USE_RESTRICTED.map(([c, i]) => `${c}#${i}=activation`));
  // ② 反例：按卡名限制他人 → 不得被判成自身起动型（保持 continuous 的授予型效果）
  const NAMED_RESTRICTED = [['CH-5006', 2], ['CH-5006B', 2], ['CH-5006K', 2]];
  eq('按卡名限制他人的句子不得把授予型效果翻成 activation（CH-5006 系）',
    NAMED_RESTRICTED.map(([c, i]) => `${c}#${i}=${kindOf(c, i)}`),
    NAMED_RESTRICTED.map(([c, i]) => `${c}#${i}=continuous`));
}

// ── 7. CLI 其它模式必须与 selftest 一致（否则「接口」和「自测」是两套东西） ──
const tplClause1 = res.cases.find(c => c.id === 'rule_clause_1');
if (tplClause1) {
  const viaText = runPhp(['--text', tplClause1.text]);
  eq('--text 模式与 selftest 对同一条句式给出一致结果', viaText.ast, tplClause1.ast);
  eq('--text 模式回显原文', viaText.text, tplClause1.text);
}
for (const cid of ['CH-0004', 'EV-0292', 'CH-2199']) {
  const viaCid = runPhp(['--cid', cid]);
  const caseAst = res.cases.find(c => c.cid === cid);
  eq(`--cid ${cid} 与 selftest 结果一致`, viaCid.ast, caseAst && caseAst.ast);
  eq(`--cid ${cid} 回显卡号`, viaCid.cid, cid);
}

// ── 汇总 ────────────────────────────────────────────────────
// ── 特殊能力标注文件（B 路线）与 ast.php 的一致性守门 ────────────────────
// 目的：防止「标注数据」与「生产解析器」悄悄分叉。
// 规则：标注里每条 auto_resolvable=true 的条目，其 op 必须落在 effects.php 能执行的集合内，
//       且不能带 unparsed 残留子句 —— 否则就是「标注说能执行，引擎却执行不了」。
{
  const annFs = require('fs');
  const annPath = path.join(__dirname, '..', 'data', 'ability_annotations.json');
  if (annFs.existsSync(annPath)) {
    let ann = null;
    try { ann = JSON.parse(annFs.readFileSync(annPath, 'utf8')); } catch (e) { ann = null; }
    eq('标注文件是合法 JSON', !!ann, true);
    if (ann) {
      const AUTO_OPS = new Set(['draw', 'discard', 'rest', 'wakeup', 'trash']);
      const entries = Object.values(ann.annotations || {});
      // P7h：seq / 单步 AST 记录没有 effects 字段（效果在 ast.steps 里），
      // 只看 effects 会把它们误判成「没有可执行 op」。这里与 annotate_effects.astEffectOps 同口径摊平。
      const opsOf = (e) => {
        if (Array.isArray(e.effects) && e.effects.length) return e.effects.map((x) => String(x.op));
        const a = (e.ast && typeof e.ast === 'object') ? e.ast : {};
        if (a.type === 'seq' && Array.isArray(a.steps)) return a.steps.map((s) => String((s || {}).type));
        if (['draw', 'discard', 'rest', 'wakeup', 'trash'].includes(String(a.type))) return [String(a.type)];
        return null;
      };
      const badOp = entries.filter(e => {
        if (!e.auto_resolvable) return false;
        const ops = opsOf(e);
        return !ops || !ops.length || !ops.every((op) => AUTO_OPS.has(op));
      });
      eq('标注里 auto_resolvable 的条目 op 全部是引擎可执行的动作', badOp.length, 0);
      const badUnparsed = entries.filter(e => e.auto_resolvable
        && e.ast && Array.isArray(e.ast.unparsed) && e.ast.unparsed.length);
      eq('标注里 auto_resolvable 的条目不带 unparsed 残留子句', badUnparsed.length, 0);
      const hasSchema = typeof ann.$schema_version === 'string' && ann.$schema_version !== '';
      eq('标注文件带 $schema_version', hasSchema, true);
      const g = ann.$generated || {};
      eq('标注文件带 $generated.source_total（统计基数）', Number(g.source_total) > 0, true);
      console.log(`标注：条目 ${entries.length} / 基数 ${g.source_total} `
        + `可执行 ${g.auto_resolvable} 未分类 ${g.unclassified}`);
    }
  } else {
    console.log('（未生成 data/ability_annotations.json，跳过标注一致性检查）');
  }
}

console.log(`PASS ${pass} / FAIL ${fails.length}`);
if (fails.length) {
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log(`cases ${res.cases.length}｜tiers auto=${res.tiers.auto} costed=${res.tiers.costed} `
  + `choice=${res.tiers.choice} unknown=${res.tiers.unknown}｜rules clause=${res.rules.clause} `
  + `whole=${res.rules.whole}｜pool ${res.pool.cards} 张 auto=${res.pool.auto}`);
process.exit(0);
