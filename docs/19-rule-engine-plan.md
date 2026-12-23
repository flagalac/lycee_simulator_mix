# 19 · 规则引擎（v3.0 契约）

> 状态：**契约冻结，派工中** — 本文先于代码
> 规则依据：`rule/lycee_verture_rule_text_all.txt`（行号为原文行号）
> 前序：docs/11 §2 S2 只做了「无差别三种关系高亮」，本轮的引擎把几何判定提升为**可复用纯函数内核**，并接入卡面效果文本做**按卡解释**

---

## 1. 定性：这是「解释器」，不是「裁判」

v3.0 规则引擎定位为只读解释器（v4.0 起由服务端承担自动结算）。本引擎必须守住三条：

1. **只读**：引擎**不写** state、**不发** op、**不改**服务端。本轮 `server/` 零改动（e2e 221 条基线因此不受影响）。
2. **软辅助**：校验结果分 `ok / warn / block`，`block` 也只做提示，玩家仍可强行操作（纯手动模式下由玩家裁定）。
3. **可解释**：每条结论必须带规则行号或卡面原文片段，否则玩家无法自查 → 宁可不显示。

---

## 2. 核心设计：统一坐标系（本轮唯一的地基，先验算再写码）

### 2.1 为什么必须统一

现有 `rules.js` 的 `slotsRelated()` 是**手拼字符串**得出的（`mine(1-row,col)` + `theirs(0,col)` + `theirs(1,col)`），
三种关系三套拼法，「方向」（684-687 的 8 个方向）根本没法表达。手拼还会随布局调整漂移。

### 2.2 定义

对任意格位 `(seat, slot)`，`slot ∈ {G,H,I,J,K,L}`，`seat ∈ {1,2}`，取持有者坐标：

```
col = SLOT_POS[slot][0]        // 0=左 1=中 2=右
row = SLOT_POS[slot][1]        // 0=AF(前卫) 1=DF(后卫)
```

转**观察者相对坐标**（观察者 `me`）：

```
x   = (seat === me) ? col : (2 - col)      // 屏幕列 0..2，同时就是 me 视角的左/中/右
y   = (seat === me) ? row : (1 - row)      // 屏幕 4 行中「本半场」内的行，0=AF 1=DF
rr  = (seat === me) ? (2 + y) : y           // 相对行 0..3：0=最远(敌DF) 1=敌AF 2=我AF 3=我DF
rxc = x                                     // 相对列 0..2
```

`rr` 与 `rxc` 与 `me` **无关地回到同一个物理场**：
`rr=0,1,2,3` 恒对应屏幕自上而下 4 行，`rxc=0,1,2` 恒对应 me 视角的左中右。

> ⚠️ `rr` 的镜像方向与 `slotRect()` 的 `rowS` **同源**：`seat!==me` 时 `y = 1-row`，
> 这与 `slotRect` 的 `rowS = seat==='1' ? row : (1-row)` 完全一致（角色镜像轴相同）。
> 别在这里另造一套，否则高亮和卡片位置会错开一格 —— 那是最难查的一类 bug。

### 2.3 四种关系的定义（全部落在 rr/rxc 上）

| 关系 | 定义 | 规则行 | 结果格数 |
|---|---|---|---|
| `col` 同列 | `rxc` 相同，`rr` 任意 | 640-658「ＡＤＧＪ，ＢＥＨＫ，ＣＦＩＬ はそれぞれ同列」 | 4（含自己） |
| `order` 同オーダー | `rr` 相同 **且 `seat` 相同** | 660-673「ＡＢＣ，ＤＥＦ，ＧＨＩ，ＪＫＬ」 | 3（含自己） |
| `adj` 隣接 | 曼哈顿距离 = 1 | 684-687「前後左右１マス」 | 2..4 |
| `dir.*` 方向 | 见 2.4 | **675-682** | 0..4 |

`order` 必须限同 `seat`：原文四行分别是「相手DF / 相手AF / 自分AF / 自分DF」，一行三格同属一方。

### 2.4 八个方向（675-682）

设自身 `(rr0, rxc0)`，方向集是**射线**（不是 1 格），且**不含自身**（678「この場合、そのフィールドは含みません」）：

```
front  : (rr0-k, rxc0)     k≥1        back : (rr0+k, rxc0)     k≥1
left   : (rr0, rxc0-k)     k≥1        right: (rr0, rxc0+k)     k≥1
fl     : (rr0-k, rxc0-k)   k≥1        fr   : (rr0-k, rxc0+k)   k≥1
bl     : (rr0+k, rxc0-k)   k≥1        br   : (rr0+k, rxc0+k)   k≥1
```

