# AGENTS.md — 双端协作规则（唯一真源）

> **本项目所有 AI agent 的规则只认这一份。** 规则要改，先改这里，再改代码。
> 读者：**WB** = WorkBuddy（无人值守长任务、脚本、测试闸门）· **CB** = CodeBuddy（IDE 内，人在旁盯着改）。
> 派生文档：`docs/`（技术细节，可长）· `.collab/STATE.md`（当前看板，自动生成段落勿手改）。
> 本文件保持 ≤ 150 行。超了要删旧内容，不要追加。

---

## 0. 项目一句话

LYCEE OVERTURE 卡牌游戏的 Web 复刻（原版 Unity 2021，已停服）。原版是**纯手动 TCG 虚拟桌面，没有规则引擎**。

**v4.0 起边界反转（Master 2026-12-06 01:09 裁决）**：默认**开启自动结算** —— 宣言 → 支付 → 询问对应 →
无对应才结算，由服务端规则引擎执行并把每一步写进日志；玩家仍可用顶栏开关退回纯手动桌面。
自动结算只做**能一眼定死**的效果（抽/弃/横置/唤醒/登场/进墓这类），涉及目标选择或延后时点的效果一律
降级为「提示原文、不执行」——**不猜、不静默结算**。规划与契约见 `docs/28`，原始立项见 `docs/27`。

## 1. 启动（唯一正确命令）

```bash
php -S 127.0.0.1:8642 server/router.php      # 入口 http://127.0.0.1:8642/web/
```

- 🚨 **禁止 `-t .`**。那会把整个仓库当 web root：`server/rooms/*.json`（双方手牌 + 座位 token）、`.git/config` 全部可下载。
  `server/router.php` 是唯一门禁（前缀白名单：只放行 `/web/` 与 `/server/api.php`）。
- ⚠️ **8642 由 WB 托管**。CB 不要自己再起一个 —— 会抢端口，自己那个会被 reap 并报 exit code 1（别误判成崩溃）。

## 2. 技术栈铁律

| 层 | 约束 |
|---|---|
| 前端 | 原生 ES Module，**无构建链**。`web/app.js` 单文件 + gallery/detail/extras/rules 四个 IIFE 模块 |
| 后端 | PHP 7.4，`server/api.php`。房间 = JSON 文件 + `flock`，**无数据库** |
| 通信 | `rev` 版本号轮询（桌面 700ms）。`rev` 相同返回 `{same:true}` 空荷 |
| 测试 | 纯 Node + jsdom，**不引入测试框架、不引入打包器** |

**三个绝不能忘的约定**

1. `act` 参数必须走 **query**，不能放 body（`act=list/create/join/state/op/leave/poslimit`，注意参数名是 `act`）
2. 成功响应判「**无 `err`**」，不要用 `!j.ok` —— `act=op` / `act=state` 成功时返回裸 state，没有 `ok` 字段。用 `!j.ok` 会让桌面永不渲染
3. 私密区 = `PRIVATE_ZONES = ['deck','hand']`（v1.0 起已移除 `side`，以 `server/api.php:31` 为准）；`field`（盖伏除外）/`trash`/`exile`/`decl` 是公开区。
   隐藏发生在**服务端序列化层** `sanitize()` —— 前端拿不到数据就没有秘密

## 3. 测试基线（说"绿了"必须带数字）

