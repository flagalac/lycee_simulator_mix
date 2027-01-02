# Lycee Simulator Mix — 研发文档中心

> 定位：**一个基于旧 lycee 规则、兼容 AI 接入的自动化对战模拟工具**。
> 规则来源：旧 lycee 完整详细规则已无法找到，本项目依据新版 lycee overture 规则、05 年旧 lycee 规则、
> 规则手册、新老规则差异 FAQ 与玩家还原的处理实例，交叉还原出 14 年末时期的最终版本旧 lycee 规则（见 `01-overview.md §2`）。
> 当前状态：**v4.0 + 2026-12-24 ~ 2027-01-02 各轮增量** ——
> v4.0（默认开启自动结算，顶栏开关可退回纯手动 + `chain` 状态机 5 op + AST v1 + 真人 UI 站位限制）；
> 2026-12-24（EX 点数成本口径 · 隐藏手动入口 · 回合自动抽牌与重置确认，`docs/46`）；
> 2026-12-27（S2a `grantAbility`/`forbidEffect` + S2b-1~5 常时/道具/エリア/宣言型 forbid 自动结算，`docs/46 §7.3`）；
> 2026-12-31 ~ 2027-01-02（`docs/48` / `docs/49` 全量交付、`docs/50` §5~§9：AI 战斗闭环 · 有效数值条 `bs` · 位移系基本能力选格执行 `T-066` · 自动模式前端收敛与拖拽分流 · `autoModeOpDeny` 统一守门 + `surrender` op · 安全收口（测试旁路环境闸门）· `T-068` 战斗关键词 `サイドアタック`/`アタッカー`/`ディフェンダー` + AI 战斗支援）。
> **生产已上线**：https://lycee.moetcg.club/ （AWS EC2 + 宝塔 Docker + nginx 白名单 + HTTPS，见 `docs/04` M6）。
> 早期各轮（v0.4~v3.2）的交付快照已迁入 [CHANGELOG-snapshots.md](CHANGELOG-snapshots.md)，见各专题文档与 git 历史。
> **验收基线与 op 总数不在本文件双写**：数字唯一真源 = `AGENTS.md §3`，op 列表唯一真源 = `docs/03-architecture.md`。
> （截至 2027-01-02：e2e 518 / ui_flow 218 / engine 57 / ast_check 496 / e2e_autoround 14 /
> `node --check` 27 js / op 56 —— 数字会变，以 `AGENTS.md §3` 为准。）
> 质量流程：双模型交叉审计 → 并行开发代理（文件域隔离）→ 独立测试验收 → 推送。

## 文档地图（按职责分 4 组）

### A. 核心必读（现行有效）

| 文档 | 内容 | 谁读 |
|---|---|---|
| [01-overview.md](01-overview.md) | 项目定位、规则来源与还原背景、设计原则 | 所有 agent 必读 |
| [02-data.md](02-data.md) | 双数据源、卡牌 schema、ETL 管线、CDN 资源 | 数据/前端 agent |
| [03-architecture.md](03-architecture.md) | 总体架构、同步协议、状态模型、信息隐藏、**op 全集（唯一真源）** | 后端/联机 agent |
| [04-modules.md](04-modules.md) | M1-M7 模块规格、验收标准、**agent 分工表**（数字不在此维护） | 所有 agent |
| [05-roadmap.md](05-roadmap.md) | 功能增强提案、优先级路线图（含「明确不做」单一真源引用） | 规划者 |
| [06-conventions.md](06-conventions.md) | 代码约定、agent 交接协议、测试方法 | 所有 agent 必读 |
| [46-known-issues-record.md](46-known-issues-record.md) | **2026-12-24 三项问题的规则考古与落点记录**（EX 成本口径 / 隐藏手动入口 / 回合自动抽牌+重置确认）+ **§7 落地状态**（含 S2a / S2b-1~5） | 改费用判据 / 改回合流程 / 查 S2 进度前必读 |
| [47-agy-delivery-log-20261227.md](47-agy-delivery-log-20261227.md) | **2026-12-27 反重力 agy 提交台账**（3 个提交的文件、修复问题、主控纠错；第 4 轮 429 失败） | 复盘 agy 产出、核对版本归属时查 |
| [48-next-phase-plan.md](48-next-phase-plan.md) | **v4.0 第六期执行计划（已交付）**（S2b-6 / `selection.kind='slot'` / G1·G2 道具授予 / EV-0583 / T-054~T-055） | 查第六期设计溯源 |
| [49-next-phase-plan.md](49-next-phase-plan.md) | **v4.0 第七期执行计划（已交付）**（P0 前端能力闭环 & AI `auto` 适配 & 测试卫生 + P1 `T-059~T-061` + P2 `T-062` 草案） | 查第七期设计溯源 |
| [50-next-phase-plan.md](50-next-phase-plan.md) | **v4.0 第八期：玩法优化计划 + §5~§9 交付记录**（T-063 AI 战斗闭环 / T-064 EX 汇总与高亮 / T-065 `bs` 数值条与战斗预览 / 场地同名 1 枚拦截 / manual 欠费死锁双保险 / T-067 卡池 0 张不立项 / T-066 位移系选格执行 / 自动模式前端收敛 / `autoModeOpDeny` + `surrender` / 安全收口 + T-068 战斗关键词） | **当前计划与遗留候选的唯一真源** |
| [../AGENTS.md](../AGENTS.md) | **双端协作规则唯一真源**（文件域划分、测试基线、协作协议） | **所有 agent 开工前必读** |

