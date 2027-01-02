# AGENTS.md — 双端协作规则（唯一真源）

> **本项目所有 AI agent 的规则只认这一份。** 规则要改，先改这里，再改代码。
> 读者：**WB** = WorkBuddy（无人值守长任务、脚本、测试闸门）· **CB** = CodeBuddy（IDE 内，人在旁盯着改）。
> 派生文档：`docs/`（技术细节，可长）· `.collab/STATE.md`（当前看板，自动生成段落勿手改）。
> 本文件保持 ≤ 150 行。超了要删旧内容，不要追加。

---

## 0. 项目一句话

本项目是**一个基于旧 lycee 规则、兼容 AI 接入的自动化对战模拟工具**。

**规则来源（与定位一致）**：由于旧 lycee 完整详细规则已无法找到，本项目的旧 lycee 规则是依据
**新版 lycee overture 规则**、**古老的 05 年旧 lycee 规则**、**一些规则手册**、**新老规则差异 FAQ**
以及**一些玩家还原的处理实例**，交叉还原出的 **14 年末时期的最终版本旧 lycee 规则**（详见 `docs/01 §2`）。

**v4.0 起边界反转（Master 2026-12-06 01:09 裁决）**：默认**开启自动结算** —— 宣言 → 支付 → 询问对应 →
无对应才结算，由服务端规则引擎执行并把每一步写进日志；玩家仍可用顶栏开关退回纯手动桌面。
自动结算只做**能一眼定死**的效果（抽/弃/横置/唤醒/登场/进墓这类）。涉及目标选择或延后时点的效果：
**服务端自己挑目标 / 自行决定延后时点 = 禁止**（不猜、不静默结算），一律降级「提示原文、不执行」；
但**玩家通过 UI 明确选择目标 → 服务端按选择执行**是允许的（`docs/45` S1：`selection` 中间态 + `selectTarget`
op，回答者本人拿候选、对手剥卡号）。规划与契约见 `docs/28`，原始立项见 `docs/27`。**运行时按
`activation/trigger/continuous` 三桶调度，元数据保留原分型（docs/39/40）。**

## 1. 启动（唯一正确命令）

```bash
php -S 127.0.0.1:8642 server/router.php      # 入口 http://127.0.0.1:8642/web/
```

- 🚨 **禁止 `-t .`**。那会把整个仓库当 web root：`server/rooms/*.json`（双方手牌 + 座位 token）、`.git/config` 全部可下载。
  `server/router.php` 是唯一门禁（前缀白名单：只放行 `/web/` 与 `/server/api.php`）。
- ⚠️ **8642 由 WB 托管**。CB 不要自己再起一个 —— 会抢端口，自己那个会被 reap 并报 exit code 1（别误判成崩溃）。

**委派 Gemini Web 做代码研发的前置条件**（2026-12-09 实测，排查了很久，记下来省得再查）：

1. **它读不到 gitee**，只认 **GitHub**。仓库镜像：`https://github.com/flagalac/lycee_simulator_mix`（自动同步、有延迟）。
   发包前先核对 `GitHub HEAD == 本地 HEAD`，否则它读到旧版。
2. **判断「能不能发包」必须测浏览器层，不能测命令行层**：本机用 ZeroOmega（Chrome 代理插件，只代理浏览器），
   所以 `curl` / `Test-NetConnection` 访问 Google **恒为不通**，而浏览器完全正常。
3. 它通过 **AgentLimb（8765）** 驱动即可，**不需要 CDP 9229**。插件配置里把 `connectionMode` 固定为
   `agentlimb`（`/api/gemini-web/config`），避免探测超时后静默回落到 CDP 分支而报「未检测到 Chrome CDP」。
   > 历史：早期用 CDP 9229（专用 AI Chrome，profile `~/.gemini-web-chrome`）也能跑，
   > 启动命令 `python <plugin>/scripts/setup_skill.py --launch-ai-chrome`；但 AgentLimb 更省事。
4. 🚨 **Chrome 里必须已登录 Google 账号**，否则页面跳转登录页、插件等不到输入框、
   报 `TimeoutError: ... textarea[aria-label="Enter a prompt"]`（看起来像选择器失效，其实是没登录）。
