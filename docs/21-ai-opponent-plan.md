# docs/21 · AI 对手接入契约与最小可玩决策循环（设计文档，不写代码）

> 状态：**已实现**（2026-12-04）。实现见 `tools/ai_opponent.js`，过程记录见 `docs/22-ai-opponent-dev-log.md`。
> 本文是接口契约（设计真源），实现者照此落地。
> 结论先行：**AI 对手 = 一个持有 seat `2` token 的普通 HTTP 客户端**，走既有
> `act=create/join/state/op/leave` 接口即可，**不需要改游戏后端任何代码**。

---

## 0. 结论（TL;DR）

1. **零后端改动**：`server/api.php` 的 `act=create/join/state/op` 就是天然 AI 接入口。
2. AI 像真人一样：轮询 `act=state&rev=N` 读局面（视角过滤由服务端 `sanitize()` 按 seat 自动完成），
   用 `act=op` 发动作；信息隐藏与真人完全对称。
3. 单人模式：房主（真人，seat `1`）建房 → 用 `init` op 的 `dstSeat:'2'` 给对手座位装载卡组
   （见 `server/api.php:730-760`，注释「单人演练时给对手也装一套就要靠它」）→ AI 客户端 `join` 房间
   拿 seat `2` token 开始打。
4. 实现文件：`tools/ai_opponent.js`（D 域，WB 负责），只依赖 Node 内置 `http`/`https`，零第三方依赖。
5. 验收：`node tools/ai_opponent.js` 单局跑通（需 `server/router.php` 已在跑）。

---

## 1. 架构决策

| 决策点 | 结论 | 依据 |
|---|---|---|
| AI 如何接入 | 不新增任何后端接口，AI 是一个普通的 HTTP 客户端 | `server/api.php:1382-1757` 的 act 分发 |
| AI 身份 | 持有 seat `2` token，与真人 seat `2` 无任何区别 | `act=join` 返回 `{seat:"2",token}` |
| 读局面 | 轮询 `GET act=state&room&token&rev`，`same:true` 表示无变化 | `api.php:1725-1737` |
| 发动作 | `POST act=op`，body `{room,token,ops:[...]}` | `api.php:1739-1755` |
| 信息隐藏 | 服务端 `sanitize()` 按 seat 过滤，AI 看不到对手手牌/盖伏卡 | `api.php:185-221`、`docs/03 §3` |
| 单人模式卡组装载 | 房主在 AI 加入**之前**用 `init` + `dstSeat:'2'` 装载对手卡组 | `api.php:730-760` |

### 1.1 单人模式完整时序（关键顺序）

```
① 真人（seat 1）通过 web 大厅 act=create 建房，拿到 {room, seat:'1', token}
② 真人发 op：{op:'init', cards:[自己卡组]}                       # 默认装自己座位
③ 真人发 op：{op:'init', cards:[AI卡组], dstSeat:'2'}            # 给对手座位装载
④ AI 进程 act=join 房间，拿到 {seat:'2', token}                  # 必须在 ③ 之后
⑤ AI 开始轮询 state + 发 op
```

> ⚠️ **顺序铁律**：`init` 的 `dstSeat` 指向**他人已占用座位会被拒**（`api.php:737-740`，
> 「座位 X 已被占用，无法装载」）。所以步骤 ③ 必须在 AI join（步骤 ④）之前完成。
> 若希望 AI 自带卡组，也可由 AI 在 join 后自己发 `init`（不传 `dstSeat` 即默认装自己座位，
> 此时 `target===seat` 不受占用检查限制）——两种流程二选一即可。

---

## 2. 精确 HTTP 协议契约（逐字段）

> 通用规则：`act` 只走 **query**（服务端只读 `$_GET['act']`，`api.php:1382`），
> 放 body 会返回 `{"ok":false,"err":"unknown act"}`（`docs/03 §6.1`）。

### 2.1 建房间

