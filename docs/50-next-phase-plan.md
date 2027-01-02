# 50 · 下一阶段规则与玩法优化计划（AI 战斗闭环 + 牌桌可视化 + 高频基本能力 + 构筑体验）

> 编制时间：2027-01-01（基于仓库快照 `3303b8f5`，前序计划 `49-next-phase-plan.md` 的 `T-056`~`T-062` 与多主题架构已落地）
> 唯一真源约束：测试基线见 `AGENTS.md §3`，op 全集见 `docs/03-architecture.md`，本文不重复抄录动态计数。

## 1. 背景与源码审计发现

在 `T-056`~`T-062` 收口后，底层核心状态机（EX 最大流付费、回合自动抽牌与重置确认、`chain` 连锁、`fb[]`/`gr[]` 守门与 `nextWakeup` 跨回合生命周期）已较为完备。结合旧版 Lycee 核心规则与实际对局链路核查，当前影响**实战可玩性**与**规则还原度**的主要缺口集中在四个方面：

1. **AI 对手完全缺失战斗与支援逻辑**（`tools/ai_opponent.js`）：
   - `T-058` 已补齐 `auto` 模式的 `turn.pending`、`selection`、原子 `costIds` 与 `handAdjust`，但全文件未接入 `attack` / `defend` / `battlePass` / `battleResolve` / `battleDamage` 及 `サポーター`；
   - 人机测试或练牌时 AI 不会主动进攻；更严重的是，一旦玩家对 AI 发起攻击进入 `battle.ph === 'defend'` 或 `'damage'`，AI 无法表态，对局会直接在战斗阶段停滞。
2. **牌桌即时战局信息与费用预览不足**（`web/app.js`、`web/style.css`）：
   - 服务端 `battleStat()` 已汇总基础值、常时光环、`m` 修正与 `battle.sp`，但场上角色仅显示 `已行动` / `ダウン` / `fb·gr` 角标，未在卡面或 `paintBattleBar()` 中呈现当前有效 `AP / DP / SP` 与 `DMG` 结算预览；
   - `chainPickCost()` 已展示目标属性图标与单卡 `EX:N` 标签，但确认按钮仅计数张数（`已选 X 张 · 需 N 点`），未实时汇总已选手牌的 EX 总点数，也未对 `EX=0` 手牌作置灰提示；
   - 准备登场角色或发动 `サポーター` 时，桌面缺少合法空位（`posAllowedSlots()`）与可支援邻接角色的高亮引导。
3. **高频基本能力与核心战斗/费用规则仍停留在手动提示**（`server/api.php`）：
   - `case 'ability'` 当前真正自动执行的仅 `サポーター` 与 `エスケープ`；高频位移系（`ステップ` / `サイドステップ` / `オーダーステップ` / `オーダーチェンジ` / `ジャンプ` / `タッチ`）在具备 `selection.kind = 'slot'` 与 `noMove` 读口后，仍仅写日志提示手动处理；
   - `アシスト`（手牌作为五属性任一支付费用）尚未接入 `costMatchError()` 最大流模型，导致符合规则的付费组合被误拒；
   - `basicAbilityAction()` 已登记 `サイドアタック` / `アタッカー` / `ディフェンダー`，但 `battleDefendCheck()` 与 `battleResolve()` 尚未消费；
   - 规则 `0226` 手牌宣言能力尚无入口；`T-062` 的 `nextWakeup` 已落基建与首批 8 张代表卡，剩余 78 张同类卡待按批扩充。
4. **构筑器校验与对局节奏辅助不足**（`web/gallery.js`、`web/decklib.js`、`web/app.js`）：
   - 构筑面板缺少面向 Lycee 组牌的核心统计（60 张校验、同名/同号上限提示、属性分布、EX=0/1/2/3 曲线与 AF/DF 站位点阵配比）及按 EX/站位/基本能力的快捷筛选；
   - 对局日志混杂系统自动结算与“需手动处理”的原文提示，缺少按类别筛选（全部 / 战斗与连锁 / 待手动处理）与高频操作快捷键（如 `Esc` 取消、`Space` 快捷表态）。

## 2. 优先级与任务分解（建议微任务化推进）

> 状态总览（2027-01-02 更新）：`T-063`~`T-065` ✅ 已交付（§5）· `T-066` ✅ 已交付（§6）· `T-067` ❌ 不立项（卡池 0 张，§5）· **`T-068` ✅ 已交付（§9，含安全收口）** · `T-069` / `T-070` ⬜ 待做（当前剩余候选）。

每批严格遵守 `AGENTS.md §6` 单域隔离与小上下文原则（单任务 1~3 个文件），先打通最直接的玩法卡点，再递进扩展规则与体验。

