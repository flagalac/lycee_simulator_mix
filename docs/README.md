# Lycee Simulator Mix — 研发文档中心

> 定位：**一个基于旧 lycee 规则、兼容 AI 接入的自动化对战模拟工具**。
> 规则来源：旧 lycee 完整详细规则已无法找到，本项目依据新版 lycee overture 规则、05 年旧 lycee 规则、
> 规则手册、新老规则差异 FAQ 与玩家还原的处理实例，交叉还原出 14 年末时期的最终版本旧 lycee 规则（见 `01-overview.md §2`）。
> 当前状态：**v4.0**（官方 6 格位场地 + **严格点对称桌面布局** + 行動済み/横向き/`[T]` 语义分离 +
> 构筑器 Grid 对齐 + **P0 安全封堵（静态目录不再暴露）** + 卡组按座位隔离 +
> **v2.0/v2.1 用户系统与 MySQL 存储层** + **v2.3 官方列式布局** + **v3.0 规则引擎（只读解释器）**；
> v4.0 增量：**默认开启自动结算（顶栏开关可退回纯手动桌面）** + **chain 状态机 5 个 op**
> （declare / payCost / pass / respond / resolve）+ **AST v1** 效果解析器 + **真人 UI 站位限制**；
> 验收基线：协议/端到端 **e2e 249** 条 + 点击级 UI **ui_flow 159** 条 + 规则引擎 **engine 57** 条 +
> AST 守门 **ast_check 434** 条全绿）
> 质量流程：双模型交叉审计 → 并行开发代理（文件域隔离）→ 独立测试验收 → 推送；
> 已完成 25 轮（v0.4~v3.2 共 21 轮 + v4.0 各期 4 轮）：v0.4 协议层 / v0.5 点击级 UI / v0.6 M7+公开徽标 / v0.7 安全审计 /
> v0.8 主流程与详情层交互重构 / v0.9 官方 6 格位 + 格内三层 + 独立横置区 /
> **v1.0 点对称布局 + 横置语义分离 + P0 封堵** / v1.2 横置区通用化 / v1.3 回合阶段流程 /
> v1.6 `[T]` 原地横置 / **v2.0 用户系统** / **v2.1 MySQL 存储层** / v2.3 官方列式布局 /
> v2.4 宣言区 / v2.5 顶栏 IA / **v3.0 规则引擎** / v3.1 测试固化 / **v3.2 位置记法解析**；
> **v4.0 各期**：一期 chain 状态机与自动结算开关（`docs/28`）/ 二期 AST v1 + 全卡池效果普查（`docs/29`、`docs/30`）/
> 三期对应类型限制 · `paid` 校验 · 宣言选格 · 同批挂道具 · AST 接入（`docs/31`）/
> 四期 P0 真人 UI 站位限制（`docs/32`）
> （见 docs/06-conventions.md §5、docs/09、docs/10、docs/14、docs/16、docs/19、docs/28~32）

## 文档地图（按职责入口）

