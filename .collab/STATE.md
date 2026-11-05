# 协作看板

> 上方人工段落可以手改。文件末尾的自动段（跑 `node tools/collab.js sync` 刷新）
> 由脚本覆盖，手写会被冲掉。

## 当前阶段

v3.0 规则引擎已交付（`324492d`），v3.0.1 文案清理已交付（`13f8423`）。
WB×CB 协作机制**已提交**：`a7c678a [cb] chore: 建立 WB×CB 双端协作机制（AGENTS.md / .collab 信箱 / collab CLI）`（5 files / 705 insertions；提交前 `collab verify` 通过：18 个 js 语法全过 + engine 42/42）。当前 HEAD = `a7c678a`（`13f8423` 为其父提交）。
本轮 lycee-v31 团队在 B / C / D 域续开发（B / C / D 代码已定稿，见交接单）；T-001~T-004 待 WB 领取，其中 T-002 / T-003 待 Master 明确立项。
断言数封版：`ui_flow ~138` / `engine 42` / `e2e 221`（三条 CSS 文本条件原地加固进 `L-U52`，未增删 `chk()`；`AGENTS.md §3` 已由 lead 回正为 `~138`，本看板无需为断言数同步）。

## 待办池（人工维护）

> 图例：**已关闭（过期）** = 代码 / 文档已落地，待办失效；**未完成** = 真实缺口；**待领取** = 已建任务卡。
> 每行「依据」列写明证据文件与行号，不凭印象标完成（2026-11-06 复核；口径经 auditor 纠正、lead 封版）。

| 任务 | 域 | 适合谁 | 状态 | 关联任务卡 | 依据（文件:行号） |
|---|---|---|---|---|---|
| 手牌 n≳28 扇形旋转 bbox 外扩 | B | CB | 已关闭（过期） | — | `web/app.js:1023`（`maxTilt = n<=8?12:n<=12?10:n<=18?7:n<=24?4:0`）、`:1034-1039`（`rot = off * rotK`、`rotK = maxTilt / offMax`）；验收表 `docs/18:161-173`；断言 `tools/ui_flow_check.js:530` `L-U50`。原备注「正解 `rot = off*min(3, 60/n)`」口径作废。 |
| 右键空白格「贴场地卡 / 上角色」 | B | CB | 已关闭（过期） | — | `web/app.js:1092-1101`（场容器 `oncontextmenu` + `slotAt()` 反算命中，绕过 `.slot-cell` 的 `pointer-events:none`）与 `web/app.js:1469`（`emptySlotMenu()` 定义）；断言 `tools/ui_flow_check.js:560,587,595` `L-U53`；`docs/09:731` 已标 ✅ 已实现（2026-11-01 复核、v2.5 补 `L-U53`）。⚠️ auditor 复核：`docs/09` 全文 grep `未完成｜未实现｜⬜` 命中 0，不存在「docs/09 的 ⬜ 过期标记」；真正失实的是 `tools/ui_flow_check.js:595` 旧注释「docs/09 标着未完成」，本轮已由 dev-tools 修为「曾标未完成，2026-11-01 复核为已实现，v2.5 起 L-U53 守源码+DOM 双段」。 |
| `[○－○／○－○]` 位置记法语义解析 | E | WB | 未完成 · **待 Master 明确立项 / 预研** | T-002 | `web/engine/effects.js:29`（「本轮只提取原文，不解释语义（契约 §6）」）、`:102`（`RE_POS_MARK` 命中即 push 进 `posSpecs`）；`docs/19:327`（§6 本轮不做）、`docs/19:399`（§9.6 已知遗留）。**唯一真实未完成项**；Master ③④⑤ 是在问概念、未批准立项，故只正式立预研卡，禁止开工。 |
| `docs/*` 文档口径统一 | E | WB | 待领取 | T-001 | `docs/README.md` 头部 `L4-6`（v1.0 / 178 / 83）与正文约 15 处（`L8/L10/L25/L32/L48/L58/L59/L70/L79/L81/L88/L93/L96`）→ 目标 `AGENTS.md §3`：v3.0.1 / engine 42 / ui_flow ~138 / e2e 221 / store_conformance 94；`docs/03:79`「21 个 op」→ 实际 29（`server/api.php:730-1348`，缺 12 个 op + `L96` 把 HTTP act `leave` 误算成 op）；`docs/05:36-39`「明确不做账号系统/数据库」与 v2.0/v2.1 `MysqlStore` 硬冲突；`docs/05:29` 与 `:37` 措辞不一致，统一由 T-001 收敛到本看板「已确认不做」4 条清单；**复核 `docs/09` 已为 ✅、确认无需再改，并核对 `docs/15:19`、`docs/18:14` 中「docs/09 的 ⬜ 是过期标记」这类历史引用是否需加时间注记**（不虚构待清理的 ⬜）。 |
| M6 部署上线 | A | WB | 待领取 · **待 Master 明确立项 / 预研** | T-003 | `docs/04-modules.md:20` 与 `docs/README.md:43` 仍 ⬜ 未开工。决策②（**已裁定**）：生产后端 = mysql，但**不改 `server/config.php:14` 默认值**（`STORE_BACKEND='json'` 是 `docs/14 §11.2` 冻结设计；8642 托管进程改不了 env、改常量会让本地零依赖跑不起来且 U 段变红、本机 WAMP MySQL 当前 Stopped）；改走 env `LYCEE_STORE_BACKEND=mysql` + `LYCEE_MYSQL_DSN/USER/PASS` 注入，凭据绝不入库；本地 8642 保持 json；上线前置：起 MySQL → `tools/install_mysql.php` 建表 → `tools/backfill_to_mysql.php` 回填 → `tools/store_conformance.php`(94) 验收。Master 是在问「M6 是什么」的概念，未批准立项，卡保持 blocked（缺服务器信息）。 |
| 中文卡名与卡背（内容 / 素材缺口） | 内容（非 A~E 单域） | WB（需外部素材） | 待领取 | T-004 | `web/cards.zh.json` 不存在，仅 `web/cards.zh.json.example`（568 B）；`web/sleeves/` 为空目录；`data/cdn_missing.json` 13 条卡图缺失（`CH-2679K` / `AR-0085` 等）。需外部素材来源 + Master 指定归属域。 |