| 批次 | 编号 | 域 | 目标与交付内容 | 验收落点 |
|---|---|---|---|---|
| **P0-1** | **T-063** | D | **AI 战斗最小不卡死闭环**（`tools/ai_opponent.js`）：在 `decide()` 新增 `decideBattle()`，处理 `defend`（同列有未行动 DF 且不亏则指定，否则 `ids:[]`）、`damage`（有盾优先盾或破牌库）、`battle`（`battlePass`）、`result`（`battleResolve`）；己方 `main` 阶段对可进攻的 AF 角色发起 `attack` | 双 AI 与人机 `auto` 房完整战斗冒烟通过，无 `defend`/`damage` 停滞 |
| **P0-2** | **T-064** | B | **付费弹窗 EX 实时汇总与牌桌高亮引导**（`web/app.js`、`web/style.css`）：① `chainPickCost()` 实时汇总已选 EX 点数并置灰提醒 `EX=0` 手牌（最终裁决仍归服务端 `costMatchError`）；② 拖拽/准备登场角色时高亮 `posAllowedSlots()` 合法空位；③ 战斗支援时高亮邻接可支援友军 | `ui_flow` 新增 EX 汇总文案、`EX=0` 标记与合法格位高亮断言；`L-04`/`L-09` 几何红线全绿 |
| **P0-3** | **T-065** | B | **场上有效 AP/DP/SP 与战斗条预览**（`web/app.js`、`web/style.css`）：① 场上正面角色底部叠加轻量有效数值条（有修正时变色标出，同步加入 `CARD_DOM_SEL` 防右键穿透）；② `paintBattleBar()` 内嵌双方实时 `AP / DP` 与 `DMG` 预览（所有玩家可见文案不含规则行号，数据走 `textContent`/`esc()`） | `ui_flow` 新增数值条显示、右键命中穿透守门与战斗预览断言 |
| **P1-1** | **T-066** | A+B+D | **位移系基本能力真执行闭环**（先出只读契约草案再实施）：将 `ステップ` / `サイドステップ` / `オーダーステップ` / `オーダーチェンジ` / `ジャンプ` / `タッチ` 接入「付代偿 → 选合法目标格/换位对象 → 自动移位并联动 `noMove` 与移动诱发」 | `e2e` 覆盖 6 类位移正反例、`noMove` 拦截与 `undo` 回滚；`ui_flow` 覆盖选格交互 |
| **P1-2** | **T-067** | A+D | **`アシスト` 接入 EX 费用最大流 + AI 适配**：`cardCostInfo()` / `costMatchError()` 识别含基本能力 `アシスト` 的手牌（破弃支付时属性扩展为五属性任一），`tools/ai_opponent.js` 的 `costFeasible()` 同步对齐 | `e2e` 新增 `アシスト` 跨属性支付正反例、EX=0 边界与 AI 选费回归 |
| **P1-3** | **T-068** | A+D | **战斗关键词落地与 AI 支援进阶**：① `battleDefendCheck()` / `battleResolve()` 消费 `サイドアタック`（斜向防御列规则）与 `アタッカー`/`ディフェンダー` 明确语义；② `tools/ai_opponent.js` 接入邻接未行动角色 `サポーター` 决策 | `e2e` 新增 `サイドアタック` 防御列正反例；双 AI 战斗日志出现合法支援 |
| **P2-1** | **T-069** | A+D | **`nextWakeup` 扩卡与手牌宣言能力调研**：① 按 `T-062` 已冻结契约分批扩充剩余 78 张 `nextWakeup` 卡白名单；② 产出「手牌宣言能力（规则 0226）」只读契约草案，评估白名单范围与 UI 入口 | `e2e` 增量回归抽样；草案明确前后端零猜边界 |
| **P2-2** | **T-070** | B | **构筑器校验/EX 曲线与战报分层体验**（`web/gallery.js`、`web/decklib.js`、`web/app.js`）：① 构筑器增加 60 张/同名上限提示、属性与 EX=0/1/2/3 分布条、按 EX/站位/基本能力筛选；② 日志区新增「全部 / 战斗与连锁 / 待手动处理」筛选及 `Esc`/`Space` 快捷键 | `ui_flow` 新增构筑统计、日志筛选与快捷键防冲突断言 |

## 3. 开工前待 Master 拍板的 4 个口径点

| 编号 | 议题 | 可选口径 | 建议 |
|---|---|---|---|
| **Q1** | `T-065` 场上有效 AP/DP/SP 数据来源 | **A**：服务端在公开场上卡状态派生轻量只读字段（`hideCard()` 同步剥离盖伏卡），前端零重复算光环；**B**：前端仅读本地 `cards.json` 原始值 + `m` + `battle.sp` | **建议 A**（避免前后端两套光环/道具数值计算漂移，且 `W3-02` 盖伏隔离需同步明确只对正面卡输出） |
| **Q2** | `T-066` 位移系基本能力是否走统一 `selection.kind = 'slot'` | **A**：扩展 `selection.kind = 'slot'` 支持 `mode = 'cell'`（单格选择，与现有 `mode = 'col'` 共用 `selectTarget`）；**B**：复用 `case 'ability'` 传 `dstSlot` 一步到位 | **建议 A**（交互与 `T-049` 一致，且能兼容未来带选格的特殊能力） |
| **Q3** | `T-067` `アシスト` 识别方式 | **A**：基于 `abilities.php` 解析出的基本能力名精确匹配 `アシスト`（且排除被 `lose` 失能的情况）；**B**：静态卡号白名单 | **建议 A**（基本能力名结构化可靠，覆盖全卡池且无需维护长白名单） |
| **Q4** | `T-068` `サイドアタック` 口径 | 需先核对旧版 2005 规则与 FAQ 中「斜向防御 / 攻击」的精确格位映射（AF 左/中/右对应 DF 哪几格），再定案写代码 | 先做只读规则核对后再编码，避免按记忆写错格位表。**2027-01-02 已核对完毕并落地（见 §9）：G→K · H→J/L · I→K（不可跨列）** |