**排序口径（v3.0.1 裁决）**：所有方向数组一律**按距离升序（近 → 远）**。
原文 682 行的列举顺序是「读法顺序」不是规范 —— `Ｋの前方はＢＥＨ`（远→近）与 `Ｉの左前方はＥＡ`（近→远）
在同一行里自相矛盾，说明作者是随手读的。**以距离升序为唯一规范**，测试断言集合语义 + 顺序语义两条都要过。

### 2.5 用原文四条 NOTES 反验（**这四条必须全部通过才能开工**）

配置例Ｂ（`594-618`）：

```
　　　　rxc0   rxc1   rxc2
rr0 Ａ    Ｂ    Ｃ      相手DF
rr1 Ｄ    Ｅ    Ｆ      相手AF
rr2 Ｇ    Ｈ    Ｉ      自分AF
rr3 Ｊ    Ｋ    Ｌ      自分DF
```

| 原文 | 行 | 期望 | 验算 |
|---|---|---|---|
| Ｋの前方はＢＥＨ | **682** | `front(K) = {B,E,H}`，近→远 `[H,E,B]` | K=(rr3,rxc1) → k=1..3 → (rr2,1)=H, (rr1,1)=E, (rr0,1)=B ✓ |
| Ｊの右方はＫＬ | **682** | `right(J) = [K,L]` | J=(rr3,rxc0) → (rr3,1)=K, (rr3,2)=L ✓ |
| Ｉの左前方はＥＡ | **682** | `fl(I) = [E,A]` | I=(rr2,rxc2) → (rr1,1)=E, (rr0,0)=A ✓ |
| Ｉの左後方はＫ | **682** | `bl(I) = [K]` | I=(rr2,rxc2) → (rr3,1)=K, (rr4,0) 越界 ✓ |
| Ｅに隣接したマスはＢＤＦＨ | **687** | `adj(E) = {B,D,F,H}` | E=(rr1,rxc1) → 上(rr0,1)=B 下(rr2,1)=H 左(rr1,0)=D 右(rr1,2)=F ✓ |
| ＡＣＧＩは隣接しない | **687** | 不含对角 | 上表已排除 ✓ |

> 这五条 = `tools/engine_check.js` 的 G-01 ~ G-06。**六条不过，后面全部不用跑。**

---

## 3. 四个模块的接口契约

### 3.0 通用：UMD 尾巴（否则 Node 测试 require 不到）

每个 `web/engine/*.js` 一律用这个形状，**不引 `<script type="module">`**（项目无构建链，且 Node 要能 require）：

```js
(function (g) {
  'use strict';
  var api = (function () {
    // ... 实现 ...
    return { /* 导出 */ };
  })();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { (g.LyceeEngine = g.LyceeEngine || {}).geom = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this);
```

命名空间：`geom` / `effects` / `snapshot` / `validate` 四个键，挂 `window.LyceeEngine`。
`index.html` 在 `rules.js` **之前**按 `geom → effects → snapshot → validate → rules` 顺序引入（普通 `<script>`，非 module）。

### 3.1 `web/engine/geom.js` → `LyceeEngine.geom`（纯几何，零 state 依赖）

