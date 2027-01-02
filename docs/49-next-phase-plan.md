# 49 · 下一期开发计划（v4.0 第七期：闭环补齐 + 扩卡 + `nextWakeup` 草案）

> 状态：**已交付**（T-056~T-062 全部落地；T-062 `nextWakeup` 后续扩卡见 `docs/50` T-069；后续期见 `docs/50`）
> 编制时间：2026-12-31（基于 `main` `88e0f78`，前序计划 [48-next-phase-plan.md](48-next-phase-plan.md) 已全量交付并合入 `main`）。
> 唯一真源约束：验收基线见 [../AGENTS.md](../AGENTS.md) §3，op 全集见 [03-architecture.md](03-architecture.md)。

---

## 0. Master 裁决记录（2026-12-31）

| 编号 | 议题 | 裁决结论 |
|---|---|---|
| **Q1** | `e2e_autoround_check.js`（14 条）纳入总闸门 | **A**：并入 `node tools/collab.js verify --full` 与 `AGENTS.md §3` 自动基线对账 |
| **Q2** | `T-057` 前端场上角色右键能力入口范围 | **A**：特殊能力（开链 `declare` + 响应 `respond` + 手牌费用 `costIds` + `[T]` `tapIds` + G1 道具授予 `src:'item'`）与**基本能力**（`case 'ability'`，含 G2 道具授予基本能力）一并挂入角色右键菜单 |
| **Q3** | `T-061` 道具装备条件（`IT-0104` 等）与性别口径 | **A**：`auto` 模式开启白名单装备条件服务端权威校验；**Master 2026-12-31 最终裁决：`sex` 缺失按女（`female`）处理，双性别（`both`）按男（`male`）处理** |
| **Q4** | P2 跨回合一次性禁唤醒 `nextWakeup`（82 张） | **A**：本轮先产只读契约草案 `.collab/tasks/T-062-proposal.md`，下轮再实施 |

---

## 1. 源码审计发现（立项依据）

1. **前端能力宣言写入口缺口**（`web/app.js`）：
   - 空链时场上角色右键菜单（`fieldCardMenu`）无主动宣言特殊能力（`{op:'declare', ability:{i,n}}`）入口，仅在已有连锁响应窗口有 `#btnUseAbility`（`op:'respond'`）；
   - 能力对应仅处理 `[T]`（`tapIds`），未收集属性手牌费用（`costIds`），导致 `auto` 模式下带属性代偿的起动能力均无法从 UI 发出；
   - Phase G1 道具授予特殊能力（`src:'item'`, `srcI`）与除 `サポーター` 外的基本能力（`case 'ability'`）均无前端入口；
   - 场上 `fb[]` / `gr[]` 禁止与能力授予/失去状态缺乏桌面可视化提示。
2. **AI 对手 `auto` 模式 4 处协议断层**（`tools/ai_opponent.js`）：
   - 不处理 `turn.pending`（不发 `wakeupAll`/`wakeupDone`），首回合即被 `AR-03`/`AR-14` 拦截死锁；
   - 不处理 `state.selection`（`kind='card'`/`'slot'`），遇选目标/选列卡即死锁；
   - `planDeclare` / `planItemDeclare` 未在 `auto` 模式原子附带 `costIds`；
   - `handAdjust` 仍发送无参 `{op:'handAdjust'}`（未提供 `ids`）。
3. **测试卫生与漏网异画**：
   - `tools/ui_flow_check.js` `A-U08` 硬编码 `sleep(600)` 小于 700ms 轮询间隔，偶发轮询竞态假红；
   - `tools/collab.js verify --full` 未执行 `e2e_autoround_check.js`；
   - 全池 42 张 S2b 卡家族复扫发现唯一漏网同文异画 `CH-2947K`（牧瀬 紅莉栖）。

---

## 2. 任务分解与执行顺序（`T-056` ~ `T-062`）

