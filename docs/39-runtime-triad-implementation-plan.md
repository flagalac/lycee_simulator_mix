# docs/39 — 运行时三桶（起动／誘発／常時）效果实现拆分计划

> 状态：**计划草案，未执行、未派单、未改产品代码**（2026-12-09）。
> 上游：`docs/38` 判定「特殊能力全自动不做」；Master 2026-12-09 追问后收敛为
> 「先用 LO 分类打标 → 再按运行时三桶设计框架」。本文件是该收敛后的拆分实现计划。

---

## 0. 一句话

运行时只保留 **三桶调度**：`activation`（起动）／`trigger`（誘発）／`continuous`（常時）。
原规则分型、时代、処理種別、timing、modifier **全部作为元数据保留**，不压扁进三桶。
自动结算仍只做「零选择、零延后时点、单卡定死」的子集，其余维持提示原文（AGENTS §0）。

---

## 1. 现状基线（动手前复核，别用旧数字）

| 项 | 当前基线 |
|---|---|
| engine_check | 57 |
| ui_flow_check | 164 |
| e2e_check | 316 |
| ast_check（已进 verify） | 485 |
| docs_claims_check | 26 |
| store_json_check / store_parity_check | 37 / 19 |
| `node --check` js | 24 |

已知可复用资产：

- `tools/annotate_effects.js`：已有 `trigger / effects[].op / target.selection` 结构、sha256 指纹、
  `expect` 比对、`llm_candidate` 不执行闸门、`status=verified && auto_resolvable===true` 才执行。
- `server/rules/ast.php`：自动类型白名单在 **3 处**（行 542 / 689 / 745），当前 `draw/discard/rest/wakeup/trash/seq`。
- `server/rules/effects.php:37`：`EFFECT_AUTO_TYPES = ['draw','discard','rest','wakeup','trash']`；
  `effectStep()` 在 122 行。
- `server/api.php`：誘発引擎已实现 `triggerRegister`（1270）+ 时机
  `enter / leave / down / battle_end / decl_fail`，并已有
  `triggerCanAutoStep`（1441）/ `triggerExecStep`（1467）。
- chain 五 op（docs/28/31）与战斗状态机（docs/34）已在，起动桶无需重建调度器。

---

## 2. 数据契约（T0 冻结）

```js
{
  runtime_kind: 'activation' | 'trigger' | 'continuous', // 唯一调度依据
  card_type:    'CH' | 'EV' | 'IT' | 'AR',               // 卡号前缀推断（docs/09），服务端无卡池表
  era:          'old' | 'lo' | 'ambiguous',
  src_type:     '使用型|常時型|宣言型|誘発型|特殊型|コスト型', // 原分型，保留
  process:      'sustained' | 'instant' | 'ambiguous',  // 仅 old 需要
  timing:       'enter|leave|down|battle_end|decl_fail|turn_start|…', // trigger 必填
  modifiers:    ['cost_override','timing_expand','resolve_trigger',…], // 特殊型/コスト型落这里
  status:       'candidate|llm_candidate|verified|manual_only',
  auto_resolvable: boolean
}
```

映射规则：

| 运行时桶 | 纳入 | 不纳入 |
|---|---|---|
| `activation` | LO 宣言型／コスト型；旧 使用型；`サプライズ`（modifier） | 需玩家选目标的效果 |
| `trigger` | LO 誘発型；旧 常時型中的瞬間的処理（タックス／ボーナス／ペナルティ／デッキ・ボーナス） | 需玩家支付代价的分支（タックス只提示、不代付） |
| `continuous` | LO 常時型；旧 常時型中的持続的処理；アイテム；能力修正 | 一次性 op（写成 op 即错，必须是派生重算） |

铁律：

1. `特殊型`／`コスト型` **不开第 4 桶**，降为 `modifier` 挂在上述桶上。
2. 共用执行层（`effectStep`），**分开调度**（chain vs trigger queue vs 派生重算）。
3. 只有 `verified && auto_resolvable` 能进执行；`candidate`／`llm_candidate` 永不执行。
4. 引擎只认 `runtime_kind`；`src_type/process/timing/modifiers` 只给审核与诊断用。

### 2.1 卡种 EV / IT / AR 的处理（卡种 ≠ 效果型）

**结论：不是新增桶，也不是一律归常时。一张 IT/AR 卡按**文本**拆成「装备/配置声明（起动）+ 效果本体（自身分桶）」。**

