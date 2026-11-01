# 09 · 场地按格位存储 重构（v0.9 · **已实现并验收放行**，本文件转为设计档案）

> **实现状态：已完成**（2026-10-27 交付，协议层 163/163 + 点击级 UI 74/74，Step-5-Preview 独立审计**放行**）。
> 本文件现在是**设计规格与规则考古档案**：它解释「为什么这样设计」，是后续做规则引擎时的第一手资料。
> ⚠️ 实现过程中有若干处与原始提案的偏差，已就地标注「已实现」更正，请以实际代码为准。
> 目标：把 `zones.field` 从「自由 x/y 坐标数组」改为「官方 6 格位存储」，支持格内三层共存（场地 / 角色 / 道具）。
> 规则依据：`rule/lycee_verture_rule_text_all.txt`（下称"规则书"，行号为原文行号）

---

## 0. 结论先行

| 项 | 结论 |
|---|---|
| 存储模型 | `zones.field` **仍是扁平数组**，每张卡增加 `slot` / `layer` / `host` 三个字段。**不改成 `{G:{...}}` 嵌套结构** —— 理由见 §2.3 |
| 格位键 | 直接用官方字母 `G H I J K L`（= 我方视角 AF左/中/右 + DF左/中/右） |
| 镜像 | 服务端按**各自视角**存同一套字母；镜像只发生在**渲染层**（2P 的 G 画在屏幕右） |
| 卡类型来源 | 用卡号前缀 `CH/EV/IT/AR` 反推，**服务端不需要卡库** |
| 破坏规则 | 越界一律「先进墓地 + 写日志」，符合官方 `破棄` 语义 |
| 横置 | ✅ **已定：真·独立横置区**（`zones.tapped`）。代价与兜底见 §6，用 `fromSlot` 字段保证可归位 |
| 改动面 | `server/api.php`（结构性）· `web/app.js`（渲染+拖拽）· `web/rules.js`（整理功能）· `web/extras.js`（角标定位）· 两个测试脚本 |
| 迁移 | 懒迁移：`loadRoom()` 里检测 `v<2` 时按 x/y 就近分配格位，不炸现有房间 |

---

## 1. 规则依据（原文摘录 → 直接决定设计）

### 1.1 一格能放什么 —— 决定性条文

`0310` 第 698 行：

> フィールド１つには、キャラクターカード１枚と、そのキャラクターカードに与えられたカード０枚以上と、エリアカード１枚を置きます。

**译**：一个「场地格」里放 **角色卡 1 张** + **给予该角色的卡 0 张以上** + **场地卡 1 张**。

→ 三层结构确认：

| 层 | 上限 | 归属 | 关键例外 |
|---|---|---|---|
| 场地卡 AR | **1 张 / 格** | 归**格的持有者**（玩家），不归角色 | 无角色也能生效（`0250` NOTES 596 行） |
| 角色卡 CH | **1 张 / 格** | 归格的持有者 | — |
| 道具卡 IT | **1 张 / 角色** | **挂在角色身上** | 角色离场 → 全部道具破棄（`0229` 513 行） |

### 1.2 场地卡与角色卡是**平行**的，不是父子关系

`0250` NOTES 第 596 行（这是最容易做错的地方）：

> エリアカードの効果はプレイヤー自身が使用します。…**また、キャラが配置されていなくても処理可能です。**

→ **AR 卡不能存进角色的 stack**，必须与 CH 平级。这是本计划里 `layer` 字段存在的根本原因。

对比 `0240` 第 550 行（道具卡）：

> このアイテムカードが**キャラクターカードに置かれている間**、効果を処理します。

→ IT 卡必须挂在角色身上，用 `host` 指向角色实例 id。

### 1.3 越界处理：官方是「破坏」而非「拒绝」

| 场景 | 条文 | 行为 |
|---|---|---|
| 已有角色的格再上角色 | 716 / 719 行 | 新角色**不登场直接破棄**；一格出现 2 张时**后放的破棄** |
| 已有场地卡的格再贴场地卡 | 725 / 728 行 | 同上，后放的破棄 |
| 已有道具的角色再装道具 | 522 / 525 行 | 新道具**不放置直接破棄** |
| 角色移出场地 | 513 行 | 该角色身上**所有卡破棄** |
| 角色离场后的横置状态 | 500 行 | `フィールドに置かれていない間、この情報は失われます` → **重置为未行动** |

> 注：`0310` 第 713 / 722 行另有「对**已被占用**的格做移动处理时，该移动失败」的条文（被效果移动时）。手动桌面允许拖到别处，这里按"目标格已占用 → 破棄新卡"处理，把 713/722 留给未来的规则辅助层。

### 1.4 官方没有「除外区」，有「盾区」

`grep 除外` 全文无结果。官方卡片置场只有：**卡组 / 手牌 / フィールド / ゴミ箱 / シールド（2022/10/21 追記）/ 宣言状態カード置き場**。

→ 你的「除外区」是自制区（已确认保留），「盾区」暂不实现，记入 §9 后续。

---

## 2. 目标数据模型

### 2.1 屏幕布局（完全照 `0300` 配置例 B，第 629-638 行）

```
                左列        中列        右列
            ┌──────────┬──────────┬──────────┐
 2P DF  A B C│  A       │  B       │  C       │  ← 2P 的 DF（外侧）
 2P AF  D E F│  D       │  E       │  F       │  ← 2P 的 AF（朝向我方）
            ├──────────┼──────────┼──────────┤
 1P AF  G H I│  G       │  H       │  I       │  ← 1P 的 AF（朝向对方）
 1P DF  J K L│  J       │  K       │  L       │  ← 1P 的 DF（靠着自己）
            └──────────┴──────────┴──────────┘
                        ↑ 战线（AF 对 AF）
```

