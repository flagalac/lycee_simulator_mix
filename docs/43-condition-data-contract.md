# docs/43 — 条件求值的数据契约与补齐待办（2026-12-11）

> 背景：`docs/40 P7i` 已支持任意名 trigger 注册，但 9 条能力的条件缺数据/状态。
> Master 裁决：**先冻结字段名与填写标准，再按标准实现逻辑；数据由后续任务补。**
> 铁律：字段缺失时条件视为 `unsupported` → **整条能力 manual**，绝不默认 true/false 猜。

---

## 1. `cards.json` 的 `sex`（2026-12-17 已回填）

| 项 | 约定 |
|---|---|
| 字段名 | `sex` |
| 类型 | `"male"` \| `"female"` \| `"both"` \| `"none"`；**不写** = 未知（非角色 / 未回填） |
| 取值 | `♂`→male · `♀`→female · `♂♀`→both（合体/双角色卡，男女均算）· 空白且 FAQ 无载→none（确认无性别） |
| 数据源 | `D:\SpiderResult.db3` `Content.内容` HTML 的 `性別` 格（ETL `tools/etl_sex.py`）；`CH-5613B` 不在采集库，人工确认 female |
| 填写标准 | 以官方卡面「性別」或官方 DB 为准；同一卡号的所有变体（A/B/C…）必须一致；空白先扫 FAQ（`tools/_faq_dump.txt`），未写明才按无性别 |
| 消费方 | `triggerCondEval()` 的「男性キャラ」条件 |
| 缺失行为 | 缺 `sex` / 非法值 = 未回填 → `unsupported` 整条 manual；`none` 是已确认无性别 → 不计男性（不返回 null） |
| 现状 | 8368 张 CH 全覆盖：female 7131 · male 1122 · both 5（CH-1208/1975/1976/2040/2048）· none 110；非 CH 不写 `sex` |
| 待办 | **T7-D1** ✅ 2026-12-17 完成（`tools/etl_sex.py`） |

**消费示例**：
```php
$sex = cardRecord($cid)['sex'] ?? null;   // null = 未知 → unsupported
if (!in_array($sex, ['male', 'female', 'both', 'none'], true)) return null;  // 不许当 female
$hasMale = ($sex === 'male' || $sex === 'both');   // none = 无性别 → false
```

---

## 2. 房间状态 `turn.deckDmg`（本包实现）

| 项 | 约定 |
|---|---|
| 字段名 | `$r['turn']['deckDmg']` |
| 类型 | `{"1": int, "2": int}`，本回合该座位**牌库实际受到伤害的次数/点数** |
| 重置 | `turnPass` 进入新回合时清零；`init` 重开时清零 |
| 递增 | `damageDiscard()` 实际从牌库破弃时给**被伤害座位** +1；盾代受不递增（牌库未受伤） |
| 消费 | 「このターン中、…デッキがダメージを受けていない場合」→ `deckDmg[seat] === 0` |
| 缺失行为 | 老房间懒补为 `{"1":0,"2":0}`；引擎保证存在，缺键当 0 |
| 待办 | **T7-D2**（本包实现追踪与重置） |

---

## 3. trigger 元数据 `meta.supportTarget`（本包实现）

| 项 | 约定 |
|---|---|
| 字段名 | trigger 条目的 `meta.supportTarget` |
| 类型 | `{ i: int, c: string }`（目标实例 id + 卡号） |
| 写入点 | `ability` 的 `support` 分支，`supportApply()` 成功后登记任意名 trigger 时写入 |
| 消费 | 「対象が「当真大河」の場合」→ 查 `cardRecord(meta.supportTarget.c)['n']` 是否等于卡名 |
| 缺失行为 | `unsupported` → 整条 manual |
| 待办 | **T7-D3**（本包实现上下文传递） |

---

## 4. 步骤上下文 `ctx`（本包实现）

| 键 | 约定 |
|---|---|
| `ctx.lastDiscard` | 最近一次 `discard` 步骤**实际破弃**的卡数组（元素含 `c` 卡号） |
| 消费 | 「そのうち男性キャラが含まれている場合」「そのカードが複数の属性を持つ場合」 |
| 生命周期 | 单次 `triggerResolveOne` 内；不落盘、不进 state |
| 缺失行为 | 条件依赖的上下文为空 → `unsupported` → manual |

---

## 5. 条件求值器支持表（本包实现）

| 条件句式 | 判据 | 数据依赖 |
|---|---|---|
| `自分の手札の枚数がＮ枚以上の場合` | `count(zones[seat].hand) >= N` | 无 |
| `相手の手札の枚数がＮ枚以上の場合` | `count(zones[opp].hand) >= N` | 无 |
| `このキャラがＡＦに登場している場合` | 当前卡 slot ∈ AF 行 | 无 |
| `そのカードが複数の属性を持つ場合` | `ctx.lastDiscard[0]` 的 `a` 长度 > 1 | ctx |
| `そのうち男性キャラが含まれている場合` | `ctx.lastDiscard` 任一 `sex==='male'\|'both'`；`none` 不计；缺/非法值 → null | **sex 数据（T7-D1 ✅）** |
| `このターン中、…デッキがダメージを受けていない場合` | `turn.deckDmg[seat]===0` | 状态（T7-D2） |
| `対象が「Ｘ」の場合` | `meta.supportTarget` 卡名 == X | 上下文（T7-D3） |
| `相手キャラがＮ体以上（登場している）場合` | `triggerFieldCharCount(opp) >= N` | 无 |
| `自分の手札がＮ枚以下の場合` | `count(zones[seat].hand) <= N` | 无 |
| `自分のゴミ箱のカードがＮ枚以上（ある）場合` | `count(zones[seat].trash) >= N` | 无 |

**不支持的句式一律返回 `null`**，注册阶段就整条拒绝（不进入执行）。
回合开始/结束的任意名诱发扫描范围 = `['field', 'tapped']`，只取正面（`f=true`）的角色卡。

---

## 6. 待办清单

| 编号 | 内容 | 归属 | 状态 |
|---|---|---|---|
| T7-D1 | `sex` 字段回填（SpiderResult.db3 性別格 + FAQ 扫空白 + CH-5613B 人工） | ETL + 人工 | ✅ 2026-12-17 `tools/etl_sex.py`（8368 CH：7131/1122/5/110） |
| T7-D2 | `turn.deckDmg` 追踪 + 重置 | A | ✅ 本包 |
| T7-D3 | `meta.supportTarget` 上下文 | A | ✅ 本包 |
| T7-D4 | 条件求值器 + 步骤上下文 + 条件节点执行 | A | ✅ 本包 |
| T7-D5 | 回合开始/结束任意名 trigger 钩子 | A | ✅ 本包 |
| T7-D6 | 回归（e2e/ast/docs） | D | ✅ 本包 |

> T7-D1 完成前，「男性キャラ」2 条保持 manual；**不要用卡名/属性猜性别**。
