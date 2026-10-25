# 03 · 架构、同步协议与状态模型

## 1. 总体架构

```
┌─ 浏览器 (web/) ────────────────┐      ┌─ PHP (server/api.php) ─┐
│ app.js 单页三视图:              │      │ 纯函数式状态机:         │
│  Lobby   大厅/房间列表          │ HTTP │  loadRoom(json+文件锁)  │
│  Builder 构筑器(大厅+对局复用)  │─────▶│  applyOps(纯函数)       │
│  Table   1600x900 逻辑桌面      │ 轮询  │  sanitize(视角过滤)     │
│ 每 1.6s GET state?rev=N 增量    │◀─────│  saveRoom(json原子写)   │
└────────────────────────────────┘      └─── server/rooms/*.json ──┘
```

- 无数据库、无长连接：房间 = 一个 JSON 文件 + flock。重启 PHP 即清档。
- 双端渲染同一份状态快照，服务端不做规则判定（与原版一致，规则辅助层是纯前端）。

## 2. 房间状态模型（api.php 内部结构）

```jsonc
{
  "id": "ABCD", "name": "...", "pass": "hash?", "rev": 42,
  "players": { "1": {"name":"Alice","token":"..."}, "2": {...}, "spec": [...] },
  "janken": {"1": 1, "2": 3},          // 1石2剪3布, 双方出手后裁决 first
  "first": "1",
  "zones": {                            // 每个座位 6 区
    "1": {
      "deck":  [ {"i":1,"c":"CH-0003","f":false} ],   // i=实例id f=faceup
      "hand":  [ {"i":2,"c":"CH-0004","f":true} ],
      "field": [ {"i":3,"c":"EV-001","f":true,"x":300,"y":200,"r":90} ],
      "trash": [], "exile": [], "side": []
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
  {"op":"move","ids":[1],"zone":"field","x":300,"y":200,"dstSeat":"2"},
  {"op":"flip","ids":[1]}, {"op":"rotate","ids":[1]},
  {"op":"shuffle"},                                // 仅洗自己区
  {"op":"see","n":2,"from":"top"},                 // 看顶, 结果走 secret.see
  {"op":"janken","choice":1},
  {"op":"token","text":"伤害2","x":400,"y":300}
]}
```
响应 = 操作者视角的完整 state（rev 递增）。其他玩家靠 `?act=state&rev=N` 轮询；
rev 相同返回 `{same:true}` 空荷，省流量。

### 待实现 ops（见 04-modules M2）
`stack`（场上一卡叠一卡）、`attach`、`reveal`（翻开给所有人看）、`revealRandom`、
`roll`（骰子）、`coin`、`marker`（卡上计数标记）、`undo`（快照栈）。

## 5. 前端渲染要点

- 桌面 1600×900 逻辑坐标，CSS transform scale 适配窗口
- 区域布局常量 `ZR`（P2 上半 / P1 下半，deck/trash/exile/side 右列，hand 右下）
- 拖拽：pointerdown 捕获 → ghost 跟随 → pointerup 计算落点区域 → 发 op
- 右键菜单：完全复刻原版动作集 + 扩展项
- 轮询节流：桌面视图 1.6s；构筑器无轮询