```
POST /server/api.php?act=create
Content-Type: application/json

{ "name": "AI演练", "pass": "", "player": "Alice" }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| name | string | 房间名，截断 24 字（`api.php:1679-1681`） |
| pass | string | 密码，可空 |
| player | string | 房主昵称，截断 12 字（`api.php:1684`） |

响应（`api.php:1687`）：

```json
{ "ok": true, "room": "ABCD", "seat": "1", "token": "<16位hex>" }
```

### 2.2 加入

```
POST /server/api.php?act=join

{ "room": "ABCD", "pass": "", "player": "AI" }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| room | string | 4 位大写字母数字房间号 |
| pass | string | 房间设密时必填，否则 `fail('密码错误')`（`api.php:1693`） |
| player | string | 昵称，截断 12 字 |

响应（`api.php:1700`）：

```json
{ "ok": true, "room": "ABCD", "seat": "2", "token": "<16位hex>" }
```

> 座位分配：seat `1` 空 → 坐 `1`；否则 seat `2` 空 → 坐 `2`；两座都满 → 观战 `seat:"s"`
> （token 带 `spectator-` 前缀，观战不能发 op）。

### 2.3 读局面（轮询）

```
GET /server/api.php?act=state&room=ABCD&token=<T>&rev=42
```

| 参数（均走 query） | 类型 | 说明 |
|---|---|---|
| room | string | 房间号 |
| token | string | seat 2 的 token（**state 接口既有约定：token 走 query**，`api.php:1729`） |
| rev | int | 本机已知版本号；与 `r.rev` 相等时返回 `same:true` 空荷 |
| pass | string | 房间设密时必填（`api.php:1728`，即使 token 有效也要带） |

响应两种形态：

```jsonc
// 无变化（api.php:1732）
{ "ok": true, "same": true, "rev": 42 }

// 有变化（api.php:1733-1736）：sanitize 后的裸 state + seat/same，无 ok 字段
{ "id":"ABCD", "rev":43, "seat":"2", "same":false,
  "zones": {...}, "turn": {...}, "first":"1", "janken": {...}, "log":[...], ... }
```

### 2.4 发动作

```
POST /server/api.php?act=op

{ "room": "ABCD", "token": "<T>", "ops": [ { "op": "warmup" } ] }
```

| 字段（均走 body） | 类型 | 说明 |
|---|---|---|
| room | string | 房间号 |
| token | string | **op 的 room/token 只认 body，绝不读 query**（凭证不进 URL，`api.php:1740-1742`） |
| ops | array | 操作数组，逐条顺序执行；必须是数组，否则 `fail('bad ops')` |

响应（`api.php:1749-1754`）：

```jsonc
// 成功：裸 state（sanitize 后，含 seat + secret），无 ok 字段
{ "id":"ABCD", "rev":44, "seat":"2",
  "zones": {...}, "turn": {...}, "secret": { /* 可能有 warn/see，见下 */ } }

// 请求级错误（走 fail()，HTTP 400）
{ "ok": false, "err": "观战者不能操作（或 token 失效，请重新加入）" }
```

> **判成功铁律**：用「响应里**没有 `err` 字段**」判定成功，**绝不能用 `!j.ok`**——
> `act=op` / `act=state`（非 same 分支）的成功响应是裸 state，没有 `ok` 字段
> （`docs/03 §6.2`）。只有 `create/join/list/leave` 与 `state` 的 same 分支返回 `ok:true`。

> **op 级拒绝 ≠ 错误**：单个 op 被规则拒绝（如 `warmup` 非 TP / 已抽过、`phaseNext` 在 end 阶段、
> `pay` 目标不合法）**不会返回 err**，而是被静默跳过、rev 不变，拒绝原因写进
> `response.secret.warn[]`（如 `api.php:634-646, 678-691`）。AI 若需要判断某 op 是否真正生效，
> 检查 `secret.warn`（非空即「上一条 op 被拒，状态未变」）。

---

## 3. AI 需要的 op 最小子集（10 个）

