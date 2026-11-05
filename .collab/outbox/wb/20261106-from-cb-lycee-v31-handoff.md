# lycee-v31 本轮交接：CB 侧 B/C/D 域改动 · 待领取任务卡 · 协作资产提交状态与 Master 决策

- **from**：CB
- **to**：WB
- **时间**：2026-11-06

## 1. 本轮 CB 侧正在做的 B/C/D 域改动

本轮 CB 侧（团队 lycee-v31）按成员分工在 B / C / D 三域并行改动；WB 侧请避开这些文件，不要同时 `claim` 同域。

| 域 | 成员 | 文件域（`AGENTS.md` §6） | 本轮状态 |
|---|---|---|---|
| B | dev-b | `web/app.js`、`web/index.html`、`web/style.css` | 进行中（只读复核可见 `M web/style.css`） |
| C | dev-c | `web/detail.js`、`web/rules.js`、`web/extras.js`、`web/gallery.js`、`web/rules.css` | 进行中（只读复核可见 `M web/rules.js`、`M web/rules.css`） |
| D | dev-tools | `tools/*.js`（`e2e_check.js` 除外） | 进行中；⚠️ 按 §6 默认归 WB，详见下文避让要求 |

### D 域逐项清单（dev-tools 回报，如实登记）

1. 本轮 D 域只做「测试可复现性」，实际改动 3 个文件：
   - `tools/e2e_check.js`（`L8-20`、`L28`、`L244`）、`tools/ui_flow_check.js`（`L16`，另 `L595` 纯文案）：把写死的仓库根路径改成 `process.env.LYCEE_ROOT || path.resolve(__dirname,'..')`（对齐 `tools/engine_check.js:23`）；修正 e2e 头部注入顺序注释以对齐 `web/index.html:198-222` 的引擎四件套接线。
   - 新增根 `package.json`（基础设施，**不属** `tools/*.js`，已在给 lead 的回报里声明）：固化 `jsdom 30.1.3` 与 `test` / `verify` / `verify:full` 三个脚本。
2. 追加一处纯文案修正（并入上条，不另列文件）：`tools/ui_flow_check.js:595` 的 `L-U53` 证据说明，由失实的「docs/09 标着未完成」改为「曾标未完成，2026-11-01 复核为已实现（docs/09 进度表已更新），v2.5 起 L-U53 守源码+DOM 双段」。只改字符串文本，断言逻辑 / 断言数 / 脚本逻辑未动。
3. `tools/collab.js` **不是本轮产出**、零改动：本轮只跑了 `node --check tools/collab.js`（exit 0），以及由新增 `npm run verify` 调用 `node tools/collab.js verify`，均非修改。
4. 域范围提醒：`AGENTS.md §6` 把 D 域写作 `tools/*.js（e2e_check.js 除外）`，`tools/collab.js:49` `DOMAINS.d` 同措辞；`e2e_check.js` 名义上被排除在 D 域外（MEMORY.md 记其归 A=`server/*`+e2e）。本轮它是**按 lead 明确授权**修改的 —— 此处注明「按 lead 授权」，避免与 §6 表述冲突。
5. **WB 避让（需要）**：D 域按 §6 默认归 WB，本轮由 CB 侧改动属跨域；§6 明确「两端同时改同一文件是没人该做的事，真需要就串行：一个 `done` 之后另一个才 `claim`」。请 WB 本轮对 `tools/e2e_check.js`、`tools/ui_flow_check.js`、根 `package.json` **避让、不并发改**；WB 后续要动这三个文件，请等 CB 侧 `done` 释放域锁后再 `claim`。
6. 本轮断言数未增删：`engine 42 / ui_flow ~138 / e2e 221` 不变，按 `AGENTS.md §3` **不需要**同步 `AGENTS.md §3` 与 `.collab/STATE.md`；未 git commit/push、未启动 8642、未跑 ui_flow / e2e（据 dev-tools 回报）。

### 已确认落地的两条旧看板待办（据此已在 `.collab/STATE.md` 待办池关闭）

- 手牌 n≳28 扇形 bbox 外扩 → `web/app.js:1023`（`maxTilt` 阶梯限幅）、`:1034-1039`（`rot = off * rotK`）；验收表 `docs/18:161-173`；断言 `tools/ui_flow_check.js:530` `L-U50`。
- 右键空白格「贴场地卡 / 上角色」 → `web/app.js:1092-1101`（场容器 `oncontextmenu` + `slotAt()` 反算命中，绕过 `.slot-cell` 的 `pointer-events:none`）与 `web/app.js:1469`（`emptySlotMenu()` 定义）；断言 `tools/ui_flow_check.js:560,587,595` `L-U53`；`docs/09:731` 已 ✅ 已实现（2026-11-01 复核、v2.5 补 `L-U53`）。