```bash
node tools/engine_check.js      # 57 条（P-01~P-12 位置记法 · 契约 v4 / V-07a~c 同名与换装同名），纯 Node，零浏览器零服务器
node tools/ui_flow_check.js     # 160 条，需要 8642 在跑（S-U07/U08 同名登场拦截；S-U09 墓地单击直达；L-U55 事件卡二选一=手动模式；A-U01~A-U09 自动结算开关/窗口/declare 拖拽/付费手势/链卡隔离旧菜单；B-U01~B-U04 格位 declare/多张 declare/needsCost 付费提示；C-U01~C-U03 站位限制公开接口/AF 拦截/DF 放行；BE-01 战斗 UI 状态条与防御者入口）
node tools/e2e_check.js         # 281 条，需要 8642 在跑（自建自清测试房间；N-01 起始手牌 7 张；CH-01~CH-12 chain 五 op 全流程；X-08/X-09 响应序列化永不空 body；Y-01~Y-08 respond 类型限制/paid 校验/同批挂载/ast 接入；Z-01~Z-05 服务端权威站位校验；P-01~P-05 费用属性匹配；K-01~K-09 能力对应无卡支路 + 对局状态条件；W2-01~W2-04 胜负判定 + 除外区不可回收；W3-01~W3-03 dmg 字段 + 卡实例不携带数值/盖伏不泄露 + 可对战角色卡 AP/DP/SP 完备；S2-01~S2-02 シールド区 + 战斗伤害代受 + ダウン标记；S3-01~S3-03 战斗状态机（攻击/防御/表态/结算）；S4-01~S4-03 战斗中宣言与 chain 嵌套；AB-01 基本能力按 ○効果型 分类分发；RV-01 予約六类判定）
node tools/ast_check.js         # 480 条，纯 Node + php CLI，零服务器（AST v1 定档与守门断言，docs/29；含 AST v2 结构切分/trigger/数量句式；暂不进 collab verify）
```

- 语法基线：`node --check` 全 **20** 个 js
- 三个脚本全部依赖 `node --check` 全通过的 js
- 已知偶发：`e2e B-05b`（观战隔离）约 1/5 概率假红，**复跑即绿**，不要为它改产品代码
- 已知偶发（**未根治，2026-12-09**）：`e2e K-07`/`K-09` 约 1/4 概率假红，症状是 `drainK` 返回 false
  （链没清干净 → 下一次 respond 收到「现在不是对应窗口」）。已加诊断字段 `开链1/开链2/第一次drain`，
  下次复现时先看这三个值再动手；**已试过三种改法，其中一种 4/4 更糟（僵局签名去掉 priority），勿重犯**
- `store_conformance.php` 94 条需本机 MySQL（`127.0.0.1:3306` / root / 空密码 / 库 `lycee_test`），**只有动 `server/store*` 才跑**
- 断言数有变动 = 必须同步更新本节 + `.collab/STATE.md`
- jsdom 30 需 **Node ≥20.19**：本机 PATH 的 v16 会报「找不到 jsdom」。全量验收须用 Node ≥20 的可执行文件直接跑 `tools/collab.js verify --full`（子进程继承 `process.execPath`）；`npm i` 后 `require('jsdom')` 从项目根解析，`LYCEE_JSDOM` 仍可覆盖。
- 🚨 **`ui_flow` 与 `e2e` 绝不能并行跑**：两者共用 8642，并发会互相清房间 → 双双假红（实测 `ui_flow` 156/159 而单跑 159/159）。串行跑，别据此判断产品坏了。
- ✅ **全量验收现在可以直接跑 `node tools/collab.js verify --full`**：2026-12-08 权限放开为 `danger-full-access` 之后，
  `spawnSync` 不再被拦，`collab verify`、`ast_check`（`spawnSync php`）、e2e 的 `A-00-*`/`X-01`/`X-02`/`X-09`（`spawnSync curl/php`）
  **全部真实执行、全绿**（e2e 281/281、ast_check 480/480）。
  > 📌 历史说明（**已失效，别再照做**）：此前在 `workspace-write` 沙箱下这些都会 EPERM 假红，
  > 曾用「逐个直跑 + `cmd /c "php ... > file"` 绕过」的办法。若以后又回到受限沙箱，那套绕过法仍然可用。
- **`trigger` 是 `steps` 内节点，不是 `tier`**：`--csv` 按 `tier` 列筛 `trigger` 得 0 行属正常，查它必须看单卡 AST。

