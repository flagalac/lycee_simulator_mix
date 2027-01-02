# 03 · 架构、同步协议与状态模型

## 1. 总体架构

```
┌─ 浏览器 (web/) ────────────────┐      ┌─ PHP (server/api.php) ─┐
│ app.js 单页三视图:              │      │ 纯函数式状态机:         │
│  Lobby   大厅/房间列表          │ HTTP │  loadRoom(json+文件锁)  │
│  Builder 构筑器(大厅+对局复用)  │─────▶│  applyOps(纯函数)       │
│  Table   1600x900 逻辑桌面      │ 轮询  │  sanitize(视角过滤)     │
│ 每 700ms GET state?rev=N 增量   │◀─────│  saveRoom(json原子写)   │
└────────────────────────────────┘      └─── server/rooms/*.json ──┘
```

- **房间状态无长连接**：房间 = 一个 JSON 文件 + `flock`。重启 PHP 即清档。
  ⚠️ 这是**房间状态**的存储方式；账号与卡组库已由 v2.0 / v2.1 交付双后端（`JsonFileStore` / `MysqlStore`，
  见 `docs/14`），可用 `LYCEE_STORE_BACKEND=mysql` 切换 —— 但**房间状态本身仍是 JSON 文件**（`server/rooms/`）。
- 双端渲染同一份状态快照；自动结算模式下由服务端规则引擎执行判定，纯手动模式退回前端规则辅助。

## 2. 房间状态模型（api.php 内部结构）

```jsonc
{
  "id": "ABCD", "name": "...", "pass": "hash?", "rev": 42,
  "players": { "1": {"name":"Alice","token":"..."}, "2": {...}, "spec": [...] },
  "janken": {"1": 1, "2": 3},          // 1石2剪3布, 双方出手后裁决 first
  "first": "1",
  "zones": {                            // 每个座位 7 区：ZONES 常量 6 项(deck/hand/trash/exile/field/decl) + tapped
                                        // ⚠️ tapped 故意不在 ZONES 常量里（否则任何卡都能 move 进横置区），
                                        //   由 newZones() 显式建键 + 8 处 array_merge(ZONES,[TAPPED]) 手工接入
                                        // ⚠️ decl 是 v2.4 新增；v1.0 删掉的 side 区已不存在
    "1": {
      "deck":  [ {"i":1,"c":"CH-0003","f":false} ],   // i=实例id f=faceup
      "hand":  [ {"i":2,"c":"CH-0004","f":true} ],
      // field 自 v0.9 起**按官方 6 格位存储**（取代自由 x/y）；
      // 一格可同时放：场地卡 area + 角色 char + 挂在角色上的道具 item（上限 1）
      "field": [
        {"i":3,"c":"CH-0001","f":true,"slot":"G","layer":"char"},
        {"i":4,"c":"AR-0007","f":true,"slot":"G","layer":"area"},        // 与角色平行，不归角色所有
        {"i":5,"c":"IT-0044","f":true,"slot":"G","layer":"item","host":3} // host 指向角色实例
      ],
      // 独立横置区（Master 拍板的主动偏离：官方横置是卡片状态而非区域）
      // fromSlot 保证解除横置时能回到原格；道具跟着角色走，场地卡留在原格不动
      "tapped":[ {"i":3,"c":"CH-0001","f":true,"r":1,"slot":"tapped","layer":"char","fromSlot":"G"} ],
      "trash": [], "exile": [],           // v1.0 起 side 区已彻底删除（含服务端）
      "decl": []                          // v2.4 宣言区：幻影卡{g:1,ref:本体id,dq:连锁号} + 费用卡{dq}
    },
    "2": {...}
  },
  "tokens": [ {"text":"伤害2","x":400,"y":300} ],
  "log": [ {"t":1698000000,"p":"1","m":"抽了 2 张"} ]
}
```

## 3. 视角过滤（信息隐藏核心, sanitize()）