## 4. 工程红线与明确不做（Non-Goals）

- **坚守“不猜、不静默结算”边界**（`AGENTS.md §0`）：涉及自由文本歧义、未实现时机或需玩家主观决策的特殊能力继续降级提示原文，不做通用自然语言解释器。
- **不破坏零依赖与布局契约**：前端保持纯原生 ESM + CSS，不引入构建链与外部框架；不改动 `1600×900` 区域矩形与 `L-04`/`L-09` 几何契约；所有新增卡面角标/数值条必须同步登记进 `CARD_DOM_SEL`。
- **文案与安全铁律**：玩家可见文案与日志严禁出现规则行号（`TXT-01`）；服务端返回字符串一律走 `textContent` 或 `esc()`。
- **测试与文档卫生**：每批任务落地后先清理残留房间再跑 `node tools/collab.js verify --full`，统一在 `AGENTS.md §3` 更新基线数字，新增文档后同步更新 `docs/README.md` 并通过 `docs_structure_check.js`。

---

## 5. 本轮交付记录（2027-01-01，Master「改一轮」指令）

> 前置：2027-01-01 双 AI 对战测试 7 场（`tools/tmp/ai_battle_{A,B}*.log`、`ai_battle_D1~D3.log`）挖出 2 个 P1；
> 口径裁决：**Q1=A**（服务端派生只读 `bs`）· **Q2=A 待做**（T-066 用）· **Q3=A 不实施**（见下）· Q4 未核对（T-068 前置）。

| 项 | 状态 | 落点 / 证据 |
|---|---|---|
| **测试 P1-1** 场地「このエリアは自分の場に１枚まで配置できる」同名 1 枚拦截 | ✅ 落地 | `areaLimitOne()` / `areaLimitDupDeny()` / `fieldPlacement()` area 分支（`server/api.php`）；卡池实测 23 张、含 4 组同名异画（ガイア / 川神ハロウィン / 花火 / 時空転移プリン）→ 按 `roomSameName` 判同名；e2e `AL-01~04` |
| **测试 P1-2** manual 欠费连锁死锁双保险 | ✅ 落地 | 堵源：`chainPrecheck` respond 分支 manual 可支付性预检（复用 `costMatchError`）；出口：`chainAbandonIndex()` + resolve 窗口 `pass` 放弃欠费手牌条目（卡退回手牌、已付费用卡进墓地、优先权重算）。⚠️ 口径：放弃出口**不要求** `priority===seat`（「链主已付清 + 对手欠费」第二种死锁形状，`AL-08b/08c` 钉住）；e2e `AL-05~09` |
| **T-063** AI 战斗最小不卡死闭环 + auto 主动攻击 | ✅ 落地 | `decideBattle()` / `planAttack()`（`tools/ai_opponent.js`）；defend（同列 DF 合法者按 DP 降序，无合法 `ids:[]`）/ battlePass / battleResolve / battleDamage（盾优先）；`inBattle` 闸门战斗中不开新链；双 AI `--auto` 三场 0 被拒、链终态 null；battleDamage 相位离线分支验证 30 条（真机未跑到，卡组无搬盾手段） |
| **T-064** 付费弹窗 EX 实时汇总 + 高亮引导 | ✅ 落地 | `chainPickCost()`「已选 X 张 · 共 EX K 点 · 需 M 点」+ `.cost-ex-zero` 置灰；`deployLegalSlots`/`paintLegalSlots`（`.slot-legal`，只反映 poslimit，同名是全场性提示不逐格）；支援邻接高亮 `.support-cand`（复用 `supportMainCandidates()`）；ui_flow `EX-01~04` |
| **T-065** 场上有效数值条 + 战斗条预览（Q1=A） | ✅ 落地 | 服务端 `sanitize()` 给公开正面角色派生只读 `bs={ap,dp,sp}`（`battleStat` 口径、不落盘、盖伏无键，e2e `AL-10~14`）；前端 `addStatBar`（`.stat-bar` 进 `CARD_DOM_SEL`，修正变色）+ `paintBattlePreview`（AP/DP/DMG 预览，缺 dmg 不写 0）；ui_flow `BS-01~06` |
| **T-067** `アシスト` 接入最大流 | ❌ 不立项 | **卡池实测 0 张**（`web/cards.json` / `carddb.json` / `spider_cards.json` 全文 0 命中；`オーダーチェンジ` 同为 0 张）。按「卡池数字是决策依据」（`docs_claims_check` 文化）不写死代码；若未来导入带 `アシスト` 的卡再按 Q3=A 实施 |
| AI 客户端修复（测试 P2） | ✅ 落地 | manual respond 去掉付不起兜底（只 respond `planCost.ok` 的 EV）；`planCostForce` 颜色兜底仅限 auto 分支、manual 直接退让且同条目只提示一次；`auditSameName`/`planDeclare` 纳入场地 1 枚限制 |

