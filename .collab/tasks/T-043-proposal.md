# T-043 · 桶⑤ 宣言型/诱发型「forbid 授予」最小接入契约提案

> 只读调研，未改任何已有文件。行号以 2026-12-27 工作副本为准（`server/api.php` 7533 行 / `server/rules/effects.php` 259 行）。
> 所有字段名均 grep 源码确认（AGENTS §5.1）。

## 1. 能力 activation 的现有自动结算通道

### 1.1 宣言 → 付费 → 结算 的完整落点链（源码实测）

| 环节 | 落点 | 关键代码 |
|---|---|---|
| op 名 | `declare` / `respond` 的**子表** `ability:{i,n}` | `chainAbilityArg()` **api.php:4106**：`if (!array_key_exists('ability',$op)) return null;` → 只读 `ability.i` / `ability.n` |
| 预检 | `chainPrecheck()` **api.php:4527** 里的 `case 'declare'` **:4563**（`respond` 在 :4704） | :4644-4648 先 `chainAbilityEntry()` 取 `cost`，再 :4649 `chainAtomicCostError($r,$seat,$op,$srcCard,$cid,$abilCost)`；拒绝统一返回原因字符串（`''` = 通过） |
| 使用代償[宙][宙] | **属性多重集**，不是「张数=点数」 | `chainNeedCost()` **:4410**（`$srcCard=''` 时只拼 `$abilCost`，跳过 `'T'`）→ `chainCostIdsError()` **:4423** → `costMatchError()` **:298**（EX 口径，`a` 逐点计） |
| 使用代償[T] | `tapIds` | `chainCommitAtomicCost()` **:4383-4406**（`costIds` → 手牌进墓地；`tapIds` → 场上该卡 `r=1`） |
| 能力合法性 7 条判据 | `chainAbilityEntry()` **:4123** | ①在自己 field ②`layer==='char'` ③`n` 不越界 ④`declarable===true`（abilities.php:305）⑤`[T]` ⇒ `r` 必须 0 ⑥`１ターンにN回` ⑦`１ゲームにN回`（`abilityTurnLimit` :3798 / `abilityGameLimit` :3972） |
| 次数加算 | `abilityMarkBoth()` **:4094** | 只在预检通过后加（:6752 / :6890） |
| chain item 形状 | `chainAbilityItem()` **:4178** | 写死 `i=0 / card='' / cards=[] / layer='other' / needsCost=false / paid=true / ast=['type'=>'unknown',...]` + `ability:{i,n,cid,name,text}` |
| 结算入口 | `case 'resolve'` **:6939**（逆序取 `seq` 最大那条 :6945） | 能力支路 **:6965-6999**，`$ownSeat = $item['seat']` :6953（效果落宣言者名下） |

⚠️ **能力宣言的 `payCost` 两步路径不存在**：`chainAbilityItem` 把 `needsCost=false / paid=true`（:4180），
属性代償与 `[T]` 都在**宣言/对应的那次请求里**由 `costIds` / `tapIds` 原子付掉（:6753 / :6894）。
即「`[宙][宙]`」= 宣言时提交两张带 `Sky` 的**当前手牌**；不受 `case 'payCost'`（:6807）管辖。

### 1.2 「能力 resolve 分支三档」在哪、判据原文

三个落点函数（都在 `server/api.php`）：

| 档 | 判据函数 | 行为 |
|---|---|---|
| ① 零选择白名单 | `abilityZeroChoiceAst($ast)` **:3906** | 现场 `lycee_ast_parse_text($at)`（:6971）的结果过白名单 → 覆盖写死的 unknown，`applyEffect()`（:6983） |
| ② 需选目标 | `abilityTargetSelection($r,$ownSeat,$item,$ab,$at,$ast)` **:3935** | 写 `$r['selection']`（:6989）等玩家 `selectTarget`（case **:6252** → :7002 `applyEffect`） |
| ③ 其余 | 无（else 分支 :6993） | 只 `addLog` 提示原文，一步不执行 |