关键点：**AF 在中间，DF 在外侧**。原文 613-614 行 `ＧＨＩ ＡＦ / ＪＫＬ ＤＦ` + 624 行 `画面下方が手前` → 自己的 DF 是最靠近自己的一排。

### 2.2 镜像规则（点对称，`0300` 627 行）

字母是**格持有者的视角**，两个玩家都用同一套 G~L：

| 字母 | 含义（持有者视角） | 1P 屏上位置 | 2P 屏上位置 |
|---|---|---|---|
| G | 前卫·左 | 左列 | **右列** |
| H | 前卫·中 | 中列 | 中列 |
| I | 前卫·右 | 右列 | **左列** |
| J | 后卫·左 | 左列 | **右列** |
| K | 后卫·中 | 中列 | 中列 |
| L | 后卫·右 | 右列 | **左列** |

所以 P1 的 G 正对 P2 的 I（同列 A-D-G-J ↔ 对角）。验证：原文 657 行 `ＡＤＧＪ，ＢＥＨＫ，ＣＦＩＬ はそれぞれ同列` —— A 是 P2 的 L、D 是 P2 的 I，与我方 G 同列，自洽 ✓

**渲染层必须区分**：seat `'1'` 的格内子行顺序是 `[AF, DF]`（上→下），seat `'2'` 是 `[DF, AF]`。这 6 行代码就是「点对称」的全部实现。

### 2.3 单卡数据结构（扁平数组 + 三字段）

**为什么不改成 `{G:{area,char,items}}` 嵌套**：`move/flip/rotate/marker/reveal/stack/sanitize/undo` 这 8 个 op 全部靠 `foreach (ZONES as $zn) foreach (zones[$seat][$zn] as $k=>$c)` 遍历定位卡片。改成嵌套结构要重写全部 8 处 + undo 快照格式 + 迁移，风险远大于收益。扁平数组 + 字段标记能做到同样表达力，且**现有 op 一行代码都不用改**。

```jsonc
// zones['1'].field 里的三种卡
{ "i": 31, "c": "CH-0123", "f": true, "r": 0,
  "slot": "G", "layer": "char" }                    // 角色：占据 G 格的「角色层」

{ "i": 47, "c": "IT-0044", "f": true, "r": 0,
  "slot": "G", "layer": "item", "host": 31 }         // 道具：挂在角色 i=31 身上

{ "i": 52, "c": "AR-0007", "f": true, "r": 0,
  "slot": "G", "layer": "area" }                     // 场地：G 格的「场地层」，与角色无父子关系
```

字段语义：

| 字段 | 取值 | 说明 |
|---|---|---|
| `slot` | `G H I J K L` | 空 = 不在格位上（历史数据/未迁移） |
| `layer` | `char` / `area` / `item` / `other` | 由卡号前缀推导：CH→char、AR→area、IT→item、EV→other |
| `host` | 角色实例 id | 仅 `layer=item` 时有意义 |

`EV` 卡上场地 → `layer:"other"`，**不占**角色位也不占场地位（手动桌面不该拦玩家摆事件卡），仅按格位对齐显示。

---

## 3. 服务端改动清单（`server/api.php`）

### 3.1 新增常量（第 15 行附近）

```php
const ZONES = ['deck','hand','trash','exile','side','field'];      // 不改（见 §6.2 为何 tapped 不入列）
const PRIVATE_ZONES = ['deck','hand','side'];                       // 不改
const TAPPED = 'tapped';                                            // 新增：第 7 区（独立横置区）
const SLOTS = ['G','H','I','J','K','L'];                            // 新增
const ITEM_LIMIT = 1;                                               // 新增（0240 519行）
// 卡号前缀 → layer（服务端不加载卡库，卡号自带类型）
function cardLayer(string $cid): string {
    $p = strtoupper(substr($cid, 0, 2));
    if ($p === 'CH') return 'char';
    if ($p === 'AR') return 'area';
    if ($p === 'IT') return 'item';
    return 'other';   // EV 及其他
}
```

### 3.2 `move` case（第 224-251 行）—— 核心改写

当前（第 240-242 行）：
```php
if ($dst === 'field') {
    $found['x'] = (int)($op['x'] ?? 0); $found['y'] = (int)($op['y'] ?? 0);
    if (isset($op['f'])) $found['f'] = (bool)$op['f'];
}
```

改为：

```php
if ($dst === 'field') {
    $slot = strtoupper(sstr($op['slot'] ?? ''));
    if (!in_array($slot, SLOTS, true)) $slot = firstEmptySlot($r, $dstSeat, cardLayer($found['c']));
    if ($slot === null) { /* 6 格全满 → 破棄 */ moveToTrash($r,$dstSeat,$found); continue; }
    $layer = cardLayer($found['c']);
    $found['slot'] = $slot; $found['layer'] = $layer;
    unset($found['x'], $found['y']);

    if ($layer === 'char') {
        // 716/719：格内已有角色 → 新角色破棄（进墓地）
        if ($occ = slotChar($r['zones'][$dstSeat]['field'], $slot)) {
            trashCard($r, $dstSeat, $found);
            addLog($r, $seat, "格 $slot 已有角色，新角色被破坏");
            continue;
        }
        $found['r'] = 0;                     // 500行：离场/新登场 → 未行动
        if (isset($op['f'])) $found['f'] = (bool)$op['f'];   // 手动桌面保留盖伏能力
    } elseif ($layer === 'area') {
        // 725/728：格内已有场地卡 → 新场地卡破棄
        if (slotArea($r['zones'][$dstSeat]['field'], $slot)) {
            trashCard($r, $dstSeat, $found);
            addLog($r, $seat, "格 $slot 已有场地卡，新场地卡被破坏");
            continue;
        }
    } elseif ($layer === 'item') {
        $host = (int)($op['host'] ?? 0);
        $ch = $host ? findCharInSlot($r['zones'][$dstSeat]['field'], $slot) : null;
        if (!$ch) { trashCard($r, $dstSeat, $found); addLog($r, $seat, "格 $slot 无角色，道具被破坏"); continue; }
        // 522/525：角色已有 1 张道具 → 新道具破棄
        if (count(slotItems($r['zones'][$dstSeat]['field'], $ch['i'])) >= ITEM_LIMIT) {
            trashCard($r, $dstSeat, $found);
            addLog($r, $seat, "角色已装备道具，新道具被破坏");
            continue;
        }
        $found['host'] = $ch['i'];
    }
}
```