### B. 规则基准与考古语料

| 文档 | 内容 | 谁读 |
|---|---|---|
| [07-老Lycee-FAQ结构化笔记.md](07-老Lycee-FAQ结构化笔记.md) | 老版官方 FAQ 全量 2226 条裁定中文结构化笔记（91 章 / 119 处待确认） | 规则引擎 agent 必读 |
| [08-新旧规则差异与旧版专属能力.md](08-新旧规则差异与旧版专属能力.md) | 旧→OVERTURE 变更点 12 条核验、老版 17 种基本能力全表、新旧对照、コンバージョン | 规则引擎 agent 必读 |
| [35-rule-understanding-inferred-notes.md](35-rule-understanding-inferred-notes.md) | **推定级**规则理解笔记（个人博客：～したとき / コスト≠使用代償 / 抽牌时机等）| 旁证，不进引擎；升格须官方原文 |
| [36-2005规则扫描件恢复与差异核对.md](36-2005规则扫描件恢复与差异核对.md) | 2005 年 12 月旧规则扫描件（24 页纯图）恢复与差异核对记录 | 规则考古时查 |
| [37-2005版旧Lycee规则全文（转录）.md](37-2005版旧Lycee规则全文（转录）.md) | 2005 版旧 Lycee 详细规则**全文转录**（EX 成本口径出处：印刷 p12） | 规则考古基准语料 |
| [../rule/lycee_verture_rule_text_all.txt](../rule/lycee_verture_rule_text_all.txt) | 官方 LYCEE OVERTURE ジャッジ用詳細ルール全文（编号 0001–1600） | 裁定基准 |

### C. AI 与解析专项（含此前漏记的 16 份 + 45；36/37 已归 B 组）

