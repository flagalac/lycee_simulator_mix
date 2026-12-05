# docs/22 · AI 对手接入 —— 开发计划与过程记录

> 状态：**已交付**（2026-12-04）。接口契约见 `docs/21-ai-opponent-plan.md`（设计真源），
> 本文记录「怎么做的」：计划 → 拆解 → 分工 → 实现 → 验证 → 遗留。
> 结论先行：**AI 对手已能通过零后端改动的 HTTP 客户端方式接入，单人游戏与自测均跑通。**

---

## 1. 目标与动机

用户诉求：给这个纯手动 TCG 虚拟桌面「开一个能让 AI 接入扮演对手的口」，从而：
- 单人游戏（人 vs AI，不用再找第二个真人）；
- 测试（用 AI 驱动对局，做无人值守回归）。

**核心发现**（决定整条路径）：现有 `server/api.php` 的 `act=create/join/state/op/leave`
接口本身就是「对任何持有座位 token 的客户端开放」的 —— AI 不需要任何特权，只需像真人一样
join 拿 seat token、轮询读局面、发 op。因此**游戏后端零改动**，全部工作在「AI 客户端」一侧。

---

## 2. 计划（任务拆解）

| # | 任务 | 文件域 | 归属 | 产出 | 状态 |
|---|---|---|---|---|---|
| 1 | 设计 AI 接入协议与架构 | E（docs） | WB | `docs/21-ai-opponent-plan.md` | ✅ |
| 2 | 实现 AI 对手引擎 | D（tools） | WB | `tools/ai_opponent.js` | ✅ |
| 3 | 单人模式入口 + 端到端验收 | D（tools） | WB | `--selftest` 模式 + 实测 | ✅ |

**分工决策**：任务 1（文档契约）与任务 2（引擎实现）派给子代理并行开发，文件域隔离（一个写 docs、
一个写 tools，无冲突）。任务 3 由主控亲自收口（写临时验证脚本 + 起真实 PHP 服务 + 双端跑通）。

> 教训：子代理 2（引擎实现）在并行期间被中断，`tools/ai_opponent.js` 未产出，由主控根据已冻结的
> 契约文档（docs/21）亲自补齐实现 —— 契约先冻结再动手的价值就在这里：中断也不丢设计。

---

## 3. 关键决策

| 决策点 | 结论 | 理由 |
|---|---|---|
| 是否改后端 | 不改 | `act=op` 对 token 持有者开放，AI 与真人无区别 |
| AI 身份 | 普通 HTTP 客户端，坐 seat 2 | 复用 sanitize() 视角过滤，信息隐藏与真人对称 |
| 单人模式装牌 | AI join 后自检 deck 为空则自己 `init` | 绕开「`init dstSeat` 指向已占用座位会被拒」的顺序坑（docs/21 §1.1） |
| 依赖 | 仅 Node 内置 `http`/`https`，零第三方 | 项目铁律：不引入打包器/框架，测试脚本同样适用 |
| 决策模型 | 规则贪心（启发式），非深度学习 | 目标「跑得通」，不是「打得赢」；不自动结算胜负 |
| 语言 | Node（非 PHP） | D 域工具都用 Node；AI 是客户端角色，与后端语言无关 |

**三个绝不能忘的协议约定**（实现时逐条对过 `api.php`，见 docs/03 §6）：
1. `act` 走 query；2. 成功判「无 `err`」不用 `!j.ok`；3. op 的 room/token 走 body。

---

## 4. 实现过程

### 4.1 读码确认（主控，动手前）

- `server/api.php:1382-1757`：act 分发（create/join/state/op/leave/list）。
- `server/api.php:730-760`：`init` 支持 `dstSeat`，注释明确「单人演练时给对手也装一套就要靠它」。
- `server/api.php:585-1340`：`applyOps` 的 29 个 op case，确认 AI 需要的最小集（10 个）。
- `server/api.php:185-221`：`sanitize()` 视角过滤，确认 AI 看不到对手手牌（信息隐藏正确）。
- `docs/03-architecture.md`：状态模型、op 协议、29 个 op 全集口径。

### 4.2 契约文档（子代理 1）

产出 `docs/21-ai-opponent-plan.md`，冻结以下接口：
- HTTP 协议逐字段（create/join/state/op）；
- AI 需要的 10 个 op 子集（init/warmup/draw/move/pay/wakeup/phaseNext/turnPass/janken/handAdjust），
  逐个给出 JSON 示例与语义约束；
- 局面结构（turn.tp/phase/drawn、zones 7 区、field 卡的 i/c/f/slot/layer/r/host）；
- 信息隐藏正确性说明 + 启发式决策循环伪代码。

### 4.3 引擎实现（主控补齐）

`tools/ai_opponent.js` 结构：
- `call(method, path, body)`：Node http 最小封装，JSON 解析，失败抛错带状态码。
- 协议原语：`createRoom` / `joinRoom` / `fetchState` / `sendOps`。
- 局面解读：`layerOf`（卡号前缀→层，与 `api.php cardLayer()` 一致）、`charAt/areaAt/itemsOf`、
  `freeCharSlot/freeAreaSlot/freeItemSlot`（格位可用性判定）。
- 决策：`decide(state, seat)` 按「猜拳 → 是否轮到我 → 阶段行事」；`planMoves` 贪心出牌
  （角色→道具→场地，一次一张，出完拿 op 返回的新 state 重算）。
- 主循环：`runSeat`，轮询 + 动作 + `secret.warn` 检测 + 连续无变化退让。
- CLI：`--selftest`（双座自驱自测）、`<ROOM>`（join 陪打）、`--deck`（自定义卡组）、`--help`。