**角色离场连动**（`0229` 513 行）—— 在 `removeCard(... 'field' ...)` 之后、插入目标区之前插入：

```php
// 角色离开场地（去墓地/手牌/卡组/除外/侧边，或去横置区）：
// 道具的去向分两种，见下方说明
if (($found['layer'] ?? '') === 'char') {
    $toTapped = ($dst === TAPPED);
    foreach ($r['zones'][$seat]['field'] as $k => $c2) {
        if (($c2['layer'] ?? '') === 'item' && (int)($c2['host'] ?? 0) === (int)$found['i']) {
            if ($toTapped) {
                // → 横置区：道具跟着走（不是弃置，等价原地转90°）
                $c2['slot'] = TAPPED; $c2['fromSlot'] = $found['fromSlot']; $c2['r'] = 1;
                $r['zones'][$seat][TAPPED][] = $c2;
            } else {
                // → 真正的离场：道具全部破棄进墓地（官方 513 行）
                $c2['i'] = $c2['i'];   // 保留实例 id 便于日志追溯
                $c2['f'] = true; $c2['r'] = 0;
                unset($c2['slot'], $c2['layer'], $c2['host'], $c2['fromSlot']);
                $r['zones'][$seat]['trash'][] = $c2;
            }
            unset($r['zones'][$seat]['field'][$k]);
        }
    }
    $r['zones'][$seat]['field'] = array_values($r['zones'][$seat]['field']);
}
```

**横置区专用分支**（`$dst === TAPPED`，插在 `$dst === 'field'` 之前）：

```php
if ($dst === TAPPED) {
    if (cardLayer($found['c']) !== 'char') {
        // 只有角色能进横置区；道具由角色连带搬运，其余卡一律破棄
        trashCard($r, $dstSeat, $found);
        addLog($r, $seat, '只有角色卡可以横置，其他卡被破坏');
        continue;
    }
    $from = $found['slot'] ?? '';                    // 记下来源格
    if ($from === '' || !in_array($from, SLOTS, true)) {
        trashCard($r, $dstSeat, $found);
        addLog($r, $seat, '该角色不在格位上，无法横置');
        continue;
    }
    $found['fromSlot'] = $from;
    $found['slot'] = TAPPED;
    $found['r'] = 1;
    $found['f'] = true;                              // 横置区是公开区
    insertCard($r, $dstSeat, TAPPED, $found, 'top');
    continue;                                        // 道具连带搬运已在「角色离场连动」里做
}
```

**从横置区归位**（`$found['fromSlot']` 存在且 `$dst === 'field'`）：`$slot` 缺省时优先取 `fromSlot`，被占才降级到 `firstEmptySlot`。

**向后兼容**：`$op['slot']` 缺失但带了 `x`/`y`（老前端 / 漏改的菜单）→ `slotFromXY($dstSeat, $x, $y)` 就近吸附，不报错。这条保证任何漏网调用不会静默丢卡。

### 3.3 辅助函数（新增 ~8 个，纯函数无副作用）

```php
firstEmptySlot(array $field, string $seat, string $layer): ?string
slotChar(array $field, string $slot): ?array
slotArea(array $field, string $slot): ?array
slotItems(array $field, int $hostId): array
findCharInSlot(array $field, string $slot): ?array
slotFromXY(string $seat, int $x, int $y): string           // 懒迁移用
trashCard(array &$r, string $seat, array $card): void
slotCharAnywhere(array $zones, string $slot): ?array        // 占位判定：同时扫 field + tapped（§6.3③）
```

### 3.4 其余 op：**零改动**

| op | 是否要改 | 说明 |
|---|---|---|
| `flip` / `rotate` | ❌ 不改 | 遍历扁平数组，天然覆盖格位卡。⚠️ 但 `rotate` 语义要分流：在 `field` 上 = 转 90°（纯视觉）；在 `tapped` 上 = 归位（见 §6.4）。**这条必须在 UI 层处理，不要动服务端 rotate** |
| `stack` / `marker` / `reveal` | ⚠️ +2 行 | 各自的遍历列表末尾拼上 `TAPPED`，否则横置中的角色无法加标记/公开（会被静默跳过，玩家以为没生效） |
| `undo` | ❌ 不改 | 快照是 `zones` 全量深拷贝，`slot/layer/host/fromSlot` 自动随快照回滚；`tapped` 也在 `zones` 内，一并回滚 ✓ |
| `sanitize` | ⚠️ +1 行 | 外层循环 `foreach (ZONES as $zn)` 改为 `foreach (array_merge(ZONES,[TAPPED]) as $zn)`，否则横置区的卡对前端完全不可见（**最易漏的一处**） |
| `newZones()` | ⚠️ +2 行 | 补 `$z[TAPPED] = [];` |
| `restart` | ❌ 不改 | `newZones()` 已含 tapped |
| `draw` / `shuffle` / `see` / `exileAll` / `token` / `roll` / `coin` / `janken` / `init` | ❌ 不改 | 与场地结构无关 |

### 3.5 迁移（`loadRoom()` 内，约 15 行）