5. **能力边界**（2026-12-09 复测修正，旧结论有误）：

   | 环节 | 状态 |
   |---|---|
   | 通道（登录 / AgentLimb / 收发） | ✅ 已打通 |
   | **让它自己读 GitHub 仓库** | ✅ **可用**：`site=gemini` + `githubRepo=URL`，模型能读出目录树与提交号 |
   | `files` 参数上传本地文件 | ⚠️ 机制已通（能传上去、模型能读到），但插件端响应检测仍会超时 |
   | 把文件内容塞进 prompt | ✅ 能，但要**本地读一遍 + 再发一遍**（吃 token） |

   **导入仓库的正确用法**（实测 2026-12-09）：
   ```json
   { "task": "你的问题", "site": "gemini", "githubRepo": "https://github.com/flagalac/lycee_simulator_mix" }
   ```
   - ⚠️ 必须 `site=gemini`：AI Studio 菜单里**没有**「导入代码」，只有官网有。
   - ⚠️ 附件卡片要 **20~30 秒**才出现（GitHub 克隆），整轮约 **130 秒**。
   - ⚠️ 卡片文字是仓库名（`flagalac/l...ulat or_mix`，中间省略），**不含 `github.com`**；
     按 slug（owner+repo 名）匹配，按 URL 匹配会永远等不到、白耗超时。

   ✅ **这条通道的最大价值：它自己读仓库，不消耗本地 token**。所以「整仓库审计、逐文档对照」
   这类原先判定「成本不可接受」的委派，现在**可行**了（代价是 ~130 秒延迟，不是 token）。

   ⚠️ 仍建议：发包前核对 `GitHub HEAD == 本地 HEAD`（镜像有同步延迟），否则它读到旧版。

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
node tools/ui_flow_check.js     # 218 条，需要 8642 在跑（G-01~G-08 门户登录门控/hash 路由/CDN 卡扇；S-U07/U08 同名登场拦截；L-U57 顶栏防抖只读提示浮层；S-U09 墓地单击直达；L-U55 事件卡二选一=手动模式；L-U56 #ruleBar 间距/n=40防溢出/modify SP；A-U01~A-U09 自动结算开关/窗口/declare 拖拽/付费手势/链卡隔离旧菜单；HA-01 结束阶段手牌 >7 高亮+自选调整；TC-01 能力 [T] 代偿选人 + tapIds；B-U01~B-U04 格位 declare/单张 declare（多张同批已废止）/needsCost 付费提示；C-U01~C-U03 站位限制公开接口/AF 拦截/DF 放行；BE-01 战斗 UI 状态条与防御者入口；SB-01 シールド区数量角标；H-07b 装入卡组只装自己座位；H-11 マリガン按钮出现/消失；DN-01 ダウン 写入口接线；SB-02 受伤/盾代受入口；T35-01~T35-08 自动结算模式隐藏手动入口（含 main 阶段隐藏右键唤醒）+ 重置确认弹窗三按钮/默认焦点/partial 收尾按钮；SL-01 T-049 选列弹窗与 cols wire；T57-01~T57-04 角色右键主动开链能力+手牌费用/G1 道具能力/基本能力/fb·gr 状态角标；TH-01~TH-03 多主题 Token 红线与实时切换/跨标签页同步；EX-01~04 付费弹窗 EX 实时汇总/EX=0 置灰/合法格位高亮/支援邻接高亮；BS-01~06 场上有效数值条（读服务端 bs，无 bs 不画）/CARD_DOM_SEL 防穿透/战斗条 AP·DP·DMG 预览与缺数据降级；T66-U01 T-066 选格弹窗 .sel-cell-btn 与 cells wire；AM-U01~AM-U08 P1+P2 自动模式显隐收敛与拖拽分流（#tableScreen .mode-auto/.mode-manual、牌堆/墓地快捷条与右键菜单按模式收敛、auto 回合条 #btnWarmup 不渲染/#btnTurnPass 须推进至结束、拖拽高亮 paintLegalDropTargets 与 handleAutoModeDrop 分流：手牌→场 declare/道具装入、场上→空格 ability+selectTarget 步移、非法拖拽 toast 零 op、手动模式原拖拽不回退；AM-U09~AM-U14 P3 前端收尾：场上卡双击分化（manual pay/wakeup/rotate·auto 弹 fieldCardMenu）、认输二次确认+胜负横幅、本地视角切换只读零 op、#manualModeBadge 显隐、拖拽中 renderTable 高亮保活、tapped auto 禁拖+emptySlotMenu 口径统一））
node tools/e2e_check.js         # 518 条，需要 8642 在跑（自建自清测试房间；N-01 起始手牌 7 张；CH-01~CH-12 chain 五 op 全流程；X-08/X-09 响应序列化永不空 body；Y-01~Y-08 respond 类型限制/paid 校验/单张宣言（多张同批已废止）/ast 接入；Z-01~Z-05 服务端权威站位校验；P-01~P-09 费用属性匹配（**EX 点数口径**：EX=2 单属性/双属性/点可拆分/余剰可付/需求侧 Star 通配/支付侧 Star 不通配/EX=0 拒/数据缺失放行）；K-01~K-09 能力对应无卡支路 + 对局状态条件；W2-01~W2-04 胜负判定 + 除外区不可回收；W3-01~W3-03 dmg 字段 + 卡实例不携带数值/盖伏不泄露 + 可对战角色卡 AP/DP/SP 完备；S2-01~S2-02 シールド区 + 战斗伤害代受 + ダウン标记；S3-01~S3-03 战斗状态机（攻击/防御/表态/结算）；S4-01~S4-03 战斗中宣言与 chain 嵌套；AB-01 基本能力按 ○効果型 分类分发；RV-01 予約六类判定；TR-01~TR-09 诱発引擎 8 种能力/5 类时机/两阶段/undo/隐藏/降级 + 任意名时点注册 + 条件求值（缺数据回滚 manual）；RC-01 回復到牌库最底；MU-01~MU-04 マリガン引き直し；JT-01~JT-04 登場ターン制限；SP-01~04 サポート 修正影响战果 + 加值口径按回合；SEC-00~04 信息隐藏原文泄漏测试；TXT-01 服务端文案铁律守门；OPS-01 前端 op 名守门；SH-01 盾区搬运与公开性；MD-01~03 能力值修正（判定用当前值/伤害用原始值/SP 修正）；FG-01~03 完整对局冒烟；DAT-01~03 卡池数据完整性；AR-01~AR-07 规则引擎差异修正（主阶段双边窗口/原子支付/手牌调整/同名服务端拦截/優先两段/盾逐点/战斗能力收窄）；RK-01~23 continuous 派生重算 + 24 张静态 + B 条件门控 + D 群体 selector（跨座位邻接/属性过滤/部分离场一致/SP 通道/非法 spec 不猜）+ A 动态计数（三玉/腕轮/ぬいぐるみ）+ C 对局级计数器（per-player declare/effect/stack 三语义 + IT-0278 累加 + undo 回滚）+ T37-01~T37-05 先攻 TP 归属（jankenCheck 同步写 turn.tp/mainPri）+ GB-01~GB-10 能力授予/禁止标记（grantAbility/forbidEffect + 4 读口 + undo/隐藏/清理）+ GC-01~GC-06 常时守门静态白名单（staticForbidOf 5 张，不落盘 fb）+ GI-01~GI-08 道具宿主派生守门（itemForbidTags 3 张 / charHasForbid 13 读口，不落盘）+ GA-01~GA-07 エリア同格派生 + 剩余道具守门句（areaForbidTags 2 张 / IT-0054·54B·166）+ GJ-01~GJ-07 宣言型能力 forbid 自动结算（CH-4231 系 n=3 イカサマ / sameColSlots 跨座 4 格 / forbidApply 共用）+ GK-01~GK-07 精密射撃 CH-1071 系（对手全场 noBattle + 相手ターン中に使用する 时机制限 ⑧）+ GL-01~GL-07 CH-0067 男嫌い（自场→墓地离场诱发 + 双方正面男性 noBattle + sex=both 不猜 + 回手/盖伏不触发 + エスケープ自爆触发）+ NM-01~NM-04 noMove 读口接线（Q4=A，仅 auto 模式 field→field 换格）+ GM-01~GM-08 T-049 selection 选列与 CH-0321/A 局地地震战斗中断 + GR-01~GR-06 Phase G1/G2 道具授予能力 src=item 木登り闭环与 IT-0098 アグレッシブ 派生 + EV-01~EV-05 T-053 EV-0583 寝言（使用后除外 + 选单目标 noBattle + 排除 noTargetOpp + 战斗中断）+ MV-01~MV-06 T-054 CH-5652/CH-0373/CH-0373C 同列 noMove 读时派生 + T55-01~T55-12 CH-4804/B 光环 + CH-2880/A + CH-5529 + CH-2947/B + EV-0760 + T56-01 CH-2947K + T59-01~04 CH-2823/CH-1623·B + T60-01~02 CH-5329 诱发选目标 + T61-01~03 CH-0260/IT-0104 性别装备校验 + T62-01~08 nextWakeup 跨回合禁唤醒/Q-NW1=A 不计入 997/进 main 清 997/auto 开始阶段唤醒守门/EV-0036·0322/CH-0148·4545·0433·0070）+ AL-01~AL-14 场地「このエリアは自分の場に１枚まで配置できる」同名 1 枚拦截（23 张，含 4 组同名异画）/ manual 欠费死锁双保险（respond 可支付性预检 + resolve 窗口 pass 放弃欠费条目出口，含链主已付清·对手欠费形状）/ 公开正面角色只读派生字段 bs（sanitize 输出、不落盘、盖伏无键）；T66-01~T66-10 T-066 位移系基本能力真执行（Q2=A selection.kind=slot mode=cell：ステップ/サイドステップ/オーダーステップ/ジャンプ/タッチ 正反例 + 选格脱敏与互斥 + 非主阶段/非自己回合/战斗/noMove 拒绝 + undo 两级回滚 + オーダーチェンジ卡池 0 张守门）；AS-01~AS-10 A 线 P0 安全收口与 autoModeOpDeny 统一守门（卡组/状态/连锁沙盒 24 op 拒绝 + move 分方向提示 + wakeup 仅 partial/start 放行 + turnPass 仅 end + ステップ 选格放行 + 模式往返 + 混合 op 单条 warn 且 rev/opSeq+1 + surrender 写 over/日志/重复拒绝/restart 清 over + AS-10 测试旁路反代头闸门 cfg_allow_test_bypass）；T68-01~T68-09 T-068 战斗关键词（サイドアタック 相邻列映射/属性费最大流/牌库代偿/非法列与无能力与 lose 拦截 + アタッカー/ディフェンダー 强制 AP/DP 与双持与 lose 覆盖 + undo 回滚 + AI decideBattle defend 读 b.col 与邻接サポーター 决策））
node tools/store_json_check.php # 37 条，**不依赖 MySQL**：JsonFileStore 的往返契约 + 并发抢注（TOCTOU）
                                #   ⚠️ tools/store_conformance.php 是「文件 ⇄ MySQL 对撞」，没有 MySQL 会 exit 2；
                                #   而 JsonFileStore 才是**默认生产后端**，所以它需要这份独立覆盖。已挂进 collab verify