**本轮新建任务卡（待 WB 领取）**：T-001（E）、T-002（E · 待 Master 明确立项 / 预研）、T-003（A · 待 Master 明确立项 / 预研）、T-004（内容 · 待指定域）。

## 已确认不做（单一真源 · 4 条统一清单）

> `docs/05:29`『可选强制校验暂缓』与 `:37`『明确不做』措辞统一由 T-001 收敛；以本看板为单一真源，`docs/*` 只保留引用。
> 决策⑤：Master ③④⑤ 是问概念、非批准立项；「软辅助升级为强制校验」按现状维持「已确认不做，保持软辅助」。

1. 卡效**自动执行** / 战斗结算（AP/DP 比较、ダメージ）—— 引擎是只读解释器，不碰 state（`docs/19:326,330`）
2. **强制规则裁判 / 自动胜负判定** —— 保持软辅助：只解释、提示、校验，不阻断、不自动结算；破坏手动桌面自由度（`docs/05:37`）
3. **软辅助升级为强制校验** —— 保持软辅助（只读提示 / 非阻断角标 / 总开关）；依据 `docs/05:29`「先收集真实对局反馈再决定是否做」、`docs/19 §1`「`block` 也只做提示，玩家仍可强行操作」
4. 除外区是自制概念，官方不存在（官方有シールド）

> 注：「账号系统 / 数据库」**不在**本清单 —— v2.0/v2.1 已交付用户系统与 `MysqlStore`（`docs/README.md:29`、`docs/14`）；仅**房间状态**仍是 JSON 文件 + `flock`。

## 后续债务（登记，本轮不补）

- `L-U52` 的 `logCssBody52` 用非全局 `exec`，只匹配 `web/style.css:405`，漏了 1100px 媒体内 `web/style.css:483` 的同选择器规则 —— auditor 复核发现的真实缺口；lead 封版本轮不补，避免再起一轮改动，登记为后续债务。

---

<!--COLLAB-AUTOGEN-START-->
**最后同步**：2026-11-05 16:53

### 域锁

空闲。

### 待收交接单

无。

### 任务卡

无。
<!--COLLAB-AUTOGEN-END-->