```php
// schema v2：field 卡补齐 slot/layer
if ((int)($r['v'] ?? 0) < 2) {
    foreach (['1','2'] as $p) {
        foreach ($r['zones'][$p]['field'] as $k => $c) {
            if (isset($c['slot'])) continue;
            $r['zones'][$p]['field'][$k]['slot']  = slotFromXY($p, (int)($c['x'] ?? 0), (int)($c['y'] ?? 0));
            $r['zones'][$p]['field'][$k]['layer'] = cardLayer((string)($c['c'] ?? ''));
            unset($r['zones'][$p]['field'][$k]['x'], $r['zones'][$p]['field'][$k]['y']);
        }
    }
    $r['v'] = 2;
}
```

不做「直接清档」：房间有 6h 归档期，中途清档会打断正在进行的对局。

---

## 4. 客户端改动清单（`web/app.js`）

### 4.1 区域常量（第 5-15 行）

```js
const CW = 84, CH = 118;
const SLOTS = ['G','H','I','J','K','L'];
// 格位自视角坐标：col 0=左 1=中 2=右；row 0=AF 1=DF（自视角，非屏幕）
const SLOT_POS = { G:[0,0], H:[1,0], I:[2,0], J:[0,1], K:[1,1], L:[2,1] };
const SLOT_LABEL = { G:'前·左', H:'前·中', I:'前·右', J:'后·左', K:'后·中', L:'后·右' };
const CELL_W = 200, CELL_H = 172, CELL_GAP = 24;
```

`ZR` 保留 `field` 作为**容器矩形**，新增派生函数：

```js
// 返回某座位某格位的屏幕矩形 [x,y,w,h]
function slotRect(seat, slot) {
  const [fx, fy, fw, fh] = ZR[seat].field;
  const [col, row] = SLOT_POS[slot];
  const colS = seat === '1' ? col : (2 - col);            // 点对称：2P 水平镜像
  const rowS = seat === '1' ? row : (1 - row);            // 1P: [AF,DF] / 2P: [DF,AF]
  const gx = fx + (fw - (3*CELL_W + 2*CELL_GAP)) / 2;
  const gy = fy + (fh - (2*CELL_H + CELL_GAP)) / 2;
  return [gx + colS*(CELL_W+CELL_GAP), gy + rowS*(CELL_H+CELL_GAP), CELL_W, CELL_H];
}
function slotAt(x, y) {                                   // 命中测试，拖拽用
  for (const p of ['2','1']) for (const s of SLOTS) {
    const [rx,ry,rw,rh] = slotRect(p, s);
    if (x>=rx && x<=rx+rw && y>=ry && y<=ry+rh) return { seat:p, slot:s };
  }
  return null;
}
```

### 4.2 `renderField()`（第 784-825 行）→ 重写为 `renderField()`

新结构（保留原函数名，避免调用点改动）：

```
for 每个 slot:
  ├ 画虚线格子 + 左上角字母徽标「G 前·左」+ 空缺提示
  ├ layer=area  → 画在格子上半带（scale 0.86，边框用 acc2 区分），无角色时居中
  ├ layer=char  → 画在格子中央，沿用 c.f 的 facedown 样式；c.r 在此**不再**转 90°（横置已走独立区）
  ├ layer=item  → 画在角色右下角，44×62 缩略，带「道」角标；无角色时不画
  └ layer=other → 画在格子右下角，48×66，半透明（手动摆的事件卡）
```

新增 `renderTapped()`，与 `renderField()` 并列（在 `renderTable()` 第 727 行后加一行）：

```
renderTapped(t, p, zs.tapped):
  ├ 容器矩形 ZR[p].tapped + 标签「横置 N」
  ├ 空时显示占位文字「拖角色到这里横置」
  ├ 横向排布：i*min(88, (460-84)/max(1,n-1))，超过 5 张自动重叠
  ├ 卡片 rotate(90deg) 视觉横躺（c.r=1 已由服务端保证）
  ├ 左上角小徽标显示 fromSlot（如「G」），一眼看出原属哪格
  ├ 自己的卡可拖拽（可拖回场地/墓地）
  └ 右键菜单：解除横置（归位到 G）/ → 墓地
```

必须保留的既有行为（勿回退）：

- `c.stack` 叠放子卡 3px 偏移逻辑（第 797-807 行）
- `addMarkerBadges()` 角标（第 821 行）→ 改为传 `slotRect` 的 x/y
- `addRotateBadge()`（第 822 行）
- `attachDrag(im, [c.i], c)` 仅自己卡可拖（第 815 行）
- `im.oncontextmenu → fieldCardMenu`（第 816 行）
- 对手盖伏 `opp` 类不可交互（第 795 行）

### 4.3 拖拽落点（第 873-878 行）

```js
// 旧
if (z.zone==='field') {
  const [zx,zy] = ZR[z.seat].field;
  op({op:'move', ids:d.ids, zone:'field', dstSeat:z.seat, x:..., y:...});
}
// 新：三路分流，顺序不能颠倒
const hit = slotAt(st.x, st.y);                    // ① 先判格位
if (hit) {
  const isItem = isItemCard(d.fc);                 // 卡号前缀 IT
  op({op:'move', ids:d.ids, zone:'field', dstSeat:hit.seat, slot:hit.slot,
      ...(isItem ? {host: slotCharId(hit.seat, hit.slot)} : {})});
} else if (z?.zone === TAPPED) {                   // ② 再判横置区
  op({op:'move', ids:d.ids, zone:'tapped', dstSeat:z.seat});
} else if (z?.zone === 'field') {                  // ③ 容器空白 → 自动补空
  op({op:'move', ids:d.ids, zone:'field', dstSeat:z.seat});
}
```

