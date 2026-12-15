# 规则引擎优化建议核验与落地（2026-12-15）

> 输入：`C:/Users/Flagalac/Downloads/rule_engine_optimization_suggestions.md`
> 基准：仓库当前 `server/api.php`、`server/rules/*.php`、`web/app.js`、`docs/43`。

## 0. 逐条结论

| # | 建议 | 问题是否存在 | 处理 |
|---|---|---|---|
| 一 | `chainAtomicCostError` 漏判能力属性代偿 + 机械张数限制 | ✅ 存在 | 已修（含 `$paidNow` 同步） |
| 二 | `phaseNext`/`turnPass` 缺连锁与战斗守门；`chainOwnUnpaid` 口径不对称 | ✅ 前两条存在；默认模式那条 ❌ 误判 | 守门 + 口径已修；默认模式不改代码 |
| 三 | `battleStat` 重复重算 `recomputeContinuous`；白名单硬编码 | ✅ 重复重算存在；白名单迁数据文件属可维护性诉求，不是 bug | 缓存已修；迁文件未做（理由见 §2-S3） |
| 四 | 伤害管线重复；牌库抽空 `ph='damage'` 死锁；注释过期 | ✅ 三条都存在 | 死锁收口 + 注释已修；完整抽取 helper 未做（见 §2-S5） |
| 五 | `cards.json` 四次解析；诱发条件与扫描范围偏窄 | ✅ 存在 | 共享读取 + 3 类条件 + `tapped` 扫描已修；"作品数"未做（见 §2-S7） |

## 1. 已落地改动

| 文件 | 改动 |
|---|---|
| `server/api.php` | ① 新增 `chainNeedCost()`（卡面 cost + 能力非 `[T]` 符号合并）、`chainCostIdsError()` / `chainCostIdsSatisfy()`（多重集判定，余剰允许，数据缺失放行）；`chainAtomicCostError()` 删除 `count(costIds)===count(needCost)`。<br>② `declare` / `respond` 的 `paidNow` 改为**扣牌前**判属性是否满足，不再按张数比。<br>③ `phaseNext` / `turnPass` 在 auto 下增加 `chain` 与 `battleOf()` 守门；`respond` 的 `chainOwnUnpaid` 改为 auto-only，与 `declare`/`pass` 对齐。<br>④ `battleStat()` 加可选 `$contCache`；`battleResolve()` 预计算一次并传给 4 次取数；同步删掉「只走通常链」过期注释。<br>⑤ `battleDamage` 在**牌库与盾区都空**时主动收口战斗并解决结束诱発。<br>⑥ `triggerOnTurnTiming()` 扫描 `['field','tapped']`，并修正 `f` 过滤方向（`f=true` = 正面）；`triggerCondKind`/`triggerCondEval` 新增三类局面条件。 |
| `server/rules/cards_repo.php` | 新增：`lycee_cards_all()` —— 四处规则文件共用一次 `json_decode`，失败退化为 `[]`。 |
| `server/api.php`、`rules/ast.php`、`rules/abilities.php`、`rules/effects.php` | 各自改用共享读取；保留房间级 `CARD_EFF_OVERRIDE` / `CARD_DATA_OVERRIDE` 与各自的派生缓存。 |
| `tools/ast_check.js` | `recomputeContinuous` 守门从「只允许 1 处」改为「读侧 2 处（battleStat 默认 + battleResolve 预计算），写侧 case 禁止」。断言条数不变（496）。 |
| `tools/ui_flow_check.js` | `TC-01` 改用 `CH-0004`（cost 仅 `[T]`）与合法站位 G。原用 `CH-1899`（`T+4×Sun`），在属性代偿被正确执行后，只带 `tapIds` 的用例必然被拒 —— 原用例实际上把建议一的漏洞编码成了期望值。 |
| `docs/43-condition-data-contract.md` | 支持表补三类条件 + 扫描范围说明。 |

规则依据：余剰支付见规则书 `1230/1235/1279`（`0700` 只是「使用代償」标题）；双属性卡一张顶两点由 `costMatchError()` 的 `a[]` 多重集池化语义保证。

## 2. 建议本身的问题（集中）

