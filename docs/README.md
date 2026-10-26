# Lycee Simulator Mix — 研发文档中心

> 目标：复刻并超越已停运的《Lycee Overture Simulator》（riki Games, 2021, Unity+Photon）。
> 当前状态：**v0.7**（Web 单页 + PHP 后端 + 9728 卡全量数据 + **18 个 op** + 规则辅助层；
> 协议层 **132** 条 + 点击级 UI **58** 条验收全绿；安全审计轮修复 P0 越权 ×2 并封堵测试盲区）
> 质量流程：双模型交叉审计 → 并行开发代理（文件域隔离）→ 独立测试验收 → 推送；
> 已完成 4 轮：v0.4 协议层 / v0.5 点击级 UI / v0.6 M7+公开徽标 / v0.7 安全审计（见 docs/06-conventions.md §5）

## 文档地图（按职责入口）

| 文档 | 内容 | 谁读 |
|---|---|---|
| [01-overview.md](01-overview.md) | 项目定位、原版逆向结论、设计原则 | 所有 agent 必读 |
| [02-data.md](02-data.md) | 双数据源、卡牌 schema、ETL 管线、CDN 资源 | 数据/前端 agent |
| [03-architecture.md](03-architecture.md) | 总体架构、同步协议、状态模型、信息隐藏 | 后端/联机 agent |
| [04-modules.md](04-modules.md) | M1-M7 模块规格、验收标准、**agent 分工表** | 所有 agent |
| [05-roadmap.md](05-roadmap.md) | 优化提案（超越原版部分）、优先级路线图 | 规划者 |
| [06-conventions.md](06-conventions.md) | 代码约定、agent 交接协议、测试方法 | 所有 agent 必读 |
| [07-老Lycee-FAQ结构化笔记.md](07-老Lycee-FAQ结构化笔记.md) | 老版官方 FAQ 全量 2226 条裁定中文结构化笔记（91 章 / 119 处待确认） | 规则引擎 agent 必读 |
| [08-新旧规则差异与旧版专属能力.md](08-新旧规则差异与旧版专属能力.md) | 旧→OVERTURE 变更点 12 条核验、老版 17 种基本能力全表、新旧对照、コンバージョン | 规则引擎 agent 必读 |
| [../rule/lycee_verture_rule_text_all.txt](../rule/lycee_verture_rule_text_all.txt) | 官方 LYCEE OVERTURE ジャッジ用詳細ルール全文（编号 0001–1600） | 裁定基准 |

## 模块进度速览（2026-10-26 · v0.7）

> 图例：✅ 已完成（含验收） ｜ 🔨 开发中（部分交付） ｜ ⬜ 未开工 ｜ 详见 04-modules.md 分工总表