| 卡种 | 使用／配置动作 | 效果本体 | 落桶 |
|---|---|---|---|
| **EV**（イベント） | 使用宣言，付使用代償，进 chain 解决 | 规则 37:249：**イベントカードの効果は使用型効果**，解决后立即离场 | 只有 `activation` |
| **IT**（アイテム） | 装備宣言（需目标角色 + 使用代償 + 予約，规则 37:901-919） | 规则 37:255：**アイテムカードの効果は常時型効果**，装备期间持续 | 动作 `activation` + 效果**自身分桶** |
| **AR**（エリア） | 配置宣言（有使用代償，FAQ 1836），配置在 field 上 | 常時型：配置期间作用于所在 field | 动作 `activation` + 效果**自身分桶** |
| **CH** | 基本能力／特殊能力按 §2 三桶 | — | 按 §2 |

> **P7c 修订（2026-12-10）**：IT/AR 原口径是「动作 `activation` + 效果 `continuous`」**硬编码**，
> 两条记录共用同一段全文。实测 493 条 IT/AR 能力里 348 条含触发语义、244 条含持续语义，
> 抽样 21 条 action 记录错 14 条 —— 硬编码必错。
> 现口径：**按句拆两段，各自分桶**
> · 动作段 = 「装備/配置/使用」的**声明形**子句（排除「〜とき/〜時」触发形与「装備しないとき」）→ `activation`
> · 效果段 = 其余子句 → **自身分桶**（`continuous` / `trigger` / `activation`）
> · 无声明形子句时 → 只产出效果段一条记录（装备/配置隐含在卡种里，不需要独立记录）
>
> 实测：IT/AR 记录数 986 → **568**（动作 **75** / 效果 493），双记录卡 **75** 张。
> ⚠️ 「授予型」子句（「このキャラは次の特殊能力を得る。」之后）属**该卡的实际效果**，
> 参与效果段分桶，不剔除（剔除会把 IT-0066「A.P+1」这类卡的效果整个丢掉）。

铁律补充：

5. **卡种只决定「动作层」，不决定「效果层」**。不能写「EV=起动 / IT=常时」这种一对一映射。
6. EV 的 `空想具現化` 类由效果代为使用：**无使用宣言、不开放对应窗口**（FAQ 1567-1575）→ `modifiers:['no_declaration']`，仍属 `activation`，不是 `trigger`。
7. IT 的 `continuous` 必须绑定宿主实例 `host`；宿主离场 → 道具被破弃（docs/09:42）。AR 的 `continuous` 绑定 field；**移动エリア不算重新配置**，配置时效果不重触发（FAQ 6086）。
8. `card_type` 由卡号前缀推断（docs/09:18：CH→char／AR→area／IT→item／EV→other），**不查服务端卡池表**。
9. **时机的判定用「动词邻近配对」**（P7c）：日文触发句语序固定为「动词 … とき/時」，
   故用「动词词干后 ≤14 字内出现 とき/時」判定，不再逐条枚举动词活用形
   （枚举必漏：`取り除いた`／`置いた`／`指定された`／`支払った`／`ダメージを受ける`／`状態になった`）。
   14 字上限兼作防误配：`登場を宣言するためのコストとして支払ったとき`（18 字）不会被 `on_enter` 抢走。
   配对不跨句（`[^。\n]`），避免「…破棄する。取り除いたとき、…」串句。

文本特征普查（`data/effects_survey.json:_meta.by_type`，**非 ast.php 解析命中率**）：
EV 437/871 auto（50.17%）· IT 79/298（26.51%）· AR 23/191（12.04%）· CH 391/8368（4.67%）。
EV 是零选择自动化的最高产卡种，但自动结算前仍须 `verified` 闸门；不因卡种放宽「不猜」。

对任务拆分的影响：

- T1：`card_type` 作为生成字段写入标注，`IT/AR` 按文本拆成两条标注（动作 + 效果）；无声明形子句时只出一条效果标注。
- T4：`activation` 入口需支持 `EV/IT/AR` 三种 source；IT 装備／AR 配置若现有 `declare/move` op 不能表达，作为 T4 子项补齐，**不得替玩家指定目标角色或 field**。
- T5：新增 `RK-12` EV 无宣言分支、`RK-13` IT 宿主离场失效、`RK-14` AR 移动不重触发。

---

## 3. 阶段拆分