判据原文（`api.php:6961-6964` 注释，docs/45 §5.5 引的就是这段）：
> ① 零选择白名单（draw/discard/trash/rest/wakeup/seq 且无 choice/条件/代价）→ 真正进入 applyEffect；
> ② 需选目标 → 挂 selection 等玩家答；③ 两者都不成立 → 维持原文提示不变（不猜、不静默结算）。

细化到代码：
- `abilityZeroChoiceAst`：`$auto = ['draw','discard','trash','rest','wakeup']`（:3907）；`!empty($ast['unparsed']) || !empty($ast['requires'])` 直接 null（:3909）；
  `discard` 且 `from==='hand'` 且非 `random` 也 null（:3916/:3922，理由「服务端从头部截 = 猜」）；其余 `choice/unknown/costed/trigger/partial` 一律 null（:3925）。
- `abilityTargetSelection`：只认 `/(相手|味方|自|自分の)?\s*キャラ[１1]体/u`（:3937）；文本含
  `全て|全部|並び替|好きな値|好きな数|好きな順番|ランダム` 任一即 null（:3938）；作用方没写清（既非 `相手キャラ` 也非 `味方|自|自分の＋キャラ`）→ null（:3943）。

### 1.3 `applyEffect` 当前动作词表 + 目标表达能力

- `EFFECT_AUTO_TYPES`（**server/rules/effects.php:39**）= **`draw` / `discard` / `rest` / `wakeup` / `trash`** 五类。
- `applyEffect()`（effects.php:193）除这五类外还认三个**结构型**：`seq`（:207）、`costed`（:222，只放行 `requires` ⊆ `['cost-declare']`）、
  `partial`（:244）；其余（`choice` / `unknown` / …）在 :257 落 `effectManual()` 只提示原文。
- 目标表达方式（`effectStep()` effects.php:118）：
  - `draw`（:124）只抽 `$r['zones'][$seat]['deck']` —— **自己**；
  - `discard`（:139）只从 `$r['zones'][$seat]['hand']` 从头部截 N —— **自己**；
  - `rest`/`wakeup`/`trash`（:149-179）**只认 `$item['i']` 这一张**，且只在自己 `field`（`$r['zones'][$seat]['field']`），
    找不到就 `effectManual` 降级（:159）。
- **结论（三条硬限制）**：① 单目标，且目标唯一来源是 `$item['i']`；② 只自己座位（没有跨座位参数）；
  ③ 没有 `who` / 全称 / 多 id / selector 字段。→ 「相手キャラ全て」「同列のキャラ全て」「男性キャラ全て」三类**全都表达不了**。

## 2. `forbidEffect` op 能否被能力通道复用

### 2.1 op 现状（入参 / 校验 / 写入）

- 入参白名单 `grantForbidPrecheck()` **api.php:3194**：`['op','seat','ids','flag','dur']`（未知键直接报错 :3196）。
- `seat` 可跨座位（:3201-3209，缺省 = 发起者座位）；`ids` 必须**非空整数数组**（:3211-3222），且**逐个必须在目标座位 `field` 上**（:3224-3237，全部失配 / 部分失配两种文案）；
  `dur ∈ {'turn','perm'}`（:3239）；`flag ∈ {noBattle, noTargetOpp, noWakeup, noMove}`（:3267）。
- 写入体 `case 'forbidEffect'` **:6105-6139**：写 `field[k]['fb'][] = ['f'=>$flag,'d'=>$dur]`；同 flag 去重（:6120-6122）；`dur==='perm'` 可把已有 `turn` 升级（:6125-6127）；空则 unset 键（:6128-6129）；日志文案表在 :6131-6136。
- 清理：`clearTurnGrFb()` **:3161**（清双方场上 `d==='turn'` 的 `gr`/`fb`），只在 `case 'turnPass'` **:6389** 调（turn_end 诱発解决之后、TP 切换之前）。
- 读侧 6 个口（`charHasForbid()` **:3152**）：`:1562`（攻击）/ `:1595`（防御）/ `:3882`（selection 候选复检）/ `:3949`（构造候选时过滤）/ `:6543`（wakeup）/ `:6578`（wakeupAll）。