| 文档 | 内容 | 谁读 |
|---|---|---|
| [21-ai-opponent-plan.md](21-ai-opponent-plan.md) | AI 对手接入契约与最小可玩决策循环（设计） | 改 AI 对手前 |
| [22-ai-opponent-dev-log.md](22-ai-opponent-dev-log.md) | AI 对手接入开发计划与过程记录 | 同上 |
| [23-deck-seed-from-original.md](23-deck-seed-from-original.md) | 公共卡组库种子数据导入（19 套 60 张） | 动卡组库种子时 |
| [24-desk-view-and-ai-rules.md](24-desk-view-and-ai-rules.md) | 桌面视角与 AI 规则修正（2026-12-04） | 视角/边距相关 |
| [25-position-limit-from-db.md](25-position-limit-from-db.md) | 站位限制从本地采集库提取并接入 AI（`card_poslimit.json`） | 动登場制限时 |
| [26-dual-ai-longrun-findings.md](26-dual-ai-longrun-findings.md) | 双 AI 长跑对战过程与问题清单 | 长跑/稳定性 |
| [33-rule-faq-implementation-audit.md](33-rule-faq-implementation-audit.md) | 规则 / FAQ / 实现差异审计（2026-12-08） | 审计溯源 |
| [34-gap-remediation-plan.md](34-gap-remediation-plan.md) | 规则缺口处理计划（`docs_claims_check.js` 按 §P-D / §3.5 / §2 A1 引用数字） | 动数字守门前必读 |
| [38-special-ability-feasibility.md](38-special-ability-feasibility.md) | 特殊能力自动化可行性结论（不建议全量，只做白名单） | 排自动化范围 |
| [39-runtime-triad-implementation-plan.md](39-runtime-triad-implementation-plan.md) | 运行时三桶（起动/誘発/常時）实现拆分计划 | 动三桶分类器前 |
| [40-runtime-triad-subtasks.md](40-runtime-triad-subtasks.md) | 运行时三桶详细分工子任务清单（P7a~P7l、T1~T4-4；代码注释按 `docs/40 T4-4` 等溯源） | 同上 |
| [41-effect-parsing-coverage-plan.md](41-effect-parsing-coverage-plan.md) | 效果解析覆盖率专项（T7）拆分实现计划（`tools/parse_coverage_report.js` 引用 `docs/41`） | 动解析覆盖率时 |
| [41b-rule-engine-diff-fixes.md](41b-rule-engine-diff-fixes.md) | 规则引擎差异修正（2026-12-10：`mode auto/manual`、原子支付、優先两段、同名拦截等） | 查规则修正来历 |
| [42-parse-coverage-families.md](42-parse-coverage-families.md) | T7-2 解析覆盖率家族裁决表（哪些家族可做/不做） | 扩 AST/执行层前 |
| [43-condition-data-contract.md](43-condition-data-contract.md) | 条件求值数据契约与补齐待办（含 `sex` 回填 T7-D1） | 动条件求值前 |
| [44-rule-engine-suggestions-review.md](44-rule-engine-suggestions-review.md) | 规则引擎优化建议核验与落地 | 查优化建议处置 |
| [45-special-ability-automation.md](45-special-ability-automation.md) | v4.0 第五期特殊能力自动化立项 + S1 `selectTarget` 闭环 + §7 S2 待办 | 做能力自动化前必读 |

### D. 版本设计与历史契约档案