| 批次 | 任务 | 文件域 | 交付内容 | 验收落点 |
|---|---|---|---|---|
| **P0-1** | **T-056** | D+A+E | ① 修复 `ui_flow_check.js` `A-U08` 轮询等待（改有界 `waitFor`）；② `abilityForbidSpec()` 补齐 `CH-2947K`（42→43 张）；③ `collab.js verify --full` 纳入 `e2e_autoround_check.js` 与基线自动对账 | `e2e` 补 `CH-2947K`；`collab verify --full` 跑全 9 脚本 |
| **P0-2** | **T-057** | B+A | ① 角色右键菜单接入「宣言特殊能力」（空链发 `declare` / 响应窗口发 `respond`），自动串联 `[T] → tapIds` 与手牌属性费用 `chainPickCost → costIds`；② `act=abilities` 与菜单接入装备道具授予的 `src:'item'` 能力；③ 角色右键菜单接入卡面/G2 道具授予的基本能力（`case 'ability'`：ステップ / サイドステップ / オーダーステップ / オーダーチェンジ / エスケープ / ペナルティ等）；④ 场上卡 `fb[]`/`gr[]` 与派生禁止状态角标/菜单提示（同步 `CARD_DOM_SEL`） | `ui_flow` 新增主动宣言能力/手牌付费/道具能力/基本能力/状态角标断言 |
| **P0-3** | **T-058** | D | `tools/ai_opponent.js` 全面适配 `auto` 模式：① `turn.pending` 自动 `wakeupAll`/`wakeupDone`；② `state.selection` 自动应答（`kind='card'` 选合法 `ids`、`kind='slot'` 选合法 `cols`）；③ `auto` 模式 `declare`/`respond` 原子附带 `costIds`；④ `handAdjust` 按超额张数传 `ids` | 新增双 AI `auto` 房对局冒烟验证 |
| **P1-1** | **T-059** | A | 宣言型守门扩卡（3 张）：① `CH-2823`（アスタルテ：`[無]` + 自回合 + 全场角色 1 体 `noTargetOpp` + 1 回合 1 次）；② `CH-1623 / CH-1623B`（コロネ：`[日][日]` + `deckCost=2` + 自身参战中限定 → 对战角色未行动 & `noBattle` + 战斗中断） | `e2e` 新增 `CH-2823` & `CH-1623/B` 断言 |
| **P1-2** | **T-060** | A | 打通 `triggerResolveOne` → 挂起 `selection` 通用闭环，落地首张 **`CH-5329`**（根津 晴彦：登场诱发 → 选同列对手角色 1 体本回合 `noBattle`） | `e2e` 诱发选目标 + 0 候选不弹 + 信息隐藏 + undo |
| **P1-3** | **T-061** | A | ① `CH-0260`（櫻見 枝絵留：未装备「プリンセスカード」期间常时 `noBattle`，读时查 `slotItems` 卡名，零落盘）；② `IT-0104`（マグダラの聖骸布：`男性キャラに装備する` 服务端权威校验 + 宿主常时 `noWakeup`，按 Q3 性别裁决：`male`/`both` 按男允许、`female`/缺失按女拒绝、`none` 拒绝） | `e2e` 动态装备联动 & 性别限制（含 `both` / 缺失）测试 |
| **P2** | **T-062** | E | 跨回合一次性禁唤醒 `nextWakeup`（全池 82 张：CH 68 + EV 14）只读契约草案 `.collab/tasks/T-062-proposal.md` | 草案完备（覆盖生命周期、4 个 wakeup 入口、undo、迁移兼容） |

---

## 3. 本轮明确不做（Non-Goals）

- 服务端不猜目标、不自动决定延后时点（`AGENTS.md §0`）；
- 不改动 1600×900 区域矩形布局与 `L-04`/`L-09` 七区契约；
- 不在本轮直接编码实现 `T-062`（仅产草案，下轮审批后实施）；
- 不碰主仓未跟踪文件 `MEMORY_MIGRATION.md`。