### 2.2 复用差什么（5 条，逐条对上「能力 resolve 自动调用」）

| # | 差什么 | 证据 |
|---|---|---|
| 1 | **调用位置不对**：`forbidEffect` 是 `applyOps` 的 case（用 `$secret['warn']` 报错），而能力自动结算走 `applyEffect()`，后者契约明写「只动 `zones` 与 `log` 两处，**不碰 chain**」（effects.php:191）。→ 必须把 :6111-6138 抽成 helper（建议 `forbidApply(array &$r, string $ts, array $ids, string $flag, string $dur, callable $log): int`），op 与 effects 两侧都调它，否则两边各写一份必然漂移 | :6105-6139 / effects.php:191 |
| 2 | **`ids` 没有来源**：`applyEffect` 侧只有 `$item['i']` 一个实例 id，没有任何「目标集合」表达式。要覆盖「相手キャラ全て / 同列全て / 隣接全て」必须在 ast 或 execItem 里带 selector spec | effects.php:155 |
| 3 | **跨座位**：op 支持 `seat` 覆盖（:3201），`applyEffect` 侧只有形参 `$seat`（= 宣言者，:6970 传入 `$ownSeat`），没有第二个座位参数 | :6965-6983 |
| 4 | **`dur` 表达不了跨回合**：只有 `turn`（:3161 在 turnPass 清）与 `perm`（离场前）。「次の相手ターン終了時まで」(CH-2149 / CH-5529) 两者都不对 | :3239 / :3161 |
| 5 | **目标会在宣言→结算之间离场**：`ids` 必须逐个在场（:3228-3237），而能力是在 resolve 时才执行（:6983）→ 需要明确「全部命中才执行、任一失配就降级提示原文」的口径（现在 `grantForbidPrecheck` 是分层报错并整条 break） | :3228-3237 |

**可复用、不用新造的现成件**：
- 实例字段 `fb`（`{f,d}`），`hideCard()` **:555** 盖伏时剥离；正面场上卡原样下发（`sanitize` :2769-2782 不剥 `fb`）→ 自动化写 `fb` 之后前端能看到。
- `clearTurnGrFb()` :3161 的回合清理、6 个读口全走 `charHasForbid()` :3152（自动化写 `fb` 立刻生效，不用动读侧）。
- **现成的群体 selector 词表**：`contSelectTargets()` **:1218** —— `side ∈ {own,both}`（:1220）、`geo ∈ {any,adjacent}`（:1222）、
  `where ∈ {attr,origContains,r}`（:1226）、`n` 截断（:1228）；`fieldNeighbors()` **:1191** 已能跨座位邻接；盖伏卡不产出（:1248）、非 `char` 层不产出（:1247）。
  ⚠️ 它缺 `side:'opp'`、缺 `geo:'col'`（同列，映射见 `battleSameCol()` **:1541**：G↔J/H↔K/I↔L，**同一座位自己的 AF↔DF**）、缺 `sex` 过滤（数据已在 cards.json）。

## 3. 桶⑤ 全量初筛

**方法**：`web/cards.json` 逐张读 `eff` 卡文 + `server/rules/abilities.php` 的 `lycee_card_abilities()` 拆条目
（实测 PHP CLI 逐张跑），再逐条对 `lycee_ast_parse_text()` 取真实 AST。**不是正则筛**。

**两条实测前提**（决定这 23 张**没有任何一张**被自动结算）：
1. 这 23 张的 forbid 句 AST **全部是 `type='unknown'`**（`abilityZeroChoiceAst` 只放行 5 类 auto + seq → 返回 null）。
2. 其中 2 处文本会真的命中 `abilityTargetSelection`（`CH-2947` 系 = 味方キャラ１体 / `CH-5529` = 相手キャラ１体）→ 落档② 弹窗，**玩家选完 `applyEffect` 仍 unknown，只打印原文**，见表格「现状档位」列。