对手与观战者视角：
- `hand` 区：`c` 置 null（只露张数与牌背）
- `f:false` 的场上/堆叠卡：`c` 置 null
- `deck`/`exile` 堆：只给数量不给内容
- 本人视角：自己的全部可见

**原则：隐藏发生在服务端序列化层，前端拿不到数据就没有秘密**（非 CSS 遮罩）。
唯一例外：`secret.see`（看顶/底）以一次性字段回给操作者本人。

## 4. 操作协议（POST /server/api.php?act=op）

```jsonc
{ "room":"ABCD", "token":"...", "ops":[
  {"op":"init","cards":["CH-0003",...]},          // 装卡组(服务端洗牌, 服务端才知道顺序)
  {"op":"draw","n":2},                             // deck顶 -> hand
  {"op":"move","ids":[1],"zone":"field","slot":"G","dstSeat":"2"},       // v0.9 起：slot 取代 x/y
  {"op":"move","ids":[1],"zone":"tapped","dstSeat":"1"},                  // 横置（fromSlot 由服务端自取）
  {"op":"move","ids":[1],"zone":"field","dstSeat":"1"},                   // 无 slot → 自动补空/按 fromSlot 归位
  {"op":"flip","ids":[1]}, {"op":"rotate","ids":[1]},
  {"op":"shuffle"},                                // 仅洗自己区
  {"op":"see","n":2,"from":"top"},                 // 看顶, 结果走 secret.see
  {"op":"janken","choice":1},
  {"op":"token","text":"伤害2","x":400,"y":300}
]}
```
响应 = 操作者视角的完整 state（rev 递增）。其他玩家靠 `?act=state&rev=N` 轮询；
rev 相同返回 `{same:true}` 空荷，省流量。

### 已实现 ops 全集（**56 个**，v4.0 口径）

> **计数真源**：`server/api.php` 的 `applyOps()` switch 的实际 `case` 分支名（去重）= **56**（无 `default` 分支）。
> 早期文档写的「19 个」（v0.8 前）、「21 个」（v0.9）、「29 个」（v3.2）、「34 个」「46 个」「50 个」均已过时。
> 一致性由 `e2e B-42` 双向钉住（缺=代码少实现，多=文档漏登记）。
> ⚠️ `act=leave` 是 **HTTP 接口**（`AGENTS.md §2` 的 `act` 清单），**不是 op**，不要混进本清单计数。

