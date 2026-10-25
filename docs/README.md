# Lycee Simulator Mix — 研发文档中心

> 目标：复刻并超越已停运的《Lycee Overture Simulator》（riki Games, 2021, Unity+Photon）。
> 当前状态：**v0.3**（Web 单页 + PHP 后端 + 9728 卡全量数据 + 19 个 op 全部实测）
> 质量流程：Hy3 双代理并行开发 → Step-5-Preview 审核打回 → Hy3 修复 → 复审放行（已完成 1 轮, 见 docs/06-conventions.md §5）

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

## 模块进度速览（2026-10-25 · v0.3）

> 图例：✅ 已完成（含验收） ｜ 🔨 开发中（部分交付） ｜ ⬜ 未开工 ｜ 详见 04-modules.md 分工总表

| 模块 | 状态 | 已交付 | 下一步 |
|---|---|---|---|
| M1 构筑器 | ✅ 完成 | 搜索/分页/过滤/高级语法/cost 曲线/导入导出/变体折叠/近似搜索 | 右键「删此卡全部」小项 |
| M2 对战桌面 | 🔨 后端 19 op 全实测 | v0.1 桌面全套 + v0.3 六新 op（stack/marker/reveal/roll/coin/undo） | **前端右键菜单接入新 op**（当前最优先） |
| M3 卡牌详情 | 🔨 hover 已交付 | tipHTML 悬浮详情（构筑器两栏已接入） | 桌面卡 hover 复用、效果占位符替换图标 |
| M4 中文卡名 | 🔨 界面已中文化 | 属性名/界面文案 | cards.zh.json 覆盖机制 |
| M5 规则辅助层 | ⬜ 未开工 | 数据基础已备齐 | 依赖 M2 前端接入后启动 |
| M6 部署上线 | ⬜ 未开工 | 本地 PHP 跑通 | CentOS + PHP-FPM 上线 |
| M7 持久化/重连 | 🔨 TTL 已完成 | 6h 房间归档 | token 断线重连、观战只读链接 |

**当前开发中（进行中任务）**：M2 前端新 op UI 接入 → 完成后即可启动 M5 规则辅助层（差异化核心）。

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