**归类口径**：① 零选择（全称量词「〜全て」，或作用对象由持有者位置/战斗状态定死，玩家无需选）
② 需选目标（「１体」类，玩家必须指定）③ 需选几何（「列１つ」类）。

### 3.1 noBattle 组（`バトル参加キャラに指定できない`）

| 卡号 | 卡名 | 类型 | 使用代償 / 时机 | 效果句（要点） | 归类 | 现状档位 | 备注（一句话） |
|---|---|---|---|---|---|---|---|
| CH-1071 / CH-1071A | ウルザ・プラナアイス「精密射撃」 | CH | `[宙][宙]`（cost=`["Sky","Sky"]`）· **相手ターン中に使用する** · 1ゲームに1回 | 相手キャラ**全て**はターン終了時までバトル参加キャラに指定できない | ① 全称 | ③ | 只在对手回合可用，而**全服没有任何「相手ターン中に使用する」判据**（grep 只在 abilities.php:208/231 的名字切分里出现）；目标在**对手 field**（跨座位） |
| CH-5329 | 根津 晴彦「空気の読めない『生涯の友』」 | CH | 无代償行 → `declarable=false` · **登場したとき** | このキャラと**同列の相手キャラ１体**は… | ② | —（不是宣言，进不了能力通道）| 诱发 + 同列几何 + 1体，三样叠加 |
| CH-2149 | レーニエ「名無しの子猫」 | CH | `declarable=false` · 登場したとき | 同列の相手キャラ１体は**次の相手ターン終了時**まで…；以降「名無しの子猫」效果不再处理 | ② | — | 跨回合定时（现有 `dur` 只有 turn/perm）+ 永久停止同名效果 |
| CH-0067 | せりか「男嫌い」 | CH | `declarable=false` · 自分の場からゴミ箱に置かれたとき | **男性キャラ全て**は… | ① 全称 + 性别 | — | 离场诱发；「男性キャラ全て」跨双方，`sex` 数据已回填（docs/43 T7-D1）但 selector 词表无 `sex` 过滤 |
| CH-1623 / CH-1623B | コロネ・ココ・ネココ「人畜無害」 | CH | `[日][日]` + 文本首句「自分のデッキを２枚破棄する」· **このキャラの参加しているバトル中に使用する** | 対戦キャラを未行動にする。**対戦キャラ**は…指定できない。バトルを中断する | ①（对象由 battle 状态定死）| ③ | 零选择但**只在战斗中**、还带 2 个副作用句（未行動 / 中断バトル）；AST 一整段 unknown |
| CH-2880 / CH-2880A | 雲戌亥 静「当主」 | CH | `[宙][宙]` · 相手ターン中に使用する · 1ターンに1回 | **元のＤＰが２以下のキャラ１体**は… | ② | ③（作用方未写 → `:3943` null）| 需要 DP 过滤（读原始 `dp`，不能读 `battleStat` 派生值） |
| CH-1361 / CH-1361A | 長谷川 柚子「優等生」 | CH | 青文字代償（`declarable=true`, `cost=[]`）· バトル中に使用する · 1ターンに1回 | **このバトル終了時**、同列の[花]属性ＡＰ≤４の味方バトル参加キャラ１体を未行動に。そのキャラは… | ② | ③ | 延后时点（バトル終了時）+ 同列/属性/AP 三重过滤 |
| CH-0321 / CH-0321A | 魔想 志津香「局地地震」 | CH | `[T][無]`（cost=`["T","Star"]`）· 相手ターン中に使用する | **列１つ**のキャラ全ては… | ③ 几何 | ③ | 需选列（`selection.kind` 目前只有 `card`，docs/45 §4.5 明写 `slot` 不在本期）；`[T]` 由 `:4141` 判 `r=0` |
| CH-5529 | エリナ…「電撃」 | CH | `[無]`（cost=`["Star"]`）+ 首句「自分のデッキを１枚破棄する」 | **相手キャラ１体**は…；ゲーム中、自分の「電撃」は同名キャラを2回以上指定できない；この特殊能力は**相手ターン終了時まで失われる** | ② | **②（真会弹窗）** | 命中 `:3937`+`:3941`（相手キャラ）；跨回合时长 + 「同名不再指定」选举限制 |
| EV-0583 | 寝言 | **EV** | 卡面 cost=`["Moon","Moon"]`（EX 口径）· 无时机限制 | **キャラ１体**はターン終了時まで… | ② | 不适用（EV 走「有卡宣言」：`:6794 parseEffect` → `applyEffect`，未知 → 原文）| **EV 不走能力三档**；作用方未写 → 现在连 selection 都构造不出；💡 它是「零额外条件 + 当回合失效」里最干净的一张，但仍需选目标 |
| EV-0760 | 雨宿り | **EV** | 卡面 cost=`["Flower","Flower"]` · 1ターンに1回 | 相手のゴミ箱のキャラ１体を**除外する**。**除外したとき**、そのカードと同名のキャラは… | ② + 条件 | 同上 | 两个时点（先除外，再以「除外したとき」为条件）；条件求值器 `triggerCondEval`（:2126）无此句式 |