> 从 29 个 op（`docs/03 §4` 口径）中挑出单局跑通所需的最小集。字段名与源码一致。

### 3.1 `init` — 装卡组（服务端自动洗牌）

```json
{ "op": "init", "cards": ["CH-0001","CH-0001","AR-0007","IT-0044"], "dstSeat": "2" }
```

| 参数 | 类型 | 语义约束 |
|---|---|---|
| cards | string[] | 卡号数组，允许重复；卡号必须过 `validCardId()` 白名单 `字母数字-字母数字`，非法卡号被丢弃并计数（`api.php:744-755`） |
| dstSeat | string（可选） | 仅 `'1'`/`'2'`；缺省 = 自己座位。指向**他人已占用座位**时整条拒绝（`api.php:737-740`） |

服务端 `newZones()` 重建该座位 7 区并 `shuffle` deck（`api.php:741-759`）。
房主给 AI 装卡组时带 `dstSeat:"2"`；AI 自己装则不带（或带 `dstSeat:"2"`，从自己座位发也算 `target===seat`）。

### 3.2 `warmup` — 抽牌手顺（开始阶段强制抽牌）

```json
{ "op": "warmup" }
```

| 约束 | 说明 |
|---|---|
| 只有 TP 能发 | `seat !== turn.tp` → 拒（`api.php:677-681`） |
| 只在 start 阶段 | 非 start → 拒（`api.php:682-686`） |
| 一回合一次 | `turn.drawn` 已 true → 拒（`api.php:687-691`） |
| 抽几张 | 先攻玩家第 1 回合抽 **1** 张，其余抽 **2** 张（`api.php:1156-1158`）；执行后 `turn.drawn=true` |

### 3.3 `draw` — 额外抽牌（通用，无阶段限制）

```json
{ "op": "draw", "n": 2 }
```

| 参数 | 类型 | 语义约束 |
|---|---|---|
| n | int | clamp `[1,20]`（`api.php:764`）；从自己 deck 顶抽 n 张到手牌，抽到即 `f:true` |

> 与 `warmup` 的区别：`draw` 是通用抽牌，无 TP/阶段/一回合一次限制；`warmup` 是开始阶段的强制手顺。

### 3.4 `move` — 出牌到场（核心）

```json
{ "op": "move", "ids": [5], "zone": "field", "slot": "G" }
```

| 参数 | 类型 | 语义约束 |
|---|---|---|
| ids | int[] | 自己座位的卡实例 id（`i`），只在自己座位各区查找（`api.php:797-814`） |
| zone | string | 目标区；出牌用 `"field"`。合法值 = `ZONES`(deck/hand/trash/exile/field/decl) + `tapped`（`api.php:794`） |
| slot | string | **格位，非 x/y**：`G/H/I/J/K/L`（AF 前卫 G/H/I，DF 后卫 J/K/L）；缺省交给服务端 `firstEmptySlot()` 自动补（`api.php:842-848`） |
| dstSeat | string（可选） | 默认自己座位；AI 出牌不传 |
| f | bool（可选） | 不传则沿用卡当前 `f`（手牌恒 true → 正面登场）；盖伏需显式 `f:false`（`api.php:898`） |

**layer 由卡号前缀自动推导**（`api.php:48-54`）：`CH→char`、`AR→area`、`IT→item`、其余 `other`。
落到 field 后写 `slot`/`layer`，并按层做占用校验（不满足即「破棄」进墓地，不是拒绝）：

| layer | 落场条件 | 破棄条件 |
|---|---|---|
| char | 目标格无角色 | 格内已有角色 → 新角色破棄（`api.php:850-855`） |
| area | 目标格无场地卡（可与角色平行共存） | 格内已有场地卡（`api.php:856-860`） |
| item | 目标格有角色，且该角色道具数 < 1 | 格内无角色 / 角色已装备道具 → 道具破棄（`api.php:861-874`）；`host` 由服务端按格反查自动写入 |
| other（EV 等） | 不占层、可落任意格 | 无 |