`zoneAt()`（第 840 行）本身不用改 —— 它遍历 `Object.keys(ZR[p])`，`tapped` 加进 `ZR` 后自动被识别。但**顺序必须是先 `slotAt` 再 `zoneAt`**，因为 `field` 容器矩形包含了全部 6 个子格。

反向拖出：从横置区拖回格位 → `zone:'field', slot:'G'`，服务端凭 `fromSlot` 优先归位（§3.2）。从横置区拖到墓地 → `zone:'trash'`，道具按官方 513 行一并破棄。

### 4.4 菜单改动

| 位置 | 改动 |
|---|---|
| `peekCardMenu` 第 948 行 | `x:800,y:...` → `slot: firstEmptySlotForMySeat()` |
| `fieldCardMenu` 第 958 行 | 「横置」→ 改为 `move zone:'tapped'`（真搬区，不是 rotate） |
| `fieldCardMenu` 第 963 行 | `x:c.x,y:c.y` → `slot:c.slot` |
| `fieldCardMenu` 新增 | 道具卡（`layer=item`）菜单：只给「取下 → 墓地」，不给「横置」 |
| 横置区卡右键（新增） | 「解除横置（归位到 G）」—— 字母取 `c.fromSlot` 动态显示；「→ 墓地」 |
| 右键空白格（新增） | 「贴场地卡…」/「上角色…」（从手牌选），让格位本身可交互 |
| 右键格内场地卡（新增） | 「→ 手牌」/「→ 墓地」 |

### 4.5 `web/rules.js` 的 `doSort()`（第 254-282 行）

现在是按 x/y 自由排布（第 266 行 `colW/rowH/x0/y0`）。必须改为**按属性分配格位**：

```
属性顺序 Star→Snow→Moon→Flower→Sky→Sun
→ 依次填 G,H,I,J,K,L（前卫优先）
→ 发 6 个 {op:'move', slot:'G'|'H'|...}
→ 超过 6 张：后续的进 side（侧边区）并 log 提示
→ 已在横置区的角色不参与整理（保持原状，避免把状态搞乱）
```

这是本次唯一需要**改变语义**的既有功能，属于功能降级（从无限自由排布 → 6 格限制），需在 UI 文案里说明。

### 4.6 `web/extras.js`

第 78 行 `for (const zn of ['hand','field',...])` 的悬浮提示遍历 —— **必须把 `'tapped'` 加进数组**，否则横置区卡片的悬浮大图预览失效。
`field` 的卡现在带 `slot`，提示里建议加一行「格位：G（前·左）」帮助定位。角标定位由 `renderField` 传入 rect，不改 extras。

---

## 5. 测试计划

### 5.1 `tools/e2e_check.js`（现有 142 条）

受影响的断言（全部集中在 `field` 的 x/y 依赖）：

| 断言 | 现状 | 改法 |
|---|---|---|
| B-11 | `move field x:300,y:700` 后断言 `field[0].x===300` | 改 `slot:'G'`，断言 `slot==='G' && layer==='char'` |
| B-12~B-15 | flip/rotate 断言 | 语义不变，仅去掉 x/y 前置 |
| B-17~B-21 | 盖伏/stack/marker/reveal | 语义不变，前置 `move` 改 slot |
| L-xx | `dstSeat:1`（数字）仍须被拒 | 不改，继续验证 |
| 第 944 行 | 送对手场地 `x:9,y:9` | 改 `slot:'L'`，断言落位在 P2 的 L |

**新增断言（+14 条格位 + 7 条横置 = 共 21 条）**：

```
格位（S-01~S-14）
S-01  角色进空格：slot/layer 正确
S-02  已有角色的格再上角色 → 新卡进 trash + log 含"被破坏"
S-03  场地卡可独立贴到无角色的格（0250 NOTES）
S-04  已有场地卡的格再贴 → 新卡进 trash
S-05  道具挂角色：layer=item, host=角色id
S-06  角色已有道具再装第 2 张 → 进 trash（0240 上限1）
S-07  无角色的格贴道具 → 进 trash
S-08  角色移出场地 → 全部道具进 trash
S-09  角色移出场地 → r 复位为 0（500行）
S-10  场地卡留在原地不受角色移动影响
S-11  无 slot 参数 + 带 x/y → 就近吸附，不丢卡（向后兼容）
S-12  undo 回滚后 slot/layer/host 完全还原
S-13  6 格全满再上角色 → 进 trash
S-14  玩家视角隔离：P2 看不到 P1 盖伏角色的 c（slot 仍可见）

横置区（T-01~T-07）
T-01  角色 field→tapped：zone=tapped, slot='tapped', fromSlot='G', r=1
T-02  道具跟着走：道具也出现在 tapped，host 不变，fromSlot 一致
T-03  场地卡不跟着走：tapped 里没有 area，原格 field 里 area 仍在
T-04  横置中的角色仍占原格：往 G 上第二个角色 → 进 trash
T-05  解除横置归位：回到 fromSlot='G'，r=0，fromSlot 被清除，道具跟回
T-06  非角色卡进 tapped → 被拒并进 trash（只有角色能横置）
T-07  sanitize 覆盖：对端能看到 tapped 里的卡（公开区），且 undo 后 tapped 状态还原
```

### 5.2 `tools/ui_flow_check.js`（现有 64 条）

新增：

```
格位
S-U01  渲染出 6 个格子，字母 G~L 齐全
S-U02  1P 的 G 在左列，2P 的 G 在右列（镜像断言）
S-U03  1P 格内子行顺序 AF 在上 / DF 在下；2P 相反
S-U04  slotAt() 命中 6 个格中心，不误判相邻格
S-U05  拖拽落到格位发出含 slot 的 move
S-U06  拖拽落到容器空白 → 发出不含 slot 的 move（自动补空）

横置区
T-U01  ZR 里 tapped 矩形与 hand/deck 无重叠（纵向核账）
T-U02  横置区渲染出卡片且带 fromSlot 徽标
T-U03  横置区卡片右键出现「解除横置（归位到 G）」且字母正确
T-U04  从横置区拖回格位发出 zone:'field' + slot
```