| 文档 | 内容 | 谁读 |
|---|---|---|
| [09-field-slot-refactor-plan.md](09-field-slot-refactor-plan.md) | 场地 6 格位 + 格内三层 + 独立横置区 改造规格书 | 改场地/做规则引擎前必读 |
| [10-table-layout-and-builder-plan.md](10-table-layout-and-builder-plan.md) | v1.0 点对称桌面布局 + 抽牌可见化 + `[T]` 语义分离 + P0 静态目录封堵 | 改桌面/构筑器/部署前必读 |
| [11-turn-semantics-and-rule-assist-plan.md](11-turn-semantics-and-rule-assist-plan.md) | v1.2 横置区通用化 + 同オーダー/隣接/同列判定 + 空白格右键菜单 | 改判定/桌面交互前必读 |
| [12-turn-phase-and-cost-payment-plan.md](12-turn-phase-and-cost-payment-plan.md) | v1.3~v1.5 回合/阶段流程 + `[T]` 支付 + 术语中文化 + 抽牌额度 | 改回合流程前必读 |
| [13-tapped-zone-aside-refactor.md](13-tapped-zone-aside-refactor.md) | v1.6 契约冻结：`[T]`＝原地旋转 90°、`tapped` 回归横置区、`op wakeup`、v3→v4 迁移 | 动 `[T]`/横置区/唤醒前必读 |
| [14-user-and-deck-system-plan.md](14-user-and-deck-system-plan.md) | v2.0/v2.1 用户系统 + 卡组库：`DataStore` 抽象 + `JsonFileStore`/`MysqlStore`、`act=user`/`act=deck`、DDL | 改账号/卡组/存储层前必读 |
| [15-layout-density-and-overlay-fix-plan.md](15-layout-density-and-overlay-fix-plan.md) | v2.2 桌面密度收敛 + 遮罩点击修复 | 改桌面尺寸/遮罩前必读 |
| [16-official-column-layout-plan.md](16-official-column-layout-plan.md) | v2.3 官方列式布局（手牌归左 / 卡组墓地归右 / 格位点对称） | 改区域布局前必读 |
| [17-declare-zone-plan.md](17-declare-zone-plan.md) | v2.4 宣言区（除外/横置收窄 + 宣言区 650=5 槽 + 4 个新 op） | 动 `decl` 区前必读 |
| [18-topbar-ia-and-overlay-fix-plan.md](18-topbar-ia-and-overlay-fix-plan.md) | v2.5 顶栏信息架构 + 遮罩穿透契约 | 动顶栏/浮层前必读 |
| [19-rule-engine-plan.md](19-rule-engine-plan.md) | v3.0 规则引擎契约冻结（统一 rr/rxc 坐标 + 四模块 UMD 接口 + 原文 NOTES 反验） | 动引擎/几何前必读 |
| [20-next-iteration-plan.md](20-next-iteration-plan.md) | v3.3 迭代计划（缺口证据表 + P0~P4 分期 + 协作编排） | 排下一轮优先级前必读 |
| [27-auto-response-engine-plan.md](27-auto-response-engine-plan.md) | 完整规则引擎立项（P0–P5 分阶段）· v4.0 自动结算的上位文档 | 做自动结算前必读 |
| [28-auto-resolve-v4-plan.md](28-auto-resolve-v4-plan.md) | v4.0 第一期契约冻结：`chain` 状态机 + 5 个 op、结算逆序、`dst` 规则 | 动 chain / 自动结算前必读 |
| [29-auto-resolve-phase2-plan.md](29-auto-resolve-phase2-plan.md) | v4.0 第二期：AST v1 语法与解释器（`server/rules/ast.php`、`data/ast_rules.json`、`tools/ast_check.js`） | 动 AST / 效果解析前必读 |
| [30-effects-coverage.md](30-effects-coverage.md) | v4.0 第二期：全卡池 9728 张效果文本四档覆盖率普查 | 决定下一步扩哪些效果前必读 |
| [31-auto-resolve-phase3-plan.md](31-auto-resolve-phase3-plan.md) | v4.0 第三期：`respond` 类型限制、`resolve` 校验 `paid`、宣言选 `slot`、同批挂道具、`ast.php` 接入 | 动 chain 契约前必读 |
| [32-auto-resolve-phase4-plan.md](32-auto-resolve-phase4-plan.md) | v4.0 第四期：真人 UI 站位限制 + P0-b 服务端权威校验 + 剩余缺口清单与优先级 | 排 v4.0 后续优先级前必读 |
| [CHANGELOG-snapshots.md](CHANGELOG-snapshots.md) | v0.5~v0.9 历史交付快照（**原数保留，非当前基线**） | 查历史时读 |

## 模块进度速览（2027-01-02 更新）

> 图例：✅ 已完成（含验收） ｜ 🔨 开发中（部分交付） ｜ ⬜ 未开工 ｜ 详见 04-modules.md 分工总表。
> **断言数 / op 总数不要抄到这里**：以 `AGENTS.md §3` 与 `docs/03-architecture.md` 为准。