```js
SLOTS = ['G','H','I','J','K','L']
SLOT_POS = { G:[0,0], H:[1,0], I:[2,0], J:[0,1], K:[1,1], L:[2,1] }   // [col,row]
SLOT_LABEL = { G:'前·左', ... }                                        // 与 app.js 同文案

foe(seat)                        // '1'->'2' '2'->'1' 其它(如 's') -> null

scrOf(seat, slot)                // -> {x,y} | null   固定屏幕系（等价 me='1' 的读法）：
                                 //   x = colS, y = rowS —— 与 app.js slotRect() 的镜像轴**同源**。
                                 //   ⚠️ 契约要求的是 {x,y}；实现可以额外附带 rr/rxc 作为 x/y 的别名，
                                 //   但**调用方只许读 x/y**，且不得据此认为 scrOf 带观察者（它没有 me 参数）。
                                 //   rr/rxc 永远走 toRR(me,...)。
                                 //   用途只有一个：把格位映射到规则原文配置例Ｂ 的 Ａ..Ｌ 字母。
                                 //   取字母必须走它，不能用 toRR(me,...) —— 配置例Ｂ 的字母钉在物理桌面上，
                                 //   按 me 视角取字母会让 me='2' 时整套字母表镜像错位。
relOf(me, seat, slot)            // -> {rr, rxc, seat, slot} | null   相对 me 的坐标
key(seat, slot)                  // -> `${seat}|${slot}`
parseKey(k)                      // -> {seat, slot} | null

// 相对 me 的 rr/rxc 两两互转：任意 (seat,slot) -> (rr,rxc) -> (seat,slot)
toRR(me, seat, slot)             // -> {rr,rxc} | null
fromRR(me, rr, rxc)              // -> {seat,slot} | null   （越界 / 非我方非敌方 -> null）
                                 //   ⚠️ 4 行恒有归属：rr 0,1 属敌方；rr 2,3 属我方。
                                 //      rxc 是 me 视角列，反推对方格位要 2-rxc。

// 主力查询
sameCol(me, seat, slot)          // -> [{seat,slot}×4]，含自己，按 rr 升序
sameOrder(me, seat, slot)        // -> [{seat,slot}×3]，含自己，按 rxc 升序
neighbors(me, seat, slot)        // -> [{seat,slot}]  曼哈顿距离 1
directions(me, seat, slot)       // -> {front,back,left,right,fl,fr,bl,br}  每项 [{seat,slot}]，按距离升序
relations(me, seat, slot)        // -> {self, col, order, adj, dir}  上面四者的合集（col/order/adj 均含自己）
                                 //   排序：col 按 rr 升序、order 按 rxc 升序、adj 按 (rr,rxc) 升序、
                                 //   dir.* 按距离升序。别各自自定顺序 —— 测试会逐条断言。
```

**全部函数必须纯、无 DOM、无 state**，可被 Node 直接跑。

### 3.2 `web/engine/effects.js` → `LyceeEngine.effects`（卡面文本解析，纯字符串）

输入是 `cards.json` 的**单个卡对象** `{n,t,a,jp,cost,ex,ap,dp,sp,eff,orig,ill,qa,k}`，`eff` 是效果全文。

```js
parse(card)                  // -> {
                             //   cid: card.__cid || null,     // 由调用方补
                             //   type: 'CH'|'EV'|'AR'|'IT'|'?',
                             //   text: eff 原文（无 eff -> ''）,
                             //   needsT:      /\[T\]/ 命中,               // 750 张
                             //   needsDeclare:/宣言/ 命中,                 // 1374 张
                             //   costIcons:   card.cost 副本（属性图标，不是 [T]）,
                             //   rels: { col, adj, order },   // 该卡效果**关心**的关系
                             //   keys: [ ... ],               // 命中的关键词 tag，见下
                             //   once: { turn: bool, game: bool },  // 1ターンに1回 / 1ゲームに1回
                             //   posSpecs: [ ... ]            // [○－○／○－○] 原始片段
                             // }

relationsOf(card)            // -> {col,adj,order}   parse 的 rels 单项取用
```

**`rels` 判定细则（这是最容易写错的一处）**：

| 字段 | 正则 | 陷阱 |
|---|---|---|
| `col` | `/同列/` | 无（698 张） |
| `adj` | `/隣接/` | 无（377 张） |
| `order` | **只用 `/同オーダー/`**（51 张） | 负向断言 `/オーダー(?!ステップ\|チェンジ)/` **实测 88 张，不能用**：多出的 37 张是 `オーダー１つ`（指战场区域，如 EV-0128「オーダー１つのキャラ全てにＡＰ－１」）、`チームオーダー`、`トリコロールオーダー`、以及带中点的 `オーダー・ステップ`（CH-0485，负向断言漏网）。`同じオーダー` / `同一オーダー` 实测 0 张，无需扩展 |

`keys` 的 tag 集合（固定，不许自创）：`acted`（行動済み）、`unacted`（未行動）、`empty`（空き）、`turnEnd`（ターン終了時）、`damage`（ダメージ）、`draw`（ドロー）、`remove`（取り除く）、`discard`（破棄）。

`parse()` 对**任何**输入不得抛异常（`null` / `{}` / 非字符串 `eff` 一律返回安全默认值）。9728 张卡必须全量跑通。

### 3.3 `web/engine/snapshot.js` → `LyceeEngine.snapshot`（state → 格位视图）