| 阶段 | 内容 | 文件域 | 主责 / 通道 | 出口守门 |
|---|---|---|---|---|
| **T0 冻结契约** | 确认三桶命名与 §2 schema；写进 AGENTS §0 一句话；更新 docs/38 状态 | docs / AGENTS | Master 裁决 + 主控 | 三项裁决落定（见 §6） |
| **T1 打标工具扩展** | `annotate_effects.js` 产出 `runtime_kind/era/src_type/process/timing/modifiers`；全量 12044 条重跑；所有新条目默认 `candidate` | E：`tools/annotate_effects.js`、`data/ability_annotations.json`（生成） | 子代理 DEEPSEEK4.1flash | `--stats` 输出三桶分布；`verified` 条目新字段无空值；`docs_claims_check` 加数字锁 |
| **T2 抽样复核** | 每桶抽 10–20 条人工复核；タックス／ペナルティ／デッキ・ボーナス／サイドアタック 必查；`verified` 才落 review 表 | E：review json | 子代理 + 审核代理 | 准确率 ≥ 95%，否则回 T0 改分类表 |
| **T3 分布决策** | 按实测标签分布决定 go/no-go：零选择语义类别数 N ≤ ~30 才值得实现；否则停在「只打标、不自动」 | docs/39 | Master 裁决 | 先实测再报数字，不预先承诺覆盖率 |
| **T4 执行层** | ① AST 与 `effects.php` 双侧同批扩零选择 step；② 起动继续走 chain；③ 誘発扩 `triggerCanAutoStep/ExecStep`；④ 新增 `continuous` 派生重算骨架（同源不叠加／离场消失／行动済み仍生效） | A：`server/rules/ast.php`、`effects.php`、`api.php` | 主控 | `node --check` 23；ast_check 485+新增；engine 57+新增 |
| **T5 接入与测试** | UI 日志按桶区分；不新增「替玩家选牌」按钮；タックス保持手动支付提示；新增 e2e `RK-*` 组 | A+B+D：`web/app.js`、`tools/e2e_check.js`、`ui_flow_check.js` | 主控 | 清房间后全量 verify 绿；ui_flow/e2e **不并行** |
| **T6 审核收口** | Step-5-Preview 挑错打回 → 修复 → 复审 → docs 同步 → git 提交 | 全员 | 审核代理 + 主控 | 数字带口径；docs/38 结论按实测改写 |

T4 内部顺序（避免静默跳过）：

```
ast.php 3 处白名单  ─┐
effects.php EFFECT_AUTO_TYPES + effectStep ─┼─ 同批提交，缺一侧即死分支
triggerCanAutoStep / triggerExecStep 镜像同一白名单 ─┘
continuous = 派生重算，不进 applyOps switch
```

---

## 4. 分工与通道

| 角色 | 任务 | 通道 |
|---|---|---|
| Master | T0 裁决、T3 go/no-go | — |
| E 域子代理 | T1 工具+数据、T2 生成复核样本 | DEEPSEEK4.1flash |
| 审核代理 | T2 抽样复核、T6 挑错复审 | Step-5-Preview |
| A 域主控 | T4 服务端执行层、T5 服务端接入 | 主控 |
| B 域主控 | T5 UI 日志文案 | 主控 |
| D 域主控 | T5 测试断言 | 主控 |
| 主控 | docs/38→39 同步、git 提交 | 主控 |

通道现实：`dsh agy` 额度耗尽（167h 恢复）不可用；`gemini-web` 仅适合小材料复核
（读+发 token 成本高于自己做），不用于整仓库审计。

---

## 5. 风险与守门

1. **文档漂移**：`docs/34` 曾写 `phase`（实际 `ph`）、虚构 `battleEnd` op；动手前 grep 源码，不信「冻结契约」字样。
2. **`applyOps` switch 无 default**：未知 op 静默跳过。前端 op 名 ⊆ 服务端 case 集合，由 `e2e OPS-01` 守门。
3. **タックス陷阱**：归 `trigger`，但规则要求玩家宣言支付代价 → 自动结算只能提示，不能替付（违反「不猜」）。
4. **サイドアタック冲突**：docs/36:128 说常時型，docs/37:1232 原文说使用型 → 标 `ambiguous`，不自动。
5. **常時不是事件**：离场消失、同源不叠加（docs/37:1113-1115）、已行动仍生效（docs/07:7608）；写成一次性 op 全错。
6. **自触发环**：常時型的瞬間的処理处理中，因自身产生的新诱发机会不再处理（docs/07:7123-7127）。
7. **测试污染**：跑全量前 `php tools/clean_rooms.php --hours=0.01`；ui_flow 与 e2e 串行。
8. **付费口径**：按每张卡 `a` 属性数组逐点计，`EX` 不参与（`costMatchError()`）。