| 文档 | 内容 | 谁读 |
|---|---|---|
| [01-overview.md](01-overview.md) | 项目定位、规则来源与还原背景、设计原则 | 所有 agent 必读 |
| [02-data.md](02-data.md) | 双数据源、卡牌 schema、ETL 管线、CDN 资源 | 数据/前端 agent |
| [03-architecture.md](03-architecture.md) | 总体架构、同步协议、状态模型、信息隐藏 | 后端/联机 agent |
| [04-modules.md](04-modules.md) | M1-M7 模块规格、验收标准、**agent 分工表** | 所有 agent |
| [05-roadmap.md](05-roadmap.md) | 功能增强提案、优先级路线图 | 规划者 |
| [06-conventions.md](06-conventions.md) | 代码约定、agent 交接协议、测试方法 | 所有 agent 必读 |
| [07-老Lycee-FAQ结构化笔记.md](07-老Lycee-FAQ结构化笔记.md) | 老版官方 FAQ 全量 2226 条裁定中文结构化笔记（91 章 / 119 处待确认） | 规则引擎 agent 必读 |
| [08-新旧规则差异与旧版专属能力.md](08-新旧规则差异与旧版专属能力.md) | 旧→OVERTURE 变更点 12 条核验、老版 17 种基本能力全表、新旧对照、コンバージョン | 规则引擎 agent 必读 |
| [09-field-slot-refactor-plan.md](09-field-slot-refactor-plan.md) | **场地 6 格位 + 格内三层 + 独立横置区**改造的规格书：规则考古原文引用、字段契约、依赖编排 | 改场地/做规则引擎前必读 |
| [10-table-layout-and-builder-plan.md](10-table-layout-and-builder-plan.md) | **v1.0** 点对称桌面布局 + 抽牌可见化 + 行動済み/横向き/`[T]` 语义分离 + 构筑器 Grid 对齐 + **P0 静态目录暴露修复**的规格书 | 改桌面/构筑器/部署前必读 |
| [11-turn-semantics-and-rule-assist-plan.md](11-turn-semantics-and-rule-assist-plan.md) | v1.2 横置区通用化 + 同オーダー/隣接/同列判定 + 空白格右键菜单 | 改判定/桌面交互前必读 |
| [12-turn-phase-and-cost-payment-plan.md](12-turn-phase-and-cost-payment-plan.md) | v1.3~v1.5 回合/阶段流程 + `[T]` 支付 + 术语中文化 + 抽牌额度；§11 记录 v1.4 抽牌控件去重 | 改回合流程前必读 |
| [13-tapped-zone-aside-refactor.md](13-tapped-zone-aside-refactor.md) | **v1.6 契约冻结**：`[T]`＝原地旋转 90°、`tapped` 回归「横置区（卡效横放暂存）」、新增 `op wakeup`、v3→v4 迁移 | 动 `[T]`/横置区/唤醒前必读 |
| [14-user-and-deck-system-plan.md](14-user-and-deck-system-plan.md) | **v2.0/v2.1 用户系统 + 卡组库**（Phase 1 + Phase 2 均已交付）：`DataStore` 抽象 + `JsonFileStore`/`MysqlStore`、`act=user`/`act=deck`、公开库与复制、建表与回填脚本；**§10 是 Phase 1 契约、§11 是 Phase 2 契约（含已实测记录 §11.7）**，§7 是 DDL | 改账号/卡组/存储层、切 MySQL 前必读 |
| [15-layout-density-and-overlay-fix-plan.md](15-layout-density-and-overlay-fix-plan.md) | v2.2 桌面密度收敛 + 遮罩点击修复 | 改桌面尺寸/遮罩前必读 |
| [16-official-column-layout-plan.md](16-official-column-layout-plan.md) | **v2.3 官方列式布局**（手牌归左 840x230 / 卡组墓地归右 / 区域轴镜像 + 格位点对称分离） | 改区域布局前必读 |
| [17-declare-zone-plan.md](17-declare-zone-plan.md) | **v2.4 宣言区**（除外/横置收窄到 130x170 + 宣言区 650=5 槽 + 4 个新 op） | 动 `decl` 区/宣言槽前必读 |
| [18-topbar-ia-and-overlay-fix-plan.md](18-topbar-ia-and-overlay-fix-plan.md) | **v2.5 顶栏信息架构 + 遮罩穿透契约** | 动顶栏/浮层前必读 |
| [19-rule-engine-plan.md](19-rule-engine-plan.md) | **v3.0 规则引擎契约冻结**（统一 rr/rxc 坐标系 + 四模块 UMD 接口 + 原文 NOTES 反验） | 动引擎/几何前必读 |
| [20-next-iteration-plan.md](20-next-iteration-plan.md) | v3.3 迭代计划（缺口证据表 + P0~P4 分期 + 协作编排） | 排下一轮优先级前必读 |
| [27-auto-response-engine-plan.md](27-auto-response-engine-plan.md) | 完整规则引擎立项（P0–P5 分阶段）· v4.0 自动结算的上位文档 | 做自动结算前必读 |
| [28-auto-resolve-v4-plan.md](28-auto-resolve-v4-plan.md) | **v4.0 第一期契约冻结**：`chain` 状态机 + 5 个 op（declare / payCost / pass / respond / resolve）、结算逆序、`dst` 规则 | 动 chain / 自动结算前必读 |
| [29-auto-resolve-phase2-plan.md](29-auto-resolve-phase2-plan.md) | v4.0 第二期：**AST v1** 语法与解释器（`server/rules/ast.php`、`data/ast_rules.json`、`tools/ast_check.js`） | 动 AST / 效果解析前必读 |
| [30-effects-coverage.md](30-effects-coverage.md) | v4.0 第二期：全卡池 9728 张效果文本四档覆盖率普查（auto 930 / choice 1500 / unknown 7105 / empty 193） | 决定下一步扩哪些效果前必读 |
| [31-auto-resolve-phase3-plan.md](31-auto-resolve-phase3-plan.md) | v4.0 第三期：`respond` 类型限制、`resolve` 校验 `paid`、宣言选 `slot`、同批挂道具、`ast.php` 接入 `effects.php` | 动 chain 契约前必读 |
| [32-auto-resolve-phase4-plan.md](32-auto-resolve-phase4-plan.md) | v4.0 第四期：真人 UI 站位限制（`GET ?act=poslimit`，9827 条点阵）+ 剩余缺口清单与优先级 | 排 v4.0 后续优先级前必读 |
| [35-rule-understanding-inferred-notes.md](35-rule-understanding-inferred-notes.md) | **推定级**规则理解笔记：个人博客 2 篇（門倉甲「～したとき」· コスト≠使用代償 · 鈴緒/輸血パック诱发**已被官方推翻** · 抽牌时机）| 规则理解旁证，不进引擎；升格须官方原文 |
| [45-special-ability-automation.md](45-special-ability-automation.md) | v4.0 第五期立项：特殊能力自动化（玩家选目标 → 服务端按选择执行闭环） | 做能力自动化前必读 |
| [46-known-issues-record.md](46-known-issues-record.md) | **2026-12-24 Master 三项问题的规则考古与落点记录**：①付费应按 EX 值而非属性张数（**已落地：最大流分配模型**）②隐藏手动触发按钮的边界（**已落地**）③回合开始自动抽牌 + 重置询问（**已落地**）| **改费用判据 / 改回合流程前必读** |
| [47-agy-delivery-log-20261227.md](47-agy-delivery-log-20261227.md) | **2026-12-27 反重力 agy 提交台账**：3 个提交（`8f14ed6` / `ae978b4` / `45b3498`）的文件、修复问题与主控纠错；第 4 轮 429 失败 + 后续转 DeepSeek 的归属边界 | 复盘 agy 产出、核对版本归属时查 |
| [../AGENTS.md](../AGENTS.md) | **双端协作规则唯一真源**（WB × CB 文件域划分、测试基线、协作协议） | **所有 agent 开工前必读** |
| [../rule/lycee_verture_rule_text_all.txt](../rule/lycee_verture_rule_text_all.txt) | 官方 LYCEE OVERTURE ジャッジ用詳細ルール全文（编号 0001–1600） | 裁定基准 |

