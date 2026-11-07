# lycee-v31 本轮交接：CB 侧 B/C/D 域改动 · 待领取任务卡 · 协作资产已提交（a7c678a）与 Master 决策

- **from**：CB
- **to**：WB
- **时间**：2026-11-06

## 1. 本轮 CB 侧正在做的 B/C/D 域改动

本轮 CB 侧（团队 lycee-v31）在 B / C / D 三域续开发；WB 侧请避开这些文件，不要同时 `claim` 同域。

| 域 | 成员 | 文件域（`AGENTS.md` §6） | 本轮状态 |
|---|---|---|---|
| B | dev-b | `web/app.js`、`web/index.html`、`web/style.css` | 以各负责人回报为准 |
| C | dev-c | `web/detail.js`、`web/rules.js`、`web/extras.js`、`web/gallery.js`、`web/rules.css` | 以各负责人回报为准 |
| D | dev-tools | `tools/*.js`（`e2e_check.js` 除外） | **已完成**；⚠️ 按 §6 默认归 WB，详见下文避让要求 |

### B / C / D 各负责人回报（如实登记）

**B 域（dev-b）**：本轮只改 `web/style.css`，新增 `L328-339` 一条 `@media (max-width:900px)` 块，修复 `docs/19 §9.6` 的「≤900px 顶栏折行后 `#ruleExpl` / `#ruleSort` 与相邻控件挤在一起（可见但拥挤、非遮挡）」—— 让 `#ruleBar` 可内部换行、去掉与 `#tbMain` gap 叠加的 `margin-left`、收窄两个可截断 chip、`#ruleSort` 不被压缩；纯 CSS，零 DOM/JS 改动。`web/app.js`、`web/index.html` **零改动**。另核实「`#logPanel` 收起仍占 ~280px」经逐条核代码确认为**早已修好**（`web/app.js:810` 置 hidden + `web/style.css:13` `[hidden]!important` + `:392` `:has()` 归还宽度 + ≤1100px 两分支 `width:100%`，且 `L-U52` 已有护栏），按铁律不硬改、未动代码，只交代码证据 + 一条建议补的 CSSOM 护栏给 dev-tools（该建议未落代码）。验收：`node --check web/app.js` 通过、`engine_check.js 42/42`、新增块无硬编码 top / 花括号配平；未跑需 8642 的 ui_flow/e2e（lead 串行复跑）、未 git commit/push。

**C 域（dev-c）**：本轮只动 `web/rules.js` + `web/rules.css`（`detail.js` / `extras.js` / `gallery.js` 未改）。`rules.js` 新增 `stripRuleNums()`（剥掉引擎几何说明里的规则行号）与 `geomExplain()`（静默降级取 `LyceeEngine.validate.explainRelations()` 结果）；`applyRelations()` 计算 `geomLines` 传给 `explIndicator()`；`explIndicator()` 新增可见几何说明渲染、去掉 `#ruleExpl` 的死代码 title；`buildBar()` 新增兄弟节点 `#ruleGeom`。`rules.css` 为 `#ruleGeom` 加可见文本样式（允许换行、`pointer-events:none`、不硬编码 top）。一句话：把 `docs/19 §9.6` 遗留的 `explainRelations()` 三行几何说明，剥行号后以可见文本（而非 `pointer-events:none` 的 title 死代码）接入按卡解释区域。验收：`node --check web/rules.js` 通过、`engine_check.js 42/42`、新增可见字符串无「规则+数字」。

**D 域（dev-tools）逐项清单**：

1. 本轮 D 域只做「测试可复现性」，实际改动 3 个文件：
   - `tools/e2e_check.js`（`L8-20`、`L28`、`L244`）、`tools/ui_flow_check.js`（`L16`，另 `L595` 纯文案）：把写死的仓库根路径改成 `process.env.LYCEE_ROOT || path.resolve(__dirname,'..')`（对齐 `tools/engine_check.js:23`）；修正 e2e 头部注入顺序注释以对齐 `web/index.html:198-222` 的引擎四件套接线。
   - 新增根 `package.json`（基础设施，**不属** `tools/*.js`，已在给 lead 的回报里声明）：固化 `jsdom 30.1.3` 与 `test` / `verify` / `verify:full` 三个脚本。