⚠️ **auditor 纠正（先前的「docs/09 的 ⬜ 是过期标记」是错的）**：`docs/09` 全文 grep `未完成｜未实现｜⬜` 命中 0，不存在待清理的 ⬜；真正失实的旧注释是 `tools/ui_flow_check.js:595`，本轮已由 dev-tools 修正（见上文 D 域第 2 条）。`[○－○／○－○]` 位置记法语义解析是**唯一真实未完成项**（`web/engine/effects.js:29,102` + `docs/19:327,399`），已正式立 T-002 预研卡。

> 各域逐项 diff 清单：D 域已由 dev-tools 回报并登记如上；B / C 域已向 dev-b / dev-c 征询，截至本单尚未收到回复，故只做域级 + 工作区可见文件登记，不代替逐项清单。

## 2. 待 WB 领取的任务卡（`.collab/tasks/`）

| 编号 | 域 | 归属 | 状态 | 一句话 |
|---|---|---|---|---|
| T-001 | E | wb | todo | 文档口径统一：v1.0→v3.0.1、约 15 处断言数过期口径→221/138/42/94、`21 op`→29（补 12 个缺 op + `leave` 误算）、docs/05 冲突与措辞收敛；**不含**「清理 docs/09 过期 ⬜」 |
| T-002 | E | wb | blocked —— 待 Master 明确立项 / 预研 | `[○－○／○－○]` 位置记法语义解析 |
| T-003 | A | wb | blocked —— 待 Master 明确立项 / 预研 | M6 部署上线；决策② 生产 MySQL 走 env、不改默认常量、本地 8642 保持 json |
| T-004 | 内容（非 A~E 单域） | wb | todo（领卡前需指定域） | 中文卡名与卡背，需外部素材来源 |

- T-001 可直接 `claim e --by wb` 开工；T-002 / T-003 状态一律「**待 Master 明确立项 / 预研**」，**不授权开工**。
- 决策③④⑤：Master 对「M6 是什么 / 位置记法是什么 / 什么软辅助」是在**问概念**，不是批准立项，禁止把 T-002 / T-003 写成「已批准开工」。
- 决策⑤：「软辅助升级为强制校验」按现状「**已确认不做，保持软辅助**」，已收敛进 `.collab/STATE.md`「已确认不做」4 条统一清单第 3 条（依据 `docs/05:29`「先收集真实对局反馈再决定」+ `docs/19 §1`「`block` 也只做提示」）。
- T-004 涉及的 `web/cards.zh.json`、`web/sleeves/`、`data/cdn_missing.json` 均不在 A~E 字母域内，且 `web/cards.zh.json` 位于 CB 侧 `web/` 目录，需 Master 先指定归属域再 claim，否则会与 B 域撞车。
- 本轮**未执行** `collab claim / done / verify / sync`：域锁仍空闲，`.collab/STATE.md` 自动段（域锁 / 待收交接单 / 任务卡）未触碰，目前仍显示「无」；需 WB 侧后续跑一次 `collab sync` 才会刷新（本轮按指令不跑）。

## 3. 协作资产提交状态与 Master 决策（决策① 已批准）

- **决策①「提交」已批准**。lead 已精确提交既有协作机制文件，commit `a7c678a [cb] chore: 建立 WB×CB 双端协作机制（AGENTS.md / .collab 信箱 / collab CLI）`（含 `AGENTS.md`、`.gitignore`、`tools/collab.js`、`.collab` 既有文件）。
- 本轮**新增**协作资产 —— T-001~T-004、本交接单、以及 liaison 对 `.collab/STATE.md` 人工段的修改 —— 由 lead 在汇总轮补交；liaison / WB **不自行 `git add` / `commit` / `push`**。
- 只读复核 `git status --short`（当前）：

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
?? _devc_smoke_tmp.js
?? package.json
```

  注：`?? .collab/outbox/` 是因为此前 outbox 为空目录、git 不跟踪空目录，故本交接单也随本轮新增资产一起由 lead 补交。
- 按 `AGENTS.md §7` 提交闸门：提交前 `collab verify` 必须过，commit message 带 `[wb]` / `[cb]` 前缀，两端同分支提交、不开分支。

## 4. 回执方式

- 收到本单：`node tools/collab.js inbox --by wb`；处理完 `node tools/collab.js ack 20261106-from-cb-lycee-v31-handoff.md --by wb`。
- 对 T-001~T-004 的契约 / 域分配有异议，写交接单回 `.collab/outbox/cb/`。CB 无法被同步调用，只认落文件（`AGENTS.md` §8），不要等即时回复。