```jsonc
// —— 基础（v0.1）——
{"op":"init","cards":[...]}                       // 装卡组(服务端洗牌)
{"op":"draw","n":2}                                // deck顶 -> hand
{"op":"move","ids":[1],"zone":"field","slot":"G","dstSeat":"2"}   // v0.9: slot 取代 x/y
{"op":"move","ids":[1],"zone":"tapped"}            // 横置(仅角色卡)；道具跟随、场地卡不动
{"op":"flip","ids":[1]}  {"op":"rotate","ids":[1]} // rotate 对横置区的卡无效(归位须走 move)
{"op":"shuffle"}                                   // 仅洗自己区
{"op":"see","n":2,"from":"top"}                    // 看顶, 结果走 secret.see
{"op":"exileAll"}                                  // 墓地全部除外
{"op":"token","text":"伤害2","x":400,"y":300}
{"op":"janken","choice":1}
{"op":"restart"}                                   // 重开(同时清 hist/revealed)

// —— 扩展（v0.3 新增）——
{"op":"stack","ids":[5],"onto":3}                  // 叠卡: 只允许叠自己座位的牌; 子卡存于父卡 stack[]
{"op":"marker","ids":[1],"text":"伤害","delta":1}   // 卡上计数标记; delta<=0 或 text 空则跳过; text 截断 16 字
{"op":"reveal","ids":[1],"dur":5}                   // 临时公开(仅自己的牌); dur clamp[1,1000]; 过期 rev 后重新隐藏
{"op":"roll","n":6}                                // 骰子 n clamp[2,100]; 结果进 log 双方可见
{"op":"coin"}                                      // 硬币; 同上
{"op":"undo"}                                      // 回退本座位最近一次自己发起的 op
{"op":"tokenDel","ids":[1]}                        // 删除卡上的计数标记(v0.7 P2 补属主校验)

// —— 回合 / 阶段（v1.3 新增，docs/12）——
{"op":"turnEnd"}                                   // スタートフェイズ終了: 清空本座位的唤醒名单
{"op":"phaseNext"}                                 // auto: start→main；main 按 turn.mainPri 双边流转（TP→NTP→end）；manual: start→main→end
{"op":"turnPass"}                                  // TP 交棒、turn.no++、phase 复位 start、抽牌额度复位；auto 下手牌>7 先拒
{"op":"warmup"}                                    // 抽牌手順: 抽 2 张(先攻第 1 回合 1 张); 记录 turn.drawn
{"op":"handAdjust","ids":[..]}                     // 结束阶段手牌调整: 玩家自选 ids 弃到 7 张（auto 必须给 ids）；manual 无 ids 时兼容「从头弃」
{"op":"pay","ids":[1]}                             // [T] 代償支付: 目标未行动角色原地旋转 90°(r=1), 不离场
{"op":"wakeup","ids":[1]}                          // 唤醒: 场上已行动角色原地立回(r:1 -> 0); 记录 wakeup[seat]

// —— 宣言区（v2.4 新增，docs/17）——
{"op":"declAdd","id":1}                            // 在自己 field/trash 的本体旁建幻影(g=1, ref=本体id); 连锁号 dq 现算
{"op":"declCost","seq":1,"ids":[2,3]}              // 为 seq 号宣言支付费用: 从自己手牌取卡进 decl
{"op":"declPay","seq":1}                           // 支付完成: 费用卡 -> 墓地, 幻影保留并标 pd=1
{"op":"declClear","seq":1}                         // 宣言失败/无效化: 幻影删除, 残留费用卡 -> 墓地(已付不退)

// —— 连锁 / 自动结算（v4.0 新增，docs/28）——
{"op":"declare","ids":[5],"slot?":"G","host?":3,"costIds?":[2,3],"tapIds?":[7],"ability?":{"i":8,"n":0}}
                                                   // 宣言: 卡从手牌 -> 宣言区(dq=seq), 按 layer 算 dst; window='response', 优先权交对手
                                                   // costIds = 同一次请求里支付的手牌费用卡（规则 1197：宣言处理时直接进墓地）；tapIds = [T]
                                                   // ability = 无卡能力宣言（declare 与 respond 都支持）
{"op":"payCost","seq":1,"ids":[2,3]}               // 旧两步兼容：auto 下费用卡直接进墓地；manual 下仍进宣言区(同 dq, pd=1)
{"op":"pass"}                                      // 放弃对应: 非链主 pass -> 立刻 window='resolve'、优先权归链主; 链主 pass -> 优先权交对手
{"op":"respond","ids":[6],"slot?":"G","host?":4,"costIds?":[2,3],"ability?":{"i":8,"n":0}}
                                                   // 对应: 追加到链尾(seq 续接), 卡进宣言区; 不能对应自己那条(判 items 末尾); passes 重置
{"op":"resolve"}                                   // 结算 seq 最大的一条: ① 按 dst 送卡(复用 move 的破弃/6格满/站位限制) ② 执行 ast ③ 日志 ④ 移条目; 空链置 null
{"op":"battlePrio","ids":[7]}                      // 声明本场战斗的「優先」情報（规则 1888/1892/1912；不从卡面自由文本解析）
{"op":"battleDamage","via":"shield|deck","times":1} // 守方逐点处理 pendingDmg（规则 2338：用盾 or 破弃牌库）
{"op":"setMode","mode":"auto|manual"}              // 房间规则模式：auto = 服务端守门（阶段/宣言权、费用原子化、搬运收敛）
{"op":"surrender"}                                 // 认输并结束本局：over={loser:seat,reason:'surrender'} + 日志；对局已结束时被拒；restart/init 清 over

// —— docs/45 S1 特殊能力自动化（玩家选目标 → 服务端执行，AGENTS §0 不猜）——
{"op":"selectTarget","ids":[1]}                    // 服务端挂起 selection 后，唯一合法回答者回传所选卡实例；校验通过才执行 ctx 并清 selection

// —— v4.0 第四/五/六期（战斗 / 基本能力 / 予約 / 回復 / マリガン）——
{"op":"shieldAdd","n?":1}                          // シールド区加卡（规则 2329-2404）
{"op":"damage","n":2}                              // 造成伤害；有盾时可按玩家选择用盾代受（仍算受到 1 点）
{"op":"down","ids":[1]}                            // ダウン标记（≠破弃，规则 2654-2656）
{"op":"attack","ids":[1]}                          // 攻击宣言 → battle{ph:'defend'}
{"op":"defend","ids":[2]}                          // 指定防御者（ids 为空 = 不指定，只打牌库）
{"op":"battlePass"}                                // 战斗中表态
{"op":"battleResolve"}                             // 战斗结果结算（双方判定 → ダウン兑现）
{"op":"ability","ids":[1,2],"name?":"ステップ"}     // 统一的基本能力入口（按能力名分发；非 A 档一律降级提示原文）
{"op":"reserve","kind":"count","n":1}              // 予約六类判定（docs/36 p10）
{"op":"recover","ids":[3]}                         // 回復：墓地 → 牌库**最底**（规则 2459-2471）
{"op":"mulligan"}                                  // マリガン 引き直し：手牌全部回卡组→洗牌→抽回同数；
                                                   // 每人仅 1 次；只在开局（turn.no===1）且未动过牌时可用（规则 934-935）
{"op":"modify","ids":[1],"ap":2,"dp":-1}           // 能力值修正（规则 0910 / 406）：**只存修正值**（卡上 `md`），
                                                   // 原始 `ap` 永不改；判定用「原始 + md + サポート」，伤害仍取原始值

// —— 2026-12-24 裁决（docs/46 §3.4）：回合开始的重置确认 ——
{"op":"wakeupAll"}                                 // 全部重置：把己方场上 r=1 的角色**逐张**立回（逐张过规则 997 名单）→ 进 main
{"op":"wakeupSkip"}                                // 部分重置：pending.type 改 'partial'，**不改任何 r**、不进 main（玩家自己选哪些不重置）
{"op":"wakeupDone"}                                // 重置完毕：只进 main、**不改任何 r**；两种 pending.type 都接受（= 直接跳过重置）

// —— 2026-12-27 S2a（T-039 / docs/46 §7.3）：实例级能力获得/丧失 与 禁止标记 ——
{"op":"grantAbility","seat":"1","ids":[12],"mode":"grant","kind":"basic","name":"アグレッシブ","dur":"turn","raw":""}
//   mode=grant|lose · kind=basic|special|allBasic|allSpecial · dur=turn|perm · raw **只存不执行**
{"op":"forbidEffect","seat":"2","ids":[7],"flag":"noBattle","dur":"turn"}
//   flag 白名单 noBattle|noTargetOpp|noWakeup|noMove（noMove 已接 auto 模式 move 场内换格读口）
```