### 3.2 noTargetOpp 组（`イベント・特殊能力の対象に指定できない`）

| 卡号 | 卡名 | 类型 | 使用代償 / 时机 | 效果句（要点） | 归类 | 现状档位 | 备注 |
|---|---|---|---|---|---|---|---|
| CH-2947 / CH-2947B / CH-2947K | 牧瀬 紅莉栖「＠ちゃんねらー」 | CH | 青文字代償（`cost=[]`）· 无时机限制 | 相手は、この特殊能力の宣言に対応して宣言できない。**味方キャラ１体**は…この特殊能力は失われる | ② | **②（真会弹窗）** | 命中 `:3937`+`:3942`（味方キャラ）；⚠️ 现状会弹窗、选完 `applyEffect` 仍 unknown → 只打印原文（**弹窗空转**）；另两句（相手不能对应 / 自毁）无实现 |
| CH-4231 / CH-4231A / CH-4231C | エリナ…「イカサマ」 | CH | 青文字代償（`cost=[]`）· 无时机限制 · 1ターンに1回 | **このキャラと同列のキャラ全て**は、ターン終了時まで相手のイベント・特殊能力の対象に指定できない | ①（同列由持有者 slot 定死）| ③ | 零选择；「同列」在本引擎=**同一座位自己的 AF↔DF 两格**（`battleSameCol` :1541，G↔J/H↔K/I↔L），目标含自己；⚠️ 「キャラ全て」未写 味方/相手 |
| CH-2823 | アスタルテ「祝福の接吻」 | CH | `[無]`（cost=`["Star"]`）· **自ターン中に使用する** · 1ターンに1回 | **キャラ１体**は、ターン終了時まで、相手のイベント・特殊能力の対象に指定できない | ② | ③（作用方未写）| 「自ターン中に使用する」同样无判据；作用方未写 → 需新口径才能选目标 |

### 3.3 桶⑤ 的池子规模（实测，用同一份 abilities.php）

| 口径 | 能力条目 | 卡数 |
|---|---:|---:|
| 文本含 `指定できない` | **148** | 148 |
| 其中含这两种 forbid 句（`バトル参加キャラに指定できない` / `対象に指定できない`） | **100** | 100 |
| 上一条里 `declarable===true`（= 真能走能力通道） | **28** | 28 |
| 上一条（28）里含 `全て` | **10** | 10 |
| 上一条（28）里含 `１体`（需选目标） | 13 | 13 |
| 上一条（28）里含 `列１つ`（几何） | 2 | 2 |