## 4. 文案铁律（v3.0.1 起，写给玩家的字符串）

**不写规则行号。** `规则 640-658`、`（规则 1289）` 这类一律不进可见文本 / `title` / 右键菜单 / 确认弹窗。
行号只允许出现在**代码注释**与 `docs/`。要解释判定就写「是什么」：

- ✅ `同列 3 格` ❌ `同列 3 格（规则 640-658）`
- ✅ `横置（仅摆放方向，不代表「已行动」）` ❌ `横置（…规则 144-145，不代表「已行动」）`

- 两个**故意不改**的地方：源码注释里的行号 · `web/engine/validate.js` 的 `reasons[].rule`（机器可读字段，无 UI 渲染）
- 护栏 `U-E11` 会扫 body 文本节点 + 全部 `[title]`，命中 `/规则\s*[0-9０-９]/` 即红
- ⚠️ `#ruleRel` / `#ruleExpl` / `.slot-cell` 整排 `pointer-events:none` → 往这些节点写 `title` 是**死代码**

## 5. 最容易踩的五个坑（新会话先看这条）

1. **契约里的字段名必须 grep 源码确认**。盖伏字段是 `f` 不是 `hidden`（`app.js` 里写着 `c.f && c.c`）。
   凭印象写进契约 → 整条分支变死代码，而且不报错。
2. **`#modal` 是 `inset:0; z-index:60` 全屏遮罩** → 「点桌面」交互不能挂 `#table.onclick`（不在事件路径上），
   必须挂 `#modal` 的 **capture** `pointerdown` + `rect` 反算坐标。一次性监听要在 `closeModal()` 里摘。
3. **任何 fixed 浮层的 `top` 都不许硬编码**（用 `--tbH` + `syncTopbarH()`）。`#logPanel` 曾硬编码 52px，
   窄屏顶栏折行后把 `#ruleExpl` 整块盖死且零报错。
4. **跨域删的中间态 = 静默失效**：`renderTable()` 在 `op()` 的 then 里抛错 → 被 catch 吞 → 表现「点了没反应」，
   而 HTTP 全 200。判据：直接 eval 一次 `renderTable()` 看是否抛错。
5. **`zones.tapped` 不是「已行动区」，是「横置区」**（卡效「横向に置く」的横放暂存）。
   `[T]` / 行動済み 都在 `field` 上（`r=1`），不离场、不搬家。

规则书是唯一权威：`rule/lycee_verture_rule_text_all.txt`。任何设计争议以原文行号定案，不靠记忆。
考古纪律：**动词类条文必须同时核对「进行手顺列表」与「○术语定义节」**，不一致时以 ○定义节为准
（官方自己在 `997` 里把「ウェイクアップ」误写成「ウォームアップ」）。

**位置记法口径（契约 v4 / v5，2026-11-07 结案）**：2×3 网格 = 3×2 的 **6 格场地**，红点 = 该格符合条件；
`○`＝能出 / `－`＝不能出（CH-3229、CH-3228 系），`●`＝能出 / `○`＝不能出（CH-4626，官方记法不统一）。
**基准方（自己方 / 对方方）由语境决定**（接「登場場所が」＝自己方；作用对象语境＝对方方）——
引擎**不产出归属字段**，契约 v4 输出不变、代码零改动。证据见 `.collab/tasks/T-009.md`。

**站点限制三源同一（Master 2026-12-08 裁决 D2）**：卡面「フィールド制限」的**赤点=可登场 / 白点=不可**
＝ `data/card_poslimit.json` 的 `R`/`w`（实测点阵字符集只有 `R`、`w`、`/`）＝ `0191 配置制限` 的六格点阵。
**三者是同一机制**，不是两套东西；2017/12/22 新增的是 **OVERTURE 规则层的共通条目**，不是卡面级限制。
→ 新增/修改站位逻辑时只认 `poslimit` 这一份数据，不要再引入"卡面另有独立限制"的第二套判定。