### 3.5 `pay` — [T] 支付（目标角色原地横置）

```json
{ "op": "pay", "ids": [5] }
```

| 约束 | 说明 |
|---|---|
| 对象 | 自己 field 上的角色（layer=char），且 `r===0`（未行动），且在正式格位上 |
| 拒绝 | 卡在 `tapped` 区 / 非角色 / `r===1` / 不在正式格 → 拒，写 `secret.warn`（`api.php:336-375`） |
| 效果 | 原地旋转：`r` 置 1，卡**不离开场地格**（`api.php:1207`）；「已行动」= field 上 char 且 `r===1` |

### 3.6 `wakeup` — 唤醒

```json
{ "op": "wakeup", "ids": [5] }
```

| 约束 | 说明 |
|---|---|
| 对象 | 自己 field 上的已行动角色（`r===1`） |
| 一回合一次 | 同一角色每回合只能唤醒一次（规则 997，`api.php:296-324`）；名单在 `turnPass`/`turnEnd` 清空 |
| 效果 | 原地立回：`r` 置 0（`api.php:1230`） |

### 3.7 `phaseNext` — 推进阶段

```json
{ "op": "phaseNext" }
```

| 约束 | 说明 |
|---|---|
| 只有 TP 能发 | NTP 发 → 拒（`api.php:642-646`，服务端门禁，不是前端置灰） |
| 推进方向 | start → main → end；在 end 阶段再发 → 拒（`api.php:634-638`） |

### 3.8 `turnPass` — 交棒给对手

```json
{ "op": "turnPass" }
```

| 约束 | 说明 |
|---|---|
| 只有 TP 能发 | 非 TP → 拒（`api.php:648-656`） |
| 效果 | `turn.no++`、`turn.tp` 翻转、`phase` 复位 start、`drawn` 复位 false、清自己 wakeup 名单（`api.php:1141-1149`） |

### 3.9 `janken` — 猜拳

```json
{ "op": "janken", "choice": 1 }
```

| 参数 | 类型 | 语义约束 |
|---|---|---|
| choice | int | `1=石头 2=剪刀 3=布`；仅 1-3 被接受（`api.php:1097-1100`） |

双方都出手后服务端裁决 `first`（1 胜 2、2 胜 3、3 胜 1；平局重置再来，`api.php:228-236`）。

### 3.10 `handAdjust` — 结束阶段手牌调整

```json
{ "op": "handAdjust" }
```

| 语义 | 说明 |
|---|---|
| 效果 | 手牌超过 7 张的部分**从头依次**送墓地，直到 7 张（`api.php:1170-1183`） |
| 门禁 | 源码**无 TP/阶段校验**（与 warmup/phaseNext 不同）——AI 应在自己 end 阶段自觉发送，保持规则合规 |

---

## 4. 局面状态结构（AI 怎么读 state）

### 4.1 顶层

```jsonc
{
  "id": "ABCD", "rev": 43,
  "seat": "2",              // 本次响应视角（sanitize 后附加）
  "first": "1",             // 先攻座位；0 = 未定
  "janken": { "1": 1, "2": null },   // 双方已出手值，null = 未出
  "turn": { "no": 1, "tp": "1", "phase": "start", "drawn": false },
  "zones": { "1": {...}, "2": {...} },
  "log": [ { "t": 1698000000, "p": "1", "m": "..." } ]
}
```

### 4.2 `turn` 对象（回合/阶段，公开信息）

| 字段 | 类型 | 含义 |
|---|---|---|
| no | int | 回合数，从 1 起，交棒时 ++ |
| tp | `'1'`\|`'2'` | 当前回合玩家（TP）。**AI 据此判断是否轮到自己**：`turn.tp === '2'` |
| phase | `start`\|`main`\|`end` | 当前阶段，只能由 TP 点「下一阶段」推进 |
| drawn | bool | 本回合抽牌手顺是否已执行（`warmup` 一回合一次的依据） |