含 `全て` 的 10 条 = `CH-1071A, CH-1071, CH-0673B, CH-0673, CH-4231A, CH-4231, CH-4231C, CH-0321A, CH-0321, CH-2069`；
其中 `CH-0321/0321A` 同时带 `列１つ`（还要选列）→ **真正零选择全称 = 8 条**，
即 4 组卡：`CH-1071` ×2（相手ターン中に使用する）/ `CH-0673` ×2（隣接）/ `CH-4231` ×3（同列）/ `CH-2069` ×1（+牌库破弃句）；
**其中只有 `CH-4231` 系 3 条完全无附加条件**。

→ **结论与 docs/45 §4.4 同调**：桶⑤ 的可自动化集合极小（8 条），第一批必须按卡逐个收录，不可能「批量全开」。

## 4. 最小契约提案（可直接转任务卡）

### 4.1 结论先行

- **不需要新 op**：复用 `declare` / `respond` 的 `ability:{i,n}` 支路（预检 + 原子代償 + 三档分流全套现成）。
- **不需要新状态字段**：实例字段 `fb`（`{f,d}`）现成，`dur:'turn'` 现成，`clearTurnGrFb()`（:3161）现成，6 个读口全走 `charHasForbid()`（:3152）→ **写进去立刻生效，读侧一行都不用动**。
- **需要新增的只有三样**：① 一个共享写入 helper；② 一个目标集求值函数（或扩 `contSelectTargets`）；③ effects 层一个新动作 type `forbid` + 三处白名单同步。
- **跨回合时长（「次の相手ターン終了時まで」）第一批不做**；要做则需给 `fb` 项加到期字段（见 §4.5 第 14 条），现有 `dur` 两值（`turn`/`perm`）都不对。

### 4.2 要改的落点（函数级清单）

| # | 文件 / 函数 | 改什么 | 为什么 |
|---|---|---|---|
| 1 | `server/api.php` `case 'forbidEffect'` **:6111-6138** | 把写入体抽成 `forbidApply(array &$r, string $ts, array $ids, string $flag, string $dur, callable $log): int`（返回命中数）；op 侧改为调它 | 两边共用一份写入，防漂移（现写入体是 case 内联的） |
| 2 | `server/api.php` 新增 `forbidTargets(array $spec, array $r, string $srcSeat, array $src): ?array` | 返回 `[['seat'=>..,'i'=>..], ...]`，未知 `spec` 一律 `null`（同 `contSelectTargets` :1214 的「不猜」风格） | `applyEffect` 侧没有「目标集」概念（§1.3） |
| 3 | `server/rules/effects.php` `EFFECT_AUTO_TYPES` **:39** | 加 `'forbid'`；`effectStep()` 加 `case 'forbid'`（执行体只做「求目标 → 调 `forbidApply` → 记 log」，任何一步不满足就 `effectManual` 原文） | 让能力自动结算能一条链走完 |
| 4 | `server/api.php` `abilityZeroChoiceAst()` **:3906** | `$auto` 加 `'forbid'`（`unparsed`/`requires` 门保持不动） | 否则 forbid ast 永远落档③ |
| 5 | `server/api.php` `triggerCanAutoStep()` **:2441** | 同步 `forbid` 的判据（应拒绝，因为诱发侧还没有目标集来源）——或明确支持，二选一并写进契约 | 三处白名单副本必须同源 |
| 6 | `server/api.php` `abilityTargetSelection()` **:3937** | 零选择命中时优先走 ①，不要先构造 selection（**现状会误命中**，见 §3.2 CH-2947） | 修掉「弹窗空转」 |
| 7 | `data/ast_rules.json` / `tools/ast_check.js` | 新增 `forbid` 的 whitelist 词表（若走「整段定档」路线） | 标注-引擎同源守门 |

**第一批可以完全不动的**：`sanitize()`、`hideCard()`、`clearTurnGrFb()`、`charHasForbid()` 与 6 读口、`web/app.js`（前端已有能力宣言入口，`fb` 随正面场上卡下发）。