**横置 ≠ 已行动（Master 2026-12-08 裁决 D3，维持现状）**：OVERTURE 的 `zones.tapped` 是**横置区**
（卡效「横に置く」的横放暂存），`[T]` 与 行動済み 都在 `field` 上（`r=1`），**不离场、不搬家**。
⚠️ **旧版 Lycee（2005）是相反的**：`docs/36` p05 明写「未行動＝縦向き、行動済み＝横向き」。
本项目目标是 **OVERTURE**，所以按「两者分离」实现，**绝不要按 2005 口径反向改**把横置当成已行动。
卡图上「ダウン」的视觉表现同理：原版没有 180° 倒置（`AGENTS §5` 已记），不要发明。

**ＤＭＧ 口径（Master 2026-12-08 裁决，做战斗前必读）**：`DMG` 是 `cards.json` 里的**独立字段 `dmg`**。
- **本作（OVERTURE）**：卡面不印 DMG，其值 = 「元のＡＰ」= `ap`，所以现在 `dmg === ap` —— **但这是现状，不是恒等式**。
- **导入 LO（旧版）卡后会出现 `ap != dmg`**，所以 `dmg` **必须独立存**，绝不能在代码里写成 `return ap` 或拼成派生值。
  读取统一走 `cardDmg($cid)`（`server/api.php`），数据缺失返回 `null`（调用方走「提示原文」，**不许默认成 0 或 ap**）。
- 规则 `160` 定义「元のＡＰ」＝「変更にかかわらず、カードに記載されているＡＰ」；
  `399-400`「○ＤＭＧ　ＡＰの情報は１つの整数です」**不是笔误**，字面就是「DMG 数值 = AP 数值」。
  旧版 FAQ 三重印证：`docs/07:1682`「バトル結果的デッキ破棄参照元のＡＰ」、`:1681`「元のＡＰ为０ → 不能造成伤害」、`:2453`「按原本的ＡＰ为 4 枚」。
- ETL 侧：`tools/merge_cards.py` 写 `'dmg': s['dmg'] if s.get('dmg') is not None else s['ap']` ——
  **spider 给了 dmg 就用它**，没有才退回 ap。断言 `e2e W3-01` 钉住「每张卡都有 dmg 字段且类型合法」。

**ダウン 口径（Master 2026-12-08 澄清 + 规则核实，做战斗前必读）**：
- **`ダウン` ≠ `破棄`**。ダウン 是一种**独立的信息/状态**（规则 `2654-2656`），
  战斗结果里的「破棄（ダウン）」（`1906-1907`）是「在该时点把ダウン状态兑现成破弃」。
  但**效果造成的ダウン不一定立刻破弃**：FAQ `docs/07:131-132`「牧部なつみ因ココロ效果而**ダウン但不会被破棄**，留在フィールド」。
  → 实现上 `downed` 必须是卡上的**标记**，不能拿「删卡」当同义词。
- **破弃与诱発解决是两个时点**：`1909`「上記のタイミングで処理・**誘発**しますが、誘発効果の解決は**バトルの終了時**」＋
  `2201`「効果が解決されるのは**バトルが終了したとき（キャラがゴミ箱に置かれた後）**」。
  即：ダウン发生时**当拍破弃**，诱発效果**登记后延到战斗结束才解决**。
- 卡池实测：`ダウンしたとき`（诱発）**113** 张 / `ダウンしない`（防止）**66** 张 / `ダウンするとき`（置换）**114** 张 ——
  三条都依赖「ダウン是独立事件」，实现时必须在破弃**之前**留出拦截/置换的钩子。
- **「倒置」视觉：原版没有，不加**。规则与卡池对 `倒置/裏返/ダウン状態` 零命中；
  原版 `Assembly-CSharp.dll` 的卡牌朝向方法只有 `_RotateCardY`（翻面）与 `_RotateCardZ`（横置），无 180° 倒置。
  ダウン 用「进墓地 + 日志」表达即可；若要做反馈，只做**纯 UI 短暂动画**，不写进 state。