**基线**（`AGENTS.md §3` 已同步）：ui_flow **185→195** · e2e **473→489** · ast **496**（守门断言文本更新：`recomputeContinuous` 读侧合法调用点 2→3，新增 sanitize 派生 bs）。`collab verify --full` 全绿（2027-01-01，332s / 328s 两轮）。

**遗留 / 下批候选**：
1. `AR-0160` / `AR-0085` 写「このエリアは**場**に１枚まで配置できる」（无「自分の」）语义未核实，未纳入拦截；需规则核对后另开。
2. ~~T-066 位移系真执行（Q2=A 选格契约草案先行）~~ → **2027-01-02 已交付（见 §6）**；仍待做：T-068 战斗关键词 + `サイドアタック` 格位映射核对（Q4）、T-069 `nextWakeup` 扩卡与手牌宣言能力草案、T-070 构筑器统计与日志筛选。
3. AI 战斗中的 EV 宣言（规则 1850 允许）保守未做，只走完已开链；要 AI 战斗中打事件另立任务。
4. 前端细节：拖拽中 `.slot-legal` 可能被 `renderTable` 重绘冲掉（仅视觉）；支援高亮为「战斗期间常亮」，如需「进入支援流程才亮」可切换；真机主题观感待浏览器肉眼验收。

---

## 6. T-066 交付记录（2027-01-02）

> 口径：**Q2=A**（`docs/50 §3`）—— 扩展 `selection.kind='slot'` 支持 `mode='cell'`，与 `mode='col'` 共用 `selectTarget`。任务卡见 `.collab/tasks/T-066.md`。

| 层 | 落点 |
|---|---|
| **A 域** `server/api.php` | ① `basicAbilityAction()` 给 ステップ(adj)/サイドステップ(lr)/オーダーステップ(fb)/ジャンプ(any)/オーダーチェンジ(swap fb)/タッチ(swap fb+needUnacted) 补 `rel`；② 新增 `moveAbilityCells()` / `moveAbilityPrepare()` / `cellSelectionBuild()` / `moveAbilityResolve()`；③ `selectionPrecheck()` 增加 mode=cell 分支（`cells` 与 `ids`/`cols` 严格互斥）；④ `sanitize()` 对 mode=cell 只输出公开 `{slot,label}`，`ctx` 仅回答者见 `{name,n}`；⑤ 压快照前对 move/swap 能力预检（被拒 `secret.warn`、`rev` 不变不压快照）；⑥ `case 'ability'` move/swap 分支挂 selection（服务端不挑落点）；⑦ `case 'selectTarget'` cell 分支结算：移位/换位 + 使用代偿 `r=1` + `abilityMarkUsed` + `relayItems` 道具随行 + 日志（无规则行号）。守门：己方场上 char / 未ダウン / 未行动 / 自己回合 main 阶段 / 非バトル中 / `noMove` / 卡面确有该能力 / 同名份数回合上限。 |
| **B 域** `web/app.js` | `maybeSelectionPrompt()` 新增 `sel.kind==='slot' && sel.mode==='cell'` 弹窗：渲染 `.sel-cell-btn`（`data-slot`，文本 `格位 · SLOT_LABEL` 方位，如 `K · 后·中`），点击发 `{op:'selectTarget', cells:[slot]}`；复用 `modal()` 与 `shownSelIds` 去重。 |
| **D 域** `tools/e2e_check.js` | 新增 `T66-01~T66-10`（10 条）：选格 selection 脱敏/对手剥离 `ctx`、选格校验（非候选/混传/缺 cells/空/非回答者）、ステップ/サイドステップ/ジャンプ/オーダーステップ/タッチ 正向、已行动/非主阶段/非自己回合/战斗/`noMove` 拒绝、undo 两级回滚、`オーダーチェンジ` 卡池 0 张守门。`GI-08`：`charHasForbid` 读口 10→13（`wrapped 11→14`，源码级计数同步）。 |
| **D 域** `tools/ui_flow_check.js` | 新增 `T66-U01`：mode=cell 选格弹窗 `.sel-cell-btn` ×2 与 wire `{"op":"selectTarget","cells":["K"]}`（无 `ids`/`cols`）。 |
| **E 域** | `AGENTS.md §3` 基线：`ui_flow 203→204` · `e2e 489→499`；`.collab/tasks/T-066.md` 契约全文；本记录。 |

**实测与边界**：
- 卡池实测（`web/cards.json`）：`オーダーチェンジ` **0 张**（与 `§5 T-067` 同源）—— 映射与 swap 路径按通用逻辑保留，e2e 只做「卡面没有该能力 → 拒绝」守门负例，不伪造卡测；`タッチ` 与 `オーダーチェンジ` 共用 swap+fb 路径（T66-08 已覆盖 交换 + 目标未行动条件）。
- 规则时机：OVERTURE `1100` 明写四条位移基本能力「自分がＴＰのメインフェイズ / バトル中に使用できない / １ターンに１回まで使用可能」；`タッチ`/`ジャンプ` 仅存于旧版 `docs/37 p18-19`（卡池仍有卡），按旧版原文实现（タッチ＝同列其他味方且双方未行动；ジャンプ＝任意空き味方）。
- 移动诱发：引擎当前未注册「移動したとき」时机，本闭环结算后调用 `triggerResolveAll`，不另造时点（不猜）。