node tools/store_parity_check.php # 19 条，**不需要 MySQL**：两后端的结构对等（方法集/签名/ID 字符表/用户名正则）
                                #   与上一行互补：上一行测「文件后端自己行为对不对」，这一行测「切后端那天会不会炸」
node tools/docs_claims_check.js # 26 条（卡池数字 + 契约结构），纯读 cards.json：核对 docs 里「卡池实测 N 张」类声明
                                #   ⚠️ 这些数字是**决策依据**（如「チャージ 0 张 → 不立项」）。卡池一变，
                                #   决策的根据就失效，而文档不会自己变红 —— 所以要锁进代码。已挂进 collab verify
                                #   另有 12 条**契约结构**检查（docs/28 的 chain.window 取值 / 条目 card+cards 并存 /
                                #   单张宣言（多张同批已废止）是否还在），专门防「文档字段名与实现漂移」这类会写出死分支的错
node tools/docs_structure_check.js # 3 条，纯 Node：docs 目录结构守门（DS-01 README 覆盖全部 *.md / DS-02 无重复数字前缀 / DS-03 编号文件名不含下划线）；**已进 collab verify**
node tools/ast_check.js         # 496 条，纯 Node + php CLI，零服务器（AST v1 定档与守门断言，docs/29；含 AST v2 结构切分/trigger/数量句式 + continuous 桶守门 + 分类器「自我使用限制句」守门；**已进 collab verify**）
node tools/e2e_autoround_check.js # 14 条，需要 8642 在跑，**已进 collab verify --full**（2026-12-24 回合自动抽牌 + 重置确认：AR-01 自动抽牌+日志 / AR-02 pending 结构 / AR-03 pending 存在时 phaseNext 被拒 / AR-04~AR-06 wakeupAll·Skip·Done / AR-07 规则 997 名单 / AR-08 manual 模式一字不变 / AR-09 座位守门 / AR-10 第 1 回合开局启动 / AR-11 wakeupDone 双 type / AR-12 partial 模式守门 / AR-13 restart 重新触发 / AR-14 Q1=A pending 存在时 turnPass 被拒）
```

- 语法基线：`node --check` 全 **27** 个 js
- 三个脚本全部依赖 `node --check` 全通过的 js
- 🚨 **测试残留房间会污染房间列表，必须先清理**（2026-12-09 实证，最坑的一条）：
  `server/rooms/` 累积到 **525 个**后，`ui_flow` 的 H 段（建房/加入）会**按列表找错房间** ——
  实测建带密码房却拿到残留的「QA-无密码房」→ H-02/03/04/05/08 连环红并抛 `TypeError` 崩溃，
  而 `e2e`/`engine`/`ast` 全绿，极易误判成「前端坏了」。清理：`php tools/clean_rooms.php --hours=0.01`
  （默认 6h 阈值删不掉刚生成的）。**跑全量前先清一次**，或留意房间里突然多出几十个就清。
- **已根治（2026-12-09）`e2e B-05b`（观战隔离，曾约 1/5 假红）**：真因是 `DECK1` 有 12 张、
  其中「J 格可登场」的只有 3 张，只抽 6 张时约 1/5 概率一张都抽不到 → `pickA` 退回 `hand[0]`
  被服务端正当拒绝 → 场上为空 → 「场上正面卡可见」恒假。修法：`noshuffle:1` + 把 3 张 J 可放的
  卡排到最前，抽 6 张必然包含。**连跑 10 次全绿**。
- 🚨 **`CI` 那种「开局快照的实例 id」绝不能跨多步复用**（2026-12-09 血泪教训，踩了三次）：
  `e2e` 的 CH 段用 `const CI = {}; for (const c of dc.zones['1'].hand) CI[c.c] = c.i;` 记下实例号。
  但跑到后面步骤时手牌数组已经变动过，快照里的实例号可能**已不在手牌** →
  `declare` 被服务端正当拒绝（`卡 16 不在自己的手牌`）→ `dst=undefined` → 断言假红。
  **凡是「按卡号找那张手牌」的地方，都要在现场 `state` 里反查实例 id**，不要用快照。
  同理，费用卡也必须是**当前**手牌里的真卡（`payFlex` 已按卡面 `cost` 多重集现场挑卡）。
- 🚨 **「文档契约 vs 实现」漂移是这个项目的系统性风险**（2026-12-09 一天内撞到三起）：
  `docs/34` 写 `phase`（实际 `ph`）、首个阶段写 `declare`（实际 `defend`）、写了个 `battleEnd` op（不存在）；
  `docs/28` 说 `chain.window` 有三个值（实际两个，`declare` 从未出现）、`docs/28 §6.2` 说多张宣言「当时不做」（其实已在 docs/31 §2.2 落地；该多张口径后于 2026-12-10 废止）。
  危害：照着写会得到**永不成立的死分支**，而且不报错。
  → 判据：**动手前先 grep 源码确认字段名/取值**（同 §5 第 1 条），别信文档里的「冻结契约」字样。
  → `tools/docs_claims_check.js` 已把几处锁住，但它只覆盖被登记的条目，不是全覆盖。
- 🚨 **警惕「界面只读不写」的缺口**（2026-12-09 连续踩到两次）：
  `サポート` 能显示候选、`ダウン` 能画角标，但**一个都发不出去** ——
  读侧实现得漂亮，写侧根本没接（服务端 op 一直没人调用）。
  判据：**服务端有 op + 前端能显示该状态 + 前端不发该 op = 缺口**。
  已经补上的：`ability`（支援）、`down`（mark/clear/resolve）、`move→shield`（盾区）、
  `damage`（受伤 / 用盾代受，挂在卡组堆右键菜单）。
  ⚠️ **入口不能挂在 `pointer-events:none` 的节点上**：本来把受伤入口挂在盾区角标（`.shield-badge`）上，
  但那个角标是 `pointer-events:none`（`SB-01` 钉着，为了不吃卡组堆的拖拽/右键）——
  挂上去等于**死代码，且不报错**。改挂卡组堆右键菜单后 `SB-02` 同时校验「有这两条」和「没挂角标上」。
  ⚠️ 不是每个「前端不发」的 op 都该补：`handAdjust` 曾经「从头弃」= 替玩家选牌，
  违反「不猜」原则，所以长期**故意不给按钮**；2026-12-10 改成接受玩家自选 `ids`
  （服务端只验「恰好 N 张且都在自己手牌」）后才补上入口（`e2e AR-03`）。判断要不要补，先看它会不会替玩家做选择。
- 🚨 **前端发的 op 名必须存在于服务端**（2026-12-09 实测的真 bug）：
  `web/app.js` 的支援入口发的是 `{op:'support'}`，而服务端**根本没有 `support`** ——
  支援是 `ability` 的一个分支（`name:'サポーター'`）。更糟的是 `applyOps` 的 switch
  **没有 default 分支** ⇒ 未知 op 被**静默跳过**：玩家点「支援」既不生效也无提示，
  看起来就像按钮坏了。现在由 `e2e OPS-01` 守门（前端 op 名 ⊆ 服务端 case 集合）。
- 🚨 **测试不要假定「某张卡还在手」**（2026-12-09 实测，CH-10/11/12 各偶发红过一次）：
  CH 段与 DC 段同房共用执行顺序，前面用例会消耗卡；后面断言若按卡号 find 手牌，
  就会随顺序偶发 `declare` 被拒「只能指定手牌里的卡」→ `dst=undefined` → 断言红。
  修法：`ensureInHand(cid)` 助手 —— 在手就直接取实例 id，不在手就从任意区搬回来（测试准备）。
  **判据：凡是「本轮必须用到某张特定卡」的地方，先 `await ensureInHand('卡号')`，不要用 `CI['卡号']` 快照。**
- 🚨 **付费点数口径：按每张卡的 `a` 属性数组逐点计，`EX` 完全不参与**
  （`server/api.php` 的 `costMatchError()`）。所以 `CH-4020`（`a:["Flower"]`, `ex:2`）只算
  **1 点**花；`cost=[Flower,Flower]` 必须一次提交**两张**带 `Flower` 的卡。
  一次只传一张 → 永远报「支付的属性不足：还需要 1 点」→ `resolve` 被拒。
- 已根治（2026-12-09）：`e2e K-07`/`K-09` 曾约 1/4 偶发假红。**真因是 `mkK` 给 P2 的手牌只有 2 张** ——
  若抽到需付费的卡就付不起 → `payCost` 一直报「支付的属性不足」→ 链停在未付清 → `drainK` 死循环。
  修法：P2 手牌给足 6 张 + `openK` 逐张试 declare（回读确认链非空）+ `drainK` 按「窗口×条目×paid」判进展。
  **复跑 3 次均 288/288 全绿**。
- **`init` 的 `noshuffle:1` 是测试专用开关**（与 `open:0` 同类）：跳过洗牌 → deck 顺序 = 传入顺序，
  `open:N` 取前 N 张 → 手牌内容完全确定。**凡是「必须确定某张卡在手」的用例都该用它**，
  不要靠概率或「抽到有为止」的循环。生产调用方不传此参数，行为不变。
- `store_conformance.php` 94 条需本机 MySQL（`127.0.0.1:3306` / root / 空密码 / 库 `lycee_test`），**只有动 `server/store*` 才跑**
- 断言数有变动 = 必须同步更新本节 + `.collab/STATE.md`。
  **现在这条已被自动校验**：`collab verify` 会把本节写的「N 条」与实际跑出的条数逐条比对，
  不一致直接判验收失败（`基线漂移:xxx`）。js 文件数（「全 N 个 js」）同理。
  为什么算失败而不是警告：**文档写错了比没写更危险** —— 后来的人会照着错的基线判断「绿了」。
- jsdom 30 需 **Node ≥20.19**：本机 PATH 的 v16 会报「找不到 jsdom」。全量验收须用 Node ≥20 的可执行文件直接跑 `tools/collab.js verify --full`（子进程继承 `process.execPath`）；`npm i` 后 `require('jsdom')` 从项目根解析，`LYCEE_JSDOM` 仍可覆盖。
- 🚨 **`ui_flow` 与 `e2e` 绝不能并行跑**：两者共用 8642，并发会互相清房间 → 双双假红（实测 `ui_flow` 156/159 而单跑 159/159）。串行跑，别据此判断产品坏了。
- ✅ **全量验收现在可以直接跑 `node tools/collab.js verify --full`**：2026-12-08 权限放开为 `danger-full-access` 之后，
  `spawnSync` 不再被拦，`collab verify`、`ast_check`（`spawnSync php`）、e2e 的 `A-00-*`/`X-01`/`X-02`/`X-09`（`spawnSync curl/php`）
  **全部真实执行、全绿**（e2e 323/323、ast_check 485/485）。
  > 📌 历史说明（**已失效，别再照做**）：此前在 `workspace-write` 沙箱下这些都会 EPERM 假红，
  > 曾用「逐个直跑 + `cmd /c "php ... > file"` 绕过」的办法。若以后又回到受限沙箱，那套绕过法仍然可用。
- 🚨 **信息隐藏要用「响应原文搜索」验证，不能只按字段断言**：
  `B-08/B-10` 验的是 `hand[i].c === null`，属于按字段断言 —— 将来任何新字段
  把卡号带出去，它们依然全绿。`e2e SEC-00~04` 改成**把整个响应序列化成文本再搜卡号**，
  并结构性检查 `hist/tokens/pass/_tok/opSeq/triggerState/reserve` 这些键**根本不存在**
  （「值为 null」和「键不存在」是两种强度）。
  已验证有效性：把 `hist` 从 `sanitize()` 的 unset 列表里去掉 → SEC-01/02/03 立刻全红。
- 🚨 **「当前值」与「原始值」必须分开**（能力值修正，规则 0910 / 406）：
  `cardStat()` 永远给 `cards.json` 的**原始值**（伤害 = 元のＡＰ 用它）；
  `battleStat()` 给**当前值**（原始 + 卡上 `md` 修正 + サポート 加值，上限 127）（判定用它）。
  `modify` op 只写 `md`（相对增量，归零删键），**绝不回写 `ap`** —— 回写就丢掉原始值，`AP－４` 之后回不去。
  实测分离性由 `e2e MD-01`（AP+2 后伤害**仍**是原始 AP 张）与 `MD-02`（DP+3 后判定用 5 不是 2）钉住。
- 🚨 **负向测试「通过」有两种可能：断言有效但代码没问题，或者断言根本看不见那条路径**：
  这次给 `MD-01` 做负向测试**连续两次假通过**，原因完全不同 ——
  ① 第一次改的是 `$aDmg`：它**赋值后从未被使用**（死变量），改它当然没影响；
  ② 第二次改对了行，但牌库只剩 4 张：错误实现要打 6 张、正确实现打 4 张，
     牌库不够时两者都只掉 4 张 —— **断言在数值上分辨不出来**。
  → 结论：负向测试必须确认「改坏之后结果**真的会不同**」。只是红了不算，还要红得**因正确的原因**。
  顺带：**死变量会主动误导**（我就照着 `$aDmg` 改了一遍，还以为在测真实路径）。已删除。
- 🚨 **战斗结算必须走 `battleStat()`，不能用 `cardStat()`**（2026-12-09 实测的真 bug）：
  `サポート`（支援）把修正写进 `$r['battle']['sp']`，而唯一会读它的是 `battleStat()`。
  原来 `battleResolve()` 用的是 `cardStat()`（卡面原值）→ **支援的数值修正对战斗结果零影响**，
  但 UI 能宣言、日志还写着「AP+N」，看起来完全正常。
  这类「功能齐全但结算无视」的错，单看任何一条断言都不会红 —— 必须**同一组卡跑两遍**（有/无支援）才照得出，
  见 `e2e SP-01/SP-02`。以后凡是「战斗中读取能力值」的地方，一律 `battleStat($r, $seat, $cidI, $card, $key)`。
- 🚨 **登場ターン制限（规则 1428-1438）是一段独立状态，不能拿 `r`（已行动）代替**：
  刚登场的角色本回合**不能攻击、不能付 [T]**，到「自己回合开始」解除；`アグレッシブ` 登场即不受限。
  实现是卡上的 `jt` 标记（`markJustPlayed` / `clearJustPlayed` / `turnLimitDeny`）。
  为什么不能用 `r`：`r=1` 是 [T] 支付产生的状态、靠**唤醒**解除；登场限制靠**回合开始**解除。
  混用会造成「新角色被唤醒后就能攻击」——规则不允许。
  ⚠️ 测试侧：`e2e` 的 `op()` 与 `ui_flow` 的 `boot()` 会给「move→field」自动注入
  `testNoTurnLimit:1`（测试专用旁路，同 `noshuffle`），否则十几条「摆上去再测战斗/[T]」的用例全红。
  真实规则由 `JT-01~04` 用 `testNoTurnLimit:0` 显式钉住。
- 🚨 **Windows 下拼路径必须用 `DIRECTORY_SEPARATOR`，别用 `'/'`**：
  `sys_get_temp_dir()` 返回反斜杠路径，再拼 `'/xxx'` 就变成 `C:\...\Temp/xxx` ——
  **子进程 `php` 会直接报「The filename, directory name, or volume label syntax is incorrect.」**
  （在 `tools/store_json_check.php` 里实际踩到，白查半天，因为报错信息完全没提路径格式）。
- 🚨 **`proc_open` 在 Windows 用数组形式，别用字符串形式**：
  字符串形式会经 `cmd.exe` 中转 —— 同一条命令在 PowerShell 里手跑 `exit=0`，
  经 `proc_open` 却变成 `exit=1` 且 stdout/stderr **全空**，连错在哪都看不到。
  数组形式（`[PHP_BINARY, __FILE__, ...]`）直接 CreateProcess，不受 shell 引号/分隔符影响。
  另：读子进程时**务必把 stderr 也读出来**，否则失败就只能看到一串空字符串。
- **`trigger` 是 `steps` 内节点，不是 `tier`**：`--csv` 按 `tier` 列筛 `trigger` 得 0 行属正常，查它必须看单卡 AST。

## 4. 文案铁律（v3.0.1 起，写给玩家的字符串）

**不写规则行号。** `规则 640-658`、`（规则 1289）` 这类一律不进可见文本 / `title` / 右键菜单 / 确认弹窗。
行号只允许出现在**代码注释**与 `docs/`。要解释判定就写「是什么」：

- ✅ `同列 3 格` ❌ `同列 3 格（规则 640-658）`
- ✅ `横置（仅摆放方向，不代表「已行动」）` ❌ `横置（…规则 144-145，不代表「已行动」）`

- 两个**故意不改**的地方：源码注释里的行号 · `web/engine/validate.js` 的 `reasons[].rule`（机器可读字段，无 UI 渲染）
- 护栏 `U-E11` 会扫 body 文本节点 + 全部 `[title]`，命中 `/规则\s*[0-9０-９]/` 即红
- 🚨 **服务端下发的 warn / addLog 文案同样受这条约束**，而 `U-E11` 只扫前端 DOM、扫不到它们。
  2026-12-09 审计发现 `api.php` 里有 **10 处**违规（「（规则 1289）」「（规则 1000/1005）」…），
  而且当时**有 4 条断言在验证「消息里含 997/1289」** —— 等于把违规编码成了期望值，改文案反而把测试改红。
  现在由 `e2e TXT-01` 守门：扫描 `api.php` 的字符串字面量，出现 `规则+数字` 即红。
  ⚠️ 断言**不要**依赖「消息里含规则行号」，要依赖语义片段（如「已唤醒过一次」「卡 N」）。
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

规则基准是 `docs/01 §2` 还原出的 **14 年末最终版本旧 lycee 规则**：以 `rule/lycee_verture_rule_text_all.txt`
（新版 overture 官方详细规则）为共同框架，叠加 05 年旧 lycee 规则、规则手册、新老规则差异 FAQ 与玩家还原实例交叉核对。
任何设计争议按原文与裁定定案，不靠记忆。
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

**横置 ≠ 已行动（Master 2026-12-08 裁决 D3，维持现状）**：本项目的 `zones.tapped` 是**横置区**
（卡效「横に置く」的横放暂存），`[T]` 与 行動済み 都在 `field` 上（`r=1`），**不离场、不搬家**。
⚠️ **05 年旧 Lycee 规则是相反的**：`docs/36` p05 明写「未行動＝縦向き、行動済み＝横向き」。
本项目按还原出的 14 年末规则采用「两者分离」实现，**不按 2005 口径反向改**把横置当成已行动。
「ダウン」同理：不引入 180° 倒置状态（`AGENTS §5` 已记），不要发明。

**ＤＭＧ 口径（Master 2026-12-08 裁决，做战斗前必读）**：`DMG` 是 `cards.json` 里的**独立字段 `dmg`**。
- **本作（14 年末还原规则，沿用 overture 规则书的 DMG 口径）**：卡面不印 DMG，其值 = 「元のＡＰ」= `ap`，
  所以现在 `dmg === ap` —— **但这是现状，不是恒等式**。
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
- **「倒置」视觉：不加**。还原规则与卡池对 `倒置/裏返/ダウン状態` 零命中，无 180° 倒置状态；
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
node tools/collab.js verify                       # 语法 + engine + 存储层 + AST，并校验本文的数字基线
node tools/collab.js verify --full                # 再加 ui_flow + e2e（需 8642 在跑）
                                                  # ⚠️ 数字基线不符会直接判失败（防文档与实数漂移）
```

**分工原则（按能力差异，不是按平均分）**

- **WB**：编排、后端（A）、工具与测试（D）、引擎（E）、docs 归档。优势是无人值守跑长任务、有跨会话记忆。
- **CB**：前端 B/C 域的视觉迭代。优势是 Master 能实时看 diff、能开浏览器肉眼验收。
- **没人该做的事**：两端同时改同一文件。真需要就串行：一个 `done` 之后另一个才 `claim`。

**git 闸门**：commit message 前缀规则（Master 2026-12-09 裁决）：
- **DSH / WB 会话提交：不加任何前缀**，直接写实质内容（例：`诱発引擎：两阶段注册+解决 + TR-01~06`）。
- `[agy]` = **agy（Antigravity/Gemini CLI）产出**的改动 —— 必须标，因为来源不同 = 审计与追责路径不同；
  且外部 agent 改动**必须经主控独立验证**（语法 + 全量回归 + 规则核对）后才能提交。
- `[cb]` = CodeBuddy（历史前缀，保留可查）。
- ⚠️ 历史遗留：2026-12-09 之前的提交带 `[wb]`，**不追改历史**，从本裁决起 DSH 侧不再带前缀。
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