```js
build(state, me)             // -> {
                             //   me, foe,
                             //   cells: { '1|G': Cell, ..., '2|L': Cell },   // 恒 12 项，空格也在
                             //   ok: bool            // state 结构不可用 -> false，cells 仍给 12 个空壳
                             // }

Cell = {
  seat, slot, rr, rxc,
  char:  obj|null,           // layer==='char' 或 layer 缺失（旧数据按角色）
  items: [obj],              // layer==='item'
  area:  obj|null,           // layer==='area'
  others:[obj],              // layer==='other'
  all:   [obj],
  empty: bool,               // all.length === 0
  acted: bool,               // char && char.r === 1   ← 行動済み（0229 499-506）
  hasT:  bool                // 与 acted 同义，别名，别在别处再判一次
}
```

取数规则：
- 只从 `state.zones[seat].field` 取。`deck/hand/side/decl/tapped` **不占格位**。
- **盖伏的真实字段是 `f`（boolean）—— v3.0 写成 `hidden` 是错的，v3.0.1 已纠正。**
  卡片模型是 `{i, c, f, r, layer, slot}`：`f === false` = 背面/盖伏。
  `server/api.php:935` 的 `flip` 就是 `$c['f'] = !$c['f']`；`hideCard()` 只把 `c` 置 null，
  `f / layer / slot / r` 全部保留。自已看自己的盖伏卡是 `f:false` 且 `c` 有值；看对手的是 `f:false` 且 `c:null`。
  判据统一为 **`isHidden = (card.f === false)`**（不要只判 `c == null` —— 自己的盖伏卡 `c` 还在）。
  盖伏格 `char` 为 null（看不到身份）→ `canAct` / `canT` 返回 `level:'warn'` + `msg:'盖伏，无法判定'` + `ok:true`，
  但它**仍然占格、仍然计数**（否则能往盖伏角色身上再放一张角色）。
  ⚠️ **`acted` 对盖伏格恒为 `false`** —— 盖伏角色的行动状态对观察者不可见。UI 需要时自己扫 `all[]` 里的 `r`。校验函数按 `charObj()` 回退扫 `all[]` 实现占位判定。
- `me === 's'`（观战）时正常构建，`ok` 由 `state.zones` 是否存在决定。

### 3.4 `web/engine/validate.js` → `LyceeEngine.validate`（校验，全部返回同一形状）

```js
// 统一返回：{ ok:bool, level:'ok'|'warn'|'block', reasons:[{code,msg,rule}] }
//   level 只是建议强度；block 也不阻断（见 §1）。
//   msg 用中文，rule 是规则行号字符串，如 '规则 519-522'。
//   ⚠️ ok 的唯一判据 = (level !== 'block')（v3.0.1 裁决）。warn 一律 ok:true ——
//      「规则上允许，但值得提醒你一句」。禁止在调用点各写各的：曾出现
//      canPlace(item→无角色) 给 ok:false+warn、canAct(盖伏) 给 ok:true+warn，
//      同一个字段两种含义，调用方无法统一处理。实现上由 res() 内部按 level 反推。

canPlace(snap, key, layer)   // 往某格放一张 layer
                             //   角色：该格已有 char -> block（0310 上限：角色 1 张）
                             //   道具：已有道具 >= 1 -> block（0240 519-522：道具上限 1/角色）
                             //   场地：已有 area -> block（0250 596：场地卡 1 张）
                             //   道具但该格无角色 -> warn + ok:true（0240 道具必须给角色）
canAct(snap, key)            // 该格角色能否行动（r===1 已行动 -> block，1289）；盖伏 -> warn + ok:true
canT(snap, key)              // [T] 支付候选（1282-1296）
                             //   角色不存在 -> block；r===1 -> block（1289 已行动不能被指定）
                             //   正常 -> ok
explainRelations(geom, me, seat, slot)  // -> { lines:[string] }  给人看的几何说明，带行号
```

> 共 **4 个**导出函数（v3.0 原文误写「五个」）。

`explainRelations` 输出示例（供 `rules.js` 直接用）：

```
同列（规则 640-658）：B E H K
同オーダー（规则 660-673）：G H I
隣接（规则 684-687）：B D F H
```

---

## 4. 文件域划分（并行前必须互斥）