---

## 7. P1+P2 前端自动模式显隐收敛与拖拽分流交付记录（2027-01-02）

> 依据：`p1_p2_frontend_auto_mode_ui_drag_spec.md`（下一批改造方案 P1+P2，428 行）。**域范围：仅前端 B 域 `web/*` + 测试 D 域 `tools/ui_flow_check.js`**，未动 A 域 `server/api.php`。

| 层 | 落点 |
|---|---|
| **B 域** `web/style.css` | 末尾追加 `.mode-auto .manual-only{display:none!important}`（CSS 兜底收敛）与拖拽高亮 `.decl-zone.decl-legal` / `.slot-cell.slot-item-legal` / `.slot-cell.slot-move-legal`。 |
| **B 域** `web/index.html` | `#btnToken` 加 `manual-only`（auto 下由 CSS 直接隐藏）。 |
| **B 域** `web/app.js` | ① `syncTableModeClass()`：`#tableScreen` 挂 `.mode-auto`/`.mode-manual`（`applyAutoResolveBtn()` 与 `renderTable()` 开头调用）；② 牌堆/墓地快捷条双保险：`PILE_MANUAL_ONLY`（deck `抽1/抽5/洗/看顶`、trash `回手/回顶`）在 `hideManualEntries()` 下条件不渲染且按钮带 `.manual-only`；③ 右键菜单收敛：`pileMenu` / `peekCardMenu` / `tappedCardMenu` auto 下只留只读提示 + 「查看卡图详情…」；`fieldCardMenu` 的 `moves`/`fine` 在 auto 下不挂载，`支付 [T]`/`标记·解除·兑现ダウン` 仅 `!manualHidden` 创建，`唤醒（取消已行动）` 收紧为 `!hideManualEntries() || partial pending 本人 start 阶段`；④ 拖拽 P2：新增 `MOVE_ABILITY_GEOM` / `geomReachSlots` / `fieldMoveAbilityMap` / `paintLegalDropTargets` / `handleAutoModeDrop` / `triggerFieldMoveAbility`，`attachDrag` 的 onpointerdown 调 `paintLegalDropTargets`、onpointerup 在 `d.moved` 后 `hideManualEntries()` 时走 `handleAutoModeDrop` 并 `renderTable()`、onpointercancel 清高亮。 |
| **B 域** `web/rules.js` | `#btnWarmup`：`hideManual()` 下无条件不渲染；`#btnTurnPass`：`hideManual() && t.phase !== 'end'` 置灰 + title「自动模式下需先推进至结束阶段再交棒（当前：开始/主要/结束）」（用 `PHASE_ZH`，无规则行号）。 |
| **B 域** `web/extras.js` | 兜底路径 `isHiddenTurnBtn` 对 `btnWarmup` 在 `hideManual()` 下恒隐藏；`updateTurnUI()` 对 `turnPass` 加 `autoEndOnly` 置灰与提示（与 `rules.js` 同口径）。 |
| **D 域** `tools/ui_flow_check.js` | ① 新增 `AM-U01~AM-U08` 自动模式专项（8 条）：模式类与牌堆/墓地快捷条 0 键、fieldCardMenu auto 收敛、回合条 `#btnWarmup` 双模式 + `#btnTurnPass` 三态、拖拽合法目标高亮（char/EV/IT/AR 与清空）、非法拖拽零 op + toast + 状态不变、手牌道具直拖角色 `declare{ids,host}` 无 move、场上角色拖格 `ability(ステップ)→selectTarget(cells:[I])` 且 `r=1`、无步移/已行动/战斗三反例零发包；② 旧断言同步 13 处：S-U05→T-U04 手动态保持、L-U01/L-U02/L-U04 段态、L-U16 横置区菜单先切手动、L-U51 顶栏 17 控件切手动再复原、DN-01 正则、T35-01/06/07 auto 下 `#btnWarmup` 不渲染。 |
| **E 域** | `AGENTS.md §3` 基线：`ui_flow 204→212` · `e2e 499` 不变；`.collab/STATE.md` 追加本批记录；本记录。 |

**验收实测**：
- `node tools/ui_flow_check.js`：**212/212 PASS**（清理 22 个测试房间）。
- `node tools/e2e_check.js`：**499/499 PASS**（零回归，耗时 144s）。
- 语法：`node --check` 全 27 个 js 通过。