- **S1 · 行号全部漂移。** 建议标注的 `3443-3476`、`3810-3846`、`941-1070`、`4437-4490` 等行号与当前源码不符（当前 `api.php` 已 6000+ 行，偏移 10~40 行）。核验与改动一律按**函数名 grep**，不按行号定位。
- **S2 · §2.3「默认模式认知落差」是误判。** 生产建房 `web/app.js:createRoom()` 按顶栏开关显式传 `mode`，开关默认开 ⇒ 新房就是 `auto`；API 直建缺省 `manual` 是为了老房间与测试脚本的回归基线（源码注释已写明）。改成默认 `auto` 会让大量既有断言凭空变红，且没有解决任何玩家可见问题。→ 不改代码。
- **S3 · §3.2 把可维护性当 bug。** `continuousDecl()` 的 22→24 张白名单是「不猜」契约（`docs/39/40`）的一部分：不在表内一律不写 `cont`。迁到 JSON 后仍然要手工加条目，并没有减少维护动作；「支持 CH 自身常时型」需要先解决 AST 条件门控与卡池数据，属于新功能而非本次优化。该项正在由另一条工作线推进（B 类 `when` 门控），本次不重复改。
- **S4 · §4.2 的死锁触发条件写错。** 建议写「选择牌库而牌库已空」就收口，但此时若盾区还有卡，玩家可以改选「用盾代受」，提前收口等于替玩家放弃权利。正确条件是**牌库空且盾区空**；本次按此实现。
- **S5 · §4.1 的 helper 签名不够用。** `applyDamageBatch(..., bool $useShield)` 无法表达 `damage` 的 `ask`（有盾待表态）与 `battleDamage` 的 `pendingDmg`（逐点表态）两种中间态，强行统一会把「不替玩家选盾」的语义抹掉。本次只做收口与注释修正，未做 risky 的管线重写。
- **S6 · §5.1 与既有设计说明不冲突但要守住边界。** `api.php` 注释「与 effects.php 刻意各读一份 cards.json」指的是**解析器**各写一份（效果 / AST / 能力），不是要求 JSON 也反序列化四次。共享模块只统一「读 JSON」，不能替换房间级 `CARD_*_OVERRIDE`（那是测试与房间卡数据的取数口径）。
- **S7 · §5.2 的条件扩展没有可执行的句式清单。** 「作品数」「场上属性数」在卡池里主要是「…間に使用する」的**使用限制**，不是诱发条件；直接塞进 `triggerCondEval` 会把限制误当条件。本次按卡文实测只补三类可判句式：`相手キャラがＮ体以上`、`自分の手札がＮ枚以下`、`自分のゴミ箱のカードがＮ枚以上`，其余仍整条 manual。
- **S8 · 附带发现（建议未提）：`triggerOnTurnTiming()` 的 `f` 过滤方向反了。** 本作 `f=true` = 正面，`hideCard()` 只在 `f` 假时藏卡号；原代码 `if (!empty($c['f'])) continue;` 恰恰跳过所有正面卡，导致绝大多数回合开始/结束诱发根本没登记。本次一并修正。

## 3. 验收状态

- `node tools/collab.js verify`：语法 24/24、engine 57/57、store 37/37 + 19/19、ast 496/496、docs 26/26 —— 全通过。
- `node tools/ui_flow_check.js`：**167/167**（连跑两次；其中一次 L-U55 偶发假红，复跑即绿）。
- `node tools/e2e_check.js`：**339/339**（并发工作线的 B 类条件门控测试收口后复跑，全绿）。
- `node tools/collab.js verify --full`：**全部通过**（198.5s，各脚本条数与 AGENTS 基线一致）。
- 针对性 HTTP 验证（自建自清房间）：能力不给 `costIds` → 拒「必须同一次提交费用卡（2 点属性代偿）」；给 2 张 Sky 卡 → 对应成立（chain 2 条）；`cost=[Sun]` 用 2 张 Sun 卡支付 → `paid=true`（余剰允许）；链未结清时 `phaseNext` → 拒「连锁尚未结算完毕」。
- ⚠️ 协作提示：本轮与另一条工作线并发，`server/api.php` 的本次改动被其提交 `6a21698` 一并带走（共享 git index 的老坑）。本文件、`cards_repo.php`、`docs/43`、`tools/ast_check.js`、`tools/ui_flow_check.js` 仍未提交。
