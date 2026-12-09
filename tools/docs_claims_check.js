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
console.log('\n通过 ' + (CLAIMS.length - fail) + ' / 总数 ' + CLAIMS.length + '，失败 ' + fail);
process.exit(fail ? 1 : 0);