**重要差异登记（⚠️ 当时未做项，已于 §8 补齐）**：
- spec 前置假设「P0 后端 `autoModeOpDeny` 已完成」在本仓库**不存在**：全仓无 `autoModeOpDeny`，`server/api.php` 中 `roomIsAuto()` 守门仅零散覆盖 `draw`（未完成自动抽牌时拒）/ `phaseNext`·`turnPass`（连锁/战斗/mainRi/手牌>7）/ `move` hand→field 要求按 `declare` 走 / `move` field→field 的 `noMove` / 同名拦截等；`warmup` / `pay` / `down` / `modify` / `marker` / `rotate` / `flip` / `shuffle` / `see` 等在 auto 模式下**服务端目前并不拒绝**。
- 本批按要求只做前端层收敛（隐藏入口 / 拦截拖拽），让 UI 行为与 spec 设计对齐；若有旁路直接发 op，仍需补 A 域 P0 守门（建议另开任务，不在本批文件清单内）。
- ➡️ **2027-01-02 同日已由 §8 补齐**：`autoModeOpDeny()` 统一守门已落地（e2e `AS-01~AS-09`），本条作为当时口径保留。
- `handleAutoModeDrop` 对场上角色拖到对手场地原实现静默 `return`，已补 toast「自动模式下不能将场上角色移到对手场地」（与 AM-U05「非法拖拽必须有反馈」一致）。

---

## 8. A 线 P0 后端补齐 + B 线 P3 前端收尾交付记录（2027-01-02）

> 依据：`next_phase_a_b_sprint_spec.md`（A 线 P0 后端补齐 + B 线 P3 前端收尾）。域范围：A 域 `server/api.php`、B 域 `web/index.html`/`web/style.css`/`web/app.js`、D 域 `tools/e2e_check.js`/`tools/e2e_autoround_check.js`/`tools/ui_flow_check.js`、E 域 文档。

| 层 | 落点 |
|---|---|
| **A 域** `server/api.php` | ① 新增 `autoModeOpDeny(array $r, string $seat, array $op): string`（`moveModeDeny()` 之后）：仅 `roomIsAuto()` 生效，`testAllowAutoSandbox` 测试旁路放行；静态表拒 `draw/warmup/shuffle/see/recover/flip/rotate/pay/damage/down/shieldAdd/token/tokenDel/stack/modify/marker/grantAbility/forbidEffect/exileAll/declAdd/declCost/declPay/declClear/turnEnd`；`move` 按 zone 给精准提示（field 再按 ids 所在区：手牌→「手牌上场必须走宣言流程」，场上→「禁止场上自由换位：请使用角色的移动能力（ステップ系）」）；`wakeup` 仅 `tp===seat && phase==='start' && pending.type==='partial' && pending.seat===seat` 放行；`turnPass` 仅 `phase==='end'` 放行；其余 op 放行。② `applyOps()` 循环内（`undo` 标记后）接入守门：被拒写 `secret.warn`（op/ids/msg）并 `continue`（不压快照、不改 rev）；删除旧 `draw` 半拦截守门与重复的两行 `$sawUndo`。③ 新增 `surrender` op：已有 `over` 时 warn「对局已经结束，无需重复认输」；否则写 `over = {loser: seat, reason: 'surrender'}` + 日志 `P<n> 认输 → P<m> 获胜（对局结束）`。④ `case 'restart'` 清 `$r['over'] = null`。⑤ `grantForbidPrecheck()` 白名单加 `testAllowAutoSandbox`。 |
| **B 域** `web/app.js` | ① `drawFieldCard()` 给 `im` 加 `ondblclick`：manual 快捷横竖置（角色 `r=1`→wakeup、`jt`→toast、否则 pay；非角色→rotate），auto 禁止直接改横竖置 → `fieldCardMenu`（对手正面卡→`LyceeDetail.open`）；`bindZoneDblClick()` 开头 `.cardimg` 守卫。② 新增 `viewFlipped` 本地态 + `slotOf` 翻转映射 + `applyFlipViewBtn()`；`enterTable`/`backToLobby` 复原；顶栏 `#btnFlipView` 点击翻转并 `renderTable()`（零网络 op）；`renderTable()` 顶/下座位标签改按 `slotOf` 反查。③ `#btnSurrender`：观战/已结束 toast 拦截，否则 `modal()` 二次确认（`#btnSurrenderYes`/`#btnSurrenderNo`），确认发 `{op:'surrender'}`；`applySeatGating()` 加入 `btnSurrender`；`paintOverBanner()` 补 `reason==='surrender'` 的玩家/观战文案。④ `#manualModeBadge` 在 `syncTableModeClass()` 里 `hidden = auto`（`auto = hideManualEntries()`）。⑤ 3 处细节：`renderTable()` 末尾拖拽中 `paintLegalDropTargets` 保活；`emptySlotMenu` 判据 `autoResolveOn()` → `hideManualEntries()`；`renderPile` 的 tapped 顶张 `attachDrag` 加 `!hideManualEntries()`。 |
| **B 域** `web/index.html` / `web/style.css` | `#tbMain` 紧邻 `#btnAutoResolve` 加 `#manualModeBadge`；`#tbMoreMenu` 内 `#btnToken` 后加 `#btnFlipView` / `#btnSurrender`；style.css 追加 `.manual-mode-badge` 琥珀胶囊（`border-radius:999px`）与 `[hidden]{display:none}`。 |
| **D 域** `tools/e2e_check.js` | ① `op()` 统一注入 `testAllowAutoSandbox: 1`（与 `testNoTurnLimit` 同为测试专用旁路），新增 `rawOp()` 不注入；`tools/e2e_autoround_check.js` 的 `op()` 同步注入。② `expectOps` 加 `'surrender'`，`B-42` 期望文案 55→56。③ 新增 `AS-01~AS-09`（9 条）：牌库沙盒 5 op / 状态沙盒 14 op / decl 5 op / move 9 方向提示 / wakeup 窗口（拒→wakeupSkip→partial 放行；main 阶段拒）/ turnPass 闸门（start·main 拒→双边 phaseNext 至 end→成功且 P2 手牌 +2 + pending）/ ステップ 选格（rawOp ability+selectTarget cells → slot=I·r=1·selection=null）/ 模式往返（auto 拒 shuffle·move → manual 恢复 → 再拒 → 混合 `[shuffle, roll]` 仅 1 条 warn、rev/opSeq+1、日志掷骰）/ surrender（over/日志/重复 warn/restart 清 over）。 |
| **D 域** `tools/ui_flow_check.js` | ① `boot()` 的 `LyceeApp.op` 包装同步注入 `testAllowAutoSandbox: 1`（auto 房造态不破坏既有断言；真实守门由 e2e `rawOp` 覆盖）。② `L-U49` 修整：`#btnToken` 是 manual-only 沙盒 op，先退回手动桌面（本地开关 + `setMode manual`）再跑遮罩穿透全流程，跑完复原 auto（与相邻 `L-U51` 同做法）。③ 新增 `AM-U09~AM-U14`（6 条）：U09 双击分化；U10 认输二次确认/取消零 op/确认发 surrender/服务端 over+日志+横幅/已结束再点仅 toast 零 op；U11 视角切换零 op + vslot 互换 + 按钮文案 + 复原；U12 徽标 auto 隐 / manual 显 / 本地关也显 + CSS；U13 拖拽中 `renderTable()` 后 `.slot-legal` 保持；U14 tapped auto 顶张无 `onpointerdown`（manual 有）+ manual 房本地开时空格菜单发 move 不发 declare。 |
| **E 域** | `docs/03-architecture.md` ops 全集 55→56（补 `surrender`，`recount` 见 verify）；`AGENTS.md §3` 基线 `ui_flow 212→218` · `e2e 499→508`；本记录 + `.collab/STATE.md`。 |