### 4.3 `applyEffect` 词表新增「forbid 动作」的最小形态（只给结构，不写实现）

```php
$ast = [
  'type' => 'forbid',                          // 新动作 type，进 EFFECT_AUTO_TYPES
  'flag' => 'noBattle' | 'noTargetOpp',        // 只允许这两个（复用 forbidEffect 的 flag 白名单 :3267）
  'dur'  => 'turn',                            // 第一批只产出 'turn'（'perm' 不给能力用）
  'who'  => 'opp' | 'self' | 'selfCol',        // 目标集，三值枚举（见下）
  'raw'  => '……能力原文……',                    // 降级时照抄，不猜、不删行
];
```

- `who:'opp'` → 对手 `field` 里 `layer==='char'` 且**正面**（`!empty($c['f'])`）的全部角色（跨座位，`$ts = chainSeat($seat)`）。
- `who:'self'` → 自己 `field` 的同口径集合。
- `who:'selfCol'` → 自己 `field` 里 `slot ∈ { 持有者 slot, battleSameCol(持有者 slot) }` 的角色（含自己）——
  即 CH-4231「このキャラと同列のキャラ全て」。**必须用 `battleSameCol()` :1541 的口径**（同座位 AF↔DF）。
- 与既有词表对齐的等价写法（更推荐，少造一套）：复用 `contSelectTargets()` :1218 的 spec
  `['side'=>'opp'|'both','geo'=>'any'|'adjacent'|'col','where'=>[],'n'=>null]`，代价是要给它补 `side:'opp'` 与 `geo:'col'` 两个取值（现有白名单 :1220/:1222 都没有）。
- **失败口径（写死）**：目标集为空、或 resolve 时任一 id 已不在目标座位 `field` → `effectManual(原文)`（与 effects.php:159 同款降级），**绝不部分执行**。

### 4.4 首批建议（≤5 张）

**建议只做 1 条规则 × 3 印刷：`CH-4231` / `CH-4231A` / `CH-4231C`「イカサマ」**

- 零选择：「このキャラと同列のキャラ全て」由持有者 slot 定死（`who:'selfCol'`）。
- 当回合失效：`ターン終了時まで` → `dur:'turn'`，`clearTurnGrFb()` 在 turnPass 清（:6389）。
- 无跨回合定时、无额外效果句、无代价卡（青文字代償 `cost=[]`）、无时机限制；唯一附加条件「１ターンに１回まで使用可能」**已由 `abilityTurnLimit` :3798 守**，不新增逻辑。
- 落点：`noTargetOpp`，目标在同座位（不跨座位），是这批里最容易验收的一张。

**同批不建议（各有硬理由）**：

| 卡 | 不同批做的理由 |
|---|---|
| CH-1071 / CH-1071A 精密射撃 | 「**相手ターン中に使用する**」全服无判据（要一并补时机制限），且目标是**对手座位**（跨座位） |
| CH-0321 / CH-0321A 局地地震 | 需选列：`selection.kind` 目前只有 `card`，docs/45 §4.5 明写 `slot` 不在本期；另有 `[T]` 代償 |
| CH-0673 / CH-0673B 秘密基地 | 「隣接」需 `fieldNeighbors` 跨座位几何；且原文「イベント・特殊能力の対象に指定できない」**没写「相手の」** → `noTargetOpp` 的 flag 语义要扩，属独立议题 |
| CH-2069 バーテンハニー | 多一句「自分のデッキを２枚破棄する」→ 需要 `discard from deck` 步（`effectStep` 的 `discard` :139 只截**自己手牌**） |
| CH-2880 / 2880A・CH-2823・CH-2947 系・CH-5529（②类） | 需选目标 → 必须走 selection 闭环，且「选完还得执行」是下一阶段；CH-2947/5529 现状还会**弹窗空转** |
| CH-5329 / CH-2149 / CH-0067 / CH-1361（诱发类） | `declarable=false`，走诱发引擎；`triggerTimingSteps()` :2032 只认 draw/discard/trash/rest/wakeup，新增时要连诱发侧一起做；且 CH-2149 是跨回合时长、CH-0067 是性别全称 |
| EV-0583 / EV-0760 | EV 走「有卡宣言」路（`:6794 parseEffect`），不进能力三档；EV-0583 零附加条件但**作用方未写**（选目标的候选范围无法确定，得先定「キャラ１体」默认范围的口径） |