**目标**：e2e 142 → **163**，ui_flow 64 → **74**。

### 5.3 手工验收（不可自动化）

- 两人同房，P1 在 G 上角色、P2 在 I 上角色 → 屏幕上应**正对**（同列 A-D-G-J）
- 场地卡 + 角色 + 道具三层同时可见且不互相遮挡
- 右键格位空白处能贴场地卡
- **横置验收**：G 有角色+道具+场地卡 → 横置 → 角色与道具都进横置区、**场地卡留在 G**；解除横置 → 角色与道具都回到 G，位置分毫不差

---

## 6. 横置区：已定案「真·独立横置区」（方案 A）

### 6.1 决定与代价

Master 拍板采用独立横置区。先如实记下代价 —— 这三点是这条路的固有成本，绕不过去，只能兜底：

`0229` 第 498-506 行原文说横置是**卡片状态**（縦向き / 横向き），`フィールドに置かれていない間、この情報は失われます`。做成独立区后，角色确实离开了 G~L：

| 代价 | 影响 | 兜底方案 |
|---|---|---|
| 同列/同オーダー判定失效（`0300` 657/672 行） | 未来规则辅助无法直接算「ADGJ 同列」 | 用 `fromSlot` 反推：横置角色在规则计算时**仍视为占有 `fromSlot`**，写进规则辅助层的取值函数即可 |
| 相邻/方向判定失效（`0300` 675-687 行） | 同上 | 同上 |
| 解除横置时无处归位 | 卡片回不到原格 | **`fromSlot` 字段**（§6.2），归位失败才降级到空格 / side |

> 结论：**`fromSlot` 是这条路的命门**。没有它，横置区就是个单向黑洞，卡片进去就再也回不到战术位置。

### 6.2 数据结构

`tapped` 挂在 `zones[$seat]` 下，与 `field` 平级，**但不放进 `ZONES` 常量** —— 理由见下面的「为什么单独处理」。

```php
const ZONES  = ['deck', 'hand', 'trash', 'exile', 'side', 'field'];   // 不改，6 个
const TAPPED = 'tapped';                                             // 第 7 区，特殊处理
```

```jsonc
// zones['1'].tapped
{ "i": 31, "c": "CH-0123", "f": true, "r": 1,
  "slot": "tapped", "layer": "char", "fromSlot": "G" }      // 记住它原本在 G

{ "i": 47, "c": "IT-0044", "f": true, "r": 1,
  "slot": "tapped", "layer": "item", "host": 31, "fromSlot": "G" }
```

**为什么 `tapped` 不进 `ZONES`**：一旦进去，`foreach (ZONES as $zn)` 那 8 处遍历会自动覆盖它 —— 听起来省事，但会带来两个坏处：① 拖拽时任何卡都能「移动 → tapped」，绕开横置语义；② `init` / `restart` 之外没人会想到还有第 7 区，日志和侧边栏统计容易漏。所以改成**显式三处接入**：`newZones()` 建空数组、`sanitize()` 纳入视角过滤、`move` 的目标白名单单独允许。其余 op（`flip`/`rotate`/`marker`/`reveal`/`stack`）通过把 `tapped` 拼进各自的遍历列表来覆盖，改动 4 行。

`r` 与区域保持同步：进横置区 → `r=1`，离开 → `r=0`。这样即使有人绕过 UI 直接改 `r`，视觉也不会错乱。

### 6.3 四条必须写死的语义

**① 道具跟着角色走**

官方横置时卡片根本没离开场地，道具自然还在。我们搬到横置区**不是弃置**，等价于「原地转 90° 的视觉搬迁」→ **道具必须跟着走**。

```php
// 角色 field→tapped 时，连带搬运它的道具
foreach ($r['zones'][$seat]['field'] as $k => $c2) {
    if (($c2['layer'] ?? '') === 'item' && (int)($c2['host'] ?? 0) === (int)$found['i']) {
        $c2['slot'] = 'tapped'; $c2['fromSlot'] = $found['fromSlot']; $c2['r'] = 1;
        $r['zones'][$seat]['tapped'][] = $c2;
        unset($r['zones'][$seat]['field'][$k]);
    }
}
$r['zones'][$seat]['field'] = array_values($r['zones'][$seat]['field']);
```

`tapped→field` 归位时同理，道具一起回去。

**② 场地卡绝不跟着走**

场地卡归**格位的玩家**所有（`0250` 596 行），角色横置与它无关。所以横置某格角色后，那格的场地卡**原地不动**，仍显示在格内。

这正是三层模型的价值所在：如果当初把场地卡做进角色的 stack，横置一下场地效果就没了 —— 那是错的。

**③ 横置中的角色仍算「占用」原格**

否则会出现「G 格有场地卡 + G 格角色已横置 + 又往 G 上角色」的三卡怪状态。

```php
function slotCharAnywhere(array $zones, string $slot): ?array {
    foreach ($zones['field'] as $c)
        if (($c['layer'] ?? '') === 'char' && ($c['slot'] ?? '') === $slot) return $c;
    foreach ($zones['tapped'] as $c)                        // 横置区里的也算占用
        if (($c['layer'] ?? '') === 'char' && ($c['fromSlot'] ?? '') === $slot) return $c;
    return null;
}
```

往「已被横置角色占用」的格上角色 → 新角色破棄，日志写明原因：「格 G 的角色正横置于横置区」。

**④ 横置中不能再装道具**

角色不在 `field` 上，`host` 反查只扫 `field` 会找不到宿主 → 会被判「无角色，道具破棄」。这对玩家是意外损失。所以道具落点是 `tapped` 时，`host` 反查必须同时扫 `tapped`，并按 `fromSlot` 定位。