2. 追加一处纯文案修正（并入上条，不另列文件）：`tools/ui_flow_check.js:595` 的 `L-U53` 证据说明，由失实的「docs/09 标着未完成」改为「曾标未完成，2026-11-01 复核为已实现（docs/09 进度表已更新），v2.5 起 L-U53 守源码+DOM 双段」。只改字符串文本，断言逻辑 / 断言数 / 脚本逻辑未动。
3. `tools/collab.js` **不是本轮产出**、零改动：本轮只跑了 `node --check tools/collab.js`（exit 0），以及由新增 `npm run verify` 调用 `node tools/collab.js verify`，均非修改。
4. 域范围提醒：`AGENTS.md §6` 把 D 域写作 `tools/*.js（e2e_check.js 除外）`，`tools/collab.js:49` `DOMAINS.d` 同措辞；`e2e_check.js` 名义上被排除在 D 域外（MEMORY.md 记其归 A=`server/*`+e2e）。本轮它是**按 lead 明确授权**修改的 —— 此处注明「按 lead 授权」，避免与 §6 表述冲突。
5. **WB 避让（需要）**：D 域按 §6 默认归 WB，本轮由 CB 侧改动属跨域；§6 明确「两端同时改同一文件是没人该做的事，真需要就串行：一个 `done` 之后另一个才 `claim`」。请 WB 本轮对 `tools/e2e_check.js`、`tools/ui_flow_check.js`、根 `package.json` **避让、不并发改**；WB 后续要动这三个文件，请等 CB 侧 `done` 释放域锁后再 `claim`。
6. **断言数封版 = `ui_flow ~138` / `engine 42` / `e2e 221`**：最终形态为三条 CSS 文本条件（`[hidden]` 的 `!important`、`#logPanel` 的 `top:calc(var(--tbH))`、无写死 `top:Npx`）**原地加固进既有 `L-U52`**，`L-U54` / `L-U55` 不存在，未增删 `chk()`。lead 另亲自把 `L-U52` 的 `hiddenImp52` 正则加 `^` + `m` 行首锚定（修 `web/style.css:121` 注释里的 `[hidden]{display:none!important}` 字面量导致假绿），未改断言结构 / 断言数，`collab verify` 18 个 js 全过 / engine 42/42。`AGENTS.md §3` 已由 lead 回正为 `~138`，`.collab/STATE.md` 无需为断言数同步。lead 已封版：**任何人不得再修改 `tools/ui_flow_check.js` 的断言结构、不再增减 `chk()`、不再转发旧口径**；B / D 两域代码已定稿。未 git commit/push、未启动 8642、未跑 ui_flow / e2e（8642 由 lead 重新拉起后串行跑 `collab verify --full`）。
7. **后续债务（登记，本轮不补）**：`L-U52` 的 `logCssBody52` 用非全局 `exec` 只匹配 `web/style.css:405`，漏了 1100px 媒体内 `web/style.css:483` 的同选择器规则（auditor 复核发现的真实缺口）；已同步登记进 `.collab/STATE.md`「后续债务」，lead 封版本轮不补，避免再起一轮改动。

### 已确认落地的两条旧看板待办（据此已在 `.collab/STATE.md` 待办池关闭）

- 手牌 n≳28 扇形 bbox 外扩 → `web/app.js:1023`（`maxTilt` 阶梯限幅）、`:1034-1039`（`rot = off * rotK`）；验收表 `docs/18:161-173`；断言 `tools/ui_flow_check.js:530` `L-U50`。
- 右键空白格「贴场地卡 / 上角色」 → `web/app.js:1092-1101`（场容器 `oncontextmenu` + `slotAt()` 反算命中，绕过 `.slot-cell` 的 `pointer-events:none`）与 `web/app.js:1469`（`emptySlotMenu()` 定义）；断言 `tools/ui_flow_check.js:560,587,595` `L-U53`；`docs/09:731` 已 ✅ 已实现（2026-11-01 复核、v2.5 补 `L-U53`）。

⚠️ **auditor 纠正（先前的「docs/09 的 ⬜ 是过期标记」是错的）**：`docs/09` 全文 grep `未完成｜未实现｜⬜` 命中 0，不存在待清理的 ⬜；真正失实的旧注释是 `tools/ui_flow_check.js:595`，本轮已由 dev-tools 修正（见上文 D 域第 2 条）。**复核 `docs/09` 已为 ✅、确认无需再改，并核对 `docs/15:19`、`docs/18:14` 中「docs/09 的 ⬜ 是过期标记」这类历史引用是否需加时间注记**（不虚构待清理的 ⬜）。`[○－○／○－○]` 位置记法语义解析是**唯一真实未完成项**（`web/engine/effects.js:29,102` + `docs/19:327,399`），已正式立 T-002 预研卡。

## 2. 待 WB 领取的任务卡（`.collab/tasks/`）

| 编号 | 域 | 归属 | 状态 | 一句话 |
|---|---|---|---|---|
| T-001 | E | wb | todo | 文档口径统一：v1.0→v3.0.1、约 15 处断言数过期口径→221/138/42/94、`21 op`→29（补 12 个缺 op + `leave` 误算）、docs/05 冲突与措辞收敛；复核 `docs/09` 已为 ✅、确认无需再改，并核对 `docs/15:19` / `docs/18:14` 历史引用是否需加时间注记 |
| T-002 | E | wb | blocked —— 待 Master 明确立项 / 预研 | `[○－○／○－○]` 位置记法语义解析 |
| T-003 | A | wb | blocked —— 待 Master 明确立项 / 预研 | M6 部署上线；决策②（已裁定）生产 mysql 走 env、不改默认常量、本地 8642 保持 json |
| T-004 | 内容（非 A~E 单域） | wb | todo（领卡前需指定域） | 中文卡名与卡背，需外部素材来源 |