| 波次 | 代理 | 独占文件域 | 任务 |
|---|---|---|---|
| W1 | **P1** | `web/engine/geom.js`、`web/engine/snapshot.js`、`web/engine/validate.js` | 三件套（内部强耦合，同一人写保一致） |
| W1 | **P2** | `web/engine/effects.js` | 卡面解析 |
| W1 | **P3** | `tools/engine_check.js` | 纯 Node 测试（按本契约写，跑实现时才验） |
| W2 | **P4** | `web/rules.js`、`web/style.css`、`web/index.html` | 接线（`<script>` 顺序 + 按卡解释高亮） |
| W3 | **P5** | **只读** | 挑错打回 |

**冲突红线**：`web/app.js` 本轮**谁都不许动**。P4 若发现必须改 app.js，写进回报，由主控裁决。

### P4 接线要求（增量，不是重写）

1. `index.html` 在 `rules.js` 之前插入 4 个 `<script src="engine/*.js">`（普通 script，顺序 geom→effects→snapshot→validate）。
2. `rules.js` 的 `slotsRelated()` 改成 `LyceeEngine.geom.relations()` 的薄封装，**保持现有返回形状** `{order:[],adj:[],col:[]}`，否则既有 6 处调用与 ui_flow 断言全崩。
3. 新增「按卡解释」：选中卡后取 `effects.parse(card)`：
   - `rels` 有任意 true → 只高亮命中的那几类 relation（旧行为降级为「全亮」兜底）
   - `rels` 全 false 或卡无 `eff` → 保持旧行为（三类全亮）
   - 顶栏 `#ruleRel` 旁边显示 `此卡效果关心：同列 / 隣接`（新增 `#ruleExpl`，样式自加）
4. 三类高亮 class 名 **`rel-order` / `rel-adj` / `rel-col` 严禁改名**（ui_flow 与 style.css 都依赖）。
5. 引擎缺失（`window.LyceeEngine` 未定义）时必须**静默降级**到现有逻辑，不许抛错 —— jsdom 与老缓存都可能缺文件。

---

## 5. 测试

### 5.1 `tools/engine_check.js`（新增，纯 Node，零浏览器、零服务器）

零依赖，直接 `require('../web/engine/geom.js')`。断言清单：

| 编号 | 内容 |
|---|---|
| G-01 | `front(K)` 以 me='1' 视角：集合 `{B,E,H}` **且**顺序 `[H,E,B]`（近→远，§2.4 裁决） |
| G-02 | `right(J)` = `[K,L]` |
| G-03 | `fl(I)` = `[E,A]` |
| G-04 | `bl(I)` = `[K]` |
| G-05 | `adj(E)` = 集合 `{B,D,F,H}` |
| G-06 | `adj(E)` 不含 A/C/G/I（对角排除） |
| G-07 | 12 格 × `sameCol` 恒 4 格、`sameOrder` 恒 3 格、adj 互逆（遍历 12 格，每格 `adj` 中每个邻居的 `adj` 必含自己） |
| G-08 | `toRR`/`fromRR` 双射：2 个 me × 12 格 = 24 种往返恒等 |
| G-09 | 跨视角物理不变量：`adj` / `sameOrder` / **`sameCol`** 三者在**集合层面**对 144 对格两视角判定相同（仅顺序随 rr/rxc 反序）；方向换边后互为镜像（`front↔back`、`left↔right`、`fl↔br`、`fr↔bl`）。⚠️ v3.0 原文写「`sameCol` 不是不变量」是**错的** —— 658 的「使用者基准」只决定列号的表述，不改变物理列的同一性（实测 12 格 × 两视角集合差集 = 0），实现是对的，文档已改 |
| E-01 | 9728 张卡全量 `effects.parse()` 不抛错、返回结构完整 |
| E-02 | `CH-2199`（オーダーステップ）的 `rels.order === false`；`CH-1899`（含「同列」）`rels.col === true`；`IT-0191`（含「隣接」）`rels.adj === true`；**真・同オーダー取 `CH-0202` 或 `CH-2791`**（`CH-3229` 是错的例子，它是オーダーステップ + 位置指定 `[○－○／○－○]`，`order` 应为 false） |
| E-03 | `[T]` 计数 = 750（容差 ±0，若不符说明正则漂了） |
| E-04 | `null`/`{}`/`eff:null` 输入返回安全默认值 |
| S-01~S-04 | 构造假 state：空格 / 有角色 / 有角色+道具+场地 / `r:1` 已行动，验 `cells` 12 项与 `acted` |
| V-01~V-05 | `canPlace` 四条上限 + `canT` 已行动拒绝，`reasons[].rule` 非空 |