### 6.4 归位逻辑（解除横置）

```
解除横置(卡 i)：
  1. 从 tapped 移除角色 + 它的道具（按 host 找）
  2. 目标格 = fromSlot
  3. 目标格若被别的角色占（理论上不会，除非并发/被手动塞过）→ 找第一个空格 → 仍不行则进 side
  4. r = 0，slot = 目标格，清掉 fromSlot
  5. 道具跟回，host 不变，r = 0
```

前端右键横置区卡片给两个选项：**「解除横置（归位到 G）」**（动态显示真实字母）和 **「→ 墓地」**（角色被破坏时道具一并破棄 = 官方 513 行）。

### 6.5 屏幕布局

右侧竖栏现在是「卡组/墓地/除外/侧边」四堆 + 手牌。横置区插在两者之间的空白带：

```js
const ZR = {
  '2': { deck:[1120,30,100,140], trash:[1240,30,100,140], exile:[1360,30,100,140], side:[1480,30,100,140],
         hand:[1120,190,460,110],
         tapped:[1120,312,460,132],                 // 新增
         field:[20,10,1080,420] },
  '1': { tapped:[1120,456,460,132],                 // 新增
         hand:[1120,600,460,110],
         deck:[1120,730,100,140], trash:[1240,730,100,140], exile:[1360,730,100,140], side:[1480,730,100,140],
         field:[20,470,1080,420] },
};
```

纵向核账（总高 900）：2P `30–170 堆 / 190–300 手牌 / 312–444 横置`；1P `456–588 横置 / 600–710 手牌 / 730–870 堆` ✓ 全无重叠。

渲染：横向一排（`CW=84` × 5 张 + 间距 ≈ 460 刚好装满），超出按 6px 递增重叠；`r=1` 转 90° 视觉横躺。每张左上角标出来源格字母（如 `G`），一眼看出它原属哪格。

### 6.6 已否决的替代方案（留档，勿再提）

曾建议「状态 + 横置汇总面板」（沿用 `r` 标志、右侧只列清单）：格位完整、规则一致、工作量小。**Master 已明确选择独立区，该方案作废**，仅留档以备将来重新评估。

## 7. 执行编排

### 7.0 契约（三个代理动工前必须先读这一节，否则必然返工）

所有跨文件接口在此冻结，**任何字段改名都必须回来改本节**：

```jsonc
// move op 的目标参数（客户端 → 服务端）
{ "op":"move", "ids":[31], "zone":"field",  "dstSeat":"1", "slot":"G" }          // 落到格位
{ "op":"move", "ids":[47], "zone":"field",  "dstSeat":"1", "slot":"G", "host":31 } // 装道具
{ "op":"move", "ids":[31], "zone":"tapped", "dstSeat":"1" }                       // 横置（fromSlot 由服务端自取）
{ "op":"move", "ids":[31], "zone":"field",  "dstSeat":"1" }                       // 无 slot → 自动补空/归位
{ "op":"move", "ids":[31], "zone":"trash" }                                       // 其余区不变

// 服务端 → 客户端（zones[$seat].field / .tapped 内的单卡字段）
slot      : "G"|"H"|"I"|"J"|"K"|"L"          // 仅 field
layer     : "char"|"area"|"item"|"other"     // 由卡号前缀推导
host      : int                               // 仅 layer=item，指向角色的实例 id
fromSlot  : "G"|...|"L"                       // 仅 tapped，记住来源格
r         : 0|1                               // 视觉旋转；进 tapped 恒为 1，回 field 恒为 0
```

**三条硬约束**：

1. **`host` 只能由服务端反查，前端永远不许自选** —— 前端只给 `slot`，服务端在该格找 char 再写 `host`
2. **`fromSlot` 只能由服务端写** —— 前端解除横置时只发 `{zone:'field'}`，由服务端读 `fromSlot` 归位
3. **`tapped` 不属于 `ZONES`** —— 覆盖点仅限 §3.4 标的四处（`newZones` / `sanitize` / `move` 白名单 / `stack`+`marker`+`reveal` 遍历列表）

### 7.1 派工表

| 阶段 | 内容 | 代理 | 文件域（严格隔离） |
|---|---|---|---|
| P1 | 服务端：常量 + move 改写（field/tapped 双分支）+ 8 个辅助函数 + v2 迁移 | **Hy4-srv** | `server/api.php` |
| P2 | 客户端：`ZR.tapped` + `SLOT_POS` + `slotRect`/`slotAt` + `renderField` 重写 + `renderTapped` + 拖拽三路分流 | **Hy4-ui** | `web/app.js` |
| P3 | 周边：`rules.js doSort` 改格位 + `extras.js` 加 tapped + `style.css` 格位样式 | **Hy4-aux** | `web/rules.js` `web/extras.js` `web/style.css` |
| P4 | 测试：e2e +21（S-01~14 / T-01~07）、ui_flow +10 | **Hy4-qa** | `tools/e2e_check.js` `tools/ui_flow_check.js` |
| — | 审核打回 → 修复 → 复审 | **Step-5-Preview** | 只读，不改代码 |

### 7.2 依赖关系

```
P1 (服务端) ──┐
              ├──► P3 (周边) ──► P4 (测试) ──► Step-5 ──► Gitee
P2 (客户端) ──┘
```

- **P1 与 P2 完全并行**：两者唯一的耦合是上面 §7.0 的契约 JSON，动工前各自读一遍即可，不需要互相等
- P3 依赖 P1（要调服务端新语义）+ P2（要按顺序追加 DOM）
- P4 依赖 P1~P3 全部完成
- ⚠️ **P1 与 P2 严禁互改对方文件**：`app.js` 属于 P2，`api.php` 属于 P1。发现对方 bug 只写报告，不自己动手