---

## 6. 待 Master 裁决（否则 T0 不启动）

1. 三桶命名与元数据 schema 是否冻结为 `activation / trigger / continuous`？
2. 打标范围：仅当前 9728 张（12044 条标注），还是把 `docs/07` 2226 条 FAQ 也纳入打标？
   **建议**：FAQ 只作语义依据，不进全量打标。
3. 本轮 `continuous` 是做「派生重算骨架 + 白名单零选择用例」，还是只打标不实现？
   **建议**：做骨架，否则三桶框架少一桶、后续接不上。

---

## 7. 出口定义

- 打标阶段出口：三桶覆盖率 + 未知率 + 抽样准确率实测数字（不预设承诺值）。
- 实现阶段出口：全套 verify 绿，数字写进 docs，且 `docs/38` 的「不做」按实测改写为
  「只做零选择三桶子集」或维持不做。
- 任一阶段未达出口 → 停在该阶段，不往下派单。

---

## 8. T3 实测报告（2026-12-10，P7f 后口径，待 Master 签字）

> 数据源：`tools/annotate_effects.js` 全量跑 12044 条能力（`data/ability_annotations.json`）
> + `tools/sample_annotation_review.js` 重出的复核样本。
> **口径**：一条「能力条目」可能拆成多条「运行时记录」（当前仅 IT/AR 双记录），
> 下文覆盖率按**记录**与**源条目**分别标注，不混用。

### 8.1 覆盖率与未知率

| 项 | 数值 | 口径 |
|---|---|---|
| 源条目 | 12044 | `abilities.php` 切出的能力条目 |
| 运行时记录 | **12119** | 源条目 + 75 张 IT/AR 双记录 |
| 落盘（有信息量） | 1665（13.82%） | 人工审核过、可执行或确认不可执行 |
| 其中自动可执行 | **1641（13.63%）** | `verified && auto_resolvable` |
| 人工确认不可自动 | 18 | `manual_only` |
| 未分类（不落盘） | 10454（**86.80%**） | 无审核结论 → **不执行** |
| 有 AST 解析 | 2092（17.26%） | 记录级 |
| 无 AST 解析 | 10027（**82.74%**） | 记录级；不能自动执行 |

### 8.2 三桶分布（全量 12119 条记录）

| 桶 | 全量 | 占比 | 已落盘 |
|---|---:|---:|---:|
| `activation` | **6156** | 50.79% | 32 |
| `trigger` | **5490** | 45.30% | 1594 |
| `continuous` | **473** | 3.90% | 0 |

> P6b 曾实测 continuous 7000 条（兜底桶）；P7c/P7d 修正后 741 条，P7e 迁出 338 条 `ブースト` 后 403 条，
> P7f 再把 39 条「一次性动作 + `できない` 限制」与 1 条 `使う` 起动句迁出后降到 **364** 条；
> P7g 把 IT/AR 纯授予效果段（+120 条量级）归入 continuous 后为 **473** 条。

### 8.3 零选择语义类别数 N

**定义**：N = 自动执行层实际会遇到的**零选择效果 op 类别数**（`verified && auto_resolvable`
记录的 `effects[].op` 去重）。这是 T4 真正要扩的集合，不含未解析文本的推测类别。

| 指标 | 数值 |
|---|---|
| 可执行记录的 op 类别 | **3**：`draw` / `discard` / `trash` |
| AST 解析到的全部 type | 6 类：`discard` 1170 / `draw` 452 / `costed` 237 / `trigger` 141 / `seq` 88 / `trash` 4 |
| `rest` / `wakeup` 记录 | **0**（白名单里有、卡池未解析出） |

**N = 3，远低于「N ≤ ~30」的放行阈值。** 但这里有一个必须写清的结论：

> **这 3 类已经全部在 `effects.php` 的 `EFFECT_AUTO_TYPES` 里。**
> 所以「T4-1 扩充 AST/effects 白名单」在当前数据上**没有新增可执行类别可加**。
> 新增自动化卡在**解析 + 验证覆盖**（82.74% 记录无 AST），不是卡在白名单条目数。

### 8.4 Go / No-Go 建议