### 4.4 端到端验证（主控，起真实服务）

```
php -S 127.0.0.1:8642 server/router.php      # 后台起服务
node tools/ai_opponent.js --selftest 3       # 无人值守自测
```

自测结果（数字）：
```
P1 动作 13 / AI 动作 7
最终 回合=4 TP=P2
场上卡数 P1=4 P2=2
✅ 对局跑通（回合已推进且 AI 已出牌）
```

再验证「人建房 → AI 自动 join + 自装牌」的真实单人路径（临时脚本驱动 seat 1）：

```
建房 5GXF（人 seat=1，只装自己 20 张，不给 AI 装）
AI 后台 join → 自装 20 张 → 猜拳 choice=2 → first=1（人先攻）
人：warmup → phaseNext → move → phaseNext → turnPass
AI 接手：抽 2 张 → 主阶段 → 出 2 张 → 结束阶段 → 交棒回 P1
最终 回合=3 TP=P1，P1 场上=0，P2(AI) 场上=2 ✅
```

日志片段（AI 回合，证明其独立行动）：
```
P2: 抽牌：抽 2 张
P2: 【回合2】TP(P2)：开始阶段 → 主要阶段
P2: 移动 1 张 → field
P2: 移动 1 张 → field
P2: 【回合2】TP(P2)：回合结束 → 交棒给 P1（回合3 开始阶段）
```

---

## 5. 交付物清单

| 文件 | 变更 | 说明 |
|---|---|---|
| `docs/21-ai-opponent-plan.md` | 新增 | AI 接入接口契约（设计真源） |
| `docs/22-ai-opponent-dev-log.md` | 新增 | 本文：计划 + 过程记录 |
| `tools/ai_opponent.js` | 新增 | AI 对手客户端（零依赖，D 域） |

**未改动**：`server/*.php`、`web/*`、`AGENTS.md`、其它 `docs/*`、其它 `tools/*.js`（后端零改动是本次的核心成果）。

---

## 6. 使用方式

```bash
# 前提：服务在跑
php -S 127.0.0.1:8642 server/router.php

# 方式 A：人 vs AI（主用法）
#   ① 人在 web 大厅建房，装自己的卡组
#   ② 复制房间号（4 位大写），运行：
node tools/ai_opponent.js <ROOM>                    # AI 自动 join 坐 seat2、自装牌、开打

# 方式 B：无人值守自测（CI / 回归）
node tools/ai_opponent.js --selftest 6              # 双座自驱跑满 6 回合

# 自定义 AI 卡组
node tools/ai_opponent.js <ROOM> --deck "CH-0001,AR-0007,IT-0044,..."

# 方式 C：AI 自己开房（房主 seat1），直接用公共卡组库里的现成卡组
node tools/ai_opponent.js --host "八月单"           # 打印 4 位房间号，等人从 web 大厅加入
```

环境变量：`LYCEE_HOST`（默认 `http://127.0.0.1:8642`）、`LYCEE_TOKEN_MAX`（动作上限，默认 400）。

### 6.1 追加：`--host` 开房模式（2026-12-04）

需求：「让 AI 开一个房间使用八月单」。原脚本只能 `join <ROOM>`（AI 坐 seat2 陪打）或 `--selftest`（双座自驱），
缺少「AI 当房主 + 用卡组库现成卡组」这条路。

实现（只改 `tools/ai_opponent.js`，后端零改动）：

| 变更 | 说明 |
|---|---|
| `fetchDeckCards(name)` | `act=deck&op=browse` 按名字找 id（精确优先，退化包含匹配）→ `op=detail&id=` 取 60 张卡号。走公共读接口，不需要登录 |
| `waitForSeat(room, token, seat)` | 轮询到对手入座（`players[seat]` 非空）才开始动。**否则 AI 会先出拳、先攻抽牌，人一进门就看到局面已在跑** |
| `hostAndWait(deckName, deckArg)` | `create` 建房（AI=seat1）→ `init` 装牌洗牌 → 打印房间号 → 等入座 → 进 `runSeat` |
| CLI | 新增 `--host "卡组名"` / `--host --deck "卡号,..."`，与原有 `<ROOM>` / `--selftest` 并存 |

实测（房间 `XJUH`，2026-12-04）：`AI 八月单`，p1=AI、p2=null、`zones['1'].deck` = **60 张**，
卡号命中八月单首段 `CH-5207A / CH-5208K / CH-5205B`，`turn={no:1,tp:"1",phase:"start",drawn:false}`，AI 停在等待入座。


---

## 7. 遗留 / 后续（非阻塞，需 Master 立项）

1. **web 端「添加 AI 对手」按钮**（B 域，CB 负责）：目前 AI 靠 CLI 启动，人在浏览器里要切终端敲命令。
   理想的单人体验是 web 大厅点一个按钮就自动拉起 AI（或内嵌一个浏览器内 AI 驱动）。
   属前端视觉/交互迭代，需 CB 接。
2. **接入 `tools/collab.js verify`**（D 域，WB）：`--selftest` 目前独立运行，未纳入 CI 闸门。
   接入会影响断言计数基线，需同步更新 `AGENTS.md §3` 与 `.collab/STATE.md` 的数字，谨慎处理。
3. **AI 强度**：当前是规则贪心（只出角色/道具/场地到空格，不宣言、不 pay 能力、不战斗结算）。
   与项目定位一致（不自动结算），若要做「更强的陪练」需另立需求。