## 6. 文件域（并行前必须认领，禁止跨域偷改）

| 域 | 文件 | 默认归属 |
|---|---|---|
| **A** | `server/api.php`、`server/*.php`、`server/router.php` | WB |
| **B** | `web/app.js`、`web/index.html`、`web/style.css` | CB |
| **C** | `web/detail.js`、`web/rules.js`、`web/extras.js`、`web/gallery.js`、`web/rules.css` | CB |
| **D** | `tools/*.js`（`e2e_check.js` 除外） | WB |
| **E** | `web/engine/*`、`docs/*`、`AGENTS.md` | WB |

- 一个任务只能认领一个域；跨域就拆成两个任务，各自 `claim`
- `docs/*` 只在**代码已定稿后**由 WB 统一写，CB 不写 docs（避免两边各写一份漂移）
- **接口契约先冻结再开工**：字段名 / 参数名 / 返回结构先落到任务卡，再动代码

## 7. 协作协议（`.collab/` 是双端共用的信箱）

```
.collab/
  STATE.md              当前看板（自动段落别手改）
  tasks/T-xxx.md        任务卡：目标 / 域 / 契约 / 验收命令
  outbox/wb/  outbox/cb/  交接单（谁写给谁）
  locks/<domain>.lock   域锁（运行时，不进 git）
  archive/              已完成任务卡
```

```bash
node tools/collab.js status                       # 现在谁占着什么、有没有待收的交接单
node tools/collab.js claim T-012 b --by cb        # 认领 B 域（有人占着会拒绝，退出码 2）
node tools/collab.js handoff --to wb --title "..." --body "..."   # 写交接单
node tools/collab.js inbox --by wb                # 看别人交给我什么
node tools/collab.js done T-012 --by cb --note "..."              # 归档任务 + 释放域锁
node tools/collab.js verify                       # 语法 + engine 57 条
node tools/collab.js verify --full                # 再加 ui_flow + e2e（需 8642 在跑）
```

**分工原则（按能力差异，不是按平均分）**

- **WB**：编排、后端（A）、工具与测试（D）、引擎（E）、docs 归档。优势是无人值守跑长任务、有跨会话记忆。
- **CB**：前端 B/C 域的视觉迭代。优势是 Master 能实时看 diff、能开浏览器肉眼验收。
- **没人该做的事**：两端同时改同一文件。真需要就串行：一个 `done` 之后另一个才 `claim`。

**git 闸门**：commit message 前缀 `[wb]` / `[cb]`，便于 `git log --grep "^\[cb\]"` 审计。
提交前必须 `collab verify` 通过。两端提交到同一分支，**不各开分支**（这个项目没有 PR 流程，分支只会增加合并成本）。
⚠️ **多代理并行时共享同一个 git index**：`git add` 不是隔离的，谁先 `commit` 就会把别人已 staged 的文件一起带走
（2026-12-06 实测：T-027 的三个新文件被 T-024 的提交带进 `08d2a5a`）。所以**每次 commit 前先 `git status --porcelain` 核对暂存清单**，
且只 `git add <明确路径>`，永不用 `git add -A`。

## 8. 硬约束：CB 无法被同步调用

`buddycn chat "<prompt>"` 是**单向投递** —— 退出码 0、stdout 为空，prompt 只是被塞进 CB 的对话框。
没有 `--output-format json`、没有 headless 权限跳过、拿不到返回值。

所以：

- WB → CB：可以投递（`collab push "..."`），但**不能等结果**，只能事后读 `.collab/outbox/cb/`
- CB → WB：只能落文件（交接单 / 任务卡 / commit）
- **不要设计"WB 自动调度 CB 并等待返回"的流程**，那条路物理上不通