### 7.3 验收门槛（缺一不可）

- `php -l server/api.php` 无错
- 5 个 js 文件 `node --check` 无错
- e2e **163/163**、ui_flow **74/74** 全绿
- §5.3 四条手工验收（尤其最后一条「横置→解除横置」的道具跟走/场地卡不动）

---

## 8. 风险登记

| 风险 | 等级 | 对策 |
|---|---|---|
| **现有 142 条 e2e 大面积红** | 高 | 先改测试前置再改实现；每阶段跑一次，不允许「最后一起跑」 |
| **`tapped` 漏被 `sanitize` 覆盖 → 横置区卡片对前端完全不可见** | 高 | §3.4 已把四处覆盖点列死；T-07 专门断言这一点。这是整套改动里最隐蔽的坑 |
| **`extras.js` 悬浮预览漏加 `'tapped'`** | 中 | §4.6 已标出；表现是「横置区卡片鼠标悬停没反应」，不报错、难定位 |
| 拖拽在格位边界抖动/误吸附 | 中 | `slotAt` 用格子矩形命中（不扩张），落空则走容器兜底；不加磁吸半径 |
| 道具卡拖到别的角色身上 | 中 | 落点由 `slot` 决定，`host` 由服务端反查，前端**不许**自选 host（§7.0 硬约束 1） |
| 横置后原格被别的角色占 → 归位失败 | 中 | `slotCharAnywhere` 双区校验（§6.3③）；万一真失败，降级到空格 → side → 保持横置 + log，绝不丢卡 |
| 6 格全满时无处放卡 | 中 | 自动进 `side` + log 提示，绝不静默丢弃 |
| 旧房间迁移错位 | 低 | `slotFromXY` 就近吸附；迁移后 `rev++` 让双方都刷新 |
| rules.js 整理功能降级引起不满 | 低 | 文案明确「按 6 格整理」，超出 6 张进侧边 |

---

## 9. 计划 vs 实际：既有任务完成度核对

核对时间 2026-10-27，对照计划逐项验证：

| 计划项 | 出处 | 实测结果 | 状态 |
|---|---|---|---|
| M2/M3 front ops（18 个 op） | docs/04-modules.md | e2e 142/142 覆盖 | ✅ 已完成 |
| 观战者 gating + `act=leave` | v0.8 交付 | ui_flow K-01~K-05 覆盖 | ✅ 已完成（**未入库**） |
| 大厅 Tab 联机/构筑器 | v0.8 交付 | ui_flow A-04b/c 覆盖 | ✅ 已完成（**未入库**） |
| 详情面板去模态 + Q&A 折叠 | v0.8 交付 | e2e A-17b/c/d 覆盖 | ✅ 已完成（**未入库**） |
| 构筑器瀑布流 `gallery.js` | v0.8 交付 | 48/48 独立断言 | ✅ 已完成（**文件未入库**） |
| 场地按官方 6 格存储 | 本文 §2/§3 | `slot`/`layer` 字段已落地，x/y 仅在旧数据兜底路径 | ✅ **v0.9 已交付** |
| 格内三层（场地/角色/道具） | 本文 §1.1 | `slot`/`layer`/`host` 三字段，三层渲染 | ✅ **v0.9 已交付** |
| 独立横置区 | 本文 §6 | `zones.tapped` + `fromSlot` 归位机制 | ✅ **v0.9 已交付** |
| `rules.js doSort` 适配格位 | 本文 §4.5 | 改为按属性分配 G~L，溢出进 side | ✅ **v0.9 已交付** |
| 战斗配对适配格位 | — | Step-5 审计发现仍在用旧 `f.c.x`，已改为列号判定 | ✅ **v0.9 已交付** |
| 右键空白格贴场地卡/上角色 | 本文 §4.4 | 实现落在 `renderField` 的 `oncontextmenu` + `emptySlotMenu()`（`.slot-cell` 仍是 `pointer-events:none`，命中靠 `slotAt()` 在**场地容器**上反查） | ✅ **已实现**（2026-11-01 复核；v2.5 补断言 `L-U53`） |

> ✅ **入库缺口已消除**：v0.9 提交时 v0.8 全部成果（含 `web/gallery.js` 瀑布流）一并入库。

### v0.9 实际实现的三处偏差（相对本计划原文）

1. **`move` 的副作用 修正**：计划 §7.0 契约里画了一个 `host:31` 入参，实际**前后端都不使用** —— 服务端恒以 `slotCharAnywhere()` 反查结果覆写 `host`，这比计划更严格地执行了「服务端权威」硬约束。契约 JSON 应视为过期。
2. **6 格全满的落点**：计划 §8 写「进 `side`」，实现与之不一 —— 实际按官方「破棄」语义进 **`trash`**。
3. **`rotate` 对横置区无效**：计划 §3.4 标注「不动服务端」，Step-5 审计后改了 —— 在 `rotate` 遍历里跳过 `TAPPED`，避免出现 `slot='tapped'` 却 `r=0` 的自相矛盾状态。

---

## 10. 本次不做（记入 roadmap）

- 盾区（シールド，`0450`）：官方 2022 新增的第四个卡片置场。Master 已确认保留自制「除外区」，两者功能重叠，暂不引入
- 宣言状態カード置き場（`0420` 附近）：从手牌宣言时的临时区
- 同列/同オーダー/相邻的规则辅助判定 —— 有了格位数据后才好做，**本次只打地基**。注意：若将来要做，必须先处理横置区的 `fromSlot` 折算（§6.1）
- 配置制限（`0300` 292 行「フィールド制限」）
- 官方「场上卡必须正面公开」（`0310` 695 行）—— 当前保留盖伏能力，属故意偏离手动桌面的自由度