> `grantAbility`/`forbidEffect` 写卡实例字段 `gr[]` / `fb[]`（空则 unset 键）；`hideCard()` 剥离；
> `dur=turn` 在 `turnPass` 的 turn_end 诱发之后清除；离场清键；4 个读口 = `hasAggressive()` /
> `battleAttackCheck`·`battleDefendCheck`（noBattle）/ `abilityTargetSelection`·`selectionPrecheck`（noTargetOpp）/
> `wakeup`·`wakeupAll`（noWakeup）。字段白名单校验在 `grantForbidPrecheck()`（压快照前，非法不改 state）。

> 三个重置 op 都要求 `turn.pending` 存在且 `pending.seat` 是自己；否则拒绝并给出明确文案。
> `turn.pending` = `{type:'wakeup'|'partial', seat:'1'|'2', ts:<毫秒>}`，无待决策时为 `null`。
> ⚠️ `pending` 存在时 `phaseNext`（start→main）被拒；`turn.pending` 进 undo 快照（键 `tn`）随撤销回滚。
> 详见 `docs/46 §3.4`。

**分组计数**：基础 12 + v0.3 扩展 6 + 回合/阶段 7 + 宣言区 4 + 连锁 5 = 34；
战斗/基本能力/予約/回復/マリガン/能力值修正 12 + battlePrio·battleDamage·setMode 3 + selectTarget 1 + 重置确认 3 + S2a 能力标记 2 = **55**。
自动结算关闭时走的是前 29 个（旧手动桌面路径），两条路不交叉。

