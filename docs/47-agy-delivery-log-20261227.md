# agy（反重力 CLI）提交台账 · 2026-12-27

> 记录反重力 `agy` 在 2026-12-27 这一轮实际产出的版本、改了哪些文件、解决了什么问题。
> 口径：**agy 只写文件，不 commit**（任务卡禁止）；下表提交全部是主控逐项复核 + 全量回归后提交的。
> 之后的 T-041 ~ T-045 由 DeepSeek-V4.1-Flash harness（`.workbuddy/ds_agent.py`）完成，**不属于 agy**，见文末。

## 0. 总览

| # | 提交 | 时间 | 任务 | 解决的问题（一句话） |
|---|---|---|---|---|
| 1 | `8f14ed6` | 12-27 17:44 | T-037 + T-038（只读调研） | 「先攻第 1 回合只抽 1 张」长期未生效（`jankenCheck()` 只写 `first`、不改 `turn.tp`）；顺带产出 S2 能力授予/禁止效果调研提案 |
| 2 | `ae978b4` | 12-27 18:06 | T-039 | S2a 基础设施：新增 `grantAbility` / `forbidEffect` 两 op（53→55）+ 实例级 `gr[]`/`fb[]` + 4 读口 |
| 3 | `45b3498` | 12-27 18:23 | T-040 | S2b-1 首批：5 张常时守门卡静态白名单（`noBattle` ×4 / `noTargetOpp` ×1），派生不落盘 |
| — | （无提交） | 12-27 18:25 | T-041（第 4 轮） | 429 `RESOURCE_EXHAUSTED` 额度耗尽，0 产出；改由 DeepSeek harness 接替 |

**agy 运行日志**（`.workbuddy/`）：

| 轮次 | 日志 | 任务 | 后果 |
|---|---|---|---|
| 1 | `agy_run_20261227.log` | T-037 + T-038 | 成功 → `8f14ed6`（17:44） |
| 2 | `agy_run_20261227b.log` | T-039 | 成功 → `ae978b4`（18:06） |
| 3 | `agy_run_20261227c.log` | T-040 | 成功 → `45b3498`（18:23） |
| 4 | `agy_run_20261227d.log` | T-041 | 失败：`RESOURCE_EXHAUSTED (429)`，`EXIT=3`，重置倒计时 166h59m（约 12-31 前后） |

环境备注：agy token 已过期，且环境默认代理 2948 对 Google 返回 502 → 改用
`HTTPS_PROXY=http://127.0.0.1:2080 HTTP_PROXY=http://127.0.0.1:2080 agy --print ...` 打通（已测额度 99%）。

---

## 1. `8f14ed6` · T-037 先攻 TP 归属修正 + T-038 S2 调研提案

**修复的问题**：`jankenCheck()` 判胜只写 `$r['first']`，从不改写 `$r['turn']['tp']`，而 `newRoom` 把 `turn.tp`
固定为 `'1'` ⇒ 先攻若是座位 2，其当 TP 时 `no≥2`，仍按 2 张抽 ⇒「先攻第 1 回合只抽 1 张（规则 1005/1011）」从未生效。
本轮自动抽牌按 `turn.tp` 抽（与手动同源），因此必须先修 TP 归属，否则自动抽牌会把错误数值固化。

**改动**（7 文件，+463 −7）：

| 文件 | 量 | 内容 |
|---|---|---|
| `server/api.php` | +9 | `jankenCheck()` 判胜时同步写 `turn.tp` / `turn.mainPri`（先攻方 = 第 1 回合 TP）；顺带修正 `triggerIsSecondPlayerFirstTurn()` 过期注释 |
| `tools/e2e_check.js` | +98 | 新增 `T37-01~T37-05`：平局不改写 / P2 先攻抽 1 张 / 交棒 P1 抽 2 张 / restart 重猜 / P1 路径回归 |
| `docs/46-known-issues-record.md` | +10 | §7.3「先攻抽 1 张未生效」标 ✅ |
| `AGENTS.md` | 2 | e2e 基线 357→362 + 断言清单登记 |
| `.collab/tasks/T-037.md` | 新建 | 任务卡 |
| `.collab/tasks/T-038.md` + `T-038-proposal.md` | 新建 246 行 | 只读调研：`web/cards.json` 9728 张实测（「特殊能力を得る」140、`[アグレッシブ]を得る` 52、`noBattle` 33、`noWakeup` 92、`noTargetOpp` 16；「特殊能力を使用できない / 効果を受けない / 対象にできない」均 0）→ 建议 S2a 基础设施 → S2b 分批接卡，不做自然语言能力解释器 |

**验收**：`php -l` ✓ · e2e 362/362 ✓ · `verify --full` 222.9s 全绿。

---

## 2. `ae978b4` · T-039 S2a：grantAbility / forbidEffect 两 op + 实例级 gr/fb + 4 读口

**解决的问题**：能力授予/丧失与「禁止」类效果缺写入层与读口，S2b 接卡无从下手；本轮只建基础设施，
不碰任何真实卡牌的常时语义（留给 S2b）。

**改动**（7 文件，+709 −26）：