### 4.5 风险 / 坑清单（每条一句话）

1. `EV-*` **不走能力通道**（有卡宣言 → `parseEffect` :6794 → `applyEffect`），改能力三档不会顺带修好 EV-0583/EV-0760。
2. 「相手ターン中に使用する」「自ターン中に使用する」**全服零判据**（grep 只命中 abilities.php 的能力名切分 :208/:231）→ 收 CH-1071 前必须补，否则玩家能在自己回合白用。
3. 白名单有**三份副本**（`EFFECT_AUTO_TYPES` effects.php:39 / `abilityZeroChoiceAst` :3906 / `triggerCanAutoStep` :2441），只改一处必然变成「能宣言但只打原文」或「能跑但预检拒」。
4. 「相手キャラ全て」**是否含对手盖伏卡**：`contSelectTargets` 明确跳过盖伏（:1248），而 `forbidEffect` 的 ids 校验（:3224）不看 `f`；建议按「只给正面角色」，因为盖伏卡会被 `hideCard` :555 剥掉 `fb`，写上去等于制造对手看不见的不可见状态。
5. 「同列」在本引擎 = **同一座位自己的 AF↔DF**（`battleSameCol` :1541），不含对手同列；CH-4231 若按别处口径算会把对手角色也算进去。
6. `clearTurnGrFb()` 清的是**双方**的 `d==='turn'` 项、且只在 `turnPass` :6389 那一次 → 别指望它区分座位，也别指望它在 `phaseNext` 触发。
7. `fb` 在盖伏（:555）、进 `stack[]`（:6002）、离开 field（:3479/:3482）时都会被清 → 自动化的目标必须是「resolve 时仍在场」的卡，写前要复检，写不进去就走降级。
8. **现状已有空转弹窗**：CH-2947/2947B/2947K、CH-5529 会命中 `abilityTargetSelection`（②档）弹窗，选完 `applyEffect` 仍 unknown → 只打印原文；做桶⑤ 时应顺手修掉这个口径。
9. `noTargetOpp` 只在「能力选目标」生效（:3949 候选过滤 + :3882 复检）→ 「不能成为对方**事件**的目标」这一半**没有任何守门点**（事件没有目标选择通道），别在文案里声称已拦住事件。
10. 「１ゲームに１回」「１ターンに１回」的守门只在能力通道（`chainAbilityEntry` ⑥⑦ :4146-4162），**诱发通道没有**这两条 → 同批别碰诱発类卡。
11. `forbidEffect` op **前端零入口**（app.js grep 无命中）→ 自动结算写 `fb` 之后玩家只能从 log 看到来源，本轮不必补 UI，但验收断言只能按 log 文案 + `fb` 字段断言。
12. flag 词表缺口：「サポートの対象に指定できない」（CH-0377/CH-1013/CH-5467 等）**没有对应 flag**（只 noBattle/noTargetOpp/noWakeup/noMove），不要拿 `noTargetOpp` 顶替。
13. 日志文案受 AGENTS §4 约束（禁「规则+数字」）且 `e2e TXT-01` 会扫 `api.php` 的字符串字面量 → 新写的 `forbidApply` 文案直接复用 :6131-6136 的 flag 文案表，**别带行号、别解释规则条文**。
14. 「次の相手ターン終了時まで」（CH-2149 / CH-5529）需要 `fb` 项带到期标记（例如加 `until:<turn.no>`），且 `dur` 现有两值都表达不了 → 第二批再谈，别先用 `perm` 凑（会变成永久，比不自动更糟）。