| 模块 | 状态 | 已交付 | 下一步 |
|---|---|---|---|
| M1 构筑器 | ✅ 完成 | 搜索/分页/过滤/高级语法/cost 曲线/导入导出/变体折叠/近似搜索/**右键「删此卡全部」**(extras.js) | — |
| M2 对战桌面 | ✅ 完成 | 18 op 后端全实测 + 前端 UI 全接入（右键菜单/顶栏按钮/叠放·标记渲染/横置徽标/手牌排列）+ **公开徽标 👁**(服务端 revealedIds 回传 + extras.js 渲染) | — |
| M3 卡牌详情 | ✅ 完成 | detail.js 点击常驻大图面板 + hover tip；`[雪]` 占位替换图标；盖伏卡只显卡背 | 桌面卡 hover 与点击行为统一 |
| M4 中文卡名 | ✅ 完成 | zh.js 覆盖机制（列表行/hover/详情三处中文化, 文件缺失静默） | 众包提交入口（远期） |
| M5 规则辅助层 | ✅ 完成 | 费用提示/battle 浮窗/回合指示/牌堆预警/一键整理/总开关, 全非阻断 | 费用判定精确化（需服务端费用区状态） |
| M6 部署上线 | ⬜ 未开工 | 本地 PHP 跑通 | CentOS + PHP-FPM 上线 |
| M7 持久化/重连 | ✅ 完成 | 6h 房间归档 + **会话持久化/断线重连 + 观战只读链接 + 连接中断可见化 + rev=0 全量一致性** | 无（M7 收口） |

**当前开发中（进行中任务）**：M6 部署上线（下一步可启动，未开工）。M1/M2/M3/M7 全部收口。

**v0.5 本轮交付（集成测试轮）**：新增点击级 UI 验收脚本 `tools/ui_flow_check.js`（58 条），
修复 3 个「点了没反应 / 填了不生效」缺陷 —— ① 卡组保存等操作零回执（新增 toast 回执，覆盖
保存/新建/删除/导入/复制/刷新房间/建房/出拳）；② 建房密码框 `#roomPass` 填了不生效
（原代码误取加入框 `#joinPass`）；③ 建房设密码后房主自己带空密码操作被服务端拒绝
（掷骰/硬币/撤销全失效，`enterTable` 现传入建房密码）。

**v0.6 本轮交付（M7 联机稳定性 + 公开徽标轮）**：
- **M7 收口（4 项）**：会话持久化（localStorage `lycee_mix_session`，刷新/断网后可一键重连）、连接中断顶栏红色可见化 + 自愈、观战只读分享链接（`?room=` + 🔗 复制按钮）、断线恢复后强制 `rev=0` 全量一致性。本轮 `web/app.js` 仅边界加固 3 处（emptyZones / doReconnect 的 same 分支 / pollState 的 needFullSync 语义），未破坏既有 18 op 与 M5 钩子。
- **公开徽标 👁 落地**：服务端 `sanitize()` 仅向 reveal 操作者本人回传 `revealedIds`（对手/观战永不含此字段，守住信息隐藏铁律）；`web/extras.js` 用 MutationObserver + rAF + 指纹去重渲染徽标，不重复注入 DOM。
- **桌面卡 hover 统一**：hover 出 tip、盖伏只显卡背、常驻面板/拖拽中不弹 tip；卡组 tile 右键「删除此卡全部」经 extras.js 实现，复用 app.js 既有删除入口，不越界改 app.js。
- **验收**：开发代理双轨并行（文件域隔离）→ 独立验收（信息隐藏三视角 curl 交叉验证）→ 测试验收 → 可推送判定。协议层 123/123 + 点击级 UI 58/58 全绿。
  （当轮的「HTTP 端到端 21 条」是用后即弃的临时脚本、未落库，因此**不可复跑**——v0.7 审计已指出该口径失实，此处已删除该说法。）

**v0.7 本轮交付（安全审计轮）**：
- **双模型交叉审计**：GLM-5.3-Flash 与 DeepSeek-V4.1 各自独立审计全项目 → 主控对两份报告交叉验证并**亲手复现全部关键漏洞**。
- **P0 越权 ×2（已修）**：`move` 跨座位偷牌（对手手牌/deck 的卡能 move 到自己手上并读到卡号）、`flip`/`rotate` 跨座位（可翻开对手盖伏卡看到卡面）。根因是这三个 op 在双座位全部区域查找目标卡，缺少属主校验。
- **P1 输入校验 ×3（已修）**：`ops` 非数组 → PHP Fatal 裸 HTML 混入 JSON；`init.cards` 含数组元素 → Notice 污染响应；`draw`/`see` 的 n 为负数 → `array_splice` 反向语义（手牌反而增加）。
- **P2（已修）**：`tokenDel` 无属主校验；房间列表与日志两处玩家名未过 `esc()`；`startPolling` 无防重入；`op()` 网络失败产生 unhandled rejection。
- **测试盲区封堵（根因修复）**：原 e2e 越权断言只覆盖 stack/reveal，move/flip/rotate/tokenDel 零断言——这正是 P0 存活至今的原因。新增 G 段 9 条断言（含正向对照，防止「修成不能用」）。
- **安全约束**：`op` 的 room/token 只认 POST body，拒绝 query 回退（token 进 URL = 落 access log/历史/Referer 的凭证泄漏）。
- **验收**：协议层 **132/132** + 点击级 UI **58/58**；P0 攻击 4/4 全部失效；正向对照 9/9 合法路径未修坏。

## 端到端验收脚本（两个，互补）

```bash
# ① 协议/服务端层：132 条断言（单机 / 联机 18 op / 三视角信息隐藏 / 越权与形变输入 G 段 / 回归 / 性能）
node tools/e2e_check.js

# ② 点击级 UI 层：58 条断言（真实点按钮、填表单、读 localStorage 的端到端用户路径）
node tools/ui_flow_check.js
```
两者都依赖 jsdom，会读 `LYCEE_JSDOM` 环境变量定位 jsdom 路径（默认临时安装目录）。
产物：`tools/e2e_last_run.log` + `tools/e2e_last_report.json`、`tools/ui_flow_report.json`。

**为什么要两个**：`e2e_check.js` 直接驱动 api.php + 内部变量，能验协议正确性，
但**验不出「点了没反应」**——功能其实生效、界面零回执时它照样全绿。
`ui_flow_check.js` 专补这块：死按钮扫描（点每个按钮看有无 DOM/存储/弹窗/toast 回执）、
localStorage 持久化、建房密码、观战只读等真实操作路径。
v0.5 的 3 个缺陷（保存无回执 / 建房密码失效 / 带密码建房后房主自己被拒）正是由它发现的。

## 一分钟上手

```bash
cd C:/Users/Flagalac/WorkBuddy/lycee_simulator_mix
php -S 127.0.0.1:8642 -t .        # docroot 必须是项目根
# 打开 http://127.0.0.1:8642/web/
```

## 仓库结构

```
web/          前端 (index.html / app.js / style.css / cards.json / icons/ / cards/本地兜底图)
server/       api.php (房间制状态同步, JSON 文件存储, 无数据库)
data/         carddb.json (Unity侧) / spider_cards.json (爬虫侧) / cdn_missing.json
tools/        etl_spider.py / merge_cards.py / export_images.py / check_cdn.py / verify_cdn_all.py
docs/         本文档中心
```

## 硬事实速查（已验证，勿再考证）

- 卡牌总数 **9728**：CH 8368 / EV 871 / IT 298 / AR 191；闪卡 1943
- 属性枚举：`Star=星 Snow=雪 Moon=Moon 花 Flower 宙 Sky 日 Sun`（Unity 数值 0-5；0=Star 极稀有）
- 属性图标：`cr_icon_01=雪 02=月 03=花 04=宙 05=日 06=無 08=0 09=T`（web/icons/ 已复用）
- 卡图 CDN：`https://moetcg-card.hkg.bcebos.com/lycee-img/{ch|ev|it|ar}_{编号数字}{后缀字母大写}_l.jpg`
  - 例：`CH-5629B` → `ch_5629B_l.jpg`；`EV-0639` → `ev_0639_l.jpg`
- 原版**没有规则引擎**，纯手动桌面（TTS 式）→ 规则引擎是本项目的差异化方向
- 原版 DeckContent 结构：`{DeckName, CardAssetIDs[], Sleeve, Playmat}`（localStorage 兼容）