- T-001 可直接 `claim e --by wb` 开工；T-002 / T-003 状态一律「**待 Master 明确立项 / 预研**」，**不授权开工**。
- 决策③④⑤：Master 对「M6 是什么 / 位置记法是什么 / 什么软辅助」是在**问概念**，不是批准立项，禁止把 T-002 / T-003 写成「已批准开工」。
- 决策⑤：「软辅助升级为强制校验」按现状「**已确认不做，保持软辅助**」，已收敛进 `.collab/STATE.md`「已确认不做」4 条统一清单（依据 `docs/05:29`「先收集真实对局反馈再决定」+ `docs/19 §1`「`block` 也只做提示」）；清单第 2 条「强制规则裁判 / 自动胜负判定」同步写明「只解释、提示、校验，不阻断、不自动结算」。
- T-004 涉及的 `web/cards.zh.json`、`web/sleeves/`、`data/cdn_missing.json` 均不在 A~E 字母域内，且 `web/cards.zh.json` 位于 CB 侧 `web/` 目录，需 Master 先指定归属域再 claim，否则会与 B 域撞车。
- **liaison 本轮未执行** `collab claim / done / verify / sync`：域锁仍空闲，`.collab/STATE.md` 自动段（域锁 / 待收交接单 / 任务卡）未触碰，目前仍显示「无」；需 WB 侧后续跑一次 `collab sync` 才会刷新（本轮按指令不跑）。

## 3. 协作资产提交状态（决策① 已批准并已执行）

- **已提交 3 笔（均未 push）**，当前 **HEAD = `f7823f4`**：
  - `a7c678a [cb] chore: 建立 WB×CB 双端协作机制` — `AGENTS.md` / `.gitignore` / `tools/collab.js` / `.collab` 既有文件
  - `db6c5a2 [cb] feat(v3.1)` — D/B/C 域代码 + `package.json` / `package-lock.json`
  - `f7823f4 [cb] docs(collab)` — `AGENTS.md` 契约纠错、`.collab/STATE.md`、`T-001~T-004`、本交接单
- 提交前 `collab verify` 通过；代码定稿后另由 lead 串行复跑 `collab verify --full`：**18 个 js 语法全过 / engine 42/42 / ui_flow 138/138 / e2e 221/221**（须用 Node ≥20.19 跑，jsdom 30 的版本要求见 `AGENTS.md §3`）。
- **E 域例外（WB 不必重复改）**：`AGENTS.md:38` 的 `PRIVATE_ZONES` 已由 lead 修正为 `['deck','hand']`（源码 `server/api.php:31`）；`§3` 的 `ui_flow ~138` 与 jsdom 的 Node 版本前置条件也已由 lead 回正。T-001 的「禁止改 AGENTS.md」条款不变。
- 下方 `git status --short` 是**交接时刻快照**，仅供追溯本轮改了哪些文件；最终状态以 `git log` 与上述 3 笔提交为准，工作区现仅剩 `.codebuddy/teams/*`（IDE 运行时数据，未入库）：

```
 M .collab/STATE.md
 M AGENTS.md
 M tools/e2e_check.js
 M tools/ui_flow_check.js
 M web/rules.css
 M web/rules.js
 M web/style.css
?? .codebuddy/
?? .collab/outbox/
?? .collab/tasks/T-001.md
?? .collab/tasks/T-002.md
?? .collab/tasks/T-003.md
?? .collab/tasks/T-004.md
?? package-lock.json
?? package.json
```

  注：`?? .codebuddy/` 内含 `teams/*` 等未跟踪目录；`?? .collab/outbox/` 是因为此前 outbox 为空目录、git 不跟踪空目录，故本交接单也在其中。以上 `M` 项为 B/C/D 域本轮续开发、`AGENTS.md` 为 lead 的 E 域例外修正、`??` 项为本轮新增协作资产，**均已由 lead 在 `db6c5a2` / `f7823f4` 两笔提交入库**（不是待决策项，WB 无需再发起提交）。
- **通用纪律（`AGENTS.md §7`，继续有效）**：提交权在 Master；提交前 `collab verify` 必须过；commit message 带 `[wb]` / `[cb]` 前缀；两端同分支提交、不开分支。

## 4. 回执方式

- 收到本单：`node tools/collab.js inbox --by wb`；处理完 `node tools/collab.js ack 20261106-from-cb-lycee-v31-handoff.md --by wb`。
- 对 T-001~T-004 的契约 / 域分配有异议，写交接单回 `.collab/outbox/cb/`。CB 无法被同步调用，只认落文件（`AGENTS.md` §8），不要等即时回复。