| 模块 | 状态 | 已交付 | 下一步 |
|---|---|---|---|
| M1 构筑器 | ✅ 完成 | 搜索/分页/过滤/高级语法/cost 曲线/导入导出/变体折叠/近似搜索/右键「删此卡全部」 | — |
| M2 对战桌面 | ✅ 完成 | 全部 op 后端实测 + 前端 UI 全接入 + 公开徽标 + 6 格位三点对称 + 横置区 + v1.3 回合流程 + v1.6 `[T]` + v2.3 列式布局 + v2.4 宣言区 + v2.5 顶栏 IA + **v4.0 chain 状态机 5 op + 自动结算开关 + 隐藏手动入口 + 重置确认弹窗** + 2027-01-02 自动模式前端收敛/拖拽分流 · 认输 `surrender` · 视角切换 | — |
| M3 卡牌详情 | ✅ 完成 | detail.js 常驻大图面板 + hover tip + 盖伏卡只显卡背 + 默认卡背 `web/cardback.webp`（四模块统一） | — |
| M4 中文卡名 | ✅ 完成（机制） | zh.js 覆盖机制保留但不启用（Master 2026-11-11 裁决取消内容） | — |
| M5 规则辅助层 | ✅ 完成（v4.0 默认自动结算） | 软辅助 + v3.0 规则引擎（只读解释器）+ v3.2 位置记法解析 + **v4.0 默认自动结算（顶栏开关可退回手动）** + **2026-12-24 EX 点数成本口径 / 隐藏手动入口 / 回合自动抽牌+重置确认**（`docs/46`）+ **2026-12-27 S2a `grantAbility`/`forbidEffect` + S2b-1~5 守门与宣言型 forbid 自动结算**（`docs/46 §7.3`）+ **2026-12-31~2027-01-02 S2b-6 / EV-0583 / T-055 / AI 战斗 / `bs` 数值条 / T-066 位移系选格 / `autoModeOpDeny` / T-068 战斗关键词与安全收口**（`docs/50` §5~§9） | 剩余候选见 `docs/50 §2`（T-069/T-070） |
| M6 部署上线 | ✅ 已上线 | 生产环境：AWS EC2 + 宝塔 Docker（lnmp / PHP 7.4）+ nginx 白名单（`web/` 静态 + 唯一 fastcgi `/server/api.php`）+ Let's Encrypt HTTPS；入口 https://lycee.moetcg.club/ | 运维维护（证书续期 / 容器内 `git pull` 更新 / 线上数据备份） |
| M7 持久化/重连 | ✅ 完成 | 6h GC + 会话持久化/断线重连 + 观战只读链接 + rev=0 全量一致性 | 无 |

**当前状态（2027-01-02）**：
- `docs/48`（第六期）与 `docs/49`（第七期）均已全量交付；`docs/50 §5~§8` 的本轮交付（T-063~T-066、自动模式前端收敛、A 线 P0 后端守门 + `surrender`）与 §9（安全收口 + T-068 战斗关键词 + AI 战斗支援）已验收。
- **当前无在途开发任务**；剩余候选见 `docs/50 §2`（T-069 `nextWakeup` 扩卡 + 手牌宣言能力草案 / T-070 构筑器统计与日志筛选）。
- **M6 部署上线已落地**（不再暂缓）：生产地址 https://lycee.moetcg.club/ ，部署形态见 `docs/04` M6。
- M5 补充：v2.0 用户系统 + v2.1 MySQL 存储层（`docs/14`）；房间状态本身仍是 JSON 文件 + `flock`。

## 验收脚本（互补，条数以 `AGENTS.md §3` 与运行输出为准）

```bash
# ① 协议/服务端层：随开发增长（单机 / 联机 op + act=leave / 三视角信息隐藏 / 越权与形变输入 G 段 /
#    chain 五 op 全流程 / 响应序列化 / respond 与 paid / 服务端权威站位 / 费用 EX 口径 / 能力 forbid / 回归 / 性能）
node tools/e2e_check.js                  # 需要 8642 在跑

# ② 点击级 UI 层：真实点按钮、填表单、读 localStorage 的端到端用户路径
#    （自动结算开关 / 隐藏手动入口 / 重置确认弹窗 / 站位限制 / 战斗 UI / シールド / ダウン）
node tools/ui_flow_check.js              # 需要 8642 在跑

# ③ 规则引擎层：纯 Node，零浏览器零服务器（位置记法契约、同名与换装同名）
node tools/engine_check.js

# ④ AST 守门层：纯 Node + php CLI，零服务器（AST v1 定档 + AST v2 结构切分/trigger + 分类器守门）
node tools/ast_check.js                  # 已进 collab verify

# ⑤ 存储层：无 MySQL 依赖的两份（默认生产后端 JsonFileStore + 两后端结构对等）；
#    store_conformance.php 需要本机 MySQL（127.0.0.1:3306 / root / 空密码 / 库 lycee_test），改 server/store* 时才跑
php tools/store_json_check.php
php tools/store_parity_check.php
php tools/store_conformance.php          # 需本机 MySQL

# ⑥ 回合自动抽牌 + 重置确认（e2e 同类，独立脚本）
node tools/e2e_autoround_check.js        # 需要 8642 在跑

# ⑦ 文档守门（纯 Node，已进 collab verify）
node tools/docs_claims_check.js          # 卡池数字 / 契约结构
node tools/docs_structure_check.js       # docs 结构：README 覆盖 / 无重复编号 / 无下划线文件名
```