### 4.3 `zones`（每个座位 7 区）

`zones['1']` / `zones['2']` 各含：`deck / hand / trash / exile / field / tapped / decl`。
`field` 与 `tapped` 是平铺展示区（无牌序），其余区（deck/hand/trash/exile/decl）是有序数组。

### 4.4 field 卡结构

```jsonc
{ "i": 5, "c": "CH-0001", "f": true, "slot": "G", "layer": "char", "r": 0 }
// item 额外带 host：
{ "i": 9, "c": "IT-0044", "f": true, "slot": "G", "layer": "item", "r": 0, "host": 5 }
```

| 字段 | 含义 |
|---|---|
| i | 卡实例 id（全局唯一，move/pay/wakeup 的 `ids` 用它） |
| c | 卡号（CH-xxxx 等）；被隐藏时为 `null` |
| f | 是否正面（faceup）；`false` = 盖伏 |
| slot | 格位 `G/H/I/J/K/L`（tapped 区卡为 `"tapped"`） |
| layer | `char`/`area`/`item`/`other`（由卡号前缀推导） |
| r | 旋转状态；field 上 char 的 `r===1` = 已行动 |
| host | 仅 item：指向宿主角色实例 id |

### 4.5 视角（AI 作为 seat 2 时）

- `state.zones['2']` **全可见**（自己的 deck/hand/trash/exile/field/tapped/decl）。
- `state.zones['1']` 的 `hand` / `deck` 卡号被置 `null`（只露张数与牌背）。
- `state.seat` 恒为 `'2'`，可据此断言视角正确。

---

## 5. 信息隐藏的正确性说明

AI 看到的「对手盲区」与真人玩家**完全对称**，是**期望行为，不是 bug**（`docs/03 §3`）：

| 区域/卡 | 对手（含 AI）视角 | 依据 |
|---|---|---|
| 对手 `hand` | 每张 `c=null`（只见张数/牌背） | `PRIVATE_ZONES = ['deck','hand']`，`api.php:31` |
| 对手 `deck` / `exile` | 只见数量，不见内容 | `hideCard()` 私密区逻辑，`api.php:177-184` |
| 盖伏卡（`f:false`，即便在公开区 field/trash） | `c=null`，且 `m`/`stack` 一并 strip | `api.php:181-183` |
| 对手 field 正面卡 / trash / tapped | `c` 可见（公开区，符合 Lycee 规则） | `api.php:179` |
| 本人视角 | 自己全部可见 | `$mine` 分支 |

**原则**：隐藏发生在服务端序列化层（`sanitize()`），前端/客户端拿不到数据就没有秘密，
非 CSS 遮罩。AI 客户端不需要、也不应该自己实现任何「猜测对手手牌」的逻辑——
它只能依据公开区 + 自己手牌做决策，与真人信息对称。

---

## 6. 决策模型（启发式，最小可玩）

> 不是深度学习，是规则贪心。目标：单局能从开局跑到交棒、能出牌，不追求强度。

### 6.1 决策循环伪代码

```
state = null; rev = 0
loop:
    resp = GET state?room&token&rev
    if resp.same: sleep 700ms; continue
    state = resp; rev = state.rev

    # ① 开局猜拳：first 未定且我还没出过
    if state.first == 0 and state.janken['2'] == null:
        op {op:'janken', choice: random(1..3)}; continue

    # ② 不是我的回合 → 等待
    if state.turn.tp !== '2': sleep 700ms; continue

    # ③ 我的回合，按阶段行事
    turn = state.turn
    if turn.phase == 'start':
        if not turn.drawn: op {op:'warmup'}          # 开始阶段抽牌（强制手顺）
        op {op:'phaseNext'}                           # start -> main
    elif turn.phase == 'main':
        playCards(state)                              # 贪心出牌，见 6.2
        op {op:'phaseNext'}                           # main -> end
    elif turn.phase == 'end':
        if len(state.zones['2'].hand) > 7: op {op:'handAdjust'}
        op {op:'turnPass'}                            # 交棒给 seat 1

    sleep 700ms
```