- **按原判据**：N=3 ≤ 30 → **Go**。
- **但 T4-1 的「扩类」部分是空转**：可执行的 3 类已实现，`rest/wakeup` 无样本。
  建议把 T4 的范围收窄为：
  1. **T4-2**（trigger 白名单镜像对齐）——有实际价值（防 `ast.php` 与 `effects.php` 两侧漂移）；
  2. **T4-3**（activation 的 EV/IT/AR 入口）——依赖 P7d 的 IT/AR 拆分契约，可做；
  3. **T4-1 暂缓**：等有新的 `verified` 零选择类别（需先把 10027 条无 AST 记录解析并验证）；
  4. **T4-4（continuous）继续阻塞**：P7g 后 473 条，样本只覆盖其中一部分，准确率仍未经独立复审。
- **另一条路**：把「解析覆盖率」立为独立专项（扩 AST 解析 + 人工验证），
  而不是在现有 13.6% 上继续加执行层。**这条建议不预设结论，交 Master 裁决。**

### 8.5 前置：P7d（IT/AR 动作段判据修正）

T3 报告生成前的口径审计发现：**82 条动作记录里 8 条其实是触发后果句**
（「…されたとき、…装備する。」——动作动词在句尾，触发标记在句首，旧判据两头都没命中）。
该 8 条违反 `docs/39 §2.1`「动作段必须是声明形子句」的契约。

P7d 已修：句内出现任何 `とき/時` 即判为非声明形 → 归效果段；
`tools/docs_claims_check.js` 的契约锁同步收紧。重算后：

| 指标 | P7c | P7d | P7e | P7f | P7g |
|---|---:|---:|---:|---:|---:|
| 运行时记录 | 12126 | **12119** | **12119** | **12119** | **12119** |
| IT/AR 动作 / 效果 | 82 / 493 | **75 / 493** | **75 / 493** | **75 / 493** | **75 / 493** |
| 双记录卡 | 82 | **75** | **75** | **75** | **75** |
| 全量三桶 | 5877 / 5505 / 744 | 5869 / 5509 / 741 | 6207 / 5509 / 403 | 6247 / 5508 / 364 | **6156 / 5490 / 473** |
| 复核样本 | 27 组 / 360 条 | 27 组 / 354 条 | 27 组 / 354 条 | 27 组 / 353 条 | **27 组 / 352 条** |

**复核现状（2026-12-10 主控实测）**：用独立判据复判 352 条样本并逐条仲裁分歧，
**0 条明确错误、5 条边界**（成本减轻 + 到期触发、复合脏记录等），
按仲裁口径准确率 **98.6% ~ 100%**。这不是独立审核代理的终值，仍建议复审。

### 8.5.1 P7e：`ブースト` 从 continuous 迁回 activation

主控自审未落盘 continuous 样本发现 **10/20 条**是同一族：
`相手キャラが４体以上の場合、[花][花]を支払う` 这类 `ブースト`（满足条件时追加支付使用代偿）。
它是 **コスト型**能力，`docs/39 §2` 规定コスト型 → `activation`；旧分类器没有该能力名映射，
导致全量 **338 条** `ブースト` 落进 continuous 兜底（另有 7 条已靠文本信号命中 activation）。
`ブースト` 共 **345 条**（含 `アクアブースト` 1 条）。

修法只在真源 `tools/annotate_effects.js` 的 `NAME_TO_SRCTYPE` 增加一条：
`'ブースト': 'コスト型'`；复用既有 `srcTypeFromName()` 的 includes 命中变体。

修后：activation **5869 → 6207**，continuous **741 → 403**，trigger 不变；
`ブースト` 345/345 全部为 activation；落盘 1626 条人工结论与 8 个元数据字段**零漂移**；
复核样本仍 27 组 / 354 条。详见 `docs/40` P7e。

### 8.5.2 P7f：`使う` + `できない` 从句的起动信号补全

P7e 后的未落盘 continuous 自审再抓到两类系统性漏判：

1. **口语起动形**：`使う` / `用いる` 与 `使用する` 同义（2 条，如「バトル中に使う。バトルを中断する。」），旧分类器不认。
2. **「できない」全局抑制过宽**：旧 `hasOneShotOp()` 只要全文出现 `できない` 就返回 false，
   把 38 条同时含一次性动作（破棄／移動／取り除く…）与限制从句的记录压进 continuous。

修法只在真源 `tools/annotate_effects.js`：