依赖 jsdom 的只有 ②；`e2e_check.js` / `ui_flow_check.js` 会读 `LYCEE_JSDOM` 环境变量定位 jsdom 路径（默认临时安装目录）。
③ / ④ 是纯 Node（④ 另需 `php` CLI），都不进浏览器。
产物：`tools/e2e_last_report.json` + `tools/e2e_last_run.log`、`tools/ui_flow_report.json`。
一键：`node tools/collab.js verify`（快检：语法 + engine + 存储层 + ast + docs）
/ `verify --full`（加 ui_flow + e2e，需 8642 在跑）。

**断言数说明**：各脚本的条数是**运行时动态统计**（由脚本自身遍历/用例表算出），不是写死在脚本里的固有属性；
因此文档里写的数字是**某次实测快照**，改动脚本后以实际运行输出为准（`AGENTS.md §3` 是基线真源）。
`e2e B-05b`（观战隔离）曾约 1/5 概率假红，**已于 2026-12-09 根治**（真因与修法见 `AGENTS.md §3` 底部），不再作为已知偶发。

**为什么要分层**：`e2e_check.js` 直接驱动 api.php + 内部变量，能验协议正确性，
但**验不出「点了没反应」**——功能其实生效、界面零回执时它照样全绿。
`ui_flow_check.js` 专补这块：死按钮扫描、localStorage 持久化、建房密码、观战只读等真实操作路径。
`engine_check.js` 把规则引擎的坐标/记法语义钉成纯函数断言，不依赖浏览器与服务器。
`ast_check.js` 把 AST v1/v2 的定档与守门断言钉成纯 Node + `php -r` 的子进程检查。
`docs_claims_check.js` / `docs_structure_check.js` 守的是「文档本身不准漂」。

## 一分钟上手

```bash
cd <仓库根目录>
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
web/          前端 (index.html / app.js / style.css / detail.js / rules.js / extras.js / gallery.js / cards.json / icons/ / cards/ 本地兜底图)
              engine/ 子目录 = v3.0 规则引擎四模块 (geom / effects / snapshot / validate.js) + rules.js 按卡解释
server/       api.php (房间制状态同步) / router.php (唯一门禁) / store.php (JsonFileStore + MysqlStore 双后端)
              config.php / json.php / rooms_gc.php / store_data/ / rooms/ (JSON 房间状态，运行时生成)
              rules/ 子目录 = v4.0 自动结算 (ast.php / abilities.php / cards_repo.php / effects.php)
              房间状态默认 = JSON 文件 + flock；账号与卡组库可切 MySQL（LYCEE_STORE_BACKEND=mysql）
data/         carddb.json / spider_cards.json / cdn_missing.json / ast_rules.json / card_poslimit.json
              effects_survey.json / ability_annotations*.json / parse_coverage_report.json
tools/        etl_spider.py / merge_cards.py / export_images.py / check_cdn.py / verify_cdn_all.py
              collab.js / engine_check.js / ui_flow_check.js / e2e_check.js / e2e_autoround_check.js
              ast_check.js / docs_claims_check.js / docs_structure_check.js
              store_json_check.php / store_parity_check.php / store_conformance.php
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
    降级为「提示原文、不执行」（能力效果分支现行仅白名单 forbid 已自动结算：CH-4231 系 / CH-1071 系，
    见 `docs/46 §7.3`；其余仍只写原文提示，`e2e K-05`）。
- 卡组存档结构：`{DeckName, CardAssetIDs[], Sleeve, Playmat}`（localStorage 兼容）