| 文件 | 量 | 内容 |
|---|---|---|
| `server/api.php` | +286 | ① 新 op `grantAbility`（`mode` grant\|lose · `kind` basic\|special\|allBasic\|allSpecial · `dur` turn\|perm · `raw` **只存不执行**）② 新 op `forbidEffect`（flag 白名单 `noBattle`/`noTargetOpp`/`noWakeup`/`noMove`，`noMove` 暂只存不读）③ 卡实例字段 `gr[]`/`fb[]`（空则 unset 键）+ `et`（本回合登场事实，供 lose 判定）④ `hideCard()` 剥离 ⑤ `turnPass` 的 turn_end 诱発之后 `clearTurnGrFb()` ⑥ 4 读口：`hasAggressive()`（lose 优先 grant）/ `battleAttackCheck`·`battleDefendCheck`（noBattle）/ `abilityTargetSelection`·`selectionPrecheck`（noTargetOpp）/ `wakeup`·`wakeupAll`（noWakeup）⑦ `grantForbidPrecheck()` 白名单校验在压快照前（非法不改 state） |
| `tools/e2e_check.js` | +316 | 新增 `GB-01~GB-10`；`B-42` op 清单 53→55 |
| `docs/03-architecture.md` | +15 | op 全集 53→55 + 两个新 op 的 JSON 示例与字段说明 |
| `docs/45-special-ability-automation.md` | 4 | 更正过期表述「modify 无 SP」（实测 `case 'modify'` 已支持 sp） |
| `docs/46-known-issues-record.md` | +8 | §7.3 记 S2a 落地 |
| `AGENTS.md` | 2 | e2e 362→372 |
| `.collab/tasks/T-039.md` | 新建 | 任务卡 |

**主控验收发现并修复的回归（agy 失误）**：
`shieldPush()` 里原有的 `$card['f'] = true;` 被误删 → `shieldAdd` 公开性回归
（`S2-01` 没红是因为该断言用的卡来源是墓地、`f` 本来就是 true）。**主控在提交前补回**，故最终提交里该行仍在。

**验收**：`php -l` ✓ · e2e 372/372 ✓ · `verify --full` 219.2s 全绿 · 主控独立核验 op 外层 switch 去重 = 55。

---

## 3. `45b3498` · T-040 S2b-1：常时守门静态白名单 5 张 + 筛查报告

**解决的问题**：把 S2a 的读口接到第一批真实卡上。只收「**无条件 · 自身 · 常时**」的守门句，
确保静态化不会把带条件/道具/区域/复合文本的卡误拦。

**白名单（5 张，主控逐张核过卡文）**：

| 卡 | 静态标签 |
|---|---|
| `CH-2041` · `CH-4920` · `CH-4920B` · `CH-1201` | `noBattle` |
| `CH-3045` | `noTargetOpp` |

**有意不收（对照 5 张）**：`CH-0260`（装備していない間 = 带条件）· `CH-5225`（局面失能）· `CH-3235`（复合文本）· `IT-0076`（道具，宿主作用）· `AR-0061`（エリア，区域作用）。

**改动**（6 文件，+430 −4）：

| 文件 | 量 | 内容 |
|---|---|---|
| `server/api.php` | +19 | 新增 `staticForbidOf($cid)` 写死表 5 行；`hasForbid()` = 实例 `fb` OR 静态表 → **派生读取、不落盘**（state 里不得多出 `fb` 键） |
| `tools/e2e_check.js` | +180 | 新增 `GC-01~GC-06`：静态拦截生效 / 不污染 fb / 与 `forbidEffect` 共存 / 5 张对照卡不被拦 / 普通卡回归 |
| `docs/46-known-issues-record.md` | +9 | §7.3 记 S2b-1 |
| `AGENTS.md` | 2 | e2e 372→378 |
| `.collab/tasks/T-040.md` | 新建 | 任务卡 |
| `.collab/tasks/T-040-screen.md` | 新建 156 行 | 全池分桶筛查报告（5 桶 + 建议下一批） |

**验收**：`php -l` ✓ · e2e 378/378 ✓ · `verify --full` 222.8s 全绿 · op 仍 55（无新增）。

---

## 4. 第 4 轮 T-041：429 失败（无产出）

- `agy_run_20261227d.log`：`error: Individual quota reached... Resets in 166h59m32s`，`EXIT=3`。
- 工作区无改动、无残留文件；T-041 任务卡已由 DeepSeek harness 执行完成并另外提交（`6a13929`）。

---

## 5. 之后（**非 agy**，仅标归属边界）

| 提交 | 工具 | 内容 |
|---|---|---|
| `6a13929` | DeepSeek-V4.1-Flash | T-041 S2b-2：道具宿主派生守门（3 张 IT） |
| `c0bcc60` | DeepSeek-V4.1-Flash | T-042 S2b-3：エリア同格派生 + 剩余道具守门句（6 张） |
| `123602e` | DeepSeek-V4.1-Flash | T-044 S2b-4：宣言型能力 forbid 自动结算（CH-4231 系）+ T-043 提案 |
| `7998207` | DeepSeek-V4.1-Flash | T-045 S2b-5：精密射撃 CH-1071 系 |

## 6. 当前基线（`7998207` 实测，2026-12-27 21:47）

- `verify --full` 全部通过（261.1s）
- e2e **407/407** · ui_flow **176/176** · engine **57/57** · ast **496/496** · `store_json` 37 · `store_parity` 19 · `docs_claims` 26 · `node --check` 25 js · op 总数 **55**
- agy 侧 3 个提交合计：**20 次文件改动**（12 个不同文件），新增/修改：`server/api.php` · `tools/e2e_check.js` · `AGENTS.md` · `docs/03` · `docs/45` · `docs/46` · `.collab/tasks/T-037..T-040`（含 2 份调研/筛查报告）