预期：**≥ 30 条**。

### 5.2 回归基线（改完必须复跑）

- `tools/e2e_check.js` **221/221**（本轮 server 零改动，必须一条不红）
- `tools/ui_flow_check.js` **127 → ≥132**（P4 新增：engine 四脚本存在、按卡解释高亮、引擎缺失降级）
- `php -l server/api.php`（未改也跑）、全部 js `node --check`
- **两条 Must-Never-Break**：① `act` 走 query；② 成功响应判「无 `err`」

---

## 6. 本轮不做（写进 roadmap，别偷偷做）

- 卡效**自动执行**（引擎只读，不改 state）→ 需要服务端状态机，风险等级另一档
- `[○－○／○－○]` 位置记法的**语义解释**（本轮只提取原文，不解析）
- 服务端校验（保持零改动）
- 能力/`[T]` 幻影（docs/17 遗留 ⑤，独立任务）
- 规则引擎的「战斗结算」（AP/DP 比较、ダメージ）→ 需要完整战斗流程，独立立项

---

## 9. 交付记录（v3.0）

### 9.1 产出

| 文件 | 行数 | 职责 |
|---|---|---|
| `web/engine/geom.js` | 241 | 统一坐标系 + 三种关系 + 八方向（纯函数） |
| `web/engine/effects.js` | 118 | 卡面文本解析（9728 张，62ms） |
| `web/engine/snapshot.js` | ~110 | state → 12 格视图 |
| `web/engine/validate.js` | ~140 | 四条上限校验 + `[T]` + 几何说明 |
| `tools/engine_check.js` | ~590 | 42 条纯 Node 断言（零浏览器零服务器） |
| `web/rules.js` | +110 | 接线：几何薄封装 + 按卡解释 + 降级兜底 |
| `tools/shot.js` | +25 | 新增 `--ls` 注入 localStorage（否则只能以观战身份截图） |

### 9.2 走了三处弯（都是"契约写错、实现跟着错"或反之）

1. **盖伏字段是 `f` 不是 `hidden`**（审核代理抓出）。`app.js:1053` 早就写着 `c.f && c.c`，
   `server/api.php:935` 的 flip 就是 `$c['f'] = !$c['f']`。§3.3 写错导致 snapshot/validate 的盖伏分支
   是**死代码**，`canAct` 对盖伏角色返回 `ok` 而不是 `warn`。**教训：写契约时字段名必须 grep 一次源码，不能凭印象。**
2. **§2.5 的原文列举顺序不是排序规范**。`Ｋの前方はＢＥＨ`（远→近）与 `Ｉの左前方はＥＡ`（近→远）
   在同一行自相矛盾，作者是随手读的。已定死「距离升序」为唯一规范。
3. **§5.1 说「`sameCol` 不是不变量的」是我错**。实测 12 格 × 两视角集合差集 = 0，658 的「使用者基准」
   只决定列号表述、不改变物理列同一性。实现是对的。

### 9.3 审核打回的 2 个阻塞级

- **P0-A 盖伏字段**：见 9.2-1。
- **P0-B ≤1100px `#ruleExpl` 被 `#logPanel` 整块盖住**：根因是 `#logPanel` 的 `top:52px` 硬编码，
  而顶栏窄屏会折成 2-3 行。修法：CSS 变量 `--tbH` + `rules.js` 的 `syncTopbarH()` 写真实高度，
  并把 `#topbar` z-index 从 52 提到 **57**（> logPanel 56 / peekPanel 55，< modal 60）。
  **这一改顺手解决了 docs/18 遗留项 ①「`#tbMoreMenu` 被日志面板压住」** —— style.css:392-395 那段
  「已知、本轮不改」的注释已作废。

### 9.4 两层护栏（别把这两条混成一条）

- `slotsRelated()` 返回的 `col`/`order` **含自己**（4 格 / 3 格）—— 这是**几何契约**，守它的断言是 `U-E08`。
- 桌面上**点亮**的格**不含自己** —— 这是**渲染口径**（自己那格已有 `.sel` 描边），守它的断言是 `U-E06`。
- `U-E07` 钉「引擎在场 == 降级到 legacy」逐格等价；`L-U13` 按 v3.0 做精确集镜像回归。

### 9.5 验收基线（改规则引擎后必须复跑）

