/**
 * 文档数字守门：docs 里那些「卡池实测 N 张」是**决策依据**
 * （例如「チャージ 0 张 → 不立项」）。卡池一旦变化，那些决策的根据就悄悄失效了，
 * 而文档不会自己变红。
 *
 * 这里把几处关键数字锁进代码：实测值与文档声明不符就报红，
 * 提示「要么更新文档、要么更新这条决策」。与 `collab verify` 的 AGENTS 基线校验同一思路：
 * **文档写错了比没写更危险。**
 *
 * 用法：node tools/docs_claims_check.js
 * 退出码：0 全部一致 / 1 有漂移
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const CARDS = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'cards.json'), 'utf8')).cards;
const ids = Object.keys(CARDS);
// ⚠️ 效果文本字段是 `eff`（不是 ab/text）。卡名是 `n`。别猜字段名 —— AGENTS §5 第 1 条。
const textOf = (cid) => {
  const c = CARDS[cid] || {};
  return String(c.eff || '') + '\n' + String(c.n || '');
};
const countText = (kw) => ids.filter((cid) => textOf(cid).includes(kw)).length;
const countField = (f) => ids.filter((cid) => CARDS[cid] && CARDS[cid][f] !== undefined).length;

/* 每条：[文档出处, 说明, 文档声称的值, 实测函数, 决策影响] */
const CLAIMS = [
  ['docs/34 §P-D', 'チャージ（卡面提到）', 0, () => countText('チャージ'),
    '0 张是「不立项」的唯一依据；一旦有卡引用，A4 就要重新评估'],
  ['docs/34 §3.5', '「ダウンしたとき」（诱发）', 113, () => countText('ダウンしたとき'),
    '这三条数字是「ダウン 必须是独立标记」的论据'],
  ['docs/34 §3.5', '「ダウンしない」（防止）', 66, () => countText('ダウンしない'),
    '同上 —— 需要在破弃前拦截'],
  ['docs/34 §3.5', '「ダウンするとき」（置换）', 114, () => countText('ダウンするとき'),
    '同上 —— 需要在破弃前介入'],
  ['docs/34 §2 A1', 'シールド（卡面提到）', 6, () => countText('シールド'),
    'A1 シールド区 的受影响卡数'],
  ['docs/34 §P-D', '手札宣言能力', 0, () => countText('手札宣言能力'),
    '0 张 → 0226 不立项'],
  ['docs/34 §P-D', '切札', 0, () => countText('切札'),
    '0 张 → 1200 不立项'],
  ['docs/34 §P-D', '常時型', 0, () => countText('常時型'),
    '0 张 → 0903 不立项'],
  ['docs/34 §P-D', 'コスト型', 0, () => countText('コスト型'),
    '0 张 → 0904 不立项'],
  /* ⚠️ 这一条是**结构性**判断而不是文本计数：docs/34 §P-D 说「チーム 0 张」。
     注意不能拿「チーム」做子串搜索 —— CH-3098/CH-3098A 的能力名叫「チームオーダー」，
     会被误算成 2 张（本轮实测踩到）。规则书 0225 指的是**卡牌属性字段**，
     而卡记录里根本没有 team 字段，所以正确判据是「字段不存在」。 */
  ['docs/34 §P-D', 'チーム（卡牌属性字段 team）', 0, () => countField('team'),
    '卡记录无 team 字段 → 0225 不立项（不要用子串搜「チーム」，会撞到能力名「チームオーダー」）'],
];

let fail = 0;
console.log('文档数字守门：核对 docs 里「卡池实测 N 张」类声明');
console.log('卡池总数：' + ids.length + '\n');
for (const [where, label, claimed, actualFn, why] of CLAIMS) {
  const actual = actualFn();
  const ok = actual === claimed;
  if (!ok) fail++;
  console.log(`${ok ? '✓' : '✗'} ${label.padEnd(26)} 文档 ${String(claimed).padStart(5)} / 实测 ${String(actual).padStart(5)}   [${where}]`);
  if (!ok) {
    console.log(`    → 决策依据失效：${why}`);
    console.log('    → 要么改文档声明，要么重新评估该决策；不要只改这一行代码糊过去');
  }
}

