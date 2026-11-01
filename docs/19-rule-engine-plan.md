# 19 · 规则引擎（v3.0 契约）

> 状态：**契约冻结，派工中** — 本文先于代码
> 规则依据：`rule/lycee_verture_rule_text_all.txt`（行号为原文行号）
> 前序：docs/11 §2 S2 只做了「无差别三种关系高亮」，本轮的引擎把几何判定提升为**可复用纯函数内核**，并接入卡面效果文本做**按卡解释**

---

## 1. 定性：这是「解释器」，不是「裁判」

原版 LYCEE 是纯手动虚拟桌面，没有规则引擎。本项目的引擎必须守住三条：

1. **只读**：引擎**不写** state、**不发** op、**不改**服务端。本轮 `server/` 零改动（e2e 221 条基线因此不受影响）。
2. **软辅助**：校验结果分 `ok / warn / block`，`block` 也只做提示，玩家仍可强行操作（原版就是人裁定）。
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
| `dir.*` 方向 | 见 2.4 | 675-687 | 0..4 |

`order` 必须限同 `seat`：原文四行分别是「相手DF / 相手AF / 自分AF / 自分DF」，一行三格同属一方。

### 2.4 八个方向（675-687）

设自身 `(rr0, rxc0)`，方向集是**射线**（不是 1 格）：

```
front  : (rr0-k, rxc0)     k≥1        back : (rr0+k, rxc0)     k≥1
left   : (rr0, rxc0-k)     k≥1        right: (rr0, rxc0+k)     k≥1
fl     : (rr0-k, rxc0-k)              fr   : (rr0-k, rxc0+k)
bl     : (rr0+k, rxc0-k)              br   : (rr0+k, rxc0+k)
```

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
| Ｋの前方はＢＥＨ | 686 | `front(K) = B,E,H` | K=(rr3,rxc1) → k=1..3 → (rr2,1)=H, (rr1,1)=E, (rr0,1)=B ✓ |
| Ｊの右方はＫＬ | 686 | `right(J) = K,L` | J=(rr3,rxc0) → (rr3,1)=K, (rr3,2)=L ✓ |
| Ｉの左前方はＥＡ | 686 | `fl(I) = E,A` | I=(rr2,rxc2) → (rr1,1)=E, (rr0,0)=A ✓ |
| Ｉの左後方はＫ | 686 | `bl(I) = K` | I=(rr2,rxc2) → (rr3,1)=K, (rr4,0) 越界 ✓ |
| Ｅに隣接したマスはＢＤＦＨ | 687 | `adj(E) = B,D,F,H` | E=(rr1,rxc1) → 上(rr0,1)=B 下(rr2,1)=H 左(rr1,0)=D 右(rr1,2)=F ✓ |
| ＡＣＧＩは隣接しない | 687 | 不含对角 | 上表已排除 ✓ |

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

scrOf(seat, slot)                // -> {x,y,rr,rxc} | null   （rr/rxc 需 me 才定，见下）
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
| `order` | `/オーダー(?!ステップ\|チェンジ)/` 或 `/同オーダー/` | **`オーダー` 1034 张里绝大多数是「オーダーステップ」能力名，真・同オーダー只有 51 张。不排除 `ステップ/チェンジ` 会把 1034 张全误判为「关心同オーダー」** |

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
- `hidden`（盖伏）的卡仍然占格、仍然计数，但 `char` 为 null（前端看不到身份）→ 需要 `char` 的校验返回 `warn: '盖伏，无法判定'`。
- `me === 's'`（观战）时正常构建，`ok` 由 `state.zones` 是否存在决定。

### 3.4 `web/engine/validate.js` → `LyceeEngine.validate`（校验，全部返回同一形状）

```js
// 统一返回：{ ok:bool, level:'ok'|'warn'|'block', reasons:[{code,msg,rule}] }
//   level 只是建议强度；block 也不阻断（见 §1）。
//   msg 用中文，rule 是规则行号字符串，如 '规则 519-522'。

canPlace(snap, key, layer)   // 往某格放一张 layer
                             //   角色：该格已有 char -> block（0310 上限：角色 1 张）
                             //   道具：已有道具 >= 1 -> block（0240 519-522：道具上限 1/角色）
                             //   场地：已有 area -> block（0250 596：场地卡 1 张）
                             //   道具但该格无角色 -> warn（0240 道具必须给角色）
canAct(snap, key)            // 该格角色能否行动（r===1 已行动 -> block，1289）
canT(snap, key)              // [T] 支付候选（1282-1296）
                             //   角色不存在 -> block；r===1 -> block（1289 已行动不能被指定）
                             //   正常 -> ok
explainRelations(geom, me, seat, slot)  // -> { lines:[string] }  给人看的几何说明，带行号
```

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
| G-01~G-06 | §2.5 的五条原文 NOTES 反验 + 对角排除 |
| G-07 | 12 格 × `sameCol` 全部 4 格、`sameOrder` 全部 3 格、互逆性（A∈adj(B) ⇒ B∈adj(A)） |
| G-08 | `toRR`/`fromRR` 双射：12 格往返恒等 |
| G-09 | 两座位视角一致性：`relations('1',...)` 与 `relations('2',...)` 描述同一物理关系（对同一对格子，互为 adj 与否结果相同） |
| E-01 | 9728 张卡全量 `effects.parse()` 不抛错、返回结构完整 |
| E-02 | `CH-2199`（オーダーステップ）的 `rels.order === false`；真 · 同オーダー卡（如 `CH-3229` 需要复核）为 true |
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