**验收实测**：
- `node tools/e2e_check.js`：**508/508 PASS**（0 失败）。
- `node tools/ui_flow_check.js`：**218/218 PASS**（0 失败）。
- `collab.js verify --full`：见下（清理 `server/rooms` 后执行）。

**口径登记**：
- `autoModeOpDeny()` 的测试旁路 `testAllowAutoSandbox` 与 `testNoTurnLimit`、`noshuffle` 同类：生产调用方不传，行为不变；真实守门由 e2e `AS-01~AS-09`（`rawOp` 不注入）与 `e2e_autoround_check.js` 之外未注入路径覆盖。
- `surrender` 复用既有 `$r['over']`（与 `deck-empty` 同源），不改 `sanitize()` 边界；`restart` 会清 `over`，认输后可开新局。

---

## 9. 安全收口 + T-068 交付记录（2027-01-02）

> 依据：`security_hardening_and_t068_spec.md`（安全收口 + T-068 战斗关键词落地与 AI 支援进阶）。域范围：A 域 `server/config.php` / `server/api.php`、D 域 `tools/e2e_check.js` / `tools/ai_opponent.js`、E 域 `AGENTS.md` / `.collab/STATE.md` / 本记录。

### 9.1 安全收口（测试旁路环境闸门）

| 项 | 落点 |
|---|---|
| **A 域** `server/config.php` | 新增 `cfg_allow_test_bypass()`：`LYCEE_DISABLE_TEST_BYPASS=1` 一律禁；`LYCEE_ALLOW_TEST_BYPASS=1` 显式放行；缺省仅 `PHP_SAPI` 为 `cli-server`/`cli` + 回环 IP（127.0.0.1 / ::1）+ 无 `HTTP_X_FORWARDED_FOR`/`HTTP_X_REAL_IP`/`HTTP_CF_CONNECTING_IP` 时放行（本机 8642 托管 `php -S` 零配置照常回归） |
| **A 域** `server/api.php` | 4 处旁路点全部接闸门：`grantForbidPrecheck()` 的 `testAllowAutoSandbox` 白名单按闸门条件加入；`moveModeDeny()` / `autoModeOpDeny()` 的 `testNoTurnLimit` / `testAllowAutoSandbox` 放行均加 `&& cfg_allow_test_bypass()`；`markJustPlayed()` 调用点同上 |
| **D 域** `tools/e2e_check.js` | 新增 `AS-10`：带 `X-Forwarded-For: 203.0.113.9` 的 auto 房 `shuffle`（携 `testAllowAutoSandbox:1`）被 `autoModeOpDeny` 拒且 rev 不变；不带代理头时旁路照常放行 |
| **E 域** | 计数笔误修正：`.collab/STATE.md` → 「auto 房拒 24 个沙盒 op」；`AGENTS.md §3` → 「卡组/状态/连锁沙盒 24 op 拒绝」 |

### 9.2 T-068A 服务端战斗关键词（Q4 核对 + 消费）