### undo 语义（重要，v0.3 修订）
`hist[$seat]` 每条存 `{z:zones快照, rv:revealed快照, tk:tokensUi快照, s1:opSeq1, s2:opSeq2}`。
房间级 `opSeq = {'1':0,'2':0}` 在每个**非 undo** op 前递增。undo 弹栈顶后比对 opSeq：
若任一座位序号变化（即快照之后有过任何操作），**压回快照并拒绝**，log「期间有其他操作，无法撤销」。
因此：自己连续 undo 放行；中间有对手操作则拒绝；自己 move 给对手再 undo 仍正确全量恢复。
栈上限 20 条。

### 待实现 ops（见 04-modules M2）
`attach`、`revealRandom`、`stack` 指向 stack 子卡（当前 `onto` 只查顶层卡）。
（2026-11-07 复核：这三个在 `server/api.php` 的 `applyOps` switch 里**仍无对应 case**，结论未变。）

## 5. 前端渲染要点

- 桌面 1600×900 逻辑坐标，CSS transform scale 适配窗口
- 区域布局常量 `ZR`（v1.0 起严格点对称：1P 的 deck/trash/exile 在**格子右边**，
  2P 的是它们关于桌心 (800,450) 的点对称，即在**格子左边** —— 各自视角下都在右手边）
- 拖拽：pointerdown 捕获 → ghost 跟随 → pointerup 计算落点区域 → 发 op
- 右键菜单：基础桌面动作集 + 扩展项
- 轮询节流：桌面视图 **700ms**（早期文档写 1.6s 已过时）；构筑器无轮询

## 6. 前端消费约定（v0.4 实证修正，勿回退）

以下三条是 v0.4 开发时经 curl 实测确认的**服务端真实行为**，改前端时必须遵守：

1. **`act` 参数必须走 query，不能放 body**
   服务端只读 `$_GET['act']`（api.php:395）。把 `act` 放进 POST body 会返回 `{"ok":false,"err":"unknown act"}`。
   → 正确：`POST /server/api.php?act=op` + body `{room,token,ops}`。
2. **成功响应用「无 `err`」判定，不要用 `!j.ok`**
   `act=op` 与 `act=state` 的成功响应是**裸 state，没有 `ok` 字段**（只有 `create/join/list` 返回 `ok:true`）。
   用 `!j.ok` 会让每个 op 弹 `undefined`、pollState 永不赋值 → **桌面永不渲染**。
   → 正确：`if (j.err) { 报错 } else { 成功 }`；`same:true` 分支优先返回。
3. **私密区 vs 公开区**（`server/api.php` `PRIVATE_ZONES = ['deck','hand']`，v1.0 起已移除 `side`）
   - 私密（对手/观战者 `c=null`）：`deck` `hand`
   - 公开（`c` 可见，符合 Lycee 规则）：`field`（盖伏除外）、`trash`、`exile`、`tapped`
   - 例外：盖伏卡（`f=false`）即便在公开区也置 `c=null`，其 `m`/`stack` 一并 strip
   - `reveal` 有效期内目标卡对所有人可见，`expiresRev` 过后自动重新隐藏
   - 观战者（第三人加入即观战）能看到场上正面卡，这是**正确的**，不要误当缺陷