> **op 响应即最新 state**：`act=op` 返回的是操作者视角的最新 sanitize state，
> AI 可直接把它当作新的 `state` 继续决策，无需等下一次轮询。
> 若某 op 被拒，会体现在 `state.secret.warn`（非空），此时状态未变，AI 应跳过并继续。

### 6.2 「从 hand 里挑可出的卡」判定规则

**layer 推导**（与 `api.php` `cardLayer()` 一致，按卡号前 2 字符大写）：

| 前缀 | layer | 能否 move 到场 |
|---|---|---|
| `CH` | char | ✅ 角色，需空角色格 |
| `AR` | area | ✅ 场地，需无场地格的格 |
| `IT` | item | ✅ 道具，需「有角色且道具未满」的格 |
| 其它（EV 等） | other | ❌ 最小 AI 不出（`other` 虽可落任意格，但无规则意义，跳过） |

**出牌贪心顺序**（`playCards`）：

```
function playCards(state):
    hand  = state.zones['2'].hand        # 自己的手牌，c 全部可见
    field = state.zones['2'].field

    # 1) 角色：找空角色格，优先 AF 前卫 G/H/I
    for c in hand where layerOf(c.c) == 'char':
        slot = firstSlotWithoutChar(field, ['G','H','I','J','K','L'])
        if slot: op {op:'move', ids:[c.i], zone:'field', slot:slot}
                 # 用 op 返回的 state 刷新 hand/field 后继续

    # 2) 道具：找「有角色且该角色道具数 < 1」的格
    for c in hand where layerOf(c.c) == 'item':
        slot = firstSlotWithCharAndFreeItem(field)
        if slot: op {op:'move', ids:[c.i], zone:'field', slot:slot}

    # 3) 场地卡（可选）：找无场地卡的格
    for c in hand where layerOf(c.c) == 'area':
        slot = firstSlotWithoutArea(field)
        if slot: op {op:'move', ids:[c.i], zone:'field', slot:slot}
```

辅助判定（读 `field` 数组即可）：

- `firstSlotWithoutChar`：遍历 `['G','H','I','J','K','L']`，返回第一个「不存在 `layer==='char'`」的格。
- `firstSlotWithCharAndFreeItem`：遍历格位，找「存在 char 且该 char 的 `host===该char.i` 的 item 数 < 1」。
- `firstSlotWithoutArea`：返回第一个「不存在 `layer==='area'`」的格。

> 每次 `move` 后必须**用 op 响应刷新本地 field/hand 快照**，否则会拿旧局面算格位导致
> 「同格塞第二个角色 → 服务端破棄」的浪费。

---

## 7. 文件域与验收

| 项 | 约定 |
|---|---|
| 实现文件 | `tools/ai_opponent.js` |
| 文件域 | D 域（`tools/`），由 **WB** 负责 |
| 依赖 | 仅 Node 内置 `http`/`https` 模块，**零第三方依赖** |
| 运行前提 | `php -S 127.0.0.1:8642 server/router.php`（必须走 `router.php`，见 `docs/README`） |

**建议 CLI 形态**（join 模式，对应 §1.1 单人时序）：

```bash
node tools/ai_opponent.js <room> [pass]      # AI join 指定房间，以 seat 2 开打
```

**验收**：

1. 真人（或测试脚本）建房并装载双方卡组 → 运行 `node tools/ai_opponent.js <room>`。
2. 判据：AI 成功 join 得 seat `2`；`turn.tp==='2'` 时按 §6 循环执行
   warmup → phaseNext → 出牌 → phaseNext → handAdjust → turnPass；交棒后 `turn.tp==='1'`。
3. 全程用「响应无 `err`」判成功；单局跑通即验收通过。