| 项 | 落点 |
|---|---|
| **Q4 规则核对** | サイドアタック（`docs/37 p19` 印刷 79 + FAQ `docs/07:7405-7411`）：攻击宣言时声明并支付使用代偿，战斗列改为与攻击者相邻的一列；**相邻列映射：G→K · H→J/L · I→K（不可跨列）**。アタッカー / ディフェンダー（`docs/37 p20` + `docs/07:7393/7395/7397`）：被支援时分别**强制**加 AP / 强制加 DP（无视回合与位置），双持时 AP 与 DP 同时加 |
| **A 域** `server/api.php` | 新增 `sideAttackAdjDfCols()` / `normalizeBattleCol()` / `sideAttackBlueCostText()` / `sideAttackCostSpec()`（free · cost（走既有 `costMatchError` 最大流）· mill（CH-0971 青文字「自分のデッキを１枚破棄する。」回查卡面原文）· unsupported 不猜）；新增 `battleAttackPrecheck()` 并在 `applyOps` **压快照前**分流（被拒 rev 不变、不压空快照、不支付代偿）；`battleDefendCheck()` 先读 `battle.col`（无则同列映射），列不符提示「防御者必须位于本次 サイドアタック 指定的列（<col> 格）」；`case 'attack'` 对斜向攻击支付代偿（costIds 进墓地 / 牌库顶 n 张进墓地）并写 `battle.col`（仅斜向时写，普通战斗形状不变）；`supportApply()` 改 `$keys` 列表：アタッカー→ap、ディフェンダー→dp、双持→ap+dp、否则按回合 |
| **D 域** `tools/e2e_check.js` | 新增 `T68-01~T68-08`（正文见 §9.3） |

### 9.3 T-068B AI 支援进阶与防列适配（D 域 `tools/ai_opponent.js`）

- `decideBattle()` 的 `ph === 'defend'`：优先读 `b.col`（DF 格 J/K/L），缺省才按 `SAME_COL` 同列映射。
- 新增 `SUP_ADJ` 邻接表与 `planBattleSupport()`：`ph === 'battle'` 且 `pri === seat` 时，若 `b.d > 0`、参战角色不占优（攻方 AP ≤ 对方 DP；守方 DP < 对方 AP）且场上有邻接未行动且 SP>0 的己方角色 → 发 `{op:'ability', ids:[支援者, 参战者], name:'サポーター'}`（每场战斗按 `seat:a:d:turnNo` 记账至多 1 次）。
- 验收：`node tools/ai_opponent.js --selftest 6 --auto` 出现 `[AI]/[P1] 战斗支援 ... → #...` 日志、0 次被拒 op、battle 闭环（attack→defend→battlePass→battleResolve）终局无残留；`T68-09` 用纯决策函数钉住「defend 读 b.col 选 J 而非同列 K」与「battle 发起邻接サポーター」。

### 9.4 用例与基线

- e2e 新增 **10 条**：`AS-10`（主动到 `AS-01~AS-09` 之后）· `T68-01~T68-09`：
  - `T68-01` サイドアタック [0] 正向（CH-0694 在 H 斜向 J 列；同列 K 格防御被拒、J 格防御成功）
  - `T68-02` 非法列（G 打 L 跨列）/ 无能力角色打 K / `grantAbility lose basic サイドアタック` 后打 K —— 均 rev 不变、battle 不建立
  - `T68-03` 属性费用（CH-1042 [月]）：无 costIds 拒 · 错属性拒（rev 不变）· CH-0514（a=[Moon]）支付成功开战且进墓地
  - `T68-04` 牌库代偿（CH-0971）：牌库 ≥1 自动破弃顶 1 张开战；空牌库被拒 rev 不变
  - `T68-05` アタッカー 强制加 AP（对手回合受支援的 CH-4885）· `T68-06` ディフェンダー 强制加 DP（自己回合受支援的 CH-4140）
  - `T68-07` 双持 CH-3050 → ap+dp 各一条；lose basic アタッカー 后再支援仅加 dp
  - `T68-08` undo 回滚完整性（costIds 手牌支付 + mill 牌库顶均完整还原）
  - `T68-09` AI `decideBattle`：defend 读 b.col · battle 邻接サポーター 决策
- **既有用例的正当调整（因新规则打红，非放宽断言）**：
  - `SP-04`（按回合=DP 判别）原目标 CH-4885 自带 アタッカー（T-068 起强制加 AP）→ 目标改用无关键词的 CH-0009（同 DECK 同格位，字面判别不变）。
  - `GC-05` 在「CH-0260 攻击被拒」后曾 `undo`（旧行为：被拒 attack 仍压快照）。T-068 起被拒 attack 在压快照前分流 → 该 undo 会回滚上一条成功操作（CH-1729 摆场）导致后续选目标用例失参照；已去掉这次多余的 undo。
- 基线（`AGENTS.md §3` 已同步）：**e2e 508→518** · `ui_flow 218` 不变 · `ast 496` 不变 · `node --check` 27 js 不变。
- 未做（可选，不阻塞验收）：B 域 `web/app.js` 的「斜向攻击（邻列）」右键入口 / 战斗指示线兼容 `b.col`（说明书 §6 标 P2 可选）。