## 模块进度速览（2026-12-06 · v4.0）

> 图例：✅ 已完成（含验收） ｜ 🔨 开发中（部分交付） ｜ ⬜ 未开工 ｜ 详见 04-modules.md 分工总表

| 模块 | 状态 | 已交付 | 下一步 |
|---|---|---|---|
| M1 构筑器 | ✅ 完成 | 搜索/分页/过滤/高级语法/cost 曲线/导入导出/变体折叠/近似搜索/**右键「删此卡全部」**(extras.js) | — |
| M2 对战桌面 | ✅ 完成 | **34 op** 后端全实测 + 前端 UI 全接入（右键菜单/顶栏按钮/叠放·标记渲染/横置徽标/手牌排列）+ **公开徽标 👁**(服务端 revealedIds 回传 + extras.js 渲染) + **v0.9 官方 6 格位（G~L 点对称）+ 格内三层（场地卡/角色/道具）+ 独立横置区** + v1.2 横置区通用化 + v1.3 回合/阶段流程 + v1.6 `[T]` 原地横置 + v2.3 官方列式布局 + v2.4 宣言区 + v2.5 顶栏 IA + **v4.0 chain 状态机 5 op（declare / payCost / pass / respond / resolve）** | — |
| M3 卡牌详情 | ✅ 完成 | detail.js 点击常驻大图面板 + hover tip；`[雪]` 占位替换图标；盖伏卡只显卡背 | 桌面卡 hover 与点击行为统一 |
| M4 中文卡名 | ✅ 完成（机制） | zh.js 覆盖机制（列表行/hover/详情三处中文化, 文件缺失静默） | 无 —— 内容已由 Master 2026-11-11 裁决取消，覆盖机制保留但不启用 |
| M5 规则辅助层 | ✅ 完成 | 费用提示/battle 浮窗/回合指示/牌堆预警/一键整理/总开关 + **v3.0 规则引擎（只读解释器：`web/engine/{geom,effects,snapshot,validate}.js` 纯函数四模块 + `rules.js` 按卡解释）** + v3.2 位置记法结构化解析 + **v4.0 自动结算（默认开启，顶栏开关可退回纯手动桌面：chain 状态机 + 服务端执行并把每一步写进日志 + AST v1 效果解析器 + 真人 UI 站位限制）** | 费用属性匹配 / 角色基本能力·特殊能力的对应（`docs/32` P1/P2）；战斗数学（AP/DP 比较、ダメージ）**不做** |
| M6 部署上线 | ⬜ 未开工 | 本地 PHP 跑通 | CentOS + PHP-FPM 上线（**Master 明确暂缓**，非资源问题） |
| M7 持久化/重连 | ✅ 完成 | **6h 无活动直接删除**（v1.5 起，不再归档；api.php 节流 GC + `tools/clean_rooms.php`）+ **会话持久化/断线重连 + 观战只读链接 + 连接中断可见化 + rev=0 全量一致性** | 无（M7 收口） |

**当前开发中（进行中任务）**：暂无新立项 —— M1/M2/M3/M5/M7 全部收口；M6 部署上线 **未开工且 Master 已明确暂缓**，
不因 v4.0 各期交付而解冻（重新立项须 Master 明确裁决）。M5 的后续可选增量见 `docs/32 §1`（P1 费用属性匹配 / P2 能力对应），
属**需 Master 立项**的候选，不是已开工任务。
M5 补充一条已交付但未进此表的：**v2.0 用户系统 + v2.1 MySQL 存储层**（`DataStore` 抽象 + `JsonFileStore`/`MysqlStore`）——
见 `docs/14`；房间状态本身仍是 JSON 文件 + `flock`。

> 下方各「本轮交付」段落是**当时的历史验收快照**（v0.5~v2.5 各轮的实测数字），
> **不是当前基线**。当前基线以 `AGENTS.md §3` 为唯一真源：
> `engine 57` / `ui_flow 159` / `e2e 249` / `ast_check 434`（不进 verify）/ `store_conformance 94`（需本机 MySQL）。
> 历史快照**保留原数不改写**，此处仅作注记。

**v0.5 本轮交付（集成测试轮）**：新增点击级 UI 验收脚本 `tools/ui_flow_check.js`（当时 58 条），
修复 3 个「点了没反应 / 填了不生效」缺陷 —— ① 卡组保存等操作零回执（新增 toast 回执，覆盖
保存/新建/删除/导入/复制/刷新房间/建房/出拳）；② 建房密码框 `#roomPass` 填了不生效
（原代码误取加入框 `#joinPass`）；③ 建房设密码后房主自己带空密码操作被服务端拒绝
（掷骰/硬币/撤销全失效，`enterTable` 现传入建房密码）。
> ℹ️ 上述 58 是 **v0.5 当时的验收快照**，非当前基线；当前基线见 `AGENTS.md §3`。

**v0.6 本轮交付（M7 联机稳定性 + 公开徽标轮）**：
- **M7 收口（4 项）**：会话持久化（localStorage `lycee_mix_session`，刷新/断网后可一键重连）、连接中断顶栏红色可见化 + 自愈、观战只读分享链接（`?room=` + 🔗 复制按钮）、断线恢复后强制 `rev=0` 全量一致性。本轮 `web/app.js` 仅边界加固 3 处（emptyZones / doReconnect 的 same 分支 / pollState 的 needFullSync 语义），未破坏既有 18 op 与 M5 钩子。
- **公开徽标 👁 落地**：服务端 `sanitize()` 仅向 reveal 操作者本人回传 `revealedIds`（对手/观战永不含此字段，守住信息隐藏铁律）；`web/extras.js` 用 MutationObserver + rAF + 指纹去重渲染徽标，不重复注入 DOM。
- **桌面卡 hover 统一**：hover 出 tip、盖伏只显卡背、常驻面板/拖拽中不弹 tip；卡组 tile 右键「删除此卡全部」经 extras.js 实现，复用 app.js 既有删除入口，不越界改 app.js。
- **验收**：开发代理双轨并行（文件域隔离）→ 独立验收（信息隐藏三视角 curl 交叉验证）→ 测试验收 → 可推送判定。协议层 123/123 + 点击级 UI 58/58 全绿。
  （当轮的「HTTP 端到端 21 条」是用后即弃的临时脚本、未落库，因此**不可复跑**——v0.7 审计已指出该口径失实，此处已删除该说法。）
  > ℹ️ 上述 123/58 是 **v0.6 当时的验收快照**，非当前基线；当前基线见 `AGENTS.md §3`。

**v0.9 本轮交付（官方 6 格位 + 格内三层 + 独立横置区）**：
- **规则考古定案**：以 `rule/lycee_verture_rule_text_all.txt` 原文行号为准，三条决定性条文直接决定数据模型 ——
  ① `0310` 698 行「一格 = 角色 1 + 给予角色的卡 0 张以上 + **场地卡 1**」→ 三层共存；
  ② `0250` NOTES 596 行「エリアカードの効果はプレイヤー自身が使用…**キャラが配置されていなくても処理可能**」→ **场地卡与角色平行、不属于角色**，无角色也能生效；
  ③ `0240` 519/522 行 → 道具上限 1/角色，超限者**破棄**。`0229` 513/500 行 → 角色离场时道具全部破棄、横置状态丢失。
- **存储从自由坐标改为格位**：`zones.field` 仍是扁平数组（保住 8 个既有 op 零改动），每张卡增三个字段 `slot`(G~L) / `layer`(char|area|item|other) / `host`(道具→角色实例)。卡类型由**卡号前缀**推导，服务端不需要卡库。字母按**持有者视角**存储，点对称镜像只在渲染层（`colS = seat==='1' ? col : 2-col`）。
- **独立横置区 `zones.tapped`**（Master 拍板，属偏离官方「横置是卡片状态」的主动选择）：卡片移入该区并记 `fromSlot` 保证可归位；**道具跟着走**、**场地卡原地不动**（三层模型的价值体现）；横置中的角色**仍算占用原格**，防止同格塞两个角色。四条语义均有 e2e T-01~T-07 断言固化。
- **`tapped` 故意不入 `ZONES` 常量**，靠四处显式接入（`newZones` / `sanitize` / `move` 目标白名单 / 其余 op 遍历列表），避免「任何卡都能 move 进横置区」的语义逃逸。漏任何一处都是「静默失效、不报错」，已由 Step-5 全文枚举 `ZONES` 引用点逐一核销。
- **QA 发现并修复 2 个真实 bug**：① 角色已横置时给它装的道具在桌面**完全隐形**（渲染挂在 `if (char)` 分支内）；② `firstEmptySlotForMySeat` 对 item/other 层判定写反，会把道具送进空格导致服务端以「无角色」**把它破棄**。均为「测试全绿但玩家会踩」的类型。
- **验收**：协议层 **163/163**（+21：S-01~14 格位 / T-01~07 横置）+ 点击级 UI **74/74**（+10）；Step-5-Preview 独立审计**放行**，八项核查含全文枚举 `ZONES` 引用点、旧房间 v1→v2 迁移探针（12 个 op 响应零 PHP Notice）、测试断言真实性抽查。
  > ℹ️ 上述 163/74 是 **v0.9 当时的验收快照**，非当前基线；当前基线见 `AGENTS.md §3`。

**v0.8 本轮交付（主流程 + 详情层交互重构）**：
- **根因定位（重要）**：观战提示反复出现**不是权限 bug**——服务端 `sanitize()` 与 op 门禁实测全部正确（第三人 `join` 得 `seat='s'`、观战 op 被拒、房主 op 正常）。真因是**流程设计**：18 个 op 里没有 `leave`，身份一旦粘上只能等 6h 归档；观战门禁写在「装入卡组」而非进桌；首屏被构筑器占满。
- **新增 `act=leave`（第 19 个接口）**：只解绑 `tokens`/`players`，房间与桌面状态全部保留；`hash_equals` 校验 token 归属，**无效 token 绝不误清任何座位**；观战者幂等返回 `seat='s'`；`rev++` 让对端轮询能立刻看到座位已空。
- **观战门禁前置**：`applySeatGating()` 在 `enterTable()` 中一次调用，观战者 8 个玩家专属按钮（构筑/装入/猜拳/重开/标记/撤销/掷骰/硬币）**进桌即 disabled**，不再「选完卡才被拦」。双向可切（座位让出后重连坐上能恢复）。handler 内保留第二道防线，防 `dispatchEvent` 绕过。
- **大厅「对局优先」**：新增 `联机`/`构筑器` Tab（默认联机、状态存 localStorage）；空房列表改为可点的「创建房间」引导并注明「自己一人也能开局演练」；顶栏新增「观战中」徽章与「🚪离开」按钮。
- **详情层去模态（关键交互修复）**：旧 `#detailPanel` 是 `position:fixed;inset:0;background:#0008` 的**全屏模态遮罩**，铺满视口导致下方按钮全部点不了。改为零尺寸 + 无底色 + `pointer-events:none` 的定位容器，仅 `.dp-box` 接收事件；面板按点击锚点定位并夹进视口；`mouseleave` 延迟 280ms 自动关闭（快速移回则取消）。
- **Q&A 折叠**：详情面板 Q&A 默认收起（点击展开、状态按卡号存 localStorage、键盘可达），无 `qa` 字段的卡不渲染该区域；**hover tip 彻底移除 Q&A**（速览不该塞长文本）。
- **验收**：协议层 **142/142** + 点击级 UI **64/64**；`act=leave` 五场景实测通过（含「P1 离开后新人能坐回 seat 1」）；详情层三项交互 jsdom 实测通过。
  > ℹ️ 上述 142/64 是 **v0.8 当时的验收快照**，非当前基线；当前基线见 `AGENTS.md §3`。

**v0.7 交付（安全审计轮）**：
- **双模型交叉审计**：GLM-5.3-Flash 与 DeepSeek-V4.1 各自独立审计全项目 → 主控对两份报告交叉验证并**亲手复现全部关键漏洞**。
- **P0 越权 ×2（已修）**：`move` 跨座位偷牌（对手手牌/deck 的卡能 move 到自己手上并读到卡号）、`flip`/`rotate` 跨座位（可翻开对手盖伏卡看到卡面）。根因是这三个 op 在双座位全部区域查找目标卡，缺少属主校验。
- **P1 输入校验 ×3（已修）**：`ops` 非数组 → PHP Fatal 裸 HTML 混入 JSON；`init.cards` 含数组元素 → Notice 污染响应；`draw`/`see` 的 n 为负数 → `array_splice` 反向语义（手牌反而增加）。
- **P2（已修）**：`tokenDel` 无属主校验；房间列表与日志两处玩家名未过 `esc()`；`startPolling` 无防重入；`op()` 网络失败产生 unhandled rejection。
- **测试盲区封堵（根因修复）**：原 e2e 越权断言只覆盖 stack/reveal，move/flip/rotate/tokenDel 零断言——这正是 P0 存活至今的原因。新增 G 段 9 条断言（含正向对照，防止「修成不能用」）。
- **安全约束**：`op` 的 room/token 只认 POST body，拒绝 query 回退（token 进 URL = 落 access log/历史/Referer 的凭证泄漏）。
- **验收**：协议层 **132/132** + 点击级 UI **58/58**；P0 攻击 4/4 全部失效；正向对照 9/9 合法路径未修坏。
  > ℹ️ 上述 132/58 是 **v0.7 当时的验收快照**，非当前基线；当前基线见 `AGENTS.md §3`。

## 验收脚本（五个，互补）

```bash
# ① 协议/服务端层：e2e 249 条（单机 / 联机 34 op + act=leave / 三视角信息隐藏 / 越权与形变输入 G 段 /
#    chain 五 op 全流程 CH-01~CH-12 / 响应序列化 X-08·X-09 / respond 与 paid 校验 Y-01~Y-08 /
#    服务端权威站位校验 Z-01~Z-05 / 回归 / 性能）
node tools/e2e_check.js

# ② 点击级 UI 层：ui_flow 159 条（真实点按钮、填表单、读 localStorage 的端到端用户路径；
#    含自动结算开关 A-U01~A-U09、X 段 B-U01~B-U04、站位限制 C-U01~C-U03）
node tools/ui_flow_check.js

# ③ 规则引擎层：engine 57 条（纯 Node，零浏览器零服务器；位置记法契约 v4 断言 P-01~P-12、同名与换装同名 V-07a~c）
node tools/engine_check.js

# ④ AST 守门层：ast_check 434 条（纯 Node + php CLI，零服务器；AST v1 定档与守门断言，docs/29）
#    暂不并入 collab verify
node tools/ast_check.js

# ⑤ 存储层等价性：94 条（需本机 MySQL 127.0.0.1:3306 / root / 空密码 / 库 lycee_test；**只在动 server/store* 时跑**）
php tools/store_conformance.php
```

依赖 jsdom 的只有 ②；`e2e_check.js` / `ui_flow_check.js` 会读 `LYCEE_JSDOM` 环境变量定位 jsdom 路径（默认临时安装目录）。
③ / ④ 是纯 Node（④ 另需 `php` CLI），都不进浏览器。
产物：`tools/e2e_last_run.log` + `tools/e2e_last_report.json`、`tools/ui_flow_report.json`。
一键：`node tools/collab.js verify`（快检：语法 + engine）/ `verify --full`（加 ui_flow + e2e，需 8642 在跑；不含 ast_check）。

**断言数说明**：各脚本的条数是**运行时动态统计**（由脚本自身遍历/用例表算出），不是写死在脚本里的固有属性；
因此文档里写的数字是**某次实测快照**，改动脚本后以实际运行输出为准（`AGENTS.md §3` 是基线真源）。
已知偶发：`e2e B-05b`（观战隔离）约 1/5 概率假红，**复跑即绿**，不要为它改产品代码。

**为什么要分层**：`e2e_check.js` 直接驱动 api.php + 内部变量，能验协议正确性，
但**验不出「点了没反应」**——功能其实生效、界面零回执时它照样全绿。
`ui_flow_check.js` 专补这块：死按钮扫描（点每个按钮看有无 DOM/存储/弹窗/toast 回执）、
localStorage 持久化、建房密码、观战只读等真实操作路径。
v0.5 的 3 个缺陷（保存无回执 / 建房密码失效 / 带密码建房后房主自己被拒）正是由它发现的。
`engine_check.js` 则把规则引擎的坐标/记法语义钉成纯函数断言，不依赖浏览器与服务器。
`ast_check.js` 把 AST v1 的定档与守门断言钉成纯 Node + `php -r` 的子进程检查，同样零浏览器零服务器。

## 一分钟上手

```bash
cd C:/Users/Flagalac/WorkBuddy/lycee_simulator_mix
php -S 127.0.0.1:8642 server/router.php   # 必须走 router.php
# 打开 http://127.0.0.1:8642/web/
```

> ⚠️ **不要用 `php -S 127.0.0.1:8642 -t .`**（本文件早期版本的写法，已废弃）。
> `-t .` 会把整个仓库当 web root，`server/rooms/*.json`（双方手牌 + 座位 token）、
> `.git/config`、`plan.md`、`tools/` 全都能被直接下载 —— 业务层的 `sanitize()` 拦不住，
> 因为这种请求根本走不到业务逻辑。`server/router.php` 是**前缀白名单**门禁，
> 只放行 `/web/` 与 `/server/api.php`，其余一律 403。
> Windows 下也可直接双击 `tools/serve.bat`（等价命令）。

## 仓库结构

```
web/          前端 (index.html / app.js / style.css / detail.js / rules.js / extras.js / gallery.js / cards.json / icons/ / cards/本地兜底图)
              engine/ 子目录 = v3.0 规则引擎四模块 (geom / effects / snapshot / validate.js) + rules.js 按卡解释
server/       api.php (房间制状态同步) / router.php (唯一门禁) / store.php (JsonFileStore + MysqlStore 双后端) / config.php
              rules/ 子目录 = v4.0 自动结算 (ast.php AST v1 解释器 / effects.php 效果白名单)
              房间状态默认 = JSON 文件 + flock；账号与卡组库可切 MySQL（LYCEE_STORE_BACKEND=mysql）
data/         carddb.json (卡牌基础字典) / spider_cards.json (爬虫侧) / cdn_missing.json
              ast_rules.json (AST v1 规则表) / card_poslimit.json (站位限制点阵) / effects_survey.json (全卡池普查)
tools/        etl_spider.py / merge_cards.py / export_images.py / check_cdn.py / verify_cdn_all.py
              collab.js (WB×CB 协作 CLI) / engine_check.js / ui_flow_check.js / e2e_check.js / ast_check.js / store_conformance.php
docs/         本文档中心
.collab/      双端协作信箱（看板 STATE.md / 任务卡 tasks/ / 交接单 outbox/）
```

## 硬事实速查（已验证，勿再考证）

- 卡牌总数 **9728**：CH 8368 / EV 871 / IT 298 / AR 191；闪卡 1943
- 属性枚举：`Star=星 Snow=雪 Moon=Moon 花 Flower 宙 Sky 日 Sun`（数值 0-5；0=Star 极稀有）
- 属性图标：`cr_icon_01=雪 02=月 03=花 04=宙 05=日 06=無 08=0 09=T`（web/icons/ 已复用）
- 卡图 CDN：`https://moetcg-card.hkg.bcebos.com/lycee-img/{ch|ev|it|ar}_{编号数字}{后缀字母大写}_l.jpg`
  - 例：`CH-5629B` → `ch_5629B_l.jpg`；`EV-0639` → `ev_0639_l.jpg`
- **本项目自带规则引擎**：默认开启自动结算，顶栏开关可退回纯手动模式；规则来源见 `01-overview.md §2`
  - v3.0 起**前端辅助引擎**（`web/engine/*`）为只读解释器，不写 state、不发 op；
    **v4.0 起默认开启服务端自动结算**（`AGENTS.md §0`，顶栏开关可退回纯手动桌面）。
    服务端已独立实现 chain 状态机（5 op）、原子支付、战斗状态机与战斗数学
    （AP/DP 比较、DMG、シールド逐点、ダウン）、胜负判定、站位权威校验、continuous 派生重算、
    诱発两阶段注册+解决（含予約六类），以及「玩家通过 UI 明确选目标 → 服务端按选择执行」闭环
    （`selectTarget` / `docs/45` S1）。自动结算的效果白名单限于抽 / 弃 / 横置 / 唤醒 / 登场 / 进墓这类
    能一眼定死的效果；**禁止的是服务端自己挑目标或自行决定延后时点** —— 涉及这类选择/时点的卡效
    降级为「提示原文、不执行」（能力效果分支目前亦只写原文提示，未进 `applyEffect`，见 `e2e K-05`）。
- 卡组存档结构：`{DeckName, CardAssetIDs[], Sleeve, Playmat}`（localStorage 兼容）