/* ══ 第二类：**契约结构**声明 ══
   为什么需要：2026-12-09 一天内就发现两起「文档写的字段/取值与实现不符」
   （`docs/34` 的 phase→ph；`docs/28` 的 window 三值/`card` 单数）。
   这类漂移会让后来者写出**死分支**，而且不报错。这里把几条最容易被误用的锁住。 */
const API = fs.readFileSync(path.join(ROOT, 'server', 'api.php'), 'utf8');
const CONTRACTS = [
  {
    where: 'docs/28 §3.1',
    label: 'chain.window 只有 response / resolve',
    run() {
      const vals = new Set();
      for (const m of API.matchAll(/\[['"]window['"]\]\s*=\s*['"](\w+)['"]/g)) vals.add(m[1]);
      for (const m of API.matchAll(/['"]window['"]\s*=>\s*['"](\w+)['"]/g)) vals.add(m[1]);
      const got = [...vals].sort();
      const want = ['resolve', 'response'];
      return { ok: JSON.stringify(got) === JSON.stringify(want), detail: JSON.stringify(got) };
    },
    why: '初稿里的 declare 状态不存在（链是「有人宣言时才建」，建时已是 response）。'
      + '写 if (window === \'declare\') 会是一条永不成立的分支',
  },
  {
    where: 'docs/28 §3.1',
    label: 'chain 条目 card（卡号）与 cards（数组）并存',
    run() {
      // ⚠️ 别写成「有 cards 就不该有 card」：第一版守门这么写，结果报红 ——
      //    因为条目里两个键**都有**（card=第一张卡号，cards=同批全部）。
      //    是守门反过来纠正了文档里的错误描述（我差点把 card 删掉）。
      const hasPlural = /['"]cards['"]\s*=>\s*\$cards0/.test(API) || /['"]cards['"]\s*=>\s*\$cards0/.test(API);
      const hasSingular = /['"]card['"]\s*=>\s*\$cardId/.test(API);
      return { ok: hasPlural && hasSingular, detail: `cards=>$cards0=${hasPlural} card=>$cardId=${hasSingular}` };
    },
    why: 'docs/31 §2.2 落地「多张同批宣言（角色+道具）」时**新增**了 cards 数组，'
      + 'card（第一张卡号）保留不变。只留一个就会丢信息：'
      + '没有 cards 拿不到同批道具；没有 card 则不知道条目的主卡是什么',
  },
  {
    where: 'docs/31 §2.2（2026-12-10 废止多张同批）',
    label: '单张宣言已生效（chainBatchCheck 拒 >1，chainMountItems 不存在）',
    run() {
      // 规则 0810 / 0814：角色登场与道具装备是两个独立行动；
      // 「角色 + 道具同批宣言」在 2026-12-10 复核后废止（cea6f16）。
      const rejectsMulti = API.includes('chainBatchCheck(') && API.includes('一次宣言只能指定一张卡');
      const noMount = !API.includes('chainMountItems(');
      return {
        ok: rejectsMulti && noMount,
        detail: `chainBatchCheck+拒多张=${rejectsMulti} chainMountItems 已删=${noMount}`,
      };
    },
    why: '若 chainBatchCheck 的「>1 张」拒绝被删、或 chainMountItems 又被加回来，'
      + '说明「同批挂载」被静默回退 —— 那会让道具绕过「对场上已有角色单独宣言」的规则 0814。'
      + 'docs/28 §6.2 与 docs/31 §2.2 同步改写；不要再照旧多张契约实现',
  },
  {
    where: 'docs/32 §1 P1',
    label: '费用属性匹配仍在（costMatchError）',
    run() {
      const ok = API.includes('costMatchError(');
      return { ok, detail: 'costMatchError' };
    },
    why: 'docs/32 §1 把 P1 列为未完成，实际已在 §3.1 收口。'
      + '若 costMatchError 消失，说明属性匹配被回退 —— 那时「支付卡颜色不对也能过」会悄悄回来',
  },
  {
    where: 'docs/32 §1 P2',
    label: '角色能力对应仍在（chainAbilityEntry + respond.ability）',
    run() {
      const ok = API.includes('chainAbilityEntry(') && /\[['"]ability['"]\]/.test(API);
      return { ok, detail: 'chainAbilityEntry + op.ability' };
    },
    why: 'docs/32 §1 把 P2 列为未完成，实际由 §9/§10 交付。'
      + '若消失，规则 1105 的「具对应能力的角色可对应」这条就断了',
  },
  {
    where: 'docs/14 §3',
    label: 'DataStore 的业务方法齐全（15 个）',
    run() {
      const STORE = fs.readFileSync(path.join(ROOT, 'server', 'store.php'), 'utf8');
      const i0 = STORE.indexOf('interface DataStore');
      const seg = STORE.slice(i0, i0 + 3000);
      const methods = [...new Set([...seg.matchAll(/public function (\w+)\(/g)].map((m) => m[1]))]
        .filter((m) => m !== '__construct');
      const missing = methods.filter((m) => !new RegExp('function ' + m + '\\s*\\(').test(STORE));
      return { ok: methods.length >= 15 && missing.length === 0, detail: `${methods.length} 个方法, 缺 ${JSON.stringify(missing)}` };
    },
    why: 'docs/14 §3 的数据模型是账号/卡组/会话三层，方法少一个就有功能静默缺失；'
      + 'store_parity_check 只比「两个后端一致」，不比「接口完整」',
  },
  {
    where: 'docs/14 §11.5',
    label: 'act=user / act=deck 两个入口都在',
    run() {
      const ok = /['"]user['"]/.test(API) && /['"]deck['"]/.test(API);
      return { ok, detail: 'act=user + act=deck' };
    },
    why: 'docs/14 §4 的整层前端依赖这两个 act；少一个 = 登录或卡组库整块不可用',
  },
  {
    where: 'docs/14 §11.4',
    label: 'store_conformance 覆盖 DataStore 全部方法',
    run() {
      const STORE = fs.readFileSync(path.join(ROOT, 'server', 'store.php'), 'utf8');
      const CONF = fs.readFileSync(path.join(ROOT, 'tools', 'store_conformance.php'), 'utf8');
      const i0 = STORE.indexOf('interface DataStore');
      const seg = STORE.slice(i0, i0 + 3000);
      const methods = [...new Set([...seg.matchAll(/public function (\w+)\(/g)].map((m) => m[1]))]
        .filter((m) => m !== '__construct');
      const uncovered = methods.filter((m) => !new RegExp('->' + m + '\\s*\\(').test(CONF));
      return { ok: uncovered.length === 0, detail: `未覆盖 ${JSON.stringify(uncovered)}` };
    },
    why: 'conformance 要连 MySQL 才能跑（本机没有 3306，平时不执行），'
      + '所以「新加了一个 DataStore 方法却忘了加对撞」会长期没人发现 —— '
      + '两个后端在那条方法上是否等价，就再也没人验过了',
  },
  {
    where: 'docs/29 §3',
    label: 'AST 分级是四档（auto/costed/choice/unknown）',    run() {
      const AST = fs.readFileSync(path.join(ROOT, 'server', 'rules', 'ast.php'), 'utf8');
      const i = AST.indexOf('function ast_pool_stats');
      if (i < 0) return { ok: false, detail: '找不到 ast_pool_stats' };
      const seg = AST.slice(i, i + 700);
      const m = seg.match(/\$out\s*=\s*\[([^\]]+)\]/);
      if (!m) return { ok: false, detail: '找不到桶初始化' };
      const buckets = [...m[1].matchAll(/'(\w+)'\s*=>/g)].map((x) => x[1]).filter((x) => x !== 'cards').sort();
      const want = ['auto', 'choice', 'costed', 'unknown'];
      return { ok: JSON.stringify(buckets) === JSON.stringify(want), detail: JSON.stringify(buckets) };
    },
    why: 'docs/29 §3 自称「效果分级的**唯一口径**」，原文却只写了三档（漏 costed）。'
      + '漏掉它会让「非 auto 就是 choice/unknown」看起来成立，'
      + '但 costed 的处置与 unknown 不同（costed+cost-declare 可执行 steps，unknown 永远不执行）',
  },
  {
    where: 'docs/36 §3 D4',
    label: 'サポート 加值按**回合**（不是 2005 的按位置）',
    run() {
      const i = API.indexOf('function supportApply');
      if (i < 0) return { ok: false, detail: '找不到 supportApply' };
      const seg = API.slice(i, i + 2600);
      /* 逐行看「决定 key 的那一行」——
         不要用跨括号的大正则：`(sstr($r['turn']['tp'] ?? '') === $seat) ? 'ap' : 'dp'`
         里有两个 `)`，`[^)]*` 过不去（第一版守门就是这么误报的）。 */
      const keyLine = (seg.split('\n').find((l) => /\$key\s*=/.test(l)) || '');
      const byTurn = /turn/.test(keyLine) && /'ap'/.test(keyLine) && /'dp'/.test(keyLine);
      const byPos = /battleIsAF/.test(keyLine);
      return { ok: byTurn && !byPos, detail: '行: ' + keyLine.trim().slice(0, 70) };
    },
    why: 'OVERTURE 规则书「▽サポート能力値の決定」明写「自ターン中 → ＡＰ / 相手ターン中 → ＤＰ」；'
      + '而 2005 旧版是「按目标位置 AF→AP / DF→DP」（docs/36 D4）。'
      + '本项目目标是 OVERTURE，**曾经实现的是旧口径**（2026-12-09 修正）。'
      + '行为由 e2e SP-03/SP-04 钉住（两条的取值让两种口径给出相反结果）',
  },
  {
    where: 'docs/39 §2 / docs/40 T1-1',
    label: '三桶元数据 schema 落盘齐全（8 字段）',
    run() {
      const ANN = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'ability_annotations.json'), 'utf8'));
      const entries = Object.values(ANN.annotations || {});
      const need = ['runtime_kind', 'card_type', 'era', 'src_type', 'process', 'timing', 'modifiers', 'record_role'];
      const missing = {};
      let checked = 0;
      for (const e of entries) {
        if (e.status !== 'verified' && e.status !== 'manual_only') continue;
        checked++;
        for (const f of need) {
          // timing 允许 null（docs/39 §2：只有 trigger 必填，其余桶无 timing）
          if (!(f in e) || (e[f] == null && f !== 'timing')) missing[f] = (missing[f] || 0) + 1;
        }
      }
      // 分布是「基调」不是「定量」：只锁取值合法，不锁张数（T2 审核后张数本来会变）。
      const badKind = entries.filter(e => !['activation', 'trigger', 'continuous'].includes(e.runtime_kind)).length;
      const badType = entries.filter(e => !['CH', 'EV', 'IT', 'AR'].includes(e.card_type)).length;
      const badTiming = entries.filter(e => e.runtime_kind === 'trigger' && !(typeof e.timing === 'string' && e.timing.length)).length;
      const ok = checked > 0 && Object.keys(missing).length === 0 && badKind === 0 && badType === 0 && badTiming === 0;
      return { ok, detail: `已核 ${checked} 条, 缺字段 ${JSON.stringify(missing)}, 非法桶 ${badKind}, 非法卡种 ${badType}, trigger无timing ${badTiming}` };
    },
    why: 'docs/39 §2 的三桶 schema 是 T4 执行层调度依据；字段缺失会让 --stats 显示 100% unknown，'
      + '而引擎按 runtime_kind 分流时会静默走错桶。T1-2 曾因 preserved 分支未回填踩过这个坑',
  },
  {
    where: 'docs/40 T1-2',
    label: '审核结论未被 T1-2 改写（verified/manual 键数）',
    run() {
      const ANN = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'ability_annotations.json'), 'utf8'));
      const entries = Object.values(ANN.annotations || {});
      const verified = entries.filter(e => e.status === 'verified').length;
      const manual = entries.filter(e => e.status === 'manual_only').length;
      // T1-2 前基线：verified 1608 / manual 18（回归实测 1626/1626 键+hash 不变）。
      // 后续 T2 只会**增加** verified（candidate 升格），绝不会让这两个数下降。
      const ok = verified >= 1608 && manual >= 18 && verified + manual <= entries.length;
      return { ok, detail: `verified=${verified} manual=${manual} 总=${entries.length}` };
    },
    why: '「不猜」纪律的落点：人工审核过的结论只会被回填元数据，不得被机器重判覆盖。'
      + '若这两个数下降，说明 preserved 分支或 review 覆盖逻辑被改坏 —— 那是静默数据丢失',
  },
  {
    where: 'docs/39 §2.1 / docs/40 T1-1',
    label: 'IT/AR 双记录已生成（dual_record_cards > 0）',
    run() {
      const ANN = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'ability_annotations.json'), 'utf8'));
      const dual = Number((ANN.$generated || {}).dual_record_cards || 0);
      // P7d 修订后基线 75（按文本拆：只有含「装備/配置/使用」声明形子句、且句内无 とき/時 的 IT/AR 才出动作记录）。
      // 只锁「≥1」：若归零说明 IT/AR 拆分逻辑被回退。
      return { ok: dual >= 1, detail: `dual_record_cards=${dual}` };
    },
    why: 'docs/39 §2.1 规定 IT/AR 一张卡拆「装備/配置 action + 效果 effect」两条。'
      + '若 dual_record_cards 归零，说明 classifyAbilityRecords 的双记录分支或计数被回退，'
      + 'IT/AR 的效果会静默消失',
  },
  {
    where: 'docs/39 §2.1（P7c 修订）',
    label: 'IT/AR 动作记录只出现在「声明形子句」上，效果记录按自身分桶',
    run() {
      // 这条锁的是 P7c 的**新契约**（旧契约是 IT/AR 硬编码「action=activation / effect=continuous」）：
      //   ① 动作记录（record_role='action'）的文本必须含「装備/配置/使用 + する」声明形，
      //      且不含「〜とき/〜時/〜しない」触发形；
      //   ② 效果记录（record_role='effect'）不再被硬编码成 continuous —— 它按自身文本分桶，
      //      所以效果记录里必须同时存在 trigger / continuous（若全塌成 continuous = 契约被回退）；
      //   ③ 动作记录恒为 activation。
      // 数据源用复核样本文件（未落盘部分才有 IT/AR；落盘 1626 条全是 CH/EV）。
      const S = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'annotation_review_sample.json'), 'utf8'));
      const sec = (n) => (S.sections || []).find(s => s.section === n);
      const actions = (sec('unlanded:record_role:action') || { samples: [] }).samples;
      const effects = (sec('unlanded:record_role:effect') || { samples: [] }).samples;
      const badActionText = actions.filter(e =>
        !/(?:装備|配置|使用)(?:する|します)/.test(String(e.raw_text || ''))
        || /とき|時/.test(String(e.raw_text || ''))
        || /(?:装備|配置|使用)(?:した|されて|して|しない)/.test(String(e.raw_text || ''))
      ).length;
      const badActionKind = actions.filter(e => e.runtime_kind !== 'activation').length;
      const effectKinds = new Set(effects.map(e => e.runtime_kind));
      const ok = actions.length > 0 && effects.length > 0
        && badActionText === 0 && badActionKind === 0
        && effectKinds.has('trigger') && effectKinds.has('continuous');
      return {
        ok,
        detail: `action=${actions.length} effect=${effects.length} 动作文本越界=${badActionText} 动作非activation=${badActionKind} 效果桶集=${JSON.stringify([...effectKinds])}`,
      };
    },
    why: 'P7c 的核心修法就是「IT/AR 按文本拆 + 效果自身分桶」。'
      + '若有人把 IT/AR 改回硬编码「action=activation / effect=continuous」，'
      + '抽样准确率会从 94.3% 掉回 ~87%，而这种回退不会让任何既有断言变红 —— 只能靠契约锁',
  },
  {
    where: 'docs/39 §2.1（P7g 修订）',
    label: 'IT/AR 纯授予效果段恒为 continuous',
    run() {
      // P7g：装备/配置期间的「授予」是持续效果，不是一次性执行。
      // 只锁「纯授予」（授予在句首附近、前面无一次性动作/时点、非自失型）；
      // 混合效果与自失型本来就不在强制范围内。
      const S = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'annotation_review_sample.json'), 'utf8'));
      const sec = (S.sections || []).find(s => s.section === 'unlanded:record_role:effect');
      const effects = (sec || { samples: [] }).samples;
      const G = /このキャラは[\s\S]*?を得る|キャラ[０-９0-9１-９]*体は[\s\S]*?を得る|次の(?:特殊|基本)能力を得る/;
      const SL = /この特殊能力は[^。]*失われる/;
      const grants = effects.filter((e) => {
        const t = String(e.raw_text || '');
        const m = t.match(G);
        if (!m || SL.test(t)) return false;
        const before = t.slice(0, m.index);
        if (/破棄する|移動する|取り除く|行動済み|登場|ドロー|配置する|使用する|装備する/.test(before)) return false;
        if (/とき|時/.test(before)) return false;
        return true;
      });
      const bad = grants.filter((e) => e.runtime_kind !== 'continuous').length;
      return { ok: grants.length > 0 && bad === 0, detail: `纯授予样本 ${grants.length} 条，非 continuous ${bad}` };
    },
    why: '若授予段回退成 activation，engine 只会在 resolve 时执行一次，装备/配置期间授予的能力会消失。'
      + '这条锁防止「授予 = 一次性」的静默回归。',
  },
  {
    where: 'docs/38 §1',
    label: '卡级 auto 仍是 51 张（0.52%）',
    run() {
      /* docs/38 是「特殊能力要不要做」这个待决事项的唯一依据。
         它的 auto 数字有两个口径：条目级 1,857/12,044（15.4%）与卡级 51/9,728（0.52%）。
         卡级要跑 `php ast.php --csv` 再汇总（较慢），但它是**玩家体感**口径，
         一旦 parser 有回退、或卡池变化，这个数会动 —— 那正是要重新评估决策的时刻。 */
      const { spawnSync } = require('child_process');
      const tmp = path.join(ROOT, '.collab', '.tmp_ast_pool.csv');
      const r = spawnSync('php', [path.join(ROOT, 'server', 'rules', 'ast.php'), '--csv', tmp], { encoding: 'utf8' });
      if (r.status !== 0 || !fs.existsSync(tmp)) return { ok: false, detail: 'ast --csv 执行失败' };
      const lines = fs.readFileSync(tmp, 'utf8').split(/\r?\n/).filter(Boolean);
      fs.unlinkSync(tmp);
      const head = lines[0].split(',');
      const ti = head.indexOf('tier');
      const cnt = {};
      for (const l of lines.slice(1)) { const c = l.split(','); cnt[c[ti]] = (cnt[c[ti]] || 0) + 1; }
      const auto = cnt.auto || 0;
      return { ok: auto === 51, detail: `auto=${auto} 分布=${JSON.stringify(cnt)}` };
    },
    why: 'docs/38 建议「特殊能力自动化不做」，依据是覆盖率极低。'
      + '卡级 auto=51（0.52%）是**玩家体感**口径：只有 51 张卡的整体效果能自动跑。'
      + '若这个数显著变大（比如 >300），说明 parser 能力有实质提升，'
      + '「不做」的结论就该重新评估 —— 反之若变小，说明有回退',
  },
];

console.log('\n── 契约结构声明（docs/28 chain 等）──');
for (const c of CONTRACTS) {
  let r;
  try { r = c.run(); } catch (e) { r = { ok: false, detail: 'ERR ' + e.message }; }
  if (!r.ok) fail++;
  console.log(`${r.ok ? '✓' : '✗'} ${c.label.padEnd(34)} ${r.detail}   [${c.where}]`);
  if (!r.ok) console.log('    → 契约漂移：' + c.why);
}

const total = CLAIMS.length + CONTRACTS.length;
console.log('\n通过 ' + (total - fail) + ' / 总数 ' + total + '，失败 ' + fail);
process.exit(fail ? 1 : 0);