- `hasUseSignal()` / `hasUseSignalAnywhere()` 收 `使う|用いる`，否定形按句跳过；
- `hasOneShotOp()` 改为**按句判定**：含 `できない` 的限制从句跳过，其他句子仍有一次动作即 `activation`；
- `DECLARE_SIGNAL` 补 `できる$` / `宣言する$`，防按句切分后丢掉句号的回归（修中实测 8 条回归已清零）。

修后相对 P7e：`continuous → activation` **39 条**、`trigger → activation` **1 条**、
无 `activation → continuous` 回归；全量三桶 **6247 / 5508 / 364**；
落盘 1626 条非元数据字段**零漂移**；复核样本 27 组 / **353** 条。详见 `docs/40` P7f。

### 8.5.3 P7g：IT/AR「纯授予」效果段 = continuous（2026-12-10）

复核实测发现：**493 条 IT/AR 效果记录里约 120 条是「授予」**，
例如 `このキャラは[ボーナス:…]を得る。`、`このキャラは次の特殊能力を得る。…`，
却因为授予内容里含 `破棄する` / `使用する` 等一次性动词被判成 `activation`。

**运行时语义**：装备/配置期间**持续**授予该能力 → 必须归 `continuous`（派生重算）。
若判成 activation，engine 只执行一次，授予会消失。

修法（`tools/annotate_effects.js`，三条）：

1. `isPureGrantEffect()`：授予在句首附近、前面没有一次性动作、没有 `とき/時`、
   且不是 `この特殊能力は…失われる` 的自失型 → 强制 `continuous`。
   **混合效果（先一次性、后授予）与自失型保持原判**——它们需要逐条裁决，不能整族放。
2. 名称归一化：`タックス･トラッシュ` 的半角中点 `･` / `·` → `・`，
   同时用于 `srcTypeFromName()` 与 `detectAbilityKeyword()`（修前该条落 activation）。
3. `ONE_SHOT_VERBS` 补 `装備する` 与 `ドロ[-－]する`（OCR 连字符变体），
   修掉 11 条「装备动作」与 1 条「ドロ-する」被兜底成 continuous 的反向错误。

修后：全量三桶 **6247/5508/364 → 6156/5490/473**；落盘 1626 条**零漂移**；
复核样本 353 → **352** 条；样本中纯授予效果段 **22/22 = continuous**。

### 8.5.4 P7h：零选择 `seq` 链验证批（2026-12-11，T7-5 首包）

按 `docs/42` 的裁决，先做**不需要新代码**的验证批。严格逐句核对后，只有 **6 种文本**
同时满足「`ast=seq` + 每步都是 draw/discard + 无选择词/无 trigger 包装」：

| 文本 | 步 | 命中记录 |
|---|---|---:|
| 弃自己牌库1 + 抽1 | discard(self) → draw | 15 |
| 抽1 + 弃自己牌库1 | draw → discard(self) | 14 |
| 弃对方1 + 弃自己1 | discard(opp) → discard(self) | 4 |
| 抽1 + 弃自己1（半角数字） | draw → discard(self) | 2 |
| 弃对方2 + 弃自己1 | discard(opp,2) → discard(self,1) | 2 |
| 弃对方5 + 弃自己5 | discard(opp,5) → discard(self,5) | 2 |

**机制补丁（`tools/annotate_effects.js`）**：`seq` 记录没有 `effects` 字段，
审核表原来只能拿空串比对 → 「验证」会退化成无校验信任。新增 `astEffectOps()`：
把 `ast.steps`（仅 draw/discard/trash/rest/wakeup）摊平后参与 `effectsKey` 比对；
含 trigger/choice 的步骤返回空 → 审核表应写 manual，不许 verified。

**结果**：落盘 1626 → **1665**，自动可执行 1602 → **1641（+39）**，
覆盖率 **13.30% → 13.63%**（+0.33pp），`review_mismatch=0`。

**天花板**：104 条候选中 90 条是 `trigger` 且 AST 含 trigger 包装/条件句（如「そのうち男性キャラが
含まれている場合」），当前 trigger 引擎只认扁平步骤 → 不能直接执行；另有 31 条 `ast=none`。
继续提升需要**解析 condition/trigger 步骤**或**扩 trigger 步骤语义**，属代码任务。

### 8.6 请 Master 签字的两项

1. **T3 Go/No-Go**：是否按 N=3 放行 T4；若放行，T4-1 暂缓、先做 T4-2/T4-3（见 8.4）。
2. **T4-1 的替代方向**：是否把「AST 解析覆盖率」立为独立专项（否则自动结算长期停在 13.3%）。