```
tools/engine_check.js    42/42
tools/ui_flow_check.js   137/137
tools/e2e_check.js       221/221   ← server/ 本轮零改动
php -l server/api.php
node --check web/*.js web/engine/*.js tools/*.js
```

**真实浏览器验证法**（jsdom 不排版，量不到遮挡）：
```bash
node tools/shot.js out.png http://127.0.0.1:8642/web/ \
  --ls='{"lycee_mix_session":"{\"room\":\"XXXX\",\"token\":\"...\",\"seat\":\"1\",\"pass\":\"\"}"}' \
  --js-file=setup.js --js-wait=10000 --size=1024x700
```
`--ls` 是 v3.0 新增：`Page.addScriptToEvaluateOnNewDocument` 在导航前写 localStorage 再 reload。
没有它只能以观战者身份进房，看不到选中态与 `#ruleExpl`。
⚠️ 两个坑：① 合成 `PointerEvent` 触发不了选中（`attachDrag` 的 `setPointerCapture` 对非真实指针抛
`NotFoundError`），要打选中态就往 `.cardimg` 加 `.sel` 再调 `LyceeRules.onState()`；
② setup 里**不要写长 `await`**，`awaitPromise` 会静默截断，用 `setInterval` + 足够 `--js-wait`。

### 9.6 已知遗留

- `#ruleExpl` 与 `#ruleSort` 在 ≤900px 时仍会与折行顶栏挤在一起（可见但拥挤，非遮挡）
- `explainRelations()` 只输出 3 行几何说明，未接入 `#ruleExpl` 的 tooltip
- 引擎（前端只读层）未参与「战斗结算」（AP/DP、ダメージ）—— **此项仍成立**（`docs/19 §1` 只读解释器）；
  但战斗结算自 v4.0 起由**服务端**执行（`battleStat` / `battleResolve`，`e2e S3/SP/MD` 段），
  勿与前端引擎混淆，也勿沿用「`AGENTS.md §0` 已确认不做战斗结算」的旧说法
- ~~未解析 `[○－○／○－○]` 位置指定~~ → ✅ **v3.2 `0668cbd` 起已解析**（契约 v3 结构化解析 → 2026-11-07 契约 v4 `7e7039a`：「官方记法不统一」，能出标记按卡自适应；「哪一方的场地」由 T-009 取证结案）。本行是 **v3.0 交付时的历史遗留**，保留作沿革记录
- 观战视角高亮按 `me='1'` 折算（几何集合正确，仅 `explainRelations` 的字母顺序会反）


### 9.7 页面文案不许出现规则行号（Master 2026-11-02）

**规则**：面向玩家的**一切**字符串（可见文本 / `title` / 右键菜单 / 确认弹窗）不写「规则 640-658」这类行号引用。
行号只允许出现在**代码注释**与 `docs/` 里 —— 那是给下一个改代码的人看的。

要解释一条判定，写「是什么」，不写「第几行」：

| ❌ 旧 | ✅ 新 |
|---|---|
| `同列 3 格（规则 640-658）` | `同列 3 格` |
| `横置（仅摆放方向，规则 144-145，不代表「已行动」）` | `横置（仅摆放方向，不代表「已行动」）` |
| `支付 [T]（使用代价 · 规则 1282-1296）` | `支付 [T]（使用代价）` |
| `规则 980 TP 变更即视为新回合开始` | `TP 变更即视为新回合开始` |

改动面：`web/rules.js`（`REL_RULE` 整条删除、`RULE_*` 常量去前缀、`#ruleRel` chip 去括号）、
`web/app.js`（`TAPPED_TIP`、右键菜单、两个角标 title、宣言确认）、`web/decl.js`、`web/extras.js`。

**不动的两处，别误会成漏改**：
- 源码注释里的行号（`geom.js` 通篇靠它对照原文）—— 不进 DOM。
- `validate.js` 的 `reasons[].rule` 字段 —— 目前**没有任何 UI 渲染它**，是给未来接入的机器可读依据；
  哪天要把它显示出来，必须先把行号剥掉。

**护栏 `U-E11`**：在 jsdom 里遍历 body 全部文本节点（排除 `script`/`style`）+ 全部 `[title]`，
命中 `/规则\s*[0-9０-９]/` 即红；同时断言扫到的 `[title]` 元素 > 3（防「页面上压根没有 title」的空绿）。
实测 161 个 title、命中 0；人工塞回一处「（规则 0602 步骤 7）」→ 立刻变红，确认非空绿。
