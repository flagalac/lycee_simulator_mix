<?php
/**
 * Lycee Simulator Mix — Room API (polling based, no DB)
 * State: server/rooms/{RID}.json
 * Ops mirror original Unity classes: DeckLogic/TrashLogic/ExileLogic/HandLogic,
 * JankenDialog, RightClickMenu(Shuffle/Scry/ExileAll), MoveSceneManager(restart)
 */
declare(strict_types=1);
header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');
header('Cache-Control: no-store');

$ROOMS = __DIR__ . '/rooms';
if (!is_dir($ROOMS)) { mkdir($ROOMS, 0777, true); }
// v1.4：房间 GC（6h 无人使用即删除）。与 tools/clean_rooms.php 共用同一份实现，
// 避免「API 里一套阈值、CLI 里另一套」—— 那种分叉最后一定会有一边悄悄失准。
require_once __DIR__ . '/rooms_gc.php';
// docs/14 Phase 1：用户 / 卡组 / 会话的持久存储。房间状态**不**进这一层（临时态，6h 就被 GC）。
require_once __DIR__ . '/store.php';
// 卡库读取的唯一入口：四处规则文件共用一次 json_decode，但各自保留派生缓存。
require_once __DIR__ . '/rules/cards_repo.php';
// v4.0 自动结算（docs/28 §3.3）：效果 AST v0 —— parseEffect() 解析白名单、applyEffect() 执行。
// 放在独立文件里而不是塞进本文件：它只依赖 zones/log，不依赖房间锁与 auth，是唯一能被单测的一块。
require_once __DIR__ . '/rules/effects.php';
// 第四期 P2-a（docs/32 §9）：卡面「能力条目」结构化（lycee_card_abilities）。
// 能力对应（规则 1105 的第一类）必须判「这条能力能不能宣言」，判据只有这一份实现 ——
// api.php 绝不再从 eff 里解析一遍：两份解析器必然漂移，而漂移的表现是「UI 里能点、服务端拒」这种无从排查的死键。
// 该文件是纯函数库（require 不产生任何副作用），与 effects.php 刻意各读一份 cards.json（docs/32 §9 的理由）。
require_once __DIR__ . '/rules/abilities.php';
// T-029：JSON 序列化兜底。`json_encode()` 返回 false 时 `echo` 出去的是**空串** ——
// 前端 JSON.parse('') 直接抛，表现为「桌面不刷新」。出口一律走 lycee_json()（永不空串）。
require_once __DIR__ . '/json.php';

// D1：side（侧边区）是自制区，官方规则里不存在，本次彻底删除。
// ⚠️ 反向操作（从常量里删元素）比加元素更危险：加漏一处只是静默失效，删漏一处会让老前端仍在发的
// zone:'side' 走进「判非法直接 break」的分支 —— 卡既不移动也不报错，玩家只看到 UI 卡住。
// 所以 move / shuffle 都留了显式兜底（收编为 trash + 写日志），保证卡永远有明确去向。
// v2.4（docs/17 §3.1）：第 8 区「宣言区」decl。**必须进 ZONES，不许像 TAPPED 那样外挂** ——
// newZones() / sanitize() / move 的搜卡循环都是 foreach (ZONES)，加进来即自动覆盖三处；
// 外挂就得在 8 个遍历点各补一次，漏一处就是静默失效（v0.9 的老账，docs/16 §8）。
const ZONES = ['deck', 'hand', 'trash', 'exile', 'field', 'decl', 'shield'];
// 私密区：对非本人一律隐藏卡号，与 f 无关（draw 后手牌 f=true，但对手仍不可见）
// decl 不在此列：宣言区是**公开区**（双方都要能看见对面对应了什么），
// 幻影只是「本体在场/在墓」的视觉锚点，本身不含任何隐藏信息。
const PRIVATE_ZONES = ['deck', 'hand'];
// 第 7 区「横置区」（键名仍叫 tapped，改键名会让所有老房间与历史快照同时失效，docs/13 §3.2）：
// 它是卡效「横に置く」的**暂存区** —— 任何 layer 的卡都能进，r 恒为 1，不写 fromSlot，
// 与「已行动」**无任何关系**（已行动 = field 上的角色 r===1，由 pay 原地旋转产生、wakeup 解除）。
// 故意不入 ZONES：由所有遍历点显式 array_merge 接入，避免普通 move 把「横放」当成普通搬运看待。
const TAPPED = 'tapped';
// 官方 6 格位（持有者视角）：G/H/I = AF 前卫左中右，J/K/L = DF 后卫左中右（docs/09 §2.1）
const SLOTS = ['G', 'H', 'I', 'J', 'K', 'L'];
const ITEM_LIMIT = 1;   // 0240 519 行：一个角色同时只能装备 1 张道具
// 卡号格式白名单（SEC-1）：init 是全桌唯一造卡入口，卡号会被前端拼进 innerHTML（各种右键菜单标题），
// 不在这里卡死就是**存储型 XSS** —— A 装一套卡号含 <img onerror=...> 的卡组，B 右键那张卡即中招。
// 白名单只放行「字母数字-字母数字」：HTML 元字符（< > " ' & 空格 / =）天然全部出局。
// 放宽到允许 T1-A / N-1 这类占位号（e2e 与自定义代理卡在用），但不接受任何标点。
function validCardId(string $cid): bool {
    return (bool)preg_match('/^[A-Za-z0-9]{1,4}-[0-9A-Za-z]{1,7}$/', $cid);
}
// 卡号前缀 → 层：服务端不加载卡库，卡号自带类型。CH=角色 AR=场地 IT=道具，其余（EV 等）归 other
function cardLayer(string $cid): string {
    $p = strtoupper(substr($cid, 0, 2));
    if ($p === 'CH') return 'char';
    if ($p === 'AR') return 'area';
    if ($p === 'IT') return 'item';
    return 'other';
}
/**
 * 一张卡的**费用点数**（docs/31 §2.4）：读 web/cards.json 的 cost 数组长度。
 *
 * 为什么这一步必须留在服务端：`needsCost` / `paid` 是「能不能结算」的判据，前端算等于让玩家自己
 * 声明「我这张是免费卡」—— 那和直接把 paid 交给前端改没有区别。
 *
 * 这里刻意只取**数组长度**，不碰属性颜色（本期不校验颜色，docs/31 §5）。卡号不在库 / 卡库读不到
 * → 返回 0（= 免费）。这是唯一不会把人卡死的退化：免费卡当场 paid=true，付费卡照样等 payCost。
 */
function cardCostCount(string $cid): int {
    $c = cardRecord($cid);
    if ($c === null) return 0;
    $cost = $c['cost'] ?? null;
    return is_array($cost) ? count($cost) : 0;
}
// 卡库全表（唯一入口）。做成独立函数是为了让「同名判定」能一次遍历全表，
// 而不是在 cardRecord 里再加一个静态变量 —— 两份缓存迟早有一份忘了刷新。
function cardRecords(): array {
    return lycee_cards_all();
}
// 卡号 → 整条卡数据（唯一入口：所有需要读 cards.json 字段的函数都走这里，共用同一份 static 缓存）。
// 为什么统一：cardCostCount / cardCostInfo / cardDmg / cardAbility 各读一遍文件的话，
// 迟早有一处忘了刷新缓存，或对「字段缺失」的处理口径不一致 —— 那类不一致不会报错，只会静默算错。
//
// 2026-12-11：**先看房间级缓存** `$GLOBALS['CARD_DATA_OVERRIDE']`（由 roomCardMeta() 从房间的
// `cardData` 装填）。理由见 roomCardMeta()：对局开始后，一局用到的卡是**确定的那些**，没有理由
// 每张手牌上场都重新解 5.4MB 的 cards.json。override 里没有的卡（占位号 / 客户端乱传的卡号）
// 才退回全库读取 —— 这样“游戏内卡”走房间缓存，“库外卡”走原路径，两条都保留。
function cardRecord(string $cid): ?array {
    $ov = $GLOBALS['CARD_DATA_OVERRIDE'] ?? null;
    if (is_array($ov) && array_key_exists($cid, $ov)) {
        $c = $ov[$cid];
        return is_array($c) ? $c : null;
    }
    $cards = cardRecords();
    $c = $cards[$cid] ?? null;
    return is_array($c) ? $c : null;
}
/* ── 同名判定（规则 256-262 / 1406）—— 服务端权威版 ───────────────────────
   前端 web/engine/validate.js 有一份软提示版（normName / buildAlias）。这里必须**另有一份**：
   前端的拦截只对「老实前端」有效，绕过它直接发 move/declare 就能让同名角色同时在场的漏洞，
   正是本次要补的服务端缺口。两份的口径必须一致，所以下面逐条对应：
     · 卡名 = cards.json 的 `n`（キャラクター名＋サブネーム 已在同一字符串里，规则 254）
     · 记载同一即同名；汉字/假名/片假名各自不同、符号半角全角不判（256-260）→ 只做已知变体归一
     · 旧版コンバージョン：在场期间与构成角色视为同名（docs/08 §6.3-3）→ 别名表直接比对
   返回 null = 查不到这张卡（缺数据一律放行：软辅助纪律，绝不把正常操作变成死键）。 */
function normCardName(string $s): string {
    // 采集数据里「リ-スリット」与「リースリット」混用（CH-5153C）—— 唯一登记在案的 OCR 变体
    return $s === 'リ-スリット・ノエル' ? 'リースリット・ノエル' : $s;
}
// 该卡的旧版コンバージョン别名（在场期间与构成角色视为同名，docs/08 §6.3-3）。
// 只读这一张卡的 eff，**不遍历全库** —— 别名关系本身是星形的一层，直接在两张卡之间比对就够
// （见 roomSameName）。遍历 9728 张做并查集虽然正确，但每个 HTTP 请求都要重算一次（PHP 的
// static 不跨请求），等于把一次卡名读取放大成一次全库扫描。
function cardNameAliases(string $cid): array {
    $c = cardRecord($cid);
    if ($c === null) return [];
    $eff = sstr($c['eff'] ?? '');
    if ($eff === '' || strpos($eff, 'コンバージョン') === false) return [];
    $out = [];
    if (preg_match_all('/コンバージョン\s*([^\s\[\]]+)/u', $eff, $m)) {
        foreach ($m[1] as $one) {
            $a = normCardName((string)$one);
            if ($a !== '') $out[$a] = true;
        }
    }
    return array_keys($out);
}
/* ── 房间级卡信息缓存（2026-12-11）──────────────────────────────────────────
   问题：`cards.json` 5.4MB / 9728 张；PHP 的 static 不跨请求，所以任何一次需要卡名的请求
   （最典型是每次「手牌上场」）都会重新读+解码整库（本机实测约 95ms）。
   但一局用到的卡是**确定的**：卡只从 `init` 的卡组表进来，之后只在区内搬。
   → 在第一次需要卡数据的 op 时，把**当前房间里出现的卡**的整条记录存进房间状态
     `cardData`（cid → record|null），并装填到进程级 override；之后所有 cardRecord() 直接命中，
     不再读全库。老房间第一次也会补建（一次），init 重装卡组后失效重建。
   为什么存整条记录而不是只存卡名：cost/a/dmg/ap/dp/sp 都走 cardRecord；只存名字的话
   declare/战斗仍会退回全库读，等于没解决。整条记录平均 ~307 字节，一局 120 张约 36KB。
   ⚠️ 它包含双方卡组的卡名/卡号信息，`sanitize()` 必须整键剥掉（与 deck 同一隐私级别）。
   ⚠️ 它是**派生数据**：不放进 hist 快照；undo 后只失效标记，下一次重建时补齐。 */
function roomCardMeta(array &$r): void {
    if (!empty($r['cardDataOk'])) return;
    $map = (isset($r['cardData']) && is_array($r['cardData'])) ? $r['cardData'] : [];
    foreach (['1', '2'] as $p) {
        foreach (array_merge(ZONES, [TAPPED]) as $zn) {
            foreach (($r['zones'][$p][$zn] ?? []) as $c) {
                if (!is_array($c)) continue;
                $cid = sstr($c['c'] ?? '');
                if ($cid !== '' && !array_key_exists($cid, $map)) $map[$cid] = cardRecord($cid);
                // 叠放子卡也缓存：stack 里的 c 同样可能被查询（叠放是手动桌面操作）
                if (!empty($c['stack']) && is_array($c['stack'])) {
                    foreach ($c['stack'] as $sc) {
                        $sid = is_array($sc) ? sstr($sc['c'] ?? '') : '';
                        if ($sid !== '' && !array_key_exists($sid, $map)) $map[$sid] = cardRecord($sid);
                    }
                }
            }
        }
    }
    $r['cardData'] = $map;
    $r['cardDataOk'] = true;
    cardMetaApply($map);
}
// 把房间缓存装填进进程级 override。loadRoom 与 roomCardMeta 共用这一处，
// 避免「先设数据、忘了设 eff」这种两处各写一半的漂移。
function cardMetaApply(array $map): void {
    $GLOBALS['CARD_DATA_OVERRIDE'] = $map;
    $eff = [];
    foreach ($map as $cid => $rec) {
        if (!is_array($rec)) continue;                 // 占位号：没有原文
        // 没有 eff 字段也写空串：否则效果解析会误以为“缓存里没有这张卡”而退回读全库
        $eff[(string)$cid] = array_key_exists('eff', $rec) ? sstr($rec['eff']) : '';
    }
    $GLOBALS['CARD_EFF_OVERRIDE'] = $eff;
}
// 单张卡的「同名判定原料」：房间缓存优先；缓存里没有（老房间 / 库外卡号）才读全库。
function roomNameEntry(array $r, string $cid): ?array {
    $map = (isset($r['cardData']) && is_array($r['cardData'])) ? $r['cardData'] : null;
    $rec = null;
    if ($map !== null && array_key_exists($cid, $map)) {
        $rec = $map[$cid];
        if (!is_array($rec)) return null;           // 已知「卡库没有这张」（占位号）
    } else {
        $rec = cardRecord($cid);
        if ($rec === null) return null;
    }
    $n = normCardName(sstr($rec['n'] ?? ''));
    if ($n === '') return null;
    return ['n' => $n, 'al' => cardNameAliases($cid)];
}
// 房间感知的同名判定。与前端 validate.js 的 union-find 口径等价（别名关系是星形的一层），
// 只是原料优先取房间缓存。
function roomSameName(array $r, string $cidA, string $cidB): bool {
    $ea = roomNameEntry($r, $cidA); $eb = roomNameEntry($r, $cidB);
    if ($ea === null || $eb === null) return false;
    if ($ea['n'] === $eb['n']) return true;
    foreach ($ea['al'] as $x) if ($x === $eb['n'] || in_array($x, $eb['al'], true)) return true;
    foreach ($eb['al'] as $x) if ($x === $ea['n']) return true;
    return false;
}
/**
 * 卡号 → DMG（ダメージ）。返回 null = 数据缺失（调用方按「不猜」处理，绝不默认成 0 或 ap）。
 *
 * 规则依据：`1874`「攻撃キャラのＤＭＧの値がデッキへのダメージです」。
 *
 * ⚠️ **`dmg` 是独立字段，不是 `ap` 的派生值**（Master 2026-12-08 裁决）：
 *   · OVERTURE（本作）卡面不印 DMG，其值恒等于「元のＡＰ」，所以当前数据里 `dmg === ap`；
 *   · 但**导入 LO（旧版）卡时会出现 `ap != dmg`**，所以绝不能在这里写成 `return ap`——
 *     那样 LO 卡会静默算错伤害，且没有任何报错。
 *   · 也**不要**退回 `ap` 做兜底：数据缺失就该让调用方走「提示原文」，
 *     静默顶替 = 替玩家猜一个数值（AGENTS §0）。
 */
function cardDmg(string $cid): ?int {
    $c = cardRecord($cid);
    if ($c === null) return null;
    $d = $c['dmg'] ?? null;
    if ($d === null || !is_numeric($d)) return null;
    return (int)$d;
}
// 卡号 → cost[] / a[] / ex（P1 费用匹配用）。返回 null = 卡不在库（调用方按「数据缺失」处理）。
// ex = 该卡被破弃时产生的**成本点数**（2005 版规则 p12「支払われるコストの量は破棄するカードのEXの値です」）。
// ex 缺失 / 非数字 → null（**缺数据不猜**：绝不许静默按 1 点算，见 Master 2026-12-24 裁决 1-C）。
function cardCostInfo(string $cid): ?array {
    $c = cardRecord($cid);
    if ($c === null) return null;
    $cost = isset($c['cost']) && is_array($c['cost']) ? array_values($c['cost']) : [];
    $a    = isset($c['a'])    && is_array($c['a'])    ? array_values($c['a'])    : [];
    $ex   = null;
    if (isset($c['ex']) && is_numeric($c['ex'])) { $ex = (int)$c['ex']; if ($ex < 0) $ex = 0; }
    return ['cost' => $cost, 'a' => $a, 'ex' => $ex];
}
/**
 * 小规模最大流（Edmonds-Karp，邻接矩阵版）：节点 0 = 源点，n-1 = 汇点，中间是卡与需求属性。
 * 规模极小（支付卡 ≤ 几十张、需求属性 ≤ 6 个）⇒ 矩阵版最不容易写错，也不用装依赖。
 * ⚠️ `$cap` 走**引用**：调用方要用跑完后的残量算「还差几点」（PHP 数组默认按值传参，
 *    传值的话残量留在函数里、外面的矩阵纹丝不动 ⇒ 提示会写成「还差全部点数」）。
 */
function costFlowMax(array &$cap, int $n): int {
    $flow = 0;
    while (true) {
        $prev = array_fill(0, $n, -1);
        $prev[0] = 0;
        $q = [0];
        while (count($q) > 0 && $prev[$n - 1] < 0) {
            $u = array_shift($q);
            for ($v = 0; $v < $n; $v++) {
                if ($prev[$v] >= 0 || $cap[$u][$v] <= 0) continue;
                $prev[$v] = $u;
                $q[] = $v;
            }
        }
        if ($prev[$n - 1] < 0) break;               // 汇点不可达 ⇒ 增广路用尽
        $df = PHP_INT_MAX;
        for ($v = $n - 1; $v !== 0; $v = $prev[$v]) {
            $w = $prev[$v];
            if ($cap[$w][$v] < $df) $df = $cap[$w][$v];
        }
        for ($v = $n - 1; $v !== 0; $v = $prev[$v]) {
            $w = $prev[$v];
            $cap[$w][$v] -= $df;
            $cap[$v][$w] += $df;
        }
        $flow += $df;
    }
    return $flow;
}
/**
 * P1 费用匹配（**EX 口径**，Master 2026-12-24 裁决 1-A/1-B/1-C）：要求的 cost[] 能否被 $aList（每张支付卡一条）满足。
 *
 * 2005 版规则 p12「使用代償：コスト」逐字：
 *   「支払われるコストの量は破棄するカードのEXの値です」            ← 量 = 该卡 ex 值
 *   「支払われるコストの属性は破棄するカードの属性全てです」        ← 质 = 该卡 a[] 全部
 *   【NOTES】「支払われたコストは余剰しても、他の処理に使い回せません」← 允许超额、余剰不得挪用
 * 旁证：FAQ「破棄ＥＸ２の…２コスト、可按不同属性分别支付」⇒ **一张卡的点可以拆到多个属性**。
 *
 * 这不是「多重集包含」能表达的 —— 它是**分配问题**（每张卡的点分给各属性），
 * 所以判据用**最大流**：源点 → 卡(容量 ex) → 需求属性(容量 ∞) → 汇点(容量 need_X)。
 * 满流 = 需求总点数 ⇒ 可付。
 * 🚨 **禁止改回顺序贪心**（旧口径「先扣精确属性、再把 Star 交给剩余属性」）：
 *   需求「雪1 + 無属性1」、只有一张 EX=2 的 a=[雪,月] 的卡 ⇒ 正确结论是**可付**
 *   （1 点给雪、1 点给無属性）；贪心会先把 2 点全塞给雪 → 误拒。
 *
 * ⚠️ `Star`（無属性）的两个方向**相反**，不要反推（规则 282/283/285）：
 *   · 需求侧：`Star` 需求可被**任意属性**满足（282/285）⇒ 卡有属性就能连到 Star 需求点；
 *   · 支付侧：無属性卡**只能**满足無属性需求（283）⇒ 支付侧的 Star 卡**不接**普通属性需求点。
 *
 * $aList 每条 = ['a' => [属性...], 'ex' => int|null]（每张支付卡一条）。
 * ex = 0 / 缺失 ⇒ 该卡贡献 **0 点**（不可用于支付任何成本；缺数据不猜，不许静默按 1 点算）。
 * 余剰不得挪用 ⇒ 调用方必须**按每条宣言各自**结算，不能跨条池化。
 * 返回 '' = 满足；非空 = 给玩家看的拒绝原因（**不含规则行号**，文案铁律 §4）。
 */
function costMatchError(array $need, array $aList): string {
    // ── 需求侧：属性多重集，每符号 1 点（'Star' = 無属性需求，需求侧通配）──
    $needCount = []; $needOrder = [];
    foreach ($need as $s) {
        $s = (string)$s;
        if ($s === '') continue;
        if (!isset($needCount[$s])) $needOrder[] = $s;
        $needCount[$s] = ($needCount[$s] ?? 0) + 1;
    }
    if (!$needCount) return '';                    // 零费用宣言：不需要支付
    $needTotal = 0; foreach ($needCount as $n) $needTotal += $n;
    // ── 支付侧：每张卡给出 ex 个点，点可拆分到该卡的各个属性 ──
    $cards = [];
    foreach ($aList as $one) {
        if (!is_array($one)) continue;
        $ex = (isset($one['ex']) && is_numeric($one['ex'])) ? (int)$one['ex'] : 0;
        if ($ex <= 0) continue;                    // EX=0 / 缺 ex ⇒ 贡献 0 点（不猜）
        $attrs = [];
        foreach ((array)($one['a'] ?? []) as $s) {
            $s = (string)$s;
            if ($s !== '') $attrs[$s] = true;
        }
        if (!$attrs) continue;                     // 没有属性 ⇒ 产生不了任何属性的成本
        $cards[] = ['ex' => $ex, 'attrs' => array_keys($attrs)];
    }
    // ── 建图：源点 → 卡(ex) → 需求属性(∞) → 汇点(need_X) ──
    $dIdx = []; $dList = [];
    foreach ($needOrder as $d) { $dList[] = $d; $dIdx[$d] = 1 + count($cards) + count($dIdx); }
    $n = 1 + count($cards) + count($dList) + 1;
    $sink = $n - 1;
    $cap = [];
    for ($i = 0; $i < $n; $i++) $cap[$i] = array_fill(0, $n, 0);
    $INF = 1000000;
    foreach ($cards as $i => $c) {
        $cap[0][1 + $i] = $c['ex'];
        foreach ($c['attrs'] as $a) {
            if (isset($dIdx[$a])) $cap[1 + $i][$dIdx[$a]] = $INF;
        }
        // Star 需求（無属性需求）：任何属性的点都能满足 ⇒ 卡有属性就能连上
        if (isset($dIdx['Star'])) $cap[1 + $i][$dIdx['Star']] = $INF;
    }
    foreach ($dList as $d) $cap[$dIdx[$d]][$sink] = $needCount[$d];
    $flow = costFlowMax($cap, $n);
    if ($flow >= $needTotal) return '';            // 付得清（余剰允许，但不得挪用）
    // 不足：各需求属性还缺的点数（残量 = need_X − 已流入量）
    $want = []; $lack = 0;
    foreach ($dList as $d) {
        $rest = $cap[$dIdx[$d]][$sink];
        for ($i = 0; $i < $rest; $i++) $want[] = $d;
        $lack += $rest;
    }
    if ($lack <= 0) $lack = $needTotal - $flow;
    return '支付的属性不足：还需要 ' . $lack . ' 点（' . implode('、', $want) . '）';
}

function fail(string $msg, int $code = 400): void {
    http_response_code($code);
    echo json_encode(['ok' => false, 'err' => $msg], JSON_UNESCAPED_UNICODE);
    exit;
}
function body(): array {
    $raw = file_get_contents('php://input');
    $j = json_decode($raw ?: '[]', true);
    return is_array($j) ? $j : [];
}
// 数组/对象转 string 会抛 "Array to string conversion" Notice 并污染 JSON 响应，统一走这里
function sstr($v): string { return is_scalar($v) ? (string)$v : ''; }
function rid(): string {
    $a = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
    do {
        $s = '';
        for ($i = 0; $i < 4; $i++) $s .= $a[random_int(0, strlen($a) - 1)];
    } while (file_exists($GLOBALS['ROOMS'] . "/$s.json"));
    return $s;
}
function loadRoom(string $id): ?array {
    $f = $GLOBALS['ROOMS'] . "/$id.json";
    if (!preg_match('/^[A-Z0-9]{4}$/', $id) || !is_file($f)) return null;
    $fp = fopen($f, 'r+');
    flock($fp, LOCK_EX);
    $r = json_decode(stream_get_contents($fp), true);
    if (!is_array($r)) { flock($fp, LOCK_UN); fclose($fp); return null; }
    migrateZones($r);
    // v1.3 新增键的懒补：放在 loadRoom 而不是 applyOps，因为 act=state 也要下发 turn
    // （前端读 state.turn.phase 画阶段条），只在 op 路径补会让观战/对手视角拿到 undefined。
    ensureTurn($r);
    ensureMode($r);     // 规则模式（auto/manual）：缺键一律 manual，老房间不会凭空变严
    ensureWakeup($r);   // 含老房间 'warmup' → 'wakeup' 的兼容读取
    ensureChain($r);    // v4.0：老房间没有 'chain' 键 → 补 null（读的时候照样一律 ?? null）
    ensureTriggers($r); // v4.0：老房间没有 'triggers' / 'triggerState' 键 → 补空结构
    ensureGameUse($r);  // 对局级计数：老房间缺 gameUse 键 → 补三张空子表（declare/effect/stack）
    ensureSelection($r); // S1：老房间缺 selection 键 → 补 null（仿 ensureGameUse / ensureChain）
    // 房间级卡缓存装填（2026-12-11）：把本房间已经缓存过的卡记录设成**本请求**的 override，
    // 之后 cardRecord()/效果解析全部命中缓存，不再读 5.4MB 全库。
    // 老房间没有 cardData → override 为空，仍走全库；下一次需要卡数据的 op 会补建一次。
    cardMetaApply((isset($r['cardData']) && is_array($r['cardData'])) ? $r['cardData'] : []);
    // M7 → v1.4：6h 无活动 = 死房间，**直接删除**。
    // 旧版是 rename 到 _archive/「归档」，但归档只把垃圾从一个目录搬到另一个，
    // 磁盘照样涨，而且从来没人去捞 —— Master 2026-10-30 裁决改为删除。
    // purgeRoomFile 自带 EX|NB 锁：这里必须先解锁释放句柄，否则同一进程的第二次 fopen 拿不到锁。
    $la = (int)($r['lastActive'] ?? time());
    if (time() - $la > ROOM_TTL) {
        flock($fp, LOCK_UN); fclose($fp);
        purgeRoomFile($f);
        return null;
    }
    $r['_fp'] = $fp; // keep locked until saveRoom/unlock
    return $r;
}
function saveRoom(array &$r): bool {
    $id = $r['id'];
    $r['lastActive'] = time(); // M7：每次落盘刷新活动时间戳
    // §12.3-③：落盘前把明文 token 换成 sha256，明文只活在这次请求的内存里。
    // 只在「当前值仍是那份明文」时才换 —— leave 已经把座位置 null，这里不能把它复活。
    foreach (['1', '2'] as $p) {
        $pt = sstr($r['_tok'][$p] ?? '');
        if ($pt !== '' && ($r['tokens'][$p] ?? null) === $pt) $r['tokens'][$p] = tokenHash($pt);
    }
    unset($r['_tok']);   // 纯内存标记，绝不落盘（sanitize 也一并 unset，双保险）
    if (isset($r['_fp']) && is_resource($r['_fp'])) {
        $fp = $r['_fp'];
        unset($r['_fp']);
    } else {
        $fp = fopen($GLOBALS['ROOMS'] . "/$id.json", 'c+');
        flock($fp, LOCK_EX);
    }
    // ⚠️ 顺序铁律（T-029）：**先编码、后截断**。原来是 ftruncate(0) 之后才 json_encode ——
    // 编码一旦返回 false，写进去的就是空文件，下一次 loadRoom 读空 → 「房间不存在」，
    // 玩家看到的是「对局没了」，而不是「保存失败」。失败路径绝不许动盘上的旧数据。
    $json = json_encode($r, JSON_UNESCAPED_UNICODE);
    if (!is_string($json) || $json === '') {
        // 救一次：非法 UTF-8 换成 U+FFFD（坏字节被改写，但整局仍可继续）
        $json = json_encode($r, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR);
    }
    if (!is_string($json) || $json === '') {
        flock($fp, LOCK_UN); fclose($fp);
        $r['id'] = $id;
        unset($r['_fp']);
        return false;
    }
    ftruncate($fp, 0); rewind($fp);
    fwrite($fp, $json);
    fflush($fp);
    flock($fp, LOCK_UN); fclose($fp);
    $r['id'] = $id;
    unset($r['_fp']);
    return true;
}
function unlockRoom(array $r): void {
    if (isset($r['_fp']) && is_resource($r['_fp'])) { flock($r['_fp'], LOCK_UN); fclose($r['_fp']); }
}
/* 落盘失败即当场拒绝（T-029 增量）：saveRoom() 返回 false 时盘上是**旧数据**，
   若照样回「成功」，客户端看到状态前进、重进房间却退回上一步 —— 那是最难复现的一类对局错乱。
   ⚠️ 失败路径里**不要**再调 unlockRoom()：saveRoom 已经解锁关句柄并 unset(_fp)，重复解锁是空操作，
   但更糟的是它给了「还有锁要放」的错觉。fail() 自己 exit，之前只要不再碰锁即可。
   文案不写「请重试」：序列化异常重试也救不回来，玩家需要知道的是「这步没生效」。 */
function saveRoomOrFail(array &$r): void {
    if (!saveRoom($r)) fail('保存失败（序列化异常），本次操作未生效');
}
// 轮询也算「有人用」。没有这一步，两个玩家开着牌桌各自思考 6 小时没碰牌，
// 房间就会被 GC 当成死房间删掉 —— 「6h 没人用」的「用」必须包含「在看」。
// 节流 60s：桌面轮询是 700ms 一次，每次都落盘等于把只读请求变成写放大。
function touchRoom(array &$r): void {
    if (time() - (int)($r['lastActive'] ?? 0) < 60) return;
    // 这里是**唯一**允许忽略 saveRoom() 返回值的地方：它只是刷新 lastActive 的尽力而为写，
    // 失败最坏后果是这间房早几分钟被 GC 看见（玩家稍后再轮询一次就补上了）。
    // 反过来，若在这里 fail()，一次纯读请求会变成「看一眼桌面就报错」。
    saveRoom($r);
}
function newRoom(string $name, string $pass): array {
    return [
        // v 直接写 4：新房间按当前 schema 建，不必再走一遍懒迁移（migrateZones 早退）
        // v4（docs/13）：[T] 改为原地旋转，横置区回归「卡效横放暂存」。
        'id' => rid(), 'name' => $name, 'pass' => $pass, 'rev' => 1, 'v' => 4,
        'players' => ['1' => null, '2' => null],   // name per seat
        'tokens' => ['1' => null, '2' => null],    // auth token per seat
        'first' => 0, 'janken' => ['1' => null, '2' => null],
        'nextId' => 1, 'log' => [],
        'zones' => ['1' => newZones(), '2' => newZones()],
        // v1.3 P1-A：回合/阶段状态。**公开信息** —— sanitize 必须保留，否则对手看不到「现在是谁的回合」。
        //   no  = 回合数，从 1 起算，交棒时 ++（规则 944-953）
        //   tp  = 回合プレイヤー（规则 957-960），另一方即 NTP
        //   phase = start|main|end，只能由玩家点「下一阶段」推进
        //   drawn = 本回合的抽牌手順是否已执行（规则 1005/1007 一回合一次）。
        //     它不是「软提示」而是服务端状态：v1.3 只靠前端隐藏按钮，同一次开始阶段里
        //     玩家连点几次就抽几次（真发包绕不过去），且对端看不到「已经抽过了」。
        //     ⚠️ 字段名刻意叫 drawn 而不是 warmupDone：老房间的键叫 'warmup'，W-08 用 /warmup/
        //     做「老键绝不能下发」的哨兵正则；一旦字段名里带上 warmup，哨兵会被自己人打红。
        'turn' => ['no' => 1, 'tp' => '1', 'phase' => 'start', 'drawn' => false,
                   /* pending（2026-12-24 裁决，docs/46 §3.4）：回合开始的重置确认。
                      null            = 无待决策
                      ['type'=>'wakeup', 'seat'=>新TP, 'ts'=>毫秒] = 等待「是否自动重置全部」
                      ['type'=>'partial', ...]                     = 玩家选了部分重置：
                            逐张 wakeup 入口开放、仍不进 main，等 wakeupDone 才进主要阶段
                      ⚠️ 只有 auto 模式会产生它；manual 模式（纯手动桌面）永远为 null —— 老流程一字不变。 */
                   'pending' => null],
        /* 规则模式（本次新增）：auto = 服务端按规则守门（阶段/宣言权、费用原子化、搬运收敛、
           双边主阶段窗口）；manual = 纯手动桌面（不拦这些，但**同名登场**仍判 —— 规则 1406 是
           登场条件，且房间卡缓存让它没有额外成本，见 roomCardMeta）。
           ⚠️ **默认 manual 是刻意的**：本字段出现之前建的房间、以及测试/工具脚本直接 act=create 建的房间
           都没有它，全都会落进 manual —— 这样老房间与回归基线不会因为一个新开关凭空变红。
           生产前端建房时按顶栏开关显式传 auto（见 app.js 建房调用）。 */
        'mode' => 'manual',
        // v1.3 P0-1 术语更正：本回合已「唤醒」过的角色 id；规则 997 禁止同一角色两次。
        //  唤醒（990/994/997）= 已行动 → 未行动（field 上原地 r 1 → 0，见 op 'wakeup'）
        //  抽牌（1002/1005）  = 卡组から 2 枚抽牌 —— 是另一个手順，见 op 'warmup'
        //  v1.2 把前者叫成了后者，属规则事实错误，本轮纠正。
        // ⚠️ 磁盘兼容红线：老房间落盘的是 'warmup' 键，读取一律走 ensureWakeup() 双读，写入只写 'wakeup'。
        'wakeup' => ['1' => [], '2' => []],
        'tokensUi' => [],
        'revealed' => [], 'hist' => ['1' => [], '2' => []], 'opSeq' => ['1' => 0, '2' => 0], 'lastActive' => time(),
        // v4.0（docs/28 §3.1）：自动结算连锁。**空链 = null**（不是空对象/空数组）。
        // 公开信息：双方都要看到一个「现在轮到谁、还能不能对应」的窗口，所以它不进 PRIVATE_ZONES，
        // sanitize 原样下发。老房间没有这个键 → 读取一律走 chainOf()，那里把缺键当 null。
        'chain' => null,
        // v4.0 第四期：战斗。**没有战斗 = null**。与 chain 并列（一次战斗里可以有多条链，
        // 战斗本身不是链的一种）。公开信息：双方都要看到「谁在打谁、轮到谁表态」。
        // 老房间没有这个键 → 读取一律走 battleOf()，缺键当 null。
        'battle' => null,
        // v4.0 第五期：予約（docs/36 p10，Master 裁决 D7）。
        // 形状：{ '<owner>': [ {k:类型, key:细分, n?:枚数}, ... ] }，owner = `c:<角色实例i>` / `p:1`|`p:2`。
        // **临时信息**：支付宣言处理完就由 reserve 的 clear 清掉，不跨回合持久。
        'reserve' => [],
        // v4.0 诱発引擎（规则 0902，两阶段队列 + 回合内次数/リカバリー状态）。
        // 内部状态：sanitize() 剥离，不回传给前端；进 hist 快照，随 undo 回滚。
        'triggers' => [],
        'triggerState' => ['once' => [], 'recovery' => []],
        // 对局级使用计数（整局不归零，按玩家分开；三张子表语义互不混用，见 ensureGameUse 注释）
        'gameUse' => ['declare' => [], 'effect' => [], 'stack' => []],
        // S1（docs/45 §4.5）：玩家选目标 → 服务端执行的中间态。**没有待答 = null**（不是空对象）。
        // 与 chain/battle 并列：只有一条待答时存在，回答成功/换阶段/交棒时清空。
        // 老房间缺键 → loadRoom 里 ensureSelection() 补 null；进 hist 快照键 'sl'，随 undo 回滚。
        'selection' => null,
    ];
}
function newZones(): array {
    $z = [];
    foreach (ZONES as $zn) $z[$zn] = [];
    $z[TAPPED] = [];   // 横置区不在 ZONES 里，必须显式建，否则新房间到处都是 Undefined index
    return $z;
}
function mkcard(array &$r, string $cid, bool $face = false): array {
    return ['i' => $r['nextId']++, 'c' => $cid, 'f' => $face, 'r' => 0];
}

/* ---------- card visibility: opponent hides ids of facedown/hand cards ---------- */
// $revealed=true 表示此卡正被 reveal 公开（在 expiresRev 之前对手/观战亦可看卡号）
function hideCard(array $card, bool $mine, bool $revealed = false, string $zone = ''): array {
    $priv = in_array($zone, PRIVATE_ZONES, true);   // 私密区不因 f=true 而公开
    if ($mine || $revealed || (!$priv && !empty($card['f']))) return $card; // 自己/被公开/公开区已翻开 均可见
    $o = $card;
    $o['c'] = null;            // 信息隐藏：只露张数与牌背，绝不回传卡号
    // 隐藏卡不泄露计数标记与叠放内容。
    // ⚠️ 数值字段（ap/dp/sp/dmg）也一并清掉：**当前**卡实例只存 {i,c,f,r,slot,layer} 不带数值，
    //    数值走 cards.json 按 c 回查；但只要有一天有人把数值缓存进卡实例（战斗系统很可能这么做），
    //    这里不写就会把盖伏角色的攻防与 DMG 白送给对手 —— 而卡号已经被置 null 了，玩家根本不知道自己漏了。
    //    这是「防将来」的一行，不是当前有 bug。
    unset($o['m'], $o['stack'], $o['ap'], $o['dp'], $o['sp'], $o['dmg'], $o['cont'], $o['gr'], $o['fb'], $o['et'], $o['bs']);
    // cont 声明含 host / slot / selector 目标模式：盖伏时一并剥掉，避免泄露宿主格位与能力结构。
    // gr / fb / et 为实例级能力获得/丧失、禁止标记与本回合登场标记：盖伏时一并剥掉。
    return $o;
}
/* ---------- 卡数值读取约定 ----------
   卡实例**不存数值**（见 mkcard 只写 {i,c,f,r}）：数值永远按卡号回查 cards.json。
   这条约定必须守住 —— 一旦有人在卡实例上缓存 ap/dp/dmg，就会出现
   「盖伏卡的数值泄露」与「同一张卡两处数值不一致」两个经典问题。
   读数值统一走 cardDmg() / cardStat()，其它地方不要自己去读 cards.json。 */
// 卡号 → AP / DP / SP（战斗判定要用）。缺失一律 null，绝不默认 0。
// 注意：取的是**卡面原值**（元の情報）。将来做 AP/DP 修正时，
// 修正值应存在卡实例的独立字段（如 m:{ap:+1}），由战斗层叠加 —— 不要改写这几个原值。
function cardStat(string $cid, string $key): ?int {
    if (!in_array($key, ['ap', 'dp', 'sp'], true)) return null;
    $c = cardRecord($cid);
    if ($c === null) return null;
    $v = $c[$key] ?? null;
    if ($v === null || !is_numeric($v)) return null;
    return (int)$v;
}

/* ---------- シールド（规则 0450 / 2329-2404） ----------
   它不是「额外血条」，而是**战斗伤害的替代破弃源**。规则 2337-2340：

     破棄するとき、この破棄がバトルによるダメージの場合、デッキの持ち主は
     自分のシールド置き場のカード１枚を破棄することができます。
     破棄した場合、２の手順（= 把指定卡进墓地）は行われません。
     この場合もデッキに１枚ダメージを受けた(破棄した)扱いになります。

   三条要点，实现时一条都不能省：
     ① **只有「バトルによるダメージ」可以拿シールド 顶** —— 效果造成的破弃不行；
     ② 是**可选**的（「ことができます」），所以必须由玩家决定，不能自动顶；
     ③ 顶掉之后**仍算受到 1 点伤害** —— 不能因为没破弃牌库就当「没受伤」。

   另：シールド区开局就存在（规则 87「ゲーム開始時、１人のプレイヤーは１つのシールド（置き場）を得ます」），
   初始为空；卡进去之后**公开且有序**（0450 ○公開 / ○順序）。
   本项目把「顺序」按数组顺序表达，但 845 明说「順番の情報を参照するカードはありません」，
   所以不实现「按位置操作」的接口，只做「放一张 / 弃一张」。 */

// シールド＋１（规则 2389-2395）：把一张卡**放进シールド区**。
// 规则 2391 说默认位置「一番上」，2394 的手顺却说「シールドの一番下に移動します」——两句冲突。
// 按 AGENTS §5 的考古纪律「不一致时以 ○定义节为准」：2394 属于手顺正文，且 845 明说顺序不被任何卡参照，
// 所以采用「追加到末尾（= 一番下）」，语义上等价且不会让玩家以为可以从顶/底检索。
function shieldPush(array &$r, string $seat, array $card): void {
    unset($card['slot'], $card['layer'], $card['host'], $card['fromSlot'], $card['x'], $card['y'], $card['gr'], $card['fb'], $card['et']);
    $card['f'] = true;   // シールド公开（0450 ○公開），不需要藏牌背
    $card['r'] = 0;
    if (!isset($r['zones'][$seat]['shield']) || !is_array($r['zones'][$seat]['shield'])) $r['zones'][$seat]['shield'] = [];
    $r['zones'][$seat]['shield'][] = $card;
}

// 从シールド区取一张（弃置时用）。返回 null = 该座位シールド为空。
// 取的是**末尾**（与 shieldPush 的追加方向对应），但 845 说顺序不被参照，取哪张对规则无影响。
function shieldPop(array &$r, string $seat): ?array {
    $z = $r['zones'][$seat]['shield'] ?? null;
    if (!is_array($z) || !$z) return null;
    $card = array_pop($r['zones'][$seat]['shield']);
    return is_array($card) ? $card : null;
}

/* ---------- ダウン（规则 1903-1909 / 2654-2660 + FAQ docs/07:131-132） ----------
   ⚠️ **`ダウン` ≠ `破棄`**，这是本项目最容易搞混的一处，务必按下面三条实现：

   ① ダウン 是**独立的「情報」/状态**（2654-2656「ダウンする情報を与えます」），
      不是「把卡删掉」的同义词。存在「ダウン 了但没被破弃、仍留在フィールド」的官方判例：
      FAQ docs/07:131-132「牧部なつみ因ココロ效果而**ダウン但不会被破棄**，留在フィールド」。
      → 所以标记落在卡的 `dn` 字段上，卡本身不动。

   ② 战斗结果里的「破棄（ダウン）」（1906-1907）是「在战斗结果这个时点，把ダウン状态兑现成破弃」，
      但**效果造成的ダウン不一定立刻破弃**（同上 FAQ）。所以「标记」与「破弃」必须是两个动作。

   ③ 破弃 与 诱発解决 是**两个时点**（1909 / 2201）：
      ダウン发生时当拍破弃，诱発效果**登记后延到战斗结束才解决**。
      本函数只做「标记 / 解除 / 兑现破弃」三件机械动作，不碰诱発队列。

   卡池实测统计了三条依赖（都不许省）：
     「ダウンしたとき」（诱発）113 张 · 「ダウンしない」（防止，2658-2660）66 张 · 「ダウンするとき」（置换）114 张。
   → 所以破弃前必须留出 **しない（拦截）** 与 **するとき（置换）** 的钩子，
     这也是 `downResolve()` 接受 $prevent / $replace 两个回调的原因。 */

// 给一张场上的卡打上ダウン标记（2654「ダウンする情報を与えます」）。
// 找不到返回 false：**不猜**（不会凭空给某张卡弄个ダウン出来）。
function downMark(array &$r, string $seat, int $cidI): bool {
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
        if ((int)($c['i'] ?? 0) !== $cidI) continue;
        $r['zones'][$seat]['field'][$k]['dn'] = true;
        return true;
    }
    return false;
}

// 解除ダウン标记（用于「ダウンしない」被效果撤销、或 undo 回滚等场景）。
function downClear(array &$r, string $seat, int $cidI): bool {
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
        if ((int)($c['i'] ?? 0) !== $cidI) continue;
        if (!isset($r['zones'][$seat]['field'][$k]['dn'])) return false;
        unset($r['zones'][$seat]['field'][$k]['dn']);
        return true;
    }
    return false;
}

// 该卡是否处于ダウン状态。
function isDown(array $r, string $seat, int $cidI): bool {
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
        if ((int)($c['i'] ?? 0) === $cidI) return !empty($c['dn']);
    }
    return false;
}

/* ══════════════════════════════════════════════════════════════════════════
   基本能力（规则 1100，行 2057-2250）—— **按能力实现一次，不按卡**
   ══════════════════════════════════════════════════════════════════════════
   为什么必须这样抽象：卡池实测 18 种基本能力覆盖 **6676 条目**（オーダーステップ 912 最高），
   而所谓「特殊能力」有 5361 种、绝大多数只出现 1-3 次。
   按卡实现等于把同一套规则写 823 遍，且每加一张卡都要动代码 —— 这是错的层级。
   正确切分：
     · **基本能力**：规则书逐条定义（2057+），行为固定 → 在这里实现一次，按能力名分发。
     · **特殊能力**：卡面自由文本，无结构化字段 → 一律走「提示原文、不执行」（AGENTS §0）。

   规则书明列的 17 条（行号见 §1100）。**分类必须按规则书自己声明的 `○効果型`**，
   不能用「难不难实现」这种自造维度 —— 因为 `○効果型` 直接决定「它能不能被使用」：

     宣言型（5）→ 玩家主动宣言的动作           → 可以被 op 调用
     コスト型（1，サポーター）→ 支付时的替代    → 已实现（supportApply）
     誘発型（6）→ **某时机自动触发，不是动作**   → ❌ 不能主动使用，需要诱発引擎
     常時型（1，アグレッシブ）→ 持续生效，无动作 → ❌ 无可调用
     特殊型（3）→ 改写登场/支付规则本身         → ❌ 不是独立动作

   ⚠️ **常见误区（本文件曾写错过，别重犯）**：
     「把誘発型搬进可主动调用的能力」在语义上是错的。誘発型只能由「时机」触发，
     玩家点一下「使用ペナルティ」在规则里**不存在这个动作**。
     它们要的是**诱発引擎**（在「离场 / ダウン / 战斗结束 / 登场」这些时机自动跑），
     不是 `ability` op 的一个分支。做完予約（D7）也不能让它变成可主动使用的东西。 */

// 按规则书 `○効果型` 分类（见上面注释与 abilityEffectType() 的完整分布表）。

// 规则 1100 明列的基本能力全集（用于判定「这是基本能力还是特殊能力」）。
function basicAbilityNames(): array {
    return [
        // 规则 2057-2089
        'ステップ', 'サイドステップ', 'オーダーステップ',
        // 2105
        'オーダーチェンジ',
        // 2122-
        'アグレッシブ', 'エンゲージ', 'アシスト', 'リカバリー', 'ターンリカバリー',
        'サポーター', 'ペナルティ', 'ガッツ', 'ボーナス', 'チャージ',
        'プリンシパル', 'サプライズ', 'コンバート',
        // 规则 1100 之外的旧称，卡池仍在用（数据保留原样，实现按同一语义处理）
        'ダッシュ', 'サイドアタック', 'アタッカー', 'ディフェンダー',
        'デッキ・ボーナス', 'タックス・ウェイクアップ', 'タックス・トラッシュ',
        'ジャンプ', 'タッチ', 'エスケープ',
    ];
}

function isBasicAbility(string $name): bool {
    return in_array($name, basicAbilityNames(), true);
}

/* ── 能力按「规则书声明的 ○効果型」分类（这才是正确的切分维度）──
   为什么不能用「A/B 档」这种自造分法：规则书对每个 ■基本能力 都明写了 `○効果型`
   （宣言型 / 誘発型 / 常時型 / 特殊型 / コスト型），这个字段**直接决定它能不能被「使用」**：

     宣言型  → 玩家主动宣言的动作            → 可以被 op 调用
     コスト型 → 支付时的替代手段              → 不独立使用，在支付流程里生效
     誘発型  → **某个时机到来时自动触发**      → ❌ 根本不是「动作」，不能主动调用
     常時型  → 持续生效，没有动作             → ❌ 无动作可调用
     特殊型  → 改写某条规则（登场时机/支付属性）→ ❌ 不是独立动作

   实测（规则 2057-2259）17 种基本能力的分布：
     宣言型 5（ステップ/サイドステップ/オーダーステップ/オーダーチェンジ/コンバート）
     誘発型 6（リカバリー/ターンリカバリー/ペナルティ/ガッツ/ボーナス/チャージ/プリンシパル）
     特殊型 3（エンゲージ/アシスト/サプライズ）
     常時型 1（アグレッシブ）
     コスト型 1（サポーター）

   → 所以「把誘発型搬进可主动调用的能力」在**语义上就是错的**：
     誘発型只能由「时机」触发，玩家点一下「使用ペナルティ」在规则里不存在这个动作。
     它们需要的是**诱発引擎**（在「离场 / ダウン / 战斗结束 / 登场」这些时机自动跑），
     不是 `ability` op 的一个分支。这条区分决定了下一步该做什么，别混。 */
function abilityEffectType(string $name): string {
    static $T = [
        // 宣言型：可以被主动宣言的动作
        'ステップ' => 'decl', 'サイドステップ' => 'decl', 'オーダーステップ' => 'decl',
        'オーダーチェンジ' => 'decl', 'コンバート' => 'decl',
        // 誘発型：时机自动触发，**不可主动使用**
        'リカバリー' => 'trigger', 'ターンリカバリー' => 'trigger', 'ペナルティ' => 'trigger',
        'ガッツ' => 'trigger', 'ボーナス' => 'trigger', 'デッキ・ボーナス' => 'trigger',
        'チャージ' => 'trigger', 'プリンシパル' => 'trigger',
        // 特殊型：改写规则，不是独立动作
        'エンゲージ' => 'special', 'アシスト' => 'special', 'サプライズ' => 'special',
        // 常時型：持续生效
        'アグレッシブ' => 'always', 'ダッシュ' => 'always', 'アタッカー' => 'always',
        'ディフェンダー' => 'always', 'サイドアタック' => 'always',
        'タックス・ウェイクアップ' => 'always', 'タックス・トラッシュ' => 'always',
        // コスト型：支付替代
        'サポーター' => 'cost',
        // 旧称里属「动作」的（卡池仍在用）
        'ジャンプ' => 'decl', 'タッチ' => 'decl', 'エスケープ' => 'decl',
    ];
    return $T[$name] ?? 'unknown';
}

/* ══════════════════════════════════════════════════════════════════════════
   予約（规则 0603-0700 / docs/36 p10，Master 2026-12-08 裁决 D7）
   ══════════════════════════════════════════════════════════════════════════
   原文定义（docs/36:71）：
     「使用代償の支払い・行動の主要素等について、**処理予定のカードが、別の処理によって
       消費されることを防止するために、与えられる情報**を『予約』といいます。」

   → 一句话：**已经声明要用的东西，先登记下来，防止被另一个效果抢走**。
     没有这个机制，「宣言了 A 却同时被要求消费 A」这类冲突就无从判定。

   六类予約与各自的失败条件（docs/36:73-78）：

     | 类型 | 挂在 | 失败条件 |
     |---|---|---|
     | `count` 使用回数 | 角色/玩家 | 已予約次数 > 该要素使用上限 − 1（**默认上限 1**） |
     | `acted` 行动済み | 角色 | **同一角色不可重复给**（重复 = 失败） |
     | `trash` 破棄 | 角色/玩家 | 同一要素不可重复给 |
     | `deck-n` 牌库枚数 | 玩家 | 予約枚数合计 > **当前**牌库枚数 |
     | `hand-n` 手札枚数 | 玩家 | 予約枚数合计 > **当前**手牌枚数 |
     | `hand-use` 手札使用 | 玩家 | 同一要素不可重复给 |

   生命周期（docs/36:96「予約の消失」）：
     · 予約是**支付宣言期间**的临时信息，支付处理完就消失。
     · 所以在实现里，予約存在 `$r['reserve']`，由调用方在每个「使用代償的支付宣言」结束时清掉。
     · ⚠️ **不是回合结束才清**：那是 `battle.sp`（サポート 修正）的生命周期，两者不同，别混。

   ⚠️ 本期范围：只做**数据结构 + 六类判定**，不做「自动消费」（那要等 B 档能力实现）。
     但判定本身是完整的 —— 这样后续 B 档能力实现时直接用，不必再补一层。
     ⚠️ 不判「使用回数 < 2 时予約规则不生效」（docs/36:77）—— 那要求知道每条能力的上限，
        而上限来自卡面效果文本（自由文本）。本期按「默认上限 1」处理，与原文「特に規定の無い場合、予約の上限は１」一致。
   ══════════════════════════════════════════════════════════════════════════ */

// 予約的六类合法类型。
function reserveKinds(): array {
    return ['count', 'acted', 'trash', 'deck-n', 'hand-n', 'hand-use'];
}

// 读某个持有者的予約表（缺键当空表，老房间安全）。
function reserveOf(array $r, string $owner): array {
    $rv = $r['reserve'] ?? null;
    if (!is_array($rv)) return [];
    $list = $rv[$owner] ?? null;
    return is_array($list) ? $list : [];
}

/**
 * 尝试给某要素加一条予約。返回 '' = 成功；非空 = 失败原因（规则里的「予約は失敗します」）。
 *
 * $owner —— 予約挂在谁身上：角色用 `c:<实例id>`，玩家用 `p:1` / `p:2`。
 *           （用前缀而不是两个表：一处判定逻辑，不会出现「角色那套忘了同步」）
 * $kind  —— 六类之一，见 reserveKinds()。
 * $key   —— 细分标识（如具体能力序号 / 具体卡实例）；同 owner+kind+key 视为同一要素。
 * $n     —— 枚数系才有意义（deck-n / hand-n）。
 */
function reserveAdd(array &$r, string $owner, string $kind, string $key = '', int $n = 1): string {
    if (!in_array($kind, reserveKinds(), true)) return '未知的予約类型：' . $kind;
    if (!isset($r['reserve']) || !is_array($r['reserve'])) $r['reserve'] = [];
    if (!isset($r['reserve'][$owner]) || !is_array($r['reserve'][$owner])) $r['reserve'][$owner] = [];
    $list = &$r['reserve'][$owner];

    // ── 1. 行动済み / 破棄 / 手札使用：**同一要素不可重复给**（docs/36:76）──
    if (in_array($kind, ['acted', 'trash', 'hand-use'], true)) {
        foreach ($list as $one) {
            if (!is_array($one)) continue;
            if (sstr($one['k'] ?? '') !== $kind) continue;
            if (sstr($one['key'] ?? '') !== $key) continue;
            // 原文：「…情報が与えられている要素に対する…情報を与える操作は失敗します」
            return '这个要素已经有过「' . $kind . '」的予約，不能重复给予';
        }
        $list[] = ['k' => $kind, 'key' => $key];
        return '';
    }

    // ── 2. 枚数系：予約合计 > 当前枚数 → 失败（docs/36:75）──
    if ($kind === 'deck-n' || $kind === 'hand-n') {
        if ($n < 1) return '予約枚数必须 ≥ 1';
        $seat = (strncmp($owner, 'p:', 2) === 0) ? substr($owner, 2) : '';
        if ($seat === '' || ($seat !== '1' && $seat !== '2')) return '枚数予約只能挂在玩家身上';
        $zone = ($kind === 'deck-n') ? 'deck' : 'hand';
        $have = is_array($r['zones'][$seat][$zone] ?? null) ? count($r['zones'][$seat][$zone]) : 0;
        $used = 0;
        foreach ($list as $one) if (is_array($one) && sstr($one['k'] ?? '') === $kind) $used += (int)($one['n'] ?? 0);
        if ($used + $n > $have) {
            return '予約 ' . $n . ' 枚会让总数达到 ' . ($used + $n) . '，超过当前的 ' . $have . ' 枚';
        }
        $list[] = ['k' => $kind, 'key' => $key, 'n' => $n];
        return '';
    }

    // ── 3. 使用回数：已予約次数 > 上限 − 1 → 失败（docs/36:73，默认上限 1）──
    if ($kind === 'count') {
        $limit = 1;                       // 原文「特に規定の無い場合、予約の上限は１です」
        $used = 0;
        foreach ($list as $one) {
            if (!is_array($one)) continue;
            if (sstr($one['k'] ?? '') !== 'count') continue;
            if (sstr($one['key'] ?? '') !== $key) continue;
            $used++;
        }
        // 原文「既に与えられている予約の回数の合計が、上限−1より多い場合、予約は失敗」
        if ($used > $limit - 1) return '这个要素的使用回数予約已达上限（' . $limit . ' 次）';
        $list[] = ['k' => $kind, 'key' => $key];
        return '';
    }
    return '';
}

// 清空全部予約（支付处理完 / 宣言结束时调用）。docs/36:96「予約の消失」。
function reserveClear(array &$r): void {
    $r['reserve'] = [];
}

// 该要素当前有多少条予約（供判定与展示）。
function reserveCount(array $r, string $owner, string $kind = ''): int {
    $n = 0;
    foreach (reserveOf($r, $owner) as $one) {
        if (!is_array($one)) continue;
        if ($kind !== '' && sstr($one['k'] ?? '') !== $kind) continue;
        $n += (int)($one['n'] ?? 1);
    }
    return $n;
}

/* A 档：这些能力**有确定的机械结果**，可以自动执行。
   返回 ['kind'=>类型, ...]，调用方据此执行；返回 null = 不自动执行（走提示原文）。 */
function basicAbilityAction(string $name): ?array {
    static $MAP = [
        // T-066：位移系（宣言型）—— `rel` 是合法落点的几何口径（docs/50 §2 T-066，Q2=A 选格契约）：
        //   adj = 自身前后左右 1 格（隣接）· lr = 左右相邻 · fb = 同列前后（同列另一排）· any = 任意己方空格
        //   规则书原文（2057-2103 / docs/37 p18-19）：対象＝未行動状態の主要素＋空き味方フィールド１つ
        'ステップ'       => ['kind' => 'move', 'rel' => 'adj'],   // 隣接（前後左右 1 格）
        'サイドステップ' => ['kind' => 'move', 'rel' => 'lr'],    // 左右相邻
        'オーダーステップ' => ['kind' => 'move', 'rel' => 'fb'],   // 前後相邻（同列前后）
        'ジャンプ'       => ['kind' => 'move', 'rel' => 'any'],   // 任意空き味方フィールド
        'オーダーチェンジ' => ['kind' => 'swap', 'rel' => 'fb'],   // 与前后相邻味方角色交换
        'タッチ'         => ['kind' => 'swap', 'rel' => 'fb', 'needUnacted' => true],  // 与同列未行动味方交换
        'エスケープ'     => ['kind' => 'trash-self'],  // 自爆进墓地
        'サポーター'     => ['kind' => 'support'],     // 能力值修正（supportApply）
        'チャージ'       => ['kind' => 'charge'],      // 墓地 → 角色下方（规则 2406）
        // 战斗相关：只给标记，战斗判定时读取
        'ダッシュ'       => ['kind' => 'battle-flag', 'flag' => 'dash'],
        'アグレッシブ'   => ['kind' => 'battle-flag', 'flag' => 'aggressive'],
        'アタッカー'     => ['kind' => 'battle-flag', 'flag' => 'attacker'],
        'ディフェンダー' => ['kind' => 'battle-flag', 'flag' => 'defender'],
        'サイドアタック' => ['kind' => 'battle-flag', 'flag' => 'sideattack'],
    ];
    return $MAP[$name] ?? null;
}

/* ---------- サポート（规则 0817 / docs/36 p15「サポート能力値の決定」） ----------
   2005 基线（Master 2026-12-08 裁决 D4：**按对象位置**）：
     · 主要素 = 与**バトル参加キャラ隣接**的己方角色（用サポート 的那个角色）
     · 対象   = 主要素隣接的角色 / バトル参加キャラ / 自己场上的角色
     · 费用   = 让**主要素**行动済み（给「行動済み状態の予約」）
     · 能力値 = **対象在 AF → 加 AP，在 DF → 加 DP**（无变更情报时）
              ＋ **主要素の SP**（规则「把选择的能力值加上主要素 SP」）
     · 修正**战斗结束时消失**（不是回合结束）—— 所以修正值必须挂在 battle 上，不能挂在卡上。

   ⚠️ 「有变更情报时全部被许可的能力值都作为サポート能力値」这条**不做**：
      它要求卡面声明「可加哪些能力值」，而 `cards.json` 没有该结构化字段，靠自由文本猜就是猜（AGENTS §0）。
      实际数据里绝大多数卡走「按位置」这一条，所以只实现它，并在缺少数据时降级提示。 */

// 主要素 → 邻接的格位（曼哈顿距离 1，同 AGENTS 几何口径：同列 4 格 / 同オーダー 3 格 / 隣接 1）
function supportAdjacentSlots(string $slot): array {
    // 六格 AF(G,H,I) / DF(J,K,L) 的邻接：同列上下 + 同排左右
    $m = [
        'G' => ['H', 'J'], 'H' => ['G', 'I', 'K'], 'I' => ['H', 'L'],
        'J' => ['G', 'K'], 'K' => ['H', 'J', 'L'], 'L' => ['I', 'K'],
    ];
    return $m[$slot] ?? [];
}

// 这个角色现在能不能作为サポート 的主要素？返回 '' = 可以。
function supportMainCheck(array $r, string $seat, int $cidI): string {
    $b = battleOf($r);
    if ($b === null) return '现在没有进行中的战斗，无法使用サポート';
    if ($b['ph'] === 'result') return '战斗已进入结算窗口';
    $card = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $cidI) { $card = $c; break; }
    if ($card === null) return 'サポート 的主要素必须是自己场上的角色';
    if (!empty($card['dn'])) return '处于ダウン状态的角色不能使用サポート';
    if ((int)($card['r'] ?? 0) === 1) return '这个角色已经行动过了，无法使用サポート';
    $slot = sstr($card['slot'] ?? '');
    // 必须与某个バトル参加角色隣接
    $parts = [];
    foreach ([$b['a'], $b['d']] as $one) if ((int)$one > 0) $parts[] = (int)$one;
    $adj = supportAdjacentSlots($slot);
    $ok = false;
    foreach (['1', '2'] as $p) {
        foreach (($r['zones'][$p]['field'] ?? []) as $c) {
            if (!in_array((int)($c['i'] ?? 0), $parts, true)) continue;
            if (in_array(sstr($c['slot'] ?? ''), $adj, true)) { $ok = true; break 2; }
        }
    }
    if (!$ok) return 'サポート 的主要素必须与战斗参加角色相邻';
    return '';
}

/**
 * 执行一次サポート（规则 0817 + docs/36 p15）。返回 '' = 成功；非空 = 拒绝原因。
 *
 * 结算三步（对应 2005 的「予約 → 処理 → 判定」）：
 *   ① 主要素转已行动（费用）—— 直接写 r=1，因为本项目的 [T] 语义就是 r=1。
 *   ② 算修正：対象在 AF → 加 AP；在 DF → 加 DP；数值 = 主要素的 SP。**战斗结束时消失**。
 *   ③ 修正挂到 `battle.sp[]`（不是挂卡上）—— 这样结算完清空 battle 就自动消失，
 *      不需要在回合结束/turnPass 里再遍历清理一次（少一处会忘的地方）。
 *
 * ⚠️ 只做「按位置」这一条（D4 裁决）。「有变更情报时全部被许可的能力值都加」不做 ——
 *    那需要卡面声明可加哪些值，`cards.json` 没该字段，猜就是违反 AGENTS §0。
 */
function supportApply(array &$r, string $seat, int $mainI, int $targetI, callable $log): string {
    $b = battleOf($r);
    if ($b === null) return '现在没有进行中的战斗';
    $msg = supportMainCheck($r, $seat, $mainI);
    if ($msg !== '') return $msg;
    if ($mainI === $targetI) return 'サポート 的对象不能是主要素自己';

    // 找主要素与对象
    $main = null; $mk = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) if ((int)($c['i'] ?? 0) === $mainI) { $main = $c; $mk = $k; break; }
    if ($main === null) return '主要素不在自己场上';
    $tgt = null; $tseat = ''; $tk = null;
    foreach (['1', '2'] as $p) {
        foreach (($r['zones'][$p]['field'] ?? []) as $k => $c) {
            if ((int)($c['i'] ?? 0) === $targetI) { $tgt = $c; $tseat = $p; $tk = $k; break 2; }
        }
    }
    if ($tgt === null) return 'サポート 的对象必须场上的角色';

    // ① 费用：主要素转已行动
    // ⚠️ 支援数值取**主要素当前 SP**（含 continuous 派生 + md），不是卡面原值：
    //    过去用 cardStat() 只读原值 → 所有 SP+ 常时修正进了 battleStat 却进不了支援数值（死通道）。
    //    battleStat() 的 battle.sp 部分此刻通常为空（主要素自己是发动者、不是被支援对象），
    //    即便同场已被别人支援过，按规则「主要素的 SP」也应取修正后当前值，故不额外排除。
    $mainSp = battleStat($r, $seat, $mainI, $main, 'sp');
    if ($mainSp === null) return '主要素的 SP 数据缺失，无法计算サポート 数值';
    $r['zones'][$seat]['field'][$mk]['r'] = 1;

    /* ② 决定加哪个能力值：**按回合，不按位置**（OVERTURE 规则书「▽サポート能力値の決定」原文）：
          Ａ．サポート能力値を変更する情報を得ていない場合
           　自ターン中の場合、ＡＰがサポート能力値です。
           　相手ターン中の場合、ＤＰがサポート能力値です。
        ⚠️ 2026-12-09 修正：这里原来写的是「按目标位置」（AF→AP / DF→DP）——
        那是 **2005 旧版**的口径（`docs/36` D4 记过两者不同），而本项目目标是 OVERTURE。
        规则书是唯一权威（AGENTS §0/§5），所以按回合走。
        战术上也自洽：自己的回合用支援强化 AP（打死对方），对方回合用支援强化 DP（活下来）。
        「自ターン」= **使用支援这位玩家**的回合，不是目标所有者的回合。

        T-068（Q4 核对，docs/37 p20 + docs/07:7393/7395/7397）：持有 アタッカー/ディフェンダー
        的角色被 サポート 时**强制**改加 AP/DP（无视回合与位置）；双持时 AP 与 DP 同时加。
        没有这两个能力时仍走原来的按回合分支（既有 SP-01~04 零回归）。 */
    $hasAtk = charHasBasicAbility($tgt, 'アタッカー', $r, $tseat);
    $hasDef = charHasBasicAbility($tgt, 'ディフェンダー', $r, $tseat);
    if ($hasAtk && $hasDef) {
        $keys = ['ap', 'dp'];
        $reason = 'アタッカー＋ディフェンダー → AP 与 DP 均加';
    } elseif ($hasAtk) {
        $keys = ['ap'];
        $reason = 'アタッカー → 强制加 AP';
    } elseif ($hasDef) {
        $keys = ['dp'];
        $reason = 'ディフェンダー → 强制加 DP';
    } else {
        // 无 アタッカー/ディフェンダー：按回合决定（`$key` 行名被 docs_claims 守门按名匹配）
        $key = (sstr($r['turn']['tp'] ?? '') === $seat) ? 'ap' : 'dp';
        $keys = [$key];
        $reason = ($key === 'ap') ? '自ターン → 加 AP' : '相手ターン → 加 DP';
    }
    $add  = (int)$mainSp;
    if ($add <= 0) {
        $log('サポート：主要素の SP 为 0，数值修正为 0（费用已支付）');
        return '';
    }

    // ③ 修正挂到 battle 上（战斗结束时随 battle 一起消失）
    if (!isset($r['battle']['sp']) || !is_array($r['battle']['sp'])) $r['battle']['sp'] = [];
    foreach ($keys as $k) {
        $r['battle']['sp'][] = ['i' => $targetI, 'seat' => $tseat, 'k' => $k, 'n' => $add];
    }
    $plusText = implode(' / ', array_map(fn($k) => strtoupper($k) . '+' . $add, $keys));
    $log('サポート：对象 ' . $targetI . '（' . $reason . '）→ ' . $plusText
        . '（= 主要素の SP；战斗结束时消失）');
    return '';
}

/* ---------- 常時型（continuous）声明白名单（唯一表，后续增补只改这里）----------
   只收「无条件 + 静态值 + self/host/slot 目标」的卡。不做卡文解析：continuous 判定本身是
   兜底桶，文本里的「AP+1」多数是一次性 activation，解析器必然误判。
   卡号取自卡实例的 `c` 字段（web/cards.json 的键），命中时整数组写入实例 `cont`；
   白名单未命中的卡一律不写 `cont`，行为与现状逐字一致。
   单条格式：['k'=>'ap'|'dp'|'sp', 'n'=>int, 'to'=>'self'|'host'|'slot', 'a'=>int(能力序号),
              'when'=>string?(条件门控，见下)]。
   to='host' = 装到场上的宿主角色（IT）；to='slot' = 配置所在格上的角色（AR）。
   when 可选；缺省 = 无条件常时。白名单枚举（不在表内一律不生效 = 不猜）：
     'attacker'       —— 目标角色正作为攻方参加本场战斗（battle.a === 目标实例）
     'sameAttrBattle' —— 目标角色参加本场战斗，且与对战角色有共同属性（cards.json a[] 交集）
   求值在 recomputeContinuous 的 contCondition() 内，纯读当前 $r，不写任何状态。 */
function continuousDecl(string $cid): array {
    static $map = [
        // IT-0120 長剣：「このキャラにＡＰ＋１する」— 装备期间持续，宿主=get host
        'IT-0120' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0]],
        // AR-0012 石化トラップ：「このキャラにＤＰ＋１する」— 配置期间持续，目标=所在格角色
        'AR-0012' => [['k' => 'dp', 'n' => 1, 'to' => 'slot', 'a' => 0]],

        /* ── 22 张静态数值候选（Master 2026-12-14 逐张过目 + 「允许负值」裁决后收录）──
           口径：只抽「このキャラに〈属性〉±Nする」这一条静态修正，其余条款
           （关键词赋予 / T 能力 / 回手 / 抽牌 / 时机触发）**不在本白名单格式内**，
           按「不猜」纪律仍走提示原文、不自动执行 —— 与 IT-0120 的 [ダッシュ] 条款同例。
           🚨 负值不加下限夹（Master 裁决）：战斗判定「DP − AP < 0 → ダウン」在代码里
           等价实现为 `AP > DP`，`battleStat` 只夹上限 127，负值原样参与判定。
           『このアイテムはキャラ１体に２枚以上装備できる』的法宝（レベルアップ / レベルダウン）
           靠不同实例各自写一条 cont 自然叠加，与「同源不叠加」（同实例同 a 去重）不冲突。 */
        // ── 纯静态（整条卡文只有数值修正）──
        'IT-0027' => [['k' => 'dp', 'n' => -1, 'to' => 'host', 'a' => 0], ['k' => 'sp', 'n' => 1, 'to' => 'host', 'a' => 0]], // たい焼き
        'IT-0028' => [['k' => 'ap', 'n' => -1, 'to' => 'host', 'a' => 0], ['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0]], // うさ耳
        'IT-0029' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0], ['k' => 'sp', 'n' => -1, 'to' => 'host', 'a' => 0]], // 牛丼
        'IT-0039' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0], ['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0], ['k' => 'sp', 'n' => 1, 'to' => 'host', 'a' => 0]], // レベルアップ
        'IT-0050' => [['k' => 'ap', 'n' => -1, 'to' => 'host', 'a' => 0], ['k' => 'dp', 'n' => -1, 'to' => 'host', 'a' => 0], ['k' => 'sp', 'n' => -1, 'to' => 'host', 'a' => 0]], // レベルダウン
        // ── 静态 + 附加条款（附加部分不自动执行）──
        'IT-0042' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0]],  // 魔剣カオス（除外条款不执行）
        'IT-0070' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0], ['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0]], // 学聖ボタン
        'IT-0083' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0]],  // 七夜の短刀（アタッカー/ディフェンダー不执行）
        'IT-0084' => [['k' => 'ap', 'n' => 2, 'to' => 'host', 'a' => 0]],  // 宝具・干将・莫耶（回手不执行）
        'IT-0085' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0]],  // 宝具・エクスカリバー（ボーナス/T 不执行）
        'IT-0016' => [['k' => 'ap', 'n' => 2, 'to' => 'host', 'a' => 0], ['k' => 'dp', 'n' => 2, 'to' => 'host', 'a' => 0]], // 仙命樹
        'IT-0138' => [['k' => 'ap', 'n' => -3, 'to' => 'host', 'a' => 0], ['k' => 'dp', 'n' => -3, 'to' => 'host', 'a' => 0]], // 罠（战斗结束时破弃不执行）
        'IT-0168' => [['k' => 'ap', 'n' => 3, 'to' => 'host', 'a' => 0]],  // 帝ソード
        'IT-0169' => [['k' => 'dp', 'n' => 3, 'to' => 'host', 'a' => 0]],  // 帝ハチマキ
        'IT-0170' => [['k' => 'sp', 'n' => 3, 'to' => 'host', 'a' => 0]],  // 帝リング（タッチ付与不执行）
        'IT-0180' => [['k' => 'ap', 'n' => 2, 'to' => 'host', 'a' => 0]],  // 宝具・干将・莫耶オーバーエッジ
        'IT-0184' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0]],  // Dig Me No Grave
        'IT-0188' => [['k' => 'sp', 'n' => 3, 'to' => 'host', 'a' => 0]],  // エンジェルモート制服（T 不执行）
        'IT-0236' => [['k' => 'dp', 'n' => -1, 'to' => 'host', 'a' => 0]], // 鏡像
        'IT-0275' => [['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0], ['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0]], // なでなで
        'IT-0277' => [['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0], ['k' => 'sp', 'n' => 1, 'to' => 'host', 'a' => 0]], // モッフモフ

        /* ── B 类：条件门控静态修正（Master 2026-12-14 裁决「先做 B」）──
           两张卡都只在「参加中的这场战斗」期间修正，战斗结束自然消失（纯派生随 battle 重算），
           不需要新的时限容器。附带的「战斗结束破弃自己」仍是独立一次性动作 → 提示原文不执行。 */
        // IT-0012 狂気：「このキャラが攻撃しているバトルの間、このキャラにＡＰ＋４する」
        'IT-0012' => [['k' => 'ap', 'n' => 4, 'to' => 'host', 'a' => 0, 'when' => 'attacker']],
        // IT-0087 アゾット剣：「同じ属性のキャラとのバトルの間、ＡＰ＋２・ＤＰ＋２する」
        'IT-0087' => [
            ['k' => 'ap', 'n' => 2, 'to' => 'host', 'a' => 0, 'when' => 'sameAttrBattle'],
            ['k' => 'dp', 'n' => 2, 'to' => 'host', 'a' => 0, 'when' => 'sameAttrBattle'],
        ],

        /* ── D 类：群体/目标 selector（Master 2026-12-15 裁决「先修 D」）──
           to 为数组时走 contSelectTargets()：可多目标、可跨座位。三张都是「常時」无时点，
           纯派生重算天然满足「后来登场者也吃到 / 离场即消失」，不写一次性 op。
           ⚠️ IT-0289 第一句「サポート対象を味方全てにする」是改写 support 目标集，
              超出 continuous 语义 → 提示原文不执行；这里只收第二句静态数值。 */
        // IT-0032 ポテト：「[日]属性の味方キャラ全てにＡＰ＋１する」
        'IT-0032' => [['k' => 'ap', 'n' => 1, 'to' => ['side' => 'own', 'geo' => 'any', 'where' => ['attr' => 'Sun']], 'a' => 0]],
        // IT-0289 スーパー幼なじみ：「味方キャラ全てにＡＰ＋１・ＤＰ＋１する」（第一句 support 改写不执行）
        'IT-0289' => [
            ['k' => 'ap', 'n' => 1, 'to' => ['side' => 'own', 'geo' => 'any'], 'a' => 0],
            ['k' => 'dp', 'n' => 1, 'to' => ['side' => 'own', 'geo' => 'any'], 'a' => 1],
        ],
        // IT-0038 カネシタ温泉：「このキャラと、このキャラに隣接したキャラ全てにＳＰ＋１する」
        //   ⚠️ 卡文没有「味方」限定 → 含敌方邻接格（FAQ 6232 / geom.js 跨座位镜像）；self=true 含宿主自己。
        'IT-0038' => [['k' => 'sp', 'n' => 1, 'to' => ['side' => 'both', 'geo' => 'adjacent', 'self' => true], 'a' => 0]],

        /* ── A 类：动态计数常時（Master 2026-12-16 裁决：IT-0057 数双方 + 跨座位几何已补）──
           cnt:{what:'equip', cid, side:'ally'|'both'|'adjacent'} → contCount() 返回装备该 cid 的角色数，
           n 乘这个数。只数静态场面事实（卡身份+宿主+格位），不读派生值、无 once、离场即消失。
           ⚠️ 三玉系每张卡文都是三句（蟹玉→DP / 猿玉→SP / 鷲玉→AP），宿主自己装的那枚也计入。 */
        // IT-0008 魔法の腕輪：邻接的「装備魔法の腕輪のキャラ」１体ごとに AP+1 DP+1（FAQ 6232 不问敌我）
        'IT-0008' => [
            ['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 0, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0008', 'side' => 'adjacent']],
            ['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0008', 'side' => 'adjacent']],
        ],
        // 三玉系（IT-0067 蟹玉 / 0068 猿玉 / 0069 鷲玉）：味方装备同名玉数だけ，DP/SP/AP+1（三句都在每张卡上）
        'IT-0067' => [
            ['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0067', 'side' => 'ally']],
            ['k' => 'sp', 'n' => 1, 'to' => 'host', 'a' => 1, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0068', 'side' => 'ally']],
            ['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 2, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0069', 'side' => 'ally']],
        ],
        'IT-0068' => [
            ['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0067', 'side' => 'ally']],
            ['k' => 'sp', 'n' => 1, 'to' => 'host', 'a' => 1, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0068', 'side' => 'ally']],
            ['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 2, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0069', 'side' => 'ally']],
        ],
        'IT-0069' => [
            ['k' => 'dp', 'n' => 1, 'to' => 'host', 'a' => 0, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0067', 'side' => 'ally']],
            ['k' => 'sp', 'n' => 1, 'to' => 'host', 'a' => 1, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0068', 'side' => 'ally']],
            ['k' => 'ap', 'n' => 1, 'to' => 'host', 'a' => 2, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0069', 'side' => 'ally']],
        ],
        // IT-0057 ぬいぐるみ：「ぬいぐるみを装備しているキャラの数だけ SP+1」（无「味方」限定 → 数双方）
        'IT-0057' => [['k' => 'sp', 'n' => 1, 'to' => 'host', 'a' => 0, 'cnt' => ['what' => 'equip', 'cid' => 'IT-0057', 'side' => 'both']]],
    ];
    return $map[$cid] ?? [];
}

/* ---------- 常時型（continuous）派生重算（docs/40 T4-4 / docs/39 §5 第 5 条）----------
   这是**读侧派生函数**，不是 op：绝不写进 applyOps 的 switch，也绝不回写房间状态 $r。
   原始值/当前值分离沿用既有契约（cardStat 487 / battleStat 937 / e2e MD-01·02）：
     cardStat() 永远给 cards.json 原值（「元のＡＰ」= 伤害要用它）；
     本函数只产出「属于 continuous 的当前值增量」，由 battleStat() 叠加在
     base(cardStat 原值) + md + battle.sp 之上（判定要用它），仍受 127 上限约束。
   数据来源：在场卡实例上的 `cont` 声明数组（由装备/配置/持续能力入口写入；本任务只做
   读侧骨架，没有声明时返回空表，现有行为与数值完全不变）。单条声明格式：
     ['k'=>'ap'|'dp'|'sp', 'n'=>int, 'to'=>'self'|'host'|'slot', 'a'=>int(能力序号)]
   四条语义全部由「每次都从当前场面重新推导」保证，没有事件队列、没有 once 标记：
     ① 同源不叠加：以「座位:来源实例:能力序号:目标模式:目标实例:属性」为唯一键，
        同一来源同一能力只计一次（规则「持続的処理の重複の禁止」；消失后复归会
        因重新扫描而再次计入，与该规则的复归例外一致）；
     ② 离场即消失：来源卡不在 field 区 → 不产出；IT 的 host 不在同座位 field → 不产出；
     ③ 已行动仍生效：完全不读 r 标记，r=1 与 r=0 一视同仁（docs/07:7608）；
     ④ AR 移动不重触发：纯函数按当前 slot 重算，移动只改变派生结果、不产生「再触发一次」。 */
/** cont 条件门控求值（B 类条件修正，docs/40）。
 *  纯读当前 $r + cards.json，不写状态。返回 true=生效 / false=不生效。
 *  ⚠️ 白名单枚举：未知 when 一律返回 false（不猜 —— 绝不因为拼错字就让卡白拿数值）。
 *  $seat/$target/$src 都是**当前 field 上已验证存在**的实例（调用方已过滤）。 */
function contCondition(string $when, array $r, string $seat, int $target, int $src): bool {
    if ($when === '') return true;                       // 无条件常时（现 24 张全走这里）
    $b = battleOf($r);
    if ($b === null) return false;                       // 没有战斗 → 两个条件都不成立
    if (sstr($b['ph'] ?? '') === 'damage') return false;   // 战斗伤害表态阶段已过判定，不再给值
    $a = (int)($b['a'] ?? 0);
    $d = (int)($b['d'] ?? 0);
    $foeSeat = chainSeat($seat);

    if ($when === 'attacker') {
        // IT-0012 狂気：「このキャラが攻撃しているバトルの間」→ 目标必须是攻方本人
        return $a === $target && sstr($b['seat'] ?? '') === $seat;
    }
    if ($when === 'sameAttrBattle') {
        // IT-0087 アゾット剣：「このキャラが参加している、元の属性が、このキャラと同じ属性のキャラとのバトルの間」
        // 目标必须是本场战斗参加者，守方已指定（d=0 = 未指定，无对战角色 → 不生效，不猜）
        if ($d <= 0 || ($a !== $target && $d !== $target)) return false;
        $foeId = ($a === $target) ? $d : $a;
        // 对战角色可能在任一座位；按 id 在双方 field 反查，实例 id 是本房间唯一序号
        $foeCard = null;
        foreach ([$seat, $foeSeat] as $s) foreach (($r['zones'][$s]['field'] ?? []) as $c) {
            if ((int)($c['i'] ?? 0) === $foeId) { $foeCard = $c; break 2; }
        }
        if ($foeCard === null) return false;
        // 「同じ属性」= cards.json a[] 有任一交集（与 docs/39 属性口径一致）；缺数据不猜
        $targetRec = null;
        foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $target) { $targetRec = $c; break; }
        if ($targetRec === null) return false;
        $ta = cardRecord(sstr($targetRec['c'] ?? ''));
        $fa = cardRecord(sstr($foeCard['c'] ?? ''));
        if ($ta === null || $fa === null) return false;
        return (bool)array_intersect((array)($ta['a'] ?? []), (array)($fa['a'] ?? []));
    }
    return false;
}

/**
 * 全场邻接格位（含跨座位）——规则 684-687「前後左右１マス」曼哈顿距离 1，不含对角。
 * 与 web/engine/geom.js 的 scrOf/neighbors/fromRR 同源（docs/19 §2.2）：固定 me='1' 的
 * 物理坐标 (x,y)，四方向各走一格再反查回 (座位,格位)。server 之前只有 supportAdjacentSlots
 * 的**同座位** 6 格表，无法表达「敌我相邻」（FAQ 6232 / IT-0038「隣接したキャラ全て」）。
 * 返回 [['seat'=>'1'|'2','slot'=>'G'..'L'], ...]；非法输入返回空数组，绝不猜。
 */
function fieldNeighbors(string $seat, string $slot): array {
    static $pos = ['G' => [0, 0], 'H' => [1, 0], 'I' => [2, 0], 'J' => [0, 1], 'K' => [1, 1], 'L' => [2, 1]];
    if (!isset($pos[$slot]) || !in_array($seat, ['1', '2'], true)) return [];
    [$col, $row] = $pos[$slot];
    // 固定 me='1' 的物理坐标：seat1 → x=col,y=2+row；seat2 → x=2-col,y=1-row
    $x = ($seat === '1') ? $col : (2 - $col);
    $y = ($seat === '1') ? (2 + $row) : (1 - $row);
    $out = [];
    foreach ([[$y - 1, $x], [$y + 1, $x], [$y, $x - 1], [$y, $x + 1]] as [$ny, $nx]) {
        if ($ny < 0 || $ny > 3 || $nx < 0 || $nx > 2) continue;
        $mine  = ($ny >= 2);                       // y>=2 = 座位1 半场
        $tSeat = $mine ? '1' : '2';
        $tRow  = $mine ? ($ny - 2) : (1 - $ny);    // 对方要翻回它自己的 row
        $tCol  = $mine ? $nx : (2 - $nx);          // 对方要翻回它自己的 col
        foreach ($pos as $s => [$c, $r]) {
            if ($c === $tCol && $r === $tRow) { $out[] = ['seat' => $tSeat, 'slot' => $s]; break; }
        }
    }
    return $out;
}

/**
 * 同列 4 格（含自己那一格）——规则 640-658：「縦方向に並んだ４つの相手と自分のフィールドを列と呼称します」
 * 「列の指定は相手の場のフィールドも含みます」「ＡＤＧＪ，ＢＥＨＫ，ＣＦＩＬ はそれぞれ同列」。
 * ⚠️ 这不是 battleSameCol()（那是「攻击者 AF ↔ 自己 DF」的战斗列配对，只有 2 格），也不是同座位 2 格：
 *    卡文的「列」跨座位，一共 4 格。
 * 与 fieldNeighbors() 和 web/engine/geom.js 的 sameCol() 同源：固定 me='1' 的物理坐标，
 * x = (seat==='1') ? col : (2-col)；y=0..3 依次是「相手DF → 相手AF → 自分AF → 自分DF」，
 * 再反查回 (座位, 格位)（= geom.js 的 fromRR，rr 升序）。
 * 例：座位 1 的 G 格 → [2:L, 2:I, 1:G, 1:J]。未知 seat/slot → []（不猜）。
 * @return array<int,array{seat:string,slot:string}>
 */
function sameColSlots(string $seat, string $slot): array {
    static $pos = ['G' => [0, 0], 'H' => [1, 0], 'I' => [2, 0], 'J' => [0, 1], 'K' => [1, 1], 'L' => [2, 1]];
    if (!isset($pos[$slot]) || !in_array($seat, ['1', '2'], true)) return [];
    [$col] = $pos[$slot];
    $x = ($seat === '1') ? $col : (2 - $col);
    $out = [];
    for ($y = 0; $y <= 3; $y++) {
        $mine  = ($y >= 2);                        // y>=2 = 座位1 半场
        $tSeat = $mine ? '1' : '2';
        $tRow  = $mine ? ($y - 2) : (1 - $y);      // 对方要翻回它自己的 row
        $tCol  = $mine ? $x : (2 - $x);            // 对方要翻回它自己的 col
        foreach ($pos as $s => [$c, $r2]) {
            if ($c === $tCol && $r2 === $tRow) { $out[] = ['seat' => $tSeat, 'slot' => $s]; break; }
        }
    }
    return $out;
}

/**
 * 群体 continuous 的目标选择器：把 cont 条目的 to（数组）求值成 [[座位, 实例id], ...]。
 * 严格白名单——未知 side/geo/where 字段一律返回 null（整条不产出 = 不猜）。
 * 只数「场上正面角色实例 + 卡属性/orig 等静态字段」，不读 battleStat 派生值（防自引用/不动点）。
 * @return array<int,array{0:string,1:int}>|null
 */
function contSelectTargets(array $spec, array $r, string $srcSeat, array $src): ?array {
    $side = sstr($spec['side'] ?? '');
    if (!in_array($side, ['own', 'both'], true)) return null;
    $geo = sstr($spec['geo'] ?? '');
    if (!in_array($geo, ['any', 'adjacent'], true)) return null;
    $where = $spec['where'] ?? [];
    if ($where !== [] && !is_array($where)) return null;
    foreach (array_keys(is_array($where) ? $where : []) as $wk) {
        if (!in_array($wk, ['attr', 'origContains', 'r'], true)) return null;   // 未知过滤键不猜
    }
    $limit = $spec['n'] ?? null;
    if ($limit !== null && (!is_numeric($limit) || (int)$limit < 0)) return null;

    // 邻接中心：来源实例的 slot（IT 落场时 slot = 宿主 slot，见 placeCard）。
    $nb = [];
    if ($geo === 'adjacent') {
        $center = sstr($src['slot'] ?? '');
        if ($center === '') return null;
        foreach (fieldNeighbors($srcSeat, $center) as $p) $nb[$p['seat'] . ':' . $p['slot']] = true;
    }

    $picked = [];
    foreach (($side === 'both') ? ['1', '2'] : [$srcSeat] as $s) {
        foreach (($r['zones'][$s]['field'] ?? []) as $c) {
            if (!is_array($c)) continue;
            $i = (int)($c['i'] ?? 0);
            if ($i <= 0) continue;
            $lay = sstr($c['layer'] ?? '');
            if ($lay === '') $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;                 // 「キャラ」只给角色，不给 IT/AR/other
            if (empty($c['f'])) continue;                  // 盖伏卡不产出（不猜它的存在）
            $slot = sstr($c['slot'] ?? '');
            if ($geo === 'adjacent') {
                $isSelf = ($s === $srcSeat && $slot === ($src['slot'] ?? ''));
                if (!($isSelf && !empty($spec['self'])) && !isset($nb[$s . ':' . $slot])) continue;
            }
            $rec = cardRecord(sstr($c['c'] ?? ''));
            if ($rec === null) continue;                   // 卡数据缺失不猜
            if (is_array($where)) {
                if (isset($where['attr'])) {
                    $attrs = array_map('sstr', (array)($rec['a'] ?? []));
                    if (!in_array(sstr($where['attr']), $attrs, true)) continue;
                }
                if (isset($where['origContains']) && strpos(sstr($rec['orig'] ?? ''), sstr($where['origContains'])) === false) continue;
                if (isset($where['r']) && (int)($c['r'] ?? 0) !== (int)$where['r']) continue;
            }
            $picked[] = [$s, $i];
        }
    }
    if ($limit !== null) $picked = array_slice($picked, 0, (int)$limit);
    return $picked;   // 空数组 = 无人满足，整条不产出（不是错误）
}

/** A 类动态计数求值（docs/40）：只数「卡身份 + 宿主 + 格位」的静态场面事实，
 *  绝不读 battleStat / cont 派生值（防自引用 / 不动点），无 once、无事件队列。
 *  spec: ['what'=>'equip', 'cid'=>'IT-XXXX', 'side'=>'ally'|'both'|'adjacent']
 *  返回「装备该 cid 的角色数」（int）；非法 spec → null → 整条不产出（不猜）。
 *  ITEM_LIMIT=1 → 每个角色最多一件道具，按宿主实例去重即可；宿主必须现在还在场且正面。 */
function contCount(array $spec, array $r, string $srcSeat, array $src): ?int {
    $what = sstr($spec['what'] ?? '');
    $cid  = sstr($spec['cid'] ?? '');
    $side = sstr($spec['side'] ?? '');
    if ($what !== 'equip' || $cid === '' || !in_array($side, ['ally', 'both', 'adjacent'], true)) return null;
    if (cardLayer($cid) !== 'item') return null;                 // 只数道具装备者，别数角色同名卡
    // adjacent 先建邻格集合（fieldNeighbors 跨座位镜像，D 类已补；FAQ 6232 不问敌我）
    $nb = [];
    if ($side === 'adjacent') {
        $center = sstr($src['slot'] ?? '');
        if ($center === '') return null;
        foreach (fieldNeighbors($srcSeat, $center) as $p) $nb[$p['seat'] . ':' . $p['slot']] = true;
    }
    $seats = ($side === 'ally') ? [$srcSeat] : ['1', '2'];
    $hosts = [];
    foreach ($seats as $s) {
        $field = $r['zones'][$s]['field'] ?? [];
        if (!is_array($field)) continue;
        // 宿主角色索引：必须在同座位 field 且正面（盖伏不猜）
        $roles = [];
        foreach ($field as $c) {
            if (!is_array($c)) continue;
            $i = (int)($c['i'] ?? 0);
            if ($i <= 0 || empty($c['f'])) continue;
            $lay = sstr($c['layer'] ?? '');
            if ($lay === '') $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;
            $roles[$i] = $c;
        }
        foreach ($field as $c) {
            if (!is_array($c) || sstr($c['c'] ?? '') !== $cid) continue;
            $lay = sstr($c['layer'] ?? '');
            if ($lay === '') $lay = cardLayer($cid);
            if ($lay !== 'item') continue;
            $hid = (int)($c['host'] ?? 0);
            if ($hid <= 0 || !isset($roles[$hid])) continue;      // 宿主离场 / 盖伏 → 不计
            if ($side === 'adjacent') {
                $hKey = $s . ':' . sstr($roles[$hid]['slot'] ?? '');
                if (!isset($nb[$hKey])) continue;
            }
            $hosts[$s . ':' . $hid] = true;                       // 按宿主去重
        }
    }
    return count($hosts);
}

function recomputeContinuous(array $r): array {
    $out = [];
    foreach (['1', '2'] as $seat) {
        $field = $r['zones'][$seat]['field'] ?? [];
        if (!is_array($field)) continue;
        // 同座位 field 内先建实例索引：IT 的 host 绑定、AR 的 slot 目标都只认「现在还在场」的卡。
        $onField = [];
        foreach ($field as $c) {
            if (!is_array($c)) continue;
            $i = (int)($c['i'] ?? 0);
            if ($i > 0) $onField[$i] = $c;
        }
        $seen = [];
        foreach ($onField as $i => $src) {
            $cont = $src['cont'] ?? null;
            if (!is_array($cont)) continue;
            // ③ r=1 的来源照样进入重算：常時型不随「已行动」消失，这里刻意不检查 r。
            foreach ($cont as $gIdx => $g) {
                if (!is_array($g)) continue;
                $key = sstr($g['k'] ?? '');
                if (!in_array($key, ['ap', 'dp', 'sp'], true)) continue;   // 未知属性不猜
                if (!is_numeric($g['n'] ?? null)) continue;                 // 数值缺失不猜
                $n = (int)$g['n'];
                if ($n === 0) continue;
                // A 类动态计数：n 乘场面计数。cnt 非法 → null → 整条不产出（不猜）；
                // 数到 0 人 → 不产出。只数静态场面事实，绝不读 battleStat 派生值（防自引用）。
                if (isset($g['cnt']) && is_array($g['cnt'])) {
                    $cnt = contCount($g['cnt'], $r, $seat, $src);
                    if ($cnt === null || $cnt <= 0) continue;
                    $n *= $cnt;
                }
                $toRaw = $g['to'] ?? 'self';
                $ability = (int)($g['a'] ?? 0);
                // 目标列表 [[座位, 实例id], ...]。旧路径 to='self|host|slot' 单目标；
                // 新路径 to=数组（selector）可多目标、可跨座位。两条路径互不改变对方行为。
                $targets = [];
                if (is_array($toRaw)) {
                    $sel = contSelectTargets($toRaw, $r, $seat, $src);
                    if ($sel === null) continue;                           // 非法 spec 整条不产出
                    $targets = $sel;
                    $toTag = 'sel:' . md5((string)json_encode($toRaw));     // 规范化 token 进去重键
                } else {
                    $to = sstr($toRaw);
                    // 目标实例：self=来源自身；host=IT 绑定宿主；slot=AR 当前同格角色。
                    // ② 宿主 / 同格角色必须现在还在 field，否则该 continuous 不产出（离场即消失）。
                    if ($to === 'host') {
                        $hid = (int)($src['host'] ?? 0);
                        if ($hid <= 0 || !isset($onField[$hid])) continue;
                        $target = $hid;
                    } elseif ($to === 'slot') {
                        $t = battleCharAt($r, $seat, sstr($src['slot'] ?? ''));
                        if ($t === null) continue;
                        $target = (int)($t['i'] ?? 0);
                        if ($target <= 0) continue;
                    } elseif ($to === 'self') {
                        $target = $i;
                    } else {
                        continue;                                          // 不支持的目标模式不猜
                    }
                    $targets = [[$seat, $target]];
                    $toTag = $to;
                }
                $when = sstr($g['when'] ?? '');
                foreach ($targets as [$tSeat, $target]) {
                    if ($target <= 0) continue;
                    // ⓪ 条件门控（B 类）：when 未满足则不产出，且不占用去重键。
                    if ($when !== '' && !contCondition($when, $r, $tSeat, $target, $i)) continue;
                    // ① 同源不叠加：来源 + **条目下标**（替旧的 a，避免同源两条同 k 互吞）
                    //    + 目标座位 + 目标 + 属性 + 目标模式 只计一次。
                    $dk = $seat . ':' . $i . ':' . $gIdx . ':' . $toTag . ':' . $tSeat . ':' . $target . ':' . $key;
                    if (isset($seen[$dk])) continue;
                    $seen[$dk] = true;
                    // 🚨 外键用**目标座位** $tSeat（跨座位 selector 必须）；旧路径 $tSeat===$seat 逐字等价。
                    if (!isset($out[$tSeat][$target]) || !is_array($out[$tSeat][$target])) $out[$tSeat][$target] = [];
                    $out[$tSeat][$target][$key] = ($out[$tSeat][$target][$key] ?? 0) + $n;
                }
            }
        }
    }
    // ④ 没有 once / 事件队列：同一 $r 永远算出同一结果，AR 移动只是换个 slot 再算，不会重复触发。
    return $out;
}

// 取一张卡在本场战斗中的**修正后**数值（原始值 + battle.sp 里累积的修正）。
// ⚠️ 这是战斗判定的唯一取数入口：直接用 cardStat() 会漏掉サポート 加的数值。
//    「元のＡＰ」（伤害用）**不走这里** —— 它按定义不受任何修正（AGENTS 的 DMG 口径）。
function battleStat(array $r, string $seat, int $cidI, array $card, string $key, ?array $contCache = null): ?int {
    $base = cardStat(sstr($card['c'] ?? ''), $key);
    if ($base === null) return null;
    /* ① 卡上自己的能力值修正（`modify` op 写入的 md）。
       这是「当前值 vs 原始值」的分离点：`cardStat` 永远给**原始值**（伤害要用它），
       这里才叠加修正（判定要用它）。见 docs/34 §3.4 / §4 第 1 批 1a。 */
    $md = $card['md'] ?? null;
    if (is_array($md) && isset($md[$key]) && is_numeric($md[$key])) $base += (int)$md[$key];
    /* ② 常時型（continuous）派生重算增量：从当前场面纯推导，不回写 $r、不碰原始值。
       同源不叠加 / 离场消失（含 IT host 离场）/ 已行动仍生效 / AR 移动不重触发
       全部在 recomputeContinuous() 内实现；这里只叠加结果。 */
    // 批量场景（battleResolve 的四次取数）可由调用方传一次算好的派生表，避免重复扫全场。
    // ⚠️ 只在这一个函数里替换取数来源：缓存的内容仍是同一份 recomputeContinuous() 结果。
    $cont = $contCache ?? recomputeContinuous($r);
    if (isset($cont[$seat][$cidI][$key]) && is_numeric($cont[$seat][$cidI][$key]))
        $base += (int)$cont[$seat][$cidI][$key];
    /* ②b 对局级 stack 累加（IT-0278 集中力）：整局每回合+1，回合结束不消失。
       与 cont 同为纯派生（读 gameUse.stack，不写 $r），宿主离场即消失。 */
    $stack = recomputeStack($r);
    if (isset($stack[$seat][$cidI][$key]) && is_numeric($stack[$seat][$cidI][$key]))
        $base += (int)$stack[$seat][$cidI][$key];
    /* ③ サポート 修正（战斗中临时加值，战斗结束随 battle 消失） */
    $b = battleOf($r);
    if ($b === null) {
        return min(127, $base);           // 规则 406：能力值上限 127
    }
    foreach (($b['sp'] ?? []) as $m) {
        if (!is_array($m)) continue;
        if ((int)($m['i'] ?? 0) !== $cidI) continue;
        if (sstr($m['seat'] ?? '') !== $seat) continue;
        if (sstr($m['k'] ?? '') !== $key) continue;
        $base += (int)($m['n'] ?? 0);
    }
    return min(127, $base);               // 规则 406：上限 127（超过就夹，不报错）
}

/**
 * ダウンの解決（规则 1903-1907）：把「已标记ダウン」的卡破弃进墓地。
 *
 * 三个参数都有规则出处，缺一条就会算错：
 *   $prevent  —— 「ダウンしない」拦截（2658-2660）。返回 true 时**不破弃且清除标记**
 *                （卡被救下来了，就不该留着ダウン状态继续影响后续判定）。
 *   $replace  —— 「ダウンするとき」置换（卡池 114 张）。返回非空字符串时表示「已被替换处理」，
 *                本函数不动卡，由调用方自己处理（例如改成除外 / 回手牌）。
 *   $declare  —— 诱発登记回调。「ダウンしたとき」的诱発在**这里登记、战斗结束时才解决**（1909 / 2201），
 *                所以本函数只把事件交给它，不负责解决。
 *
 * 返回 'trashed' / 'prevented' / 'replaced' / 'notfound'。
 */
function downResolve(array &$r, string $seat, int $cidI,
                     ?callable $prevent = null, ?callable $replace = null, ?callable $declare = null): string {
    $idx = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
        if ((int)($c['i'] ?? 0) === $cidI) { $idx = $k; break; }
    }
    if ($idx === null) return 'notfound';
    if (empty($r['zones'][$seat]['field'][$idx]['dn'])) return 'notfound';   // 没标记就不解决，绝不凭空破弃

    // ① 「ダウンしない」优先于一切（2658-2660：该信息存在时「ダウンと判定されません」）
    if ($prevent !== null && $prevent($r, $seat, $cidI) === true) {
        downClear($r, $seat, $cidI);
        return 'prevented';
    }
    // ② 「ダウンするとき」置换（114 张卡用这个时点改写结果）
    if ($replace !== null) {
        $rr = $replace($r, $seat, $cidI);
        if (is_string($rr) && $rr !== '') return 'replaced';
    }
    // ③ 兑现：破弃（1906-1907「破棄（ダウン）します」）
    //    先登记诱発（1909：解决推迟到战斗结束），再动卡 ——
    //    顺序反过来会让「ダウンしたとき」的效果读不到那张卡已经进墓地的事实（2201 明确说「ゴミ箱に置かれた後」）。
    $card = $r['zones'][$seat]['field'][$idx];
    if ($declare !== null) $declare($r, $seat, $cidI, $card);
    array_splice($r['zones'][$seat]['field'], $idx, 1);
    unset($card['dn'], $card['slot'], $card['layer'], $card['host'], $card['fromSlot'], $card['x'], $card['y'], $card['gr'], $card['fb'], $card['et']);
    $card['f'] = true;   // 墓地公开
    $card['r'] = 0;
    $r['zones'][$seat]['trash'][] = $card;
    return 'trashed';
}

/* ══════════════════════════════════════════════════════════════════════════
   战斗（规则 0850，行 1798-1919）
   ══════════════════════════════════════════════════════════════════════════
   状态形状（**冻结契约**，字段名一个都不许改 —— 前端/AI/断言都按它读写）：

     battle = null | [
       'a'    => 攻击者卡实例 id          // 攻方 AF 上的角色
       'd'    => 防御者卡实例 id | 0      // 守方 DF 上的角色；**0 = 守方不指定**（规则 1845 允许）
       'seat' => '1'|'2'                  // 攻方座位
       'ph'   => 'defend'|'battle'|'result'|'damage'
       'pri'  => '1'|'2'                  // 当前该谁表态（**宣言优先权**，与 chain.priority 同一语义）
       'prioInfo' => ['1'=>bool,'2'=>bool]?// 本场战斗里双方是否持有**「優先」情報**（battlePrio 写入）
                                          // ⚠️ 与上面的 pri 是**两个不同概念**：pri = 谁先表态；prioInfo = 卡的战斗结果優先情報
       'sp'   => [{i,seat,k,n}]?           // サポート 的数值修正（战斗结束时随 battle 消失）
       'pendingDmg' => int?                // ph='damage' 时：守方还没表态的战斗伤害点数
     ]

   阶段流转（规则 1821-1833 的 ○進行）：
      declare 攻击（op attack）→ ph='defend'，等守方指定防御者或不指定
      op defend（指定 d）或不指定 → ph='battle'
      ph='battle' 是「バトル中宣言タイミング」，双方各可表态；双方都结束 → ph='result'
      op battleResolve → 结算；**若守方有シールド且还有未表态伤害 → ph='damage'**，
        battle 不清空，由守方用 battleDamage 逐点选择（用盾 or 破弃牌库），结清后才清空
      op battleDamage → 处理 pendingDmg 的 1 点或全部

   ⚠️ 本期**只做能一眼定死的部分**，两条明确的降级（都符合 AGENTS §0「不猜」）：
     ① 「優先」情報**不从自由文本解析**：cards.json 没有这个结构化字段。
        改由玩家在战斗中用 battlePrio op 显式声明（= 把卡面效果给出的情報告诉引擎），
        引擎再按 1864-1902 走两段式判定；没有 優先 情報时退化成通常链，
        与旧实现逐字等价（回归基线不变）。
     ② **战斗中专有宣言（サポート/特殊能力/イベント）暂不接入 chain**：
        那要求 chain 与 battle 双向嵌套，属 S4。本期 ph='battle' 只提供「结束表态」这一个动作。
   ══════════════════════════════════════════════════════════════════════════ */

// 读 battle（缺键当 null，老房间也安全）。
function battleOf(array $r): ?array {
    $b = $r['battle'] ?? null;
    return is_array($b) ? $b : null;
}

// 在自己场上的指定格位找角色。返回卡或 null。
function battleCharAt(array $r, string $seat, string $slot): ?array {
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
        if (sstr($c['slot'] ?? '') !== $slot) continue;
        $lay = sstr($c['layer'] ?? '');
        if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($c['c'] ?? ''));
        if ($lay === 'char') return $c;
    }
    return null;
}

// 同列映射：G/H/I（AF）↔ J/K/L（DF）。攻击必须「同列」才能被防御（规则 1841「バトル使用列」）。
function battleSameCol(string $slot): string {
    $m = ['G' => 'J', 'H' => 'K', 'I' => 'L', 'J' => 'G', 'K' => 'H', 'L' => 'I'];
    return $m[$slot] ?? '';
}

// 该格位属于 AF（前卫）还是 DF（后卫）。
function battleIsAF(string $slot): bool { return in_array($slot, ['G', 'H', 'I'], true); }

/* ── T-068（Q4 规则核对，docs/50 §2）：サイドアタック / アタッカー / ディフェンダー ──
   サイドアタック（docs/37 p19 印刷 79）：「このキャラを攻撃側でバトル攻撃キャラに指定したときに使用する。
   このバトルのバトル列は、このキャラに隣接した列1つになる。」＋FAQ docs/07:7405-7411：
   宣言攻击、指定攻击角色时声明并支付使用代偿，以指定列为本次战斗列，该列守方 DF 可宣言防御。
   相邻列映射（AF → 可选守方 DF 格）：G→K，H→J 或 L，I→K（不可跨列：G 不能打 L、I 不能打 J）。 */

/** サイドアタック 可选的相邻列守方 DF 格位（Q4：AF 左/中/右 → 仅相邻列，不可跨列）。 */
function sideAttackAdjDfCols(string $afSlot): array {
    static $m = [
        'G' => ['K'],
        'H' => ['J', 'L'],
        'I' => ['K'],
    ];
    return $m[$afSlot] ?? [];
}

/** 归一化斜向目标列参数：接受守方 DF 格（J/K/L）或对应 AF 格（G/H/I），统一转成 J/K/L。 */
function normalizeBattleCol(string $raw): string {
    $s = strtoupper(trim($raw));
    if (in_array($s, ['J', 'K', 'L'], true)) return $s;
    if (in_array($s, ['G', 'H', 'I'], true)) return battleSameCol($s);
    return '';
}

/**
 * 读「サイドアタック」紧后的青文字代偿原文（CH-0971「自分のデッキを１枚破棄する。」）。
 * 为什么回查卡面原文：abilities.php 只把青文字代偿记成 `cost_from='blue-text'`（它把代偿行从
 * text 里剥掉了，那是为「能力正文」服务的合理设计），消费方拿不到具体形态；但这里绝不自写第二套
 * 能力切分器 —— 只按同样的「能力名 → 紧后一行」形态取原始行，形态不匹配一律交回 unsupported。
 */
function sideAttackBlueCostText(string $cid): string {
    if ($cid === '' || !function_exists('ability_card_text')) return '';
    $raw = ability_card_text($cid);
    if ($raw === '') return '';
    $hit = false;
    foreach (preg_split('/\r\n|\r|\n/u', $raw) ?: [] as $ln) {
        $t = trim((string)$ln);
        if ($t === '' || mb_strpos($t, '※', 0, 'UTF-8') === 0) continue;
        if (!$hit) { if ($t === 'サイドアタック') $hit = true; continue; }
        return $t;   // 紧跟在能力名后的第一非空行
    }
    return '';
}

/**
 * 解析攻击者「サイドアタック」的使用代偿类型：
 *  - ['kind'=>'free']                           ：卡面 [0]，或 grantAbility 临时授予（卡面无原条目）
 *  - ['kind'=>'cost', 'syms'=>['Moon',...]]     ：属性费用（走既有 costMatchError 最大流校验）
 *  - ['kind'=>'mill', 'n'=>1]                   ：自分のデッキを１枚破棄する。（CH-0971）
 *  - ['kind'=>'unsupported', 'why'=>string]     ：其他无法确定语义的代偿（AGENTS §0 不猜）
 */
function sideAttackCostSpec(array $r, string $seat, array $card): array {
    $cid = sstr($card['c'] ?? '');
    if ($cid !== '' && function_exists('lycee_card_abilities')) {
        foreach (lycee_card_abilities($cid) as $ab) {
            if (sstr($ab['name'] ?? '') !== 'サイドアタック') continue;
            $syms = is_array($ab['cost'] ?? null) ? $ab['cost'] : [];
            if ($syms) {
                $clean = [];
                foreach ($syms as $s) {
                    if ($s === 'T') return ['kind' => 'unsupported', 'why' => '该卡的 サイドアタック 含非属性代偿，请手动处理'];
                    $clean[] = (string)$s;
                }
                return ['kind' => 'cost', 'syms' => $clean];
            }
            if (sstr($ab['cost_from'] ?? '') === 'blue-text') {
                $bt = sideAttackBlueCostText($cid);
                if ($bt !== '' && preg_match('/^自分のデッキを([０-９0-9]+)枚破棄する。$/u', $bt, $mm)) {
                    $n = (int)strtr($mm[1], ['０' => '0', '１' => '1', '２' => '2', '３' => '3', '４' => '4',
                                              '５' => '5', '６' => '6', '７' => '7', '８' => '8', '９' => '9']);
                    if ($n >= 1 && $n <= 20) return ['kind' => 'mill', 'n' => $n];
                }
                return ['kind' => 'unsupported', 'why' => '该卡的 サイドアタック 代偿暂不支持自动支付，请手动处理'];
            }
            $txt = sstr($ab['text'] ?? '');
            if ($txt === '' || strpos($txt, '[0]') !== false) return ['kind' => 'free'];
            return ['kind' => 'unsupported', 'why' => '该卡的 サイドアタック 代偿暂不支持自动支付，请手动处理'];
        }
    }
    // 经由 grantAbility 临时赋予且卡面无原条目的 サイドアタック：默认视为 [0]
    return ['kind' => 'free'];
}

/**
 * 攻击宣言的合法性（规则 1803-1805 + 1836）。
 * 返回 '' = 合法；非空 = 拒绝原因（给玩家看，**不含规则行号** —— AGENTS §4）。
 */
function battleAttackCheck(array $r, string $seat, int $cidI): string {
    if (battleOf($r) !== null) return '已经在进行一场战斗，先把它打完';
    if (!empty($r['chain'])) return '连锁进行中，先处理完连锁';
    $card = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $cidI) { $card = $c; break; }
    if ($card === null) return '攻击者必须是自己场上的角色';
    $lay = sstr($card['layer'] ?? '');
    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return '只有角色可以攻击';
    if (charHasForbid($r, $seat, $card, 'noBattle')) return '这个角色バトル参加キャラに指定できない，不能攻击';
    $slot = sstr($card['slot'] ?? '');
    if (!battleIsAF($slot)) return '只有前卫（AF）的角色可以攻击';
    // 未行动才能攻击：攻击会把角色转成已行动（规则 1836 的「未行動状態」是防御侧条件，
    // 攻击侧由 499-506 的「攻撃」行动本身产生已行动。已行动者再攻击 = 同一回合打两次，必须拦）
    if ((int)($card['r'] ?? 0) === 1) return '这个角色已经行动过了，唤醒后才能再攻击';
    // 登場ターン制限（规则 1435-1436）：刚登场的角色本回合不能攻击，到自己回合开始才解除。
    // 放在「已行动」检查之后：两个是不同的拦截理由，文案必须能区分，否则玩家不知道该等什么。
    $jtDeny = turnLimitDeny($card, '攻击', $r, $seat);
    if ($jtDeny !== '') return $jtDeny;
    // 攻击者必须在自己 AF；且行动权在当前 TP 且处于主要阶段（规则 1400-1401「自分がＴＰのメインフェイズ」）
    if (sstr($r['turn']['tp'] ?? '1') !== $seat) return '只有在自己的回合才能攻击';
    if (sstr($r['turn']['phase'] ?? 'start') !== 'main') return '只能在主要阶段攻击';
    return '';
}

/**
 * 攻击宣言的前置校验（T-068，压快照之前调用）：在 battleAttackCheck() 之上叠加「斜向攻击」。
 * 返回 '' = 合法；非空 = 拒绝原因（给玩家看，不含规则行号）。
 * 规则依据（Q4）：サイドアタック 在「指定攻击角色时」声明并支付使用代偿，把本场战斗列改为
 * 与攻击者相邻的一列；同列指定（或未传 sideCol）一律按普通攻击处理，不触发代偿。
 */
function battleAttackPrecheck(array $r, string $seat, array $op): string {
    $ids = $op['ids'] ?? [];
    if (!is_array($ids) || !$ids || !is_scalar($ids[0])) return '';   // 非法 ids 交原分支静默忽略
    $cidI = (int)$ids[0];
    $msg = battleAttackCheck($r, $seat, $cidI);
    if ($msg !== '') return $msg;
    $rawSide = $op['sideCol'] ?? '';
    if (!is_scalar($rawSide) || trim((string)$rawSide) === '') return '';
    $dstCol = normalizeBattleCol((string)$rawSide);
    if ($dstCol === '') return '斜向攻击目标列无效（只能指定左/中/右列）';
    $card = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $cidI) { $card = $c; break; }
    if ($card === null) return '攻击者必须是自己场上的角色';
    $slot = sstr($card['slot'] ?? '');
    if ($dstCol === battleSameCol($slot)) return '';   // 指定同列 = 普通攻击，不触发代偿
    if (!charHasBasicAbility($card, 'サイドアタック', $r, $seat)) return '这个角色没有 サイドアタック，不能攻击其他列';
    if (!in_array($dstCol, sideAttackAdjDfCols($slot), true)) return 'サイドアタック 只能指定与攻击者相邻的列';
    $spec = sideAttackCostSpec($r, $seat, $card);
    if ($spec['kind'] === 'cost') {
        $err = chainCostIdsError($r, $seat, $op, $spec['syms']);
        if ($err !== '') {
            return $err === '没有提交费用卡'
                ? 'サイドアタック 需要支付属性代偿：请选择手牌费用卡'
                : $err;
        }
    } elseif ($spec['kind'] === 'mill') {
        $n = (int)($spec['n'] ?? 0);
        if (count($r['zones'][$seat]['deck'] ?? []) < $n) return '牌库张数不足，无法支付 サイドアタック 的代偿';
    } elseif ($spec['kind'] === 'unsupported') {
        return sstr($spec['why'] ?? '该卡的 サイドアタック 代偿暂不支持自动支付，请手动处理');
    }
    return '';
}

// 防御者指定的合法性（规则 1838-1845）。返回 '' = 合法。
function battleDefendCheck(array $r, array $b, string $seat, int $cidI): string {
    if ($b['ph'] !== 'defend') return '现在不是指定防御者的时机';
    if ($seat === $b['seat']) return '防御者由守方指定（不能自己指派）';
    if ($seat !== $b['pri']) return '现在不是自己的表态时机';
    // 找攻方那个角色，拿它的列（T-068：先读战斗列 battle.col —— サイドアタック 可把战斗列移到相邻列）
    $atk = null;
    foreach (($r['zones'][$b['seat']]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === (int)$b['a']) { $atk = $c; break; }
    if ($atk === null) return '攻击者已经不在场上了，这场战斗无法继续';
    $col = normalizeBattleCol(sstr($b['col'] ?? ''));
    if ($col === '') $col = battleSameCol(sstr($atk['slot'] ?? ''));
    if ($col === '') return '攻击者的格位异常，无法确定战斗列';
    $df = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $cidI) { $df = $c; break; }
    if ($df === null) return '防御者必须是自己场上的角色';
    $lay = sstr($df['layer'] ?? '');
    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($df['c'] ?? ''));
    if ($lay !== 'char') return '只有角色可以防御';
    if (charHasForbid($r, $seat, $df, 'noBattle')) return '这个角色バトル参加キャラに指定できない，不能作为防御者';
    // 1841-1843 三个条件全都要满足
    if (sstr($df['slot'] ?? '') !== $col) {
        return !empty($b['col'])
            ? '防御者必须位于本次 サイドアタック 指定的列（' . $col . ' 格）'
            : '防御者必须与攻击者同列';
    }
    if (battleIsAF(sstr($df['slot'] ?? ''))) return '防御者必须在自己后卫（DF）';
    if ((int)($df['r'] ?? 0) === 1) return '这个角色已经行动过了，不能作为防御者';
    return '';
}

/**
 * 这张参战角色是否持有「優先」情報（規則 1864-1902 的两段式判定依据）。
 *
 * ⚠️ 术语辨析（本文件里三个容易混的东西）：
 *   · `turn.tp` / `chain.priority` / `battle.pri` —— **宣言优先权**（谁先动、谁先表态）；
 *   · `battle.prioInfo` / `card.prioInfo` —— 本函数读的**「優先」情報**（规则 1864-1912：
 *     「バトルの結果について『優先』の情報を得ている」，只决定战斗结果里哪几步进行）；
 *   · 规则 0900 的「○優先」与 2312 的「否定の優先」是**规则层级优先**，与战斗无关。
 *
 * 为什么需要运行时来源：卡面原文里这条情報只出现在**特殊能力/效果文本**里，`cards.json` 没有对应的
 * 结构化字段（全卡池实测：`eff` 含「優先」的卡 **0/9728**）。按 AGENTS §0「不猜」，引擎不能自己从
 * 自由文本里解析它 —— 所以由玩家在战斗中用 `battlePrio` op 显式声明（= 把卡面给出的情報告诉引擎），
 * 引擎据此走与规则书一致的两段式判定。
 * 两个来源都认：
 *   · `battle.prioInfo[seat]` —— 本场战斗里该座位已声明持ち（战斗结束随 battle 清空）
 *   · 卡实例上的 `prioInfo`   —— 由将来的效果执行器直接写在卡上（本期不写，留接口）
 */
function battleHasPriority(array $r, string $seat, array $card): bool {
    if (!empty($card['prioInfo'])) return true;
    $b = battleOf($r);
    if ($b !== null && isset($b['prioInfo'][$seat])) {
        // 两种写法都认：按座位（布尔）或按角色实例 id（更精确，将来的效果执行器可直接写）
        if ($b['prioInfo'][$seat] === true) return true;
        if (is_array($b['prioInfo'][$seat]) && !empty($b['prioInfo'][$seat][(int)($card['i'] ?? 0)])) return true;
    }
    // 卡面能力里若出现名为「優先」的条目也认（当前卡池无此名，留接口，不解析自由文本）
    $cid = sstr($card['c'] ?? '');
    if ($cid !== '' && function_exists('lycee_card_abilities')) {
        foreach (lycee_card_abilities($cid) as $ab) {
            if (sstr($ab['name'] ?? '') === '優先') return true;
        }
    }
    return false;
}
/**
 * 战斗中的宣言限制（規則 1850）：主要阶段的宣言タイミング在战斗中是**不提供**的，
 * 只有サポート・特殊能力・イベント・基本能力里「战斗中可用」的那些（サポーター等）才行。
 * 判据只取两条**有明文**的：
 *   ① 卡面写「バトル中に使用できない」（四条ステップ系基本能力正文都写着这句 —— 2057-2103）；
 *   ② 名字就是ステップ系（即便某张卡的正文被采集漏了，名字也不会漏）。
 * 其余基本能力**一律放行**：哪些能在战斗中宣言取决于卡效语义，靠自由文本猜就是猜（AGENTS §0）。
 */
function battleAbilityDeny(array $e): string {
    $name = sstr($e['name'] ?? '');
    $text = sstr($e['text'] ?? '');
    if (in_array($name, ['ステップ', 'サイドステップ', 'オーダーステップ', 'オーダーチェンジ'], true))
        return '「' . $name . '」只能在主要阶段使用，战斗中不能宣言';
    if (strpos($text, 'バトル中に使用できない') !== false)
        return '这条能力写明战斗中不能使用';
    return '';
}

// 「優先」情報的声明（battlePrio）合法性。与 attack/defend 同构：拒绝在压快照之前分流。
function battlePrioCheck(array $r, string $seat, int $cidI): string {
    $b = battleOf($r);
    if ($b === null) return '当前没有进行中的战斗';
    if (sstr($b['ph'] ?? '') === 'defend') return '还在等对方指定防御者，现在不能声明战斗情報';
    if (sstr($b['ph'] ?? '') === 'damage') return '战斗伤害还没处理完，先处理伤害';
    $found = false;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $cidI) { $found = true; break; }
    if (!$found) return '只能给自己场上的角色声明战斗情報';
    if ((int)($b['a'] ?? 0) !== $cidI && (int)($b['d'] ?? 0) !== $cidI)
        return '这个角色不是本场战斗的参加角色';
    return '';
}
// 守方逐点处理战斗伤害（battleDamage）的合法性。
function battleDamageCheck(array $r, string $seat, array $op): string {
    $b = battleOf($r);
    if ($b === null) return '当前没有进行中的战斗';
    if (sstr($b['ph'] ?? '') !== 'damage') return '现在没有待处理的战斗伤害';
    $foe = chainSeat(sstr($b['seat'] ?? ''));
    if ($seat !== $foe) return '战斗伤害由受到伤害的一方（守方）处理';
    if ((int)($b['pendingDmg'] ?? 0) <= 0) return '没有待处理的战斗伤害点数';
    $via = sstr($op['via'] ?? 'deck');
    if ($via !== 'shield' && $via !== 'deck') return '处理方式只能是「用盾代受」或「破弃牌库」';
    if ($via === 'shield' && shieldCount($r, $seat) <= 0) return '盾区没有卡，无法用盾代受';
    return '';
}

/**
 * 战斗结果结算（规则 1857-1871 的 □バトル結果，逐条对应手顺 1-12）。
 *
 * 返回 ['log'=>[...], 'attackerDown'=>bool, 'defenderDown'=>bool, 'damage'=>int]
 *
 * 手顺映射（**顺序不能改**，每一步都有行号出处）：
 *   1. 防御者未指定 → 跳到 2（只打牌库，不判生死）          1860
 *   2. デッキへのダメージの判定：dmg = 攻击者 DMG            1874
 *   3. デッキへのダメージ：破弃牌库 dmg 张（可被シールド代受）  1876-1881
 *   5/9.  攻撃判定：curAP > 对方 curDP → 给对方「ダウン情報」 1883-1885
 *   7/11. ダウンの解決：把ダウン兑现成破弃                     1903-1907
 *
 * 按 1864-1902 的「優先/通常」两段式判定：有優先情報时走 5→6→7，
 * 否则退化成与旧实现逐字等价的通常链 9→10→11（见下方 battleHasPriority 分支）。
 *
 * ⚠️ 攻击会让攻击者转为已行动（499-506「攻撃」是一个行动），无论命中与否。
 *    守方防御者在被指定时**不**转已行动（规则只要求它「未行動状態」作为条件）。
 */
function battleResolve(array &$r, array $b, callable $log): array {
    $out = ['log' => [], 'attackerDown' => false, 'defenderDown' => false, 'damage' => 0];
    $seat = sstr($b['seat'] ?? '');
    $foe  = chainSeat($seat);

    // 找攻击者（必须还在场，否则战斗中断 —— 规则 1814-1819「バトルの中断」）
    $ai = (int)($b['a'] ?? 0);
    $atk = null; $ak = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) if ((int)($c['i'] ?? 0) === $ai) { $atk = $c; $ak = $k; break; }
    if ($atk === null) { $log('战斗中断：攻击者已不在场上'); return $out; }

    // 攻击是一个行动 → 攻击者转为已行动（无论结果）
    $r['zones'][$seat]['field'][$ak]['r'] = 1;
    // 常時型派生表只依赖「当前场面 + 本场战斗」，下面四次 battleStat 共用同一份即可。
    $contCache = recomputeContinuous($r);

    // 守方不指定防御者（b.d === 0）→ 只打牌库（手顺 1 → 2 → 3 → 4）
    $di = (int)($b['d'] ?? 0);
    if ($di === 0) {
        $dmg = cardDmg(sstr($atk['c'] ?? ''));
        if ($dmg === null) {
            $log('战斗结果：攻击者的伤害数值缺失，本场伤害请手动处理');
            return $out;
        }
        $out['damage'] = $dmg;
        $applied = 0; $stopped = '';
        for ($i = 0; $i < $dmg; $i++) {
            $res = damageDiscard($r, $foe, false);
            if (!empty($res['ask'])) {
                // 守方有シールド：**不替玩家决定**（规则 2338 是「可以」）。
                // 2026-12-10 修正：不再把剩余伤害「一刀切交给手动」—— 那会让「用盾代受 or 破弃牌库」
                // 这个**每一点都要问一次**的权利凭空消失（也等于替玩家放弃了盾）。
                // 改成把剩余点数挂到 battle.pendingDmg，由守方用 battleDamage op 逐点表态；
                // 期间 battle 停在 ph='damage'，结清后才清空（见 case 'battleDamage'）。
                $stopped = '盾';
                break;
            }
            if (empty($res['done'])) { $log('战斗伤害中断：' . sstr($res['reason'] ?? '')); break; }
            if (!empty($res['card']) && is_array($res['card'])) {
                $gone = $res['card']; $gone['f'] = true;
                $r['zones'][$foe]['trash'][] = $gone;
            }
            $applied++;
        }
        if ($applied > 0) $log('战斗伤害：' . $applied . ' 点 → 对方牌库破弃 ' . $applied . ' 张');
        $left = $dmg - $applied;
        if ($left > 0 && $stopped === '盾') {
            $r['battle']['pendingDmg'] = $left;
            $r['battle']['ph'] = 'damage';
            $out['pending'] = $left;
            $log('战斗伤害还剩 ' . $left . ' 点：对方持有シールド，由对方逐点选择「用盾代受」或「破弃牌库」');
        }
        return $out;
    }

    // 有防御者 → 攻防判定（手顺 5-11，走通常链）
    $df = null; $dk = null;
    foreach (($r['zones'][$foe]['field'] ?? []) as $k => $c) if ((int)($c['i'] ?? 0) === $di) { $df = $c; $dk = $k; break; }
    if ($df === null) { $log('战斗中断：防御者已不在场上'); return $out; }

    /* ⚠️ 这四个值必须走 `battleStat()` 而不是 `cardStat()`。
       2026-12-09 实测发现：原来用的是 `cardStat()`（卡面原值），
       于是 **サポート（支援）的数值修正对战斗结果零影响** ——
       `supportApply()` 把修正写进 `$r['battle']['sp']`，而唯一会读它的 `battleStat()`
       从来没被调用过（当时它还是「定义了没人用」的死函数）。
       功能看起来有（UI 能宣言、日志会写「AP+N」），实际结算完全无视 —— 属于最难发现的一类错。
       语义（docs/36 p15 / Master 裁决 D4）：支援把「主要素的 SP」加到目标的 AF→AP / DF→DP，
       战斗结束随 battle 一起消失，所以叠加必须发生在结算这一刻。 */
    $aAp = battleStat($r, $seat, $ai, $atk, 'ap', $contCache);
    $dAp = battleStat($r, $foe, $di, $df, 'ap', $contCache);
    $dDp = battleStat($r, $foe, $di, $df, 'dp', $contCache);
    $aDp = battleStat($r, $seat, $ai, $atk, 'dp', $contCache);

    // 2-3. 先算牌库伤害（无防御者时也已处理；有防御者时**同样要打** —— 手顺 2/3 在 5 之前，
    //      1860 只是说「有防御者就跳到 5」，即**跳过** 2-4，所以有防御者时**不掉牌库**）。
    //      ⚠️ 这一点容易搞反：1860「防御キャラが指定されている場合、５へ進みます」= 跳过伤害。
    $log('战斗开始：' . sstr($atk['c'] ?? '') . '（AP' . var_export($aAp, true) . '/DP' . var_export($aDp, true)
        . '）vs ' . sstr($df['c'] ?? '') . '（AP' . var_export($dAp, true) . '/DP' . var_export($dDp, true) . '）');

    // 5/9. 攻击判定：攻方 AP > 守方 DP → 守方得「ダウン情報」（1884）
    // 10. 守方反击：守方 AP > 攻方 DP → 攻方得「ダウン情報」
    if ($aAp === null || $dDp === null || $dAp === null || $aDp === null) {
        $log('战斗判定中止：AP/DP 数据缺失，结果请手动处理（不猜）');
        return $out;
    }
    /* ── 規則 1864-1902：優先 / 通常 两段式判定 ────────────────────────────
       手順：
         5. 攻撃の判定（優先）—— 只有攻方有「優先」才进行（1888）
         6. 防御の判定（優先）—— 只有守方有「優先」才进行（1892）
         7. ダウンの解決（優先）—— 任一方有「優先」且**另一方**有ダウン情報时进行（1912）
         8. 任一方处于ダウン → 跳到 12（= 跳过下面全部）
         9. 攻撃の判定（通常）—— **5 没有进行时**才进行（1896）
        10. 防御の判定（通常）—— **6 没有进行时**才进行（1899）
        11. ダウンの解決（通常）—— 任一方有ダウン情報时进行（1916）
       2026-12-10 前这里只走「通常」链（注释说数据里没有 優先 情報）。现在：
         · `battleHasPriority()` 认 `battle.prioInfo[seat]`（玩家用 battlePrio op 显式声明）与卡上 `prioInfo`；
         · 没有 優先 情報时，两段式退化成**与旧实现逐字等价**的通常链（SL-01 前的回归基线不变）。
       ダウンの解決顺序按 1906/1907：**先守方、后攻方**。 */
    $ap = battleHasPriority($r, $seat, $atk);
    $dp = battleHasPriority($r, $foe, $df);
    $defDownInfo = false; $atkDownInfo = false;

    // 手順5/6：優先判定
    if ($ap) {
        if ($aAp > $dDp) { $defDownInfo = true; $log('攻撃判定（優先）：攻方 AP' . $aAp . ' > 守方 DP' . $dDp . ' → 守方ダウン'); }
        else $log('攻撃判定（優先）：未击穿守方 DP' . $dDp);
    }
    if ($dp) {
        if ($dAp > $aDp) { $atkDownInfo = true; $log('防御判定（優先）：守方 AP' . $dAp . ' > 攻方 DP' . $aDp . ' → 攻方ダウン'); }
        else $log('防御判定（優先）：未击穿攻方 DP' . $aDp);
    }

    // 手順7/8：優先ダウンの解決 —— 一旦进行，就跳到 12（1867）
    $prioResolved = ($ap && $defDownInfo) || ($dp && $atkDownInfo);
    $defDown = false; $atkDown = false;

    // 7/11. ダウンの解決：**先打标记，再兑现破弃**（1903-1909 / 2201）。
    //      用 downMark + downResolve 两个既有函数，不另写一套破弃逻辑。
    //      诱発在破弃前登记，延后至 case 'battleResolve' 清空 battle 之后才解决（1909 / 2201）。
    $onBattleDown = function (array &$rr, string $s, int $i, array $c): void {
        triggerOnDown($rr, $s, $i, $c, 'battle_end');
        triggerOnLeave($rr, $s, $c, 'battle_end');
    };
    $applyDowns = function (bool $dInfo, bool $aInfo) use (&$r, $foe, $di, $seat, $ai, $onBattleDown): array {
        $gotD = false; $gotA = false;
        if ($dInfo) { downMark($r, $foe, $di);  $gotD = (downResolve($r, $foe, $di, null, null, $onBattleDown) === 'trashed'); }
        if ($aInfo) { downMark($r, $seat, $ai); $gotA = (downResolve($r, $seat, $ai, null, null, $onBattleDown) === 'trashed'); }
        return [$gotD, $gotA];
    };

    if ($prioResolved) {
        [$defDown, $atkDown] = $applyDowns($defDownInfo, $atkDownInfo);
        $log('ダウン解決（優先）完成：一方已倒下 → 本场战斗不进行通常判定');
    } else {
        // 手順9/10：通常判定（各自只在「该侧的優先判定没有进行」时）
        if (!$ap) {
            if ($aAp > $dDp) { $defDownInfo = true; $log('攻撃判定（通常）：攻方 AP' . $aAp . ' > 守方 DP' . $dDp . ' → 守方ダウン'); }
            else $log('攻撃判定（通常）：未击穿守方 DP' . $dDp);
        }
        if (!$dp) {
            if ($dAp > $aDp) { $atkDownInfo = true; $log('防御判定（通常）：守方 AP' . $dAp . ' > 攻方 DP' . $aDp . ' → 攻方ダウン'); }
            else $log('防御判定（通常）：未击穿攻方 DP' . $aDp);
        }
        // 手順11：通常ダウンの解決
        if ($defDownInfo || $atkDownInfo) [$defDown, $atkDown] = $applyDowns($defDownInfo, $atkDownInfo);
    }

    // 战斗结束时点（规则 2205-2210）：本角色参加、未ダウン、且对战角色ダウン → 登记 ボーナス / デッキ・ボーナス
    if ($defDown && !$atkDown) triggerOnBattleEnd($r, $seat, $atk);
    if ($atkDown && !$defDown) triggerOnBattleEnd($r, $foe, $df);

    $out['attackerDown'] = $atkDown;
    $out['defenderDown'] = $defDown;

    // 12. バトルの結果を処理したとき（日志已逐条写，这里只做收口）
    $log('战斗结果处理完毕：' . ($defDown ? '守方被破坏' : '守方存活') . ' / ' . ($atkDown ? '攻方被破坏' : '攻方存活'));
    return $out;
}

/* ══════════════════════════════════════════════════════════════════════════
   诱発引擎（规则 0902，行 1950-1989 / 1909 / 2155-2230）
   ══════════════════════════════════════════════════════════════════════════
   两阶段设计（为什么不能触发时立刻解决）：
     规则 1909「上記のタイミングで処理・誘発しますが、誘発効果の解決はバトルの終了時」
     规则 2201「効果が解決されるのはバトルが終了したとき（キャラがゴミ箱に置かれた後）」
     规则 1971「誘発した効果は効果等の処理中には解決されず、進行中の処理が終了した後に解決されます」
     → 在 5 类触发点（登场 / 离场 / ダウン / 战斗结束 / 登场宣言失败）**只登记（register）**
       进 `$r['triggers']`，等到当前宣言/手顺结束或战斗结束（`battle` 清空、角色进墓之后）
       才由 `triggerResolveAll()` 统一弹出解决（resolve）。

   信息隐藏与回滚：
     · `$r['triggers']`（待解决队列）与 `$r['triggerState']`（1 回合 1 次上限 / 本回合リカバリー标记）
       均属服务端内部状态：由 `sanitize()` 剥离，不污染公开 `state`。
     · 两者随 `zones/chain/battle/reserve` 同一帧进入 `$r['hist'][$seat]` 快照（键 `tr`/`ts`），
       `undo` 时原子回滚，避免「卡回到手牌了但本回合诱発上限仍被消耗」。
   ══════════════════════════════════════════════════════════════════════════ */

const TRIGGER_RESOLVE_MAX = 32;

// 规则 1100 明列的 8 种誘発型基本能力（与 abilityEffectType() 的 'trigger' 支路同一份清单）。
// 为什么不把特殊能力「〜したとき」一并纳入自动触发：特殊能力依赖条件词与目标选择，
// 卡面无结构化字段，仍由既有 AST/手动提示处理（AGENTS §0 不猜）。
function triggerAbilityNames(): array {
    return [
        'リカバリー', 'ターンリカバリー', 'ペナルティ', 'ガッツ',
        'ボーナス', 'デッキ・ボーナス', 'チャージ', 'プリンシパル',
    ];
}

// 懒补房间里的诱発队列与计数表（兼容老房间 JSON 与缺键快照）。
function ensureTriggers(array &$r): void {
    if (!isset($r['triggers']) || !is_array($r['triggers'])) $r['triggers'] = [];
    if (!isset($r['triggerState']) || !is_array($r['triggerState'])) $r['triggerState'] = [];
    if (!isset($r['triggerState']['once']) || !is_array($r['triggerState']['once'])) $r['triggerState']['once'] = [];
    if (!isset($r['triggerState']['recovery']) || !is_array($r['triggerState']['recovery'])) $r['triggerState']['recovery'] = [];
}

// 全角/半角数字串转整数（用于识别「チャージ2」/「チャージ\n[2]」等枚数写法）。
function triggerParseDigits(string $s): int {
    $s = str_replace(
        ['０', '１', '２', '３', '４', '５', '６', '７', '８', '９'],
        ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
        trim($s)
    );
    return ctype_digit($s) ? (int)$s : 0;
}

// 代偿属性英文名 → 提示用符号（只用于给玩家看「ガッツ」需要手动支付哪些代偿）。
function triggerCostLabel(array $cost, string $rawFallback = ''): string {
    if ($cost) {
        $map = ['Snow' => '[雪]', 'Moon' => '[月]', 'Flower' => '[花]', 'Sky' => '[宙]', 'Sun' => '[日]', 'Star' => '[無]', 'T' => '[T]'];
        $out = [];
        foreach ($cost as $sym) $out[] = $map[(string)$sym] ?? ('[' . (string)$sym . ']');
        return implode('', $out);
    }
    return $rawFallback !== '' ? $rawFallback : '[0]';
}

/**
 * 从效果原文抽取出本卡拥有的「誘発型基本能力」条目（复用 abilities.php 的行级切分）。
 *
 * 为什么要在这里做一层轻薄适配而不是改 abilities.php：
 *   ① `ペナルティ / リカバリー / ターンリカバリー / ボーナス / デッキ・ボーナス` 併记的是「効果」
 *      而非「使用代償」，但 `abilities.php` 会把紧跟在能力名后的「自分のデッキを１枚破棄する。」
 *      识别成青文字代偿并从 `text` 里拿掉（保留 `why='effect-type'`），实测命中 123 张卡（如 CH-1800）。
 *      `abilities.php --selftest` 明确依赖该行为，所以不改它，而是在这里按原文行把那句「効果」补回。
 *   ② `チャージ` 併记的是枚数（如 `チャージ２` / `チャージ\n2` / `チャージ\n[2]`），统一归一为 `チャージ` + `chargeN`。
 */
function triggerCardEntriesFromText(string $eff): array {
    if ($eff === '') return [];
    $rawAbilities = lycee_card_abilities_from_text($eff);
    if (!$rawAbilities) return [];
    $effLines = ability_lines($eff);
    $effectOnlyWithEffect = ['ペナルティ', 'リカバリー', 'ターンリカバリー', 'ボーナス', 'デッキ・ボーナス'];
    $triggerNames = triggerAbilityNames();
    $out = [];
    $lineCursor = 0;
    $cnt = count($rawAbilities);

    for ($idx = 0; $idx < $cnt; $idx++) {
        $ab = $rawAbilities[$idx];
        $rawName = sstr($ab['name'] ?? '');
        $name = $rawName;
        $text = sstr($ab['text'] ?? '');
        $cost = (isset($ab['cost']) && is_array($ab['cost'])) ? $ab['cost'] : [];
        $why  = sstr($ab['why'] ?? '');
        $chargeN = 0;

        if ($name !== 'チャージ' && preg_match('/^チャージ\s*([０-９0-9]+)$/u', $name, $cm)) {
            $chargeN = triggerParseDigits($cm[1]);
            $name = 'チャージ';
        }
        if (!in_array($name, $triggerNames, true)) continue;

        if ($name === 'チャージ' && $chargeN <= 0) {
            if ($text !== '' && preg_match('/^\[?([０-９0-9]+)\]?$/u', trim($text), $cm)) {
                $chargeN = triggerParseDigits($cm[1]);
            } elseif ($idx + 1 < $cnt) {
                $nextName = trim(sstr($rawAbilities[$idx + 1]['name'] ?? ''));
                $nVal = triggerParseDigits($nextName);
                if ($nVal > 0) $chargeN = $nVal;
            }
        }

        // 找原文中对应能力名行，以便在 `abilities.php` 剥离了首句或青文字代偿时取回原文
        $matchedLine = -1;
        for ($li = $lineCursor; $li < count($effLines); $li++) {
            if ($effLines[$li] === $rawName) { $matchedLine = $li; $lineCursor = $li + 1; break; }
        }
        if ($why === 'effect-type' && !$cost && $matchedLine >= 0 && ($matchedLine + 1) < count($effLines)) {
            $nextLn = $effLines[$matchedLine + 1];
            if (in_array($name, $effectOnlyWithEffect, true)) {
                if ($text === '') $text = $nextLn;
                elseif (ability_blue_cost($nextLn) !== null && strpos($text, $nextLn) === false) $text = $nextLn . "\n" . $text;
            } elseif ($name === 'ガッツ' && $text === '') {
                $text = $nextLn;
            }
        }

        $out[] = [
            'idx'     => $idx,
            'name'    => $name,
            'text'    => $text,
            'cost'    => $cost,
            'chargeN' => $chargeN,
        ];
    }
    return $out;
}

// 按卡号取诱発型基本能力条目（未入库卡号返回空表，绝不猜）。
function triggerCardEntries(string $cid): array {
    if ($cid === '') return [];
    $rec = cardRecord($cid);
    if ($rec === null) return [];
    return triggerCardEntriesFromText(sstr($rec['eff'] ?? ''));
}

/* ── P7i：任意名「〜とき」能力的注册（triggerAbilityNames 白名单之外）──────────
   现状：`triggerCardEntriesFromText()` 只返回 8 个标准名的条目，
   卡池里大量「夏やすみ」「メガ･ド･ダイブ」这类任意名诱発能力**从不入队**。
   这里补一条窄入口：只登记「句首 = 已知时点短语」且 AST 能完全扁平化成
   draw/discard/trash/rest/wakeup 的能力；任何条件节点/选择节点一律不登记（保持不猜）。
   标准名仍走既有分支，避免重复入队。 */
function triggerAllCardEntries(string $cid): array {
    static $cache = [];
    if (array_key_exists($cid, $cache)) return $cache[$cid];
    $out = [];
    if ($cid !== '') {
        foreach (lycee_card_abilities($cid) as $idx => $ab) {
            $text = sstr($ab['text'] ?? '');
            if ($text === '') continue;
            $out[] = ['name' => sstr($ab['name'] ?? ''), 'text' => $text, 'idx' => (int)$idx];
        }
    }
    return $cache[$cid] = $out;
}

// 引擎已知的全部「时点短语」——只用于区分「另一个时点的分支（可跳过）」与
// 「条件分支（必须整条拒绝）」。条件分支若被忽略，会变成「只执行无条件前半」，属静默改效果。
function triggerKnownTimingPhrases(): array {
    return [
        'このキャラが登場したとき', 'このキャラが場を離れるとき', 'このキャラが自分の場を離れるとき',
        'このキャラが自分の場から取り除かれたとき', 'このキャラが場から取り除かれたとき',
        'このキャラを攻撃キャラに指定したとき', 'このキャラをバトル参加キャラに指定したとき',
        'このキャラのサポートを宣言したとき', 'このアイテムを装備したとき', 'このアイテムが場から離れたとき',
    ];
}

// 从 AST 里取出「匹配给定时点」的扁平步骤。
// 多时点能力的 AST 是 seq 里嵌 trigger(when, then)，整条不是扁平 seq —— 之前因此全部登记失败。
// 只接受 draw/discard/trash/rest/wakeup；含条件/选择/其它节点 → 返回 null（不登记）。
function triggerTimingSteps(string $text, array $phrases): ?array {
    $ast = lycee_ast_parse_text($text);
    $type = sstr($ast['type'] ?? '');
    $ok = ['draw', 'discard', 'trash', 'rest', 'wakeup'];
    $flat = function ($st) use ($ok) {
        return is_array($st) && in_array(sstr($st['type'] ?? ''), $ok, true);
    };
    $firstOf = function ($s) {
        $parts = preg_split('/[。\n]/u', sstr($s));
        return (is_array($parts) && isset($parts[0])) ? trim($parts[0]) : '';
    };
    $phraseHit = function ($s) use ($phrases, $firstOf) {
        $first = $firstOf($s);
        if ($first === '') return false;
        foreach ($phrases as $ph) if (strpos($first, $ph) === 0) return true;
        return false;
    };
    if ($type === 'seq') {
        $steps = (isset($ast['steps']) && is_array($ast['steps'])) ? $ast['steps'] : [];
        if (!$steps) return null;
        $hasTrigger = false;
        foreach ($steps as $st) if (is_array($st) && sstr($st['type'] ?? '') === 'trigger') { $hasTrigger = true; break; }
        if (!$hasTrigger) {
            // 扁平能力也必须句首命中时点（否则「創作」这类 costed/使用型会被误登记）。
            if (!$phraseHit($text)) return null;
            foreach ($steps as $st) if (!$flat($st)) return null;
            return $steps;
        }
        $out = [];
        $matched = false;
        foreach ($steps as $st) {
            if (!is_array($st)) return null;
            if (sstr($st['type'] ?? '') === 'trigger') {
                $when = sstr($st['when'] ?? '');
                // 句首命中请求的时点；时点后若还带「条件」，拆成 when 包装（docs/43）。
                $phHit = null;
                foreach ($phrases as $ph) {
                    if ($when !== '' && strpos($when, $ph) === 0) { $phHit = $ph; break; }
                }
                if ($phHit !== null) {
                    $then = (isset($st['then']) && is_array($st['then'])) ? $st['then'] : [];
                    if (!$then) continue;
                    foreach ($then as $t) if (!$flat($t)) return null;
                    $rest = trim(preg_replace('/^' . preg_quote($phHit, '/') . '\s*[、,]?\s*/u', '', $when));
                    if ($rest !== '') {
                        if (triggerCondKind($rest) === null) return null;
                        $out[] = ['type' => 'when', 'when' => $rest, 'then' => $then];
                    } else {
                        foreach ($then as $t) $out[] = $t;
                    }
                    $matched = true;
                    continue;
                }
                // 另一个「已知时点」的分支 → 交给对应钩子，跳过；
                // 条件分支 → 包装成 when（只接受 docs/43 支持的条件）；其余 → 整条拒绝。
                $known = false;
                foreach (triggerKnownTimingPhrases() as $kp) {
                    if ($when !== '' && strpos($when, $kp) === 0) { $known = true; break; }
                }
                if ($known) continue;
                if (triggerCondKind($when) === null) return null;
                $then = (isset($st['then']) && is_array($st['then'])) ? $st['then'] : [];
                if (!$then) continue;
                foreach ($then as $t) if (!$flat($t)) return null;
                $out[] = ['type' => 'when', 'when' => $when, 'then' => $then];
            } else {
                if (!$flat($st)) return null;
                $out[] = $st;
            }
        }
        return ($matched && $out) ? $out : null;
    }
    if (in_array($type, $ok, true)) return $phraseHit($text) ? [$ast] : null;
    return null;
}

// 条件句式识别（docs/43 §5）。返回 null = 不支持 → 注册阶段整条拒绝。
function triggerCondKind(string $when): ?string {
    $w = trim($when);
    if (preg_match('/^自分の手札の枚数が[０-９0-9]+枚以上の場合$/u', $w)) return 'hand_self';
    if (preg_match('/^相手の手札の枚数が[０-９0-9]+枚以上の場合$/u', $w)) return 'hand_opp';
    if (strpos($w, 'このキャラがＡＦに登場している場合') === 0) return 'af';
    if (strpos($w, 'そのカードが複数の属性を持つ場合') === 0) return 'multi_attr';
    if (strpos($w, 'そのうち男性キャラが含まれている場合') === 0) return 'male_in_last';
    if (preg_match('/このターン中、.*デッキがダメージを受けていない場合/u', $w)) return 'no_deck_dmg';
    if (preg_match('/^対象が「(.+)」の場合$/u', $w, $m)) return 'target:' . $m[1];
    // 卡池高频局面条件（docs/43 §5）：只在句式完整命中时接，模糊写法仍整条 manual。
    if (preg_match('/^相手キャラが[０-９0-9]+体以上(登場している)?の?場合$/u', $w)) return 'opp_chars';
    if (preg_match('/^自分の手札が[０-９0-9]+枚以下の?場合$/u', $w)) return 'self_hand_le';
    if (preg_match('/^自分のゴミ箱のカードが[０-９0-9]+枚以上(ある)?場合$/u', $w)) return 'self_trash_ge';
    return null;
}

// 条件求值。true/false = 确定；null = 数据缺失/不可判 → 调用方必须整条 manual。
function triggerCondEval(string $when, array &$r, string $seat, array $trig, array &$ctx): ?bool {
    $w = trim($when);
    if (preg_match('/^自分の手札の枚数が([０-９0-9]+)枚以上の場合$/u', $w, $m)) {
        return count($r['zones'][$seat]['hand'] ?? []) >= triggerParseDigits($m[1]);
    }
    if (preg_match('/^相手の手札の枚数が([０-９0-9]+)枚以上の場合$/u', $w, $m)) {
        return count($r['zones'][chainSeat($seat)]['hand'] ?? []) >= triggerParseDigits($m[1]);
    }
    if (strpos($w, 'このキャラがＡＦに登場している場合') === 0) {
        $cidI = (int)($trig['cidI'] ?? 0);
        foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
            if ((int)($c['i'] ?? 0) !== $cidI) continue;
            $slot = sstr($c['slot'] ?? '');
            return $slot !== '' && battleIsAF($slot);
        }
        return false;   // 已不在场 = 条件不成立
    }
    if (strpos($w, 'そのカードが複数の属性を持つ場合') === 0) {
        $last = (isset($ctx['lastDiscard']) && is_array($ctx['lastDiscard'])) ? $ctx['lastDiscard'] : [];
        if (!$last) return null;
        $rec = cardRecord(sstr($last[0]['c'] ?? ''));
        if ($rec === null) return null;
        return count((array)($rec['a'] ?? [])) > 1;
    }
    if (strpos($w, 'そのうち男性キャラが含まれている場合') === 0) {
        $last = (isset($ctx['lastDiscard']) && is_array($ctx['lastDiscard'])) ? $ctx['lastDiscard'] : [];
        if (!$last) return null;
        $anyMale = false;
        $ambiguous = false;
        foreach ($last as $c) {
            $rec = cardRecord(sstr($c['c'] ?? ''));
            if ($rec === null) { $ambiguous = true; continue; }
            $sex = $rec['sex'] ?? null;
            // docs/43 §1（2026-12-17 回填）：male/female/both/none；none=无性别，不计男性。
            // both = 卡面「性別：男女」：官方 FAQ（旧 2226 条 + 现行 70 条）与规则书均未裁定是否算「男性キャラ」
            // → 不猜，记为不可判（null → 整条 manual）；但同批已确认 male 时 true OR ? 仍为 true。
            // 缺 sex 或非法值 = 未回填/非角色 → 同样不可判。
            if (!in_array($sex, ['male', 'female', 'both', 'none'], true)) { $ambiguous = true; continue; }
            if ($sex === 'male') $anyMale = true;
            elseif ($sex === 'both') $ambiguous = true;
        }
        if ($anyMale) return true;
        return $ambiguous ? null : false;
    }
    if (preg_match('/このターン中、.*デッキがダメージを受けていない場合/u', $w)) {
        $who = (strpos($w, '相手のデッキ') !== false) ? chainSeat($seat) : $seat;
        $dd = $r['turn']['deckDmg'][$who] ?? 0;
        return (int)$dd === 0;
    }
    if (preg_match('/^対象が「(.+)」の場合$/u', $w, $m)) {
        $st = $trig['meta']['supportTarget'] ?? null;
        if (!is_array($st) || empty($st['c'])) return null;
        $rec = cardRecord(sstr($st['c']));
        if ($rec === null) return null;
        return sstr($rec['n'] ?? '') === $m[1];
    }
    if (preg_match('/^相手キャラが([０-９0-9]+)体以上(登場している)?の?場合$/u', $w, $m)) {
        return triggerFieldCharCount($r, chainSeat($seat)) >= triggerParseDigits($m[1]);
    }
    if (preg_match('/^自分の手札が([０-９0-9]+)枚以下の?場合$/u', $w, $m)) {
        return count($r['zones'][$seat]['hand'] ?? []) <= triggerParseDigits($m[1]);
    }
    if (preg_match('/^自分のゴミ箱のカードが([０-９0-9]+)枚以上(ある)?場合$/u', $w, $m)) {
        return count($r['zones'][$seat]['trash'] ?? []) >= triggerParseDigits($m[1]);
    }
    return null;
}

// 回合开始/结束：为场上角色登记任意名「〜ターン開始/終了時」能力。
function triggerOnTurnTiming(array &$r, string $seat, string $timing, array $phrases): int {
    $count = 0;
    // 横置区（zones.tapped）里的卡只是被卡效横放暂存，不是「已行动」；
    // 上面的卡面能力仍然应该在回合开始/结束时诱发，所以与 field 一起扫。
    foreach (['field', 'tapped'] as $zone) {
        foreach (($r['zones'][$seat][$zone] ?? []) as $c) {
            if (!is_array($c) || empty($c['f'])) continue;   // f=true = 正面；盖伏卡不诱发（不猜）
            $lay = sstr($c['layer'] ?? '');
            if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;
            $count += triggerRegisterArbitrary($r, $timing, $seat, $c, $phrases, 'immediate');
        }
    }
    return $count;
}

// 按「句首时点短语」登记任意名诱発能力；返回登记条数。
// 登记时把**预解析好的 steps** 放进 meta，解决层直接执行，避免再解析整条多时点文本时失败。
function triggerRegisterArbitrary(array &$r, string $timing, string $seat, array $card,
                                  array $phrases, string $resolveAt = 'immediate', array $extraMeta = []): int {
    $cid = sstr($card['c'] ?? '');
    if ($cid === '') return 0;
    $std = triggerAbilityNames();
    $count = 0;
    foreach (triggerAllCardEntries($cid) as $e) {
        $name = sstr($e['name'] ?? '');
        if (in_array($name, $std, true)) continue;       // 标准名由既有分支处理
        if ($timing === 'enter' && triggerEnterForbidSpec($cid, $name) !== null) continue; // T-060 白名单由 triggerOnEnter 专门登记
        $text = sstr($e['text'] ?? '');
        $steps = triggerTimingSteps($text, $phrases);
        if ($steps === null) continue;
        if (triggerRegister($r, $timing, $name !== '' ? $name : '(自动)', $seat, $card,
                            (int)($e['idx'] ?? 0), $text, $resolveAt,
                            array_merge($extraMeta, ['steps' => $steps]))) {
            $count++;
        }
    }
    return $count;
}

// 统计某座位场上（field）当前的角色数量（规则 2162：リカバリー 计数包含自身）。
function triggerFieldCharCount(array $r, string $seat): int {
    $n = 0;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
        if (!is_array($c)) continue;
        $lay = sstr($c['layer'] ?? '');
        if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($c['c'] ?? ''));
        if ($lay === 'char') $n++;
    }
    return $n;
}

// 判定「自分の後攻１ターン目」（规则 2169 ターンリカバリー）。
// 2026-12-27 T-037 已修：jankenCheck() 判胜时同步写 $r['turn']['tp'] 与 mainPri（唯一真源），
// 故先攻为座位 2 时 tp 也是 '2'（此前 tp 恒为 '1'，本判据永远只对 P2 成立且误伤）。
// 仍保守要求：猜拳已结算（first 为 '1'/'2'）、当前座位为后攻（seat !== first）、
// 且处于自己的回合（tp === seat）与第 2 半回合（turn.no === 2），避免未猜拳或错位回合误触发。
function triggerIsSecondPlayerFirstTurn(array $r, string $seat): bool {
    $first = sstr($r['first'] ?? '');
    if ($first !== '1' && $first !== '2') return false;
    if ($seat === $first) return false;
    $tp = sstr($r['turn']['tp'] ?? '1');
    $no = (int)($r['turn']['no'] ?? 1);
    return $tp === $seat && $no === 2;
}

/**
 * 向诱発队列登记一条诱発能力（两阶段引擎的第一阶段：只登记，不解决）。
 *
 * 规则 1976-1979：同一诱発型能力每回合最多诱発 1 次（无论处理成功与否）。
 * 登记时立刻写入 `$r['triggerState']['once']`，从源头杜绝同一实例在同一回合重复入队或自触发死循环。
 */
function triggerRegister(array &$r, string $timing, string $ability, string $seat, array $card,
                         int $abIdx, string $text, string $resolveAt = 'immediate', array $meta = []): bool {
    ensureTriggers($r);
    $no = (int)($r['turn']['no'] ?? 1);
    $cidI = (int)($card['i'] ?? 0);
    $onceKey = $no . '|' . $seat . '|' . $cidI . '|' . $abIdx . '|' . $ability . '|' . $timing;
    if (!empty($r['triggerState']['once'][$onceKey])) return false;
    $r['triggerState']['once'][$onceKey] = true;

    $seq = count($r['triggers']) + 1;
    foreach ($r['triggers'] as $t) $seq = max($seq, (int)($t['id'] ?? 0) + 1);
    $r['triggers'][] = [
        'id'        => $seq,
        'timing'    => $timing,
        'ability'   => $ability,
        'seat'      => $seat,
        'cidI'      => $cidI,
        'card'      => sstr($card['c'] ?? ''),
        'text'      => $text,
        'turnNo'    => $no,
        'resolveAt' => $resolveAt,
        'meta'      => $meta,
    ];
    return true;
}

// 时机 1：登场（规则 1429 / 2155-2169 / 2213-2221）。
// 仅对正面在场上的角色生效；盖伏进场不具印刷能力，不触发。
function triggerOnEnter(array &$r, string $seat, array $card, string $resolveAt = 'immediate',
                        ?array $entriesOverride = null): int {
    if (empty($card['f'])) return 0;
    $lay = sstr($card['layer'] ?? '');
    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return 0;
    $entries = $entriesOverride ?? triggerCardEntries(sstr($card['c'] ?? ''));
    // ⚠️ 不再因「没有标准名条目」提前返回：任意名「〜とき」能力（P7i）也要入队。

    ensureTriggers($r);
    $no = (int)($r['turn']['no'] ?? 1);
    $recKey = $no . '|' . $seat;
    $recState = $r['triggerState']['recovery'][$recKey] ?? ['recovery' => false, 'turnRecovery' => false];
    $count = 0;

    foreach ($entries as $e) {
        $ab  = sstr($e['name'] ?? '');
        $txt = sstr($e['text'] ?? '');
        $idx = (int)($e['idx'] ?? 0);

        if ($ab === 'ターンリカバリー') {
            // 规则 2169：后攻第 1 回合登场，且本回合尚未处理过 リカバリー / ターンリカバリー
            if (!triggerIsSecondPlayerFirstTurn($r, $seat)) continue;
            if (!empty($recState['recovery']) || !empty($recState['turnRecovery'])) continue;
            if (triggerRegister($r, 'enter', 'ターンリカバリー', $seat, $card, $idx, $txt, $resolveAt)) {
                // 规则 2169：处理后直至回合结束，己方 リカバリー 不再处理
                $recState['turnRecovery'] = true;
                $r['triggerState']['recovery'][$recKey] = $recState;
                $count++;
            }
        } elseif ($ab === 'リカバリー') {
            // 规则 2160-2162：己方场上角色数（含自身）严格少于对方；且未被 ターンリカバリー 封锁
            if (!empty($recState['turnRecovery'])) continue;
            $ally = triggerFieldCharCount($r, $seat);
            $opp  = triggerFieldCharCount($r, chainSeat($seat));
            if ($ally >= $opp) continue;
            if (triggerRegister($r, 'enter', 'リカバリー', $seat, $card, $idx, $txt, $resolveAt,
                                ['ally' => $ally, 'opp' => $opp])) {
                $recState['recovery'] = true;
                $r['triggerState']['recovery'][$recKey] = $recState;
                $count++;
            }
        } elseif ($ab === 'チャージ') {
            // 规则 2218：登场时登记チャージ，解决时提示玩家可选弃牌库与置入チャージ
            if (triggerRegister($r, 'enter', 'チャージ', $seat, $card, $idx, $txt, $resolveAt,
                                ['chargeN' => (int)($e['chargeN'] ?? 0)])) {
                $count++;
            }
        }
    }
    // T-060：白名单「登场时选目标 forbid」诱发（CH-5329 根津 晴彦：同列对手 1 体 noBattle）
    $cidE = sstr($card['c'] ?? '');
    foreach (triggerAllCardEntries($cidE) as $e) {
        $abName = sstr($e['name'] ?? '');
        $efSpec = triggerEnterForbidSpec($cidE, $abName);
        if ($efSpec === null) continue;
        if (triggerRegister($r, 'enter', $abName, $seat, $card, (int)($e['idx'] ?? 0),
                            sstr($e['text'] ?? ''), $resolveAt,
                            ['forbidSpec' => $efSpec, 'slot' => sstr($card['slot'] ?? '')])) {
            $count++;
        }
    }
    // P7i：任意名「このキャラが登場したとき」能力（扁平步骤）也入队。
    $count += triggerRegisterArbitrary($r, 'enter', $seat, $card, ['このキャラが登場したとき'], $resolveAt);
    return $count;
}
/* ── T-060：登场诱发选目标 forbid 白名单（打通 triggerResolveOne → selection 闭环）── */
function triggerEnterForbidSpec(string $cid, string $ability): ?array
{
    static $map = [
        'CH-5329' => [
            '空気の読めない「生涯の友」' => [
                'flag' => 'noBattle', 'dur' => 'turn', 'who' => 'pickedCard',
                'target' => 'oppSameCol', 'selection' => 'card',
            ],
        ],
    ];
    return $map[$cid][$ability] ?? null;
}
/**
 * 离场诱发 forbid 白名单（S2b-6a）：
 * 只收「已逐张核对为：自场→墓地时触发 + 固定目标集 + 既有 forbid 标记」的能力条目。
 * 白名单外一律返回 null（不扫描卡文、不做泛化，少拦不误拦）。
 *   · CH-0067「男嫌い」：双方场上正面男性角色 → noBattle（dur='turn'）
 *     官方 QA 确认攻击宣言与防御指定均不可。
 */
function triggerLeaveForbidSpec(string $cid, string $ability): ?array
{
    static $map = [
        'CH-0067' => [
            '男嫌い' => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'allMale', 'timing' => 'trash'],
        ],
    ];
    return $map[$cid][$ability] ?? null;
}

/**
 * 离场诱发 forbid 的目标枚举（S2b-6a）：
 * 目前仅支持 who='allMale'（双方场上正面角色，且 cardRecord().sex === 'male'）。
 * 纪律（docs/43 §1「不猜」）：
 *   · female / none → 确定非男性，跳过；
 *   · both（性別：男女）或缺失/非法 sex → 官方未裁定，不自动标记，记入 ambiguous 由日志提示手动确认；
 *   · 盖伏卡不产出（不向对手暴露卡信息，也不写不可见标记）；
 *   · 非法 flag / dur / 未知 who → 空结果。
 * @return array{bySeat:array{1:int[],2:int[]},ambiguous:string[]}
 */
function triggerLeaveForbidTargets(array $r, array $spec): array
{
    $empty = ['bySeat' => ['1' => [], '2' => []], 'ambiguous' => []];
    if (!in_array(sstr($spec['flag'] ?? ''), ['noBattle', 'noTargetOpp', 'noWakeup', 'noMove'], true)) return $empty;
    if (!in_array(sstr($spec['dur'] ?? ''), ['turn', 'perm'], true)) return $empty;
    if (sstr($spec['who'] ?? '') !== 'allMale') return $empty;

    $bySeat = ['1' => [], '2' => []];
    $seen = [];
    $ambiguous = [];
    foreach (['1', '2'] as $s) {
        foreach (($r['zones'][$s]['field'] ?? []) as $c) {
            if (!is_array($c)) continue;
            $lay = sstr($c['layer'] ?? '');
            if ($lay === '') $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;
            if (empty($c['f'])) continue;
            $i = (int)($c['i'] ?? 0);
            if ($i <= 0) continue;
            $k = $s . ':' . $i;
            if (isset($seen[$k])) continue;
            $seen[$k] = true;
            $cid = sstr($c['c'] ?? '');
            $rec = ($cid !== '') ? cardRecord($cid) : null;
            $sex = is_array($rec) ? ($rec['sex'] ?? null) : null;
            if ($sex === 'male') {
                $bySeat[$s][] = $i;
            } elseif ($sex === 'female' || $sex === 'none') {
                continue;
            } else {
                $ambiguous[] = 'P' . $s . ' 卡 ' . $i . ($cid !== '' ? '（' . $cid . '）' : '');
            }
        }
    }
    return ['bySeat' => $bySeat, 'ambiguous' => $ambiguous];
}

// 仅对正面在场上的角色生效；盖伏角色离场不具印刷能力，且不该向日志泄露卡号。
// $dst 默认 'trash'（downResolve / battleResolve / 破弃 / エスケープ 均是进墓地）；
// move 路径显式传入实际去向 $dstZn，确保「ゴミ箱に置かれたとき」不会在回手/除外/回牌库时误触发。
function triggerOnLeave(array &$r, string $seat, array $card, string $resolveAt = 'immediate',
                        ?array $entriesOverride = null, string $dst = 'trash'): int {
    if (empty($card['f'])) return 0;
    $lay = sstr($card['layer'] ?? '');
    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return 0;
    $entries = $entriesOverride ?? triggerCardEntries(sstr($card['c'] ?? ''));
    $count = 0;
    foreach ($entries as $e) {
        if (sstr($e['name'] ?? '') !== 'ペナルティ') continue;
        if (triggerRegister($r, 'leave', 'ペナルティ', $seat, $card, (int)($e['idx'] ?? 0),
                            sstr($e['text'] ?? ''), $resolveAt)) {
            $count++;
        }
    }
    // P7i：任意名「离场 / 被移除」能力（扁平步骤）也入队。
    $count += triggerRegisterArbitrary($r, 'leave', $seat, $card, [
        'このキャラが場を離れるとき', 'このキャラが自分の場を離れるとき',
        'このキャラが自分の場から取り除かれたとき', 'このキャラが場から取り除かれたとき',
    ], $resolveAt);
    // S2b-6a：白名单「自场→墓地」forbid 诱发（仅 $dst === 'trash' 时登记）。
    if ($dst === 'trash') {
        $cidL = sstr($card['c'] ?? '');
        foreach (triggerAllCardEntries($cidL) as $e) {
            $abName = sstr($e['name'] ?? '');
            $fSpec = triggerLeaveForbidSpec($cidL, $abName);
            if ($fSpec === null || sstr($fSpec['timing'] ?? '') !== 'trash') continue;
            if (triggerRegister($r, 'leave', $abName, $seat, $card, (int)($e['idx'] ?? 0),
                                sstr($e['text'] ?? ''), $resolveAt,
                                ['forbidSpec' => $fSpec])) {
                $count++;
            }
        }
    }
    return $count;
}

// 时机 3：ダウン（规则 2194-2202 ガッツ）。
// 由 downResolve 的 $declare 钩子在移卡进墓之前调用，只登记不解决；
// 战斗中产生的ダウン延后至 battle_end（规则 1909 / 2201：角色进墓之后、战斗结束时解决）。
function triggerOnDown(array &$r, string $seat, int $cidI, array $card, string $resolveAt = 'battle_end',
                       ?array $entriesOverride = null): int {
    if (empty($card['f'])) return 0;
    $lay = sstr($card['layer'] ?? '');
    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return 0;
    $entries = $entriesOverride ?? triggerCardEntries(sstr($card['c'] ?? ''));
    if (!$entries) return 0;
    $count = 0;
    foreach ($entries as $e) {
        if (sstr($e['name'] ?? '') !== 'ガッツ') continue;
        $cost = (isset($e['cost']) && is_array($e['cost'])) ? $e['cost'] : [];
        if (triggerRegister($r, 'down', 'ガッツ', $seat, $card, (int)($e['idx'] ?? 0),
                            sstr($e['text'] ?? ''), $resolveAt, ['cost' => $cost])) {
            $count++;
        }
    }
    return $count;
}

// 时机 4：战斗结束（规则 2205-2210 ボーナス / デッキ・ボーナス）。
// 条件：该角色参加战斗、未ダウン、且对战角色ダウン（单方击穿时存活方触发；双方互换或无防御者均不触发）。
function triggerOnBattleEnd(array &$r, string $seat, array $card, ?array $entriesOverride = null): int {
    if (empty($card['f'])) return 0;
    $lay = sstr($card['layer'] ?? '');
    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return 0;
    $entries = $entriesOverride ?? triggerCardEntries(sstr($card['c'] ?? ''));
    if (!$entries) return 0;
    $count = 0;
    foreach ($entries as $e) {
        $ab = sstr($e['name'] ?? '');
        if ($ab !== 'ボーナス' && $ab !== 'デッキ・ボーナス') continue;
        if (triggerRegister($r, 'battle_end', $ab, $seat, $card, (int)($e['idx'] ?? 0),
                            sstr($e['text'] ?? ''), 'battle_end')) {
            $count++;
        }
    }
    return $count;
}

// 时机 5：登场宣言失败（规则 2223-2230 プリンシパル）。
// 歧义说明：规则 2228 要求「相手の効果で失敗したとき」，但当前后端尚未实现「对方效果无效宣言」专用 op，
// 仅存在结算落点失败破弃（chainSendCard）与手动 decl→trash。保守选择：两处均登记并提示原文，
// 由玩家确认是否满足「因对方效果失败」后手动横置，不擅自移动卡片。
function triggerOnDeclFail(array &$r, string $seat, array $card, string $resolveAt = 'immediate',
                           ?array $entriesOverride = null): int {
    $lay = sstr($card['layer'] ?? '');
    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return 0;
    $entries = $entriesOverride ?? triggerCardEntries(sstr($card['c'] ?? ''));
    if (!$entries) return 0;
    $count = 0;
    foreach ($entries as $e) {
        if (sstr($e['name'] ?? '') !== 'プリンシパル') continue;
        if (triggerRegister($r, 'decl_fail', 'プリンシパル', $seat, $card, (int)($e['idx'] ?? 0),
                            sstr($e['text'] ?? ''), $resolveAt)) {
            $count++;
        }
    }
    return $count;
}

// 判断单个 AST 步骤在诱発引擎里能否「不猜、安全自动执行」。
// 只放行：抽牌 / 破弃自己或对手牌库 / 随机破弃对手手牌 / 自身在场时自毁·横置·唤醒；
// 凡「非随机弃自己手牌」（需玩家挑卡）或未识别句式一律返回 false，整体降级为提示原文。
function triggerCanAutoStep(array $st, array $r, string $seat, int $cidI): bool {
    $type = sstr($st['type'] ?? '');
    if ($type === 'draw') {
        $n = (int)($st['n'] ?? 0);
        return $n >= 1 && $n <= EFFECT_BATCH_MAX;
    }
    if ($type === 'discard') {
        $n = (int)($st['n'] ?? 0);
        if ($n < 1 || $n > EFFECT_BATCH_MAX) return false;
        $from = sstr($st['from'] ?? 'hand');
        $who  = sstr($st['who'] ?? 'self');
        if ($from === 'deck' && ($who === 'self' || $who === 'opp')) return true;
        if ($from === 'hand' && $who === 'opp' && !empty($st['random'])) return true;
        return false; // 己方手牌破弃需玩家选择具体哪一张，绝不猜
    }
    if ($type === 'trash' || $type === 'rest' || $type === 'wakeup') {
        if (sstr($st['target'] ?? '') !== 'self' || $cidI <= 0) return false;
        foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
            if ((int)($c['i'] ?? 0) === $cidI) return true;
        }
        return false; // 角色已不在场（如离场后的 ペナルティ）则无法再自毁/横置
    }
    return false;
}

// 执行单个已通过 triggerCanAutoStep() 校验的诱発步骤。
function triggerExecStep(array &$r, string $seat, array $st, array $trig, string $tag, ?array &$ctx = null): void {
    $type = sstr($st['type'] ?? '');
    if ($type === 'draw') {
        $n = (int)$st['n'];
        $deck = $r['zones'][$seat]['deck'] ?? [];
        $taken = array_splice($deck, 0, $n);
        $r['zones'][$seat]['deck'] = $deck;
        foreach ($taken as $k => $c) $taken[$k]['f'] = true;
        $r['zones'][$seat]['hand'] = array_merge($r['zones'][$seat]['hand'] ?? [], $taken);
        $got = count($taken);
        addLog($r, $seat, $tag . ($got === 0 ? '卡组已空，抽不到牌'
            : ($got === $n ? "抽 $n 张" : "抽 $n 张（卡组不足，实际 $got 张）")), 'trigger');
        return;
    }
    if ($type === 'discard') {
        $n = (int)$st['n'];
        $from = sstr($st['from'] ?? 'deck');
        $who  = sstr($st['who'] ?? 'self');
        $targetSeat = ($who === 'opp') ? chainSeat($seat) : $seat;
        $whoLabel = ($who === 'opp') ? '对方' : '己方';
        if ($from === 'deck') {
            $deck = $r['zones'][$targetSeat]['deck'] ?? [];
            $gone = array_splice($deck, 0, $n);
            $r['zones'][$targetSeat]['deck'] = $deck;
            if ($ctx !== null) $ctx['lastDiscard'] = $gone;
            foreach ($gone as $c) trashCard($r, $targetSeat, $c);
            $got = count($gone);
            addLog($r, $seat, $tag . $whoLabel . '牌库破弃 ' . $got . ' 张 → 墓地'
                . ($got < $n ? '（牌库不足，请求 ' . $n . ' 张）' : ''), 'trigger');
            return;
        }
        $hand = $r['zones'][$targetSeat]['hand'] ?? [];
        $got = 0;
        $goneHand = [];
        for ($k = 0; $k < $n && count($hand) > 0; $k++) {
            $pick = random_int(0, count($hand) - 1);
            $c = $hand[$pick];
            array_splice($hand, $pick, 1);
            trashCard($r, $targetSeat, $c);
            $goneHand[] = $c;
            $got++;
        }
        if ($ctx !== null) $ctx['lastDiscard'] = $goneHand;
        $r['zones'][$targetSeat]['hand'] = $hand;
        addLog($r, $seat, $tag . '对方手牌随机破弃 ' . $got . ' 张 → 墓地', 'trigger');
        return;
    }
    $cidI = (int)($trig['cidI'] ?? 0);
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
        if ((int)($c['i'] ?? 0) !== $cidI) continue;
        if ($type === 'wakeup') {
            $r['zones'][$seat]['field'][$k]['r'] = 0;
            addLog($r, $seat, $tag . '角色 ' . $cidI . ' 恢复未行动（r 1 → 0）', 'trigger');
        } elseif ($type === 'rest') {
            array_splice($r['zones'][$seat]['field'], $k, 1);
            unset($c['fromSlot'], $c['x'], $c['y'], $c['gr'], $c['fb'], $c['et']);
            $c['slot'] = TAPPED; $c['r'] = 1; $c['f'] = true;
            $r['zones'][$seat][TAPPED][] = $c;
            addLog($r, $seat, $tag . '角色 ' . $cidI . ' 横置（→ 横置区）', 'trigger');
        } elseif ($type === 'trash') {
            array_splice($r['zones'][$seat]['field'], $k, 1);
            if ($ctx !== null) $ctx['lastDiscard'] = [$c];
            trashCard($r, $seat, $c);
            addLog($r, $seat, $tag . '角色 ' . $cidI . ' 破棄 → 墓地', 'trigger');
            // 离场自触发链路：把新产生的离场诱発接回同批解决时机，由外层迭代循环与 1 回合 1 次上限守门
            triggerOnLeave($r, $seat, $c, sstr($trig['resolveAt'] ?? 'immediate'));
        }
        return;
    }
}

// 解决单条已出队的诱発能力（两阶段引擎的第二阶段）。
function triggerResolveOne(array &$r, array $trig): void {
    $seat = sstr($trig['seat'] ?? '1');
    if ($seat !== '1' && $seat !== '2') $seat = '1';
    $ab   = sstr($trig['ability'] ?? '');
    $card = sstr($trig['card'] ?? '');
    $cidI = (int)($trig['cidI'] ?? 0);
    $txt  = sstr($trig['text'] ?? '');
    $meta = (isset($trig['meta']) && is_array($trig['meta'])) ? $trig['meta'] : [];
    $tag  = '诱発结算：P' . $seat . '「' . $ab . '」（' . ($card !== '' ? $card : '未知卡') . '）：';

    if ($ab === 'ガッツ') {
        $costLbl = triggerCostLabel((array)($meta['cost'] ?? []), $txt);
        addLog($r, $seat, $tag . '角色已进墓地；请确认是否支付代偿 ' . $costLbl . '，若支付则将墓地的该角色无偿登场（需手动选择格位与支付）', 'trigger');
        return;
    }
    if ($ab === 'チャージ') {
        $cn = (int)($meta['chargeN'] ?? 0);
        $cntTxt = $cn > 0 ? ('至多 ' . $cn . ' 张') : '併記枚数';
        addLog($r, $seat, $tag . '请手动处理——可将己方牌库顶' . $cntTxt . '破棄，并将己方墓地' . $cntTxt . '置于该角色下方作为チャージ'
            . ($txt !== '' ? '（原文：' . $txt . '）' : ''), 'trigger');
        return;
    }
    if ($ab === 'プリンシパル') {
        addLog($r, $seat, $tag . '若本次登场宣言是因对方效果而失败，可将墓地的该角色横置（回合结束前可无偿再次宣言登场）'
            . ($txt !== '' ? '（原文：' . $txt . '）' : ''), 'trigger');
        return;
    }
    // S2b-6a / T-060：白名单 forbid 诱发（含离场全标 & 登场挂起 selection 选目标）。
    if (isset($meta['forbidSpec']) && is_array($meta['forbidSpec'])) {
        $fSpec = $meta['forbidSpec'];
        $flag = sstr($fSpec['flag'] ?? '');
        $dur = sstr($fSpec['dur'] ?? '');
        $flagTxt = [
            'noBattle' => '不能指定为战斗参加角色',
            'noTargetOpp' => '不能成为对方事件/特殊能力的目标',
            'noWakeup' => 'ウェイクアップ不回未行动',
            'noMove' => '不能被移动',
        ][$flag] ?? '';
        // T-060：诱发 → selection 选单目标闭环（CH-5329：登场选同列对方正面角色 1 名）
        if ($flagTxt !== '' && in_array($dur, ['turn', 'perm'], true)
            && sstr($fSpec['selection'] ?? '') === 'card'
            && sstr($fSpec['target'] ?? '') === 'oppSameCol') {
            $srcSlot = sstr($meta['slot'] ?? '');
            if ($srcSlot === '' && $cidI > 0) {
                foreach (($r['zones'][$seat]['field'] ?? []) as $sc) {
                    if ((int)($sc['i'] ?? 0) === $cidI) { $srcSlot = sstr($sc['slot'] ?? ''); break; }
                }
            }
            $opp = chainSeat($seat);
            $cands = [];
            if ($srcSlot !== '') {
                $oppSlots = [];
                foreach (sameColSlots($seat, $srcSlot) as $p) {
                    if (sstr($p['seat'] ?? '') === $opp) $oppSlots[sstr($p['slot'] ?? '')] = true;
                }
                foreach (($r['zones'][$opp]['field'] ?? []) as $fc) {
                    if (!is_array($fc) || empty($fc['f'])) continue;
                    $fLay = sstr($fc['layer'] ?? '');
                    if ($fLay === '') $fLay = cardLayer(sstr($fc['c'] ?? ''));
                    if ($fLay !== 'char') continue;
                    if (!isset($oppSlots[sstr($fc['slot'] ?? '')])) continue;
                    if (charHasForbid($r, $opp, $fc, 'noTargetOpp')) continue;
                    $cands[] = ['seat' => $opp, 'zone' => 'field', 'i' => (int)($fc['i'] ?? 0), 'c' => sstr($fc['c'] ?? '')];
                }
            }
            if (!$cands) {
                addLog($r, $seat, $tag . '同列无可选对方正面角色，本次无标记', 'trigger');
                return;
            }
            if (($r['selection'] ?? null) === null) {
                $r['selection'] = [
                    'id' => 'sel|' . ((int)($r['rev'] ?? 0) + 1) . '|trig|' . $cidI,
                    'seat' => $seat,
                    'source' => 'trigger',
                    'kind' => 'card',
                    'candidates' => $cands,
                    'count' => 1,
                    'prompt' => '诱発「' . $ab . '」：请选择同列 1 名对方角色（' . $flagTxt . '）',
                    'raw' => $txt,
                    'ctx' => [
                        'ability' => ['i' => $cidI, 'n' => (int)($trig['idx'] ?? 0), 'cid' => $card, 'name' => $ab],
                        'forbidSpec' => $fSpec,
                    ],
                    'expiresRev' => (int)($r['rev'] ?? 0) + 1,
                ];
                addLog($r, $seat, $tag . '请为目标选择表态', 'trigger');
            } else {
                addLog($r, $seat, $tag . '当前已有待选目标，请手动处理：' . $txt, 'trigger');
            }
            return;
        }
        if ($flagTxt === '' || !in_array($dur, ['turn', 'perm'], true) || sstr($fSpec['who'] ?? '') !== 'allMale') {
            addLog($r, $seat, $tag . '需手动处理：' . $txt, 'trigger');
            return;
        }
        $found = triggerLeaveForbidTargets($r, $fSpec);
        $applied = 0;
        foreach (['1', '2'] as $ts) {
            if ($found['bySeat'][$ts]) {
                $applied += forbidApply($r, $ts, $found['bySeat'][$ts], $flag, $dur);
            }
        }
        $durTxt = ($dur === 'turn') ? '至回合结束' : '离场前';
        if ($applied > 0) {
            addLog($r, $seat, $tag . '双方场上正面男性角色 ' . $applied . ' 名获得「' . $flagTxt . '」（' . $durTxt . '）', 'trigger');
        } elseif (!$found['ambiguous']) {
            addLog($r, $seat, $tag . '双方场上无正面男性角色，本次无标记', 'trigger');
        }
        if ($found['ambiguous']) {
            addLog($r, $seat, $tag . '以下角色性别为「男女」或未知，未自动标记，请手动确认：' . implode('、', $found['ambiguous']), 'trigger');
        }
        return;
    }

    if ($txt === '') {
        addLog($r, $seat, $tag . '需手动处理（无效果文本）', 'trigger');
        return;
    }
    $ast = lycee_ast_parse_text($txt);
    $atype = sstr($ast['type'] ?? 'unknown');
    $steps = [];
    // P7i：任意名多时点能力在登记时已把「匹配时点的 then 步骤」预解析进 meta.steps；
    // 整条文本再解析会得到 trigger 包装节点（不可扁平），所以优先用预解析结果。
    if (isset($meta['steps']) && is_array($meta['steps']) && $meta['steps']) {
        $steps = array_values($meta['steps']);
    } elseif ($atype === 'seq' && isset($ast['steps']) && is_array($ast['steps'])) {
        $steps = array_values($ast['steps']);
    } elseif (in_array($atype, ['draw', 'discard', 'trash', 'rest', 'wakeup'], true)) {
        $steps = [$ast];
    }

    if ($steps) {
        // docs/43：条件节点按 ctx 顺序求值；任何一步不可判（null）→ 整条回滚成 manual，
        // 绝不留下「只执行了前半」的半截状态。
        $backup = $r;
        $ctx = ['lastDiscard' => []];
        $ok = true;
        $run = function (array $list) use (&$run, &$r, $seat, $trig, $cidI, $tag, &$ctx, &$ok): void {
            foreach ($list as $st) {
                if (!is_array($st)) { $ok = false; return; }
                if (sstr($st['type'] ?? '') === 'when') {
                    $res = triggerCondEval(sstr($st['when'] ?? ''), $r, $seat, $trig, $ctx);
                    if ($res === null) { $ok = false; return; }
                    if ($res === true) { $run((array)($st['then'] ?? [])); if (!$ok) return; }
                    else addLog($r, $seat, $tag . '条件不满足，跳过：' . sstr($st['when'] ?? ''), 'trigger');
                    continue;
                }
                if (!triggerCanAutoStep($st, $r, $seat, $cidI)) { $ok = false; return; }
                triggerExecStep($r, $seat, $st, $trig, $tag, $ctx);
            }
        };
        $run($steps);
        if ($ok) {
            if ($ab === 'ターンリカバリー') {
                addLog($r, $seat, $tag . '本回合至结束阶段己方リカバリー不再处理', 'trigger');
            }
            return;
        }
        $r = $backup;   // 原子回滚：条件不可判/步骤不可执行 → 整条 manual
    }

    // 降级路径：目标选择 / 可选效果 / 未收录句式一律不猜，原文交回玩家
    addLog($r, $seat, $tag . '需手动处理：' . $txt, 'trigger');
    if ($ab === 'ターンリカバリー') {
        addLog($r, $seat, $tag . '本回合至结束阶段己方リカバリー不再处理', 'trigger');
    }
}

/**
 * 迭代排空诱発队列（只消费匹配 $resolveAt 的条目；'all' 表示全部）。
 *
 * 为什么用迭代循环 + 上限截断而不是递归：
 *   ① 诱発效果可能造成新的离场/破弃（如 ボーナス 自毁触发 ペナルティ），递归会放大栈深；
 *   ② 规则 1966：多个诱発同时待解时优先处理 TP 的诱発，座内保持 FIFO；
 *   ③ 每次先从队列摘除再执行（pop-before-exec），配合 1 回合 1 次上限与 TRIGGER_RESOLVE_MAX，
 *      从结构上杜绝无限循环或同一条目二次结算。
 */
function triggerResolveAll(array &$r, string $fallbackSeat, string $resolveAt = 'immediate'): int {
    ensureTriggers($r);
    if (!$r['triggers']) return 0;
    $tp = sstr($r['turn']['tp'] ?? '1');
    if ($tp !== '1' && $tp !== '2') $tp = $fallbackSeat;
    $done = 0;

    while ($done < TRIGGER_RESOLVE_MAX) {
        $pickIdx = null;
        $fallbackIdx = null;
        foreach ($r['triggers'] as $k => $t) {
            if (!is_array($t)) continue;
            $ra = sstr($t['resolveAt'] ?? 'immediate');
            if ($resolveAt !== 'all' && $ra !== $resolveAt) continue;
            if (sstr($t['seat'] ?? '') === $tp) { $pickIdx = $k; break; }
            if ($fallbackIdx === null) $fallbackIdx = $k;
        }
        if ($pickIdx === null) $pickIdx = $fallbackIdx;
        if ($pickIdx === null) break;

        $trig = $r['triggers'][$pickIdx];
        array_splice($r['triggers'], $pickIdx, 1);
        triggerResolveOne($r, $trig);
        $done++;
    }

    if ($done >= TRIGGER_RESOLVE_MAX) {
        $left = [];
        $dropped = 0;
        foreach ($r['triggers'] as $t) {
            $ra = sstr($t['resolveAt'] ?? 'immediate');
            if ($resolveAt === 'all' || $ra === $resolveAt) { $dropped++; continue; }
            $left[] = $t;
        }
        if ($dropped > 0) {
            $r['triggers'] = $left;
            addLog($r, $fallbackSeat, '诱発结算达到单次上限，剩余 ' . $dropped . ' 条诱発效果请手动处理', 'trigger');
        }
    }
    return $done;
}

// シールド区张数（公开信息，前端要显示）。
function shieldCount(array $r, string $seat): int {
    $z = $r['zones'][$seat]['shield'] ?? null;
    return is_array($z) ? count($z) : 0;
}

/**
 * 战斗伤害的破弃：**优先让玩家决定用不用シールド 顶**。
 *
 * 规则 2337-2340：伤害破弃是「可以」用シールド 代替的（可选），
 * 所以这里不自动顶 —— 返回需要玩家决定的状态，由 UI 询问。
 * 传 $useShield=true 时才真的顶掉一张（仍返回「算 1 点伤害」的语义）。
 *
 * 返回值：
 *   ['done'=>true,  'via'=>'shield', 'left'=>N]  用シールド 顶了，牌库未破弃，仍算 1 点伤害
 *   ['done'=>true,  'via'=>'deck']               直接破弃了牌库顶
 *   ['ask' =>true,  'left'=>N]                   シールド 非空且玩家还没表态 → 调用方去问
 *   ['done'=>false, 'reason'=>...]               无法处理（牌库空等）
 */
function damageDiscard(array &$r, string $seat, bool $useShield = false): array {
    $sc = shieldCount($r, $seat);
    if (!$useShield && $sc > 0) {
        // 有シールド 就**必须先问**，不能默认走牌库：默认走牌库等于替玩家放弃了权利。
        return ['ask' => true, 'left' => $sc];
    }
    if ($useShield) {
        $gone = shieldPop($r, $seat);
        if ($gone !== null) {
            // 2339「破棄した場合、２の手順は行われません」→ 牌库不动
            // 2340「この場合もデッキに１枚ダメージを受けた(破棄した)扱いになります」→ 仍算 1 点
            return ['done' => true, 'via' => 'shield', 'left' => shieldCount($r, $seat), 'card' => $gone];
        }
    }
    $deck = $r['zones'][$seat]['deck'] ?? null;
    if (!is_array($deck) || !$deck) return ['done' => false, 'reason' => '卡组已空，无法再承受伤害'];
    // docs/43 T7-D2：本回合牌库实际受伤计数（盾代受不递增）
    $r['turn']['deckDmg'][$seat] = (int)($r['turn']['deckDmg'][$seat] ?? 0) + 1;
    $card = array_shift($r['zones'][$seat]['deck']);
    return ['done' => true, 'via' => 'deck', 'card' => $card];
}
function sanitize(array $r, string $seat): array {
    $out = $r;
    // 以下字段绝不回传给前端
    // wakeup 也一并 unset：它只是「本回合唤醒过谁」的内部计数，回传等于白送对手一条情报
    // （虽然能从公开区推出来，但既有约定是最小化暴露面 —— 不下发就永远谈不上泄露）。
    // 'warmup' 是 v1.3 更名前的老键，老房间的 JSON 里还有，这里也必须剔掉。
    // ⚠️ 反过来 turn **绝不能**进这个列表：它是公开信息，对手必须看得见当前回合/阶段（规则 957-960）。
    unset($out['pass'], $out['tokens'], $out['_tok'], $out['_fp'], $out['nextId'], $out['hist'],
          $out['revealed'], $out['opSeq'], $out['lastActive'], $out['wakeup'], $out['warmup'],
          // 房间级卡缓存（2026-12-11）：cid → 整条卡记录，含**双方卡组**的卡名/卡号与效果原文。
          // 它与 zones.deck 是同一隐私级别（对手的卡组构成），绝不下发；不下发就没有泄露面。
          $out['cardData'], $out['cardDataOk']);
    // 予約（docs/36 p10）是**支付宣言期间的临时信息**，不回传：
    // 它会暴露「对手正打算用什么、打算破弃几张牌库」—— 这是纯粹的内部处理意图，
    // 规则里予約对对手不可见（原文只说是「防止被别的处理消费」的保护信息，不是公开状态）。
    // 诱発队列与计数表（triggers / triggerState）同样属于内部引擎状态，未解决前不泄露给对手。
    unset($out['reserve'], $out['triggers'], $out['triggerState']);
    /* turn.pending（回合开始的重置确认，2026-12-24 裁决 docs/46 §3.4）：**公开信息**，原样下发。
       理由：它是 turn 的子键，而 turn 本身就是公开信息（phase / tp / no 对手必须看得见）；
       「现在轮到谁回答重置确认」= 当前 TP，同样是公开的。
       ⚠️ 隐藏**不是**这里的安全边界 —— 安全边界在 op 层：wakeupAll / wakeupSkip / wakeupDone
       只接受 pending.seat 本人发起，对手发了会被明确拒绝（服务端座位校验 + 明确拒绝文案）。
       （若日后要改成「对手看不见」，在这里补一行 unset 即可；代价是前端得自己猜弹窗时机。） */
    // S1 selection（docs/45 §4.5）：回答者本人拿完整 candidates（含卡号 c）；对手/观战只拿
    // 位置元数据（seat/zone/i），剥掉 c（私密区不泄露卡号）。ctx 是延迟执行上下文（可能含
    // 能力原文/触发内部状态），属服务端内部信息，**任何视角都不下发**；source 同理不外泄。
    // T-049：支持 kind='slot'（mode='col'）选列契约 —— 回答者拿 {col,anchor,label,count}，
    // 对手/观战只拿公开几何元数据 {col,label,count}（剥 anchor 与 ctx）。
    if (array_key_exists('selection', $r) && is_array($r['selection'])) {
        $sel = $r['selection'];
        $isAnswerer = ($seat === sstr($sel['seat'] ?? ''));
        $selKind = sstr($sel['kind'] ?? 'card');
        $selModeOut = sstr($sel['mode'] ?? '');
        // ctx.ast / ctx.trig / ctx.forbidSpec 是服务端内部执行上下文，任何视角都不下发。
        // 回答者本人例外：只放行 ability.name/n 两个**显示用**字段（前端能力名；玩家本就
        // 知道自己在宣言哪条能力，不构成新情报），对手/观战一律整块剥掉。
        if ($isAnswerer && isset($sel['ctx']['ability']) && is_array($sel['ctx']['ability'])) {
            $ab = $sel['ctx']['ability'];
            $sel['ctx'] = ['ability' => ['name' => sstr($ab['name'] ?? ''), 'n' => (int)($ab['n'] ?? 0)]];
        } else {
            unset($sel['ctx']);
        }
        unset($sel['source']);              // 内部来源标记，不外泄
        $cands = [];
        foreach (($sel['candidates'] ?? []) as $c) {
            if (!is_array($c)) continue;
            if ($selKind === 'slot') {
                // T-066（Q2=A）：mode='cell' 只给公开格位元数据 {slot,label}；col 维持 {col,label,count,anchor?}
                if ($selModeOut === 'cell') {
                    $cands[] = ['slot' => sstr($c['slot'] ?? ''), 'label' => sstr($c['label'] ?? '')];
                    continue;
                }
                $row = ['col' => (int)($c['col'] ?? 0), 'label' => sstr($c['label'] ?? ''), 'count' => (int)($c['count'] ?? 0)];
                if ($isAnswerer && isset($c['anchor']) && is_array($c['anchor'])) {
                    $row['anchor'] = ['seat' => sstr($c['anchor']['seat'] ?? ''), 'slot' => sstr($c['anchor']['slot'] ?? '')];
                }
                $cands[] = $row;
            } else {
                if (!$isAnswerer) unset($c['c']);   // 对手/观战：私密区只给 i/zone/seat
                $cands[] = $c;
            }
        }
        $sel['candidates'] = array_values($cands);
        $out['selection'] = $sel;
    }
    $rev = (int)($r['rev'] ?? 0);
    $revIds = []; // 当前仍处于公开期内的卡实例 id 集合（hideCard 用，双方视角均生效）
    $ownIds = []; // M2：其中「由请求者本人发起公开」的 id —— 仅回传本人，用于前端 👁 徽标
    $isPlayer = ($seat === '1' || $seat === '2');   // 's' 观战：任何情况下都不回传
    foreach (($r['revealed'] ?? []) as $rv) {
        if (((int)($rv['expiresRev'] ?? 0)) < $rev) continue;   // 公开期已过
        $revIds[(int)$rv['id']] = true;
        if ($isPlayer && ($rv['bySeat'] ?? null) === $seat) $ownIds[] = (int)$rv['id'];
    }
    foreach (['1', '2'] as $p) {
        $mine = ($p === $seat);
        // ⚠️ 必须显式拼上 TAPPED：tapped 不属于 ZONES，漏了这一步横置区的卡对前端完全不可见
        foreach (array_merge(ZONES, [TAPPED]) as $zn) {
            foreach (($out['zones'][$p][$zn] ?? []) as $k => $c) {
                $cc = hideCard($c, $mine, isset($revIds[(int)$c['i']]), $zn);
                // 叠放的子卡同样按各自可见性过滤
                if (isset($cc['stack']) && is_array($cc['stack'])) {
                    foreach ($cc['stack'] as $sk => $sc) $cc['stack'][$sk] = hideCard($sc, $mine, isset($revIds[(int)$sc['i']]), $zn);
                }
                $out['zones'][$p][$zn][$k] = $cc;
            }
        }
    }
    /* T-065：公开场上**正面角色**的只读有效数值 `bs` = ['ap'=>当前有效AP, 'dp'=>…, 'sp'=>…]。
       契约（冻结）：前端只读 c.bs，不在前端重复算光环 / 道具 / 常時 / サポート 修正 —— 唯一口径是
       battleStat()（原始值 + md + continuous + stack + battle.sp，上限 127）。
       · 只挂在 zones[p].field 里 layer=char 且 f 为真（正面）的卡上；盖伏 / hand / deck / trash /
         decl / tapped / 非角色一律没有这个键（盖伏判断在 hideCard 之后，c=null 的卡自然被 f 拦下）。
       · 双方视角都挂（公开信息）：自己的视角与对手视角都能看到对手的 bs；它不改变隐藏逻辑。
       · 纯派生：只写进 $out（响应副本），**不写回 $r、不落盘**。$out['zones'] 是值拷贝，改它不影响 $r。
       · 整次 sanitize 只算一次 continuous（$contCache）与一次 stack（battleStat 内部静态口径），
         避免每张卡每个属性各扫一遍全场。 */
    $contCache = recomputeContinuous($r);
    foreach (['1', '2'] as $p) {
        foreach (($out['zones'][$p]['field'] ?? []) as $k => $c) {
            if (!is_array($c) || empty($c['f'])) continue;
            if (sstr($c['c'] ?? '') === '') continue;
            $lay = sstr($c['layer'] ?? '');
            if (!in_array($lay, ['char', 'item', 'area', 'other'], true)) $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;
            $bs = [];
            foreach (['ap', 'dp', 'sp'] as $bk) {
                $bv = battleStat($r, $p, (int)($c['i'] ?? 0), $c, $bk, $contCache);
                if ($bv !== null) $bs[$bk] = (int)$bv;   // 缺数据（null）不放键：绝不默认 0
            }
            if ($bs) $out['zones'][$p]['field'][$k]['bs'] = $bs;
        }
    }
    // M2 公开徽标：revealedIds 只含「本人发起公开」的卡实例 id，且只在非空时才挂载字段，
    // 因此对手与观战视角的响应里根本不存在该键（最小化暴露面，遵守信息隐藏铁律）。
    if ($ownIds) $out['revealedIds'] = array_values(array_unique($ownIds));
    return $out;
}
function addLog(array &$r, string $who, string $txt, string $kind = ''): void {
    $entry = ['t' => round(microtime(true) * 1000), 'p' => $who, 'm' => $txt];
    // 可选桶标签：只认白名单英文枚举，且仅当调用方显式传值时才挂 k 字段。
    // continuous 是纯派生重算、没有离散结算时刻，不给它造日志点（会刷屏）。
    if ($kind !== '' && in_array($kind, ['activation', 'trigger', 'continuous'], true)) $entry['k'] = $kind;
    array_push($r['log'], $entry);
    if (count($r['log']) > 200) $r['log'] = array_slice($r['log'], -200);
}

/* ---------- janken: 1=Gu 2=Choki 3=Pa ---------- */
function jankenCheck(array &$r): void {
    $a = $r['janken']['1']; $b = $r['janken']['2'];
    if ($a === null || $b === null || $r['first'] !== 0) return;
    if ($a === $b) { addLog($r, 'sys', '猜拳平局，再来一次'); $r['janken'] = ['1' => null, '2' => null]; return; }
    $win = (($a === 1 && $b === 2) || ($a === 2 && $b === 3) || ($a === 3 && $b === 1)) ? '1' : '2';
    $r['first'] = $win;
    // 先攻方即第 1 回合 TP（规则 1005/1011）：turn.tp / mainPri 以此处为唯一真源同步写入。
    if (!isset($r['turn']) || !is_array($r['turn'])) ensureTurn($r);
    $r['turn']['tp'] = $win;
    $r['turn']['mainPri'] = $win;
    $n = $r['players'][$win] ?? $win;
    addLog($r, 'sys', "猜拳结束：$n 先攻");
}

/* ---------- op application ---------- */
function findZone(array $r, string $seat, string $zone, int $cid): ?array {
    foreach (($r['zones'][$seat][$zone] ?? []) as $k => $c) if ($c['i'] === $cid) return ['z' => $zone, 'k' => $k, 'c' => $c];
    return null;
}
function removeCard(array &$r, string $seat, string $zone, int $cid): ?array {
    // ?? []：tapped 是后来才加的第 7 区，任何历史快照都可能没有这个键
    // 注意：此处不无条件 unset gr/fb/et —— field↔field 换格同样经由 removeCard，
    // 由各离场写路径在「目标区 !== field」时统一清除。
    foreach (($r['zones'][$seat][$zone] ?? []) as $k => $c) if ($c['i'] === $cid) {
        array_splice($r['zones'][$seat][$zone], $k, 1);
        return $c;
    }
    return null;
}
function insertCard(array &$r, string $seat, string $zone, array $card, $where): void {
    $z = &$r['zones'][$seat][$zone];
    // field / tapped 都是「平铺展示区」，没有牌序概念，一律追加（where 只在手牌/卡组有意义）
    if ($zone === 'field' || $zone === TAPPED) { $z[] = $card; return; }
    if ($where === 'bottom') $z[] = $card;
    elseif (is_int($where)) array_splice($z, max(0, min(count($z), $where)), 0, [$card]);
    else array_unshift($z, $card); // top
}
function canSee(string $seat, string $opSeat): bool { return $seat === $opSeat; }

// v1.6（docs/13 §3.1）：rotate 只是**物理摆放**（横向き 90°），不再兼职任何规则状态。
// 唯一要拦的是「场上已行动的角色」（field × layer='char' × r===1）：它的横置是规则状态（行動済み），
// 要立回来必须走唤醒（990/994/997），否则玩家可以用 rotate 绕过 997 的「同一角色一回合只能唤醒一次」。
// 横置区的卡**不拦**：那里本来就是横着放的暂存区，取反 = 立起来，不产生任何规则后果。
// 返回 [可旋转的 id, 被拦下的 id]：混选时只拦已行动那部分，其余照常旋转。
function rotateSplit(array $r, string $seat, array $op): array {
    $ids = $op['ids'] ?? [];
    $ok = []; $blocked = [];
    if (!is_array($ids)) return [$ok, $blocked];
    foreach ($ids as $cid) {
        if (!is_scalar($cid)) continue;
        $cid = (int)$cid;
        $isDoneChar = false;
        foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
            if ((int)$c['i'] !== $cid) continue;
            $layer = sstr($c['layer'] ?? '');
            if ($layer === '') $layer = cardLayer(sstr($c['c'] ?? ''));
            $isDoneChar = ($layer === 'char' && (int)($c['r'] ?? 0) === 1);
            break;
        }
        // ⚠️ 这一行不能省：分流层的语义是「$ok = 允许旋转的那部分」。
        // 只有 $blocked 而没有 $ok 时，但凡是**混选**（一张已行动 + 一张普通），
        // 调用点会看到 $rotIds 为空而整条 op 跳过 —— 表现为「多选一起转，一个都没转」，
        // 单卡操作却完全正常，是最难复现的那类静默失效。
        if ($isDoneChar) $blocked[] = $cid; else $ok[] = $cid;
    }
    return [$ok, $blocked];
}
// 规则 990/994/997：唤醒（ウェイクアップ）= 场上的「已行动」角色**原地**立回（r:1 → 0）。
// ⚠️ 官方这条自己就术语打架：手顺名写「唤醒」，括号里却写「抽牌」。
//    以 ○术语定义节（994 = 唤醒）为准 —— 手顺列表只是目录，定义节才是定义（docs/12 §2.2）。
// 同一角色在一回合内只能被唤醒一次（997）：第二次必须被拒 —— 否则「把所有人都摇醒」会变成
// 「把同一个人反复摇醒」，与官方意图相反。名单落在 room.wakeup[seat]，turnEnd / turnPass 时清空。
// 与 rotateSplit / paySplit 同构：所有拒绝都必须在压快照/递增 opSeq **之前**分流 ——
// 否则撤销栈里会多一帧「什么都没变」的空快照，玩家按 undo 只看到画面不动，比直接报错更难排查。
function wakeupSplit(array $r, string $seat, array $op): array {
    $ids = $op['ids'] ?? [];
    $ok = []; $blocked = [];
    if (!is_array($ids)) return [$ok, $blocked];
    // auto 模式阶段守门：ウェイクアップ仅允许在自己回合的 start 阶段执行；
    // 非 start 阶段的“变未行动”属于卡效结算（或 manual 模式手工桌面），不应走 op:'wakeup'。
    if (roomIsAuto($r)) {
        $tpNow = sstr($r['turn']['tp'] ?? '1');
        $phNow = sstr($r['turn']['phase'] ?? 'start');
        if ($tpNow !== $seat || $phNow !== 'start') {
            foreach ($ids as $cid) {
                if (!is_scalar($cid)) continue;
                $blocked[] = [(int)$cid, '只能在自己回合的开始阶段唤醒；卡效立回请由效果结算或在手动模式下操作'];
            }
            return [[], $blocked];
        }
    }
    $used = array_map('intval', (array)($r['wakeup'][$seat] ?? []));   // 旧房间没有这个键 → 空集合
    foreach ($ids as $cid) {
        if (!is_scalar($cid)) continue;
        $cid = (int)$cid;
        // 只扫**自己**座位的 field：替对手立回角色同样是「替对手改变状态」，必须挡死。
        $card = null;
        foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)$c['i'] === $cid) { $card = $c; break; }
        if ($card === null) { $blocked[] = [$cid, "卡 $cid 不在自己的場上，没有可唤醒的行动状态"]; continue; }
        $layer = sstr($card['layer'] ?? '');
        if ($layer === '') $layer = cardLayer(sstr($card['c'] ?? ''));
        if ($layer !== 'char') { $blocked[] = [$cid, "卡 $cid 不是角色卡（layer={$layer}）"]; continue; }
        // 997 先判：已经摇醒过的卡即便此刻 r=0，也必须报「已唤醒过」而不是含糊的「不是已行动」，
        // 否则玩家会以为是 r 值没写对，反复点同一个按钮。
        if (in_array($cid, $used, true)) {
            $blocked[] = [$cid, "卡 $cid 本回合已唤醒过一次（同一角色不能指定两次），请先结束回合"];
            continue;
        }
        if ((int)($card['r'] ?? 0) !== 1) {
            $blocked[] = [$cid, "卡 $cid 不是已行动角色（场上 r=0，无需唤醒）"];
            continue;
        }
        $ok[] = $cid;
    }
    return [$ok, $blocked];
}
// 规则 1282-1296：使用代价 [T] 的前置校验（与 rotateSplit / wakeupSplit 同构，在压快照之前分流）。
// ⚠️ canonical 注释 —— pay 与 move 都能让卡「横过来」，但它们是**两条不同的路径**，永不合并：
//    pay  = 支付 [T] 使用代价（1292「未行动のキャラ１体を「已行动」状态にします」）：
//           必须过 1286（対象は角色卡）与 1289（不处于未行动状态キャラは指定不可）；
//           校验不过就整条拒绝，rev 不动、快照不压。
//    move = 玩家手动搬运桌面上的卡：不做任何规则校验，横置区随便摆。
//    合并的代价是双向的：要么 pay 退化成「无校验搬运」（规则辅助失效），
//    要么手动桌面被规则卡死（连摆一张道具都报错）。
// 本系统的数据流落点（v1.6 / docs/13 §3.1）：[T] 支付 = **原地旋转** —— 卡留在 field 原格、r=1，
// 道具不跟随搬走（它本来就在同一格）。「已行动」= field 上 layer='char' 且 r===1；离场即丢失（0229 499-506）。
// 返回 [可支付的 id, [[被拒 id, 原因], ...]] —— 被拒项要带**各自的原因**，否则玩家只知道「付不了」不知道为什么。
function paySplit(array $r, string $seat, array $op): array {
    $ids = $op['ids'] ?? [];
    $ok = []; $blocked = [];
    if (!is_array($ids)) return [$ok, $blocked];
    foreach ($ids as $cid) {
        if (!is_scalar($cid)) continue;
        $cid = (int)$cid;
        // ① 横置区里的卡**不是场上角色**（那里只是「横向摆放的卡效暂存」），不能作为 [T] 的对象。
        //    必须先判横置区再判 field：两区互斥，反过来的话卡片会被 ② 笼统报成「不在自己的場上」，
        //    玩家看到红字却完全不知道为什么付不了（而且会误以为卡丢了）。
        foreach (($r['zones'][$seat][TAPPED] ?? []) as $c) if ((int)$c['i'] === $cid) {
            $blocked[] = [$cid, "卡 $cid 在横置区 —— 横置区的卡不是场上角色，不能支付 [T]"];
            continue 2;
        }
        // ② 只扫**自己**座位的 field。跨座位搜卡等于「替对手把角色按成已行动」，
        //    而已行动会让角色失去攻击与能力使用资格 —— 这是能让对手直接输掉的状态变更，必须挡死。
        //    手牌/卡组/墓地/对手场上查无此卡的，一律按「不在場上」处理。
        $card = null;
        foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)$c['i'] === $cid) { $card = $c; break; }
        if ($card === null) { $blocked[] = [$cid, "卡 $cid 不在自己的場上"]; continue; }
        // ③ 1286：支付 [T]対象は「宣言された特殊能力を持つ角色卡」
        //    —— 道具 / 场地 / 事件一律不能支付 [T]，哪怕它们就摆在场上。
        $layer = sstr($card['layer'] ?? '');
        if (!in_array($layer, ['char', 'area', 'item', 'other'], true)) $layer = cardLayer(sstr($card['c'] ?? ''));
        // ⚠️ 必须写 {$layer}：紧跟的是全角「）」（UTF-8 字节 ≥0x80，PHP 照样当成变量名的一部分），
        // 直接写 "$layer）" 会 Notice: Undefined variable: layer） 并污染 JSON 响应（同 case 'move' 里的坑）。
        if ($layer !== 'char') { $blocked[] = [$cid, "卡 {$cid} 不是角色卡（layer={$layer}）"]; continue; }
        // ④ 1289：已经是行動済み的角色不能再被指定 —— [T] 只单向走「未行动 → 已行动」。
        //    这正是 v1.6 取代旧实现里「卡在 tapped 区」那条判断的分流点：现在卡不离开 field，
        //    判定依据变成 r===1（原地躺着）。缺了这条，同一张卡可以被反复支付，等于白送行动点。
        if ((int)($card['r'] ?? 0) === 1) {
            $blocked[] = [$cid, "卡 $cid 已是「行動済み」状态（r=1），不能再次支付 [T]"];
            continue;
        }
        // ⑤ 格位必须定得下来：支付后卡**仍要占据原格**（docs/13 §3.1），没有格位就没有「占哪一格」可言。
        if (!in_array(sstr($card['slot'] ?? ''), SLOTS, true)) { $blocked[] = [$cid, "卡 $cid 不在正式格位上（支付后仍要占据原格）"]; continue; }
        /* ⑥ 登場ターン制限（规则 1435-1436）：刚登场的角色本回合不能支付 [T]。
           与 ④「已行动」是两条不同的拦截理由 —— 文案必须能区分，否则玩家会去唤醒一个
           唤醒了也没用的角色（唤醒解除的是 r=1，不是登场回合限制）。 */
        $jtDeny = turnLimitDeny($card, '支付 [T]', $r, $seat);
        if ($jtDeny !== '') { $blocked[] = [$cid, "卡 $cid " . $jtDeny]; continue; }
        $ok[] = $cid;
    }
    return [$ok, $blocked];
}

/* ---------- 场地格位 helpers（官方 6 格位 + 三层共存，见 docs/09）---------- */
// x/y → 格位：仅供懒迁移与「老前端只发 x/y」兜底。画布坐标见 app.js ZR[p].field（1080×420，3 列 ×2 行）。
// 2P 是点对称视角：它的 G 画在屏幕右侧、AF 画在自己那块的下方，所以列和行都要镜像。
function slotFromXY(string $seat, int $x, int $y): string {
    $AF = ['G', 'H', 'I'];   // 前卫（持有者视角左→右）
    $DF = ['J', 'K', 'L'];   // 后卫
    $ci = (int)floor(max(0, $x) / 360); if ($ci > 2) $ci = 2;
    $ri = (int)floor(max(0, $y) / 210); if ($ri > 1) $ri = 1;
    if ($seat === '2') { $ci = 2 - $ci; $ri = 1 - $ri; }
    return $ri === 0 ? $AF[$ci] : $DF[$ci];
}
// 严格版：只认已打过 layer 标记的卡（正常路径都由 move 写入 layer）
function slotChar(array $field, string $slot): ?array {
    foreach ($field as $c) if (($c['layer'] ?? '') === 'char' && ($c['slot'] ?? '') === $slot) return $c;
    return null;
}
// 宽松版：兼容没补过 layer 的历史快照（现算一层），只给无法确定来源的老数据兜底
function findCharInSlot(array $field, string $slot): ?array {
    foreach ($field as $c) {
        if (($c['slot'] ?? '') !== $slot) continue;
        if (($c['layer'] ?? cardLayer(sstr($c['c'] ?? ''))) === 'char') return $c;
    }
    return null;
}
function slotArea(array $field, string $slot): ?array {
    foreach ($field as $c) if (($c['layer'] ?? '') === 'area' && ($c['slot'] ?? '') === $slot) return $c;
    return null;
}
// 挂在某角色身上的道具要跨 field+tapped 找：道具仍可能被手动搬进横置区（卡效「横に置く」），
// 只要 host 还指着这名角色，装备数（ITEM_LIMIT）就必须把它算进去，否则同一角色能被塞第二张。
function slotItems(array $zones, int $hostId): array {
    $out = [];
    foreach (['field', TAPPED] as $zn) foreach (($zones[$zn] ?? []) as $c)
        if (($c['layer'] ?? '') === 'item' && (int)($c['host'] ?? 0) === $hostId) $out[] = $c;
    return $out;
}
// 占位判定只看 field（v1.6）：角色**永远**在 field 上，已行动只是 r=1（原地躺着），
// 所以「这一格有没有角色」= field 里有没有该格的 char。旧的「按 fromSlot 扫横置区」兜底已随
// docs/13 §5「格位占位全部删除」一起删掉 —— 留着它会读一个已经没人写的字段，反而制造幽灵占位。
function slotCharAnywhere(array $zones, string $slot): ?array {
    return slotChar($zones['field'] ?? [], $slot);
}
// 自动布点：area 看「场地位」，char/other 找「没有角色的格」，item 优先落到已有角色的格（无宿主反正也会被破棄）
function firstEmptySlot(array $zones, string $layer): ?string {
    $tail = null;
    foreach (SLOTS as $s) {
        $hasChar = slotCharAnywhere($zones, $s) !== null;
        if ($layer === 'area') { if (slotArea($zones['field'] ?? [], $s) === null) return $s; continue; }
        if ($layer === 'item') { if ($hasChar && $tail === null) $tail = $s; continue; }
        if (!$hasChar) return $s;   // char / other
    }
    return $layer === 'item' ? ($tail ?? 'G') : null;
}
// 登场制限点阵（docs/32 §2.2，P0-b 权威校验）：卡号 → 允许登场的格位集合。
// ⚠️ 判据必须与 web/app.js 的 posAllowedSlots() 和 tools/ai_opponent.js 的 allowedSlots() **逐字对齐**：
//   格式 "aaa/bbb"，a 段三位 = AF 的 G/H/I，b 段三位 = DF 的 J/K/L；R = 红点 = 可登场，w = 白点 = 不可。
//   全库只有 R / w 两种字符（9827 条实测）；"www/www" = 有记录但任何格都不能登场。
// 返回 null = **无有效记录**（缺条目 / 格式非法 / 数据文件读不到）→ 调用方一律放行。
// 这是软辅助纪律（docs/19 §3.4）：数据缺失绝不能把正常操作变成死键，只有「有记录且格位不在允许集」才算非法。
function posLimitSlots(string $cardNo): ?array {
    static $map = null;
    if ($map === null) {
        $map = [];
        $file = dirname(__DIR__) . '/data/card_poslimit.json';
        if (is_file($file)) {
            $j = json_decode((string)@file_get_contents($file), true);
            if (is_array($j)) $map = $j;
        }
    }
    $v = $map[$cardNo] ?? null;
    if (!is_string($v) || !preg_match('/^[Rw]{3}\/[Rw]{3}$/', $v)) return null;   // 与本文件外两处同一判据
    $out = [];
    for ($i = 0; $i < 6; $i++) if ($v[$i < 3 ? $i : $i + 1] === 'R') $out[] = SLOTS[$i];
    return $out;
}
// 场地落点判定 —— **唯一实现**。move（手动搬运）与 chain 的 resolve（按 dst 送卡）都必须走这里：
// 两边各写一套的话，「一格两张角色」会在一处破棄、在另一处硬塞进去，而界面上两种操作看起来完全一样。
// 规则出处与 move 原实现逐字一致：0310 716/719（一格两张角色 → 后放的破棄）、
// 0310 725/728（一格两张场地 → 后放的破棄）、0240 522/525（一个角色只装备 1 张道具）、
// 「6 格已满 → 破棄」（不是拒绝，沿用本文件「规则不满足 → 破棄」的既有约定）。
// 返回 ['slot'=>最终格位, 'trash'=>破弃原因（'' = 允许落地）, 'host'=>道具宿主实例 id（0 = 无）,
//       'deny'=>拒绝原因（'' = 不拒绝，见下）]
//
// P0-b（docs/32 §2.4 的尾巴）：登场制限也在这里判，**不另写一套**。
//   · 只判「同时满足」的窄范围：$fromHand 为真（卡来自自己手牌）+ layer==='char' +
//     玩家明确指了 SLOTS 六格之一（$slot 不是自动补位的）。横置区 / 场内换位（src≠hand）/
//     道具・场地・其他 layer / 对方场地 / 卡组顶底 peek 一律不判 —— 与前端「只拦手牌→场地」同一条纪律。
//   · 非法时返回 deny 而不是 trash：fieldPlacement 现有的 trash 语义是「摆放冲突 → 破弃」
//     （格被占 / 道具上限 / 6 格已满）。登场制限是**合法性条件**，把玩家的卡直接烧掉是过度惩罚，
//     所以单独给一条通道，由调用方用 secret.warn 拒绝、卡留在原处。
//   · 缺记录 / 格式非法 / 数据文件读不到 → posLimitSlots() 返回 null → 放行（软辅助纪律）。
/* ══ 登場ターン制限（规则 1428-1438）════════════════════════════════════
   原文：
     「主要素のキャラクターカードを…対象のフィールドに移動します。移動されたときに次の情報を得ます。
       ・行動状態は未行動状態です。
       ・登場ターン制限」
     「登場ターン制限を得ているキャラクターカードは、そのキャラクターカードを主要素とした
       次の行動・宣言を行うことができません。　・攻撃　・[T]の支払い」
     「NOTES：通常は自ターン開始時に情報は消失しますが、登場後に使用者が変わる場合について、
       期間が延長される場合があります。」
   → 登场时获得、**自己回合开始时**消失，期间拦「攻击」与「[T] 支付」两件事。

   ⚠️ 为什么不能复用 `r`（已行动）：
     「已行动」是 [T] 支付/攻击产生的另一个状态，两者可以同时为假；
     而本限制的消失时机是**回合开始**，不是「立回来（唤醒）」。
     混用一个字段会造成「新登场角色只要被唤醒就能攻击」——规则上不许。

   `アグレッシブ` 是常時型效果「このキャラの得ている『登場ターン制限』の情報を失う」
   → 带这个基本能力的角色登场时**不拿**这个标记。 */
/* 常时守门静态白名单（T-040 S2b-1）：仅收录已逐张核对为「无条件、自身、常时」的 5 张卡。
   派生读取，不写入实例 fb 字段，绝不做运行时卡文正则匹配。 */
function staticForbidOf(string $cid): array
{
    static $map = [
        'CH-2041'  => ['noBattle'],     // 羽純・フラメル
        'CH-4920'  => ['noBattle'],     // ミュリアル
        'CH-4920B' => ['noBattle'],     // ミュリアル
        'CH-1201'  => ['noBattle'],     // 渡部 風子
        'CH-3045'  => ['noTargetOpp'],  // 大鳥 獅子吼
    ];
    return $map[$cid] ?? [];
}

/* 判断卡实例上是否存在指定禁止标记（noBattle / noTargetOpp / noWakeup / noMove）。
   实例字段 fb 命中 OR 静态白名单命中。 */
function hasForbid(array $card, string $flag): bool
{
    foreach (($card['fb'] ?? []) as $fb) {
        if (is_array($fb) && sstr($fb['f'] ?? '') === $flag) return true;
    }
    return in_array($flag, staticForbidOf(sstr($card['c'] ?? '')), true);
}

/* 道具宿主派生禁止标记（T-041 S2b-2 / T-042 S2b-3）：白名单 6 张已逐张核对「守门句无条件、主语就是宿主角色」的道具。
   白名单以外的道具一律不派生（宁可不拦，也不猜）。
   读取路径 —— 每次现查「装备在该角色上的道具」，**绝不落盘、绝不写实例 fb**：
   道具是动态装备/卸下/离场的，一旦写进 fb，卸下装备时就得记得删，删漏了就是永不消失的幽灵标记。
   查装备走既有 slotItems()（field + 横置区两个区、layer==='item' 且 host===角色实例 id），不另写一套扫描。

   ⚠️ 只收「守门句」本身无条件的；带条件或带「授予句」的一律不做，等授予/条件执行器：
     · IT-0104 マグダラの聖骸布 —— 守门句 noWakeup 本身无条件，但装備条件「男性キャラ」**服务端从不校验**
       （全系统 IT 通病）→ 本轮不收录，留待装備条件执行器
     · 所有 CH-* —— 已在 staticForbidOf() 白名单或带条件（T-040 已分桶）
     · 所有 AR-* エリア —— 作用范围不是「自身」，走 areaForbidTags()（T-042 S2b-3，同座位·同格）
   ❌ 绝不做「运行时正则匹配卡文」；❌ 绝不写实例 fb 字段。 */
function itemForbidTags(array $r, string $seat, int $charI): array
{
    static $map = [
        'IT-0076' => ['noTargetOpp'],   // 宝具・アヴァロン：このキャラは相手のイベント・特殊能力の対象に指定できない
        'IT-0036' => ['noWakeup'],      // 封印：このキャラはウェイクアップで未行動状態に戻らない
        'IT-0231' => ['noBattle'],      // 植物状態：このキャラはバトル参加キャラに指定できない
                                        // ⚠️ 第二句「このキャラが移動したとき、このキャラを破棄する」不执行
        'IT-0054'  => ['noWakeup'],     // 木登り：このキャラはウェイクアップで未行動状態に戻らない
                                        // ⚠️ 授予句「次の特殊能力を得る。木登り…」不执行
        'IT-0054B' => ['noWakeup'],     // 木登り（另一绘）：同上，授予句不执行
        'IT-0166'  => ['noWakeup'],     // 被害者：このキャラはウェイクアップで未行動状態に戻らない
                                        // ⚠️ 授予句「次の特殊能力を得る。被害者…」不执行；
                                        //    「このアイテムは味方キャラに装備する」装備条件服务端从不校验
        'IT-0104'  => ['noWakeup'],     // T-061 マグダラの聖骸布：男性キャラに装備する + ウェイクアップ不回未行动
    ];
    if ($charI <= 0) return [];
    $out = [];
    foreach (slotItems($r['zones'][$seat] ?? [], $charI) as $it) {
        foreach ($map[sstr($it['c'] ?? '')] ?? [] as $f) {
            if (!in_array($f, $out, true)) $out[] = $f;
        }
    }
    return $out;
}

/* エリア（AR）同格派生禁止标记（T-042 S2b-3）：白名单仅 2 张已核对「守门句无条件」的エリア。
   范围 = 规则 NOTES「エリアと同じフィールドに配置されているキャラ」= 同座位·同 slot（与 cont to='slot' 同源：
   recomputeContinuous 里就是 battleCharAt($r, $seat, $src['slot']) —— 座位 = エリア持有者，格位 = slot）。
   读时派生、**绝不落盘、绝不写 fb**。
   ⚠️ 白名单只有这两张；AR-0012 已在 continuous 白名单，不碰；其余 AR-* 带条件或含未实现句，一律不派生。 */
function areaForbidTags(array $r, string $seat, string $slot): array
{
    static $map = [
        'AR-0011' => ['noBattle'],                // 安眠；⚠️ サポート宣言不可 / 自ターン開始時诱発 不执行
        'AR-0061' => ['noWakeup', 'noBattle'],    // 氷結；⚠️ 「イベント・特殊能力の対象に指定できない」(双方) / [T]支払不可 不执行
    ];
    if ($slot === '') return [];
    $area = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
        if (!is_array($c)) continue;
        $lay = sstr($c['layer'] ?? '');
        if ($lay === '') $lay = cardLayer(sstr($c['c'] ?? ''));
        if ($lay === 'area' && sstr($c['slot'] ?? '') === $slot) { $area = $c; break; }
    }
    if ($area === null) return [];
    return $map[sstr($area['c'] ?? '')] ?? [];
}

/* ── T-054：同列（跨座位）角色派生禁止标记（读时派生，不落盘 fb）──
   复用既有 sameColSlots()，白名单仅收已逐张核对的 3 张：
     · CH-5652「よそ見禁止」：同列**对方**正面角色 → noMove
       （⚠️ 原文限「基本能力・特殊能力によって」，当前接在 auto 模式 field→field 读口，manual 不拦）
     · CH-0373 / CH-0373C「３ない呪い」第 3 句：同列**双方正面女性**角色（sex==='female'，both/未知不猜）→ noMove
       （⚠️ 第 1 句「ダウンしない」与第 2 句「男性キャラの特殊能力の対象にならない」本期不执行） */
function sameColForbidTags(array $r, string $seat, array $card): array
{
    $slot = sstr($card['slot'] ?? '');
    if ($slot === '' || empty($card['f'])) return [];
    $lay = sstr($card['layer'] ?? '');
    if ($lay === '') $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return [];
    $cid = sstr($card['c'] ?? '');
    $rec = ($cid !== '') ? cardRecord($cid) : null;
    $sex = is_array($rec) ? ($rec['sex'] ?? null) : null;

    $tags = [];
    foreach (sameColSlots($seat, $slot) as $p) {
        $ps = sstr($p['seat'] ?? '');
        $psl = sstr($p['slot'] ?? '');
        foreach (($r['zones'][$ps]['field'] ?? []) as $src) {
            if (!is_array($src) || empty($src['f'])) continue;
            if (sstr($src['slot'] ?? '') !== $psl) continue;
            $sLay = sstr($src['layer'] ?? '');
            if ($sLay === '') $sLay = cardLayer(sstr($src['c'] ?? ''));
            if ($sLay !== 'char') continue;
            $scid = sstr($src['c'] ?? '');
            if ($scid === 'CH-5652' && $ps !== $seat) {
                $tags['noMove'] = true;
            } elseif (($scid === 'CH-0373' || $scid === 'CH-0373C') && $sex === 'female') {
                $tags['noMove'] = true;
            }
        }
    }
    return array_keys($tags);
}

/* ── T-055：己方全场光环派生禁止标记（读时派生，不落盘 fb）──
   白名单仅收 CH-4804 / CH-4804B「パラス・アテナ」第 1 句：
   「味方キャラ全ては相手のイベント・特殊能力の対象に指定できない。」
   （⚠️ 第 2 句「回合开始破弃己方场上对方所有的エリア・アイテム」本期不执行） */
function sameSeatAuraForbidTags(array $r, string $seat, array $card): array
{
    if (empty($card['f'])) return [];
    $lay = sstr($card['layer'] ?? '');
    if ($lay === '') $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return [];
    foreach (($r['zones'][$seat]['field'] ?? []) as $src) {
        if (!is_array($src) || empty($src['f'])) continue;
        $sLay = sstr($src['layer'] ?? '');
        if ($sLay === '') $sLay = cardLayer(sstr($src['c'] ?? ''));
        if ($sLay !== 'char') continue;
        $scid = sstr($src['c'] ?? '');
        if ($scid === 'CH-4804' || $scid === 'CH-4804B') return ['noTargetOpp'];
    }
    return [];
}

/* ── T-061：动态条件自身禁止标记（读时派生，不落盘 fb）──
   CH-0260（櫻見 枝絵留）：未装备「プリンセスカード」（IT-0061）期间常时 noBattle；装备即解除。 */
function condSelfForbidTags(array $r, string $seat, array $card): array
{
    if (empty($card['f'])) return [];
    if (sstr($card['c'] ?? '') !== 'CH-0260') return [];
    $charI = (int)($card['i'] ?? 0);
    foreach (slotItems($r['zones'][$seat] ?? [], $charI) as $it) {
        if (!is_array($it)) continue;
        $ic = sstr($it['c'] ?? '');
        if ($ic === 'IT-0061') return [];
        $rec = ($ic !== '') ? cardRecord($ic) : null;
        if (is_array($rec) && sstr($rec['n'] ?? '') === 'プリンセスカード') return [];
    }
    return ['noBattle'];
}

/* ── T-061：有效性别判定（Master 2026-12-31 裁决：sex 缺失按女处理，双性别 both 按男处理）── */
function effectiveCharSex(string $cid): string
{
    $rec = ($cid !== '') ? cardRecord($cid) : null;
    $raw = is_array($rec) ? sstr($rec['sex'] ?? '') : '';
    if ($raw === 'male' || $raw === 'both') return 'male';
    if ($raw === 'none') return 'none';
    return 'female';   // female 或缺失 → 按女处理
}

/* ── T-061：道具装备条件白名单校验（仅 auto 模式权威拦截）── */
function itemEquipDeny(array $r, string $itemCid, array $hostCard): string
{
    if (!roomIsAuto($r) || $itemCid === '') return '';
    static $map = [
        'IT-0104' => ['sex' => 'male', 'msg' => '道具「マグダラの聖骸布」只能装备在男性角色上'],
    ];
    $rule = $map[$itemCid] ?? null;
    if ($rule === null) return '';
    if (sstr($rule['sex'] ?? '') === 'male' && effectiveCharSex(sstr($hostCard['c'] ?? '')) !== 'male') {
        return (string)$rule['msg'];
    }
    return '';
}

/* 角色最终禁止标记判定（只读）：实例 fb OR 静态白名单 OR 条件自身派生 OR 装备道具 OR 同格エリア OR 同列角色 OR 己方全场光环。
   全部读口统一走这里，不要各自拼一份判据。 */
function charHasForbid(array $r, string $seat, array $card, string $flag): bool
{
    if (hasForbid($card, $flag)) return true;
    if (in_array($flag, condSelfForbidTags($r, $seat, $card), true)) return true;
    if (in_array($flag, itemForbidTags($r, $seat, (int)($card['i'] ?? 0)), true)) return true;
    if (in_array($flag, areaForbidTags($r, $seat, sstr($card['slot'] ?? '')), true)) return true;
    if (in_array($flag, sameColForbidTags($r, $seat, $card), true)) return true;
    return in_array($flag, sameSeatAuraForbidTags($r, $seat, $card), true);
}

/* 回合结束清理双方场上 d==='turn'（以及对方回合结束时 d==='oppTurn'）的 gr / fb 项（空则 unset 键，保持 state 干净）。
   必须在 turn_end 诱发解决之后、TP 切换之前调用（先让ターン終了時看到加成，再消失）。 */
function clearTurnGrFb(array &$r, string $endingTp = ''): void
{
    foreach (['1', '2'] as $p) {
        if (!isset($r['zones'][$p]['field']) || !is_array($r['zones'][$p]['field'])) continue;
        $isOppEnd = ($endingTp !== '' && $endingTp !== $p);
        foreach ($r['zones'][$p]['field'] as $k => $c) {
            if (!is_array($c)) continue;
            if (isset($c['gr']) && is_array($c['gr'])) {
                $keep = [];
                foreach ($c['gr'] as $g) {
                    if (!is_array($g)) continue;
                    $d = sstr($g['d'] ?? '');
                    if ($d === 'turn') continue;
                    if ($d === 'oppTurn' && $isOppEnd) continue;
                    $keep[] = $g;
                }
                if ($keep) $r['zones'][$p]['field'][$k]['gr'] = $keep;
                else unset($r['zones'][$p]['field'][$k]['gr']);
            }
            if (isset($c['fb']) && is_array($c['fb'])) {
                $keep = [];
                foreach ($c['fb'] as $fb) {
                    if (!is_array($fb)) continue;
                    $d = sstr($fb['d'] ?? '');
                    if ($d === 'turn') continue;
                    if ($d === 'oppTurn' && $isOppEnd) continue;
                    $keep[] = $fb;
                }
                if ($keep) $r['zones'][$p]['field'][$k]['fb'] = $keep;
                else unset($r['zones'][$p]['field'][$k]['fb']);
            }
        }
    }
}

/* grantAbility / forbidEffect 唯一合法性校验入口（压快照之前调用）。
   返回 ['err' => string] 或规范化后的参数数组。 */
function grantForbidPrecheck(array $r, string $seat, array $op): array
{
    $t = sstr($op['op'] ?? '');
    // testAllowAutoSandbox：自动模式总守门（autoModeOpDeny）的回归脚本过渡旁路字段，
    // 历史 e2e 会把它统一注入每条 op（生产前端永不传）；白名单放行以免把旁路字段本身当成非法参数拒掉。
    // 仅本机直连（或显式 env 放行）时才接受该字段（cfg_allow_test_bypass，见 server/config.php）。
    $allowBypass = cfg_allow_test_bypass();
    $allowedKeys = ($t === 'grantAbility')
        ? ['op', 'seat', 'ids', 'mode', 'kind', 'name', 'dur', 'raw']
        : ['op', 'seat', 'ids', 'flag', 'dur', 'ws'];
    if ($allowBypass) $allowedKeys[] = 'testAllowAutoSandbox';
    foreach (array_keys($op) as $k) {
        if (!in_array((string)$k, $allowedKeys, true)) {
            return ['err' => '未知参数：' . (string)$k];
        }
    }

    $targetSeat = $seat;
    if (array_key_exists('seat', $op)) {
        if (!is_string($op['seat']) || ($op['seat'] !== '1' && $op['seat'] !== '2')) {
            return ['err' => 'seat 必须是 "1" 或 "2"'];
        }
        $targetSeat = $op['seat'];
    } elseif ($targetSeat !== '1' && $targetSeat !== '2') {
        return ['err' => '目标座位无效'];
    }

    $rawIds = $op['ids'] ?? null;
    if (!is_array($rawIds) || !$rawIds || array_values($rawIds) !== $rawIds) {
        return ['err' => 'ids 必须是非空整数数组'];
    }
    $ids = [];
    $seen = [];
    foreach ($rawIds as $one) {
        if (!is_int($one) || $one <= 0) return ['err' => 'ids 必须是非空整数数组'];
        if (isset($seen[$one])) continue;
        $seen[$one] = true;
        $ids[] = $one;
    }

    $onField = [];
    foreach (($r['zones'][$targetSeat]['field'] ?? []) as $c) {
        if (is_array($c)) $onField[(int)($c['i'] ?? 0)] = true;
    }
    $missing = [];
    foreach ($ids as $id) {
        if (!isset($onField[$id])) $missing[] = $id;
    }
    if ($missing) {
        if (count($missing) === count($ids)) {
            return ['err' => '目标卡均不在 P' . $targetSeat . ' 的场上'];
        }
        return ['err' => '目标卡不在 P' . $targetSeat . ' 的场上：' . implode('、', $missing)];
    }

    $allowedDurs = ($t === 'grantAbility') ? ['turn', 'perm'] : ['turn', 'perm', 'nextWakeup'];
    if (!array_key_exists('dur', $op) || !is_string($op['dur']) || !in_array($op['dur'], $allowedDurs, true)) {
        return ['err' => ($t === 'grantAbility') ? 'dur 必须是 "turn" 或 "perm"' : 'dur 必须是 "turn"、"perm" 或 "nextWakeup"'];
    }
    $dur = $op['dur'];

    if ($t === 'grantAbility') {
        if (!array_key_exists('mode', $op) || !is_string($op['mode']) || !in_array($op['mode'], ['grant', 'lose'], true)) {
            return ['err' => 'mode 必须是 "grant" 或 "lose"'];
        }
        if (!array_key_exists('kind', $op) || !is_string($op['kind']) || !in_array($op['kind'], ['basic', 'special', 'allBasic', 'allSpecial'], true)) {
            return ['err' => 'kind 必须是 basic / special / allBasic / allSpecial'];
        }
        $name = '';
        if (array_key_exists('name', $op)) {
            if (!is_string($op['name'])) return ['err' => 'name 必须是字符串'];
            $name = $op['name'];
        }
        if (in_array($op['kind'], ['basic', 'special'], true) && $name === '') {
            return ['err' => 'kind 为 basic 或 special 时必须指定 name'];
        }
        $raw = '';
        if (array_key_exists('raw', $op)) {
            if (!is_string($op['raw'])) return ['err' => 'raw 必须是字符串'];
            $raw = $op['raw'];
        }
        return ['seat' => $targetSeat, 'ids' => $ids, 'mode' => $op['mode'], 'kind' => $op['kind'], 'name' => $name, 'dur' => $dur, 'raw' => $raw];
    }

    if (!array_key_exists('flag', $op) || !is_string($op['flag']) || !in_array($op['flag'], ['noBattle', 'noTargetOpp', 'noWakeup', 'noMove'], true)) {
        return ['err' => 'flag 必须是 noBattle / noTargetOpp / noWakeup / noMove'];
    }
    $ws = '';
    if (array_key_exists('ws', $op)) {
        if (!is_string($op['ws']) || !in_array($op['ws'], ['1', '2', 'any'], true)) {
            return ['err' => 'ws 必须是 "1"、"2" 或 "any"'];
        }
        $ws = $op['ws'];
    }
    return ['seat' => $targetSeat, 'ids' => $ids, 'flag' => $op['flag'], 'dur' => $dur, 'ws' => $ws];
}

/* T-062：forbid 持续时间中文文案（单源复用，避免散落二元判断） */
function forbidDurLabel(string $dur): string
{
    if ($dur === 'turn') return '至回合结束';
    if ($dur === 'oppTurn') return '至对手回合结束';
    if ($dur === 'nextWakeup') return '至下次重置';
    return '离场前';
}

/* T-062：把 spec.ws（opp / own / targetOwner / 1 / 2 / any）解析为具体重置座位 */
function resolveWakeupSeat(string $wsSpec, string $actorSeat, string $targetSeat): string
{
    if ($wsSpec === '1' || $wsSpec === '2' || $wsSpec === 'any') return $wsSpec;
    if ($wsSpec === 'opp') return chainSeat($actorSeat);
    if ($wsSpec === 'own') return $actorSeat;
    return $targetSeat;
}

/* T-062：在指定座位从 start 进入 main 时，消费掉所有匹配该座位重置时点的 nextWakeup 标记。
   只在 startPhaseToMain() 调用（覆盖 wakeupAll / wakeupDone / manual phaseNext 三条路径）。 */
function consumeNextWakeup(array &$r, string $seat): int
{
    $removed = 0;
    foreach (['1', '2'] as $p) {
        if (!isset($r['zones'][$p]['field']) || !is_array($r['zones'][$p]['field'])) continue;
        foreach ($r['zones'][$p]['field'] as $k => $c) {
            if (!isset($c['fb']) || !is_array($c['fb'])) continue;
            $keep = [];
            $changed = false;
            foreach ($c['fb'] as $fb) {
                if (!is_array($fb)) continue;
                if (sstr($fb['d'] ?? '') === 'nextWakeup') {
                    $ws = sstr($fb['ws'] ?? '');
                    $match = ($ws === '') ? ($p === $seat) : ($ws === 'any' || $ws === $seat);
                    if ($match) { $removed++; $changed = true; continue; }
                }
                $keep[] = $fb;
            }
            if ($changed) {
                if ($keep) $r['zones'][$p]['field'][$k]['fb'] = $keep;
                else unset($r['zones'][$p]['field'][$k]['fb']);
            }
        }
    }
    return $removed;
}

/* 禁止标记「逐卡写 fb」的唯一落地点（S2b-4 抽出）。
   两个调用方共用同一段判据，绝不许各写一份（写两份必然有一份漂移）：
     · case 'forbidEffect'（玩家手动下标记的 op 路径）
     · case 'resolve' 的宣言型能力自动结算（CH-4231 系「イカサマ」）
   判据（由原 case 'forbidEffect' 原样搬来）：同 flag 去重 / dur==='perm' 可把已有 turn 升级
   （反向不降级）/ 结果为空则 unset 键（保持 state 干净）。
   $ids 必须是**已去重**的整数数组（去重是调用方的事，这里不猜）；$ts 是目标座位。
   返回命中的卡数（= 实际写入或已存在的卡数；找不到卡就是 0）。 */
function forbidApply(array &$r, string $ts, array $ids, string $flag, string $dur, string $ws = ''): int
{
    $want = array_fill_keys($ids, true);
    $hit = 0;
    $turnNo = (int)($r['turn']['no'] ?? 1);
    $effWs = ($ws === '1' || $ws === '2' || $ws === 'any') ? $ws : $ts;
    foreach (($r['zones'][$ts]['field'] ?? []) as $k => $c) {
        $ci = (int)($c['i'] ?? 0);
        if (!isset($want[$ci])) continue;
        $hit++;
        $list = (isset($r['zones'][$ts]['field'][$k]['fb']) && is_array($r['zones'][$ts]['field'][$k]['fb']))
            ? $r['zones'][$ts]['field'][$k]['fb'] : [];
        $foundIdx = null;
        foreach ($list as $idx => $ex) {
            if (is_array($ex) && sstr($ex['f'] ?? '') === $flag) { $foundIdx = $idx; break; }
        }
        if ($foundIdx === null) {
            $entry = ['f' => $flag, 'd' => $dur];
            if ($dur === 'nextWakeup') {
                $entry['ws'] = $effWs;
                $entry['turnNo'] = $turnNo;
            }
            $list[] = $entry;
        } else {
            $oldD = sstr($list[$foundIdx]['d'] ?? '');
            if ($oldD === 'perm') {
                // perm 永不降级
            } elseif ($dur === 'perm') {
                $list[$foundIdx] = ['f' => $flag, 'd' => 'perm'];
            } elseif ($dur === 'nextWakeup') {
                $list[$foundIdx] = ['f' => $flag, 'd' => 'nextWakeup', 'ws' => $effWs, 'turnNo' => $turnNo];
            }
        }
        if ($list) $r['zones'][$ts]['field'][$k]['fb'] = $list;
        else unset($r['zones'][$ts]['field'][$k]['fb']);
    }
    return $hit;
}

/* ── Phase G1（T-051）：道具授予宿主的可宣言特殊能力白名单（读时派生，不落盘 gr[]）──
   只收「100% 确定、自ターン中、破弃自身道具」的最小试点 3 张：
     · IT-0054 / IT-0054B「木登り」：[無][無][無] / 自ターン中に使用する / このアイテムを破棄する
     · IT-0127「げんこつおこし」：[無][無][無] / 自ターン中に使用する / このアイテムを破棄する
   白名单外一律返回 null（不做通用文本能力解析器）。 */
function itemGrantAbilitySpec(string $itemCid): ?array
{
    static $map = [
        'IT-0054'  => [
            'name' => '木登り', 'cost' => ['Star', 'Star', 'Star'],
            'timing' => 'ownTurn', 'action' => 'trashSourceItem',
            'text' => '自ターン中に使用する。このアイテムを破棄する。',
        ],
        'IT-0054B' => [
            'name' => '木登り', 'cost' => ['Star', 'Star', 'Star'],
            'timing' => 'ownTurn', 'action' => 'trashSourceItem',
            'text' => '自ターン中に使用する。このアイテムを破棄する。',
        ],
        'IT-0127'  => [
            'name' => 'げんこつおこし', 'cost' => ['Star', 'Star', 'Star'],
            'timing' => 'ownTurn', 'action' => 'trashSourceItem',
            'text' => '自ターン中に使用する。このアイテムを破棄する。',
        ],
    ];
    return $map[$itemCid] ?? null;
}

/* ── Phase G2（T-052）：道具授予宿主的基本能力白名单（读时派生，不落盘 gr[]）──
   复用既有 slotItems()，仅收「无条件・仅限宿主自身」的 IT 卡（排除 IT-0071 同列、
   IT-0120 战斗条件、IT-0132 支援诱发、IT-0052 战时特殊能力）。 */
function itemGrantBasicTags(array $r, string $seat, int $charI): array
{
    static $map = [
        'IT-0098' => ['アグレッシブ'],                   // 特濃緑茶
        'IT-0228' => ['アグレッシブ'],                   // スーパーアホ毛
        'IT-0164' => ['ダッシュ', 'アグレッシブ'],       // 精霊契約
        'IT-0033' => ['ダッシュ'],                       // ダッシュ
        'IT-0180' => ['ダッシュ'],                       // 宝具・干将・莫耶オーバーエッジ
        'IT-0213' => ['ダッシュ'],                       // やけ食い
    ];
    if ($charI <= 0) return [];
    $tags = [];
    foreach (slotItems($r['zones'][$seat] ?? [], $charI) as $it) {
        if (!is_array($it)) continue;
        $cid = sstr($it['c'] ?? '');
        if (!isset($map[$cid])) continue;
        foreach ($map[$cid] as $t) $tags[$t] = true;
    }
    return array_keys($tags);
}

function charHasBasicAbility(array $card, string $name, ?array $r = null, string $seat = ''): bool
{
    $granted = false;
    foreach (($card['gr'] ?? []) as $g) {
        if (!is_array($g)) continue;
        $m = sstr($g['m'] ?? '');
        $k = sstr($g['k'] ?? '');
        $n = sstr($g['n'] ?? '');
        if ($m === 'lose' && ($k === 'allBasic' || ($k === 'basic' && $n === $name))) {
            return false;   // lose 优先于卡面、grant 与道具派生
        }
        if ($m === 'grant' && $k === 'basic' && $n === $name) {
            $granted = true;
        }
    }
    if ($granted) return true;
    if ($r !== null && $seat !== '' && in_array($name, itemGrantBasicTags($r, $seat, (int)($card['i'] ?? 0)), true)) {
        return true;
    }
    $cn = sstr($card['c'] ?? '');
    if ($cn === '' || !function_exists('lycee_card_abilities')) return false;
    foreach (lycee_card_abilities($cn) as $a) {
        if (sstr($a['name'] ?? '') === $name) return true;
    }
    return false;
}

function hasAggressive(array $card, ?array $r = null, string $seat = ''): bool
{
    return charHasBasicAbility($card, 'アグレッシブ', $r, $seat);
}

function charHasDash(array $r, string $seat, array $card): bool
{
    return charHasBasicAbility($card, 'ダッシュ', $r, $seat);
}

/* 登场时打标记。$srcZn 决定「是不是真的登场了」：
   从 hand / decl / trash / deck 进 field = 登场；field↔field 换格、tapped 拿回 = 搬运，不打标记。
   `$bypass` 是**测试专用**开关（与 init 的 `noshuffle` / `open:0` 同类）：
   既有用例大量是「登场后立刻攻击/付 [T]」，它们验的是战斗数值与 [T] 语义，不是登场限制；
   让它们每次都要先空转两个回合会掩盖真正的断言。真实规则由 e2e `JT-01~04` 专门钉住。 */
function markJustPlayed(array &$card, string $layer, string $srcZn, string $dstZn, bool $bypass = false): void
{
    if ($dstZn !== 'field' || $layer !== 'char') { unset($card['jt'], $card['et']); return; }
    if ($bypass) { unset($card['jt'], $card['et']); return; }
    if (!in_array($srcZn, ['hand', 'decl', 'trash', 'deck'], true)) return;   // 换格/搬回：保持原状
    $card['et'] = 1;                                                           // 本回合登场事实（供 lose アグレッシブ 时补判）
    if (hasAggressive($card)) { unset($card['jt']); return; }                  // アグレッシブ：不受限（保持 jt 未设）
    $card['jt'] = 1;
}

/* 自己回合开始时解除本座位全体角色的登场回合限制（规则 1438 NOTES）。 */
function clearJustPlayed(array &$r, string $seat): void
{
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
        if (isset($c['jt']) || isset($c['et'])) unset($r['zones'][$seat]['field'][$k]['jt'], $r['zones'][$seat]['field'][$k]['et']);
    }
}

/* 攻击 / [T] 支付前的限制检查。$what = '攻击' | '支付 [T]'。返回 '' = 放行。 */
function turnLimitDeny(array $card, string $what, ?array $r = null, string $seat = ''): string
{
    if (hasAggressive($card, $r, $seat)) return '';
    if (empty($card['jt']) && empty($card['et'])) return '';
    return '这个角色刚登场，本回合不能' . $what . '（到自己回合开始时才解除）';
}

/* 同名角色不能重复登场（规则 1406）：服务端**权威**校验，不依赖前端软提示。
   ⚠️ 只在 `$fromHand && layer==='char'` 时调用（见 fieldPlacement）：场内换格 / 从横置区拿回 /
      卡组顶底都不是「登场」，对它们判同名会把合法搬运全拦死（与 S-U08 同一条纪律）。
   ⚠️ **不按正/背面跳过**（2026-12-11 修正）：本作（以及 LO）场上的角色卡没有「裏向き」，
      只有 charge 之类的指示物可能被盖着；`f=false` 只可能来自手动桌面把卡翻面。
      旧实现跳过 f=false，等于「翻个面就能绕过同名」——那是一条可被手动操作触发的漏洞。
   ⚠️ 原料优先取房间缓存（`cardData`，见 roomCardMeta）：一次建好，之后每次上场不再读 5.4MB 全库。
   缺卡名 / 卡号不在库 → 放行（软辅助纪律）。 */
function sameNameDeny(array $r, string $seat, string $cardNo, int $cidI): string {
    if (roomNameEntry($r, $cardNo) === null) return '';
    foreach (['field', TAPPED] as $zn) {
        foreach (($r['zones'][$seat][$zn] ?? []) as $c) {
            if (!is_array($c)) continue;
            if ((int)($c['i'] ?? 0) === $cidI) continue;
            $lay = sstr($c['layer'] ?? '');
            if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;
            $other = sstr($c['c'] ?? '');
            if ($other !== '' && roomSameName($r, $cardNo, $other)) return '己方场上已有同名角色，不能重复登场';
        }
    }
    return '';
}
/* 场地卡的「このエリアは自分の場に１枚まで配置できる」= 自己场上同名的这张场地只能有 1 张。
   判据直接读卡文固定句（卡池实测恰 23 张 AR 带这句，含 4 组同名异画：ガイア / 川神ハロウィン /
   花火 / 時空転移プリン —— 所以「同名」不能只按卡号判，必须走 roomSameName）。
   ⚠️ 只认带「自分の」的固定句：AR-0160 / AR-0085 写的是「このエリアは**場**に１枚まで配置できる」
      （没有「自分の」），措辞不同、语义也未核实 ⇒ 不在本条范围，绝不按「看着像」扩大。
   缺卡 / 缺原文 → false（放行：软辅助纪律，缺数据不把正常操作变成死键）。 */
function areaLimitOne(string $cid): bool {
    if ($cid === '') return false;
    $c = cardRecord($cid);
    if ($c === null) return false;
    $eff = sstr($c['eff'] ?? '');
    return $eff !== '' && strpos($eff, 'このエリアは自分の場に１枚まで配置できる') !== false;
}
/* 「このエリアは自分の場に１枚まで配置できる」的重复配置拦截（被拒绝 = 不改状态，卡留原处）。
   口径与 sameNameDeny() 一致：field 与 TAPPED 都算「场上」（横置区是暂存区，卡并没有离场），
   排除当前实例 $cidI 自己（场内换格不受影响）。同卡号 或 同名（roomSameName）任一命中即拒。 */
function areaLimitDupDeny(array $r, string $seat, string $cardNo, int $cidI): string {
    if ($cardNo === '' || !areaLimitOne($cardNo)) return '';
    foreach (['field', TAPPED] as $zn) {
        foreach (($r['zones'][$seat][$zn] ?? []) as $c) {
            if (!is_array($c)) continue;
            if ((int)($c['i'] ?? 0) === $cidI) continue;
            $lay = sstr($c['layer'] ?? '');
            if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'area') continue;
            $other = sstr($c['c'] ?? '');
            if ($other === '') continue;
            if ($other === $cardNo || roomSameName($r, $cardNo, $other))
                return '己方场上已有同名场地卡（这张场地卡自己场上只能配置１张），不能再配置';
        }
    }
    return '';
}
function fieldPlacement(array $r, string $seat, string $layer, string $slot, int $cidI, int $hostId = 0,
                        string $cardNo = '', bool $fromHand = false): array {
    // 登场制限必须在「自动补位」之前看玩家**实际要的**格：没指格位时是服务端自己在挑，
    // 拿服务端挑的结果去拒绝玩家，等于因为一个玩家没做的决定把操作变成死键。
    if ($fromHand && $layer === 'char' && in_array($slot, SLOTS, true)) {
        $allow = posLimitSlots($cardNo);
        if ($allow !== null && !in_array($slot, $allow, true))
            return ['slot' => $slot, 'trash' => '', 'host' => 0, 'deny' => '这张卡不能登场到该格位'];
    }
    // 同名拦截（规则 1406）：与登场制限同一个窄范围 —— 只判「手牌角色登场」。
    // 判据在 sameNameDeny()（唯一实现），不在这里再抄一遍；失败是**拒绝**（deny），不是破弃。
    // 2026-12-11：**两种模式都判**。原先只在 auto 判，理由是「每次上场都要读 5.4MB 的 cards.json」；
    //   现在卡信息在第一次需要时缓存进房间（roomCardMeta，见该函数），之后同名的原料直接命中，
    //   不再有「每摆一张卡读一次全库」的成本，所以 manual 也不是性能借口了。
    //   manual 只剩“玩家手动搬运”的自由，**不是“同名规则失效”的自由**。
    if ($fromHand && $layer === 'char' && $cardNo !== '') {
        $sn = sameNameDeny($r, $seat, $cardNo, $cidI);
        if ($sn !== '') return ['slot' => $slot, 'trash' => '', 'host' => 0, 'deny' => $sn];
    }
    if (!in_array($slot, SLOTS, true)) $slot = (string)(firstEmptySlot($r['zones'][$seat] ?? [], $layer) ?? '');
    if (!in_array($slot, SLOTS, true)) return ['slot' => '', 'trash' => '6 格已满，卡被破坏', 'host' => 0, 'deny' => ''];
    $zones = $r['zones'][$seat] ?? [];
    if ($layer === 'char') {
        $occ = slotCharAnywhere($zones, $slot);
        if ($occ && (int)$occ['i'] !== $cidI) return ['slot' => $slot, 'trash' => "格 $slot 已有角色，新角色被破坏", 'host' => 0, 'deny' => ''];
    } elseif ($layer === 'area') {
        if (slotArea($zones['field'] ?? [], $slot)) return ['slot' => $slot, 'trash' => "格 $slot 已有场地卡，新场地卡被破坏", 'host' => 0, 'deny' => ''];
        // 「このエリアは自分の場に１枚まで配置できる」：己方场上同名只能 1 张 → 拒绝（不破弃），卡留原处。
        // move 路径由 fieldPlacement 的 deny 分支 handle（卡回原区 + 日志）；resolve 路径由 chainSendCard
        // 的既有 pre['deny'] 分支处理（卡留在宣言区，提示换卡）。
        $aLim = areaLimitDupDeny($r, $seat, $cardNo, $cidI);
        if ($aLim !== '') return ['slot' => $slot, 'trash' => '', 'host' => 0, 'deny' => $aLim];
    } elseif ($layer === 'item') {
        if ($hostId > 0) {
            // 规则 0814：道具的目标必须是**自己场上已存在的角色**（不是还在宣言区的角色）。
            // chainDst / chainSendCard 已各查一次，这里保留同一份判据作唯一实现的兜底。
            $host = null;
            foreach (($zones['field'] ?? []) as $c)
                if ((int)($c['i'] ?? 0) === $hostId) { $host = $c; break; }
            if ($host === null) return ['slot' => $slot, 'trash' => '', 'host' => 0, 'deny' => '道具只能装到自己场上的角色'];
            $hl = sstr($host['layer'] ?? '');
            if (!in_array($hl, ['char', 'item', 'area', 'other'], true)) $hl = cardLayer(sstr($host['c'] ?? ''));
            if ($hl !== 'char') return ['slot' => $slot, 'trash' => '', 'host' => 0, 'deny' => '道具只能装到角色上'];
            $eqDeny = itemEquipDeny($r, $cardNo, $host);
            if ($eqDeny !== '') return ['slot' => $slot, 'trash' => '', 'host' => 0, 'deny' => $eqDeny];
            if (count(slotItems($zones, $hostId)) >= ITEM_LIMIT) return ['slot' => $slot, 'trash' => '角色已装备道具，新道具被破坏', 'host' => 0, 'deny' => ''];
            return ['slot' => sstr($host['slot'] ?? $slot), 'trash' => '', 'host' => $hostId, 'deny' => ''];
        }
        // 手动搬运（move）没有 host 参数：一如既往按格反查宿主，前端给的 host 一律不认
        $hc = slotCharAnywhere($zones, $slot) ?? findCharInSlot($zones['field'] ?? [], $slot);   // 后者仅兜底没 layer 的老数据
        if ($hc === null) return ['slot' => $slot, 'trash' => "格 $slot 无角色，道具被破坏", 'host' => 0, 'deny' => ''];
        $eqDeny = itemEquipDeny($r, $cardNo, $hc);
        if ($eqDeny !== '') return ['slot' => $slot, 'trash' => '', 'host' => 0, 'deny' => $eqDeny];
        if (count(slotItems($zones, (int)$hc['i'])) >= ITEM_LIMIT) return ['slot' => $slot, 'trash' => '角色已装备道具，新道具被破坏', 'host' => 0, 'deny' => ''];
        return ['slot' => $slot, 'trash' => '', 'host' => (int)$hc['i'], 'deny' => ''];
    }
    // other（EV 等）不占任何层：不校验，允许落在任意格（手动桌面不想拦玩家摆事件卡）
    return ['slot' => $slot, 'trash' => '', 'host' => 0, 'deny' => ''];
}
// move 的登场制限前置检查（P0-b）：**只做摘取与分流，判据仍在 fieldPlacement() 里**。
// 为什么必须在 applyOps 的压快照之前判：被拒的操作一旦走过 removeCard，卡已经离开手牌；
// 而「拒绝」的契约是**不改任何状态、rev 不变**（与 rotate / wakeup / pay / chainPrecheck 同一口径），
// 所以只能在动手之前问一次。fieldPlacement() 是纯函数（只读 $r），这里充当它的 dry-run 调用方。
// 只问「手牌角色 → 自己的场地格、且玩家明确指了六格之一」这几种；其余一律返回 '' 放行：
//   · src 不是 hand（场内换位 / 横置区拿回来 / 卡组顶底）——与同名拦截同一条纪律，绝不误伤搬运；
//   · 目标是对方场地或别的区 —— AF/DF 是相对**自己**场地的登场制限，交给对手是搬运；
//   · 没给 slot 也没给 x/y —— 那是服务端自动补位，替玩家挑的格不能反过来把玩家的操作卡死；
//   · 非角色 layer —— 道具 / 场地 / 事件不套角色登场制限。
// 老前端只发 x/y 时按 slotFromXY 反算格位：坐标就是玩家落点，同样算「玩家的选择」（S-11 的兼容路径）。
function movePosDeny(array $r, string $seat, array $op): string {
    if (sstr($op['zone'] ?? '') !== 'field') return '';
    $dstSeat = sstr($op['dstSeat'] ?? '');
    if ($dstSeat === '') $dstSeat = $seat;
    if ($dstSeat !== $seat) return '';
    $req = strtoupper(trim(sstr($op['slot'] ?? '')));
    if (!in_array($req, SLOTS, true) && (isset($op['x']) || isset($op['y'])))
        $req = slotFromXY($dstSeat, (int)($op['x'] ?? 0), (int)($op['y'] ?? 0));
    if (!in_array($req, SLOTS, true)) return '';
    $ids = $op['ids'] ?? [];
    if (!is_array($ids)) return '';
    foreach ($ids as $cid) {
        if (!is_scalar($cid)) continue;
        // 只认**自己手牌**里的卡：move 本来也只在自己座位里找卡（跨座位会被静默跳过）
        $card = null;
        foreach (($r['zones'][$seat]['hand'] ?? []) as $c)
            if ((int)($c['i'] ?? 0) === (int)$cid) { $card = $c; break; }
        if ($card === null) continue;
        $lay = sstr($card['layer'] ?? '');
        if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($card['c'] ?? ''));
        if ($lay !== 'char') continue;
        $v = fieldPlacement($r, $seat, $lay, $req, (int)$cid, 0, sstr($card['c'] ?? ''), true);
        if (($v['deny'] ?? '') !== '') return (string)$v['deny'];
    }
    return '';
}
// 规则模式下的搬运收敛（docs/41b §4）：auto 模式下「手牌 → 场上」必须走宣言（declare），
// 不许用无校验的 move 把角色/事件直接摆上场 —— 那等于绕开同名、站位、登场回合限制与费用。
// ⚠️ 只拦 hand→field；其余搬运（场内换位、进墓地/横置区/除外、交付给对手）一律照旧：
//    那是纯手动桌面必须保留的自由度，全拦会把界面变成死键。
// `testNoTurnLimit` 是**测试专用旁路**（与登场回合限制共用同一个开关）：回归脚本大量用
// move 做「摆上去再测别的」的准备，它们验的不是这条规则；真实规则由新增的 e2e SM-01 钉住。
function moveModeDeny(array $r, string $seat, array $op): string {
    if (!roomIsAuto($r)) return '';
    if (sstr($op['zone'] ?? '') !== 'field') return '';
    if (!empty($op['testNoTurnLimit']) && cfg_allow_test_bypass()) return '';
    $ids = $op['ids'] ?? [];
    if (!is_array($ids)) return '';
    $want = [];
    foreach ($ids as $one) if (is_scalar($one) && (int)$one > 0) $want[(int)$one] = true;
    if (!$want) return '';
    foreach (($r['zones'][$seat]['hand'] ?? []) as $c) {
        if (!isset($want[(int)($c['i'] ?? 0)])) continue;
        return '自动结算模式下，手牌上场要走「宣言」：请把手牌拖到宣言区或格位，不能用搬运直接摆上场';
    }
    return '';
}

/**
 * P0 自动模式总守门（对应交互规则清单 §1 / §2 / §3 / §6）。
 *
 * 约定：
 * - 仅在 roomIsAuto($r) === true 时生效；manual 模式（含老房间与缺省建房）恒返回 ''。
 * - 返回非空中文提示串 = 拒绝该 op；调用方必须在压快照（hist / opSeq）之前写入 secret.warn 并 continue。
 * - 放行列表自动包含：declare / respond / payCost / pass / resolve / attack / defend /
 *   battlePass / battleResolve / battlePrio / battleDamage / ability / selectTarget /
 *   mulligan / reserve / phaseNext / wakeupAll / wakeupSkip / wakeupDone / handAdjust /
 *   init / janken / restart / setMode / surrender / roll / coin / reveal / undo。
 */
function autoModeOpDeny(array $r, string $seat, array $op): string
{
    if (!roomIsAuto($r)) return '';

    // 仅供自动化回归脚本在过渡期造态使用；生产前端永不传该字段。
    // 公网/反代流量一律不认（闸门见 server/config.php cfg_allow_test_bypass()）。
    if (!empty($op['testAllowAutoSandbox']) && cfg_allow_test_bypass()) return '';

    $t = sstr($op['op'] ?? '');
    if ($t === '') return '';

    // 1. 沙盒专属 op 显式拒绝表
    static $sandboxDenyMsg = [
        // 牌库操作
        'draw'         => '自动模式下禁止手动抽牌：抽牌由回合开始阶段或卡牌效果自动结算',
        'warmup'       => '自动模式下无需手动执行开始阶段抽牌：由服务端自动完成',
        'shuffle'      => '自动模式下禁止手动洗牌：仅在开局、调度或检索效果结束后自动洗牌',
        'see'          => '自动模式下禁止手动查看牌库顶/底：仅能由卡牌效果弹窗触发',
        'recover'      => '自动模式下禁止手动回復：仅能由卡牌效果结算执行',

        // 状态调整
        'flip'         => '自动模式下禁止手动翻面：翻面必须由规则或卡牌效果触发',
        'rotate'       => '自动模式下禁止手动横置/竖置：请使用攻击、防御、能力或重置流程',
        'pay'          => '自动模式下禁止单独手动支付 [T]：请在宣言能力或攻击时随流程支付',
        'damage'       => '自动模式下禁止手动增减伤害或弃牌顶：由战斗与效果引擎统一结算',
        'down'         => '自动模式下禁止手动标记/解除/兑现ダウン：由战斗与效果引擎统一结算',
        'shieldAdd'    => '自动模式下禁止手动置入盾区：仅能由「シールド＋X」等效果触发',
        'token'        => '自动模式下禁止手动放置标记：由规则引擎统一维护',
        'tokenDel'     => '自动模式下禁止手动删除标记：由规则引擎统一维护',
        'stack'        => '自动模式下禁止手动叠放卡牌：仅能由规则或效果结算触发',
        'modify'       => '自动模式下禁止手动修改能力值：能力值修正由引擎统一计算',
        'marker'       => '自动模式下禁止手动增减计数标记：由卡牌效果统一维护',
        'grantAbility' => '自动模式下禁止手动赋予/失去能力：由卡牌效果统一维护',
        'forbidEffect' => '自动模式下禁止手动添加禁止标记：由卡牌效果统一维护',
        'exileAll'     => '自动模式下禁止手动清空墓地至除外区：仅能由卡牌效果触发',

        // 旧版手动宣言区与自由结束
        'declAdd'      => '自动模式下禁止手动添加宣言幻影：请通过宣言流程操作',
        'declCost'     => '自动模式下禁止手动拖放宣言费用卡：请在宣言弹窗中支付费用',
        'declPay'      => '自动模式下禁止手动确认支付：自动模式在宣言时已原子支付费用',
        'declClear'    => '自动模式下禁止手动清除宣言区：由连锁结算自动清理',
        'turnEnd'      => '自动模式下禁止手动触发回合清空：请使用正常阶段推进与回合结束',
    ];

    if (isset($sandboxDenyMsg[$t])) {
        return $sandboxDenyMsg[$t];
    }

    // 2. 通用 move 一律拦截：区分目标区给出清晰引导
    if ($t === 'move') {
        $dst = sstr($op['zone'] ?? '');
        if ($dst === 'trash')  return '自动模式下禁止手动拖入墓地：弃牌、费用支付与破坏均由引擎结算';
        if ($dst === 'exile')  return '自动模式下禁止手动移出游戏（除外）：仅能由卡牌效果触发';
        if ($dst === 'deck')   return '自动模式下禁止手动放回卡组：仅能由回卡组类效果结算执行';
        if ($dst === 'hand')   return '自动模式下禁止手动回手：仅能由回手/回收类效果目标选择执行';
        if ($dst === 'tapped') return '自动模式下禁止手动拖入横置区：横置状态由规则或效果托管';
        if ($dst === 'shield') return '自动模式下禁止手动拖入盾区：仅能由盾类效果触发';
        if ($dst === 'field') {
            $ids = is_array($op['ids'] ?? null) ? $op['ids'] : [];
            $want = [];
            foreach ($ids as $one) {
                if (is_scalar($one) && (int)$one > 0) $want[(int)$one] = true;
            }
            if ($want) {
                foreach (($r['zones'][$seat]['hand'] ?? []) as $c) {
                    if (isset($want[(int)($c['i'] ?? 0)])) {
                        return '自动模式下手牌上场必须走宣言流程（角色/领域拖至合法空位，道具拖至目标角色，事件拖至宣言区）';
                    }
                }
                foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
                    if (isset($want[(int)($c['i'] ?? 0)])) {
                        return '自动模式下禁止场上自由换位：请使用角色的移动能力（ステップ系）发起移动宣言';
                    }
                }
            }
            return '自动模式下禁止从墓地/除外/卡组自由移动到场上：仅能由效果目标选择触发';
        }
        return '自动模式下禁止自由移动卡牌；如遇未自动化单卡，请先临时切换为手动模式处理';
    }

    // 3. 逐张唤醒（wakeup）：自动模式下仅在己方开始阶段「部分重置（partial）」窗口内允许
    if ($t === 'wakeup') {
        $tpNow = sstr($r['turn']['tp'] ?? '1');
        $phNow = sstr($r['turn']['phase'] ?? 'start');
        $pend  = $r['turn']['pending'] ?? null;
        $isPartial = is_array($pend)
            && sstr($pend['type'] ?? '') === 'partial'
            && sstr($pend['seat'] ?? '') === $seat;
        if ($tpNow !== $seat || $phNow !== 'start' || !$isPartial) {
            return '自动模式下禁止自由唤醒：仅在己方回合开始阶段选择「部分重置」时可逐张唤醒';
        }
    }

    // 4. 交棒（turnPass）：自动模式下禁止从 start / main 强制跳回合，必须先推进至 end 阶段
    if ($t === 'turnPass') {
        $phNow = sstr($r['turn']['phase'] ?? 'start');
        if ($phNow !== 'end') {
            return '自动模式下不能直接跳过阶段结束回合：请先推进至结束阶段（当前：' . phaseLabel($phNow) . '）';
        }
    }

    return '';
}

// 破棄统一入口（0240/0310：越界一律「先进墓地 + 写日志」，不是拒绝操作）
function trashCard(array &$r, string $seat, array $card): void {
    unset($card['slot'], $card['layer'], $card['host'], $card['fromSlot'], $card['x'], $card['y'], $card['gr'], $card['fb'], $card['et']);
    $card['f'] = true;   // 墓地公开；实例 id 保留便于日志追溯
    $card['r'] = 0;
    $r['zones'][$seat]['trash'][] = $card;
}
// 角色位移时的道具连动（0229 513 行）：换格/进横置区 → 道具跟着走并保持 host。
// v1.6 起横置区不再记录来源格（fromSlot 已从数据流里删除），所以这里没有来源格参数可传。
// 角色真正离开棋盘（墓地/手牌/卡组/除外）→ 身上所有卡破棄。$dstZn 记的是角色**实际去**的区。
function relayItems(array &$r, string $seat, string $dstSeat, int $hostId, string $dstZn, string $slot): void {
    $carry = []; $trashed = [];
    foreach (['field', TAPPED] as $zn) {
        $keep = [];
        foreach (($r['zones'][$seat][$zn] ?? []) as $c) {
            if (($c['layer'] ?? '') === 'item' && (int)($c['host'] ?? 0) === $hostId) {
                if ($dstZn === 'field' || $dstZn === TAPPED) {
                    $c['slot'] = ($dstZn === TAPPED) ? TAPPED : $slot;
                    $c['r'] = ($dstZn === TAPPED) ? 1 : 0;
                    unset($c['fromSlot']);   // 旧快照里可能还残留，顺手清掉
                    if ($dstZn === TAPPED) unset($c['gr'], $c['fb'], $c['et']);
                    $carry[] = $c;
                } else {
                    unset($c['slot'], $c['layer'], $c['host'], $c['fromSlot'], $c['gr'], $c['fb'], $c['et']);
                    $c['f'] = true; $c['r'] = 0;
                    $trashed[] = $c;
                }
                continue;   // 已从原区搬走
            }
            $keep[] = $c;
        }
        $r['zones'][$seat][$zn] = $keep;
    }
    // 必须先重建完原区再写入目标区：dstSeat==seat 且 dstZn==field 时，上面的赋值会把刚搬的卡覆盖掉
    if ($carry) $r['zones'][$dstSeat][$dstZn] = array_merge($r['zones'][$dstSeat][$dstZn] ?? [], $carry);
    if ($trashed) $r['zones'][$dstSeat]['trash'] = array_merge($r['zones'][$dstSeat]['trash'] ?? [], $trashed);
}
// schema v3：v2 = 旧房间的 field 卡只有自由 x/y → 就近吸附到 6 格位并补 layer；tapped 键补齐。
//           v3 = D1 删除 side 区（连撤销快照里的残留一起清，理由见下）。
//           v4 = [T] 原地旋转（docs/13）：tapped 里带 fromSlot 的老式「已行动」角色搬回 field 原格、r=1。
// 懒迁移而不是清档：房间有 6h 归档期，中途清档会打断进行中的对局。
function migrateZones(array &$r): void {
    foreach (['1', '2'] as $p) {
        if (!isset($r['zones'][$p]) || !is_array($r['zones'][$p])) { $r['zones'][$p] = newZones(); continue; }
        // ⚠️ v2.4：下面这条循环就是「老房间没有 decl 键」的**唯一**补齐点（decl 已并入 ZONES）。
        // 不要再单独写一遍 `zones[p]['decl'] ?? []`：两处补键迟早不同步，而且真正会 Notice 的是**读**，
        // 读一律写 `?? []`（declAdd/declCost/declPay/declClear 全部如此），只有**写**才依赖这个键存在。
        foreach (array_merge(ZONES, [TAPPED]) as $zn)
            if (!isset($r['zones'][$p][$zn]) || !is_array($r['zones'][$p][$zn])) $r['zones'][$p][$zn] = [];
    }
    $v = (int)($r['v'] ?? 0);
    if ($v < 2) {
        foreach (['1', '2'] as $p) {
            // 一轮：把缺格位的卡先吸附上岗（缺 x/y 时默认 0,0 → G）
            foreach ($r['zones'][$p]['field'] as $k => $c) {
                if (!is_array($c)) { unset($r['zones'][$p]['field'][$k]); continue; }
                $slot = sstr($c['slot'] ?? '');
                if (!in_array($slot, SLOTS, true)) $slot = slotFromXY($p, (int)($c['x'] ?? 0), (int)($c['y'] ?? 0));
                $r['zones'][$p]['field'][$k]['slot'] = $slot;
                if (!isset($c['layer'])) $r['zones'][$p]['field'][$k]['layer'] = cardLayer(sstr($c['c'] ?? ''));
                unset($r['zones'][$p]['field'][$k]['x'], $r['zones'][$p]['field'][$k]['y']);
            }
            $r['zones'][$p]['field'] = array_values($r['zones'][$p]['field']);
            // 二轮：旧数据没有 host，按「同格角色」回填，让道具仍认得宿主（判不出来的就留着当无主道具）
            foreach ($r['zones'][$p]['field'] as $k => $c) {
                if (($c['layer'] ?? '') !== 'item' || isset($c['host'])) continue;
                $h = slotChar($r['zones'][$p]['field'], (string)$c['slot']);
                if ($h) $r['zones'][$p]['field'][$k]['host'] = (int)$h['i'];
            }
        }
    }
    if ($v < 3) {
        foreach (['1', '2'] as $p) {
            unset($r['zones'][$p]['side']);
            // ⚠️ 撤销快照里同样藏着 side：旧房间的 hist 是 v3 之前压的，undo 会把整个 zones 覆盖回去，
            // 幽灵区就原地复活 —— 里面的卡前端看不见、move 也扫不到，比直接丢卡更难排查。
            foreach (($r['hist'][$p] ?? []) as $k => $snap)
                foreach (['1', '2'] as $q) unset($r['hist'][$p][$k]['z'][$q]['side']);
            // 旧房间落盘的 token 是明文：登记进 _tok，本次请求内任意一次落盘（op / leave）都会把它升级成 hash
            if (!empty($r['tokens'][$p])) $r['_tok'][$p] = sstr($r['tokens'][$p]);
        }
        $r['v'] = 3;
        $r['rev'] = (int)($r['rev'] ?? 0) + 1;   // 强制双方刷新：否则对端 rev 相同会一直 same:true 看不到新结构
    }
    if ($v < 4) {
        // v4（docs/13 §3.1/§3.3）：横置区回归「卡效横放暂存」，[T] 改为原地旋转。
        // 老房间把「已行动」落成了 tapped + fromSlot —— 卡被搬离了场地格，这正是要修的那个错。
        // 迁移把这类卡**搬回 field 的原格并置 r=1**（= 横着躺，仍占该格），然后删掉 fromSlot：
        // 一次性把老语义还原成新语义，之后前端/规则引擎都只认「field 上 r===1 = 已行动」。
        // 只在 v<4 跑一次：重复搬会把玩家手动横放在横置区的卡误抓回场上。
        foreach (['1', '2'] as $p) {
            $keep = [];
            foreach (($r['zones'][$p][TAPPED] ?? []) as $c) {
                if (!is_array($c)) continue;
                $layer = sstr($c['layer'] ?? '');
                if ($layer === '') $layer = cardLayer(sstr($c['c'] ?? ''));
                $fromSlot = sstr($c['fromSlot'] ?? '');
                // 只有「带来源格的老式已行动角色」才迁移；其它卡只是横放，保持原样（但 fromSlot 已无意义）
                if ($layer !== 'char' || !in_array($fromSlot, SLOTS, true)) {
                    unset($c['fromSlot']);
                    $keep[] = $c;
                    continue;
                }
                // 原格可能已被别的角色占了（老数据允许这种状态），退到首个空格；
                // 6 格全满时**原样留在横置区**：宁可少还原一张，也绝不把玩家的卡弄丢。
                $slot = $fromSlot;
                $occ = findCharInSlot($r['zones'][$p]['field'], $slot);
                if ($occ !== null && (int)($occ['i'] ?? 0) !== (int)($c['i'] ?? 0)) {
                    $slot = (string)(firstEmptySlot($r['zones'][$p], 'char') ?? '');
                }
                if ($slot === '') { $keep[] = $c; continue; }
                $c['slot'] = $slot; $c['layer'] = 'char'; $c['r'] = 1;
                unset($c['fromSlot'], $c['x'], $c['y']);
                $r['zones'][$p]['field'][] = $c;
            }
            $r['zones'][$p][TAPPED] = array_values($keep);
            $r['zones'][$p]['field'] = array_values($r['zones'][$p]['field']);
        }
        $r['v'] = 4;
        $r['rev'] = (int)($r['rev'] ?? 0) + 1;   // 结构变了：让对端也重新拉一次全量，否则看不到迁移结果
    }
}

/* ---------- v1.3 新增 room 键的懒补（旧房间没有这两个键）---------- */
// ⚠️ 磁盘兼容红线（v1.3 P0-1 更名）：老房间（v1.2 及更早）落盘的键叫 **'warmup'**，新代码一律写 'wakeup'。
// 若只认新键，老房间一上线「本回合已唤醒过谁」的名单就**静默归零** ——
// 玩家能把同一个角色违规连摇两次，而且**不报错、不写日志**（这是本项目最典型的静默失效：
// 症状是「规则没生效」，根因却在一次键名更名上，隔了半年没人能一眼看出来）。
// → 两个键都读，读入后立刻把老键退役，此后 saveRoom 只落 'wakeup'。
function ensureWakeup(array &$r): void {
    $w = $r['wakeup'] ?? $r['warmup'] ?? ['1' => [], '2' => []];
    if (!is_array($w)) $w = ['1' => [], '2' => []];
    foreach (['1', '2'] as $p) if (!isset($w[$p]) || !is_array($w[$p])) $w[$p] = [];
    $r['wakeup'] = $w;
    unset($r['warmup']);   // 老键退役：值已并入 wakeup，留着只会让半年后的人误以为还有两套名单
}
// turn 是 v1.3 才有的键（公开信息：回合数 / TP / 阶段）。旧房间一律补默认值，
// 否则 applyOps 里 `$r['turn']['no']` 会 Notice 污染 JSON 响应（铁律 4）。
function ensureTurn(array &$r): void {
    $t = $r['turn'] ?? null;
    if (!is_array($t)) $t = [];
    $no = (int)($t['no'] ?? 1); if ($no < 1) $no = 1;
    $tp = sstr($t['tp'] ?? '1'); if ($tp !== '2') $tp = '1';   // 只认 '1' / '2' 两个字面量
    $ph = sstr($t['phase'] ?? 'start');
    if (!in_array($ph, ['start', 'main', 'end'], true)) $ph = 'start';
    // 老房间（v1.3 及更早）没有这个键 → 默认「本回合还没抽」，否则老房间一开就永远抽不了牌。
    $done = !empty($t['drawn']);
    /* 2026-12-10（规则 0522）：主阶段的「宣言权」是**双边流转**的，不是 TP 独占。
       0522 手顺 2→3→4→7：TP 宣言 → TP 选择结束 → **NTP 选择结束或宣言** → 才进主阶段结束。
       这两个键就是这一步的状态机：
         mainPri  = 当前持有主阶段宣言权的座位（start/main 重置为 TP）
         mainPass = 各自「已放弃主阶段窗口」的标记（进入 main 时清零）
       ⚠️ 必须在这里补齐而不是只在 phaseNext 里写：老房间（没有这两个键）一进 main 就读不到，
          而读的地方一律用 `?? $tp` 兜底 —— 两处兜底迟早不同步，所以统一在唯一的规整点补齐。 */
    $mainPri = sstr($t['mainPri'] ?? '');
    if ($mainPri !== '1' && $mainPri !== '2') $mainPri = $tp;
    $mp = $t['mainPass'] ?? null;
    /* pending（2026-12-24 裁决，docs/46 §3.4）：回合开始的重置确认。
       🚨 **必须在这里保下来** —— 本函数用固定键重建 `$r['turn']`，不在这里带上 pending，
       每次 loadRoom（= 每一次请求）都会把它静默冲掉 → pending 永远活不过一次轮询，
       前端的重置确认弹窗就永远不会出现（且**不报错**，最难查的那一类）。
       规整规则：type 只认 'wakeup' / 'partial'，seat 只认 '1' / '2'，其余一律当「无待决策」。 */
    $pend = $t['pending'] ?? null;
    if (!is_array($pend)) {
        $pend = null;
    } else {
        $pType = sstr($pend['type'] ?? '');
        $pSeat = sstr($pend['seat'] ?? '');
        if (($pType !== 'wakeup' && $pType !== 'partial') || ($pSeat !== '1' && $pSeat !== '2')) {
            $pend = null;
        } else {
            $pend = ['type' => $pType, 'seat' => $pSeat, 'ts' => (int)($pend['ts'] ?? 0)];
        }
    }
    $r['turn'] = ['no' => $no, 'tp' => $tp, 'phase' => $ph, 'drawn' => $done,
                  'mainPri' => $mainPri,
                  'mainPass' => ['1' => !empty($mp['1']), '2' => !empty($mp['2'])],
                  'pending' => $pend];
}
/* 房间规则模式（见 newRoom 里的注释）。缺键 = manual：老房间与程序化建房保持旧行为。 */
function ensureMode(array &$r): void {
    $m = sstr($r['mode'] ?? '');
    if ($m !== 'auto') $m = 'manual';   // 只认 'auto'；其余（含脏值 / 旧房间缺失）= manual
    $r['mode'] = $m;
}
function roomIsAuto(array $r): bool { return sstr($r['mode'] ?? 'manual') === 'auto'; }
// 阶段名 → 日志/展示用日文。三处（phaseNext 前后缀、turnPass 落点）共用一份，避免拼错片假名。
function phaseLabel(string $ph): string {
    if ($ph === 'main') return '主要阶段';
    if ($ph === 'end')  return '结束阶段';
    return '开始阶段';
}
/* 抽牌手順（规则 1005/1007/1011）—— **抽成函数**，让 op 'warmup' 与「回合开始自动抽牌」共用同一份。
   🚨 为什么要共用：复制两份的典型后果是「一处改了先攻首回合 1 张、另一处忘了改」，
   于是同一张规则在两条路径上给出不同张数，而两边都测得通（症状是「偶发少抽一张」）。
   $n   = 抽几张（先攻首回合 1 张，其余 2 张）
   $tag = 日志前缀（op 路径 '抽牌' → 「抽牌：抽 2 张」；自动路径 '回合开始：抽牌'）
   抽牌是强制手順 —— 强制的是「玩家不能跳过」，不是「软件必须代劳」：
   2026-12-24 裁决已允许服务端自动抽（docs/46 §3.4 推翻 2026-10-30 的「抽牌绝不自动」），
   但**自动抽完仍然保留响应窗口**（不进 main，等玩家回答重置确认）—— 见 case 'turnPass'。 */
function warmupDraw(array &$r, string $seat, int $n, string $tag): void {
    $taken = array_splice($r['zones'][$seat]['deck'], 0, $n);
    foreach ($taken as $k => $c) $taken[$k]['f'] = true;   // 抽到手牌即正面
    $r['zones'][$seat]['hand'] = array_merge($r['zones'][$seat]['hand'], $taken);
    // 与 case 'draw' 同款的「如实记录实际抽到张数」：卡组不足时不能谎报抽了 2 张
    $got = count($taken);
    addLog($r, $seat, $tag . '：' . ($got === 0 ? '卡组已空，抽不到牌'
        : ($got === $n ? "抽 $n 张" : "抽 $n 张（卡组不足，实际 $got 张）")));
    // 卡组空也算抽过：手順已经执行（如实记录 0 张），否则玩家能对着空卡组无限点。
    $r['turn']['drawn'] = true;
}
/* 开始阶段 → 主要阶段（规则 0521 手顺 2 → 0522 手顺 1）。**抽成函数**，让 op 'phaseNext'
   与三个重置 op（wakeupAll / wakeupDone）共用同一份：
   复制两份的典型后果是「一处清了 selection、另一处没清」→ 撤销一次后待答目标凭空复活。
   ⚠️ 调用方必须自己保证当前处于 start 阶段（phaseNext 有阶段校验；三个重置 op 由 pending 保证）。 */
function startPhaseToMain(array &$r, string $seat): void {
    $tpNow = sstr($r['turn']['tp'] ?? '1');
    $no = (int)($r['turn']['no'] ?? 1);
    // S1：换阶段即清理未结清的选择，防玩家不答永久卡住（docs/45 §4.5 生命周期）。
    $r['selection'] = null;
    // T-062：离开 start 阶段进入 main 阶段即统一消费本座位本次重置时点对应的 nextWakeup 标记
    consumeNextWakeup($r, $tpNow);
    // 规则 997 名单粒度收口：一次ウェイクアップ步骤随离开 start 阶段结束，清空当前 TP 的唤醒名单
    $r['wakeup'][$tpNow] = [];
    $r['turn']['phase'] = 'main';
    // 进入主阶段 = 双边宣言权的起点：先归 TP，双方都没放弃（规则 0522 手顺 1-2）
    $r['turn']['mainPri'] = $tpNow;
    $r['turn']['mainPass'] = ['1' => false, '2' => false];
    // 日志必须带「回合 / TP / フェイズ名」三样字样：前端阶段条与测试都按这些字断言。
    addLog($r, $seat, '【回合' . $no . '】TP(P' . $tpNow . ')：'
        . phaseLabel('start') . ' → ' . phaseLabel('main'));
    // 第 1 回合（没有经过 turnPass）的回合开始时点
    $nTurnStart = triggerOnTurnTiming($r, $tpNow, 'turn_start',
        ['ターン開始時', '自ターン開始時']);
    if ($nTurnStart > 0) triggerResolveAll($r, $tpNow, 'immediate');
    turnStartGameStack($r, $tpNow);   // IT-0278 集中力等：整局累加，回合结束不消失
}

/* ---------- 胜负判定（规则 0502 / 官方 FAQ 三条佐证） ----------
   规则 0502「ゲームの終了 ○判定：Ａ．片方のプレイヤーのデッキの残り枚数が０枚になる」→ 游戏立即结束。
   官方 FAQ 明确「０枚になった**瞬間**」即分胜负（EV-0230 / CH-1146 / EV-0482）。
   主控 2026-12-08 裁决：这一条**要做**（它是能一眼定死的判定，不是猜）。

   为什么是独立的顶层键 `over` 而不是塞进 `turn`：
   `ensureTurn()` 每次都会用固定四个键重建 `$r['turn']`，塞进去会被静默冲掉。
   形状：null = 未结束；['loser'=>'1'|'2', 'reason'=>字符串] = 已结束。
   ⚠️ 判定**只标记、不清盘**：把 zones 清空或强制离房都是替玩家做决定，
      玩家可能只是想手动复盘（AGENTS §0「不静默结算」）。 */
function checkGameOver(array &$r, callable $log): void {
    if (!empty($r['over'])) return;                 // 已结束：不重复判，也不覆盖第一次的结果
    // ⚠️ 只判**双方都已装载过卡组、且对局已开始**的房间。
    //    对局还没开局时（一方只装了自己的牌、对手 deck 仍是空的）不能判负 ——
    //    否则「单人演练 / 刚建好房 / 正在给对手装牌」这些中间态会被当场判成输。
    //    实测踩到两例：X-06「单人给 2P 装卡组」时 1P 牌库为空、K-07 装牌后另一方还没装。
    //    判据：**一方 deck 为空、且另一方 deck 非空**才算「有一方抽空了」。
    //    两边都空 = 还没开局（或都没装），不判。
    $p1 = (string)($r['players']['1'] ?? '');
    $p2 = (string)($r['players']['2'] ?? '');
    if ($p1 === '' || $p2 === '') return;
    $d1 = (array)($r['zones']['1']['deck'] ?? []);
    $d2 = (array)($r['zones']['2']['deck'] ?? []);
    // 双方都空 → 还没开局，不判（否则一建好房就「双方都输」）
    if (count($d1) === 0 && count($d2) === 0) return;
    // 双方都非空 → 没人抽空，不判
    if (count($d1) > 0 && count($d2) > 0) return;
    $loser = (count($d1) === 0) ? '1' : '2';
    $r['over'] = ['loser' => $loser, 'reason' => 'deck-empty'];
    $winner = ($loser === '1') ? '2' : '1';
    $log('P' . $loser . ' 的卡组已空 → P' . $winner . ' 获胜（对局结束）');
}

/* ---------- v4.0 自动结算连锁（docs/28 §3.1-3.2） ----------
   一句话：宣言 → 支付 → 询问对应 → 无对应才结算。
   为什么是**服务端状态机**而不是前端各算各的：房间状态是唯一真源、sanitize 在这里、AI 与真人共用同一套裁决。
   前端再算一遍必然漂移 —— 现有 declCost/declPay 就是「两条路各写各的」留下的教训。

   与既有 declAdd/declCost/declPay/declClear 的关系：**并列，不替换**。那四个 op 是手动桌面在用的
   自由摆放 + 宣言区记账，语义一个字都不改；chain 只接管「自动结算开着」的路径（docs/28 §5 风险 1）。 */
function ensureChain(array &$r): void {
    // 只补键、不纠正脏值：纠正逻辑放在 chainOf()，那里是每次读取的唯一入口。
    // （两处各写一套规整，迟早有一边长成另一边的样子 —— decl 键当年就是这么分叉的。）
    if (!array_key_exists('chain', $r)) $r['chain'] = null;
}
// 读取唯一入口。空链 / 缺键 / 脏值一律返回 null；返回的数组是**规整过的副本**，
// 调用方要落盘就必须整块写回 $r['chain']（不要拿着副本改字段，那是最典型的「改了没生效」）。
function chainOf(array $r): ?array {
    $c = $r['chain'] ?? null;
    if (!is_array($c) || !isset($c['items']) || !is_array($c['items']) || !$c['items']) {
        // items 为空也算空链：契约里「全部结算完」= chain 为 null，不该出现 items:[] 的中间态。
        // 真出现了（老数据/手改文件）就按 null 收掉，免得状态机把 window='resolve' 卡在一条空链上。
        return null;
    }
    $passes = isset($c['passes']) && is_array($c['passes']) ? $c['passes'] : [];
    return [
        'items'    => array_values($c['items']),
        'priority' => sstr($c['priority'] ?? ''),
        'window'   => sstr($c['window'] ?? 'declare'),
        'passes'   => ['1' => !empty($passes['1']), '2' => !empty($passes['2'])],
    ];
}
// 对手座位：优先权/对应窗口永远在两名玩家之间来回交接，故只认 '1'/'2' 两个值
function chainSeat(string $seat): string { return $seat === '1' ? '2' : '1'; }
// 在自己手牌里按实例 id 找卡（跨座位一律查不到 —— 宣言/对应/付费都只能用**自己**的手牌）
function chainInHand(array $r, string $seat, int $cid): ?array {
    foreach (($r['zones'][$seat]['hand'] ?? []) as $c)
        if ((int)($c['i'] ?? 0) === $cid) return $c;
    return null;
}
// 这张卡是否已经在链里（宣言后卡已进宣言区，但同一实例仍不能被宣言两次）
// 同批道具只出现在 item['cards'] 里（item['i'] 只等于第一张），所以 cards[] 也要扫 ——
// 只查 i 的话，第一批挂上去的道具能被第二批再宣言一次，等于同一张卡结算两回。
function chainHasCard(array $ch, int $cid): bool {
    foreach ($ch['items'] as $it) {
        if ((int)($it['i'] ?? 0) === $cid) return true;
        if (!empty($it['cards']) && is_array($it['cards']))
            foreach ($it['cards'] as $m) if ((int)($m['i'] ?? 0) === $cid) return true;
    }
    return false;
}
/* ---------- 能力对应（第四期 P2-b，规则 1105 的第一/第二类）----------
   与「从手牌选卡对应」的关键差异：能力对应是「场上已有角色 → 使用它的能力 → **卡不移动**」
   （规则 1462：宣言状態カード置き場には置かれません）。所以它必须是一条并不带卡的支路：
   op 里带 `ability:{i:<自己场上角色实例 id>, n:<能力序号，从 0 起>}`，**不带 ids**。

   判据只认 P2-a 的 lycee_card_abilities()（server/rules/abilities.php）—— 本文件绝不自己再解析 eff：
   两份解析器必然漂移，而漂移的表现是「UI 里能点、服务端拒」这种无从排查的死键。
   能力条目的 `declarable` 语义见 docs/32 §9.1：true 才允许走这条支路；
   false 的语义是「未解析到图标代偿行」，消费方按 unknown 处理 —— 这里按「无法确认 → 拒绝」收口（少放行、不猜）。 */
// ─────────────────────────────────────────────────────────────
// 能力宣言的对局状态条件（docs/32 §9.2 原先划给后续的三条）
// 规则依据：
//   · 次数：1143-1144「使用回数の制限を超えている場合、主要素に指定できません」＋
//           「１ターンに１回まで等の使用回数はこの時点で加算・判定されます」→ 在**主要素指定**时判定并加算；
//           1949「宣言型効果は１ターンに１回まで宣言することができます」。
//   · [T]：1289-1290「[T] の支払いの対象に指定できません：未行動状態でないキャラクターカード」＋
//           1293「未行動状態のキャラ１体を行動済み状態にします」→ 已行动的角色不能作为 [T] 的支付对象。
//   · 时机：1389-1397 / 1850（バトル中の宣言タイミングにメインフェイズ中の宣言タイミングは提供されません）。
//     ⚠️ 时机**只做提示不拦截**：本项目的对应窗口本身不区分 battle/main 子时机，
//        硬判会把合法操作变成死键（软辅助纪律，docs/19 §3.4）。
// ─────────────────────────────────────────────────────────────

// 「１ターンに N 回まで使用可能」→ N。没有该措辞返回 0（= 不限次）。
// 只认「１ターンに」+ 数字 + 「回まで使用可能」；`１ターンに１回のみ` 等其他措辞不收（宁可当不限次，少报不误拦）。
function abilityTurnLimit(string $text): int
{
    if (preg_match('/１ターンに([０-９0-9]+)回まで使用可能/u', $text, $m)) {
        $n = str_replace(
            ['０', '１', '２', '３', '４', '５', '６', '７', '８', '９'],
            ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
            $m[1]
        );
        return ctype_digit($n) ? (int)$n : 0;
    }
    return 0;
}

// 该能力在本回合已用次数（按 turn.no 隔离，换回合自然归零）。
function abilityUsedCount(array $r, string $seat, int $i, int $n): int
{
    $no = (int)($r['turn']['no'] ?? 1);
    $k  = $no . '|' . $seat . '|' . $i . '|' . $n;
    return (int)(($r['abilityUse'][$k] ?? 0));
}

/* ───────────────────────────────────────────────────────────────────────────
   对局级使用计数（Master 2026-12-16 裁决：「游戏一次」按玩家分开算，且要区分两类语义）
   ───────────────────────────────────────────────────────────────────────────
   与回合级 `abilityUse`（key 含 turn.no，换回合归零）不同，这里**整局不归零**，且
   三张子表语义互不混用 —— Master 点名的两种「game 一次」不是一回事：
     · declare（宣言次数）：「１ゲームに N 回まで使用可能」——限制**玩家宣言这张卡的这条能力**
       的次数；超限拒宣言。key 按 (座位, 卡实例, 能力序号)；同一实例被移走再装回仍算同一张。
     · effect（效果已处理）：「ゲーム中、同じ効果は２回以上選ぶことができない」——限制**同一
       效果选项**整局只处理一次；与宣言次数无关（可能一卡多选项如令呪）。key 由调用方给稳定
       effectKey（卡实例 + 选项序号），已处理则整条跳过（不猜、静默跳过不报错）。
     · stack（累加）：IT-0278「自ターン開始時 AP+1 DP+1，回合结束不消失」——每回合加一次，
       次数整局累加；battleStat 按 stack 次数派生数值。key 按 (座位, 卡实例, 能力序号)。
   容器 $r['gameUse'] 形状：
     ['declare'=>["<seat>|<i>|<n>"=>count], 'effect'=>["<effectKey>"=>true],
      'stack'=>["<seat>|<i>|<n>"=>count]]
   🚨 不进 PRIVATE_ZONES 也要 sanitize 剥掉吗？——不：它只存计数/标记，无卡面信息，
      但为最小暴露面仍放进 hist 快照（undo 回滚），不单独下发。 */
function ensureGameUse(array &$r): void {
    if (!isset($r['gameUse']) || !is_array($r['gameUse'])) $r['gameUse'] = [];
    foreach (['declare', 'effect', 'stack'] as $k)
        if (!isset($r['gameUse'][$k]) || !is_array($r['gameUse'][$k])) $r['gameUse'][$k] = [];
}

/* ── S1 选目标中间态（docs/45 §4.5）：ensureSelection + selectionPrecheck ──
   契约铁律（AGENTS §0）：服务端**绝不自己猜目标**。selection 由玩家明确选择后产生，
   合法性只在服务端校验；失败只进 secret.warn、rev 不变、不压快照。 */
function ensureSelection(array &$r): void {
    // 老房间（S1 之前落盘）没有这个键 → 补 null；已经是 null / 数组一律不动。
    if (!array_key_exists('selection', $r)) $r['selection'] = null;
}

/**
 * selectTarget 的唯一合法性入口（**只在服务端**，压快照之前调用）。
 * 校验：selection 存在 / seat 匹配 / ids 数量 == count / 每个 i ∈ candidates / 无重复 / 未过期。
 * 返回 '' = 通过；非空 = 给玩家的拒绝原因（不写规则行号，遵守文案铁律 AGENTS §4）。
 */
function selectionPrecheck(array $r, string $seat, array $op): string {
    $sel = $r['selection'] ?? null;
    if (!is_array($sel)) return '当前没有等待选择的目标';
    if (sstr($sel['seat'] ?? '') !== $seat) return '现在不是你选择目标的时机';
    // 过期口径与 revealed.expiresRev 一致：当前 rev 超过 expRev 即失效（防跨回合计旧选择）。
    $exp = (int)($sel['expiresRev'] ?? 0);
    if ($exp > 0 && (int)($r['rev'] ?? 0) > $exp) return '这次选择已经过期，请重新表态';

    $kind = sstr($sel['kind'] ?? 'card');
    $count = max(1, (int)($sel['count'] ?? 1));

    // T-049：selection.kind='slot'（mode='col'）严格校验 cols，且与 ids 互斥（绝不静默择一）。
    // T-066（Q2=A）：mode='cell' 严格校验 cells（格位字母），与 ids/cols 互斥。
    if ($kind === 'slot') {
        $mode = sstr($sel['mode'] ?? 'col');
        if ($mode === 'cell') {
            if (array_key_exists('ids', $op) || array_key_exists('cols', $op))
                return '选格时不能同时传 ids / cols 参数';
            $cells = $op['cells'] ?? null;
            if (!is_array($cells)) return '请选择要移动到的格位';
            $cells = array_values($cells);
            if (count($cells) !== $count) return '请选择恰好 ' . $count . ' 个格位';
            $allowedCells = [];
            foreach (($sel['candidates'] ?? []) as $c) {
                if (is_array($c) && isset($c['slot'])) $allowedCells[sstr($c['slot'])] = true;
            }
            $seenCell = [];
            foreach ($cells as $one) {
                if (!is_string($one)) return '所选格位无效';
                $sl = strtoupper($one);
                if (!isset($allowedCells[$sl])) return '所选格位不在候选内';
                if (isset($seenCell[$sl])) return '同一格位不能重复选择';
                $seenCell[$sl] = true;
            }
            return '';
        }
        if (array_key_exists('ids', $op)) return '选列时不能同时传 ids 参数';
        if (array_key_exists('cells', $op)) return '选列时不能同时传 cells 参数';
        $cols = $op['cols'] ?? null;
        if (!is_array($cols)) return '请选择要作用的一列';
        $cols = array_values($cols);
        if (count($cols) !== $count) return '请选择恰好 ' . $count . ' 列';
        $allowedCols = [];
        foreach (($sel['candidates'] ?? []) as $c) {
            if (is_array($c) && isset($c['col']) && is_int($c['col'])) $allowedCols[$c['col']] = true;
        }
        $seen = [];
        foreach ($cols as $one) {
            if (!is_int($one)) return '所选列号无效';
            if (!isset($allowedCols[$one])) return '所选列不在候选内';
            if (isset($seen[$one])) return '同一列不能重复选择';
            $seen[$one] = true;
        }
        return '';
    }

    $ids = $op['ids'] ?? null;
    if (!is_array($ids)) return '请选择要作用的目标';
    $ids = array_values($ids);
    if (count($ids) !== $count) return '请选择恰好 ' . $count . ' 个目标';

    $allowed = [];
    $blockedNoTarget = [];
    $ansOpp = chainSeat($seat);
    foreach (($sel['candidates'] ?? []) as $c) {
        if (!is_array($c)) continue;
        $ci = (int)($c['i'] ?? 0);
        $cs = sstr($c['seat'] ?? '');
        if ($ci <= 0) continue;
        if ($cs === $ansOpp) {
            $live = null;
            foreach (($r['zones'][$cs]['field'] ?? []) as $fc) {
                if ((int)($fc['i'] ?? 0) === $ci) { $live = $fc; break; }
            }
            if ($live !== null && charHasForbid($r, $cs, $live, 'noTargetOpp')) {
                $blockedNoTarget[$ci] = true;
                continue;
            }
        }
        $allowed[$ci] = true;
    }
    $seen = [];
    foreach ($ids as $one) {
        if (!is_scalar($one)) return '所选目标无效';
        $i = (int)$one;
        if ($i > 0 && isset($blockedNoTarget[$i])) return '该目标不能成为对方事件/特殊能力的目标';
        if ($i <= 0 || !isset($allowed[$i])) return '所选目标不在候选内';
        if (isset($seen[$i])) return '同一目标不能重复选择';
        $seen[$i] = true;
    }
    return '';
}

/**
 * 能力原文能否「一眼定死、无需选目标」地进入 applyEffect()（docs/45 §4.4 零选择子集）。
 * 只放行：draw/discard/trash/rest/wakeup 单步，或每一步都是这几类的 seq；
 * 且无 unparsed / requires（= 有代价或没解析完，绝不放行）/ choice / trigger / when。
 */
function abilityZeroChoiceAst(array $ast): ?array {
    $auto = ['draw', 'discard', 'trash', 'rest', 'wakeup'];
    $t = sstr($ast['type'] ?? '');
    if (!empty($ast['unparsed']) || !empty($ast['requires'])) return null;
    if ($t === 'seq') {
        $steps = (isset($ast['steps']) && is_array($ast['steps'])) ? array_values($ast['steps']) : [];
        if (!$steps) return null;
        foreach ($steps as $st) {
            if (!is_array($st) || !in_array(sstr($st['type'] ?? ''), $auto, true)) return null;
            // 己方手牌破弃需玩家挑具体哪张：服务端从头部截 = 猜，与 triggerCanAutoStep 同口径拒绝。
            if (sstr($st['type'] ?? '') === 'discard' && sstr($st['from'] ?? 'hand') === 'hand' && empty($st['random'])) return null;
        }
        return $steps;                    // 逐句照做
    }
    if (in_array($t, $auto, true)) {
        // 同上：单句「手札を１枚破棄」也要玩家选，绝不自动从头部截。
        if ($t === 'discard' && sstr($ast['from'] ?? 'hand') === 'hand' && empty($ast['random'])) return null;
        return [$ast];
    }
    return null;                          // choice / unknown / costed / trigger / partial 一律不自动
}

/**
 * 能力条目**需要玩家选目标**时，保守地构造 selection 容器（docs/45 §4.5）。
 * 只接「选 1 张场上角色」的最简形态，且文本必须写清作用方：
 *   - 相手キャラ１体 → 对手场上角色；味方キャラ／自キャラ１体 → 自己场上角色。
 * 「全て／並び替え／好きな値／好きな数」等复杂句式一律返回 null（维持原文提示，绝不猜）。
 * 候选由服务端**全量列出**、玩家自己选；服务端不替玩家挑任何一张 —— 符合 AGENTS §0。
 */
function abilityTargetSelection(array $r, string $seat, array $item, array $ab, string $text, array $ast): ?array {
    if ($text === '') return null;
    if (!preg_match('/(相手|味方|自|自分の)?\s*キャラ[１1]体/u', $text)) return null;
    if (preg_match('/(全て|全部|並び替|好きな値|好きな数|好きな順番|ランダム)/u', $text)) return null;

    $opp = chainSeat($seat);
    if (preg_match('/相手(の)?キャラ/u', $text)) $side = $opp;
    elseif (preg_match('/(味方|自|自分の)(の)?キャラ/u', $text)) $side = $seat;
    else return null;   // 没写清作用方 → 不猜，维持原文提示

    $cands = [];
    foreach (($r['zones'][$side]['field'] ?? []) as $c) {
        $layer = sstr($c['layer'] ?? '');
        if ($layer !== '' && $layer !== 'char') continue;
        if ($side === $opp && charHasForbid($r, $side, $c, 'noTargetOpp')) continue;   // 对方角色禁止成为我方事件/特殊能力目标（含道具宿主派生）
        $cands[] = ['seat' => $side, 'zone' => 'field', 'i' => (int)($c['i'] ?? 0),
                    'c' => sstr($c['c'] ?? '')];
    }
    if (!$cands) return null;

    $an = sstr($ab['name'] ?? '');
    return [
        'id' => 'sel|' . ((int)($r['rev'] ?? 0) + 1) . '|' . (int)($item['seq'] ?? 0),
        'seat' => $seat,
        'source' => 'ability',
        'kind' => 'card',
        'candidates' => $cands,
        'count' => 1,
        'prompt' => ($an !== '' ? '能力「' . $an . '」：' : '') . '请选择要作用的角色',
        'raw' => $text,
        'ctx' => ['ability' => array_merge($ab, ['seq' => (int)($item['seq'] ?? 0)]), 'ast' => $ast],
        'expiresRev' => (int)($r['rev'] ?? 0) + 1,
    ];
}

/* ── T-049 / T-062：选列 selection 构造 & 同列目标枚举（复用 sameColSlots()，不另写几何）── */
function colForbidTargets(array $r, string $anchorSeat, string $anchorSlot, array $spec, string $onlySeat = ''): array
{
    if (!in_array(sstr($spec['flag'] ?? ''), ['noBattle', 'noTargetOpp', 'noWakeup', 'noMove'], true)) return [];
    if (!in_array(sstr($spec['dur'] ?? ''), ['turn', 'perm', 'nextWakeup'], true)) return [];
    $seen = [];
    $out = [];
    foreach (sameColSlots($anchorSeat, $anchorSlot) as $p) {
        $s = sstr($p['seat'] ?? '');
        if ($onlySeat !== '' && $s !== $onlySeat) continue;
        $sl = sstr($p['slot'] ?? '');
        foreach (($r['zones'][$s]['field'] ?? []) as $c) {
            if (!is_array($c)) continue;
            if (sstr($c['slot'] ?? '') !== $sl) continue;
            $lay = sstr($c['layer'] ?? '');
            if ($lay === '') $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;
            if (empty($c['f'])) continue;                  // 盖伏卡不计入、不标记
            $i = (int)($c['i'] ?? 0);
            if ($i <= 0) continue;
            $k = $s . ':' . $i;
            if (isset($seen[$k])) continue;
            $seen[$k] = true;
            $out[] = ['seat' => $s, 'i' => $i];
        }
    }
    return $out;
}

function colSelectionBuild(array $r, string $seat, array $item, array $ab, string $text, array $fSpec, string $source = 'ability'): array
{
    $cols = [
        ['col' => 0, 'slot' => 'G', 'label' => '左列'],
        ['col' => 1, 'slot' => 'H', 'label' => '中列'],
        ['col' => 2, 'slot' => 'I', 'label' => '右列'],
    ];
    $onlySeat = (sstr($fSpec['who'] ?? '') === 'pickedColOpp') ? chainSeat($seat) : '';
    $cands = [];
    foreach ($cols as $def) {
        $cnt = count(colForbidTargets($r, $seat, $def['slot'], $fSpec, $onlySeat));
        $cands[] = [
            'col' => $def['col'],
            'anchor' => ['seat' => $seat, 'slot' => $def['slot']],
            'label' => $def['label'],
            'count' => $cnt,
        ];
    }
    $an = sstr($ab['name'] ?? '');
    $srcLbl = ($source === 'event') ? '事件' : '能力';
    return [
        'id' => 'sel|' . ((int)($r['rev'] ?? 0) + 1) . '|' . (int)($item['seq'] ?? 0),
        'seat' => $seat,
        'source' => $source,
        'kind' => 'slot',
        'mode' => 'col',
        'candidates' => $cands,
        'count' => 1,
        'prompt' => ($an !== '' ? $srcLbl . '「' . $an . '」：' : '') . '请选择要作用的一列（左 / 中 / 右）',
        'raw' => $text,
        'ctx' => [
            'ability' => array_merge($ab, ['seq' => (int)($item['seq'] ?? 0)]),
            'forbidSpec' => $fSpec,
        ],
        'expiresRev' => (int)($r['rev'] ?? 0) + 1,
    ];
}

/* ── T-066（Q2=A）：位移系基本能力的合法落点 + 选格 selection（mode='cell'）───
   rel 口径（与 basicAbilityAction 的映射同源）：
     adj = 前后左右 1 格（隣接）· lr = 左右相邻 · fb = 同列前后（同列另一排）· any = 任意己方空格
   候选由服务端全量列出（只列合法空位 / 可交换对象），玩家通过 selectTarget {cells:[slot]} 自己选；
   服务端不替玩家挑落点（AGENTS §0）。几何一律复用 fieldNeighbors / SLOTS 与同一坐标表，不另造格位表。 */
function moveAbilityCells(string $seat, string $slot, string $rel): array
{
    static $pos = ['G' => [0, 0], 'H' => [1, 0], 'I' => [2, 0], 'J' => [0, 1], 'K' => [1, 1], 'L' => [2, 1]];
    if (!isset($pos[$slot])) return [];
    [$c, $r] = $pos[$slot];
    $out = [];
    if ($rel === 'any') {
        foreach (array_keys($pos) as $s) if ($s !== $slot) $out[] = $s;
        return $out;
    }
    if ($rel === 'lr') {
        foreach ($pos as $s => [$pc, $pr]) if ($pr === $r && abs($pc - $c) === 1) $out[] = $s;
        return $out;
    }
    if ($rel === 'fb') {
        foreach ($pos as $s => [$pc, $pr]) if ($pc === $c && $pr !== $r) $out[] = $s;
        return $out;
    }
    // adj：直接复用 fieldNeighbors（物理邻接，只保留同座位＝味方フィールド）
    foreach (fieldNeighbors($seat, $slot) as $p) {
        $ps = sstr($p['seat'] ?? ''); $psl = sstr($p['slot'] ?? '');
        if ($ps === $seat && isset($pos[$psl])) $out[] = $psl;
    }
    return array_values(array_unique($out));
}

/**
 * 位移系基本能力（move/swap）的合法性校验 + 候选列表（只读，不改状态）。
 * 返回 ['err'=>'', 'cands'=>[['slot'=>'H','label'=>'H'],...], 'text'=>能力原文, 'n'=>能力序号(用于回合次数)]；
 * err 非空 = 拒绝（写入 secret.warn，rev 不变不压快照由调用方保证——本函数只读）。
 */
function moveAbilityPrepare(array $r, string $seat, int $mainI, string $name, array $act): array
{
    $fail = function (string $msg): array { return ['err' => $msg, 'cands' => [], 'text' => '', 'n' => -1]; };
    $card = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
        if ((int)($c['i'] ?? 0) === $mainI) { $card = $c; break; }
    }
    if ($card === null) return $fail('这个角色不在自己场上');
    $lay = sstr($card['layer'] ?? '');
    if ($lay === '') $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return $fail('只有角色可以使用这个能力');
    // 卡面必须真的有这条基本能力（防伪造 name 绕过）
    $list = lycee_card_abilities(sstr($card['c'] ?? ''));
    $sameIdx = [];
    $text = '';
    foreach ($list as $idx => $ab) {
        if (sstr($ab['name'] ?? '') !== $name) continue;
        $sameIdx[] = $idx;
        if ($text === '') $text = sstr($ab['text'] ?? '');
    }
    if (!$sameIdx) return $fail('这个角色没有「' . $name . '」这条能力');
    if (!empty($card['dn'])) return $fail('处于ダウン状态的角色不能使用能力');
    if ((int)($card['r'] ?? 0) === 1) return $fail('这个角色已经行动过了，无法使用能力');
    if (battleOf($r) !== null) return $fail('战斗中不能使用这个能力');
    if (sstr($r['turn']['tp'] ?? '') !== $seat) return $fail('「' . $name . '」只能在自己的回合使用');
    if (sstr($r['turn']['phase'] ?? '') !== 'main') return $fail('「' . $name . '」只能在自己的主阶段使用');
    if (charHasForbid($r, $seat, $card, 'noMove')) return $fail('这个角色不能被移动');
    // 重複の制限 / 1 ターンに 1 回：同名能力每份本回合各 1 次（有两份同名 → 2 次，与规则 NOTES 一致）
    $sameIdx = array_values(array_unique(array_map('intval', $sameIdx)));
    $used = 0;
    foreach ($sameIdx as $idx) $used += abilityUsedCount($r, $seat, $mainI, $idx);
    if ($used >= count($sameIdx)) return $fail('这个能力本回合已经使用过了');
    $cur = sstr($card['slot'] ?? '');
    if (!in_array($cur, SLOTS, true)) return $fail('这个角色不在格位上');
    $kind = sstr($act['kind'] ?? '');
    $cells = moveAbilityCells($seat, $cur, sstr($act['rel'] ?? ''));
    $needUnacted = !empty($act['needUnacted']);
    $want = [];
    if ($kind === 'swap') {
        foreach (($r['zones'][$seat]['field'] ?? []) as $c2) {
            $i2 = (int)($c2['i'] ?? 0);
            if ($i2 <= 0 || $i2 === $mainI) continue;
            $l2 = sstr($c2['layer'] ?? '');
            if ($l2 === '') $l2 = cardLayer(sstr($c2['c'] ?? ''));
            if ($l2 !== 'char') continue;
            $s2 = sstr($c2['slot'] ?? '');
            if (!in_array($s2, $cells, true)) continue;
            if (!empty($c2['dn'])) continue;
            if ($needUnacted && (int)($c2['r'] ?? 0) !== 0) continue;
            if (charHasForbid($r, $seat, $c2, 'noMove')) continue;
            $want[$s2] = true;
        }
    } else {
        foreach ($cells as $s) {
            if (slotCharAnywhere($r['zones'][$seat] ?? [], $s) !== null) continue;
            $want[$s] = true;
        }
    }
    $cands = [];
    foreach (SLOTS as $s) if (isset($want[$s])) $cands[] = ['slot' => $s, 'label' => $s];
    if (!$cands) return ['err' => ($kind === 'swap' ? '没有可以交换的对象' : '没有可以移动到的空位'),
        'cands' => [], 'text' => $text, 'n' => -1];
    return ['err' => '', 'cands' => $cands, 'text' => $text, 'n' => (int)$sameIdx[0]];
}

function cellSelectionBuild(array $r, string $seat, int $mainI, string $name, string $text, array $cands, array $act, int $abIdx): array
{
    $kind = sstr($act['kind'] ?? '');
    $rows = [];
    foreach ($cands as $cd) {
        $sl = sstr($cd['slot'] ?? '');
        if ($sl === '') continue;
        $rows[] = ['slot' => $sl, 'label' => sstr($cd['label'] ?? $sl)];
    }
    return [
        'id' => 'sel|' . ((int)($r['rev'] ?? 0) + 1) . '|' . $mainI,
        'seat' => $seat,
        'source' => 'ability',
        'kind' => 'slot',
        'mode' => 'cell',
        'candidates' => $rows,
        'count' => 1,
        'prompt' => '能力「' . $name . '」：' . ($kind === 'swap' ? '请选择要交换的角色所在格位' : '请选择要移动到的格位'),
        'raw' => $text,
        'ctx' => [
            'ability' => ['i' => $mainI, 'name' => $name, 'n' => $abIdx],
            'move' => ['i' => $mainI, 'name' => $name, 'kind' => $kind, 'n' => $abIdx],
        ],
        'expiresRev' => (int)($r['rev'] ?? 0) + 1,
    ];
}

/**
 * 选格结算：把主要素移到 pickedSlot（move）或与 pickedSlot 上的己方角色交换（swap）。
 * 此时才付使用代偿（主要素 → 已行动 r=1）并记次数（与规则「目标选定后支付代偿」同序）。
 * 返回 '' = 成功；非空 = 无法执行（调用方回退「需手动处理」）。
 */
function moveAbilityResolve(array &$r, string $seat, int $mainI, string $pickedSlot, string $kind, string $name, int $abIdx): string
{
    if (!in_array($pickedSlot, SLOTS, true)) return '目标格位无效';
    $mk = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
        if ((int)($c['i'] ?? 0) === $mainI) { $mk = $k; break; }
    }
    if ($mk === null) return '主要素不在自己场上';
    $from = sstr($r['zones'][$seat]['field'][$mk]['slot'] ?? '');
    if ($kind === 'swap') {
        $tk = null; $tI = 0;
        foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
            if ($k === $mk) continue;
            if (sstr($c['slot'] ?? '') !== $pickedSlot) continue;
            $l2 = sstr($c['layer'] ?? '');
            if ($l2 === '') $l2 = cardLayer(sstr($c['c'] ?? ''));
            if ($l2 !== 'char') continue;
            $tk = $k; $tI = (int)($c['i'] ?? 0); break;
        }
        if ($tk === null || $tI <= 0) return '目标格位上没有可交换的角色';
        if (charHasForbid($r, $seat, $r['zones'][$seat]['field'][$tk], 'noMove')) return '对方角色不能被移动';
        $r['zones'][$seat]['field'][$mk]['slot'] = $pickedSlot;
        $r['zones'][$seat]['field'][$tk]['slot'] = $from;
        $r['zones'][$seat]['field'][$mk]['r'] = 1;       // 使用代偿：主要素转已行动
        relayItems($r, $seat, $seat, $mainI, 'field', $pickedSlot);
        relayItems($r, $seat, $seat, $tI, 'field', $from);
        addLog($r, $seat, '能力「' . $name . '」：角色 ' . $mainI . ' 与 ' . $tI
            . ' 交换位置（' . $from . ' ↔ ' . $pickedSlot . '）', 'activation');
    } else {
        if (slotCharAnywhere($r['zones'][$seat] ?? [], $pickedSlot) !== null) return '目标格位已被占用';
        $r['zones'][$seat]['field'][$mk]['slot'] = $pickedSlot;
        $r['zones'][$seat]['field'][$mk]['r'] = 1;       // 使用代偿：主要素转已行动
        relayItems($r, $seat, $seat, $mainI, 'field', $pickedSlot);
        addLog($r, $seat, '能力「' . $name . '」：角色 ' . $mainI . ' 从 ' . $from . ' 移动到 ' . $pickedSlot, 'activation');
    }
    if ($abIdx >= 0) abilityMarkUsed($r, $seat, $mainI, $abIdx);
    return '';
}

/* ── S2b-4 / S2b-5 / T-049：宣言型能力的「禁止标记自动结算」白名单 ──────────
   唯一真源：只有下面这两组（イカサマ 3 张 n=3 / 精密射撃 2 张 n=0）。
   **不许泛化到其他卡号、不许写正则** —— 自动结算的每一步都必须是「一眼定死」的，
   认不出的宁可维持原文提示（AGENTS §0）。
   ① イカサマ（CH-4231 / CH-4231A / CH-4231C 印刷同一条，n=3）：
        このキャラと同列のキャラ全ては、ターン終了時まで相手のイベント・特殊能力の対象に指定できない。
        （１ターンに１回まで使用可能）
      → who = selfCol：targets = 同列 4 格（跨座位，见 sameColSlots）里**正面**的角色（含持有者自己），
        flag = noTargetOpp（相手のイベント・特殊能力の対象に指定できない），dur = turn（ターン終了時まで）。
   ② 精密射撃（CH-1071 / CH-1071A 印刷同一条，n=0）：
        相手ターン中に使用する。
        相手キャラ全てはターン終了時までバトル参加キャラに指定できない。（１ゲームに１回まで使用可能）
      → who = oppAll：对手全场角色 noBattle / 至回合结束 / 仅对方回合可用（timing=oppTurn）/ 每局 1 次
        （每局 1 次由既有 abilityGameLimit 判，不在这里重复实现）。
   字段含义：flag = 禁止标记（fb.f）/ dur = 持续时间（fb.d）/ who = 目标范围 /
             timing = 使用时机限制（缺省 = 无限制）。
   n 的含义：lycee_card_abilities() 的该卡能力序号（逐卡不同：イカサマ=3、精密射撃=0）。 */
/* ── T-055 共用助手：战斗中攻击角色被标 noBattle 时中断战斗（defend / battle 阶段）── */
function battleAbortIfNoBattle(array &$r, string $logSeat, string $tgtSeat, int $tgtI): void
{
    $b = battleOf($r);
    if ($b !== null && in_array(sstr($b['ph'] ?? ''), ['defend', 'battle'], true)
        && sstr($b['seat'] ?? '') === $tgtSeat && (int)($b['a'] ?? 0) === $tgtI) {
        $r['battle'] = null;
        addLog($r, $logSeat, '攻击角色已不能指定为战斗参加角色，攻击宣言失败，战斗中断', 'activation');
    }
}

/* ── T-055 共用助手：给源角色实例写入「失能特殊能力」gr 标记（perm / oppTurn）── */
function abilityLoseMark(array &$r, string $seat, int $charI, string $name, string $dur): void
{
    if ($charI <= 0 || $name === '' || !in_array($dur, ['perm', 'oppTurn', 'turn'], true)) return;
    foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
        if ((int)($c['i'] ?? 0) !== $charI) continue;
        $list = (isset($c['gr']) && is_array($c['gr'])) ? $c['gr'] : [];
        foreach ($list as $ex) {
            if (is_array($ex) && sstr($ex['m'] ?? '') === 'lose' && sstr($ex['k'] ?? '') === 'special'
                && sstr($ex['n'] ?? '') === $name && sstr($ex['d'] ?? '') === $dur) {
                return;
            }
        }
        $list[] = ['m' => 'lose', 'k' => 'special', 'n' => $name, 'd' => $dur, 'raw' => ''];
        $r['zones'][$seat]['field'][$k]['gr'] = $list;
        return;
    }
}

/* ── T-055 / T-062：单目标能力 forbid 候选构造（CH-5529 / CH-2880·A / CH-2947·B / CH-0148 / CH-4545·A / CH-0433·B / CH-0070）── */
function abilityForbidCardSelection(array $r, string $seat, array $item, array $ab, string $text, array $fSpec): ?array
{
    $targetMode = sstr($fSpec['target'] ?? '');
    $opp = chainSeat($seat);
    $allowedSlots = null;
    if ($targetMode === 'ownChar') {
        $seats = [$seat];
    } elseif ($targetMode === 'oppChar' || $targetMode === 'oppCharNotUsedDengeki') {
        $seats = [$opp];
    } elseif ($targetMode === 'anyCharMaxDp2' || $targetMode === 'anyChar') {
        $seats = ['1', '2'];
    } elseif ($targetMode === 'selfCol' || $targetMode === 'oppSameCol') {
        $srcI = (int)($ab['i'] ?? 0);
        $srcSlot = '';
        foreach (($r['zones'][$seat]['field'] ?? []) as $fc) {
            if (is_array($fc) && (int)($fc['i'] ?? 0) === $srcI) {
                $srcSlot = sstr($fc['slot'] ?? '');
                break;
            }
        }
        if ($srcSlot === '' || !in_array($srcSlot, SLOTS, true)) return null;
        $allowedSlots = [];
        foreach (sameColSlots($seat, $srcSlot) as $p) {
            $ps = sstr($p['seat'] ?? '');
            $psl = sstr($p['slot'] ?? '');
            if ($targetMode === 'oppSameCol' && $ps !== $opp) continue;
            $allowedSlots[$ps . ':' . $psl] = true;
        }
        $seats = ($targetMode === 'oppSameCol') ? [$opp] : ['1', '2'];
    } else {
        return null;
    }

    $cands = [];
    foreach ($seats as $cs) {
        foreach (($r['zones'][$cs]['field'] ?? []) as $fc) {
            if (!is_array($fc) || empty($fc['f'])) continue;
            $fLay = sstr($fc['layer'] ?? '');
            if ($fLay === '') $fLay = cardLayer(sstr($fc['c'] ?? ''));
            if ($fLay !== 'char') continue;
            if ($allowedSlots !== null && !isset($allowedSlots[$cs . ':' . sstr($fc['slot'] ?? '')])) continue;
            $fcid = sstr($fc['c'] ?? '');
            if ($cs === $opp && charHasForbid($r, $cs, $fc, 'noTargetOpp')) continue;
            if ($targetMode === 'anyCharMaxDp2') {
                $dp = cardStat($fcid, 'dp');
                if ($dp === null || $dp > 2) continue;
            }
            if ($targetMode === 'oppCharNotUsedDengeki') {
                $ne = roomNameEntry($r, $fcid);
                if ($ne !== null && gameEffectDone($r, 'dengeki|' . $seat . '|' . $ne['n'])) continue;
            }
            $cands[] = ['seat' => $cs, 'zone' => 'field', 'i' => (int)($fc['i'] ?? 0), 'c' => $fcid];
        }
    }
    if (!$cands) return null;

    $an = sstr($ab['name'] ?? '');
    $fFlag = sstr($fSpec['flag'] ?? '');
    $fDur = sstr($fSpec['dur'] ?? '');
    $flagTxt = ($fFlag === 'noTargetOpp')
        ? '至回合结束不能成为对方事件/特殊能力的目标'
        : (($fFlag === 'noWakeup')
            ? (forbidDurLabel($fDur) . 'ウェイクアップ不回未行动')
            : '至回合结束不能指定为战斗参加角色');
    return [
        'id' => 'sel|' . ((int)($r['rev'] ?? 0) + 1) . '|' . (int)($item['seq'] ?? 0),
        'seat' => $seat,
        'source' => 'ability',
        'kind' => 'card',
        'candidates' => $cands,
        'count' => 1,
        'prompt' => ($an !== '' ? '能力「' . $an . '」：' : '') . '请选择 1 名角色（' . $flagTxt . '）',
        'raw' => $text,
        'ctx' => [
            'ability' => array_merge($ab, ['seq' => (int)($item['seq'] ?? 0)]),
            'forbidSpec' => $fSpec,
        ],
        'expiresRev' => (int)($r['rev'] ?? 0) + 1,
    ];
}

function abilityForbidSpec(string $cid, int $n): ?array
{
    static $map = [
        'CH-4231'  => [3 => ['flag' => 'noTargetOpp', 'dur' => 'turn', 'who' => 'selfCol']],
        'CH-4231A' => [3 => ['flag' => 'noTargetOpp', 'dur' => 'turn', 'who' => 'selfCol']],
        'CH-4231C' => [3 => ['flag' => 'noTargetOpp', 'dur' => 'turn', 'who' => 'selfCol']],
        'CH-1071'  => [0 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'oppAll', 'timing' => 'oppTurn']],
        'CH-1071A' => [0 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'oppAll', 'timing' => 'oppTurn']],
        'CH-0321'  => [0 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'pickedCol', 'timing' => 'oppTurn', 'selection' => 'col']],
        'CH-0321A' => [0 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'pickedCol', 'timing' => 'oppTurn', 'selection' => 'col']],
        // T-055：单目标能力 forbid 白名单
        'CH-2880'  => [2 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'pickedCard', 'target' => 'anyCharMaxDp2', 'timing' => 'oppTurn', 'selection' => 'card']],
        'CH-2880A' => [2 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'pickedCard', 'target' => 'anyCharMaxDp2', 'timing' => 'oppTurn', 'selection' => 'card']],
        'CH-5529'  => [3 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'pickedCard', 'target' => 'oppCharNotUsedDengeki', 'deckCost' => 1, 'loseAfter' => 'oppTurn', 'selection' => 'card']],
        'CH-2947'  => [2 => ['flag' => 'noTargetOpp', 'dur' => 'turn', 'who' => 'pickedCard', 'target' => 'ownChar', 'noRespond' => true, 'loseAfter' => 'perm', 'selection' => 'card']],
        'CH-2947B' => [2 => ['flag' => 'noTargetOpp', 'dur' => 'turn', 'who' => 'pickedCard', 'target' => 'ownChar', 'noRespond' => true, 'loseAfter' => 'perm', 'selection' => 'card']],
        'CH-2947K' => [2 => ['flag' => 'noTargetOpp', 'dur' => 'turn', 'who' => 'pickedCard', 'target' => 'ownChar', 'noRespond' => true, 'loseAfter' => 'perm', 'selection' => 'card']],
        // T-059：CH-2823（自回合任意角色 noTargetOpp）& CH-1623/B（自身参战中 + 牌库代偿 2 + 对战角色未行动/noBattle/战斗中断）
        'CH-2823'  => [1 => ['flag' => 'noTargetOpp', 'dur' => 'turn', 'who' => 'pickedCard', 'target' => 'anyChar', 'timing' => 'ownTurn', 'selection' => 'card']],
        'CH-1623'  => [2 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'battleOpp', 'timing' => 'inOwnBattle', 'deckCost' => 2, 'untapTarget' => true, 'abortBattle' => true]],
        'CH-1623B' => [2 => ['flag' => 'noBattle', 'dur' => 'turn', 'who' => 'battleOpp', 'timing' => 'inOwnBattle', 'deckCost' => 2, 'untapTarget' => true, 'abortBattle' => true]],
        // T-062：nextWakeup 首批代表角色能力白名单（6 张：4 种效果 + 2 异画）
        'CH-0148'  => [0 => ['flag' => 'noWakeup', 'dur' => 'nextWakeup', 'ws' => 'opp', 'who' => 'pickedCard', 'target' => 'oppChar', 'selection' => 'card']],
        'CH-4545'  => [0 => ['flag' => 'noWakeup', 'dur' => 'nextWakeup', 'ws' => 'targetOwner', 'who' => 'pickedCard', 'target' => 'selfCol', 'timing' => 'ownTurn', 'selection' => 'card']],
        'CH-4545A' => [0 => ['flag' => 'noWakeup', 'dur' => 'nextWakeup', 'ws' => 'targetOwner', 'who' => 'pickedCard', 'target' => 'selfCol', 'timing' => 'ownTurn', 'selection' => 'card']],
        'CH-0433'  => [1 => ['flag' => 'noWakeup', 'dur' => 'nextWakeup', 'ws' => 'opp', 'who' => 'pickedCard', 'target' => 'oppSameCol', 'selection' => 'card']],
        'CH-0433B' => [1 => ['flag' => 'noWakeup', 'dur' => 'nextWakeup', 'ws' => 'opp', 'who' => 'pickedCard', 'target' => 'oppSameCol', 'selection' => 'card']],
        'CH-0070'  => [0 => ['flag' => 'noWakeup', 'dur' => 'nextWakeup', 'ws' => 'opp', 'who' => 'pickedCard', 'target' => 'oppChar', 'selfForbid' => ['flag' => 'noWakeup', 'dur' => 'nextWakeup', 'ws' => 'own'], 'selection' => 'card']],
    ];
    return $map[$cid][$n] ?? null;
}

/**
 * 使用时机白名单（S2b-5 / T-059）：
 *   · oppTurn     ：只能在对方的回合宣言
 *   · ownTurn     ：只能在自己的回合宣言
 *   · inOwnBattle ：只能在该角色参加的战斗中宣言
 * 白名单外一律放行（返回 ''），少拦不误拦。
 */
function abilityTimingError(array $r, string $seat, int $charI, string $cid, int $n): string
{
    $sp = abilityForbidSpec($cid, $n);
    if (!is_array($sp)) return '';
    $tm = sstr($sp['timing'] ?? '');
    if ($tm === 'oppTurn' && sstr($r['turn']['tp'] ?? '') === $seat)
        return '这条能力只能在对方的回合使用';
    if ($tm === 'ownTurn' && sstr($r['turn']['tp'] ?? '') !== $seat)
        return '这条能力只能在自己的回合使用';
    if ($tm === 'inOwnBattle') {
        $b = battleOf($r);
        if ($b === null || ((int)($b['a'] ?? 0) !== $charI && (int)($b['d'] ?? 0) !== $charI))
            return '这条能力只能在这个角色参加的战斗中使用';
    }
    return '';
}
function abilityOppTurnOnly(array $r, string $seat, string $cid, int $n): bool
{
    $sp = abilityForbidSpec($cid, $n);
    if (!is_array($sp) || sstr($sp['timing'] ?? '') !== 'oppTurn') return true;
    // 当前回合玩家（turn.tp）= 自己 ⇒ 现在不是「对方的回合」
    return sstr($r['turn']['tp'] ?? '') !== $seat;
}

/**
 * 白名单能力的**目标枚举**（S2b-4 / S2b-5）。$srcCard = 该能力的持有角色实例（调用方从
 * $r['zones'][$seat]['field'] 用 $ab['i'] 找到后传进来）。
 * 目标范围由 spec['who'] 决定（缺省 selfCol = T-044 原行为，一字不动）：
 *   · selfCol：取源卡 slot → sameColSlots() 拿同列 4 格 → 每格找「角色层 + 正面」的卡。
 *       含自己（原文「このキャラと同列のキャラ全て」）、跨座位。
 *   · oppAll ：对手座位 field 上**全部**「角色层 + 正面」的卡（不含自己座位）。
 *       精密射撃「相手キャラ全ては…バトル参加キャラに指定できない」。
 *   · 未知 who → []（不猜，绝不把范围随手放大到全场）
 * 两条支路共同的纪律：
 *   · 盖伏卡不产出（与 contSelectTargets 同纪律：往盖伏卡写 fb 会变成对手看不见的标记）
 *   · 按 seat:i 去重；找不到源卡 / slot 非法 → []（不猜）
 * @return array<int,array{seat:string,i:int}>
 */
function abilityForbidTargets(array $r, string $seat, array $srcCard, array $spec): array
{
    // spec 只做防御性校验：未知 flag / dur 一律不产出，绝不往卡上写非法标记
    if (!in_array(sstr($spec['flag'] ?? ''), ['noBattle', 'noTargetOpp', 'noWakeup', 'noMove'], true)) return [];
    if (!in_array(sstr($spec['dur'] ?? ''), ['turn', 'perm'], true)) return [];
    $who = sstr($spec['who'] ?? 'selfCol');

    // ── 对手全场（S2b-5）：不做 slot 判定（与源卡在哪一格无关）──
    if ($who === 'oppAll') {
        $opp = chainSeat($seat);
        $seen = [];
        $out = [];
        foreach (($r['zones'][$opp]['field'] ?? []) as $c) {
            if (!is_array($c)) continue;
            $lay = sstr($c['layer'] ?? '');
            if ($lay === '') $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;                 // 「キャラ」只给角色
            if (empty($c['f'])) continue;                  // 盖伏卡不产出
            $i = (int)($c['i'] ?? 0);
            if ($i <= 0) continue;
            $k = $opp . ':' . $i;
            if (isset($seen[$k])) continue;
            $seen[$k] = true;
            $out[] = ['seat' => $opp, 'i' => $i];
        }
        return $out;
    }
    if ($who !== 'selfCol') return [];

    $slot = sstr($srcCard['slot'] ?? '');
    if ($slot === '') return [];

    $seen = [];
    $out = [];
    foreach (sameColSlots($seat, $slot) as $p) {
        $s = sstr($p['seat'] ?? '');
        $sl = sstr($p['slot'] ?? '');
        foreach (($r['zones'][$s]['field'] ?? []) as $c) {
            if (!is_array($c)) continue;
            if (sstr($c['slot'] ?? '') !== $sl) continue;
            $lay = sstr($c['layer'] ?? '');
            if ($lay === '') $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') continue;                 // 「キャラ」只给角色
            if (empty($c['f'])) continue;                  // 盖伏卡不产出
            $i = (int)($c['i'] ?? 0);
            if ($i <= 0) continue;
            $k = $s . ':' . $i;
            if (isset($seen[$k])) continue;
            $seen[$k] = true;
            $out[] = ['seat' => $s, 'i' => $i];
        }
    }
    return $out;
}

// 「１ゲームに N 回まで使用可能」→ N；没有该措辞返回 0（= 不限次）。
// 与 abilityTurnLimit 同风格：只认这一种措辞，其他写法宁可当不限次（少报不误拦）。
function abilityGameLimit(string $text): int
{
    if (preg_match('/１ゲームに([０-９0-9]+)回まで使用可能/u', $text, $m)) {
        $n = str_replace(
            ['０', '１', '２', '３', '４', '５', '６', '７', '８', '９'],
            ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
            $m[1]
        );
        return ctype_digit($n) ? (int)$n : 0;
    }
    return 0;
}

function gameUseKey(string $kind, string $seat, int $i, int $n): string {
    return $kind . '|' . $seat . '|' . $i . '|' . $n;
}

// 读取某 (座位, 卡实例, 能力序号) 在指定子表的计数。
function gameUseCount(array $r, string $kind, string $seat, int $i, int $n): int
{
    if (!in_array($kind, ['declare', 'stack'], true)) return 0;
    return (int)(($r['gameUse'][$kind][gameUseKey($kind, $seat, $i, $n)] ?? 0));
}

// 加算一次（只在预检通过 / 效果实际处理后调用，被拒的操作绝不计数）。
function gameUseBump(array &$r, string $kind, string $seat, int $i, int $n): void
{
    if (!in_array($kind, ['declare', 'stack'], true)) return;
    ensureGameUse($r);
    $k = gameUseKey($kind, $seat, $i, $n);
    $r['gameUse'][$kind][$k] = (int)($r['gameUse'][$kind][$k] ?? 0) + 1;
}

// effect 子表：「同じ効果はgame中2回以上選べない」——返回 true=已处理过（应跳过）。
function gameEffectDone(array $r, string $effectKey): bool
{
    return !empty($r['gameUse']['effect'][$effectKey]);
}
function gameEffectMark(array &$r, string $effectKey): void
{
    ensureGameUse($r);
    $r['gameUse']['effect'][$effectKey] = true;
}

/* --- stack（累加）白名单：回合开始时按玩家累加、整局不归零的能力值修正 ---
   与 continuousDecl 同风格的手工白名单：只收「自ターン開始時に Ap/Dp+N，且回合结束不消失」的
   少数卡。⚠️ 必须是「不消失」——会消失的回合修正（AR-0003 等没有该声明）走时限容器，不进这里。 */
function gameStackDecl(string $cid): array
{
    static $map = [
        // IT-0278 集中力：「自ターン開始時、このキャラにＡＰ＋１・ＤＰ＋１する。この能力値修正はターン終了時に失われない」
        'IT-0278' => ['ap' => 1, 'dp' => 1],
    ];
    return $map[$cid] ?? [];
}

/** 回合开始时累加 stack：扫自己座位 field 上装着的白名单 IT（item 层，host 指向角色），
 *  对每个实例 stack+1（按 IT 实例 id 计，不按宿主——同一宿主换道具实例是不同来源）。
 *  只对「自ターン」的座位（TP）调用；整局累加不归零。返回累加条数。 */
function turnStartGameStack(array &$r, string $seat): int
{
    $n = 0;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
        if (!is_array($c)) continue;
        $lay = sstr($c['layer'] ?? '');
        if ($lay === '') $lay = cardLayer(sstr($c['c'] ?? ''));
        if ($lay !== 'item') continue;
        if (empty($c['f'])) continue;                      // 盖伏不累加（不猜）
        if ((int)($c['host'] ?? 0) <= 0) continue;          // 没装到角色上：不累加
        if (gameStackDecl(sstr($c['c'] ?? '')) === []) continue;
        gameUseBump($r, 'stack', $seat, (int)$c['i'], 0);
        $n++;
    }
    if ($n > 0) addLog($r, $seat, '集中力等累加 ' . $n . ' 条（整局累计，回合结束不消失）', 'trigger');
    return $n;
}

/** stack 派生重算：把 gameUse.stack 的累加次数 × 白名单增量，加到 IT 的宿主角色上。
 *  纯读当前 $r（不写、不回写），宿主/IT 不在场即不产出（离场即消失），与 recomputeContinuous 同构。
 *  输出形状 $out[$seat][$hostI][$key] = 增量，供 battleStat 叠加。 */
function recomputeStack(array $r): array
{
    $out = [];
    foreach (['1', '2'] as $seat) {
        foreach (($r['zones'][$seat]['field'] ?? []) as $it) {
            if (!is_array($it)) continue;
            $lay = sstr($it['layer'] ?? '');
            if ($lay === '') $lay = cardLayer(sstr($it['c'] ?? ''));
            if ($lay !== 'item') continue;
            $hid = (int)($it['host'] ?? 0);
            if ($hid <= 0) continue;
            // 宿主必须现在还在自己 field 上（离场即消失）
            $hostAlive = false;
            foreach (($r['zones'][$seat]['field'] ?? []) as $h) {
                if (is_array($h) && (int)($h['i'] ?? 0) === $hid) { $hostAlive = true; break; }
            }
            if (!$hostAlive) continue;
            $decl = gameStackDecl(sstr($it['c'] ?? ''));
            if ($decl === []) continue;
            $times = gameUseCount($r, 'stack', $seat, (int)($it['i'] ?? 0), 0);
            if ($times <= 0) continue;
            foreach ($decl as $key => $per) {
                if (!in_array($key, ['ap', 'dp', 'sp'], true)) continue;
                if (!isset($out[$seat][$hid]) || !is_array($out[$seat][$hid])) $out[$seat][$hid] = [];
                $out[$seat][$hid][$key] = ($out[$seat][$hid][$key] ?? 0) + (int)$per * $times;
            }
        }
    }
    return $out;
}

// 记一次使用（只在**预检通过之后**调用，被拒的操作绝不能加算）。
function abilityMarkUsed(array &$r, string $seat, int $i, int $n): void
{
    $no = (int)($r['turn']['no'] ?? 1);
    $k  = $no . '|' . $seat . '|' . $i . '|' . $n;
    if (!isset($r['abilityUse']) || !is_array($r['abilityUse'])) $r['abilityUse'] = [];
    $r['abilityUse'][$k] = (int)($r['abilityUse'][$k] ?? 0) + 1;
}

// 能力宣言成功后同时记回合级 + 对局级次数。只有卡面写「１ゲームに N 回まで」才加 declare 子表；
// 与回合级 abilityMarkUsed 成对调用，避免只加一处导致两个上限口径不一致。
function abilityMarkBoth(array &$r, string $seat, array $hit): void
{
    $i = (int)($hit['i'] ?? 0);
    $n = (int)($hit['n'] ?? 0);
    abilityMarkUsed($r, $seat, $i, $n);
    if (abilityGameLimit(sstr($hit['text'] ?? '')) > 0)
        gameUseBump($r, 'declare', $seat, $i, $n);
}

// 解析请求里的 ability 字段。返回 null = 这个 op 没带能力字段（老路径，一字不动）。
// 返回 ['err'=>...] = 带了但形状不合法：**直接拒绝**，绝不静默退回「从手牌选卡」那条路 ——
// 那样玩家点的是一次能力宣言，服务端却当成别的东西处理，比拒绝更难查。
function chainAbilityArg(array $op): ?array {
    if (!array_key_exists('ability', $op)) return null;
    $a = $op['ability'];
    if (!is_array($a)) return ['err' => '能力对应要指定「自己场上哪条角色的第几条能力」'];
    $i = $a['i'] ?? null;
    $n = $a['n'] ?? null;
    if (!is_scalar($i) || (int)$i <= 0) return ['err' => '能力对应要指定自己场上的角色'];
    if (!is_scalar($n) || (int)$n < 0) return ['err' => '能力对应要指定能力序号'];
    $src = sstr($a['src'] ?? 'printed');
    if ($src === '') $src = 'printed';
    if (!in_array($src, ['printed', 'item'], true)) return ['err' => '能力来源 src 只支持 printed 或 item'];
    $srcI = 0;
    if ($src === 'item') {
        $rawSrcI = $a['srcI'] ?? null;
        if (!is_scalar($rawSrcI) || (int)$rawSrcI <= 0) return ['err' => '道具授予能力必须指定道具实例 srcI'];
        $srcI = (int)$rawSrcI;
    }
    return ['i' => (int)$i, 'n' => (int)$n, 'src' => $src, 'srcI' => $srcI];
}
// 把一个 (角色实例 id, 能力序号 [, src, srcI]) 落到能力条目上。**只读**，不做任何状态变更（预检与执行两处共用）。
// 返回 ['ok'=>true, 'i','n','cid','name','text'] 或 ['ok'=>false,'msg'=>拒绝原因]。
// 四条判据，一条都不能省：
//   ① 角色必须在自己座位的 field 上（不是手牌 / 墓地 / 对方场地）；
//   ② 它必须是角色层（道具 / 场地没有「能力」这回事）；
//   ③ 能力序号必须在条目范围内（越界 = 拒绝，绝不夹到 0 或最后一条）；
//   ④ 该条能力必须 declarable===true（没有使用代偿的能力不是「使用型」，不能宣言）。
// G1（T-051）：$src='item' 时校验绑定道具 $srcI ∈ itemGrantAbilitySpec()（读时派生，不落盘 gr[]）。
function chainAbilityEntry(array $r, string $seat, int $i, int $n, string $src = 'printed', int $srcI = 0): array {
    $card = null;
    foreach (($r['zones'][$seat]['field'] ?? []) as $c)
        if ((int)($c['i'] ?? 0) === $i) { $card = $c; break; }
    if ($card === null) return ['ok' => false, 'msg' => '能力只能由自己场上的角色使用'];
    $lay = sstr($card['layer'] ?? '');
    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($card['c'] ?? ''));
    if ($lay !== 'char') return ['ok' => false, 'msg' => '只有场上的角色可以使用能力'];
    $cid = sstr($card['c'] ?? '');

    if ($src === 'item') {
        $itemCard = null;
        foreach (($r['zones'][$seat]['field'] ?? []) as $fc) {
            if ((int)($fc['i'] ?? 0) === $srcI) { $itemCard = $fc; break; }
        }
        if ($itemCard === null) return ['ok' => false, 'msg' => '指定的道具不在自己场上'];
        $iLay = sstr($itemCard['layer'] ?? '');
        if (!in_array($iLay, ['char', 'area', 'item', 'other'], true)) $iLay = cardLayer(sstr($itemCard['c'] ?? ''));
        if ($iLay !== 'item' || (int)($itemCard['host'] ?? 0) !== $i)
            return ['ok' => false, 'msg' => '指定的道具没有装备在该角色上'];
        $itemCid = sstr($itemCard['c'] ?? '');
        $gSpec = itemGrantAbilitySpec($itemCid);
        if ($gSpec === null) return ['ok' => false, 'msg' => '该道具当前没有已接入的授予能力'];
        if ($n !== 0) return ['ok' => false, 'msg' => '该道具授予的能力序号越界'];
        if (sstr($gSpec['timing'] ?? '') === 'ownTurn' && sstr($r['turn']['tp'] ?? '') !== $seat)
            return ['ok' => false, 'msg' => '这条能力只能在自己的回合使用'];
        $cost = (isset($gSpec['cost']) && is_array($gSpec['cost'])) ? $gSpec['cost'] : [];
        return [
            'ok' => true, 'i' => $i, 'n' => 0, 'cid' => $cid,
            'src' => 'item', 'srcI' => $srcI, 'itemCid' => $itemCid,
            'action' => sstr($gSpec['action'] ?? ''),
            'cost' => $cost,
            'name' => sstr($gSpec['name'] ?? ''),
            'text' => sstr($gSpec['text'] ?? ''),
            'limit' => 0, 'used' => 0,
        ];
    }

    $list = lycee_card_abilities($cid);
    if ($n < 0 || $n >= count($list)) return ['ok' => false, 'msg' => '这张角色没有这条能力（能力序号越界）'];
    $e = $list[$n];
    if (!is_array($e) || ($e['declarable'] ?? false) !== true)
        return ['ok' => false, 'msg' => '这条能力无法宣言：卡面没有解析到使用代偿，不能确认它的使用条件'];

    // ⑤ [T] 要求角色未行动（规则 1289-1290 / 1293）：已行动的角色不能作为 [T] 的支付对象。
    //    `r=1` 是本项目的「已行动」标记（AGENTS §5 第 5 条：行动済み 在 field 上，不离场）。
    $cost = (isset($e['cost']) && is_array($e['cost'])) ? $e['cost'] : [];
    if (in_array('T', $cost, true) && (int)($card['r'] ?? 0) === 1)
        return ['ok' => false, 'msg' => '这个角色已行动，不能支付 [T]：请先唤醒它'];

    // ⑥ 次数上限（规则 1143-1144 / 1949）：在主要素指定时判定。
    //    只认「１ターンに N 回まで使用可能」这一种措辞；认不出就当不限次（少报，不误拦）。
    $limit = abilityTurnLimit(sstr($e['text'] ?? ''));
    if ($limit > 0) {
        $used = abilityUsedCount($r, $seat, $i, $n);
        if ($used >= $limit)
            return ['ok' => false, 'msg' => '这条能力本回合已经用过 ' . $used . ' 次（上限 ' . $limit . ' 次）'];
    }

    // ⑦ 对局级宣言次数（Master 2026-12-16）：「１ゲームに N 回まで使用可能」——
    //    按 (座位, 卡实例, 能力序号) 整局计数，与回合级 ⑥ 互不干扰（一张能力可同时有两种限制）。
    //    ⚠️ 这是「宣言次数」语义（declare 子表）；「同じ効果はgame中2回以上選べない」是另一套
    //       effect 子表，由效果解决层处理，不能在预检这里混判（Master 明确要求分开）。
    $etext = sstr($e['text'] ?? '');
    $gLimit = abilityGameLimit($etext);
    if ($gLimit > 0) {
        $gUsed = gameUseCount($r, 'declare', $seat, $i, $n);
        if ($gUsed >= $gLimit)
            return ['ok' => false, 'msg' => '这条能力本局已经用过 ' . $gUsed . ' 次（上限 ' . $gLimit . ' 次）'];
    }

    // T-055：检查印刷特殊能力是否已被 gr[] 标记失能（lose special / allSpecial）
    $abName0 = sstr($e['name'] ?? '');
    foreach (($card['gr'] ?? []) as $g) {
        if (!is_array($g) || sstr($g['m'] ?? '') !== 'lose') continue;
        $gk = sstr($g['k'] ?? '');
        if ($gk === 'allSpecial' || ($gk === 'special' && sstr($g['n'] ?? '') === $abName0 && $abName0 !== '')) {
            return ['ok' => false, 'msg' => '这条特殊能力当前已失能，无法使用'];
        }
    }

    // ⑧ 使用时机（S2b-5 / T-059）：oppTurn / ownTurn / inOwnBattle，判据只认 abilityForbidSpec.timing
    $tmErr = abilityTimingError($r, $seat, $i, $cid, $n);
    if ($tmErr !== '')
        return ['ok' => false, 'msg' => $tmErr];

    // ⑨ 青文字牌库代偿检查（T-055：CH-5529「電撃」需破弃自己牌库顶 1 张）
    $fSpecE = abilityForbidSpec($cid, $n);
    $deckCostE = (is_array($fSpecE)) ? (int)($fSpecE['deckCost'] ?? 0) : 0;
    if ($deckCostE > 0 && count($r['zones'][$seat]['deck'] ?? []) < $deckCostE)
        return ['ok' => false, 'msg' => '牌库剩余不足 ' . $deckCostE . ' 张，无法支付能力使用代偿'];

    return ['ok' => true, 'i' => $i, 'n' => $n, 'cid' => $cid,
            // cost 一并回传：原子支付（tapIds）要判「这条能力是否要求 [T]」，
            // 判据只能来自 abilities.php 的解析结果，绝不在调用点重新解析 eff。
            'cost' => (isset($e['cost']) && is_array($e['cost'])) ? $e['cost'] : [],
            'name' => sstr($e['name'] ?? ''), 'text' => sstr($e['text'] ?? ''),
            'limit' => $limit, 'used' => $limit > 0 ? abilityUsedCount($r, $seat, $i, $n) : 0,
            'deckCost' => $deckCostE];
}
// 能力对应的 chain item。形状与「有卡的宣言」保持一致，只是**卡字段全部为空**：
//   i=0 / card='' / cards=[] / dst=null（卡不移动，所以没有落点）
//   layer='other'：与 declare 的能力宣言同一取值，避免「无卡条目」被当成角色条目（道具挂载会按 layer='char' 找宿主）
//   needsCost=false / paid=true：能力的**使用代偿**无法自动验证（[T]/属性代偿要真付），
//   所以不接 payCost 这条路；结算阶段一步都不执行，代偿与效果一起交给玩家手动处理（见 resolve 分支）
//   ability={i,n,name,text,cid}：resolve 阶段照它把能力原文提示给玩家（没有卡号可回读）
function chainAbilityItem(string $seat, int $seq, array $hit): array {
    $ab = ['i' => (int)$hit['i'], 'n' => (int)$hit['n'],
           'cid' => sstr($hit['cid'] ?? ''), 'name' => sstr($hit['name'] ?? ''),
           'text' => sstr($hit['text'] ?? '')];
    if (sstr($hit['src'] ?? '') === 'item') {
        $ab['src'] = 'item';
        $ab['srcI'] = (int)($hit['srcI'] ?? 0);
        $ab['itemCid'] = sstr($hit['itemCid'] ?? '');
        $ab['action'] = sstr($hit['action'] ?? '');
    }
    return ['seq' => $seq, 'seat' => $seat, 'i' => 0, 'cards' => [], 'card' => '',
            'layer' => 'other', 'dst' => null, 'needsCost' => false, 'paid' => true,
            'ability' => $ab,
            'ast' => ['type' => 'unknown', 'raw' => '能力宣言（没有卡：效果与使用代偿都请手动处理）']];
}
// 一次宣言要处理的卡：现在恒为 1 张（预检已拒 ids.length>1）；数组形状保留给调用方。
// 返回 null = 有任何一张不在自己手牌（调用方按双保险直接放弃），否则 [['card'=>手牌原文,'layer'=>层], ...]。
// 空 ids → []（能力宣言：没有卡要送）。
function chainCollect(array $r, string $seat, array $ids): ?array {
    $out = [];
    foreach ($ids as $one) {
        if (!is_scalar($one) || (int)$one <= 0) return null;
        $c = chainInHand($r, $seat, (int)$one);
        if ($c === null) return null;
        $lay = sstr($c['layer'] ?? '');
        if (!in_array($lay, ['char', 'item', 'area', 'other'], true)) $lay = cardLayer(sstr($c['c'] ?? ''));
        $out[] = ['card' => $c, 'layer' => $lay];
    }
    return $out;
}
/* 一次宣言 = 一张卡（规则 0810 / 0814）：角色登场与道具装备是**两个行动**。
   「角色 + 道具同批登场」不是通用规则 —— 只有卡面明确写出这种异能时才可能成立，
   卡池目前没有任何一张卡给出这个许可（web/cards.json 全量核对过），所以默认一律拒绝。
   declare / respond 两条分支共用这一份判据，避免一边放过去、另一边又拒绝。 */
function chainBatchCheck(array $r, string $seat, array $ids, ?array $ch, string $verb): string {
    if (count($ids) <= 1) return '';
    return '一次宣言只能指定一张卡：角色与道具不是同时登场，先把角色结算落场，再单独宣言道具装备';
}
// 把一次宣言涉及的卡从手牌搬进宣言区（同一条 dq）。返回写进 chain.items[].cards 的元数据。
// ⚠️ 只写一条 dq：前端按 dq 分组时它是一条宣言；cards[] 保留数组形状（现在恒为一张）。
function chainPullDecl(array &$r, string $seat, array $got, int $seq): array {
    $meta = [];
    foreach ($got as $g) {
        $c = removeCard($r, $seat, 'hand', (int)($g['card']['i'] ?? 0));
        if ($c === null) continue;          // 预检已确认在手牌；这里只防同一请求内的竞态
        unset($c['g'], $c['ref'], $c['pd']);
        $c['dq'] = $seq;
        $c['f'] = true;                     // 宣言区是公开区：盖着的手牌进来要翻开（与 declCost 一致）
        $r['zones'][$seat]['decl'][] = $c;
        $meta[] = ['i' => (int)($c['i'] ?? 0), 'c' => sstr($c['c'] ?? ''), 'dq' => $seq];
    }
    return $meta;
}
// 按 layer 算出**结算落点** dst（docs/28 §3.1）。返回 null 只有一种含义：**给定了但判定不合法**
// （道具的 host 不是自己场上那张角色）。「没给 slot/host」不算不合法 —— 那属于
// 「落点不确定」，按 AGENTS §0 的边界**一律不猜**：dst 里留 null，结算时卡留在宣言区，日志提示玩家手动登场。
// 卡的实际位置是 zones[seat].decl（dq=seq）；dst 只描述「结算时送去哪」，不重复存卡。
//   other（EV）      → trash
//   char / area      → field + slot（null = 未指定，结算时留在宣言区）
//   item             → field + host（host 是**自己场上已存在的角色实例 id**，规则 0814；null = 未指定）
//   能力宣言（无卡） → null（卡不动）
function chainDst(array $r, string $seat, string $layer, array $op): ?array {
    if ($layer === 'other') return ['zone' => 'trash'];
    if ($layer === 'char' || $layer === 'area') {
        $slot = strtoupper(trim(sstr($op['slot'] ?? '')));
        // 不传 slot 就不补默认格：自动挑一格 = 替玩家决定了「登场到哪」，那是一步实打实的状态变更。
        return ['zone' => 'field', 'slot' => in_array($slot, SLOTS, true) ? $slot : null];
    }
    if ($layer === 'item') {
        $hs = (int)($op['host'] ?? 0);
        if ($hs <= 0) return ['zone' => 'field', 'host' => null];   // 没指定承载角色：不猜
        // 规则 0814 的目标条件：自己场上已存在、且未装备道具的角色。
        // 绝不指「还在宣言区里的角色宣言」—— 那是把两个行动揉成一个，Master 已明确驳回。
        foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
            if ((int)($c['i'] ?? 0) !== $hs) continue;
            $lay = sstr($c['layer'] ?? '');
            if (!in_array($lay, ['char', 'item', 'area', 'other'], true)) $lay = cardLayer(sstr($c['c'] ?? ''));
            if ($lay !== 'char') return null;
            $slot = sstr($c['slot'] ?? '');
            return ['zone' => 'field', 'host' => $hs, 'slot' => in_array($slot, SLOTS, true) ? $slot : null];
        }
        return null;
    }
    return null;
}
/* ── T-053 / T-055：事件卡自动结算白名单（EV-0583「寝言」/ EV-0760「雨宿り」）──
   只收「逐张核对为：明确目标 + 既有 forbid 标记 + 明确结算去向」的事件卡；
   白名单外一律返回 null（仍走原有 applyEffect / 提示原文）。 */
function eventResolveSpec(string $cid): ?array
{
    static $map = [
        'EV-0583' => [
            'name'   => '寝言',
            'dst'    => 'exile',     // 使用後、ゴミ箱に置かれず、ゲームから取り除かれる
            'flag'   => 'noBattle',
            'dur'    => 'turn',
            'target' => 'anyChar',   // 双方场上正面角色 1 体（排除对方 noTargetOpp）
        ],
        'EV-0760' => [
            'name'      => '雨宿り',
            'dst'       => 'trash',
            'flag'      => 'noBattle',
            'dur'       => 'turn',
            'target'    => 'oppTrashCharExileSameName', // 除外对手墓地角色 1 张 + 同名角色本回合 noBattle
            'turnLimit' => 1,
        ],
        // T-062：nextWakeup 首批代表事件卡
        'EV-0036' => [
            'name'   => '安眠',
            'dst'    => 'trash',
            'flag'   => 'noWakeup',
            'dur'    => 'nextWakeup',
            'ws'     => 'opp',
            'target' => 'oppChar',
        ],
        'EV-0322' => [
            'name'   => 'ガンド',
            'dst'    => 'trash',
            'flag'   => 'noWakeup',
            'dur'    => 'nextWakeup',
            'ws'     => 'opp',
            'target' => 'oppCol',
        ],
    ];
    return $map[$cid] ?? null;
}

// 把一张真卡从宣言区按 dst 送出去（docs/28 §3.2 resolve 第①步），返回一句给日志用的落点描述。
// ⚠️ 必须**先送卡再执行效果**：反过来的话「登场后触发」这类效果会对着还没上场的目标算。
// $items 是结算时的链快照（只读）；dst.host 现在直接就是场上角色的实例 id，不再翻 seq。
function chainSendCard(array &$r, string $seat, array $item, array $items): string {
    $cid = (int)($item['i'] ?? 0);
    if ($cid <= 0) return '';                            // 能力宣言：没有卡要送
    // 从自己座位的宣言区取出这张真卡（幻影 g=1 不是卡本体，一律不认）
    $k = null;
    foreach (($r['zones'][$seat]['decl'] ?? []) as $idx => $c)
        if ((int)($c['i'] ?? 0) === $cid && !isset($c['g'])) { $k = $idx; break; }
    if ($k === null) return '卡 ' . $cid . ' 已不在宣言区，跳过送卡';
    $card = $r['zones'][$seat]['decl'][$k];
    $dst = (isset($item['dst']) && is_array($item['dst'])) ? $item['dst'] : null;
    if ($dst === null) return '';                        // dst:null → 卡不动（能力宣言本来就没卡）
    $dz = sstr($dst['zone'] ?? '');

    if ($dz !== 'field') {                               // trash（例外句白名单可重定向为 exile）
        array_splice($r['zones'][$seat]['decl'], $k, 1);
        unset($card['dq'], $card['pd'], $card['g'], $card['ref']);
        $evSpec = (sstr($item['layer'] ?? '') === 'other') ? eventResolveSpec(sstr($card['c'] ?? '')) : null;
        if ($evSpec !== null && sstr($evSpec['dst'] ?? '') === 'exile') {
            $card['f'] = true; $card['r'] = 0;
            $r['zones'][$seat]['exile'][] = $card;
            return '卡 ' . $cid . ' → 除外（使用后除外）';
        }
        trashCard($r, $seat, $card);
        return '卡 ' . $cid . ' → 墓地';
    }
    // ⚠️ 落点不确定时**一律不许猜**（AGENTS §0）：没给 slot/host 就留在宣言区，只写提示。
    // 自动挑一格 = 替玩家决定了「登场到哪」，那是一步实打实的状态变更，且不可撤销地改变了站位。
    $slot = strtoupper(trim(sstr($dst['slot'] ?? '')));
    $hostSeq = (int)($dst['host'] ?? 0);
    if ($hostSeq <= 0 && !in_array($slot, SLOTS, true)) {
        return '卡 ' . $cid . ' 留在宣言区（未指定格位，请手动登场到指定格）';
    }
    // 道具：dst.host 就是**宣言时指定的场上角色实例 id**（规则 0814）。
    // 结算这一拍必须复查角色还在自己场上 —— 玩家可能在这期间用别的操作把它搬走了；
    // 找不到就留在宣言区，绝不猜一个新宿主。
    $hostId = 0;
    if ($hostSeq > 0) {
        foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
            if ((int)($c['i'] ?? 0) !== $hostSeq) continue;
            $hl = sstr($c['layer'] ?? '');
            if (!in_array($hl, ['char', 'item', 'area', 'other'], true)) $hl = cardLayer(sstr($c['c'] ?? ''));
            if ($hl !== 'char') continue;
            $hostId = $hostSeq;
            if (!in_array($slot, SLOTS, true)) $slot = sstr($c['slot'] ?? '');
            break;
        }
        if ($hostId === 0) return '卡 ' . $cid . ' 留在宣言区（承载角色不在场，请手动装备）';
    }
    $layer = sstr($item['layer'] ?? '');
    if (!in_array($layer, ['char', 'area', 'item', 'other'], true)) $layer = cardLayer(sstr($card['c'] ?? ''));

    // P0-b 登场制限（docs/32 §2.4 的尾巴）：resolve 这一拍就是「被宣言送出的角色真的登场」。
    // 生效条件与 move 那条**同一份判据**（都走 fieldPlacement，不另写一套）：layer=char、
    // 目标是自己的场地格（$seat 恒为宣言者自己的座位）、且 dst 明确指了六格之一。
    // 缺记录 / 格式非法 / 数据读不到 → posLimitSlots 返回 null → 放行（软辅助纪律）。
    // 非法时**不破棄**：卡留在宣言区 + 回一句给日志，玩家换一个合法格位再结算即可。
    // 这与「一格两张角色 → 破弃」不冲突：那是摆放冲突，这是合法性条件，把玩家的卡烧掉是过度惩罚。
    // 为什么判在 array_splice 之前：拒绝的契约是「不改任何状态」，卡一旦出了宣言区就得再塞回去。
    $pre = fieldPlacement($r, $seat, $layer, $slot, $cid, $hostId, sstr($card['c'] ?? ''), true);
    if (($pre['deny'] ?? '') !== '') {
        return '卡 ' . $cid . ' 留在宣言区（' . $pre['deny'] . '，请换一个合法的格位）';
    }
    array_splice($r['zones'][$seat]['decl'], $k, 1);
    unset($card['dq'], $card['pd'], $card['g'], $card['ref']);
    $v = $pre;
    if ($v['trash'] !== '') {                            // 「已有角色 / 6 格已满 / 无宿主」一律破棄而非拒绝（沿用 move 的口径）
        trashCard($r, $seat, $card);
        if ($layer === 'char') triggerOnDeclFail($r, $seat, $card, 'immediate');
        return '卡 ' . $cid . ' 破弃（' . $v['trash'] . '）';
    }
    $card['slot'] = $v['slot'];
    $card['layer'] = $layer;
    $card['f'] = true; $card['r'] = 0;                   // 落到场上：正面、未行动（与 move 一致）
    unset($card['fromSlot'], $card['x'], $card['y']);
    // 登場ターン制限：resolve 这一拍就是「被宣言送出的角色真的登场」（来源恒为宣言区）
    markJustPlayed($card, $layer, 'decl', 'field');
    if ($v['host'] > 0) $card['host'] = (int)$v['host'];
    // 常時型声明：此刻 host/slot 已由上面的预检与赋值确定，只加 cont，不改宿主/格位/原始 ap-dp-sp。
    // 纯派生重算每次扫 field，卡离场自然失效，这里无需任何删除逻辑。
    $cont = continuousDecl(sstr($card['c'] ?? ''));
    if ($cont) $card['cont'] = $cont;
    $r['zones'][$seat]['field'][] = $card;
    if ($layer === 'char') triggerOnEnter($r, $seat, $card, 'immediate');
    elseif ($layer === 'item' && (int)($v['host'] ?? 0) > 0) {
        // P7i：任意名「このアイテムを装備したとき」能力（宣言装备路径）。
        $nArb = triggerRegisterArbitrary($r, 'equip', $seat, $card, ['このアイテムを装備したとき'], 'immediate');
        if ($nArb > 0) triggerResolveAll($r, $seat, 'immediate');
    }
    return '卡 ' . $cid . ' → 格 ' . $v['slot'] . ($v['host'] > 0 ? '（装到卡 ' . $v['host'] . '）' : '');
}
// 同一条连锁的**费用卡**（dq=seq、带 pd、不是幻影）在结算后进墓地。
// 与 declPay 的语义对齐：费用付了就不退（规则 1168），但卡必须离开宣言区 ——
// 留着不动的效果是「一条已经结算完的宣言，费用卡还挂在 dq 上，永远没人收」。
// ⚠️ $keepIds 是**这条宣言自己的那几张卡**（cards[0..n]）：它们可能因为「落点未指定」而留在宣言区
// （chainSendCard / chainMountItems 没送它们），那种情况下绝不能被当成费用卡清掉 ——
// 一张卡同时是「宣言本体」和「费用」是不可能的。
function chainFlushCost(array &$r, string $seat, int $seq, array $keepIds = []): int {
    $keep = []; $n = 0;
    foreach (($r['zones'][$seat]['decl'] ?? []) as $c) {
        if ((int)($c['dq'] ?? 0) !== $seq || isset($c['g'])
            || in_array((int)($c['i'] ?? 0), $keepIds, true)) {
            $keep[] = $c; continue;
        }
        unset($c['dq'], $c['pd'], $c['g'], $c['ref']);
        trashCard($r, $seat, $c);
        $n++;
    }
    $r['zones'][$seat]['decl'] = $keep;
    return $n;
}
/* ── 原子支付（规则 0603 / 1197）────────────────────────────────────────────
   规则 0603 的宣言手顺是「主要素指定 → 对象指定 → **使用代偿支付** → 宣言成立」，
   NOTES（1164）说 [T] 就在这一刻支付；1197 说「手札からコストとして支払うカードは
   **宣言の処理時**にゴミ箱に置かれています」—— 即费用卡在宣言成立时就已经进墓地，
   不是等结算才进。旧实现把费用卡停在宣言区（pd=1）到 resolve，与原文不符。
   本次：同一次 declare/respond 请求里带 costIds / tapIds → **当场扣掉**；
   旧的两步 payCost 保留为兼容路径（AI/老前端/老房间），但 auto 模式下也改为直接进墓地。
   ──────────────────────────────────────────────────────────────────────────── */
// 自己的链上还有没付清的条目？（用于挡住「先开宣言、不付钱就 pass/继续对应」的漏洞）
function chainOwnUnpaid(?array $ch, string $seat): bool {
    if ($ch === null) return false;
    foreach ($ch['items'] as $it) {
        if (sstr($it['seat'] ?? '') !== $seat) continue;
        if (($it['paid'] ?? null) !== true) return true;
    }
    return false;
}
// 结算窗口的「放弃未付清费用的手牌条目」出口：返回该座位可放弃的条目下标（无则 -1）。
// 只认**手牌卡条目**（有卡号/卡实例、非能力条目 —— 能力条目卡不动、不会把卡押在宣言区）。
// 选哪一条：与结算逆序（1092-1099「最后宣言的先结算」）同一口径 —— 取 seq 最大的那条。
// 为什么需要它：manual 模式保留「先 declare/respond、后 payCost」的两步路径，但一旦手牌付不起
// 费用，条目就永远是 paid!==true；resolve 要求全部 paid、而 pass 原先只在 response 窗口可用
// ⇒ 链会永久卡在 window='resolve'（实测 5TSH rev=28 双方各押一条欠费宣言，谁都没有出口）。
function chainAbandonIndex(array $ch, string $seat): int {
    $hit = -1; $best = -1;
    foreach (($ch['items'] ?? []) as $k => $it) {
        if (!is_array($it)) continue;
        if (sstr($it['seat'] ?? '') !== $seat) continue;
        if (($it['paid'] ?? null) === true) continue;
        if (!empty($it['ability']) && is_array($it['ability'])) continue;
        if (sstr($it['card'] ?? '') === '' && (int)($it['i'] ?? 0) <= 0) continue;
        $s = (int)($it['seq'] ?? 0);
        if ($s > $best) { $best = $s; $hit = $k; }
    }
    return $hit;
}
// 把 costIds（手牌）与 tapIds（场上角色）真正扣掉。返回实际破弃的费用卡张数。
// ⚠️ 只处理**已经通过 chainPrecheck 校验**的 id；这里再查一次是为了避开同一请求内的竞态
//    （前面几条 op 刚把某张手牌付掉）—— 查不到就跳过，绝不凭空扣一张不存在的卡。
function chainCommitAtomicCost(array &$r, string $seat, array $op, int $seq): int {
    $costIds = is_array($op['costIds'] ?? null) ? $op['costIds'] : [];
    $tapIds  = is_array($op['tapIds'] ?? null) ? $op['tapIds'] : [];
    $trashed = 0;
    foreach ($costIds as $one) {
        if (!is_scalar($one)) continue;
        $c = removeCard($r, $seat, 'hand', (int)$one);
        if ($c === null) continue;
        unset($c['dq'], $c['g'], $c['ref'], $c['pd'], $c['stack']);
        trashCard($r, $seat, $c);
        $trashed++;
    }
    foreach ($tapIds as $one) {
        if (!is_scalar($one)) continue;
        $tid = (int)$one;
        foreach (($r['zones'][$seat]['field'] ?? []) as $k => $fc) {
            if ((int)($fc['i'] ?? 0) !== $tid) continue;
            if ((int)($fc['r'] ?? 0) === 1) break;   // 已行动：预检已挡，这里不重复改
            $r['zones'][$seat]['field'][$k]['r'] = 1;
            addLog($r, $seat, '支付 [T]：卡 ' . $tid . ' 原地旋转，进入「行動済み状態」');
            break;
        }
    }
    return $trashed;
}
// 一条宣言需要的属性代偿 = 卡面 cost + 能力条目里的非 [T] 符号。
// 能力宣言没有 srcCard（传 ''），旧实现只看卡面 ⇒ 带 [日][日] 这类属性代偿的能力恒被当成免费。
function chainNeedCost(string $srcCard, array $abilCost): array {
    $need = ($srcCard !== '') ? cardCostInfo($srcCard) : null;
    $out = ($need !== null && !empty($need['cost'])) ? array_values($need['cost']) : [];
    foreach ($abilCost as $sym) {
        $sym = (string)$sym;
        if ($sym !== '' && $sym !== 'T') $out[] = $sym;
    }
    return $out;
}
// costIds 能否满足 needCost（**EX 口径**：点 = 支付卡的 ex 值，点可拆到各属性）。
// 返回 '' = 满足；非空 = 给玩家的拒绝原因。
// ⚠️ 判据只有 costMatchError 一份：**不要求「张数 == 点数」**（规则允许余剩支付，一张 ex=2 的卡付 1 点需求也行）。
// 卡号查不到 → 与预检同口径放行（软辅助纪律），绝不把缺数据变成死键。
function chainCostIdsError(array $r, string $seat, array $op, array $needCost): string {
    if (!$needCost) return '';
    $ids = $op['costIds'] ?? null;
    if (!is_array($ids) || !$ids) return '没有提交费用卡';
    $aList = []; $dataOk = true;
    foreach ($ids as $one) {
        $hc = chainInHand($r, $seat, (int)$one);
        if ($hc === null) return '卡 ' . (int)$one . ' 不在自己的手牌，不能作为费用支付';
        $ci = cardCostInfo(sstr($hc['c'] ?? ''));
        if ($ci === null) { $dataOk = false; continue; }
        $aList[] = ['a' => $ci['a'], 'ex' => $ci['ex']];
    }
    return $dataOk ? costMatchError($needCost, $aList) : '';
}
function chainCostIdsSatisfy(array $r, string $seat, array $op, array $needCost): bool {
    return chainCostIdsError($r, $seat, $op, $needCost) === '';
}
// 一次 declare/respond 的原子代偿校验。返回 '' = 通过。$srcCard = 宣言本体的卡号（能力宣言传 ''）。
// $abilCost = 能力条目的 cost（含 'T' 时要求 tapIds）。返回值给玩家看，**不含规则行号**。
function chainAtomicCostError(array $r, string $seat, array $op, string $srcCard, int $declId, array $abilCost = []): string {
    $costIds = is_array($op['costIds'] ?? null) ? $op['costIds'] : [];
    $tapIds  = is_array($op['tapIds'] ?? null) ? $op['tapIds'] : [];
    if (array_key_exists('costIds', $op) && !is_array($op['costIds'])) return '费用卡要用手牌实例 id 数组指定';
    if (array_key_exists('tapIds', $op) && !is_array($op['tapIds'])) return '要支付 [T] 的角色要用场上角色实例 id 数组指定';
    $seen = [];
    foreach ($costIds as $one) {
        if (!is_scalar($one) || (int)$one <= 0) return '费用卡要用手牌实例 id 数组指定';
        $oid = (int)$one;
        if (isset($seen[$oid])) return '同一张费用卡不能重复指定';
        $seen[$oid] = true;
        if ($oid === $declId) return '正在宣言的卡本身不能同时当费用卡';
        if (chainInHand($r, $seat, $oid) === null) return '卡 ' . $oid . ' 不在自己的手牌，不能作为费用支付';
    }
    $seenT = [];
    foreach ($tapIds as $one) {
        if (!is_scalar($one) || (int)$one <= 0) return '要支付 [T] 的角色要用场上角色实例 id 数组指定';
        if (isset($seenT[(int)$one])) return '同一个角色不能重复支付 [T]';
        $seenT[(int)$one] = true;
    }
    if ($tapIds) {
        [$tapOk, $tapBlocked] = paySplit($r, $seat, ['ids' => $tapIds]);
        if ($tapBlocked) return '无法支付 [T]：' . $tapBlocked[0][1];
        if (count($tapOk) !== count($tapIds)) return '存在无法支付 [T] 的角色';
    }
    $needTap = in_array('T', $abilCost, true);
    // auto 模式：要求 [T] 的代偿必须当场指定 1 个角色（宣言成立前支付，规则 0603/1164）。
    // manual 模式：保持旧行为 —— 代偿由玩家自己用 pay op 处理，卡能力宣言只做「能不能宣言」判定。
    if ($needTap && roomIsAuto($r) && count($tapIds) !== 1)
        return '这条能力的使用代偿要支付 [T]：请指定 1 个未行动的自己场上角色';
    if (!$needTap && count($tapIds) > 0 && $abilCost) return '这条能力不需要支付 [T]';

    // 费用属性匹配（规则 1216-1276）：只按属性多重集包含判定，允许余剰支付；
    // 余剰不得挪给他条，所以只在**本条**内判定，绝不做跨 declare 的费用池化。
    $needCost = chainNeedCost($srcCard, $abilCost);
    if ($needCost) {
        if (!$costIds) {
            // 没给费用卡：auto 模式必须当场付清（链条目入链时就得 paid=true）；
            // manual 模式保留旧两步路径（先 declare、再 payCost）—— 老客户端/老房间不受影响。
            return roomIsAuto($r) ? '宣言这张能力或卡必须同一次提交费用卡（' . count($needCost) . ' 点属性代偿）' : '';
        }
        $err = chainCostIdsError($r, $seat, $op, $needCost);
        if ($err !== '' && $err !== '没有提交费用卡') return $err;
    } elseif (count($costIds) > 0) {
        return '这张卡不需要费用卡';
    }
    return '';
}

// 找「自己那条待付费的宣言」的下标：$seq>0 时按 seq 精确匹配，否则取自己最后一条未付清的。
function chainCostIndex(array $ch, string $seat, int $seq): ?int {
    $hit = null;
    foreach ($ch['items'] as $k => $it) {
        if (sstr($it['seat'] ?? '') !== $seat) continue;
        if (!empty($it['paid'])) continue;
        if ($seq > 0) { if ((int)($it['seq'] ?? 0) === $seq) return $k; continue; }
        $hit = $k;
    }
    return $hit;
}
/* マリガン（规则 934-935）的前置校验。与 chainPrecheck 同一约定：
   在压快照/递增 opSeq **之前**调用，被拒只进 secret.warn、rev 不变。
   返回 '' = 通过；非空 = 给玩家看的拒绝原因（不写规则行号，文案铁律 §4）。 */
function mulliganPrecheck(array $r, string $seat): string
{
    // ① 每人只能 1 次（规则明写「１回のみ」）
    if (!empty($r['mulligan'][$seat])) return '你已经用过マリガン了（每人只能 1 次）';
    // ② 只能在开局（规则 908 把マリガン列为开局手順第 5 步）
    $no = (int)($r['turn']['no'] ?? 1);
    if ($no > 1) return 'マリガン只能在开局时进行（现在已不是第 1 回合）';
    // ③ 已经动过牌就不许再换：此时「全部回卡组重抽」等于把已发生的事一笔勾销。
    //    判据看「属于这张牌桌的结果区」——场上有角色、宣言区/墓地/除外/盾有卡都算动过。
    $acted = [];
    foreach (['field', 'decl', 'trash', 'exile', 'shield'] as $z) {
        if (!empty($r['zones'][$seat][$z])) $acted[] = $z;
    }
    if ($acted) return '已经动过牌（' . implode('/', $acted) . ' 区有卡），不能再マリガン';
    // ④ 空手牌没什么可换
    if (count($r['zones'][$seat]['hand'] ?? []) <= 0) return '手牌为空，没有可换的牌';
    return '';
}
// 五个 op 的前置校验（**全部**在压快照/递增 opSeq 之前调用，理由同 rotate / pay / declPay）：
// 被拒只进 secret.warn、rev 不变 —— 否则撤销栈里会多一帧什么都没变的空快照，
// 玩家按 undo 只看到画面不动，比直接报错更难排查。
// 返回 '' = 通过；返回非空 = 给玩家看的拒绝原因（**不写规则行号**，文案铁律 §4）。
function chainPrecheck(array $r, string $seat, array $op): string {
    $t = sstr($op['op'] ?? '');
    $ch = chainOf($r);
    $seq = (int)($op['seq'] ?? 0);
    $src = null;      // 待处理的卡（declare / respond 用）
    $cid = 0;
    // 能力宣言/能力对应（P2-b）：**declare 与 respond 都支持**无卡支路。
    // 2026-12-10 起 declare 也解析 ability —— 否则战斗中的能力宣言（`ids:[]`）无法判定
    // 「是哪条能力」，规则 1850 的禁止项（ステップ系）就无从拦截。
    // 形状不合法（ability 不是对象 / i,n 非标量）→ 直接拒绝，绝不静默退回「从手牌选卡」那条路。
    $abil = null;
    if (($t === 'declare' || $t === 'respond') && array_key_exists('ability', $op)) {
        $abil = chainAbilityArg($op);
        if (isset($abil['err'])) return (string)$abil['err'];
    }

    if ($t === 'declare' || $t === 'respond') {
        $ids = $op['ids'] ?? [];
        if (!is_array($ids)) return '只能指定手牌里的卡';
        $ids = array_values($ids);
        // declare 允许空 ids = 能力宣言（没有卡要送，dst=null）；respond 只有带 ability 时才允许空 ids。
        if (!$ids) {
            if ($t === 'respond' && $abil === null) return '对应必须从手牌指定 1 张卡';
        } else {
            // 同时给 ids 与 ability 是自相矛盾的两种对应方式：玩家以为卡被用掉了，服务端却按能力走。
            if ($abil !== null) return '一次对应只能选一种方式：指定手牌卡，或使用场上角色的能力';
            if (!is_scalar($ids[0]) || (int)$ids[0] <= 0) return '只能指定手牌里的卡';
            $cid = (int)$ids[0];
            // 一次宣言只收一张卡（规则 0810 / 0814）：角色不能带着道具一起登场。
            // 判据与 declare / respond 共用一份 —— 两条分支各写一套，迟早有一边漏掉。
            $batchMsg = chainBatchCheck($r, $seat, $ids, $ch, $t === 'declare' ? '宣言' : '用于对应');
            if ($batchMsg !== '') return $batchMsg;
        }
    }

    switch ($t) {
        case 'declare': {
            // 结算窗口里不接受新宣言：那时链上所有条目都已经「无可对应」，插进来就是替玩家改结算顺序
            if ($ch !== null && $ch['window'] === 'resolve') return '连锁已进入结算，先结算完剩下的条目';
            // 空链时没有 priority 可言（谁先宣言谁开链；先攻先动的顺序由前端/AI 按回合玩家决定）
            if ($ch !== null && $ch['priority'] !== '' && $ch['priority'] !== $seat)
                return '现在不是自己的宣言时机（优先权在 P' . $ch['priority'] . '）';
            $src = $cid > 0 ? chainInHand($r, $seat, $cid) : null;   // 能力宣言没有卡，$cid=0
            if ($cid > 0 && $src === null) return '卡 ' . $cid . ' 不在自己的手牌，不能宣言';
            if ($ch !== null && $cid > 0 && chainHasCard($ch, $cid)) return '卡 ' . $cid . ' 已经在连锁里了';
            // 未付清的宣言不能继续叠加：auto 模式下旧两步路径不该再存在，出现就是异常状态；
            // manual 模式保留旧行为（先 declare 再 payCost 是本项目长期的兼容路径，测试也按它写）。
            // 只挡**自己的**条目，不挡对手（否则会在优先权不在自己时死锁）。
            if (roomIsAuto($r) && chainOwnUnpaid($ch, $seat)) return '自己还有没付清费用的宣言，先支付费用再继续';
            /* ── S4：战斗中专有宣言（规则 1826-1830 / 1850）────────────────────
               战斗中也会提供宣言时点（バトル中宣言タイミング），此时能宣言的东西**比主阶段窄得多**：
               规则 1850「バトル中の宣言タイミングに、メインフェイズ中の宣言タイミングは提供されません。
               通常、サポート・特殊能力・イベント・基本能力（サポーター等が使用可能。ステップ等は不可）のみです。」
               → 收窄为：**EV（事件卡）+ 角色能力宣言**。
                 手牌角色卡（登場）/ 道具 / 场地 在战斗中都不许宣言 —— 那些是主阶段专属行动。
               → 能力宣言必须能**指名到具体能力**（abil 支路），再由 battleAbilityDeny() 拦 1850 点名的
                 ステップ系 / 卡面写「バトル中に使用できない」的能力。不再「统一放行能力宣言」。
            */
            $battle = battleOf($r);
            if ($battle !== null) {
                if ($battle['ph'] !== 'battle')
                    return $battle['ph'] === 'defend'
                        ? '还在等对方指定防御者，现在不能宣言'
                        : '战斗已进入结算窗口，不能再宣言';
                if ($battle['pri'] !== $seat) return '现在不是自己的战斗宣言时机（优先权在 P' . $battle['pri'] . '）';
                // 能力宣言：必须带 ability（否则不知道是哪条能力，无法判 1850）
                if ($cid === 0) {
                    if ($abil === null) return '战斗中的能力宣言要指定角色与能力序号';
                    $hitA = chainAbilityEntry($r, $seat, (int)$abil['i'], (int)$abil['n'], sstr($abil['src'] ?? 'printed'), (int)($abil['srcI'] ?? 0));
                    if (($hitA['ok'] ?? false) !== true) return (string)($hitA['msg'] ?? '这条能力现在不能宣言');
                    $denyA = battleAbilityDeny($hitA);
                    if ($denyA !== '') return $denyA;
                } else {
                    $lay = sstr($src['layer'] ?? '');
                    if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($src['c'] ?? ''));
                    if ($lay !== 'other')
                        return '战斗中只能宣言事件卡或角色能力（角色登场 / 道具 / 场地属于主要阶段的行动）';
                }
            }
            // dst 在 declare 时一次算死（docs/28 §3.1）。null = 给定了但判定不合法（道具 host 指错）→ 拒绝；
            // 「没给 slot/host」不算错：dst 里留 null，结算时卡留在宣言区（不替玩家决定登场到哪）。
            if ($src !== null) {
                $lay = sstr($src['layer'] ?? '');
                if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($src['c'] ?? ''));
                $dstCheck = chainDst($r, $seat, $lay, $op);
                if ($dstCheck === null)
                    return '道具的 host 必须指向自己场上那张角色（先把角色宣言结算落场，再宣言道具）';
                // T-061：道具装备条件白名单校验（如 IT-0104 限男性角色；auto 模式宣言阶段当场拦截）
                if ($lay === 'item' && (int)($dstCheck['host'] ?? 0) > 0) {
                    $pvIt = fieldPlacement($r, $seat, 'item', sstr($dstCheck['slot'] ?? ''), $cid, (int)$dstCheck['host'], sstr($src['c'] ?? ''), true);
                    if (($pvIt['deny'] ?? '') !== '') return (string)$pvIt['deny'];
                }
                // P0-b 登场制限（docs/32 §2.4 的尾巴）：宣言阶段就把非法格位挡下来。
                // 判据仍是 fieldPlacement()（唯一实现），这里只把它当 dry-run 调用；
                // 卡来自手牌、layer=char、且玩家**明确给了**六格之一才判 —— dst 留 null（未指定格位）
                // 不算非法，那条走「结算时留在宣言区，请手动登场」，与 §2.4 的「不许猜」一致。
                $wanted = sstr($dstCheck['slot'] ?? '');
                if ($lay === 'char' && in_array($wanted, SLOTS, true)) {
                    $pv = fieldPlacement($r, $seat, 'char', $wanted, $cid, 0, sstr($src['c'] ?? ''), true);
                    if (($pv['deny'] ?? '') !== '') return (string)$pv['deny'];
                }
            }
            /* ── 主阶段的「宣言权」守门（规则 0522 / 0810 / 1400-1401）────────────
               auto 模式才启用（manual = 纯手动桌面，旧行为一字不改）：
                 · 必须处于 main 阶段（start/end 只提供各自的时点手顺，不提供宣言タイミング）
                 · 当前座位必须是 mainPri（0522 的 2→3→4→5 双边流转，不是 TP 独占）
                 · NTP 自己的主阶段窗口里**不能登场角色/道具/场地**（0810/0814/0815 都写「自分がTPの
                   メインフェイズ」），事件卡与能力宣言不受此限
               ⚠️ 这些拦截放在正式结算之前：被拒的声明不压快照、rev 不动。 */
            if ($battle === null && roomIsAuto($r)) {
                $phA = sstr($r['turn']['phase'] ?? 'start');
                $tpA = sstr($r['turn']['tp'] ?? '1');
                $priA = sstr($r['turn']['mainPri'] ?? $tpA);
                if ($phA !== 'main') return '只能在主要阶段宣言（当前是' . phaseLabel($phA) . '）';
                if ($seat !== $priA) return '现在不是自己的主阶段宣言时机（轮到 P' . $priA . '）';
                if ($src !== null && $seat !== $tpA) {
                    $lay2 = sstr($src['layer'] ?? '');
                    if (!in_array($lay2, ['char', 'area', 'item', 'other'], true)) $lay2 = cardLayer(sstr($src['c'] ?? ''));
                    if ($lay2 !== 'other') return '非回合玩家不能在对手的主要阶段让角色/道具/场地登场';
                }
            }
            // 原子支付（规则 0603 / 1197）：本请求里带的 costIds / tapIds 当场校验。
            $abilCost = [];
            if ($abil !== null) {
                $hitC = chainAbilityEntry($r, $seat, (int)$abil['i'], (int)$abil['n'], sstr($abil['src'] ?? 'printed'), (int)($abil['srcI'] ?? 0));
                if (($hitC['ok'] ?? false) !== true) return (string)($hitC['msg'] ?? '这条能力现在不能宣言');
                $abilCost = (isset($hitC['cost']) && is_array($hitC['cost'])) ? $hitC['cost'] : [];
            }
            if ($src !== null) {
                $evPreSpec = eventResolveSpec(sstr($src['c'] ?? ''));
                if ($evPreSpec !== null && (int)($evPreSpec['turnLimit'] ?? 0) > 0) {
                    $evNo = (int)($r['turn']['no'] ?? 1);
                    $evKey = $evNo . '|' . $seat . '|' . sstr($src['c'] ?? '') . '|0';
                    if ((int)($r['abilityUse'][$evKey] ?? 0) >= (int)$evPreSpec['turnLimit'])
                        return '「' . sstr($evPreSpec['name'] ?? '') . '」本回合已经使用过（上限 ' . (int)$evPreSpec['turnLimit'] . ' 次）';
                }
            }
            $payErr = chainAtomicCostError($r, $seat, $op, $src !== null ? sstr($src['c'] ?? '') : '', $cid, $abilCost);
            if ($payErr !== '') return $payErr;
            return '';
        }
        case 'payCost': {
            if ($ch === null) return '没有进行中的连锁，无需支付费用';
            $ci = chainCostIndex($ch, $seat, $seq);
            if ($ci === null) {
                // 已付清 / 免费卡的条目不在 chainCostIndex 的候选里（它只收未付清的），
                // 但那两种情况的拒绝理由必须与「不是自己的宣言」区分开：否则玩家对着免费卡点支付，
                // 收到的却是「不是自己待付费的宣言」—— 会以为自己点错了人。
                foreach ($ch['items'] as $it) {
                    if (sstr($it['seat'] ?? '') !== $seat) continue;
                    if ($seq > 0 && (int)($it['seq'] ?? 0) !== $seq) continue;
                    if (($it['paid'] ?? null) === true) return '这条宣言不用再付费用（免费卡当场即付清）';
                }
                return $seq > 0 ? '连锁 #' . $seq . ' 不是自己待付费的宣言' : '没有自己待付费的宣言';
            }
            $ids = $op['ids'] ?? [];
            if (!is_array($ids) || !$ids) return '没有指定要支付的费用卡';
            // 逐张校验：只要有一张不在自己手牌就整条拒（费用是**一次性**提交的一组，
            // 半付状态会让「已付清」这个判据失去意义 —— 卡已经进墓地了，却还算没付）
            foreach ($ids as $one) {
                if (!is_scalar($one)) return '费用卡必须是自己手牌里的卡';
                if (chainInHand($r, $seat, (int)$one) === null)
                    return '卡 ' . (int)$one . ' 不在自己的手牌，不能作为费用支付';
            }
            // P1 费用匹配（**EX 口径**）：以上只验「卡在手上」，这里再验「点数 + 属性」够不够。
            // 判据是 costMatchError 的**分配**模型（每张卡的 ex 个点分给各属性），
            // 不另写一套 —— 与 payCost 的 case 分支共用同一个函数，
            // 避免「预检放过、执行时拒」或反过来的分叉。
            // 卡不在 cards.json（占位号 / 老数据）→ 拿不到 a[]/ex ⇒ **放行**：软辅助纪律（同 P0-b），
            // 缺数据绝不把正常操作变成死键。这条只在「有数据且确实对不上」时拒。
            $need = cardCostInfo(sstr($ch['items'][$ci]['card'] ?? ''));
            if ($need !== null && $need['cost']) {
                $aList = []; $dataOk = true;
                foreach ($ids as $one) {
                    $ci2 = cardCostInfo(sstr(chainInHand($r, $seat, (int)$one)['c'] ?? ''));
                    if ($ci2 === null) { $dataOk = false; break; }   // 有一张查不到 ⇒ 整条按数据缺失放行
                    $aList[] = ['a' => $ci2['a'], 'ex' => $ci2['ex']];
                }
                if ($dataOk) {
                    $costErr = costMatchError($need['cost'], $aList);
                    if ($costErr !== '') return $costErr;
                }
            }
            return '';
        }
        case 'pass': {
            if ($ch === null) return '没有进行中的连锁，无法放弃对应';
            // 结算窗口的欠费出口（manual 两步路径的兜底）：链上还有属于自己、未付清费用的手牌卡条目时，
            // 允许用 pass 放弃**那一条**宣言（移出连锁、卡退回手牌）。
            // ⚠️ 刻意**不要求** priority === $seat：进 resolve 时优先权交给链主（items[0]），
            //    「链主已付清、对手的对应欠费」这一形状下优先权座位没有任何合法动作（resolve 被欠费
            //    条目挡住、pass 又不是欠费方）—— 只按优先权开出口会留下第二种死锁。改成「谁欠费谁可放弃」。
            // 判据只看数据（窗口 / 自己有无欠费卡条目），不按模式分支：auto 模式下不存在欠费条目
            //（declare/respond 当场付清），所以这条在 auto 永远不成立、行为一字不变。
            if ($ch['window'] === 'resolve' && chainAbandonIndex($ch, $seat) >= 0) return '';
            if ($ch['window'] !== 'response') return '现在不是对应窗口（当前阶段：' . ($ch['window'] === 'resolve' ? '结算' : '宣言') . '）';
            if ($ch['priority'] !== $seat) return '现在不是自己的对应时机（优先权在 P' . $ch['priority'] . '）';
            if (roomIsAuto($r) && chainOwnUnpaid($ch, $seat)) return '自己还有没付清费用的宣言，先支付费用再放弃对应';
            return '';
        }
        case 'respond': {
            if ($ch === null) return '没有进行中的连锁，无法对应';
            if ($ch['window'] !== 'response') return '现在不是对应窗口';
            if ($ch['priority'] !== $seat) return '现在不是自己的对应时机（优先权在 P' . $ch['priority'] . '）';
            // 与 declare / pass 同口径：只有 auto 模式禁止「欠费继续」；
            // manual 是纯手动桌面，旧两步路径（先 declare 再 payCost）仍允许对应。
            if (roomIsAuto($r) && chainOwnUnpaid($ch, $seat)) return '自己还有没付清费用的宣言，先支付费用再继续';
            // 对应只能针对**对手**的宣言 —— 判据是**最近一条**（items 末尾），不是 items[0]：
            // 对应逆序结算（1092-1099）本身就允许 A→B→A 嵌套，拿第一条当判据的话，
            // 只要链主的宣言在开头，链主就永远对不上「对手的对应」（那条错误判据已被 Master 驳回）。
            // 能力对应也必须过这一关：能力是对应，不是宣言，判据一条都不许少。
            $last = end($ch['items']);
            if (sstr($last['seat'] ?? '') === $seat) return '不能对应自己的宣言';
            // T-055：CH-2947/B「＠ちゃんねらー」等标明「相手は、この特殊能力の宣言に対応して宣言できない」
            if (isset($last['ability']) && is_array($last['ability'])) {
                $lastSpec = abilityForbidSpec(sstr($last['ability']['cid'] ?? ''), (int)($last['ability']['n'] ?? -1));
                if (is_array($lastSpec) && !empty($lastSpec['noRespond']))
                    return '对方不能对应这条特殊能力的宣言';
            }
            // ── 能力对应支路（P2-b，规则 1105 的第一/第二类）──
            // 与下面那条「从手牌选卡」互斥：$abil !== null 时走这里，卡一动不动（规则 1462）。
            // 窗口与优先权已在上方判过（复用的是同一套判据，没有另写一份）。
            if ($abil !== null) {
                $hit = chainAbilityEntry($r, $seat, (int)$abil['i'], (int)$abil['n'], sstr($abil['src'] ?? 'printed'), (int)($abil['srcI'] ?? 0));
                if (($hit['ok'] ?? false) !== true) return (string)($hit['msg'] ?? '这条能力现在不能用于对应');
                // 规则 1850：战斗中（含对应宣言）不许使用 ステップ系 / 写明「バトル中に使用できない」的能力
                $bB = battleOf($r);
                if ($bB !== null) {
                    $denyB = battleAbilityDeny($hit);
                    if ($denyB !== '') return $denyB;
                }
                $abilCost = (isset($hit['cost']) && is_array($hit['cost'])) ? $hit['cost'] : [];
                $payErrA = chainAtomicCostError($r, $seat, $op, '', 0, $abilCost);
                if ($payErrA !== '') return $payErrA;
                return '';
            }
            $src = chainInHand($r, $seat, $cid);
            if ($src === null) return '卡 ' . $cid . ' 不在自己的手牌，不能用于对应';
            if (chainHasCard($ch, $cid)) return '卡 ' . $cid . ' 已经在连锁里了';
            $lay = sstr($src['layer'] ?? '');
            if (!in_array($lay, ['char', 'area', 'item', 'other'], true)) $lay = cardLayer(sstr($src['c'] ?? ''));
            // 规则 1105：对应的只能是「事件 / 支持（场地・道具）/ 具对应能力的角色」，
            // 手里那张普通角色卡不能拿来对应 —— 角色要看能力就走上面的 ability 支路（卡不动、判的是能力条目）。
            // 所以这里只放行 EV(other) / IT(item) / AR(area) —— 放行 CH 等于默许「随便丢个角色就算应了」。
            if (!in_array($lay, ['other', 'item', 'area'], true))
                return '这类卡不能用于对应（只允许事件/支持/具对应能力的角色）';
            if (chainDst($r, $seat, $lay, $op) === null)
                return '道具的 host 必须指向自己场上那张角色（先把角色宣言结算落场，再宣言道具）';
            // 原子支付：与 declare 同一份判据（费用卡当场校验，属性不足整条拒绝）
            $evPreSpecR = eventResolveSpec(sstr($src['c'] ?? ''));
            if ($evPreSpecR !== null && (int)($evPreSpecR['turnLimit'] ?? 0) > 0) {
                $evNoR = (int)($r['turn']['no'] ?? 1);
                $evKeyR = $evNoR . '|' . $seat . '|' . sstr($src['c'] ?? '') . '|0';
                if ((int)($r['abilityUse'][$evKeyR] ?? 0) >= (int)$evPreSpecR['turnLimit'])
                    return '「' . sstr($evPreSpecR['name'] ?? '') . '」本回合已经使用过（上限 ' . (int)$evPreSpecR['turnLimit'] . ' 次）';
            }
            $payErrR = chainAtomicCostError($r, $seat, $op, sstr($src['c'] ?? ''), $cid, []);
            if ($payErrR !== '') return $payErrR;
            // 堵源（manual 两步路径的永久死锁）：respond 的卡面 cost 非空、且本次没带 costIds 时，
            // 先看**整副手牌（排除这张自己）**付不付得起。付不起就不该让它进链 —— 否则它会以
            // paid!==true 躺在 window='resolve' 里，让整条连锁永远结算不了（曾实测 5TSH 卡死）。
            // 判据复用 costMatchError（与 payCost / chainCostIdsError 同一份 EX 口径），不另写一套；
            // auto 模式本来就强制当场带 costIds（chainAtomicCostError 已挡），这里只补 manual。
            if (!roomIsAuto($r) && !array_key_exists('costIds', $op)) {
                $needR = chainNeedCost(sstr($src['c'] ?? ''), []);
                if ($needR) {
                    $aListR = []; $dataOkR = true;
                    foreach (($r['zones'][$seat]['hand'] ?? []) as $hc) {
                        if (!is_array($hc)) continue;
                        if ((int)($hc['i'] ?? 0) === $cid) continue;   // 正在对应的这张卡本身不能当自己的费用
                        $ciR = cardCostInfo(sstr($hc['c'] ?? ''));
                        if ($ciR === null) { $dataOkR = false; continue; }
                        $aListR[] = ['a' => $ciR['a'], 'ex' => $ciR['ex']];
                    }
                    // 任意一张手牌查不到卡数据 → 与 chainCostIdsError 同口径按「数据缺失」放行（软辅助纪律）
                    if ($dataOkR && costMatchError($needR, $aListR) !== '')
                        return '手牌费用不足，无法对应';
                }
            }
            return '';
        }
        case 'resolve': {
            if ($ch === null) return '没有进行中的连锁，无需结算';
            // 文案不要再说「双方都放弃」：非链主一 pass 就开结算窗口（单方即结算），
            // 玩家看到「双方都放弃」会去找第二个「放弃对应」按钮 —— 而那个按钮根本不会出现。
            if ($ch['window'] !== 'resolve') return '还没到结算窗口（等对方放弃对应）';
            if ($ch['priority'] !== $seat) return '现在不是自己的结算时机（优先权在 P' . $ch['priority'] . '）';
            // docs/31 §2.4：**所有**条目付清才允许结算（免费卡在 declare/respond 时就已 paid=true）。
            // 只判「有没有钱」不够 —— 一条付清、另一条没付清时，结算顺序会把没付的那条先跑掉。
            foreach ($ch['items'] as $it)
                if (($it['paid'] ?? null) !== true) return '还有宣言没付清费用，先付完再结算';
            return '';
        }
    }
    return '';
}

function applyOps(array &$r, string $seat, array $ops): array {
    $secret = []; // per-op private results for requester
    // 本请求是否真的改了状态：被拒的 rotate 不该把 rev 顶上去 —— reveal 的 expiresRev 是按 rev 计的，
    // 白涨一次就等于白消耗公开倒计时，还会让对端多刷一次毫无变化的全量。
    $touched = false;
    if (!isset($r['opSeq'])) $r['opSeq'] = ['1' => 0, '2' => 0]; // 每座位操作序号，用于 undo 跨座位防护
    // loadRoom 已经补过一次；这里是 mutate 现场的二次保险（applyOps 会直接读写这两个键，
    // 一旦以后新增调用入口绕过 loadRoom，缺键就是一条 Notice 混进 JSON 响应）。
    ensureTurn($r);
    ensureWakeup($r);
    ensureTriggers($r);
    ensureSelection($r); // S1：绕过 loadRoom 的调用入口也要有 selection 键
    $sawUndo = false;   // 见函数末尾：这一次请求里跑过 undo 就跳过后置胜负判定
    /* 需要卡数据的 op：第一次会从 cards.json 建**房间级缓存**（roomCardMeta），之后同房间直接命中。
       为什么不放在 loadRoom：state 轮询不需要卡数据，放那里等于让每个 700ms 的轮询都读全库。
       为什么不只建一次：init 会换卡组、undo 会把 zones 退回旧状态 —— 两者都会失效缓存。 */
    $cardDataOps = ['move', 'declare', 'respond', 'payCost', 'resolve', 'attack', 'defend',
                    'battleResolve', 'damage', 'ability', 'modify', 'down'];
    foreach ($ops as $op) {
        if (!is_array($op)) continue;   // 脏元素（字符串/数字/null）静默跳过，避免 offset 警告混入响应
        $t = $op['op'] ?? '';
        if (in_array($t, $cardDataOps, true)) roomCardMeta($r);
        if ($t === 'undo') $sawUndo = true;
        // P0：自动模式统一守门（压快照 / opSeq 之前分流，拒绝时 rev 不变、不写空快照）
        $autoDeny = autoModeOpDeny($r, $seat, $op);
        if ($autoDeny !== '') {
            $badIds = [];
            if (isset($op['ids']) && is_array($op['ids'])) {
                $badIds = array_map('intval', array_slice($op['ids'], 0, 4));
            }
            $secret['warn'][] = ['op' => $t, 'ids' => $badIds, 'msg' => $autoDeny];
            continue;
        }
        // v1.6：rotate 只拦「field 上已行动的角色」（layer=char × r=1）。
        // 必须在**压快照 / 递增 opSeq 之前**就分流掉，否则撤销栈里会多一帧「什么都没变」的空快照，
        // 玩家按 undo 只看到画面不动 —— 比直接报错更难排查。
        if ($t === 'rotate') {
            [$rotIds, $rotBlocked] = rotateSplit($r, $seat, $op);
            if ($rotBlocked) {
                // 只回传给请求者（不入 log、不写 hist、不改 rev）：这是一次被拒的操作，房间状态没变过
                $secret['warn'][] = ['op' => 'rotate', 'ids' => $rotBlocked,
                                     // 归位 ＝ 唤醒（990/994/997）；抽牌（1002/1005）是「抽 2 张」，
                                     // 曾把这条写成后者 —— 玩家照提示去找「抽牌」只会找到抽牌按钮，永远归不了位（W-01 抓到）
                                     'msg' => '已行动角色不能 rotate（r 未改变）：归位请走「唤醒」，rotate 只用于物理横放'];
                if (!$rotIds) continue;             // 全部是已行动角色 → 整条 op 跳过
                $op['ids'] = $rotIds;               // 混选 → 只旋转没被拦的那些
            }
        }
        // 唤醒（op wakeup，规则 990/994/997）：把场上的已行动角色原地立回（r 1→0）。
        // 与 rotate / pay 同构，所有拒绝**在压快照之前**分流：多一帧空快照 = 玩家按 undo 画面不动。
        if ($t === 'wakeup') {
            [$wkOk, $wkBlocked] = wakeupSplit($r, $seat, $op);
            if ($wkBlocked) {
                foreach ($wkBlocked as $b) {
                    // 逐条给原因：混选时玩家要知道「哪张为什么摇不醒」
                    $secret['warn'][] = ['op' => 'wakeup', 'ids' => [$b[0]], 'msg' => '无法唤醒：' . $b[1]];
                }
                if (!$wkOk) continue;               // 全部被拦 → 整条 op 跳过，rev 不动
                $op['ids'] = $wkOk;
            }
        }
        /* ⚠️ **本条禁令已被 Master 2026-12-24 裁决推翻**（回合开始的抽牌直接执行）。
           原禁令（Master 2026-10-30）：「抽牌绝不自动」—— phaseNext / turnPass 不捎带任何抽牌。
           推翻理由 + 「旧禁令的技术理由如何被正面回应」见 docs/46 §3.4（3-A 推翻 / 3-B 交棒时由新 TP 完成）。
           ⚠️ 旧禁令的技术理由**没有丢**：抽牌是一次手順，卡効可能在「抽牌したとき」介入，
              自动执行等于替玩家决定响应窗口 —— 正解不是「不自动抽」，而是「自动抽完**仍然给响应窗口**」。
              → 现在自动抽完**不进 main**（phase 停在 start，等玩家回答重置确认），
                对应权先给新 TP —— 响应窗口由 pending 弹窗承担，没有被替玩家决定。
           → 抽牌 op 仍然保留：manual 模式（纯手动桌面）的老流程一字不变，玩家仍可点按钮抽。 */
        // phaseNext 已在 end 阶段 / turnPass 非 TP 发起 → 都是被拒操作，必须**在压快照之前**分流
        // （理由同 rotate / wakeup / pay：多一帧空快照 = 玩家按 undo 画面不动）。
        /* auto 模式的阶段守门（manual = 纯手动桌面，保持旧行为）：
           连锁没结清、或战斗停在 defend/battle/damage/result，都允许强行换阶段/交棒 ——
           那会让待对应的条目与新回合的状态同时并存，undo 一次只回滚其中一半。 */
        if (($t === 'phaseNext' || $t === 'turnPass') && roomIsAuto($r)) {
            if (!empty($r['chain'])) {
                $secret['warn'][] = ['op' => $t, 'ids' => [], 'msg' => '连锁尚未结算完毕，不能推进或结束回合'];
                continue;
            }
            if (battleOf($r) !== null) {
                $secret['warn'][] = ['op' => $t, 'ids' => [], 'msg' => '战斗尚未结束，不能推进或结束回合'];
                continue;
            }
        }
        if ($t === 'phaseNext') {
            $phN = sstr($r['turn']['phase'] ?? 'start');
            $tpN = sstr($r['turn']['tp'] ?? '1');
            if ($phN === 'end') {
                $secret['warn'][] = ['op' => 'phaseNext', 'ids' => [],
                                     'msg' => '结束阶段已是最后阶段，交棒请点回合结束'];
                continue;                            // rev 不变、不压快照
            }
            /* 回合开始的重置确认还没回答 → 不许直接 start→main（2026-12-24 裁决，docs/46 §3.4）。
               必须在压快照之前分流：否则被拒不压快照（多一帧空快照 = 玩家按 undo 画面不动）。
               ⚠️ manual 模式不产生 pending → 这条分支在纯手动桌面**永远不触发**，老流程一字不变。 */
            $pendN = $r['turn']['pending'] ?? null;
            if (is_array($pendN) && $phN === 'start') {
                $secret['warn'][] = ['op' => 'phaseNext', 'ids' => [],
                                     'msg' => '回合开始的重置确认还没处理（由 P' . sstr($pendN['seat'] ?? '?')
                                         . ' 决定）：先选择「全部重置」或「部分重置（自行选择）」，再进入主要阶段'];
                continue;                            // rev 不变、不压快照
            }
            /* 主阶段的双边宣言权（规则 0522 手顺 2→3→4→5）：
               auto 模式下，main 阶段的推进权归 `turn.mainPri`，不再无条件归 TP；
               manual 模式保持旧口径（只有 TP 能推）。 */
            $priN = ($phN === 'main' && roomIsAuto($r)) ? sstr($r['turn']['mainPri'] ?? $tpN) : $tpN;
            if ($seat !== $priN) {
                $secret['warn'][] = ['op' => 'phaseNext', 'ids' => [],
                                     'msg' => $phN === 'main'
                                         ? '现在轮到 P' . $priN . ' 结束主阶段宣言时机'
                                         : '只有 TP 能推进阶段；当前 TP 是 P' . $tpN];
                continue;                            // rev 不变、不压快照
            }
        }
        /* 回合开始的重置确认三个 op（wakeupAll / wakeupSkip / wakeupDone，2026-12-24 裁决）。
           三条拒绝都在压快照之前分流（同 rotate / wakeup / pay / warmup 的理由：
           被拒不压快照 —— 否则撤销栈里多一帧「什么都没变」，玩家按 undo 只看到画面不动）。
           允许矩阵（**前端三个按钮写死成这三个 op 名**，一个 op 两种语义比两个 op 更不容易出错）：
             wakeupAll  ← pending.type='wakeup' 且 seat=本人 → 全部重置 + 进 main
             wakeupSkip ← pending.type='wakeup' 且 seat=本人 → 进 partial 模式（不改任何 r、不进 main）
             wakeupDone ← pending 存在且 seat=本人（**两种 type 都接受**）→ 只进 main、不改任何 r
                          type='wakeup'  = 弹窗第三个按钮「不重置，直接进入主要阶段」
                          type='partial' = 回合条上的「重置完毕，进入主要阶段」 */
        if ($t === 'wakeupAll' || $t === 'wakeupSkip' || $t === 'wakeupDone') {
            $pendW = $r['turn']['pending'] ?? null;
            if (!is_array($pendW) || empty($pendW)) {
                $secret['warn'][] = ['op' => $t, 'ids' => [],
                                     'msg' => '当前没有待处理的重置确认（回合开始的重置询问不在进行中）'];
                continue;
            }
            if (sstr($pendW['seat'] ?? '') !== $seat) {
                $secret['warn'][] = ['op' => $t, 'ids' => [],
                                     'msg' => '重置确认由 P' . sstr($pendW['seat'] ?? '?') . ' 决定，你不能替他回答'];
                continue;
            }
            // wakeupDone 两种 type 都放行（行为一致：只进 main，不改任何 r）；
            // wakeupAll / wakeupSkip 是「回答重置确认」，partial 模式下再发它们是错的 → 明确拒绝。
            if ($t !== 'wakeupDone' && sstr($pendW['type'] ?? '') !== 'wakeup') {
                $secret['warn'][] = ['op' => $t, 'ids' => [],
                                     'msg' => '已经选了部分重置，请逐张唤醒后点「重置完毕，进入主要阶段」'];
                continue;
            }
        }
        if ($t === 'turnPass') {
            // 只有 TP 才能交棒（规则 980「ＴＰの変更」をもって新たな回合の開始）：
            // 让 NTP 也能点，等于允许对手在自己回合里强行推进回合，比 UI 上的误点严重得多。
            if (sstr($r['turn']['tp'] ?? '1') !== $seat) {
                $secret['warn'][] = ['op' => 'turnPass', 'ids' => [],
                                     'msg' => '只有 TP 能交棒；当前 TP 是 P' . sstr($r['turn']['tp'] ?? '1')];
                continue;                            // rev 不变、不压快照
            }
            // Q1=A（2026-12-31 Master 裁决，docs/48 §5）：auto 模式下重置确认未处理时拒绝交棒，
            // 防止跳过开局/回合初重置窗口或把旧 pending（wakeup / partial）直接覆盖。
            $pendTP = $r['turn']['pending'] ?? null;
            if (roomIsAuto($r) && is_array($pendTP) && !empty($pendTP)) {
                $secret['warn'][] = ['op' => 'turnPass', 'ids' => [],
                                     'msg' => '回合开始的重置确认还没处理（由 P' . sstr($pendTP['seat'] ?? '?')
                                         . ' 决定）：先处理重置确认再结束回合'];
                continue;                            // rev 不变、不压快照
            }
            // 规则 0523 手顺 2：结束阶段的手札调整必须先把牌弃到 7 张以下才谈得上交棒。
            // 只在 auto 模式拦：纯手动桌面允许玩家自己掌握（旧行为）。
            $handN = count($r['zones'][$seat]['hand'] ?? []);
            if (roomIsAuto($r) && $handN > 7) {
                $secret['warn'][] = ['op' => 'turnPass', 'ids' => [],
                                     'msg' => '手牌 ' . $handN . ' 张，超过 7 张上限：请先完成手牌调整（在结束阶段选牌弃置）'];
                continue;
            }
        }
        /* handAdjust 的自选弃牌（规则 1055-1060）：手顺是「确认张数 → 玩家选 1 张弃 → 回到 1」，
           所以必须由玩家给 ids，不能由服务端从头截取（那是替玩家选牌，违反「不猜」）。
           拒绝同样在压快照之前分流：否则会让撤销栈多一帧「什么都没变」。 */
        if ($t === 'handAdjust') {
            $handA = $r['zones'][$seat]['hand'] ?? [];
            $overA = count($handA) - 7;
            $idsA = $op['ids'] ?? null;
            if ($overA > 0) {
                if (roomIsAuto($r)) {
                    if (!is_array($idsA) || count($idsA) !== $overA) {
                        $secret['warn'][] = ['op' => 'handAdjust', 'ids' => [],
                                             'msg' => '请选择恰好 ' . $overA . ' 张手牌弃置（当前手牌 ' . count($handA) . ' 张）'];
                        continue;
                    }
                    $pickA = [];
                    $badA = false;
                    foreach ($idsA as $one) {
                        if (!is_scalar($one) || (int)$one <= 0) { $badA = true; break; }
                        $idA = (int)$one;
                        if (isset($pickA[$idA]) || chainInHand($r, $seat, $idA) === null) { $badA = true; break; }
                        $pickA[$idA] = true;
                    }
                    if ($badA || count($pickA) !== $overA) {
                        $secret['warn'][] = ['op' => 'handAdjust', 'ids' => [],
                                             'msg' => '所选手牌无效或不在自己手牌中：请重新选择 ' . $overA . ' 张'];
                        continue;
                    }
                } elseif (is_array($idsA) && count($idsA) !== $overA) {
                    $secret['warn'][] = ['op' => 'handAdjust', 'ids' => [],
                                         'msg' => '请选择恰好 ' . $overA . ' 张手牌弃置'];
                    continue;
                }
            }
        }
        if ($t === 'battlePrio') {
            $idsP = $op['ids'] ?? [];
            $cidP = (is_array($idsP) && $idsP && is_scalar($idsP[0])) ? (int)$idsP[0] : 0;
            $msgP = $cidP <= 0 ? '要指定声明「優先」情報的角色' : battlePrioCheck($r, $seat, $cidP);
            if ($msgP !== '') {
                $secret['warn'][] = ['op' => 'battlePrio', 'ids' => [$cidP], 'msg' => $msgP];
                continue;
            }
        }
        // T-068：攻击宣言（含 サイドアタック 列校验/代偿校验）在压快照之前分流，
        // 被拒时 rev 不变、不写空快照、不支付任何代偿。
        if ($t === 'attack') {
            $msgA = battleAttackPrecheck($r, $seat, $op);
            if ($msgA !== '') {
                $badA = [];
                if (isset($op['ids']) && is_array($op['ids'])) {
                    $badA = array_map('intval', array_slice($op['ids'], 0, 4));
                }
                $secret['warn'][] = ['op' => 'attack', 'ids' => $badA, 'msg' => $msgA];
                continue;
            }
        }
        if ($t === 'battleDamage') {
            $msgD = battleDamageCheck($r, $seat, $op);
            if ($msgD !== '') {
                $secret['warn'][] = ['op' => 'battleDamage', 'ids' => [],
                                     'msg' => $msgD];
                continue;
            }
        }
        if ($t === 'setMode') {
            $modeN = sstr($op['mode'] ?? '');
            if ($modeN !== 'auto' && $modeN !== 'manual') {
                $secret['warn'][] = ['op' => 'setMode', 'ids' => [], 'msg' => '规则模式只能是「自动结算」或「纯手动桌面」'];
                continue;
            }
            if (sstr($r['mode'] ?? 'manual') === $modeN) {
                $secret['warn'][] = ['op' => 'setMode', 'ids' => [], 'msg' => '房间已经是这个模式了'];
                continue;
            }
        }
        if ($t === 'surrender') {
            if (!empty($r['over'])) {
                $secret['warn'][] = ['op' => 'surrender', 'ids' => [], 'msg' => '对局已经结束，无需重复认输'];
                continue;
            }
        }
        /* 搬运收敛（auto 模式）：手牌 → 场上必须走宣言（declare）。
           与 movePosDeny 一样在压快照之前分流（见下方 move 前置校验）。 */
        // [T] 使用代价支付：1286（対象はキャラ）/ 1289（不处于未行动状态キャラは不可）任一不满足即拒绝。
        // 同样在压快照之前分流，被拒的卡既不移动、也不产生空快照帧。
        if ($t === 'pay') {
            [$payOk, $payBlocked] = paySplit($r, $seat, $op);
            if ($payBlocked) {
                foreach ($payBlocked as $b) {
                    // 逐条给原因：混选时玩家要知道「哪张因为什么付不了」，而不是一条笼统的「支付失败」
                    $secret['warn'][] = ['op' => 'pay', 'ids' => [$b[0]],
                                         'msg' => '无法支付 [T]：' . $b[1]];
                }
                if (!$payOk) continue;               // 全部被拦 → 整条 op 跳过，rev 不动
                $op['ids'] = $payOk;                 // 混选 → 只支付合规的那几张
            }
        }
        // 抽牌（规则 1005/1007）：**一回合一次**，只有 TP 在自己的开始阶段、且本回合还没抽过时才能执行。
        // 2026-10-30 Master 现场反馈：界面上「强制抽牌」提示与「抽牌（2 枚）」按钮看起来是两件事 → 已合并成一枚按钮；
        // 合并后若仍只靠前端隐藏，真发包照样能连抽 —— 故把「抽过了」变成服务端状态。
        if ($t === 'warmup') {
            $tpW = sstr($r['turn']['tp'] ?? '1');
            $phW = sstr($r['turn']['phase'] ?? 'start');
            if ($seat !== $tpW) {
                $secret['warn'][] = ['op' => 'warmup', 'ids' => [],
                                     'msg' => '抽牌是 TP 的开始阶段手順；当前 TP 是 P' . $tpW];
                continue;                            // rev 不变、不压快照
            }
            if ($phW !== 'start') {
                $secret['warn'][] = ['op' => 'warmup', 'ids' => [],
                                     'msg' => '抽牌只在开始阶段执行，当前是' . phaseLabel($phW)];
                continue;
            }
            if (!empty($r['turn']['drawn'])) {
                $secret['warn'][] = ['op' => 'warmup', 'ids' => [],
                                     'msg' => '本回合已经抽过牌了（一回合一次，到此回合结束前不重复）'];
                continue;
            }
        }
        // v2.4 宣言区：declPay 的拒绝必须在**压快照之前**分流（理由同 rotate / wakeup / pay / warmup）——
        // 「没有待付费用」时若照样把 rev 顶上去，撤销栈里就多一帧什么都没变的快照：
        // 玩家看到的却是「点了确认支付、画面没动、还凭空多了一步可撤销」。
        if ($t === 'declPay') {
            $paySeq = (int)($op['seq'] ?? 0);
            $hasCost = false;
            // 只认**自己** decl 里、同 dq、且**没有 g**（= 不是幻影）的卡。幻影带 pd 也不影响本判断：
            // 判的是「有没有还能付的钱」，不是「这条宣言有没有被付过」。
            foreach (($r['zones'][$seat]['decl'] ?? []) as $c)
                if ((int)($c['dq'] ?? 0) === $paySeq && !isset($c['g'])) { $hasCost = true; break; }
            if (!$hasCost) {
                $secret['warn'][] = ['op' => 'declPay', 'ids' => [], 'msg' => '该宣言没有待付费用'];
                continue;                            // rev 不变、不压快照
            }
        }
        // v4.0 自动结算（docs/28 §3.2）：declare / payCost / pass / respond / resolve 的前置校验。
        // 与 rotate / wakeup / pay / declPay 同构 —— 拒绝只进 secret.warn，不改 rev、不压快照。
        // 校验逻辑集中在 chainPrecheck()：五个 op 的拒绝口径写在一处，改动时不可能只改到其中一条分支。
        if ($t === 'declare' || $t === 'payCost' || $t === 'pass' || $t === 'respond' || $t === 'resolve') {
            $chainMsg = chainPrecheck($r, $seat, $op);
            if ($chainMsg !== '') {
                // ids 只带「这一次操作点到的卡」：pass / resolve 没有卡，回空数组（前端按 ids 高亮被拒的卡）
                $badIds = ($t === 'pass' || $t === 'resolve') ? [] : array_map('intval', array_slice((array)($op['ids'] ?? []), 0, 4));
                $secret['warn'][] = ['op' => $t, 'ids' => $badIds, 'msg' => $chainMsg];
                continue;                            // rev 不变、不压快照
            }
        }
        // P0-b 登场制限（docs/32 §2.4 的尾巴）：手牌角色 → 自己场地格 的权威校验。
        // 与 rotate / wakeup / pay / chainPrecheck 同构 —— 拒绝只进 secret.warn，rev 不变、不压快照：
        // 否则撤销栈里多一帧「什么都没变」的空快照，玩家按 undo 只看到画面不动（这个坑本文件踩过多次）。
        // 判据本身在 fieldPlacement()（唯一实现），这里只是它的 dry-run 调用点，绝不另写一套。
        if ($t === 'move') {
            $modeMsg = moveModeDeny($r, $seat, $op);
            if ($modeMsg !== '') {
                $secret['warn'][] = ['op' => 'move',
                                     'ids' => array_map('intval', array_slice((array)($op['ids'] ?? []), 0, 4)),
                                     'msg' => $modeMsg];
                continue;                            // rev 不变、不压快照、卡留在手牌
            }
            $posMsg = movePosDeny($r, $seat, $op);
            if ($posMsg !== '') {
                $secret['warn'][] = ['op' => 'move',
                                     'ids' => array_map('intval', array_slice((array)($op['ids'] ?? []), 0, 4)),
                                     'msg' => $posMsg];
                continue;                            // rev 不变、不压快照、卡留在原处
            }
        }
        /* マリガン（规则 934-935）的三条拒绝理由，必须像 chainPrecheck / movePosDeny 一样
           放在**压快照之前**用 continue 拒绝。理由（本文件已踩过多次并写在上面注释里）：
           被拒不压快照 —— 否则撤销栈里多一帧「什么都没变」的空快照，
           玩家按 undo 只看到画面不动，还以为功能坏了（实测：连点两次マリガン后 undo 看不出变化）。 */
        if ($t === 'mulligan') {
            $mgMsg = mulliganPrecheck($r, $seat);
            if ($mgMsg !== '') {
                $secret['warn'][] = ['op' => 'mulligan', 'ids' => [], 'msg' => $mgMsg];
                continue;                            // rev 不变、不压快照
            }
        }
        // S1（docs/45 §4.5）：selectTarget 的合法性只在服务端校验。拒绝 = 只进 secret.warn、
        // rev 不变、不压快照（与 chainPrecheck / handAdjust 同构：多一帧空快照 = undo 画面不动）。
        if ($t === 'selectTarget') {
            $selMsg = selectionPrecheck($r, $seat, $op);
            if ($selMsg !== '') {
                $secret['warn'][] = ['op' => 'selectTarget', 'ids' => [], 'msg' => $selMsg];
                continue;
            }
        }
        // T-066：位移系基本能力（move/swap）的合法性校验放在压快照之前 —— 被拒不压快照、rev 不变
        // （与 chainPrecheck / movePosDeny 同构）。非位移系能力维持原路径，一字不动。
        if ($t === 'ability') {
            $idsA = $op['ids'] ?? [];
            if (is_array($idsA) && $idsA && is_scalar($idsA[0])) {
                $mainIA = (int)$idsA[0];
                $nameA = sstr($op['name'] ?? '');
                if ($nameA === '') {
                    foreach (($r['zones'][$seat]['field'] ?? []) as $cA) {
                        if ((int)($cA['i'] ?? 0) !== $mainIA) continue;
                        $listA = lycee_card_abilities(sstr($cA['c'] ?? ''));
                        $nA = (int)($op['n'] ?? -1);
                        if ($nA >= 0 && $nA < count($listA)) $nameA = sstr($listA[$nA]['name'] ?? '');
                        break;
                    }
                }
                $actA = ($nameA !== '') ? basicAbilityAction($nameA) : null;
                if (is_array($actA) && in_array(sstr($actA['kind'] ?? ''), ['move', 'swap'], true)) {
                    $prepA = moveAbilityPrepare($r, $seat, $mainIA, $nameA, $actA);
                    if ($prepA['err'] !== '') {
                        $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainIA], 'msg' => $prepA['err']];
                        continue;
                    }
                }
            }
        }
        // S2a：grantAbility / forbidEffect 字段白名单与目标校验（压快照之前分流，非法输入不改 state/rev）。
        if ($t === 'grantAbility' || $t === 'forbidEffect') {
            $gfChk = grantForbidPrecheck($r, $seat, $op);
            if (isset($gfChk['err'])) {
                $secret['warn'][] = ['op' => $t, 'ids' => [], 'msg' => $gfChk['err']];
                continue;
            }
        }
        // 每个非 undo op 执行前：操作序号 +1，并压入快照（深拷贝，≤20）
        if ($t !== 'undo') {
            if (!isset($r['hist'])) $r['hist'] = ['1' => [], '2' => []];
            if (!isset($r['hist'][$seat])) $r['hist'][$seat] = [];
            $r['opSeq'][$seat]++;
            $r['hist'][$seat][] = json_decode(json_encode([
                'z'  => $r['zones'],
                'rv' => $r['revealed'] ?? [],
                'tk' => $r['tokensUi'] ?? [],          // WARN-6：token 一并进入快照
                // wakeup 也必须进快照：撤销一次唤醒后，卡虽然回到 r=1，
                // 若名单里还留着它的 id，玩家再摇一次会被 997 拒 —— 等于「撤销了却仍然摇不醒」。
                'wu' => $r['wakeup'],
                // turn 也要进快照：撤销一次 turnPass 后若 tp/no/phase 不跟着回滚，
                // 会出现「卡回退了、回合却还记在对手头上」的自相矛盾状态。
                'tn' => $r['turn'],
                // v4.0：chain 也要进快照。resolve 会真的改 zones（抽/弃/进墓），
                // 而 undo 若只回滚 zones 不回滚 chain，那条宣言就还躺在链上等着再结算一次 —— 一张卡结算两遍。
                'ch' => $r['chain'] ?? null,
                // v4.0 P2：能力使用次数也要进快照。undo 若只回滚 chain 不回滚次数，
                // 玩家撤销一次能力宣言后，那条「1 回合 1 次」的能力仍然算用过了 —— 等于撤销了却用不了。
                'au' => $r['abilityUse'] ?? [],
                // 对局级计数也要进快照：undo 掉一次宣言 / 一次回合累加后，计数必须跟着回滚，
                // 否则玩家撤销后那条「１ゲーム１回」能力仍算用过（与 au 同一个死键问题）。
                'gu' => $r['gameUse'] ?? null,
                // 胜负判定也要进快照：undo 掉的可能是「把牌库抽到 0」那一步，
                // 不回滚 over 就会留下一个「牌库已恢复却已判负」的死局。
                'ov' => $r['over'] ?? null,
                // 予約与战斗也要进快照：undo 掉一次「加予約 / 开战斗」之后，
                // 若这两项不回滚，玩家会看到「予約还在但宣言没了」的自相矛盾状态。
                'rs' => $r['reserve'] ?? [],
                'bt' => $r['battle'] ?? null,
                // 诱発队列与计数表进快照：undo 后必须连同本回合已触发上限 / リカバリー状态一并回滚。
                'tr' => $r['triggers'] ?? [],
                'ts' => $r['triggerState'] ?? ['once' => [], 'recovery' => []],
                // マリガン（规则 934-935）已用标记：undo 掉一次换牌后若不回滚，
                // 玩家会变成「手牌回到原样、却已经不能再换」—— 撤销了反而吃亏。
                'mg' => $r['mulligan'] ?? [],
                // S1：selection 也要进快照。undo 掉一次 selectTarget 后若不回滚，
                // 玩家会看到「目标已选、效果却还没执行」或「已结清的选择又弹回来」。
                'sl' => $r['selection'] ?? null,
                's1' => $r['opSeq']['1'],
                's2' => $r['opSeq']['2'],
            ]), true);
            if (count($r['hist'][$seat]) > 20) array_shift($r['hist'][$seat]);
        }
        $touched = true;   // 走到这里说明这条 op 被受理了（被拒的已在上方 continue）
        switch ($t) {
            case 'init': {
                // §14.4：默认装**自己**的座位（老前端不传 dstSeat，这个默认行为不能破坏）；
                // 显式传 dstSeat:'1'/'2' 时可给指定座位装载 —— 单人演练时给对手也装一套就要靠它。
                // 只认 '1'/'2' 两个字面量，其它值（含数字 2、脏字符串）一律退回自己座位。
                $ds = trim(sstr($op['dstSeat'] ?? ''));
                $target = ($ds === '1' || $ds === '2') ? $ds : $seat;
                // 目标座位已被**他人**占用 → 拒绝。否则等于替对手清空牌桌（连他的手牌一起没了）。
                if (!empty($r['players'][$target]) && $target !== $seat) {
                    addLog($r, $seat, "座位 $target 已被占用，无法装载");
                    break;
                }
                $r['zones'][$target] = newZones();
                // 新局 = 本回合牌库受伤计数清零（docs/43 T7-D2）
                $r['turn']['deckDmg'] = ['1' => 0, '2' => 0];
                /* 重装卡组 = 这一侧重新开局。对**还没开局**的局（第 1 回合 + 开始阶段）：
                   抽牌标记归零 + 清掉重置确认 —— 否则「抽过了」的旧标记会让开局钩子不再触发
                   （钩子要求 !drawn），于是这局再也没有自动抽牌与重置确认。
                   ⚠️ 对局**已经开始**时两者都不动：清掉 pending 会造成死局
                   （auto 模式前端已隐藏 #btnPhaseNext，没有 pending 就没人能进主要阶段）。 */
                if (roomIsAuto($r) && (int)($r['turn']['no'] ?? 1) === 1
                    && sstr($r['turn']['phase'] ?? '') === 'start') {
                    $r['turn']['drawn'] = false;
                    $r['turn']['pending'] = null;
                }
                // 清掉属于该座位的未解决诱発（重装卡组相当于该侧新局开始）
                $r['triggers'] = array_values(array_filter(
                    $r['triggers'] ?? [],
                    function ($tr) use ($target) { return is_array($tr) && sstr($tr['seat'] ?? '') !== $target; }
                ));
                // 重新装载卡组 = 重开一局的入口（与原版 RequestRebattle 同义）：
                // 上一局若已判出胜负，这里必须把 over 清掉，否则新局一开始就顶着「已结束」。
                if (!empty($r['over'])) { $r['over'] = null; addLog($r, $seat, '重新装载卡组，上一局的胜负判定已清除'); }
                $n = 0; $bad = 0;
                $raw = $op['cards'] ?? [];
                if (!is_array($raw)) $raw = [];
                foreach ($raw as $cid) {
                    // 只接受字符串/数字卡号；嵌套数组等脏元素静默跳过（防 "Array to string conversion" Notice）
                    if (!is_string($cid) && !is_int($cid) && !is_float($cid)) continue;
                    $cid = trim((string)$cid);
                    if ($cid === '') continue;
                    // SEC-1：卡号不合格式一律丢弃（见 validCardId 注释）。不能「照单全收再靠前端转义兜底」——
                    // 卡号会落盘进房间 JSON，是存储型数据，入口就该干净。
                    if (!validCardId($cid)) { $bad++; continue; }
                    $r['zones'][$target]['deck'][] = mkcard($r, $cid);
                    $n++;
                }
                /* ⚠️ `noshuffle:true` 可跳过洗牌 —— **仅测试用**（与 open:0 同一类测试开关）。
                   存在的理由：e2e 里大量用例必须「确定某张卡在手牌」。洗牌是随机的，
                   于是断言只能靠概率，偶发假红极难定位（本项目为此反复踩坑：
                   K-07/K-09「付不起费」、S3-01「CH-4620 被洗进牌库」、CH-11/12「费用卡属性不对」，
                   根子都是「抽到哪张不确定」）。
                   不洗牌时，deck 顺序 = 传入 cards 的顺序，open:N 就取前 N 张 → 完全确定。
                   生产调用方不会传这个参数，行为不变。 */
                $noShuffle = !empty($op['noshuffle']);
                if (!$noShuffle) shuffle($r['zones'][$target]['deck']);
                // 规则 928-930：ゲーム開始準備で自分のデッキから 7 枚ドロー
                // （含 Leader 则 6 枚 + Leader 入手 = 7；本作无 Leader 层，统一 7）。
                // 卡组不足 7 张时按实际张数抽，如实记录，不谎报。
                // open:0 可显式关闭起始手牌 —— 仅测试用（要验的是 op 语义而非开局流程时，
                // 牌堆里必须留着牌，否则 see/undo 这类用例会因牌不够而假红）。
                $open = array_key_exists('open', $op) ? max(0, min(7, (int)$op['open'])) : 7;
                $sn = min($open, count($r['zones'][$target]['deck']));
                $st = array_splice($r['zones'][$target]['deck'], 0, $sn);
                foreach ($st as $k => $c) $st[$k]['f'] = true;   // 抽到手牌即正面
                $r['zones'][$target]['hand'] = array_merge($r['zones'][$target]['hand'], $st);
                // 新卡组 = 房间里出现了一批新卡号 → 房间级卡缓存失效，下一次需要卡数据的 op 重建。
                // 只失效标记、不清 map：同一张卡的记录是静态的，重装卡组时大多还能命中。
                unset($r['cardDataOk']);
                addLog($r, $seat, ($target === $seat ? '' : "P$target ")
                    . "装载卡组（$n 张）" . ($noShuffle ? '（测试模式：未洗牌）' : '并洗牌')
                    . ($sn > 0 ? "，起始手牌 $sn 张" : '')
                    . ($bad ? "，忽略 $bad 张非法卡号" : ''));
                break;
            }
            case 'draw': {
                // 下限 1：负数会触发 array_splice 反向语义（牌回卡组、手牌反增）
                $n = max(1, min((int)($op['n'] ?? 1), 20));
                $taken = array_splice($r['zones'][$seat]['deck'], 0, $n);
                foreach ($taken as $k => $c) $taken[$k]['f'] = true;   // 按写回：抽到手牌即正面
                $r['zones'][$seat]['hand'] = array_merge($r['zones'][$seat]['hand'], $taken);
                // 如实记录抽到的数量：$n 是请求张数，卡组不足时实际抽到的更少，
                // 若一律写「抽 n 张」玩家会误以为真的抽到了 n 张（卡组空时尤其误导）
                $got = count($taken);
                addLog($r, $seat, $got === 0 ? '卡组已空，抽不到牌'
                    : ($got === $n ? "抽 $n 张" : "抽 $n 张（卡组不足，实际 $got 张）"));
                break;
            }
            case 'recover': {
                /* 回復（规则 2459-2471）：「指定されたゴミ箱のカードを指定されたデッキの一番下に移動します」。
                   为什么单独给一个 op（而不是让前端发 move + where:'bottom'）：
                     ① `move` 是**无校验手动搬运**，发什么队列都收；回復是有明确定义的规则处理，
                        起点必须是墓地、终点必须是牌库最底，用 move 表达等于让玩家自己记得别搬错。
                     ② 卡池实测 **1059 张**卡面提到「デッキの一番下」，这是高频处理，值一个语义化入口。
                     ③ 日志要用规则术语（「回復」），否则复盘时分不清「玩家手动拖回去」和「效果回復」。
                   参数：`ids` = 自己墓地里要回復的卡实例；`seat2` 无需（回復总是回**自己**的牌库 —
                   规则 2460 的「指定されたデッキ」在无指定时默认处理者的牌库）。 */
                $ids = $op['ids'] ?? [];
                if (!is_array($ids) || !$ids) break;
                $n = 0;
                foreach ($ids as $one) {
                    if (!is_scalar($one)) continue;
                    $cid = (int)$one;
                    if ($cid <= 0) continue;
                    $card = removeCard($r, $seat, 'trash', $cid);
                    if (!$card) continue;            // 不在自己墓地：静默跳过（与 stack / move 同口径）
                    unset($card['slot'], $card['layer'], $card['host'], $card['fromSlot'], $card['x'], $card['y'], $card['dn'], $card['gr'], $card['fb'], $card['et']);
                    $card['f'] = false;              // 牌库是私密区，卡背面朝下（AGENTS §2 约定 3）
                    $card['r'] = 0;
                    insertCard($r, $seat, 'deck', $card, 'bottom');
                    $n++;
                }
                if ($n) addLog($r, $seat, '回復 ' . $n . ' 张：墓地 → 牌库最底');
                break;
            }
            case 'move': {
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                $dst = $op['zone'] ?? ''; $where = $op['where'] ?? 'top';
                // v2.4（docs/17 §3.5-①）：**dst === 'decl' 一律拒绝**。
                // decl 里的卡必须带连锁号 dq（幻影还得带 g/ref），而 move 是「无校验手动搬运」——
                // 由它送进去的卡是没有 dq 的孤儿条目：前端按 dq 分组时直接漏掉，
                // 表现为「卡拖进了宣言区但那儿什么都没有」，且 undo 也救不回来（快照里已经带着它）。
                // 进 decl 只有两条路：declCost（付费用卡）/ declAdd（造幻影）。
                if ($dst === 'decl') break;
                // D1 兜底：老前端仍在发 zone:'side'。side 已从 ZONES 里摘掉，若跟着一起判非法 break，
                // 卡就会「既不移动也不报错」地留在原区 —— 正是 v0.9 静默失效的翻版，玩家只会以为 UI 卡了。
                // 显式收编为 trash（沿用本文件「规则不满足 → 破棄而非拒绝」的既有约定）并写日志，卡一定有明确去向。
                if ($dst === 'side') { $dst = 'trash'; addLog($r, $seat, '侧边区已移除，目标改为墓地'); }
                // dstSeat 允许选对手区（合法玩法：把自己的卡交给对手），但必须先规整为字符串再严格校验，
                // 否则数字 1 传进 insertCard(string $seat) 会触发 TypeError Fatal
                $dstSeat = sstr($op['dstSeat'] ?? '');
                if ($dstSeat === '') $dstSeat = $seat;
                // tapped 不入 ZONES，此处显式放行，否则 zone:"tapped" 会被判非法直接 break
                if (!in_array($dst, array_merge(ZONES, [TAPPED]), true) || !in_array($dstSeat, ['1', '2'], true)) break;
                if ($where !== 'top' && $where !== 'bottom' && !is_int($where)) $where = 'top';
                $movedN = 0;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    // 只在**自己座位**的区域内查找：跨座位搜卡会让对手偷走我方手牌/卡组顶并直接读到卡号。
                    // ⚠️ 必须带上 TAPPED：漏了这一步，横置区的卡永远移不出来（解除横置静默失效）
                    $found = null;
                    $srcZn = '';     // 这张卡是从哪个区搬出来的（'' = 没找到；P0-b 只对 'hand' 判登场制限）
                    // v2.4（docs/17 §3.5-③）：**幻影不可搬运**。
                    // 必须先「探测」再删：旧写法 removeCard 直接取出，随后那句 unset(g) 会把幻影洗成一张真卡 ——
                    // 而本体还躺在 field/trash 里，一拖就凭空复制一张（比静默失效更糟：它悄悄破坏卡数守恒）。
                    // 幻影只允许由 declPay / declClear 收掉，move 一律不认。
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) {
                        $probe = null;
                        foreach (($r['zones'][$seat][$zn] ?? []) as $c)
                            if ((int)($c['i'] ?? 0) === (int)$cid) { $probe = $c; break; }
                        if ($probe === null) continue;
                        if (isset($probe['g'])) break;   // 命中幻影：放弃这张，不产生任何副作用
                        // ⚠️ 除外区的卡**不可搬出**：它对应官方的「ゲームから取り除く」（移出游戏），
                        //    移出游戏的卡不能以任何方式回到任何区（主控 2026-12-08 裁决）。
                        //    只允许搬**进**除外区，不允许搬出来 —— 静默跳过而不是拒绝，
                        //    与「越界/属对手/幻影」同一口径（move 是手动搬运，不逐条报错）。
                        if ($zn === 'exile' && $dst !== 'exile') break;
                        // Q4=A（2026-12-31 Master 裁决，T-046）：auto 模式下 noMove 禁止场内换格（field→field）。
                        // 放在 removeCard 之前探测：被拒时不改动数组顺序、不产生副作用；
                        // manual 模式（纯手动桌面）与离场（field→trash/hand/exile/deck/shield）均不受拦。
                        if (roomIsAuto($r) && $zn === 'field' && $dst === 'field') {
                            $pLay = sstr($probe['layer'] ?? '');
                            if (!in_array($pLay, ['char', 'area', 'item', 'other'], true)) $pLay = cardLayer(sstr($probe['c'] ?? ''));
                            if ($pLay === 'char' && charHasForbid($r, $seat, $probe, 'noMove')) {
                                $secret['warn'][] = ['op' => 'move', 'ids' => [(int)$cid], 'msg' => '这个角色不能被移动'];
                                break;
                            }
                        }
                        $found = removeCard($r, $seat, $zn, (int)$cid);
                        $srcZn = $zn;                    // 来源区（P0-b 登场制限只对 hand 生效）
                        break;
                    }
                    if (!$found) continue; // 不存在/属对手/是幻影：静默跳过（与 stack/marker 语义一致）
                    $cidI = (int)$found['i'];
                    $wasPd = !empty($found['pd']);
                    $wasFaceUp = !empty($found['f']);
                    // v2.4（docs/17 §3.5-②）：从宣言区搬出来的卡必须**脱掉宣言字段**。
                    // 费用卡带着 dq 回到手牌后，下一次 declCost 用的是新的 seq，可卡上还挂着旧编号 ——
                    // 前端按 dq 分组、日志按 dq 打印，玩家会看到「手牌里这张卡已经属于第 3 条连锁」的鬼数据；
                    // 若它再被搬回 decl，编号就直接串了。g/ref/pd 一并清：它们是幻影专有字段，
                    // 跟着真卡走会把「这张是真卡还是幻影」这件事弄乱。
                    // 无条件清（而不是只在来源是 decl 时清）：老快照 / 异常路径里也可能残留这几个键，
                    // 顺手洗掉比事后按 dq 串号去排查便宜得多。
                    unset($found['dq'], $found['g'], $found['ref'], $found['pd']);
                    // 已落过场的卡以持久化 layer 为准；缺 layer 的旧数据/普通牌堆卡再按卡号推导，
                    // 因而旧角色仍会被当成角色处理，而 IT/AR/EV 不会被误当角色。
                    $layer = sstr($found['layer'] ?? '');
                    if (!in_array($layer, ['char', 'area', 'item', 'other'], true)) $layer = cardLayer(sstr($found['c'] ?? ''));
                    $dstZn = $dst;   // 实际落点区：规则不满足时改写成 'trash'（官方「破棄」而非拒绝）
                    $slot  = '';     // 目标格：'' = 交给服务端自动安排
                    // 进横置区前的原格，只用于写日志；**不落盘**（v1.6 起横置区不再有 fromSlot）
                    $wasSlot = sstr($found['slot'] ?? '');

                    if ($dstZn === TAPPED) {
                        // 横置区 = 卡效「横に置く」的暂存区（docs/13 §3.2）：任何 layer 都能进、r 恒为 1、
                        // **不写 fromSlot**。它与「已行动」无关 —— 已行动只由 pay 在原地产生、由 wakeup 解除，
                        // move 是手动搬运，不承担任何规则语义（这正是旧实现最大的错处：把两者塞进同一处）。
                    } elseif ($dstZn === 'field') {
                        // (b) 目标格：显式 slot > 老前端的 x/y 吸附 > 自动补空。
                        //     v1.6 起 move→field **不再承担唤醒语义**（唤醒只走 op wakeup）：
                        //     横置区里没有来源格可归位，一切按本次落点重新计算。
                        // 🔗 判定本身在 fieldPlacement() —— 与 chain 的 resolve 共用同一份实现，
                        //    见那个函数的注释（一格两张角色/场地、道具上限 1、6 格已满 → 破棄）。
                        //    P0-b：卡来自**自己手牌**时把卡号一起传进去，让它顺带判登场制限（点阵）。
                        //    src 不是 hand（场内换位 / 横置区拿回 / 卡组顶底）→ $fromHand=false，一字不改旧行为。
                        $req = strtoupper(trim(sstr($op['slot'] ?? '')));
                        if (!in_array($req, SLOTS, true) && (isset($op['x']) || isset($op['y'])))
                            $req = slotFromXY($dstSeat, (int)($op['x'] ?? 0), (int)($op['y'] ?? 0));
                        $fromHand = ($srcZn === 'hand' && $dstSeat === $seat);
                        $v = fieldPlacement($r, $dstSeat, $layer, $req, $cidI, 0,
                                            sstr($found['c'] ?? ''), $fromHand);
                        if (($v['deny'] ?? '') !== '') {   // 登场制限：拒绝（不是破棄），卡回原区、不改状态
                            insertCard($r, $seat, $srcZn, $found, $where);
                            addLog($r, $seat, $v['deny'] . '（卡 ' . $cidI . '）');
                            continue;
                        }
                        $slot = $v['slot'];
                        if ($v['trash'] !== '') { $dstZn = 'trash'; addLog($r, $seat, $v['trash']); }
                        elseif ($v['host'] > 0) $found['host'] = (int)$v['host'];
                    }

                    if ($dstZn === TAPPED) {
                        $found['slot'] = TAPPED; $found['layer'] = $layer;
                        // v1.6：横置区不写 fromSlot（docs/13 §3.2）。这里显式 unset 而不是「不写」——
                        // 旧快照/老前端搬来的卡可能还带着这个字段，留着会让「横置区里有来源格」重新流传。
                        unset($found['fromSlot'], $found['x'], $found['y'], $found['gr'], $found['fb'], $found['et']);
                        $found['r'] = 1; $found['f'] = true;   // 横置区是公开区，进区恒为横向
                        insertCard($r, $dstSeat, TAPPED, $found, $where);
                        // 道具跟着角色一起横置；场地卡归格位不归角色，绝不带走（0250 NOTES 596）
                        if ($layer === 'char') {
                            relayItems($r, $seat, $dstSeat, $cidI, TAPPED, TAPPED);
                            // 日志只说「横置」，绝不说「已行动」：后者是 field 上 r=1 的规则状态，
                            // 玩家把角色拖进横置区并不等于宣布它已行动过（那要走 [T] 支付）。
                            addLog($r, $seat, '把卡 ' . $cidI . ' 横置'
                                . (in_array($wasSlot, SLOTS, true) ? '（来自格 ' . $wasSlot . '）' : ''));
                        } else {
                            addLog($r, $seat, '把卡 ' . $cidI . ' 横置');
                        }
                    } elseif ($dstZn === 'field') {
                        $found['slot'] = $slot; $found['layer'] = $layer; $found['r'] = 0;   // 0229 500：回到场上即未行动
                        unset($found['x'], $found['y'], $found['fromSlot']);
                        if (isset($op['f'])) $found['f'] = (bool)$op['f'];   // 手动桌面保留盖伏能力
                        // 登場ターン制限：只有「真登场」（手牌/宣言区/墓地/牌库 → 场上）才打标记；
                        // 场内换格、横置区拿回来是搬运，不算登场（判据在 markJustPlayed 里）。
                        // `testNoTurnLimit` = 测试专用旁路（与 noshuffle 同类），生产不会传。
                        markJustPlayed($found, $layer, $srcZn, $dstZn,
                            !empty($op['testNoTurnLimit']) && cfg_allow_test_bypass());
                        // 常時型声明：与 chain 的 resolve 同一份白名单，只加 cont，不改宿主/格位/原始值。
                        $cont = continuousDecl(sstr($found['c'] ?? ''));
                        if ($cont) $found['cont'] = $cont;
                        insertCard($r, $dstSeat, 'field', $found, $where);
                        // v1.6：move→field 不再写 wakeup 名单 —— 唤醒只走 op wakeup。
                        // 手动上场（手牌登场 / 从横置区拿回来）不是一次唤醒指定，不该消耗 997 的额度。
                        if ($layer === 'char') {
                            relayItems($r, $seat, $dstSeat, $cidI, 'field', $slot);
                            if ($dstSeat === $seat && in_array($srcZn, ['hand', 'trash', 'deck'], true)) {
                                triggerOnEnter($r, $dstSeat, $found, 'immediate');
                            }
                        } elseif ($layer === 'item' && $dstSeat === $seat && (int)($found['host'] ?? 0) > 0) {
                            // P7i：任意名「このアイテムを装備したとき」能力（手动装备路径）。
                            $nArb = triggerRegisterArbitrary($r, 'equip', $dstSeat, $found,
                                ['このアイテムを装備したとき'], 'immediate');
                            if ($nArb > 0) triggerResolveAll($r, $dstSeat, 'immediate');
                        }
                    } else {
                        // (d) 离开 field/tapped 去其他区：清掉格位相关字段并复位「未行动」
                        unset($found['slot'], $found['layer'], $found['host'], $found['fromSlot'], $found['x'], $found['y'], $found['gr'], $found['fb'], $found['et']);
                        $found['r'] = 0;
                        if ($dstZn === 'trash' || $dstZn === 'exile' || $dstZn === 'deck') {
                            if ($dstZn !== 'deck') $found['f'] = true; else $found['f'] = false;
                        }
                        if ($dstZn === 'hand' && $dstSeat === $seat) $found['f'] = true;
                        insertCard($r, $dstSeat, $dstZn, $found, $where);
                        // (c) 角色真正离开棋盘 → 身上所有卡破棄（0229 513），道具当时在 field 还是 tapped 都要收走
                        if ($layer === 'char') {
                            relayItems($r, $seat, $dstSeat, $cidI, $dstZn, '');
                            if ($srcZn === 'field') {
                                // 离场前若本就是盖伏卡（wasFaceUp=false），则不触发印刷能力
                                $leaveCard = $found;
                                $leaveCard['f'] = $wasFaceUp;
                                triggerOnLeave($r, $seat, $leaveCard, 'immediate', null, $dstZn);
                            } elseif ($srcZn === 'decl' && $dstZn === 'trash' && !$wasPd) {
                                triggerOnDeclFail($r, $seat, $found, 'immediate');
                            }
                        }
                    }
                    $movedN++;
                }
                if ($movedN) addLog($r, $seat, '移动 ' . $movedN . " 张 → " . ($dstSeat === $seat ? '' : "P$dstSeat ") . $dst);
                triggerResolveAll($r, $seat, 'immediate');
                break;
            }
            case 'shieldAdd': {
                // シールド＋１（规则 2389-2395）：把**自己墓地**里的一张卡放进自己的シールド区。
                // 只认自己墓地（规则 2391 指定无い时默认「处理者的墓地」）——
                // 允许拿对手墓地的卡等于开了跨座位写入口，比功能缺失严重得多。
                // 卡进シールド 后是公开的（0450 ○公開），shieldPush 里强制 f=true。
                $ids = $op['ids'] ?? [];
                if (!is_array($ids) || !$ids) break;
                $n = 0;
                foreach ($ids as $one) {
                    if (!is_scalar($one)) continue;
                    $cid = (int)$one;
                    if ($cid <= 0) continue;
                    $card = removeCard($r, $seat, 'trash', $cid);
                    if (!$card) continue;          // 不在自己墓地：静默跳过（与 stack / move 同口径）
                    shieldPush($r, $seat, $card);
                    $n++;
                }
                if ($n) addLog($r, $seat, 'シールド＋' . $n . '（墓地 → シールド区，公开）');
                break;
            }
            case 'damage': {
                /* 战斗伤害结算（规则 2337-2340 的シールド 分支 + 1874 的 DMG 取值）。
                   为什么做成**独立 op** 而不是埋进尚未实现的战斗流程：
                     ① 战斗状态机还没做，但「受到 N 点伤害」这件事本身是能一眼定死的；
                     ② 玩家现在就能手动把战斗结果打进来（本项目 v4.0「默认自动结算 + 可退回手动」的边界）；
                     ③ 将来战斗系统落地时直接复用，不必重写一份伤害逻辑。
                   参数：
                     ids  —— 可选。给卡号则按卡面 dmg 结算（= 攻击角色打出的伤害）；
                             不给则用 op['n'] 指定点数（玩家手动输入）。
                     via  —— 'shield' = 用シールド 顶掉这一次（规则 2338「破棄することができます」是可选）。
                     times—— 可选，重复次数（规则 2343「Ｘ枚破棄」的循环），上限 20 防手滑。
                   处置（规则 2340）：用シールド 顶掉后**仍算受到 1 点伤害**，只是牌库不破弃。
                */
                $times = max(1, min(20, (int)($op['times'] ?? 1)));
                $useShield = sstr($op['via'] ?? '') === 'shield';
                // 伤害点数：优先按卡号取 dmg；没有卡号就看 op['n']；两者都没有 → 不猜，直接退出
                $n = 0;
                $ids = $op['ids'] ?? [];
                if (is_array($ids) && $ids && is_scalar($ids[0])) {
                    $d = cardDmg(sstr($ids[0]));
                    if ($d === null) { addLog($r, $seat, '伤害结算失败：卡 ' . sstr($ids[0]) . ' 没有 DMG 数据'); break; }
                    $n = $d;
                } else {
                    $n = (int)($op['n'] ?? 0);
                }
                if ($n <= 0) break;                    // 规则 1880：判定为 0 点时伤害处理不发生
                // 只允许对自己结算伤害（替对手结算 = 跨座位写入口）
                $total = $n * $times;
                $used = 0; $viaDeck = 0; $viaShield = 0; $stopped = '';
                for ($k = 0; $k < $total; $k++) {
                    $res = damageDiscard($r, $seat, $useShield);
                    if (!empty($res['ask'])) {
                        // 有シールド 但玩家没表态 → 停下来问，不替玩家放弃权利（规则 2338 是「可以」）
                        $stopped = '还有 ' . $res['left'] . ' 张シールド：可以选择用它顶掉这次伤害';
                        break;
                    }
                    if (empty($res['done'])) { $stopped = (string)($res['reason'] ?? '无法继续'); break; }
                    $used++;
                    if (($res['via'] ?? '') === 'shield') {
                        $viaShield++;
                        // 规则 2339：顶掉后不破弃牌库 → 卡进墓地的是シールド 那张
                        if (isset($res['card']) && is_array($res['card'])) {
                            $gone = $res['card'];
                            $gone['f'] = true;
                            $r['zones'][$seat]['trash'][] = $gone;
                        }
                    } else {
                        $viaDeck++;
                        if (isset($res['card']) && is_array($res['card'])) {
                            $gone = $res['card'];
                            $gone['f'] = true;                 // 墓地公开
                            $r['zones'][$seat]['trash'][] = $gone;
                        }
                    }
                }
                if ($used > 0) {
                    // 文案只说「是什么」，不写规则行号（AGENTS §4）
                    addLog($r, $seat, '受到伤害 ' . $used . ' 点：牌库破弃 ' . $viaDeck . ' 张'
                        . ($viaShield > 0 ? '，シールド 代受 ' . $viaShield . ' 张（牌库未减，仍算受伤）' : ''));
                }
                if ($stopped !== '') $secret['warn'][] = ['op' => 'damage', 'ids' => [], 'msg' => $stopped];
                break;
            }
            case 'down': {
                /* ダウン 的标记 / 解除 / 兑现（规则 1903-1909 / 2654-2660）。
                   三个子动作分开成 mode，因为它们在规则里是**三个不同时点**：
                     mark    —— 给「ダウンする情報」；卡留在场上（FAQ 131-132 的判例）
                     clear   —— 撤销「ダウンしない」等情形
                     resolve —— 把已标记的卡兑现成破弃（1906-1907），诱発在这里**登记**、战斗结束时才解决
                   只对自己的场上角色生效：替对手标记/破弃 = 跨座位写入口。 */
                $mode = sstr($op['mode'] ?? 'mark');
                $ids  = $op['ids'] ?? [];
                if (!is_array($ids) || !$ids) break;
                $doneMark = 0; $doneClear = 0; $doneTrash = 0; $missed = 0;
                foreach ($ids as $one) {
                    if (!is_scalar($one)) continue;
                    $cidI = (int)$one;
                    if ($cidI <= 0) continue;
                    if ($mode === 'mark') {
                        if (downMark($r, $seat, $cidI)) $doneMark++; else $missed++;
                    } elseif ($mode === 'clear') {
                        if (downClear($r, $seat, $cidI)) $doneClear++; else $missed++;
                    } elseif ($mode === 'resolve') {
                        // 诱発只登记不解决（1909 / 2201）；不在战斗中时于本次 op 末尾排空 immediate 队列。
                        $res = downResolve($r, $seat, $cidI, null, null,
                            function (array &$rr, string $s, int $i, array $c) use (&$r): void {
                                $nm = sstr($c['c'] ?? '');
                                addLog($r, $s, '「ダウンしたとき」诱発登记：' . $nm
                                    . '（解决时机在战斗结束时，本期不自动解决）');
                                $ra = (battleOf($rr) !== null) ? 'battle_end' : 'immediate';
                                triggerOnDown($rr, $s, $i, $c, $ra);
                                triggerOnLeave($rr, $s, $c, $ra);
                            });
                        if ($res === 'trashed') $doneTrash++; else $missed++;
                    }
                }
                if ($doneMark)  addLog($r, $seat, 'ダウン标记 ' . $doneMark . ' 张（卡留在场上，尚未破弃）');
                if ($doneClear) addLog($r, $seat, '解除ダウン标记 ' . $doneClear . ' 张');
                if ($doneTrash) addLog($r, $seat, 'ダウン解决：破弃 ' . $doneTrash . ' 张 → 墓地');
                triggerResolveAll($r, $seat, 'immediate');
                if ($missed > 0 && !$doneMark && !$doneClear && !$doneTrash) {
                    // 什么都没做成 → 明确告诉玩家为什么（不静默空操作）
                    $secret['warn'][] = ['op' => 'down', 'ids' => array_map('intval', array_slice($ids, 0, 4)),
                                         'msg' => $mode === 'resolve'
                                                    ? '这些角色当前没有ダウン标记，无可兑现的破弃'
                                                    : '这些卡不在自己的场上，无法标记ダウン'];
                }
                break;
            }
            case 'attack': {
                /* 攻击宣言（规则 1801-1805 / 1836 / 1400-1401）。
                   只开战斗、不结算：结算必须由 battleResolve 显式触发，
                   这样中间才有「バトル中宣言タイミング」的位置（S4 把 chain 嵌进来时不用改这里）。 */
                $ids = $op['ids'] ?? [];
                if (!is_array($ids) || !$ids || !is_scalar($ids[0])) break;
                $cidI = (int)$ids[0];
                $msg = battleAttackCheck($r, $seat, $cidI);
                if ($msg !== '') { $secret['warn'][] = ['op' => 'attack', 'ids' => [$cidI], 'msg' => $msg]; break; }
                /* T-068：斜向攻击（サイドアタック，规则见 sideAttackAdjDfCols 上方注释）。
                   只有真正换列才是斜向；sideCol 指定同列（或未传）= 普通攻击，不付代偿、不写 col。
                   预检已在压快照前把列合法性与代偿全部算过 → 这里只会走到合法的分支。 */
                $atkCard = null;
                foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $cidI) { $atkCard = $c; break; }
                $atkSlot = $atkCard ? sstr($atkCard['slot'] ?? '') : '';
                $sideCol = '';
                $rawSide = $op['sideCol'] ?? '';
                if (is_scalar($rawSide) && trim((string)$rawSide) !== '') {
                    $dstCol = normalizeBattleCol((string)$rawSide);
                    if ($dstCol !== '' && $dstCol !== battleSameCol($atkSlot)) $sideCol = $dstCol;
                }
                if ($sideCol !== '' && $atkCard !== null) {
                    $spec = sideAttackCostSpec($r, $seat, $atkCard);
                    if ($spec['kind'] === 'cost') {
                        $paid = [];
                        foreach ((is_array($op['costIds'] ?? null) ? $op['costIds'] : []) as $one) {
                            if (!is_scalar($one)) continue;
                            $hc = removeCard($r, $seat, 'hand', (int)$one);
                            if ($hc === null) continue;
                            unset($hc['dq'], $hc['g'], $hc['ref'], $hc['pd'], $hc['stack']);
                            trashCard($r, $seat, $hc);
                            $paid[] = (int)$one;
                        }
                        addLog($r, $seat, '支付 サイドアタック 代偿：手牌 ' . implode('、', $paid) . ' 破弃 → 墓地');
                    } elseif ($spec['kind'] === 'mill') {
                        $n = max(1, (int)($spec['n'] ?? 1));
                        $taken = array_splice($r['zones'][$seat]['deck'], 0, $n);
                        foreach ($taken as $dc) trashCard($r, $seat, $dc);
                        addLog($r, $seat, '支付 サイドアタック 代偿：牌库顶 ' . count($taken) . ' 张破弃 → 墓地');
                    }
                }
                $nb = ['a' => $cidI, 'd' => 0, 'seat' => $seat, 'ph' => 'defend', 'pri' => chainSeat($seat)];
                if ($sideCol !== '') $nb['col'] = $sideCol;
                $r['battle'] = $nb;
                addLog($r, $seat, $sideCol !== ''
                    ? '攻击宣言（サイドアタック）：角色 ' . $cidI . ' 攻击 ' . $sideCol . ' 列 → 等待对方指定防御者（也可以不指定）'
                    : '攻击宣言：角色 ' . $cidI . ' → 等待对方指定防御者（也可以不指定）');
                // P7i：任意名「攻击/バトル参加キャラに指定したとき」能力。
                foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
                    if ((int)($c['i'] ?? 0) !== $cidI) continue;
                    $nArb = triggerRegisterArbitrary($r, 'attack', $seat, $c, [
                        'このキャラを攻撃キャラに指定したとき', 'このキャラをバトル参加キャラに指定したとき',
                    ], 'immediate');
                    if ($nArb > 0) triggerResolveAll($r, $seat, 'immediate');
                    break;
                }
                break;
            }
            case 'defend': {
                /* 守方指定防御者（规则 1838-1845）。
                   `ids` 为空 / 缺省 = **不指定**（1845「防御側プレイヤーは防御の指定を行わないことができます」），
                   这时直接进入 battle 阶段的结束表态，随后结算会走「只打牌库」那条手顺。 */
                $b = battleOf($r);
                if ($b === null) { $secret['warn'][] = ['op' => 'defend', 'ids' => [], 'msg' => '当前没有进行中的战斗']; break; }
                $ids = $op['ids'] ?? [];
                $cidI = (is_array($ids) && $ids && is_scalar($ids[0])) ? (int)$ids[0] : 0;
                if ($cidI === 0) {
                    if ($b['ph'] !== 'defend' || $seat !== $b['pri'] || $seat === $b['seat']) {
                        $secret['warn'][] = ['op' => 'defend', 'ids' => [], 'msg' => '现在不是指定防御者的时机'];
                        break;
                    }
                    $r['battle']['d']  = 0;
                    $r['battle']['ph'] = 'battle';
                    addLog($r, $seat, '不指定防御者 → 本次战斗直接对牌库造成伤害');
                    break;
                }
                $msg = battleDefendCheck($r, $b, $seat, $cidI);
                if ($msg !== '') { $secret['warn'][] = ['op' => 'defend', 'ids' => [$cidI], 'msg' => $msg]; break; }
                $r['battle']['d']  = $cidI;
                $r['battle']['ph'] = 'battle';
                addLog($r, $seat, '指定防御者：角色 ' . $cidI . '（同列、未行动）');
                break;
            }
            case 'battlePass': {
                /* 结束自己在「バトル中宣言タイミング」的表态（规则 1827-1830 的 4/5/7 手顺）。
                   双方都表态结束 → 战斗进入结算窗口（ph='result'），由 battleResolve 结算。

                   ── S4：与 chain 的嵌套（规则 1826-1830 / 1850）──────────────────
                   战斗中的宣言会开出一条 chain（见 chainPrecheck 里 $battle !== null 那段）。
                   那条链**必须先走完**，才能继续战斗的表态 —— 否则等于「宣言还没结算就跳过时点」，
                   在真实对局里这是最典型的误操作：玩家宣言了一张事件，急着点「结束表态」把链丢了。
                   所以这里多一道闸：chain 非空 → 拒绝，并说明「先把这条连锁结算完」。
                   这条闸**不改变 chain 自身语义**：chain 的 pass/resolve 仍然照旧工作。 */
                $b = battleOf($r);
                if ($b === null) { $secret['warn'][] = ['op' => 'battlePass', 'ids' => [], 'msg' => '当前没有进行中的战斗']; break; }
                if ($b['ph'] !== 'battle') {
                    $secret['warn'][] = ['op' => 'battlePass', 'ids' => [],
                        'msg' => $b['ph'] === 'defend' ? '还在等对方指定防御者' : '已经可以结算了'];
                    break;
                }
                if ($seat !== $b['pri']) {
                    // ⚠️ 顺序要求：chain 检查必须**先于**优先权检查。
                    //    两者同时不满足时，优先报「链还没结算完」—— 那才是玩家当前真正要处理的事；
                    //    报「不是你的表态时机」会让人去等对方，而对方其实也在等这条链。
                    //    （实测踩到：链开着、优先权在对方，结果收到「不是自己的表态时机」，等于误导。）
                    if (!empty($r['chain'])) {
                        $secret['warn'][] = ['op' => 'battlePass', 'ids' => [],
                            'msg' => '战斗中的连锁还没结算完，先把它走完再结束表态'];
                        break;
                    }
                    $secret['warn'][] = ['op' => 'battlePass', 'ids' => [],
                        'msg' => '现在不是自己的表态时机（优先权在 P' . $b['pri'] . '）'];
                    break;
                }
                if (!empty($r['chain'])) {
                    $secret['warn'][] = ['op' => 'battlePass', 'ids' => [],
                        'msg' => '战斗中的连锁还没结算完，先把它走完再结束表态'];
                    break;
                }
                if (!isset($r['battle']['passes']) || !is_array($r['battle']['passes']))
                    $r['battle']['passes'] = ['1' => false, '2' => false];
                $r['battle']['passes'][$seat] = true;
                addLog($r, $seat, '结束战斗中的表态');
                if (!empty($r['battle']['passes']['1']) && !empty($r['battle']['passes']['2'])) {
                    $r['battle']['ph'] = 'result';
                    addLog($r, $seat, '双方结束表态 → 战斗结果待结算');
                } else {
                    $r['battle']['pri'] = chainSeat($seat);
                }
                break;
            }
            case 'battleResolve': {
                /* 战斗结算（规则 1857-1871）。只有进入 result 窗口、且轮到持有优先权的一方才能结算。 */
                $b = battleOf($r);
                if ($b === null) { $secret['warn'][] = ['op' => 'battleResolve', 'ids' => [], 'msg' => '当前没有进行中的战斗']; break; }
                if ($b['ph'] !== 'result') {
                    $secret['warn'][] = ['op' => 'battleResolve', 'ids' => [],
                        'msg' => $b['ph'] === 'defend' ? '还在等对方指定防御者' : '双方还没都结束表态'];
                    break;
                }
                $res = battleResolve($r, $b, function (string $m) use (&$r, $seat): void { addLog($r, $seat, $m); });
                /* 2026-12-10：守方有シールド且还有未表态伤害时，battleResolve 会把剩余点数写进
                   battle.pendingDmg 并把 ph 切成 'damage'。此时**不能清空 battle**：
                   清空等于替守方放弃了「用盾代受」的权利，同时也让 battleDamage 无处落点。
                   结清后由 case 'battleDamage' 自己清空并结算战斗结束诱発。 */
                if (empty($res['pending'])) {
                    // 结算完清空战斗。**不清盘**：角色是否倒地、牌库掉了多少都在 battleResolve 里落定。
                    $r['battle'] = null;
                    // 规则 1909 / 2201：战斗中登记的诱発在战斗结束、角色进墓之后解决
                    triggerResolveAll($r, $seat, 'all');
                }
                break;
            }
            case 'battlePrio': {
                /* 声明「優先」情報（规则 1888/1892/1912）。为什么需要这个 op：
                   「優先」只存在于卡效的自由文本里，cards.json 没有结构化字段，引擎不能解析（不猜）。
                   所以由玩家在战斗里显式声明 —— 这不是「替玩家判定」，而是把卡面已经给出的情報录进状态，
                   之后 battleResolve 按规则书的两段式判定执行。 */
                $ids = $op['ids'] ?? [];
                $cidI = (is_array($ids) && $ids && is_scalar($ids[0])) ? (int)$ids[0] : 0;
                $msg = battlePrioCheck($r, $seat, $cidI);
                if ($msg !== '') { $secret['warn'][] = ['op' => 'battlePrio', 'ids' => [$cidI], 'msg' => $msg]; break; }
                if (!isset($r['battle']['prioInfo']) || !is_array($r['battle']['prioInfo'])) $r['battle']['prioInfo'] = [];
                $r['battle']['prioInfo'][$seat] = true;
                addLog($r, $seat, '声明「優先」情報：角色 ' . $cidI . '（本场战斗按優先判定）');
                break;
            }
            case 'battleDamage': {
                /* 战斗伤害逐点处理（规则 2337-2340 / 1876-1881）：守方每次选择「用盾代受 1 点」
                   或「破弃牌库 1 张」。规则里シールド 是**每一点都可选**的权利，所以不能一刀切。 */
                $b = battleOf($r);
                if ($b === null) break;                       // 预检已挡，双保险
                $pending = (int)($b['pendingDmg'] ?? 0);
                $via = sstr($op['via'] ?? 'deck');
                $useShield = ($via === 'shield');
                $times = max(1, min($pending, (int)($op['times'] ?? 1)));
                $done = 0;
                for ($i = 0; $i < $times; $i++) {
                    if ($useShield && shieldCount($r, $seat) <= 0) break;   // 盾用完了：剩余必须走牌库
                    $res = damageDiscard($r, $seat, $useShield);
                    if (empty($res['done'])) break;
                    if (!empty($res['card']) && is_array($res['card'])) {
                        $gone = $res['card']; $gone['f'] = true;
                        $r['zones'][$seat]['trash'][] = $gone;
                    }
                    $done++;
                }
                $left = max(0, $pending - $done);
                if ($done > 0) {
                    // 文案只说「是什么」：不写规则行号（AGENTS §4）
                    addLog($r, $seat, '战斗伤害：' . ($useShield ? '用盾代受 ' : '破弃牌库 ')
                        . $done . ' 点，剩余 ' . $left . ' 点');
                } elseif ($left > 0) {
                    // 一点都处理不了（盾区空 / 牌库空）：必须给玩家一句话，不能静默空操作
                    $secret['warn'][] = ['op' => 'battleDamage', 'ids' => [],
                                         'msg' => $useShield ? '盾区没有卡，无法用盾代受' : '牌库已空，无法再承受伤害'];
                }
                // 牌库与盾区**都**空时，剩下的点数已无任何合法处理方式；若继续停在 ph='damage'，
                // 之后每次 battleDamage 都会重复被拒 → 战斗状态机永久卡死。
                // 只判「牌库空」不够：还有盾时玩家可以改选「用盾代受」，不能替他提前收口。
                $noShield = shieldCount($r, $seat) <= 0;
                $noDeck = count($r['zones'][$seat]['deck'] ?? []) <= 0;
                if ($left <= 0 || ($noShield && $noDeck)) {
                    if ($left > 0) addLog($r, $seat, '牌库与盾区都已空，剩余 ' . $left . ' 点伤害无法继续处理，战斗按现状结束');
                    $r['battle'] = null;
                    addLog($r, $seat, '战斗伤害处理完毕，战斗结束');
                    triggerResolveAll($r, $seat, 'all');
                } else {
                    $r['battle']['pendingDmg'] = $left;
                }
                break;
            }
            case 'setMode': {
                /* 规则模式切换（auto / manual）。与 chain 无关，但同样**必须在压快照前**校验：
                   被拒的切换不该在撤销栈里留一帧「什么都没变」。 */
                $m = sstr($op['mode'] ?? '');
                $r['mode'] = ($m === 'auto') ? 'auto' : 'manual';
                addLog($r, $seat, $r['mode'] === 'auto'
                    ? '房间切到「自动结算」：服务端按规则守门（阶段/宣言权、费用原子化、搬运收敛）'
                    : '房间切到「纯手动桌面」：不做阶段/宣言权的额外拦截');
                break;
            }
            case 'ability': {
                /* 统一的基本能力入口（规则 1100）。**一个 op 按能力名分发**，不为每种能力加一个 op：
                   op 表是接口契约，按能力加 op 会让它随卡池膨胀；能力名来自 `abilities.php` 的解析结果，
                   属数据而非契约。
                   参数：`ids:[主要素i, 对象i?]`、`name?:能力名`（不传则从卡面解析第 n 条）。
                   ⚠️ 只执行 A 档（`basicAbilityAction` 有映射的）；B/C 档一律回「提示原文、不执行」。 */
                $ids = $op['ids'] ?? [];
                if (!is_array($ids) || !$ids || !is_scalar($ids[0])) {
                    $secret['warn'][] = ['op' => 'ability', 'ids' => [], 'msg' => '要指定使用能力的角色'];
                    break;
                }
                $mainI = (int)$ids[0];
                $tgtI  = (isset($ids[1]) && is_scalar($ids[1])) ? (int)$ids[1] : 0;
                // 能力名：显式传 > 从卡面第 n 条解析
                $name = sstr($op['name'] ?? '');
                if ($name === '') {
                    $card = null;
                    foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $mainI) { $card = $c; break; }
                    if ($card === null) {
                        $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI], 'msg' => '这个角色不在自己场上'];
                        break;
                    }
                    $list = lycee_card_abilities(sstr($card['c'] ?? ''));
                    $n = (int)($op['n'] ?? -1);
                    if ($n < 0 || $n >= count($list)) {
                        $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI], 'msg' => '能力序号越界'];
                        break;
                    }
                    $name = sstr($list[$n]['name'] ?? '');
                }
                if ($name === '') {
                    $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI], 'msg' => '这条能力没有名字，无法判定处理方式'];
                    break;
                }
                // 特殊能力（不在规则 1100 的 17 条里）：一律不执行，只提示原文（AGENTS §0）
                if (!isBasicAbility($name)) {
                    addLog($r, $seat, '能力「' . $name . '」是特殊能力：请手动处理其效果');
                    $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI],
                        'msg' => '「' . $name . '」是特殊能力，效果需要你手动处理（系统不自动执行卡面效果）'];
                    break;
                }
                /* ⚠️ **先按效果型拦截，再看有没有执行映射** —— 顺序不能反。
                   实测踩到：`チャージ`（诱発型）与 `アグレッシブ`（常時型）在 basicAbilityAction 里
                   也留着映射，若先查映射就会**绕过类型判断**，让「诱発型能力被主动使用」成功。
                   规则书明写这两类不是动作，能主动调用就是规则错误。
                   所以：誘発型/常時型/特殊型 一律先拒，只有宣言型/コスト型才往下走执行映射。 */
                $etype = abilityEffectType($name);
                if ($etype === 'trigger') {
                    addLog($r, $seat, '能力「' . $name . '」是诱発型：时机到了才自动触发，不能主动使用');
                    $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI],
                        'msg' => '「' . $name . '」是诱発型能力：它在特定时机自动触发，不能主动使用'];
                    break;
                }
                if ($etype === 'always') {
                    $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI],
                        'msg' => '「' . $name . '」是常时型能力：持续生效，不需要主动使用'];
                    break;
                }
                if ($etype === 'special') {
                    $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI],
                        'msg' => '「' . $name . '」改写的是登场或支付规则本身，不需要单独使用'];
                    break;
                }
                $act = basicAbilityAction($name);
                if ($act === null) {
                    // 剩下的是宣言型但没有执行映射（如 コンバート）→ 需要指定具体的卡，不猜
                    $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI],
                        'msg' => '「' . $name . '」需要指定具体的卡（如构成角色／登场角色），暂不支持自动处理'];
                    break;
                }
                $msg = '';
                switch ($act['kind']) {
                    case 'support':
                        $msg = supportApply($r, $seat, $mainI, $tgtI,
                            function (string $m) use (&$r, $seat): void { addLog($r, $seat, $m); });
                        // P7i：任意名「このキャラのサポートを宣言したとき」能力（支援成立时）。
                        if ($msg === '') {
                            $tgtC = '';
                            foreach (($r['zones'][$seat]['field'] ?? []) as $tc) {
                                if ((int)($tc['i'] ?? 0) === $tgtI) { $tgtC = sstr($tc['c'] ?? ''); break; }
                            }
                            foreach (($r['zones'][$seat]['field'] ?? []) as $c) {
                                if ((int)($c['i'] ?? 0) !== $mainI) continue;
                                $nArb = triggerRegisterArbitrary($r, 'support', $seat, $c,
                                    ['このキャラのサポートを宣言したとき'], 'immediate',
                                    ['supportTarget' => ['i' => $tgtI, 'c' => $tgtC]]);
                                if ($nArb > 0) triggerResolveAll($r, $seat, 'immediate');
                                break;
                            }
                        }
                        break;
                    case 'trash-self':
                        $msg = (function (array &$r, string $seat, int $i): string {
                            foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
                                if ((int)($c['i'] ?? 0) !== $i) continue;
                                if ((int)($c['r'] ?? 0) === 1) return '这个角色已经行动过了';
                                if (!empty($c['dn'])) return '处于ダウン状态的角色不能使用能力';
                                $gone = $c;
                                array_splice($r['zones'][$seat]['field'], $k, 1);
                                unset($gone['slot'], $gone['layer'], $gone['host'], $gone['x'], $gone['y'], $gone['gr'], $gone['fb'], $gone['et']);
                                $gone['f'] = true; $gone['r'] = 0;
                                $r['zones'][$seat]['trash'][] = $gone;
                                addLog($r, $seat, '能力「エスケープ」：角色 ' . $i . ' 自爆 → 墓地');
                                triggerOnLeave($r, $seat, $c, 'immediate');
                                return '';
                            }
                            return '这个角色不在自己场上';
                        })($r, $seat, $mainI);
                        break;
                    case 'move':
                    case 'swap':
                        // T-066（Q2=A）：位移系基本能力真执行 —— 服务端只算候选并挂 selection（mode='cell'），
                        // 由玩家选格（selectTarget {cells:[slot]}）后结算；绝不替玩家挑落点（AGENTS §0）。
                        if (($r['selection'] ?? null) !== null) {
                            $msg = '当前已经有一个等待选择的目标，请先完成它';
                            break;
                        }
                        $prep = moveAbilityPrepare($r, $seat, $mainI, $name, $act);
                        if ($prep['err'] !== '') { $msg = $prep['err']; break; }
                        $r['selection'] = cellSelectionBuild($r, $seat, $mainI, $name,
                            sstr($prep['text'] ?? ''), $prep['cands'], $act, (int)($prep['n'] ?? -1));
                        addLog($r, $seat, '能力「' . $name . '」：请选择'
                            . ($act['kind'] === 'swap' ? '要交换的角色所在格位' : '移动到的格位'));
                        break;
                    case 'charge':
                    case 'battle-flag':
                        // 这些要么需要玩家指定具体落脚（charge），要么只是给战斗加标记。
                        // 统一走「提示原文 + 一个明确的下一步」——不猜，也不假装已经做完。
                        addLog($r, $seat, '能力「' . $name . '」：请按此能力的效果手动处理'
                            . ($act['kind'] === 'battle-flag' ? '（系统已在战斗判定中考虑该能力的标记）' : ''));
                        break;
                }
                if ($msg !== '') $secret['warn'][] = ['op' => 'ability', 'ids' => [$mainI, $tgtI], 'msg' => $msg];
                triggerResolveAll($r, $seat, 'immediate');
                break;
            }
            case 'reserve': {
                /* 予約（规则 0603-0700 / docs/36 p10，Master 裁决 D7）。
                   三个子动作：
                     add   —— 加一条予約（失败按六类各自的规则拒绝）
                     clear —— 清空（支付处理完时调用）
                     list  —— 读当前予約（只读，供前端/调试）
                   ⚠️ 予約是**支付宣言期间的临时信息**，不是持久状态；`clear` 由调用方在
                      支付处理完时显式调用（本 op 提供入口，不自动在别处触发 —— 那会变成猜时机）。 */
                $mode = sstr($op['mode'] ?? 'add');
                if ($mode === 'list') {
                    // 只读：不回 warn，把结果挂在 secret 里（不污染公开 state）
                    $secret['reserve'] = ['1' => reserveOf($r, 'p:1'), '2' => reserveOf($r, 'p:2')];
                    break;
                }
                if ($mode === 'clear') {
                    $n = 0;
                    foreach (array_keys(($r['reserve'] ?? [])) as $owner) $n += count(reserveOf($r, (string)$owner));
                    reserveClear($r);
                    if ($n) addLog($r, $seat, '予約消失（清空 ' . $n . ' 条）');
                    break;
                }
                // add
                $kind  = sstr($op['kind'] ?? '');
                $key   = sstr($op['key'] ?? '');
                $n     = max(1, min(20, (int)($op['n'] ?? 1)));
                // 挂载点：显式 owner > 角色实例 id > 自己（玩家）
                $owner = sstr($op['owner'] ?? '');
                if ($owner === '') {
                    $cidI = (int)($op['ids'][0] ?? 0);
                    $owner = $cidI > 0 ? ('c:' . $cidI) : ('p:' . $seat);
                }
                // 角色型 owner 必须是**自己场上**的角色（不能给对手的角色挂予約 = 跨座位写入口）
                if (strncmp($owner, 'c:', 2) === 0) {
                    $cidI = (int)substr($owner, 2);
                    $ok = false;
                    foreach (($r['zones'][$seat]['field'] ?? []) as $c) if ((int)($c['i'] ?? 0) === $cidI) { $ok = true; break; }
                    if (!$ok) { $secret['warn'][] = ['op' => 'reserve', 'ids' => [], 'msg' => '予約只能挂在自己场上的角色']; break; }
                } elseif (strncmp($owner, 'p:', 2) === 0) {
                    if (substr($owner, 2) !== $seat) {
                        $secret['warn'][] = ['op' => 'reserve', 'ids' => [], 'msg' => '予約只能挂在自己身上'];
                        break;
                    }
                }
                $msg = reserveAdd($r, $owner, $kind, $key, $n);
                if ($msg !== '') {
                    $secret['warn'][] = ['op' => 'reserve', 'ids' => [], 'msg' => $msg];
                    break;
                }
                addLog($r, $seat, '予約 +1：' . $owner . ' / ' . $kind . ($key !== '' ? ' / ' . $key : '') . ($n > 1 ? ' ×' . $n : ''));
                break;
            }
            case 'shuffle': {
                $zn = $op['zone'] ?? 'deck';
                // D1：side 已删除。洗牌不丢卡，但仍不留静默空操作 —— 写一条日志方便排查老前端残留调用
                if ($zn === 'side') { addLog($r, $seat, '侧边区已移除，洗牌无效'); break; }
                if (in_array($zn, ZONES)) { shuffle($r['zones'][$seat][$zn]); addLog($r, $seat, "洗牌：$zn"); }
                break;
            }
            case 'flip': {
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                $n = 0;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    // 仅自己座位：跨座位翻面会替对手翻开盖伏卡（直接泄露卡号）
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c)
                        if ($c['i'] === (int)$cid) { $r['zones'][$seat][$zn][$k]['f'] = !$c['f']; $n++; }
                }
                if ($n) addLog($r, $seat, '翻面 ' . $n);
                break;
            }
            case 'rotate': {
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    // rotate 纯粹是物理摆放（规则 144-145）。field 上 r=1 的角色 = 已行动，属规则状态，
                    // 已在上方 rotateSplit 分流掉（提示走唤醒）；这里再判一次是双保险，
                    // 防止以后新增调用入口绕过分流直接进 switch。
                    // 横置区的卡**照转**：那里本来就是横着放的暂存区，取反只是把它立起来，无规则后果。
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) {
                        foreach ($r['zones'][$seat][$zn] as $k => $c)
                            // v2.4：幻影没有 r（它不是角色、也不该被当成已行动），必须跳过 ——
                            // 否则对幻影发一次 rotate 就是一条 Undefined array key "r" 的 Warning，
                            // 而 PHP 的 Warning 会直接打进响应体，把 JSON 污染成非法格式（前端整屏白）。
                            // ?? 0 顺带兜住老快照里缺 r 的卡（原先那行同样会 Warning，只是没人发到而已）。
                            if ((int)($c['i'] ?? 0) === (int)$cid && !isset($c['g']))
                                $r['zones'][$seat][$zn][$k]['r'] = (($c['r'] ?? 0) ? 0 : 1);
                    }
                }
                break;
            }
            case 'see': { // private peek at deck top/bottom
                $n = max(1, min((int)($op['n'] ?? 1), 20));   // 下限 1：负数会得到反向切片
                $from = ($op['from'] ?? 'top') === 'bottom' ? 'bottom' : 'top';
                $deck = $r['zones'][$seat]['deck'];
                $slice = $from === 'top' ? array_slice($deck, 0, $n) : array_slice(array_reverse($deck), 0, $n);
                $secret['see'] = array_map(fn($c) => ['i' => $c['i'], 'c' => $c['c']], $slice);
                addLog($r, $seat, "查看了卡组$from " . count($slice) . ' 张');
                break;
            }
            case 'exileAll': { // TrashLogic.ExileAll
                $n = count($r['zones'][$seat]['trash']);
                $r['zones'][$seat]['exile'] = array_merge($r['zones'][$seat]['exile'], $r['zones'][$seat]['trash']);
                $r['zones'][$seat]['trash'] = [];
                addLog($r, $seat, "墓地全部移出游戏（除外区，$n 张；移出游戏的卡不能再回到任何区）");
                break;
            }
            case 'token': {
                $r['tokensUi'][] = ['id' => $r['nextId']++, 'p' => $seat, 'text' => sstr($op['text'] ?? ''), 'x' => (int)($op['x'] ?? 0), 'y' => (int)($op['y'] ?? 0)];
                break;
            }
            case 'tokenDel': {
                $id = (int)($op['id'] ?? 0);
                // 只删自己座位放置的标记：token 元素带 'p'=>seat 属主信息
                foreach ($r['tokensUi'] as $k => $tk)
                    if ($tk['id'] === $id && ($tk['p'] ?? null) === $seat) { array_splice($r['tokensUi'], $k, 1); break; }
                break;
            }
            /* ---- M2 新增 ops（全部纯函数，除随机外无副作用）---- */
            case 'stack': { // 把多张自己的卡叠到自己的目标卡上，被叠卡保留各自实例（存于目标卡 stack 数组）
                $ids = $op['ids'] ?? [];
                $onto = (int)($op['onto'] ?? 0);
                if (!is_array($ids) || $onto <= 0) break;
                // 目标卡必须属于自己（桌上叠放只叠自己的卡）；横置区的卡也要能被叠
                $tloc = null;
                foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c)
                    if ($c['i'] === $onto) { $tloc = ['zn' => $zn, 'k' => $k]; break 2; }
                if (!$tloc) break;
                $moved = 0;
                foreach ($ids as $cid) {
                    $cid = (int)$cid;
                    if ($cid === $onto) continue; // 不能把自己叠到自己上
                    // 只在自己座位内查找，禁止拖对手 hand/deck。
                    // D1：这里原本有 removeCard(...,'side',...) 的回退分支 —— side 区已删除，
                    // 该分支永远取不到卡，留着只会让人误以为侧边区还在，直接去掉。
                    // ⚠️ **exile 不在候选里**：除外区对应官方的「ゲームから取り除く」（移出游戏），
                    //    移出游戏的卡不能以任何方式回到任何区，也不该被「叠放」这种桌面操作拖回来。
                    //    主控 2026-12-08 裁决：除外区就是放「ゲームから取り除く」的卡。
                    $card = removeCard($r, $seat, 'deck', $cid) ?? removeCard($r, $seat, 'hand', $cid)
                          ?? removeCard($r, $seat, 'trash', $cid)
                          ?? removeCard($r, $seat, 'field', $cid)
                          ?? removeCard($r, $seat, TAPPED, $cid);   // 横置区的卡也要能被拿去叠
                    if (!$card) continue; // 越界/不存在/属对手：静默跳过
                    unset($card['gr'], $card['fb'], $card['et']);   // 离开 field 进入 stack[] 时清空场内能力授予/禁止标记
                    // docs/17 §9.4-1 登记「stack 未清 dq」属防御性缺口，当前不可达：
                    //   ① 取卡来源只有 deck/hand/trash/field/TAPPED 五区，不含 decl（费用卡所在区）；
                    //   ② 前端 stackMenu() 的来源列表同样排除 decl；
                    //   ③ decl 的卡要进上述任一区必须先走 move，而 move 已清 dq/g/ref/pd。
                    // 因此 $card 不可能带 dq 进 stack[]。此处刻意不 unset，保持已冻结的 op 行为不变；
                    // 若将来放开「从 decl 直接叠放」，必须同步补 unset($card['dq'],$card['g'],$card['ref'],$card['pd'])，
                    // 否则幻影字段会污染 stack[] 并被序列化给对手。
                    if (!isset($r['zones'][$seat][$tloc['zn']][$tloc['k']]['stack']))
                        $r['zones'][$seat][$tloc['zn']][$tloc['k']]['stack'] = [];
                    $r['zones'][$seat][$tloc['zn']][$tloc['k']]['stack'][] = $card;
                    $moved++;
                }
                if ($moved) addLog($r, $seat, "叠放 $moved 张到卡 $onto");
                break;
            }
            case 'modify': {
                /* 能力值修正（规则 0910 / 406「上限 127」/ docs/34 §4 第 1 批 1a）。
                   为什么必须有这一层（docs/34 §3.4 的结论）：
                     战斗判定是 `curAP > 对方 curDP`，伤害取 `元のＡＰ`（= cards.json 的 ap）。
                     两者**不是同一个量** —— 没有当前值/原始值的分离，
                     「AP＋１ 之后就打死对方」会被判错，「AP－４ 之后不会被打死」也会判错。
                   所以这里只存**修正值**（叠加在原始值上），原始 `ap` 永不改：
                     · 卡上 `md:{ap:+1,dp:-2}`，只存非零项，归零即删键
                     · 当前值 = cardStat(原始) + md + サポート 修正（battleStat 里统一算）
                     · 为什么不用 `m`：`m` 已经是「计数标记」（marker op / addMarkerBadges），
                       两者语义完全不同（一个是展示用文字计数，一个是能力值），不能共用一个键
                   参数：ids（自己的卡）+ ap/dp 增量；给 0 表示不动。
                   规则 406：能力值上限 127 —— 当前值超过就夹到 127，不报错（官方就是夹）。 */
                $ids = $op['ids'] ?? [];
                $dap = isset($op['ap']) ? (int)$op['ap'] : 0;
                $ddp = isset($op['dp']) ? (int)$op['dp'] : 0;
                $dsp = isset($op['sp']) ? (int)$op['sp'] : 0;
                if (!is_array($ids) || !$ids || ($dap === 0 && $ddp === 0 && $dsp === 0)) break;
                $n = 0;
                foreach ($ids as $cid) {
                    $cid = (int)$cid;
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c) {
                        if ((int)($c['i'] ?? 0) !== $cid) continue;
                        if (!isset($r['zones'][$seat][$zn][$k]['md']) || !is_array($r['zones'][$seat][$zn][$k]['md'])) {
                            $r['zones'][$seat][$zn][$k]['md'] = [];
                        }
                        $md = &$r['zones'][$seat][$zn][$k]['md'];
                        if ($dap !== 0) {
                            $v = (int)($md['ap'] ?? 0) + $dap;
                            if ($v === 0) unset($md['ap']); else $md['ap'] = $v;
                        }
                        if ($ddp !== 0) {
                            $v = (int)($md['dp'] ?? 0) + $ddp;
                            if ($v === 0) unset($md['dp']); else $md['dp'] = $v;
                        }
                        if ($dsp !== 0) {
                            $v = (int)($md['sp'] ?? 0) + $dsp;
                            if ($v === 0) unset($md['sp']); else $md['sp'] = $v;
                        }
                        if (!$md) unset($r['zones'][$seat][$zn][$k]['md']);   // 归零 → 连键一起删（state 干净）
                        unset($md);
                        $n++;
                    }
                }
                if ($n) {
                    $parts = [];
                    if ($dap !== 0) $parts[] = 'AP' . ($dap > 0 ? '+' : '') . $dap;
                    if ($ddp !== 0) $parts[] = 'DP' . ($ddp > 0 ? '+' : '') . $ddp;
                    if ($dsp !== 0) $parts[] = 'SP' . ($dsp > 0 ? '+' : '') . $dsp;
                    addLog($r, $seat, '能力值修正 ' . implode(' ', $parts) . ' ×' . $n
                        . '（叠加在原始值上；伤害仍取「元のＡＰ」）');
                }
                break;
            }
            case 'grantAbility': {
                $gf = grantForbidPrecheck($r, $seat, $op);
                if (isset($gf['err'])) {
                    $secret['warn'][] = ['op' => 'grantAbility', 'ids' => [], 'msg' => $gf['err']];
                    break;
                }
                $ts = $gf['seat']; $ids = $gf['ids'];
                $mode = $gf['mode']; $kind = $gf['kind']; $name = $gf['name']; $dur = $gf['dur']; $raw = $gf['raw'];
                $want = array_fill_keys($ids, true);
                foreach ($r['zones'][$ts]['field'] as $k => $c) {
                    $ci = (int)($c['i'] ?? 0);
                    if (!isset($want[$ci])) continue;
                    $list = (isset($r['zones'][$ts]['field'][$k]['gr']) && is_array($r['zones'][$ts]['field'][$k]['gr']))
                        ? $r['zones'][$ts]['field'][$k]['gr'] : [];
                    $dup = false;
                    foreach ($list as $ex) {
                        if (is_array($ex)
                            && sstr($ex['m'] ?? '') === $mode
                            && sstr($ex['k'] ?? '') === $kind
                            && sstr($ex['n'] ?? '') === $name
                            && sstr($ex['d'] ?? '') === $dur) { $dup = true; break; }
                    }
                    if (!$dup) $list[] = ['m' => $mode, 'k' => $kind, 'n' => $name, 'd' => $dur, 'raw' => $raw];
                    if ($list) $r['zones'][$ts]['field'][$k]['gr'] = $list;
                    else unset($r['zones'][$ts]['field'][$k]['gr']);
                }
                $actTxt = ($mode === 'grant') ? '获得能力' : '失去能力';
                $grpTxt = ['basic' => '基本', 'special' => '特殊', 'allBasic' => '全部基本', 'allSpecial' => '全部特殊'][$kind];
                $durTxt = ($dur === 'turn') ? '至回合结束' : '离场前';
                addLog($r, $seat, $actTxt . '（' . $grpTxt . ($name !== '' ? '「' . $name . '」' : '')
                    . '，' . $durTxt . '）：P' . $ts . ' 卡 ' . implode('、', $ids));
                break;
            }
            case 'forbidEffect': {
                $gf = grantForbidPrecheck($r, $seat, $op);
                if (isset($gf['err'])) {
                    $secret['warn'][] = ['op' => 'forbidEffect', 'ids' => [], 'msg' => $gf['err']];
                    break;
                }
                $ts = $gf['seat']; $ids = $gf['ids'];
                $flag = $gf['flag']; $dur = $gf['dur']; $ws = sstr($gf['ws'] ?? '');
                // 逐卡写 fb 的那段循环已抽成 forbidApply()（S2b-4 起与宣言型能力自动结算共用）
                forbidApply($r, $ts, $ids, $flag, $dur, $ws);
                $flagTxt = [
                    'noBattle' => '不能指定为战斗参加角色',
                    'noTargetOpp' => '不能成为对方事件/特殊能力的目标',
                    'noWakeup' => 'ウェイクアップ不回未行动',
                    'noMove' => '不能被移动',
                ][$flag];
                $durTxt = forbidDurLabel($dur);
                addLog($r, $seat, '禁止标记（' . $flagTxt . '，' . $durTxt . '）：P' . $ts . ' 卡 ' . implode('、', $ids));
                break;
            }
            case 'marker': { // 卡实例加计数标记 m:{text:count}，count 归零时移除（仅限自己的卡）
                $ids = $op['ids'] ?? [];
                $text = mb_substr(sstr($op['text'] ?? ''), 0, 16); // WARN-10：文本长度限制
                $delta = (int)($op['delta'] ?? 0);
                if (!is_array($ids) || $text === '' || $delta === 0) break;
                $n = 0;
                foreach ($ids as $cid) {
                    $cid = (int)$cid;
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c) {
                        if ($c['i'] === $cid) {
                            if (!isset($r['zones'][$seat][$zn][$k]['m'])) $r['zones'][$seat][$zn][$k]['m'] = [];
                            $cur = (int)($r['zones'][$seat][$zn][$k]['m'][$text] ?? 0) + $delta;
                            if ($cur <= 0) unset($r['zones'][$seat][$zn][$k]['m'][$text]);
                            else $r['zones'][$seat][$zn][$k]['m'][$text] = $cur;
                            $n++;
                        }
                    }
                }
                if ($n) addLog($r, $seat, "标记 $text " . ($delta > 0 ? '+' : '') . "$delta ×$n");
                break;
            }
            case 'reveal': { // 把指定的「自己」卡（含手牌）临时公开给对手/观战，expiresRev 前可见，过期后 sanitize 重新隐藏
                $ids = $op['ids'] ?? [];
                $dur = (int)($op['dur'] ?? 100);
                $dur = max(1, min($dur, 1000)); // WARN-7：上限 1000，防整数溢出
                if (!is_array($ids)) break;
                if (!isset($r['revealed'])) $r['revealed'] = [];
                $exp = $r['rev'] + $dur;
                $n = 0;
                foreach ($ids as $cid) {
                    $cid = (int)$cid;
                    // 只允许公开自己的牌：定位所属座位，属对手则跳过（信息隐藏铁律）
                    $owner = null;
                    foreach (['1', '2'] as $p) foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$p][$zn] as $c)
                        if ($c['i'] === $cid) { $owner = $p; break 2; }
                    if ($owner === null || $owner !== $seat) continue; // 不存在或属对手：静默跳过
                    $found = false;
                    foreach ($r['revealed'] as $k => $rv) if ((int)$rv['id'] === $cid) { $r['revealed'][$k]['expiresRev'] = $exp; $found = true; break; }
                    if (!$found) $r['revealed'][] = ['id' => $cid, 'bySeat' => $seat, 'expiresRev' => $exp];
                    $n++;
                }
                if ($n) addLog($r, $seat, "公开 $n 张（至 rev " . $exp . "）");
                break;
            }
            case 'roll': { // 骰子：结果进 log，双方均可见（公开信息）
                $n = (int)($op['n'] ?? 6);
                if ($n < 2) $n = 2; if ($n > 100) $n = 100;
                $res = random_int(1, $n);
                addLog($r, $seat, "掷骰子 D$n = $res");
                break;
            }
            case 'coin': { // 硬币：结果进 log，双方均可见
                $res = random_int(0, 1) ? '表' : '裏';
                addLog($r, $seat, "抛硬币 = $res");
                break;
            }
            case 'undo': { // 回退本座位最近一次自己发起的 op
                if (empty($r['hist'][$seat])) { addLog($r, $seat, '无可撤销的操作'); break; }
                $snap = array_pop($r['hist'][$seat]);
                // BLOCKER-1：快照之后若有任意座位操作过（opSeq 已变化），拒绝撤销，避免回滚他人操作
                if (($snap['s1'] ?? $r['opSeq']['1']) !== $r['opSeq']['1'] || ($snap['s2'] ?? $r['opSeq']['2']) !== $r['opSeq']['2']) {
                    $r['hist'][$seat][] = $snap; // 压回栈，保留后续再撤销可能
                    addLog($r, $seat, '期间有其他操作，无法撤销');
                    break;
                }
                $r['zones'] = $snap['z'];
                $r['revealed'] = $snap['rv'];
                $r['tokensUi'] = $snap['tk'] ?? []; // WARN-6：一并恢复 token
                // 老快照没有 'wu'（v1.2 之前压的）→ 退回空名单，不要因为少了这个键而 Notice
                $r['wakeup'] = (isset($snap['wu']) && is_array($snap['wu']))
                    ? $snap['wu'] : ['1' => [], '2' => []];
                foreach (['1', '2'] as $_p) if (!isset($r['wakeup'][$_p]) || !is_array($r['wakeup'][$_p])) $r['wakeup'][$_p] = [];
                // turn 同理：老快照（v1.3 之前压的）没有 'tn'，
                // 走 ensureTurn 的规整路径而不是硬写默认值，省得以后加字段再漏一处。
                if (isset($snap['tn']) && is_array($snap['tn'])) { $r['turn'] = $snap['tn']; ensureTurn($r); }
                // chain 同理：v4.0 之前压的快照没有 'ch'，那种情况下**不动**当前链
                // （退回 null 会把玩家正在走的链凭空清空）；有 'ch' 就整块还原。
                if (array_key_exists('ch', $snap)) $r['chain'] = $snap['ch'];
                // 能力使用次数同理：v4.0 P2 之前压的快照没有 'au'，那时**不动**当前计数
                // （退回空表会把玩家本回合已用的次数凭空清零 → 可以无限用「1 回合 1 次」的能力）。
                if (array_key_exists('au', $snap)) $r['abilityUse'] = is_array($snap['au']) ? $snap['au'] : [];
                // 对局级计数同理：老快照没有 'gu' 时**不动**当前值（退回空会把整局已用次数凭空清零）。
                if (array_key_exists('gu', $snap) && is_array($snap['gu'])) $r['gameUse'] = $snap['gu'];
                ensureGameUse($r);
                // 胜负判定同理：老快照没有 'ov' 时**不动**当前值（退回 null 会把已结束的对局凭空盘活）。
                if (array_key_exists('ov', $snap)) $r['over'] = $snap['ov'];
                // マリガン已用标记同理：老快照没有 'mg' 时**不动**（否则撤销会凭空给回换牌机会）
                if (array_key_exists('mg', $snap)) $r['mulligan'] = is_array($snap['mg']) ? $snap['mg'] : [];
                // 予約 / 战斗同理：老快照没有 'rs'/'bt' 时**不动**当前值（退回空会把进行中的状态凭空抹掉）。
                if (array_key_exists('rs', $snap)) $r['reserve'] = is_array($snap['rs']) ? $snap['rs'] : [];
                if (array_key_exists('bt', $snap)) $r['battle'] = $snap['bt'];
                if (array_key_exists('tr', $snap)) $r['triggers'] = is_array($snap['tr']) ? $snap['tr'] : [];
                if (array_key_exists('ts', $snap)) {
                    $r['triggerState'] = is_array($snap['ts']) ? $snap['ts'] : ['once' => [], 'recovery' => []];
                }
                ensureTriggers($r);
                // S1：selection 同理 —— 老快照没有 'sl' 时**不动**当前值（退回 null 会把正在
                // 等待的选择凭空抹掉）；有 'sl' 就整块还原（null = 清空，数组 = 恢复待答态）。
                if (array_key_exists('sl', $snap)) {
                    $r['selection'] = is_array($snap['sl']) ? $snap['sl'] : null;
                }
                // zones 可能退回到「缓存里没有的旧卡组」→ 标记失效；下一次需要卡数据的 op 重建。
                // 保留 map：卡记录是静态的，重建时只补差集。
                unset($r['cardDataOk']);
                $r['opSeq'][$seat]--;               // 回退本座位操作计数，支持连续 undo
                addLog($r, $seat, '撤销上一步');
                break;
            }
            /* ── S1 选目标结算（docs/45 §4.5）───────────────────────────────
               玩家已明确选择 → 结清 selection、用保存的 ctx 继续执行。服务端在这里**不选**任何
               目标，只按 ids 里玩家给的那个 i 执行。合法性已在压快照前由 selectionPrecheck 校验。 */
            case 'selectTarget': {
                $sel = $r['selection'];
                $selKind = sstr($sel['kind'] ?? 'card');
                $selMode = sstr($sel['mode'] ?? '');
                $ctx = (isset($sel['ctx']) && is_array($sel['ctx'])) ? $sel['ctx'] : [];
                // 成功即结清：先存 ctx 再 unset，防重入 / 轮询重复弹窗（前端按 sel.id 去重）。
                $r['selection'] = null;
                $tag = '目标选择结算：';

                // T-049：selection.kind='slot'（mode='col'）选列结算（CH-0321/A「局地地震」等）
                if ($selKind === 'slot' && $selMode === 'col') {
                    $cols = is_array($op['cols'] ?? null) ? array_values($op['cols']) : [];
                    $pickedCol = isset($cols[0]) && is_int($cols[0]) ? $cols[0] : -1;
                    $pickedCand = null;
                    foreach (($sel['candidates'] ?? []) as $cd) {
                        if (is_array($cd) && (int)($cd['col'] ?? -1) === $pickedCol) { $pickedCand = $cd; break; }
                    }
                    $fSpec = (isset($ctx['forbidSpec']) && is_array($ctx['forbidSpec'])) ? $ctx['forbidSpec'] : null;
                    $ab = (isset($ctx['ability']) && is_array($ctx['ability'])) ? $ctx['ability'] : [];
                    $an = sstr($ab['name'] ?? '');
                    $who = sstr($fSpec['who'] ?? '');
                    if ($pickedCand !== null && $fSpec !== null && in_array($who, ['pickedCol', 'pickedColOpp'], true)) {
                        $anchor = (isset($pickedCand['anchor']) && is_array($pickedCand['anchor'])) ? $pickedCand['anchor'] : [];
                        $aSeat = sstr($anchor['seat'] ?? '');
                        $aSlot = sstr($anchor['slot'] ?? '');
                        $lbl = sstr($pickedCand['label'] ?? ('列 ' . $pickedCol));
                        $onlySeat = ($who === 'pickedColOpp') ? chainSeat($seat) : '';
                        $targets = ($aSeat !== '' && $aSlot !== '') ? colForbidTargets($r, $aSeat, $aSlot, $fSpec, $onlySeat) : [];
                        $flag = sstr($fSpec['flag'] ?? '');
                        $dur = sstr($fSpec['dur'] ?? '');
                        $wsSpec = sstr($fSpec['ws'] ?? '');
                        $flagTxt = [
                            'noBattle' => '不能指定为战斗参加角色',
                            'noTargetOpp' => '不能成为对方事件/特殊能力的目标',
                            'noWakeup' => 'ウェイクアップ不回未行动',
                            'noMove' => '不能被移动',
                        ][$flag] ?? $flag;
                        $durTxt = forbidDurLabel($dur);
                        $srcLbl = (sstr($sel['source'] ?? '') === 'event') ? '事件自动结算' : '能力自动结算';
                        if (!$targets) {
                            addLog($r, $seat, $srcLbl . ($an !== '' ? '「' . $an . '」' : '')
                                . '：所选「' . $lbl . '」无正面角色，本次无标记', 'activation');
                        } else {
                            foreach ($targets as $t) {
                                $tSeat = sstr($t['seat']);
                                $effWs = resolveWakeupSeat($wsSpec, $seat, $tSeat);
                                forbidApply($r, $tSeat, [(int)$t['i']], $flag, $dur, $effWs);
                            }
                            addLog($r, $seat, $srcLbl . ($an !== '' ? '「' . $an . '」' : '')
                                . '：所选「' . $lbl . '」' . count($targets) . ' 名角色获得「' . $flagTxt . '」（' . $durTxt . '）', 'activation');
                            // 对齐 CH-0321 官方 QA：战斗中若攻击角色被标记 noBattle，攻击宣言失败、战斗中断。
                            // 仅在 defend / battle 阶段触发，不强行篡改已进入结算窗口（result）的战斗。
                            if ($flag === 'noBattle') {
                                $b = battleOf($r);
                                if ($b !== null && in_array(sstr($b['ph'] ?? ''), ['defend', 'battle'], true)) {
                                    $atkSeat = sstr($b['seat'] ?? '');
                                    $atkI = (int)($b['a'] ?? 0);
                                    foreach ($targets as $t) {
                                        if (sstr($t['seat']) === $atkSeat && (int)$t['i'] === $atkI) {
                                            $r['battle'] = null;
                                            addLog($r, $seat, '攻击角色已不能指定为战斗参加角色，攻击宣言失败，战斗中断', 'activation');
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        $rawTxt = sstr($sel['raw'] ?? '');
                        if ($rawTxt !== '') addLog($r, $seat, '需手动处理：' . $rawTxt, 'activation');
                    }
                    break;
                }

                // T-066（Q2=A）：selection.kind='slot'（mode='cell'）选格结算（位移系基本能力）
                // 合法性（cells 数量/在候选内/类型）已由 selectionPrecheck 在压快照前校验。
                if ($selKind === 'slot' && $selMode === 'cell') {
                    $cells = is_array($op['cells'] ?? null) ? array_values($op['cells']) : [];
                    $pickedSlot = (isset($cells[0]) && is_string($cells[0])) ? strtoupper($cells[0]) : '';
                    $mv = (isset($ctx['move']) && is_array($ctx['move'])) ? $ctx['move'] : [];
                    $mvI = (int)($mv['i'] ?? 0);
                    $mvName = sstr($mv['name'] ?? '');
                    $mvKind = sstr($mv['kind'] ?? '');
                    $mvN = (int)($mv['n'] ?? -1);
                    $mvErr = ($mvI > 0 && $pickedSlot !== '')
                        ? moveAbilityResolve($r, $seat, $mvI, $pickedSlot, $mvKind, $mvName, $mvN)
                        : '无法执行该选择';
                    if ($mvErr !== '') {
                        $rawTxt = sstr($sel['raw'] ?? '');
                        addLog($r, $seat, '需手动处理：' . ($rawTxt !== '' ? $rawTxt : $mvErr), 'activation');
                    }
                    triggerResolveAll($r, $seat, 'immediate');
                    break;
                }

                $ids = is_array($op['ids'] ?? null) ? array_values($op['ids']) : [];
                $chosen = (int)($ids[0] ?? 0);
                // T-053 / T-055：事件卡与能力单目标 forbid 结算，以及 EV-0760「除外对手墓地角色 + 同名角色 noBattle」
                if (isset($ctx['forbidSpec']) && is_array($ctx['forbidSpec']) && sstr($ctx['forbidSpec']['who'] ?? '') === 'exileOppTrashSameName') {
                    $fSpec = $ctx['forbidSpec'];
                    $ab = (isset($ctx['ability']) && is_array($ctx['ability'])) ? $ctx['ability'] : [];
                    $an = sstr($ab['name'] ?? '');
                    $opp = chainSeat($seat);
                    $exiled = null;
                    foreach (($r['zones'][$opp]['trash'] ?? []) as $tk => $tc) {
                        if ((int)($tc['i'] ?? 0) === $chosen) {
                            $exiled = $tc;
                            array_splice($r['zones'][$opp]['trash'], $tk, 1);
                            break;
                        }
                    }
                    if ($exiled !== null) {
                        $exiled['f'] = true; $exiled['r'] = 0;
                        $r['zones'][$opp]['exile'][] = $exiled;
                        $exCid = sstr($exiled['c'] ?? '');
                        $hitCnt = 0;
                        foreach (['1', '2'] as $ts) {
                            foreach (($r['zones'][$ts]['field'] ?? []) as $fc) {
                                if (!is_array($fc) || empty($fc['f'])) continue;
                                $fLay = sstr($fc['layer'] ?? '');
                                if ($fLay === '') $fLay = cardLayer(sstr($fc['c'] ?? ''));
                                if ($fLay !== 'char') continue;
                                if (!roomSameName($r, sstr($fc['c'] ?? ''), $exCid)) continue;
                                $fi = (int)($fc['i'] ?? 0);
                                $hitCnt += forbidApply($r, $ts, [$fi], sstr($fSpec['flag'] ?? 'noBattle'), sstr($fSpec['dur'] ?? 'turn'));
                                battleAbortIfNoBattle($r, $seat, $ts, $fi);
                            }
                        }
                        addLog($r, $seat, '事件自动结算「' . $an . '」：P' . $opp . ' 墓地卡 ' . $chosen
                            . '（' . $exCid . '）→ 除外；双方同名正面角色 ' . $hitCnt . ' 名获得「不能指定为战斗参加角色」（至回合结束）', 'activation');
                    } else {
                        $rawTxt = sstr($sel['raw'] ?? '');
                        if ($rawTxt !== '') addLog($r, $seat, '需手动处理：' . $rawTxt, 'activation');
                    }
                } elseif (isset($ctx['forbidSpec']) && is_array($ctx['forbidSpec']) && sstr($ctx['forbidSpec']['who'] ?? '') === 'pickedCard') {
                    $fSpec = $ctx['forbidSpec'];
                    $ab = (isset($ctx['ability']) && is_array($ctx['ability'])) ? $ctx['ability'] : [];
                    $an = sstr($ab['name'] ?? '');
                    $candSeat = '';
                    $candCid = '';
                    foreach (($sel['candidates'] ?? []) as $cd) {
                        if (is_array($cd) && (int)($cd['i'] ?? 0) === $chosen) {
                            $candSeat = sstr($cd['seat'] ?? '');
                            $candCid = sstr($cd['c'] ?? '');
                            break;
                        }
                    }
                    $flag = sstr($fSpec['flag'] ?? '');
                    $dur = sstr($fSpec['dur'] ?? '');
                    $wsSpec = sstr($fSpec['ws'] ?? '');
                    $flagMap = [
                        'noBattle' => '不能指定为战斗参加角色',
                        'noTargetOpp' => '不能成为对方事件/特殊能力的目标',
                        'noWakeup' => 'ウェイクアップ不回未行动',
                        'noMove' => '不能被移动',
                    ];
                    $flagTxt = $flagMap[$flag] ?? $flag;
                    $durTxt = forbidDurLabel($dur);
                    $srcEnum = sstr($sel['source'] ?? '');
                    $srcKind = ($srcEnum === 'trigger') ? '诱発自动结算'
                             : (($srcEnum === 'ability') ? '能力自动结算' : '事件自动结算');
                    $logK = ($srcEnum === 'trigger') ? 'trigger' : 'activation';
                    $effWs = resolveWakeupSeat($wsSpec, $seat, $candSeat);
                    if ($candSeat !== '' && $chosen > 0 && forbidApply($r, $candSeat, [$chosen], $flag, $dur, $effWs) > 0) {
                        addLog($r, $seat, $srcKind . ($an !== '' ? '「' . $an . '」' : '')
                            . '：P' . $candSeat . ' 卡 ' . $chosen . ' 获得「' . $flagTxt . '」（' . $durTxt . '）', $logK);
                        // T-062：CH-0070「ピピピ」同步给源角色自己上 nextWakeup(ws=own)
                        if (isset($fSpec['selfForbid']) && is_array($fSpec['selfForbid'])) {
                            $sf = $fSpec['selfForbid'];
                            $srcI = (int)($ab['i'] ?? 0);
                            $sfFlag = sstr($sf['flag'] ?? '');
                            $sfDur = sstr($sf['dur'] ?? '');
                            $sfWs = resolveWakeupSeat(sstr($sf['ws'] ?? 'own'), $seat, $seat);
                            if ($srcI > 0 && $sfFlag !== '' && $sfDur !== ''
                                && forbidApply($r, $seat, [$srcI], $sfFlag, $sfDur, $sfWs) > 0) {
                                addLog($r, $seat, $srcKind . ($an !== '' ? '「' . $an . '」' : '')
                                    . '（自身）：P' . $seat . ' 卡 ' . $srcI . ' 获得「'
                                    . ($flagMap[$sfFlag] ?? $sfFlag) . '」（' . forbidDurLabel($sfDur) . '）', $logK);
                            }
                        }
                        // CH-5529「電撃」：整局内同一玩家的「電撃」不能再指定同名角色
                        if (sstr($fSpec['target'] ?? '') === 'oppCharNotUsedDengeki') {
                            $ne = roomNameEntry($r, $candCid);
                            if ($ne !== null) gameEffectMark($r, 'dengeki|' . $seat . '|' . $ne['n']);
                        }
                        // CH-5529 / CH-2947·B：结算后源角色失去该特殊能力
                        $loseAfter = sstr($fSpec['loseAfter'] ?? '');
                        if ($loseAfter !== '' && $an !== '') {
                            abilityLoseMark($r, $seat, (int)($ab['i'] ?? 0), $an, $loseAfter);
                        }
                        if ($flag === 'noBattle') {
                            battleAbortIfNoBattle($r, $seat, $candSeat, $chosen);
                        }
                    } else {
                        $rawTxt = sstr($sel['raw'] ?? '');
                        if ($rawTxt !== '') addLog($r, $seat, '需手动处理：' . $rawTxt, 'activation');
                    }
                } elseif (isset($ctx['ability']) && is_array($ctx['ability'])) {
                    // ctx.ability 支路（能力条目选完目标后执行）：把玩家选的 i 作为效果主体交给
                    // applyEffect 或等价路径 —— 目标由玩家定，服务端只做合法性校验 + 结算。
                    $ab = $ctx['ability'];
                    $ast = (isset($ctx['ast']) && is_array($ctx['ast'])) ? $ctx['ast']
                         : (isset($ab['ast']) && is_array($ab['ast']) ? $ab['ast'] : ['type' => 'unknown', 'raw' => '']);
                    $item = ['seq' => (int)($ab['seq'] ?? 0), 'seat' => $seat, 'i' => $chosen,
                             'cards' => [], 'card' => sstr($ab['cid'] ?? ''), 'layer' => 'other',
                             'dst' => null, 'needsCost' => false, 'paid' => true, 'ast' => $ast];
                    if (function_exists('applyEffect')) applyEffect($r, $seat, $item);
                    addLog($r, $seat, $tag . '已按选择结算能力目标 ' . $chosen, 'activation');
                } elseif (isset($ctx['steps']) && is_array($ctx['steps'])) {
                    // ctx.steps 支路（诱发等逐句）：沿用 triggerExecStep，每句都过 triggerCanAutoStep。
                    $trig = (isset($ctx['trig']) && is_array($ctx['trig'])) ? $ctx['trig'] : [];
                    $trig['cidI'] = $chosen;
                    $stepCtx = ['lastDiscard' => []];
                    foreach ($ctx['steps'] as $st) {
                        if (!is_array($st)) continue;
                        if (function_exists('triggerCanAutoStep') && !triggerCanAutoStep($st, $r, $seat, $chosen)) continue;
                        if (function_exists('triggerExecStep')) triggerExecStep($r, $seat, $st, $trig, $tag, $stepCtx);
                    }
                    addLog($r, $seat, $tag . '已按选择结算目标 ' . $chosen, 'trigger');
                } else {
                    // 没有可执行上下文（构造期就异常）：不猜，原文交回玩家。
                    $rawTxt = sstr($sel['raw'] ?? '');
                    if ($rawTxt !== '') addLog($r, $seat, '需手动处理：' . $rawTxt, 'activation');
                }
                break;
            }
            case 'janken': {
                $ch = (int)($op['choice'] ?? 0);
                if ($ch >= 1 && $ch <= 3) { $r['janken'][$seat] = $ch; jankenCheck($r); }
                break;
            }
            case 'surrender': {
                $winner = ($seat === '1') ? '2' : '1';
                $r['over'] = ['loser' => $seat, 'reason' => 'surrender'];
                addLog($r, $seat, 'P' . $seat . ' 认输 → P' . $winner . ' 获胜（对局结束）');
                break;
            }
            case 'restart': { // SettingsButton.RequestRebattle
                $r['zones'] = ['1' => newZones(), '2' => newZones()];
                $r['first'] = 0; $r['janken'] = ['1' => null, '2' => null]; $r['tokensUi'] = [];
                $r['hist'] = ['1' => [], '2' => []]; $r['revealed'] = []; // WARN-6：清空撤销栈与公开记录
                $r['wakeup'] = ['1' => [], '2' => []];
                // turn 一并重置：重新开局后还停在「回合 7・结束阶段」的话，
                // 阶段条会显示一个和牌桌完全对不上的回合数，玩家会以为规则引擎算错了。
                $r['turn'] = ['no' => 1, 'tp' => '1', 'phase' => 'start', 'drawn' => false,
                              'mainPri' => '1', 'mainPass' => ['1' => false, '2' => false],
                              // 重新开局 → 回合开始的重置确认一并清掉（否则弹窗会对着空牌桌问「要不要重置」）
                              'pending' => null];
                // v4.0：重新开局必须把连锁一并清掉 —— 链里的 i 全都指向刚被清空的 zones，
                // 留着它就是一条「点结算抽不到牌、点支付付不了费」的死链，玩家只会以为按钮坏了。
                $r['chain'] = null;
                $r['triggers'] = [];
                $r['triggerState'] = ['once' => [], 'recovery' => []];
                $r['selection'] = null;   // S1：重开局也清掉待答目标（否则指向已不存在的卡）
                // 重新开局清掉上一局胜负（认输 / 卡组抽空）—— 否则新局一开始就顶着「已结束」
                $r['over'] = null;
                // 全场清空 → 房间级卡缓存也清掉（下一次 init 之前不会再有卡）
                $r['cardData'] = [];
                unset($r['cardDataOk']);
                cardMetaApply([]);
                addLog($r, $seat, '请求重新开局');
                break;
            }
            case 'turnEnd': { // スタートフェーズ終了（规则 997 附近的流程）：清空本回合的唤醒指定名单
                // 只清自己座位：对手的唤醒是他自己的回合行为，替他清等于帮他违规多摇一次。
                $r['wakeup'][$seat] = [];
                addLog($r, $seat, '回合结束，唤醒计数重置');
                break;
            }
            /* ---------- v1.3 回合 / 阶段流程（规则 944-1066） ----------
               设计前提：本项目是**手动桌面 + 规则辅助**，这一组 op 全是「玩家自己宣布」，不是裁决器。
               服务端只负责把状态搬对、把日志写清。
               ⚠️ 2026-12-24 裁决（docs/46 §3.4）后有一处例外：**auto 模式**下回合开始由服务端
               自动抽牌 + 弹重置确认（见 case 'turnPass' 与 wakeupAll / wakeupSkip / wakeupDone）。
               manual 模式（纯手动桌面）的老流程**一字不变**。 */
            case 'phaseNext': {
                $ph = sstr($r['turn']['phase'] ?? 'start');
                // 已在 end 的情况在上方前置分流里就 continue 了，这里再兜一次是双保险
                // （防止以后新增调用入口绕过前置校验直接进 switch）。
                if ($ph === 'end') break;
                // S1：换阶段即清理未结清的选择，防玩家不答永久卡住（docs/45 §4.5 生命周期）。
                $r['selection'] = null;
                $tpNow = sstr($r['turn']['tp'] ?? '1');
                $no = (int)($r['turn']['no'] ?? 1);
                if ($ph === 'start') {
                    // start → main 的整套动作抽在 startPhaseToMain() 里，
                    // wakeupAll / wakeupDone 走同一条路径（不许复制第二份）。
                    startPhaseToMain($r, $seat);
                    break;
                }
                /* main 阶段（规则 0522 手顺 3-7）：
                   TP 结束自己的宣言 → **NTP 先获得一次「结束主阶段」的选择**（手顺 4）；
                   NTP 选择结束 → 7（主阶段结束）；NTP 选择不结束 → 5（NTP 宣言）→ 6 回到 2。
                   auto 模式按这条流转；manual 模式维持旧行为（直接 main → end，纯手动桌面不折腾）。 */
                if (roomIsAuto($r)) {
                    $priNow = sstr($r['turn']['mainPri'] ?? $tpNow);
                    $ntp = chainSeat($tpNow);
                    if ($seat === $tpNow && $priNow === $tpNow) {
                        $r['turn']['mainPri'] = $ntp;
                        $r['turn']['mainPass'][$ntp] = false;
                        addLog($r, $seat, '【回合' . $no . '】TP(P' . $tpNow . ')：TP 结束主阶段宣言'
                            . ' → 开放 P' . $ntp . ' 的主阶段宣言窗口');
                        break;
                    }
                    $r['turn']['mainPass'][$seat] = true;
                    $r['turn']['phase'] = 'end';
                    $r['turn']['mainPri'] = $tpNow;
                    addLog($r, $seat, '【回合' . $no . '】TP(P' . $tpNow . ')：'
                        . phaseLabel('main') . ' → ' . phaseLabel('end') . '（双方均结束主阶段）');
                    $nTurnEnd = triggerOnTurnTiming($r, $tpNow, 'turn_end', ['ターン終了時', '自ターン終了時']);
                    if ($nTurnEnd > 0) triggerResolveAll($r, $tpNow, 'immediate');
                    break;
                }
                $next = 'end';
                $r['turn']['phase'] = $next;
                // 日志必须带「回合 / TP / フェイズ名」三样字样：前端阶段条与测试都按这些字断言。
                addLog($r, $seat, '【回合' . $no . '】TP(P' . $tpNow . ')：'
                    . phaseLabel($ph) . ' → ' . phaseLabel($next));
                $nTurnEnd = triggerOnTurnTiming($r, $tpNow, 'turn_end', ['ターン終了時', '自ターン終了時']);
                if ($nTurnEnd > 0) triggerResolveAll($r, $tpNow, 'immediate');
                break;
            }
            case 'turnPass': {
                // 交棒（规则 980/983）：TP 变更 = 新回合开始。顺序是「先记旧的 no/tp 写日志，再改状态」。
                $tp = sstr($r['turn']['tp'] ?? '1');
                $no = (int)($r['turn']['no'] ?? 1);
                // 非 TP 发起已在上方前置分流里 continue，这里再兜一次。
                if ($tp !== $seat) break;
                // S1：交棒即清理未结清的选择，防玩家不答永久卡住（docs/45 §4.5 生命周期）。
                $r['selection'] = null;
                // 旧 TP 的回合结束时机（docs/43 T7-D5）
                $nTurnEnd = triggerOnTurnTiming($r, $tp, 'turn_end', ['ターン終了時', '自ターン終了時']);
                if ($nTurnEnd > 0) triggerResolveAll($r, $tp, 'immediate');
                // S2a：必须在 turn_end 诱发解决之后、TP 切换之前清除双方场上 dur='turn' 的 gr/fb。
                clearTurnGrFb($r, $tp);
                $r['turn']['no'] = $no + 1;
                $r['turn']['tp'] = ($tp === '1') ? '2' : '1';
                $r['turn']['phase'] = 'start';
                // 新回合的「本回合牌库受伤」计数清零（docs/43 T7-D2）
                $r['turn']['deckDmg'] = ['1' => 0, '2' => 0];
                // 新回合 = 新的抽牌手順可用了。漏掉这一行就是「第二回合起再也抽不了牌」的静默死锁。
                $r['turn']['drawn'] = false;
                // 新回合的主阶段宣言权重新归新 TP，双方的「已放弃」清零。
                $r['turn']['mainPri'] = $r['turn']['tp'];
                $r['turn']['mainPass'] = ['1' => false, '2' => false];
                // 只清**自己**的唤醒名单：替对手清 = 帮他绕过 997。
                $r['wakeup'][$seat] = [];
                /* 登場ターン制限 在自己回合开始时解除（规则 1438 NOTES「通常は自ターン開始時に情報は消失」）。
                   清的是**新 TP**（也就是刚接手回合的那一方）场上的角色：
                   他上一回合登场的角色，现在轮到他自己的新回合 → 限制该消失了。
                   ⚠️ 不能清 $seat（交棒的旧 TP）：那会让他刚登场的角色立刻失去限制，
                      等于凭空多打一次。 */
                clearJustPlayed($r, sstr($r['turn']['tp']));
                addLog($r, $seat, '【回合' . $no . '】TP(P' . $tp . ')：回合结束 → 交棒给 P'
                    . $r['turn']['tp'] . '（回合' . $r['turn']['no'] . ' ' . phaseLabel('start') . '）');
                // 新 TP 的回合开始时点（docs/43 T7-D5）
                $nTurnStart = triggerOnTurnTiming($r, sstr($r['turn']['tp']), 'turn_start',
                    ['ターン開始時', '自ターン開始時']);
                if ($nTurnStart > 0) triggerResolveAll($r, sstr($r['turn']['tp']), 'immediate');
                turnStartGameStack($r, sstr($r['turn']['tp']));  // 新 TP 的 IT-0278 累加
                /* ── 2026-12-24 裁决（docs/46 §3.4 3-A / 3-B）：auto 模式下回合开始由服务端自动执行 ──
                   ① 自动抽牌（规则 1005/1007 强制、1011 先攻首回合 1 张）—— **由新 TP 抽**，
                      抽牌逻辑与 op 'warmup' 共用 warmupDraw()（一份实现，不许两份）。
                   ② 建 pending：等新 TP 回答「是否自动重置全部」（弹窗由前端发 wakeupAll / wakeupSkip / wakeupDone）。
                   🚨 **自动抽完不进 main**：phase 停在 start，响应窗口由 pending 承担 ——
                      这正面回应了 2026-10-30 旧禁令的技术理由（自动抽牌会替玩家决定响应窗口）：
                      抽完仍然给玩家一个必须回答的窗口，对应权先给新 TP。
                   ⚠️ **manual 模式（纯手动桌面）完全不走这一段**：老流程一字不变
                      （玩家自己点抽牌按钮 + 自己点下一阶段）。 */
                if (roomIsAuto($r)) {
                    $newTp = sstr($r['turn']['tp'] ?? '1');
                    // 先攻首回合只抽 1 张（规则 1011）；交棒后的回合 no>=2，故此处恒为 2 张。
                    $nAuto = (sstr($r['first'] ?? '') === $newTp && (int)($r['turn']['no'] ?? 1) === 1) ? 1 : 2;
                    warmupDraw($r, $newTp, $nAuto, '回合开始：抽牌');
                    $r['turn']['pending'] = [
                        'type' => 'wakeup',       // 等待「重置确认」
                        'seat' => $newTp,          // 需要决策的座位（新 TP）
                        'ts'   => (int)round(microtime(true) * 1000),
                    ];
                }
                break;
            }
            case 'warmup': {
                // 规则 1005：抽牌 = 卡组から 2 枚抽牌（**强制**，1007 —— 强制的是玩家不能跳过这一步；
                // 2026-12-24 裁决后 auto 模式允许服务端自动抽，见 case 'turnPass'，manual 模式仍由玩家点按钮）。
                // 规则 1011：先攻プレイヤーの 1 回合目だけ 1 枚。
                // 先攻判定复用既有的 janken 结果 $r['first']，不另起一套首回合标记。
                $no = (int)($r['turn']['no'] ?? 1);
                $n = (sstr($r['first'] ?? '') === (string)$seat && $no === 1) ? 1 : 2;
                // 抽牌逻辑抽在 warmupDraw() 里，与「回合开始自动抽牌」共用同一份。
                warmupDraw($r, $seat, $n, '抽牌');
                break;
            }
            case 'mulligan': {
                /* 规则 934-935：マリガン（引き直し）
                   - **每人只能 1 次**；手牌**全部**回卡组 → 洗牌 → 重新抽**同样张数**
                   - 规则原文有「手札にリーダーが含まれる場合，留 Leader 抽 6」的分支，
                     但本作**无 Leader 层**（AGENTS §0：统一 7 张），所以只保留「全部回去、抽回同数」。
                   ⚠️ 三条拒绝理由在 `mulliganPrecheck()`（压快照之前），
                      保证「被拒不压快照」的全局约定不被破坏。这里只做执行。 */
                $hand = $r['zones'][$seat]['hand'] ?? [];
                $n = count($hand);
                $deck = $r['zones'][$seat]['deck'] ?? [];
                // 回卡组后就是牌库里的卡，不再是「正面手牌」→ f 必须清掉，
                // 否则以后抽到它会带着一个不该有的正面标记（盖伏判定会出错）。
                foreach ($hand as $c) { $c['f'] = false; $deck[] = $c; }
                shuffle($deck);
                $newHand = array_splice($deck, 0, $n);
                foreach ($newHand as $k => $c) $newHand[$k]['f'] = true;   // 抽到手牌即正面
                $r['zones'][$seat]['deck'] = $deck;
                $r['zones'][$seat]['hand'] = $newHand;
                $r['mulligan'][$seat] = true;
                addLog($r, $seat, "マリガン：手牌 $n 张回卡组、洗牌、重新抽 $n 张");
                break;
            }
            case 'handAdjust': {
                /* 规则 1055-1060：手牌调整 —— 结束阶段把手札弃到 7 张以下。
                   2026-12-10：改成**玩家自选**（`ids`），不再从数组头部机械截取。
                   「从头弃」= 服务端替玩家决定弃哪几张，违反「不猜」原则（AGENTS 同款纪律：
                   handAdjust 之所以长期没有按钮，就是因为旧实现会自动替玩家选牌）。
                   manual 模式保留旧行为（无 ids 时从头弃），老客户端/老房间不至于卡死。 */
                $handNow = $r['zones'][$seat]['hand'] ?? [];
                $over = count($handNow) - 7;
                if ($over <= 0) {   // 不需要调整也要写日志：否则玩家按了按钮没有任何反馈，会以为按钮坏了
                    addLog($r, $seat, '手牌调整：无需弃置（手牌 ' . count($handNow) . ' 张）');
                    break;
                }
                $idsH = is_array($op['ids'] ?? null) ? array_values($op['ids']) : [];
                $discard = [];
                if ($idsH) {
                    foreach ($idsH as $one) {
                        if (!is_scalar($one)) continue;
                        $c = removeCard($r, $seat, 'hand', (int)$one);
                        if ($c !== null) $discard[] = $c;
                    }
                } else {
                    $discard = array_splice($r['zones'][$seat]['hand'], 0, $over);
                }
                foreach ($discard as $c) trashCard($r, $seat, $c);
                addLog($r, $seat, '手牌调整：弃置 ' . count($discard) . ' 张（手牌剩 '
                    . count($r['zones'][$seat]['hand']) . ' 张）');
                break;
            }
            case 'pay': {
                // 规则 1282-1296：使用代价 [T] 的支払い処理。
                // 1292「[T] の対象として指定された、未行动状態のキャラ１体を『已行动』状態にします」
                // v1.6（docs/13 §3.1）：已行动 = **原地旋转 90°** —— 卡不离开场地格、道具不跟随搬运，
                // 只把 r 写成 1。这样「已行动的角色仍占着那一格」天然成立，也不需要 fromSlot 归位坐标。
                // ⚠️ 与 case 'move' 进 tapped 是**两条路径**：move 是手动搬运、无规则校验；
                //    pay 必须先过 1286/1289（见 paySplit 的 canonical 注释）。前置校验在压快照之前已分流。
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    $cid = (int)$cid;
                    // 双保险：paySplit 已在前置分流里逐条校验过，这里再跑一次。
                    // ⚠️ 必须先校验再改 r —— 反过来的话，被拒的卡已经被按成已行动，玩家白白损失一次行动。
                    [$okOne] = paySplit($r, $seat, ['ids' => [$cid]]);
                    if (!$okOne) continue;
                    $k = null;
                    foreach (($r['zones'][$seat]['field'] ?? []) as $idx => $c) {
                        if ((int)$c['i'] === $cid) { $k = $idx; break; }
                    }
                    if ($k === null) continue;   // 理论上不可达（paySplit 刚确认过），留着防 Notice 而非防逻辑
                    $slot = sstr($r['zones'][$seat]['field'][$k]['slot'] ?? '');
                    $r['zones'][$seat]['field'][$k]['r'] = 1;
                    // 日志两个关键字都保留：「[T] を支払い」与「行動済み状態」—— 前端提示与测试都按它们断言。
                    addLog($r, $seat, '支付 [T] を支払い：卡 ' . $cid . '（格 ' . $slot . '）原地旋转，进入「行動済み状態」');
                }
                break;
            }
            case 'wakeup': {
                // 规则 990/994/997：唤醒 = 场上的已行动角色**原地**立回（r:1 → 0），不移动、不搬道具。
                // 名单 room.wakeup[seat] 记录本回合已唤醒过的角色；turnEnd / turnPass 时清空。
                // 前置分流已把不合规的 id 挡掉（见 applyOps 顶部），这里再校验一次是双保险。
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    $cid = (int)$cid;
                    [$okOne] = wakeupSplit($r, $seat, ['ids' => [$cid]]);
                    if (!$okOne) continue;
                    $k = null;
                    foreach (($r['zones'][$seat]['field'] ?? []) as $idx => $c) {
                        if ((int)$c['i'] === $cid) { $k = $idx; break; }
                    }
                    if ($k === null) continue;
                    $slot = sstr($r['zones'][$seat]['field'][$k]['slot'] ?? '');
                    if (charHasForbid($r, $seat, $r['zones'][$seat]['field'][$k], 'noWakeup')) {
                        addLog($r, $seat, '跳过唤醒：卡 ' . $cid . '（格 ' . $slot . '）带有禁止标记（ウェイクアップ不回未行动）');
                        continue;
                    }
                    $r['zones'][$seat]['field'][$k]['r'] = 0;
                    if (!isset($r['wakeup'][$seat]) || !is_array($r['wakeup'][$seat])) $r['wakeup'][$seat] = [];
                    if (!in_array($cid, array_map('intval', $r['wakeup'][$seat]), true)) $r['wakeup'][$seat][] = $cid;
                    addLog($r, $seat, '唤醒：卡 ' . $cid . '（格 ' . $slot . '）恢复未行动（r 1 → 0）');
                }
                break;
            }
            /* ---------- 回合开始的重置确认三个 op（2026-12-24 裁决，docs/46 §3.4） ----------
               规则依据：OVERTURE 0521「ウェイクアップ」NOTES「全ての味方キャラを未行動にします」；
               2005 版 p08 允许部分结束；新旧差异第 3 条（docs/08:34）。
               允许矩阵（服务端座位校验在上方前置分流里，三条拒绝文案各不相同）：
                 wakeupAll  ← pending.type='wakeup' 且 pending.seat=本人 → 全部重置 + 进 main
                 wakeupSkip ← pending.type='wakeup' 且 pending.seat=本人 → 进 partial 模式（不改任何 r、不进 main）
                 wakeupDone ← pending 存在且 pending.seat=本人（两种 type 都接受）→ 只进 main、不改任何 r
               ⚠️ 逐张唤醒（case 'wakeup'）在 pending 期间**照常可用** —— 那就是「部分重置」的实现方式：
               玩家自己点右键菜单逐张摇，摇完发 wakeupDone 进主要阶段。 */
            case 'wakeupAll': {
                /* 全部重置：把自己场上**已行动**（r=1）的角色逐张立回。
                   🚨 **逐张过规则 997 名单**（裁决 3-F）：同一回合同一角色只能被指定一次 ——
                   已在 $r['wakeup'][$seat] 里的跳过并写日志。
                   为什么不能一次性无脑置 r=0：那样「已经摇过一次、后来又付了 [T] 再变 r=1」的角色
                   会被二次唤醒 = 规则 997 的漏网（且玩家看不出自己被多摇了一次）。 */
                $used = array_map('intval', (array)($r['wakeup'][$seat] ?? []));
                $done = 0; $skip = []; $skipNoWake = [];
                foreach (($r['zones'][$seat]['field'] ?? []) as $k => $c) {
                    if ((int)($c['r'] ?? 0) !== 1) continue;      // 只有已行动角色需要立回
                    $cid = (int)($c['i'] ?? 0);
                    $layer = sstr($c['layer'] ?? '');
                    if ($layer === '') $layer = cardLayer(sstr($c['c'] ?? ''));
                    if ($layer !== 'char') continue;              // 道具 / 场地没有「已行动」状态
                    if (in_array($cid, $used, true)) { $skip[] = $cid; continue; }   // 997：本回合已摇过
                    if (charHasForbid($r, $seat, $c, 'noWakeup')) {
                        // T-062 Q-NW1=A（2005 旧版规则「指定できません」）：被 noWakeup 拦住未立回的角色，不计入规则 997 名单
                        $skipNoWake[] = $cid;
                        continue;
                    } // 禁止标记（含道具宿主派生）：不回未行动
                    $r['zones'][$seat]['field'][$k]['r'] = 0;
                    if (!isset($r['wakeup'][$seat]) || !is_array($r['wakeup'][$seat])) $r['wakeup'][$seat] = [];
                    $r['wakeup'][$seat][] = $cid;
                    $done++;
                }
                addLog($r, $seat, '重置（全部）：唤醒 ' . $done . ' 个角色'
                    . ($skip ? '（跳过 ' . count($skip) . ' 个本回合已唤醒过的：卡 '
                        . implode('、卡 ', $skip) . '）' : '')
                    . ($skipNoWake ? '（跳过 ' . count($skipNoWake) . ' 个禁止唤醒的：卡 '
                        . implode('、卡 ', $skipNoWake) . '）' : ''));
                // 重置完 → 进主要阶段（与 op 'phaseNext' 的 start→main 共用 startPhaseToMain()）
                startPhaseToMain($r, $seat);
                $r['turn']['pending'] = null;
                break;
            }
            case 'wakeupSkip': {
                // 部分重置模式：**不改任何卡的 r**、**不进 main**。
                // 之后玩家逐张发 op 'wakeup' 自己挑要唤醒的，摇完发 wakeupDone 进主要阶段。
                $pendS = $r['turn']['pending'] ?? null;
                if (!is_array($pendS)) break;                    // 双保险：前置分流已挡住
                $pendS['type'] = 'partial';
                $r['turn']['pending'] = $pendS;
                addLog($r, $seat, '重置：选择部分重置（自己挑要唤醒的角色，摇完再进入主要阶段）');
                break;
            }
            case 'wakeupDone': {
                /* 「我不需要（更多）重置了，进入主要阶段」—— 两种 pending.type 都接受：
                   type='wakeup'  = 弹窗第三个按钮「不重置，直接进入主要阶段」
                   type='partial' = 回合条上的「重置完毕，进入主要阶段」
                   两种情况行为**完全一致**：只推进阶段、**不改任何卡的 r**（重置与否由玩家自己发的
                   逐张 wakeup 决定，服务端在这里替玩家多摇一张都是越权）。 */
                startPhaseToMain($r, $seat);
                $r['turn']['pending'] = null;
                break;
            }
            /* ---------- v2.4 宣言区（docs/17 §3.2-3.4）----------
               decl 区里两种卡共处，只靠字段区分（前端也按这个分）：
                 幻影卡  {i:新id, c:卡号, g:1, ref:本体id, dq:连锁序号}   —— **不是真卡**，只做视觉锚点
                 费用卡  {原卡字段…, dq:连锁序号}                          —— 真卡，从手牌临时停在 decl
               ref 指回 field/trash 里那张本体（双击查看时跳转用）；本体怎么动都不影响幻影。
               连锁号 dq **不落房间字段**，每次 declAdd 现算 max(全场 dq)+1：undo 压的是 zones 快照，
               若 seq 单独存字段，撤销后编号会重复/跳号；现算天然自愈（docs/17 §3.3）。
               ⚠️ 下面每个「把卡搬出 decl」的分支都必须先 unset dq/g/ref/pd —— 理由见 case 'move' 里那段。 */
            case 'declAdd': {
                $cid = (int)($op['id'] ?? 0);
                if ($cid <= 0) break;
                // 只在**自己**座位的 field / trash 里找本体：跨座位造幻影 = 替对手宣布一次宣言。
                // 先 field 后 trash：同一 id 全局唯一（nextId 全房间单调），两区不可能同时命中，顺序只为日志可读性。
                $src = null;
                foreach (['field', 'trash'] as $zn) {
                    foreach (($r['zones'][$seat][$zn] ?? []) as $c) {
                        if ((int)($c['i'] ?? 0) === $cid) { $src = $c; break; }
                    }
                    if ($src !== null) break;
                }
                if ($src === null) break;   // 找不到 / 属对手 / 还在手牌：静默跳过（与 stack/marker 语义一致）
                // 同一张本体只允许一个幻影。按 ref 去重（不是按卡号：同名卡是两张不同的本体），
                // 且必须放在服务端 —— 前端「落位后补发 declAdd」一定会重发（拖拽 + 手工双击两条路径）。
                $dup = false;
                foreach (($r['zones'][$seat]['decl'] ?? []) as $c)
                    if (isset($c['ref']) && (int)$c['ref'] === $cid) { $dup = true; break; }
                if ($dup) break;            // 已有同 ref 幻影：静默跳过
                // 现算连锁号，**跨两个座位取最大**：连锁是双方共用的一条串（docs/17 §4.4），不是各算各的
                $maxDq = 0;
                foreach (['1', '2'] as $p) foreach (($r['zones'][$p]['decl'] ?? []) as $c)
                    $maxDq = max($maxDq, (int)($c['dq'] ?? 0));
                $seq = $maxDq + 1;
                $r['zones'][$seat]['decl'][] = [
                    'i' => $r['nextId']++,      // 幻影要独立实例 id：sanitize / move / marker 都按 i 认卡
                    'c' => sstr($src['c'] ?? ''),
                    // ⚠️ f=1 不能省。hideCard() 的规则是「非私密区 + f 为真」才对对手公开卡号，
                    // 而幻影没有 f 就会被当成盖伏卡：对手只看到一张牌背，根本不知道你宣言的是哪张 ——
                    // 宣言区的全部意义（对手能对应、日志能对账）当场作废。本体已在 field/trash（公开区），
                    // 卡号本来就不是秘密，这里只是把它照抄给对手看。
                    'f' => 1,
                    'g' => 1,                   // g=1 → 幻影（ghost）。**不给 r**：它不可转、不能当已行动
                    'ref' => $cid,
                    'dq' => $seq,
                ];
                addLog($r, $seat, '宣言 #' . $seq . '：' . sstr($src['c'] ?? ''));
                break;
            }
            case 'declCost': {
                $seq = (int)($op['seq'] ?? 0);
                $ids = $op['ids'] ?? [];
                if ($seq <= 0 || !is_array($ids)) break;
                // seq 必须真实存在：任一座位上有同 dq 且带 g 的**幻影**才算「一次宣言」。
                // 不存在的 seq 一律跳过 —— 否则费用卡会挂在一个没有对应宣言的孤儿编号上，
                // 前端按 dq 分组时既进不了任何槽、也永远付不掉/清不掉（只能靠 move 硬拖出来）。
                $hasSeq = false;
                foreach (['1', '2'] as $p) {
                    foreach (($r['zones'][$p]['decl'] ?? []) as $c)
                        if ((int)($c['dq'] ?? 0) === $seq && isset($c['g'])) { $hasSeq = true; break; }
                    if ($hasSeq) break;
                }
                if (!$hasSeq) break;
                $n = 0;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    // 只从**自己**的手牌取：跨座位取卡等于拿对手的手牌当自己的费用（信息也顺带泄露）
                    $card = removeCard($r, $seat, 'hand', (int)$cid);
                    if ($card === null) continue;   // 不在自己手牌：静默跳过（该 id）
                    // 真卡进 decl：只留 dq，脱掉一切幻影字段 —— g/ref/pd 若跟着进来，前端会把它画成幻影
                    unset($card['g'], $card['ref'], $card['pd']);
                    $card['dq'] = $seq;
                    $card['f'] = true;              // 宣言区是公开区：费用卡对双方可见（盖着的手牌在这里要翻开）
                    $r['zones'][$seat]['decl'][] = $card;
                    $n++;
                }
                if ($n) addLog($r, $seat, '宣言 #' . $seq . ' 支付费用（' . $n . ' 张）');
                break;
            }
            case 'declPay': {
                $seq = (int)($op['seq'] ?? 0);
                // 「有没有可付费用卡」已在上方前置分流里判过（没有就 secret.warn + continue，rev 不动）。
                // 这里不再重复拒绝：分流点只有一个，重复判只会让两处条件慢慢长得不一样。
                $keep = []; $paid = 0;
                foreach (($r['zones'][$seat]['decl'] ?? []) as $c) {
                    if ((int)($c['dq'] ?? 0) !== $seq) { $keep[] = $c; continue; }   // 别的连锁：原样留下
                    if (isset($c['g'])) { $c['pd'] = 1; $keep[] = $c; continue; }    // 幻影保留，只标「这条已支付」
                    // 费用卡是真卡：进墓地。⚠️ 必须先脱 dq —— trashCard 不认这个字段，
                    // 留着它，卡下次被搬回手牌/再进 decl 就会带着上一条连锁的编号。
                    unset($c['dq'], $c['g'], $c['ref'], $c['pd']);
                    trashCard($r, $seat, $c);
                    $paid++;
                }
                $r['zones'][$seat]['decl'] = $keep;
                if ($paid) addLog($r, $seat, '宣言 #' . $seq . ' 支付：' . $paid . ' 张费用卡 → 墓地');
                break;
            }
            case 'declClear': {
                $seq = (int)($op['seq'] ?? 0);
                $keep = []; $hit = false;
                foreach (($r['zones'][$seat]['decl'] ?? []) as $c) {
                    if ((int)($c['dq'] ?? 0) !== $seq) { $keep[] = $c; continue; }
                    $hit = true;
                    if (isset($c['g'])) continue;   // 幻影：直接删除（= 移除幻影）
                    // 1168：宣言失败/被无效化，**已付费用不退** —— 同 seq 下残留的费用卡一并进墓地。
                    // 与 declPay 一样先脱 dq，理由同上（卡要能干净地回到墓地）。
                    unset($c['dq'], $c['g'], $c['ref'], $c['pd']);
                    trashCard($r, $seat, $c);
                }
                $r['zones'][$seat]['decl'] = $keep;   // 没有命中时 $keep 与原数组全等，写回无害
                if (!$hit) break;                   // seq 不存在：静默跳过（不写日志，也不留半截状态）
                addLog($r, $seat, '宣言 #' . $seq . ' 已解决');
                break;
            }
            /* ---------- v4.0 自动结算：declare / payCost / pass / respond / resolve ----------
               契约逐字见 docs/28 §3.2；五个 op 的前置校验**全部**在压快照之前由 chainPrecheck() 分流，
               所以下面每个 case 里的再次判断都只是双保险（防未来新增调用入口绕过前置校验）。
               chain 的字段名一个都不许改：前端/断言/AI 都按它们读写。 */
            case 'declare': {
                $idsIn = is_array($op['ids'] ?? null) ? array_values($op['ids']) : [];
                $battleBefore = battleOf($r);
                // 预检已确认「卡在自己手牌」；这里再查一次是为了避开竞态（同一请求内前面几条 op 刚把它付掉）
                $got = chainCollect($r, $seat, array_slice($idsIn, 0, 1));  // 一次宣言只取一张（预检已拒多张）
                if ($got === null) break;
                $card = $got ? $got[0]['card'] : null;
                $ch = chainOf($r);
                $items = $ch['items'] ?? [];
                // seq 从 1 起**连续**：取当前最大值 +1（链中删过条目时也不会跳号，因为结算永远删最大的那条）
                $seqNext = 1;
                foreach ($items as $it) $seqNext = max($seqNext, (int)($it['seq'] ?? 0) + 1);
                /* ── 能力宣言（无卡支路，2026-12-10 新增）────────────────────────────
                   declare + ability：卡不动（规则 1462），链上只加一条无卡条目。
                   与 respond 的能力对应是同一份 item 形状、同一份 chainAbilityEntry 判据；
                   区别只在「谁在宣言」—— declare 是开链/追加，respond 是对应。
                   使用代偿里的 [T] 由 tapIds 当场支付（规则 1164/1282-1296）。 */
                if ($card === null && array_key_exists('ability', $op)) {
                    $abil = chainAbilityArg($op);
                    if (isset($abil['err'])) break;
                    $hit = chainAbilityEntry($r, $seat, (int)$abil['i'], (int)$abil['n'], sstr($abil['src'] ?? 'printed'), (int)($abil['srcI'] ?? 0));
                    if (($hit['ok'] ?? false) !== true) break;
                    abilityMarkBoth($r, $seat, $hit);
                    // T-055：CH-5529「電撃」等青文字牌库代偿（破弃牌库顶 N 张）
                    $dkN = (int)($hit['deckCost'] ?? 0);
                    if ($dkN > 0) {
                        for ($di = 0; $di < $dkN; $di++) {
                            if (empty($r['zones'][$seat]['deck'])) break;
                            $dc = array_shift($r['zones'][$seat]['deck']);
                            trashCard($r, $seat, $dc);
                        }
                        addLog($r, $seat, '能力使用代偿「' . sstr($hit['name'] ?? '') . '」：牌库顶破弃 ' . $dkN . ' 张 → 墓地');
                    }
                    chainCommitAtomicCost($r, $seat, $op, $seqNext);
                    $items[] = chainAbilityItem($seat, $seqNext, $hit);
                    $r['chain'] = ['items' => array_values($items), 'priority' => chainSeat($seat),
                                   'window' => 'response', 'passes' => ['1' => false, '2' => false]];
                    $aname = sstr($hit['name'] ?? '');
                    addLog($r, $seat, '宣言 #' . $seqNext . '：角色 ' . (int)$hit['i'] . ' 使用能力'
                        . ($aname !== '' ? '「' . $aname . '」' : '')
                        . '（卡不动，等待 P' . chainSeat($seat) . ' 对应）');
                    // 主阶段里出现新宣言 → 对手重新获得「结束主阶段」的选择权（规则 0522 手顺 2→3→4）
                    if ($battleBefore === null && sstr($r['turn']['phase'] ?? '') === 'main')
                        $r['turn']['mainPass'][chainSeat($seat)] = false;
                    break;
                }
                $cardId = $card ? sstr($card['c'] ?? '') : '';
                $layer  = $card ? $got[0]['layer'] : 'other';
                $evTurnSpec = ($layer === 'other' && $cardId !== '') ? eventResolveSpec($cardId) : null;
                if ($evTurnSpec !== null && (int)($evTurnSpec['turnLimit'] ?? 0) > 0) {
                    $evKey = (int)($r['turn']['no'] ?? 1) . '|' . $seat . '|' . $cardId . '|0';
                    if (!isset($r['abilityUse']) || !is_array($r['abilityUse'])) $r['abilityUse'] = [];
                    $r['abilityUse'][$evKey] = (int)($r['abilityUse'][$evKey] ?? 0) + 1;
                }
                // docs/28 §3.1：**卡的实际位置 = zones[seat].decl（dq=seq）** —— 宣言阶段卡就已经离开手牌。
                // chain.items 只是元数据索引，不另存卡本体（存两份 = 迟早对不上，还多一份要 undo 的东西）。
                // dst 在 declare 时一次定死：结算时照着送，不在结算那一刻再算一遍。
                // 道具的 dst.host 指向自己场上的角色实例 id（规则 0814），不是链上的 seq。
                $dst = $card ? chainDst($r, $seat, $layer, $op) : null;
                // 一次宣言 = 一条 dq（现在恒为一张卡）：cards[] 保留数组形状，兼容旧断言/AI
                $cards0 = chainPullDecl($r, $seat, $got, $seqNext);
                if ($got && !$cards0) break;                 // 竞态：一张都没搬进来 → 不留半截条目
                // 费用由**卡库的 cost 数组**决定（docs/31 §2.4）：这里绝不读前端传的 paid ——
                // 那等于让玩家自己声明「我这张免费」。
                // 规则 1197：费用卡在**宣言处理时**进墓地 ⇒ 本请求带了 costIds 就当场扣（不再停在 decl 等结算）。
                $needCostD = chainNeedCost($cardId, []);
                $needsCost = (bool)$needCostD;
                // 付清判据 = 属性多重集被满足（余剰允许），不是「付了几张 == 需要几点」。
                // ⚠️ 必须在扣牌**之前**算：扣完卡已进墓地，chainInHand 再也查不到。
                $paidNow = !$needsCost;
                if ($needsCost)
                    $paidNow = array_key_exists('costIds', $op) && chainCostIdsSatisfy($r, $seat, $op, $needCostD);
                if (array_key_exists('costIds', $op) || array_key_exists('tapIds', $op))
                    chainCommitAtomicCost($r, $seat, $op, $seqNext);
                $items[] = ['seq' => $seqNext, 'seat' => $seat,
                            'i' => $cards0 ? (int)$cards0[0]['i'] : 0,
                            'cards' => $cards0,
                            'card' => $cardId,
                            'layer' => $layer, 'dst' => $dst,
                            'needsCost' => $needsCost,
                            'ast' => $card ? parseEffect($cardId)
                                : ['type' => 'unknown', 'raw' => '能力宣言（没有卡可解析，需手动结算）'],
                            'paid' => $paidNow];
                $r['chain'] = ['items' => array_values($items), 'priority' => chainSeat($seat),
                               'window' => 'response', 'passes' => ['1' => false, '2' => false]];
                addLog($r, $seat, '宣言 #' . $seqNext . '：' . ($cardId !== '' ? $cardId : '能力宣言')
                    . '（进宣言区' . ($needsCost ? ($paidNow ? '；费用卡已支付' : '；待支付费用') : '')
                    . '，等待 P' . chainSeat($seat) . ' 对应）');
                // 主阶段里出现新宣言 → 对手重新获得「结束主阶段」的选择权（规则 0522 手顺 2→3→4）
                if ($battleBefore === null && sstr($r['turn']['phase'] ?? '') === 'main')
                    $r['turn']['mainPass'][chainSeat($seat)] = false;
                break;
            }
            case 'payCost': {
                $seqOp = (int)($op['seq'] ?? 0);
                $ids = $op['ids'] ?? [];
                $ch = chainOf($r);
                if ($ch === null || !is_array($ids) || !$ids) break;      // 预检已挡，双保险
                $ci = chainCostIndex($ch, $seat, $seqOp);
                if ($ci === null) break;
                $itemSeq = (int)($ch['items'][$ci]['seq'] ?? 0);
                $moved = 0;
                foreach ($ids as $one) {
                    if (!is_scalar($one)) continue;
                    $cost = removeCard($r, $seat, 'hand', (int)$one);
                    if ($cost === null) continue;
                    unset($cost['dq'], $cost['g'], $cost['ref'], $cost['pd']);
                    if (roomIsAuto($r)) {
                        // auto 模式（规则 1197 口径）：费用卡在支付这一刻就进墓地，不再停在宣言区等结算。
                        // 与原子支付（declare 带 costIds）走同一个终点，两条路径的落点不会分叉。
                        trashCard($r, $seat, $cost);
                    } else {
                        // manual 兼容路径：仍旧挂在同一条 dq 上（decl.js 在画「已支付」的费用卡），
                        // 结算时由 chainFlushCost() 收进墓地。纯手动桌面的老行为一字不改。
                        $cost['dq'] = $itemSeq;
                        $cost['pd'] = 1;
                        $cost['f'] = true;
                        $r['zones'][$seat]['decl'][] = $cost;
                    }
                    $moved++;
                }
                // 「已付清」的判据只有一条：**这一次**点到的费用卡全部付掉了。
                // 半付（某张中途消失）就写 false —— 谎报已付清会让前端把「支付」按钮永久置灰。
                $done = ($moved === count($ids));
                $r['chain']['items'][$ci]['paid'] = $done;
                addLog($r, $seat, '宣言 #' . $itemSeq . ' 支付费用：'
                    . $moved . ' 张 → ' . (roomIsAuto($r) ? '墓地' : '宣言区')
                    . ($done ? '（已付清）' : '（未付清）'));
                break;
            }
            case 'pass': {
                $ch = chainOf($r);
                if ($ch === null) break;
                // 结算窗口的欠费出口（与 chainPrecheck 的 pass 放行同一判据 chainAbandonIndex）：
                // 把该座位上 seq 最大的一条未付清手牌卡条目移出连锁，卡从宣言区完整退回手牌。
                if (($ch['window'] ?? '') === 'resolve') {
                    $abIdx = chainAbandonIndex($ch, $seat);
                    if ($abIdx >= 0) {
                        $ab = $r['chain']['items'][$abIdx];
                        $abSeq = (int)($ab['seq'] ?? 0);
                        // 该条目押在宣言区的卡：链上 cards[] 记的是实例号（老数据可能只有 i）
                        $abIds = [];
                        if (!empty($ab['cards']) && is_array($ab['cards']))
                            foreach ($ab['cards'] as $m) if (is_array($m) && (int)($m['i'] ?? 0) > 0) $abIds[] = (int)$m['i'];
                        if (!$abIds && (int)($ab['i'] ?? 0) > 0) $abIds[] = (int)$ab['i'];
                        $backN = 0;
                        foreach ($abIds as $bid) {
                            $k = null;
                            foreach (($r['zones'][$seat]['decl'] ?? []) as $dk => $dc)
                                if ((int)($dc['i'] ?? 0) === $bid && !isset($dc['g'])) { $k = $dk; break; }
                            if ($k === null) continue;             // 已不在宣言区（例如被手动搬走）：不凭空造卡
                            $bc = $r['zones'][$seat]['decl'][$k];
                            array_splice($r['zones'][$seat]['decl'], $k, 1);
                            // 清掉入链时加的临时字段；回手牌与抽到的牌同形（f=true 由 PRIVATE_ZONES 隐藏）
                            unset($bc['dq'], $bc['pd'], $bc['g'], $bc['ref'], $bc['slot'], $bc['layer'], $bc['host'], $bc['x'], $bc['y']);
                            $bc['f'] = true; $bc['r'] = 0;
                            insertCard($r, $seat, 'hand', $bc, 'bottom');
                            $backN++;
                        }
                        // 这条宣言已付的费用卡（manual 路径挂在同一条 dq、pd=1 上）：放弃的是宣言本身，
                        // 已支付的成本不退（规则 1168），按 resolve 同一条路 chainFlushCost 收进墓地。
                        // 不收的话它们会永远留在宣言区（dq 指向一条已经不在链上的条目）。
                        $abFlush = chainFlushCost($r, $seat, $abSeq, $abIds);
                        $items = $r['chain']['items'];
                        array_splice($items, $abIdx, 1);
                        if (!$items) {
                            $r['chain'] = null;
                        } else {
                            $r['chain']['items'] = array_values($items);
                            // 优先权移交：优先给「还有未付清卡条目」的座位（最高 seq 那条），
                            // 否则回链主（items[0]），与 resolve 结算后的回法一致（规则 868-869）。
                            $priA = ''; $bestA = -1;
                            foreach ($r['chain']['items'] as $rit) {
                                if (!is_array($rit) || ($rit['paid'] ?? null) === true) continue;
                                if (!empty($rit['ability']) && is_array($rit['ability'])) continue;
                                $rs = (int)($rit['seq'] ?? 0);
                                if ($rs > $bestA) { $bestA = $rs; $priA = sstr($rit['seat'] ?? ''); }
                            }
                            if ($priA !== '1' && $priA !== '2') $priA = sstr($r['chain']['items'][0]['seat'] ?? '');
                            if ($priA !== '1' && $priA !== '2') $priA = $seat;
                            $r['chain']['priority'] = $priA;
                            $r['chain']['window'] = 'resolve';
                        }
                        $abCid = sstr($ab['card'] ?? '');
                        addLog($r, $seat, '放弃未付清费用的宣言：' . ($abCid !== '' ? $abCid : ('卡 ' . (int)($ab['i'] ?? 0)))
                            . '（移出连锁' . ($backN > 0 ? '，卡退回手牌' : '')
                            . ($abFlush > 0 ? '；已付费用卡 ' . $abFlush . ' 张 → 墓地' : '') . '）');
                        break;
                    }
                }
                $owner = sstr($r['chain']['items'][0]['seat'] ?? '');   // 链主 = 开这条链的人（items[0]）
                $r['chain']['passes'][$seat] = true;
                // ⚠️ 单方即结算：非链主 pass = **没人对应这条宣言** → 当场开结算窗口、优先权归还链主。
                // 要求「双方都 pass」是错的：那条路要求宣言者自己也点一次「放弃对应」，
                // 而宣言者根本不能对应自己的宣言（规则 1105），于是玩家会看到一个毫无意义的按钮 ——
                // Master 的原话是「先让优先权给对方，如果对方没对应，则进行结算」。
                if ($seat !== $owner) {
                    $r['chain']['window'] = 'resolve';
                    if ($owner === '1' || $owner === '2') $r['chain']['priority'] = $owner;
                    addLog($r, $seat, 'P' . $seat . ' 放弃对应 → 无人对应，进入结算（P' . $owner . ' 结算）');
                    break;
                }
                // 链主自己的表态只发生在「对手刚追加了对应」之后（对应逆序结算 1092-1099 允许 A→B→A）：
                // 这时把优先权还给对手，对手也表态（pass 或再对应）才继续。
                // $both 只是兜底：真出现双方都 pass 的历史数据时仍能开出结算窗口，不至于卡死。
                $both = !empty($r['chain']['passes']['1']) && !empty($r['chain']['passes']['2']);
                if ($both) {
                    $r['chain']['window'] = 'resolve';
                    if ($owner === '1' || $owner === '2') $r['chain']['priority'] = $owner;
                    addLog($r, $seat, 'P' . $seat . ' 放弃对应；双方均无对应 → 进入结算（P' . $owner . ' 结算）');
                } else {
                    $r['chain']['priority'] = chainSeat($seat);
                    addLog($r, $seat, 'P' . $seat . ' 放弃对应（轮到 P' . chainSeat($seat) . ' 决定是否对应）');
                }
                break;
            }
            case 'respond': {
                $ch = chainOf($r);
                if ($ch === null) break;
                $items = $ch['items'];
                $seqNext = 1;
                foreach ($items as $it) $seqNext = max($seqNext, (int)($it['seq'] ?? 0) + 1);
                // ── 能力对应（P2-b）：卡不动，链上只加一条「无卡条目」 ──
                // 预检已把窗口/优先权/「不能对应自己的宣言」/场地/序号/declarable 全判过；
                // 这里再验一次只是为了避开同一请求内的竞态（前面几条 op 可能刚把那条角色搬走）。
                // 规则 1462：宣言状態カード置き場には置かれません → 不进 decl、不碰 zones 任何一格。
                if (array_key_exists('ability', $op)) {
                    $abil = chainAbilityArg($op);
                    if (isset($abil['err'])) break;
                    $hit = chainAbilityEntry($r, $seat, (int)$abil['i'], (int)$abil['n'], sstr($abil['src'] ?? 'printed'), (int)($abil['srcI'] ?? 0));
                    if (($hit['ok'] ?? false) !== true) break;
                    // 次数加算必须落在**预检通过之后**（规则 1143-1144：在主要素指定时加算）。
                    // 被拒的操作绝不能加算 —— 否则玩家点两次被拒的能力，第三次真用就成了「已超限」。
                    abilityMarkBoth($r, $seat, $hit);
                    // T-055：对应支路与 declare 对齐，同步执行青文字牌库代偿（CH-5529 等）
                    $dkNR = (int)($hit['deckCost'] ?? 0);
                    if ($dkNR > 0) {
                        for ($di = 0; $di < $dkNR; $di++) {
                            if (empty($r['zones'][$seat]['deck'])) break;
                            $dc = array_shift($r['zones'][$seat]['deck']);
                            trashCard($r, $seat, $dc);
                        }
                        addLog($r, $seat, '能力使用代偿「' . sstr($hit['name'] ?? '') . '」：牌库顶破弃 ' . $dkNR . ' 张 → 墓地');
                    }
                    // 使用代偿里的 [T] 与属性费用在**对应成立的这一刻**支付（规则 0603/1164/1197）。
                    // 与 declare 的能力支路同一口径；漏掉这一行，tapIds 会「预检通过、执行不扣」——
                    // 前端看到「已支付」，场上角色却仍是未行动，等于白嫖一次 [T]。
                    chainCommitAtomicCost($r, $seat, $op, $seqNext);
                    $r['chain']['items'][] = chainAbilityItem($seat, $seqNext, $hit);
                    $r['chain']['priority'] = chainSeat($seat);
                    // passes 重置：新的对应宣言出现 = 所有人都要重新表态一次（与有卡的对应同一口径）
                    $r['chain']['passes'] = ['1' => false, '2' => false];
                    // 文案只写「是什么」：能力名缺省时说「能力」，绝不编一个名字出来（AGENTS §4：不写规则行号）
                    $aname = sstr($hit['name'] ?? '');
                    addLog($r, $seat, '对应 #' . $seqNext . '：角色 ' . (int)$hit['i'] . ' 使用能力'
                        . ($aname !== '' ? '「' . $aname . '」' : '')
                        . '（卡不动，等待 P' . chainSeat($seat) . ' 应对）');
                    break;
                }
                $idsIn = is_array($op['ids'] ?? null) ? array_values($op['ids']) : [];
                $got = chainCollect($r, $seat, array_slice($idsIn, 0, 1));  // 一次对应也只有一张
                if ($got === null || !$got) break;
                $card = $got[0]['card'];
                $cardId = sstr($card['c'] ?? '');
                $layer  = $got[0]['layer'];
                $evTurnSpecR = ($layer === 'other' && $cardId !== '') ? eventResolveSpec($cardId) : null;
                if ($evTurnSpecR !== null && (int)($evTurnSpecR['turnLimit'] ?? 0) > 0) {
                    $evKeyR = (int)($r['turn']['no'] ?? 1) . '|' . $seat . '|' . $cardId . '|0';
                    if (!isset($r['abilityUse']) || !is_array($r['abilityUse'])) $r['abilityUse'] = [];
                    $r['abilityUse'][$evKeyR] = (int)($r['abilityUse'][$evKeyR] ?? 0) + 1;
                }
                $dst = chainDst($r, $seat, $layer, $op);
                // 与 declare 完全相同的一条路（同一条 dq、cards[] 恒为一张）
                $cards0 = chainPullDecl($r, $seat, $got, $seqNext);
                if (!$cards0) break;
                $needCostR = chainNeedCost($cardId, []);
                $needsCost = (bool)$needCostR;
                $paidNowR = !$needsCost;
                if ($needsCost)
                    $paidNowR = array_key_exists('costIds', $op) && chainCostIdsSatisfy($r, $seat, $op, $needCostR);
                if (array_key_exists('costIds', $op) || array_key_exists('tapIds', $op))
                    chainCommitAtomicCost($r, $seat, $op, $seqNext);
                // 追加到**末尾**：seq 续接，结算逆序时它会**先**结算（规则 1092-1099：最后宣言的先结算）
                $r['chain']['items'][] = ['seq' => $seqNext, 'seat' => $seat,
                                          'i' => (int)$cards0[0]['i'],
                                          'cards' => $cards0,
                                          'card' => $cardId,
                                          'layer' => $layer, 'dst' => $dst,
                                          'needsCost' => $needsCost,
                                          'ast' => parseEffect($cardId), 'paid' => $paidNowR];
                $r['chain']['priority'] = chainSeat($seat);
                // passes 重置：新的对应宣言出现 = 所有人都要重新表态一次
                $r['chain']['passes'] = ['1' => false, '2' => false];
                addLog($r, $seat, '对应 #' . $seqNext . '：' . $cardId
                    . '（进宣言区' . ($needsCost ? ($paidNowR ? '；费用卡已支付' : '；待支付费用') : '')
                    . '，等待 P' . chainSeat($seat) . ' 应对）');
                break;
            }
            case 'resolve': {
                $ch = chainOf($r);
                if ($ch === null) break;
                $items = $ch['items'];
                if (!$items) { $r['chain'] = null; break; }
                // 逆序结算：取 seq **最大**的那条（最后宣言的先结算）
                $bi = 0; $bseq = -1;
                foreach ($items as $k => $it) {
                    $s = (int)($it['seq'] ?? 0);
                    if ($s > $bseq) { $bseq = $s; $bi = $k; }
                }
                $item = $items[$bi];
                // 效果落在**宣言者**名下（$item['seat']），不是点结算按钮的人：
                // 逆序结算时点按钮的可能是链主，抽牌/弃牌却必须归各自宣言者。
                $ownSeat = sstr($item['seat'] ?? '');
                if ($ownSeat !== '1' && $ownSeat !== '2') $ownSeat = $seat;
                $keep = [];
                foreach ($items as $k => $it) if ($k !== $bi) $keep[] = $it;
                // ① 先按 dst 把宣言区的卡送出去（Master：「把宣言处理区域的卡各自送去所应到达的区域」）
                // ② 再执行 ast —— **顺序不能反**：否则「登场后触发」这类效果会对着还没上场的目标算。
                // 道具装备是另一条独立宣言（规则 0814），不在这里顺带挂载。
                // 能力对应（P2-b）走**独立**一跳：没有卡要送（i=0 → chainSendCard 返回 ''）。
                // S1（docs/45 §4.4/§4.5）：能力条目这条通道**从未走过 AST**，是独立缺口。这里按能力
                // 原文现场解析，分三档：① 零选择白名单（draw/discard/trash/rest/wakeup/seq 且无
                // choice/条件/代价）→ 真正进入 applyEffect；② 需选目标 → 挂 selection 等玩家答；
                // ③ 两者都不成立 → 维持原文提示不变（不猜、不静默结算）。
                $isAbility = !empty($item['ability']) && is_array($item['ability']);
                if ($isAbility) {
                    $w  = '';                                     // 没有卡要送，也就没有落点描述
                    $ab = $item['ability'];
                    $an = sstr($ab['name'] ?? '');
                    $at = sstr($ab['text'] ?? '');
                    $ast = ($at !== '') ? lycee_ast_parse_text($at) : ['type' => 'unknown', 'raw' => ''];
                    $zeroSteps = abilityZeroChoiceAst($ast);      // null = 需选目标/有代价/没解析完
                    // S2b-4 / S2b-5：宣言型能力的「禁止标记自动结算」白名单（CH-4231 系 n=3「イカサマ」
                    // 同列 noTargetOpp / CH-1071 系 n=0「精密射撃」对手全场 noBattle）。
                    // 命中时走这条，下面三档（① 零选择 / ② 选目标 / ③ 原文提示）整段进 else 一字不动。
                    $fSpec = (sstr($ab['src'] ?? '') === 'item')
                        ? null : abilityForbidSpec(sstr($ab['cid'] ?? ''), (int)($ab['n'] ?? 0));
                    $sel = null;
                    if (sstr($ab['src'] ?? '') !== 'item' && $fSpec === null && $zeroSteps === null && $at !== '' && ($r['selection'] ?? null) === null) {
                        $sel = abilityTargetSelection($r, $ownSeat, $item, $ab, $at, $ast);
                    }
                    if (sstr($ab['src'] ?? '') === 'item' && sstr($ab['action'] ?? '') === 'trashSourceItem') {
                        // Phase G1（T-051）：道具授予的「このアイテムを破棄する」自动结算。
                        $srcI = (int)($ab['srcI'] ?? 0);
                        $hostI = (int)($ab['i'] ?? 0);
                        $trashed = false;
                        foreach (($r['zones'][$ownSeat]['field'] ?? []) as $fk => $fc) {
                            if ((int)($fc['i'] ?? 0) !== $srcI) continue;
                            $fLay = sstr($fc['layer'] ?? '');
                            if (!in_array($fLay, ['char', 'area', 'item', 'other'], true)) $fLay = cardLayer(sstr($fc['c'] ?? ''));
                            if ($fLay !== 'item' || (int)($fc['host'] ?? 0) !== $hostI) break;
                            $gone = $fc;
                            array_splice($r['zones'][$ownSeat]['field'], $fk, 1);
                            unset($gone['slot'], $gone['layer'], $gone['host'], $gone['fromSlot'], $gone['x'], $gone['y'], $gone['gr'], $gone['fb'], $gone['et']);
                            $gone['f'] = true; $gone['r'] = 0;
                            $r['zones'][$ownSeat]['trash'][] = $gone;
                            $trashed = true;
                            addLog($r, $ownSeat, '能力自动结算「' . $an . '」：道具卡 ' . $srcI
                                . '（' . sstr($gone['c'] ?? '') . '）破棄 → 墓地', 'activation');
                            break;
                        }
                        if (!$trashed) {
                            addLog($r, $ownSeat, '能力「' . $an . '」结算时绑定道具已不在宿主身上，未执行破弃', 'activation');
                        }
                    } elseif ($fSpec !== null && sstr($fSpec['selection'] ?? '') === 'col') {
                        // T-049：选列型 forbid 能力（CH-0321/A「局地地震」）→ 挂起 kind='slot' 等玩家选列。
                        if (($r['selection'] ?? null) === null) {
                            $r['selection'] = colSelectionBuild($r, $ownSeat, $item, $ab, $at, $fSpec);
                            addLog($r, $ownSeat, '请为目标选择表态'
                                . ($an !== '' ? '「' . $an . '」' : '（角色 ' . (int)($ab['i'] ?? 0) . '）'), 'activation');
                        }
                        if ($at !== '') addLog($r, $ownSeat, '能力原文：' . $at, 'activation');
                    } elseif ($fSpec !== null && sstr($fSpec['selection'] ?? '') === 'card') {
                        // T-055：单目标能力 forbid（CH-2880/A、CH-5529、CH-2947/B）→ 挂起 kind='card' 等玩家选角色。
                        $cSel = (($r['selection'] ?? null) === null)
                            ? abilityForbidCardSelection($r, $ownSeat, $item, $ab, $at, $fSpec) : null;
                        if ($cSel !== null) {
                            $r['selection'] = $cSel;
                            addLog($r, $ownSeat, '请为目标选择表态'
                                . ($an !== '' ? '「' . $an . '」' : '（角色 ' . (int)($ab['i'] ?? 0) . '）'), 'activation');
                        } else {
                            addLog($r, $ownSeat, '能力「' . $an . '」：场上无可选合法目标，本次无标记', 'activation');
                        }
                        if ($at !== '') addLog($r, $ownSeat, '能力原文：' . $at, 'activation');
                    } elseif ($fSpec !== null && sstr($fSpec['who'] ?? '') === 'battleOpp') {
                        // T-059：CH-1623/B「人畜無害」—— 对战角色恢复未行动 + noBattle（至回合结束）+ 战斗中断
                        $b = battleOf($r);
                        $srcI = (int)($ab['i'] ?? 0);
                        $oppSeat = '';
                        $oppI = 0;
                        if ($b !== null) {
                            $ba = (int)($b['a'] ?? 0);
                            $bd = (int)($b['d'] ?? 0);
                            $bSeat = sstr($b['seat'] ?? '');
                            $dSeat = chainSeat($bSeat);
                            if ($srcI === $ba && $bd > 0) { $oppSeat = $dSeat; $oppI = $bd; }
                            elseif ($srcI === $bd && $ba > 0) { $oppSeat = $bSeat; $oppI = $ba; }
                        }
                        $hitOpp = false;
                        if ($oppSeat !== '' && $oppI > 0) {
                            foreach (($r['zones'][$oppSeat]['field'] ?? []) as $fk => $fc) {
                                if ((int)($fc['i'] ?? 0) !== $oppI || empty($fc['f'])) continue;
                                if (!empty($fSpec['untapTarget'])) {
                                    $r['zones'][$oppSeat]['field'][$fk]['r'] = 0;
                                }
                                forbidApply($r, $oppSeat, [$oppI], $fSpec['flag'], $fSpec['dur']);
                                $hitOpp = true;
                                break;
                            }
                        }
                        if (!empty($fSpec['abortBattle']) && $b !== null) {
                            $r['battle'] = null;
                        }
                        if ($hitOpp) {
                            addLog($r, $ownSeat, '能力自动结算「' . $an . '」：对战角色 P' . $oppSeat . ' 卡 ' . $oppI
                                . ' 恢复未行动并获得「不能指定为战斗参加角色」（至回合结束），战斗中断', 'activation');
                        } else {
                            addLog($r, $ownSeat, '能力自动结算「' . $an . '」：无对战角色可标记'
                                . ($b !== null && !empty($fSpec['abortBattle']) ? '，战斗中断' : ''), 'activation');
                        }
                        if ($at !== '') addLog($r, $ownSeat, '能力原文：' . $at, 'activation');
                    } elseif ($fSpec !== null) {
                        // 源卡 = 能力持有角色；找不到就什么都不做（不猜「大概在这格」）
                        $srcCard = null;
                        foreach (($r['zones'][$ownSeat]['field'] ?? []) as $fc)
                            if ((int)($fc['i'] ?? 0) === (int)($ab['i'] ?? 0)) { $srcCard = $fc; break; }
                        $fTargets = ($srcCard !== null)
                            ? abilityForbidTargets($r, $ownSeat, $srcCard, $fSpec) : [];
                        if (!$fTargets) {
                            // 目标范围里没有任何正面角色（selfCol=同列 / oppAll=对手全场）/ 源卡不在场上
                            // → 不执行，只把原文照抄给玩家
                            if ($at !== '') addLog($r, $ownSeat, '能力原文：' . $at, 'activation');
                        } else {
                            // 目标跨座位 → 必须按 seat 分开调（forbidApply 一次只写一个座位）
                            foreach ($fTargets as $t) {
                                forbidApply($r, sstr($t['seat']), [(int)$t['i']], $fSpec['flag'], $fSpec['dur']);
                            }
                            // 日志按 who 分两文案：selfCol 保持 T-044 原句一字不改（GJ-02 断言依赖它）；
                            // oppAll 说「对方 N 名角色」（原文「相手キャラ全ては…」）。
                            if (sstr($fSpec['who'] ?? 'selfCol') === 'oppAll') {
                                addLog($r, $ownSeat, '能力自动结算「' . $an . '」：对方 ' . count($fTargets)
                                    . ' 名角色获得「不能指定为战斗参加角色」（至回合结束）', 'activation');
                            } else {
                                addLog($r, $ownSeat, '能力自动结算「' . $an . '」：同列 ' . count($fTargets)
                                    . ' 名角色获得「不能成为对方事件/特殊能力的目标」（至回合结束）', 'activation');
                            }
                            addLog($r, $ownSeat, '能力原文：' . $at, 'activation');
                        }
                    } elseif ($zeroSteps !== null) {
                        // ① 零选择能力：用现场解析的 ast 覆盖 chainAbilityItem 写死的 unknown，
                        //    真正交给 applyEffect 执行（ast 只在本请求内生效，不改链上快照）。
                        $execItem = $item;
                        $execItem['ast'] = $ast;
                        $execItem['i'] = (int)($ab['i'] ?? 0);   // 「このキャラ」自毁/横置等自指目标
                        applyEffect($r, $ownSeat, $execItem);
                        addLog($r, $ownSeat, '能力自动结算'
                            . ($an !== '' ? '「' . $an . '」' : '（角色 ' . (int)($ab['i'] ?? 0) . '）'), 'activation');
                        if ($at !== '') addLog($r, $ownSeat, '能力原文：' . $at, 'activation');
                    } elseif ($sel !== null) {
                        // ② 需选目标：挂起等玩家答；ctx 保存能力原文与序号供 selectTarget 结算。
                        $r['selection'] = $sel;
                        addLog($r, $ownSeat, '请为目标选择表态'
                            . ($an !== '' ? '「' . $an . '」' : '（角色 ' . (int)($ab['i'] ?? 0) . '）'), 'activation');
                        addLog($r, $ownSeat, '能力原文：' . $at, 'activation');
                    } else {
                        // ③ 有代价 / choice / unknown / 复杂选目标：维持原文提示不变。
                        addLog($r, $ownSeat, '请手动处理能力效果'
                            . ($an !== '' ? '「' . $an . '」' : '（角色 ' . (int)($ab['i'] ?? 0) . '）')
                            . '：系统不自动执行能力效果，使用代偿与目标选择都由你手动完成', 'activation');
                        if ($at !== '') addLog($r, $ownSeat, '能力原文：' . $at, 'activation');   // 原文照抄，不删行、不猜
                    }
                } else {
                    $w = chainSendCard($r, $ownSeat, $item, $items);
                    $evSpec = (sstr($item['layer'] ?? '') === 'other') ? eventResolveSpec(sstr($item['card'] ?? '')) : null;
                    if ($evSpec !== null && sstr($evSpec['target'] ?? '') === 'oppTrashCharExileSameName') {
                        // T-055：EV-0760「雨宿り」—— 挂起 kind='card' 选对手墓地角色 1 张除外，并给双方同名正面角色上 noBattle
                        $opp = chainSeat($ownSeat);
                        $cands = [];
                        foreach (($r['zones'][$opp]['trash'] ?? []) as $tc) {
                            if (!is_array($tc)) continue;
                            $tLay = sstr($tc['layer'] ?? '');
                            if ($tLay === '') $tLay = cardLayer(sstr($tc['c'] ?? ''));
                            if ($tLay !== 'char') continue;
                            $cands[] = ['seat' => $opp, 'zone' => 'trash', 'i' => (int)($tc['i'] ?? 0), 'c' => sstr($tc['c'] ?? '')];
                        }
                        $evRaw = function_exists('lycee_card_eff') ? lycee_card_eff(sstr($item['card'] ?? '')) : '';
                        $evName = sstr($evSpec['name'] ?? '');
                        if (!$cands) {
                            addLog($r, $ownSeat, '事件「' . $evName . '」：对手墓地无角色卡，本次无效果', 'activation');
                        } elseif (($r['selection'] ?? null) === null) {
                            $r['selection'] = [
                                'id' => 'sel|' . ((int)($r['rev'] ?? 0) + 1) . '|' . $bseq,
                                'seat' => $ownSeat,
                                'source' => 'event',
                                'kind' => 'card',
                                'candidates' => $cands,
                                'count' => 1,
                                'prompt' => '事件「' . $evName . '」：请选择对手墓地 1 名角色除外（同名角色本回合不能参加战斗）',
                                'raw' => $evRaw,
                                'ctx' => [
                                    'ability' => ['name' => $evName, 'n' => 0, 'cid' => sstr($item['card'] ?? ''), 'i' => 0],
                                    'forbidSpec' => ['flag' => sstr($evSpec['flag']), 'dur' => sstr($evSpec['dur']), 'who' => 'exileOppTrashSameName'],
                                ],
                                'expiresRev' => (int)($r['rev'] ?? 0) + 1,
                            ];
                            addLog($r, $ownSeat, '请为目标选择表态「' . $evName . '」', 'activation');
                        } else {
                            addLog($r, $ownSeat, '事件「' . $evName . '」：当前有待处理的选择，请手动处理', 'activation');
                        }
                        if ($evRaw !== '') addLog($r, $ownSeat, '事件原文：' . $evRaw, 'activation');
                    } elseif ($evSpec !== null && sstr($evSpec['target'] ?? '') === 'oppCol') {
                        // T-062：EV-0322「ガンド」—— 挂起 kind='slot' (mode='col') 选列，只标记该列对手正面角色
                        $evRaw = function_exists('lycee_card_eff') ? lycee_card_eff(sstr($item['card'] ?? '')) : '';
                        $evName = sstr($evSpec['name'] ?? '');
                        if (($r['selection'] ?? null) === null) {
                            $evFSpec = [
                                'flag' => sstr($evSpec['flag']),
                                'dur'  => sstr($evSpec['dur']),
                                'ws'   => sstr($evSpec['ws'] ?? 'opp'),
                                'who'  => 'pickedColOpp',
                            ];
                            $r['selection'] = colSelectionBuild(
                                $r, $ownSeat, $item,
                                ['name' => $evName, 'n' => 0, 'cid' => sstr($item['card'] ?? ''), 'i' => 0],
                                $evRaw, $evFSpec, 'event'
                            );
                            addLog($r, $ownSeat, '请为目标选择表态「' . $evName . '」', 'activation');
                        } else {
                            addLog($r, $ownSeat, '事件「' . $evName . '」：当前有待处理的选择，请手动处理', 'activation');
                        }
                        if ($evRaw !== '') addLog($r, $ownSeat, '事件原文：' . $evRaw, 'activation');
                    } elseif ($evSpec !== null && in_array(sstr($evSpec['target'] ?? ''), ['anyChar', 'oppChar'], true)) {
                        // T-053 / T-062：EV-0583「寝言」/ EV-0036「安眠」—— 挂起 kind='card' 选 1 名正面角色（排除对方 noTargetOpp）
                        $opp = chainSeat($ownSeat);
                        $tSeats = (sstr($evSpec['target'] ?? '') === 'oppChar') ? [$opp] : ['1', '2'];
                        $cands = [];
                        foreach ($tSeats as $cs) {
                            foreach (($r['zones'][$cs]['field'] ?? []) as $fc) {
                                if (!is_array($fc) || empty($fc['f'])) continue;
                                $fLay = sstr($fc['layer'] ?? '');
                                if ($fLay === '') $fLay = cardLayer(sstr($fc['c'] ?? ''));
                                if ($fLay !== 'char') continue;
                                if ($cs === $opp && charHasForbid($r, $cs, $fc, 'noTargetOpp')) continue;
                                $cands[] = ['seat' => $cs, 'zone' => 'field', 'i' => (int)($fc['i'] ?? 0), 'c' => sstr($fc['c'] ?? '')];
                            }
                        }
                        $evRaw = function_exists('lycee_card_eff') ? lycee_card_eff(sstr($item['card'] ?? '')) : '';
                        $evName = sstr($evSpec['name'] ?? '');
                        $evFlag = sstr($evSpec['flag']);
                        $evDur = sstr($evSpec['dur']);
                        $evWs = sstr($evSpec['ws'] ?? '');
                        $evFlagTxt = ($evFlag === 'noWakeup')
                            ? (forbidDurLabel($evDur) . 'ウェイクアップ不回未行动')
                            : (forbidDurLabel($evDur) . '不能指定为战斗参加角色');
                        if (!$cands) {
                            addLog($r, $ownSeat, '事件「' . $evName . '」：场上无可选正面角色，本次无标记', 'activation');
                        } elseif (($r['selection'] ?? null) === null) {
                            $r['selection'] = [
                                'id' => 'sel|' . ((int)($r['rev'] ?? 0) + 1) . '|' . $bseq,
                                'seat' => $ownSeat,
                                'source' => 'event',
                                'kind' => 'card',
                                'candidates' => $cands,
                                'count' => 1,
                                'prompt' => '事件「' . $evName . '」：请选择 1 名角色（' . $evFlagTxt . '）',
                                'raw' => $evRaw,
                                'ctx' => [
                                    'ability' => ['name' => $evName, 'n' => 0, 'cid' => sstr($item['card'] ?? ''), 'i' => 0],
                                    'forbidSpec' => ['flag' => $evFlag, 'dur' => $evDur, 'ws' => $evWs, 'who' => 'pickedCard'],
                                ],
                                'expiresRev' => (int)($r['rev'] ?? 0) + 1,
                            ];
                            addLog($r, $ownSeat, '请为目标选择表态「' . $evName . '」', 'activation');
                        } else {
                            addLog($r, $ownSeat, '事件「' . $evName . '」：当前有待处理的选择，请手动处理', 'activation');
                        }
                        if ($evRaw !== '') addLog($r, $ownSeat, '事件原文：' . $evRaw, 'activation');
                    } else {
                        applyEffect($r, $ownSeat, $item);
                    }
                }
                // 同一条连锁的费用卡在结算后进墓地（费用不退，但卡必须离场，见 chainFlushCost）。
                // 传 cards[]：这条宣言自己的卡若因「落点未指定」留在宣言区，不能被当成费用卡清掉。
                $keepIds = [];
                if (!empty($item['cards']) && is_array($item['cards']))
                    foreach ($item['cards'] as $m) $keepIds[] = (int)($m['i'] ?? 0);
                else $keepIds[] = (int)($item['i'] ?? 0);
                $ncost = chainFlushCost($r, $ownSeat, $bseq, $keepIds);
                // ③ 日志：一条 item 至少一行 —— 谁宣言了什么、卡去了哪、费用卡去向
                addLog($r, $seat, '连锁 #' . $bseq . ' 已结算（P' . $ownSeat . ' ' . (sstr($item['card'] ?? '') !== '' ? sstr($item['card']) : '能力宣言') . '）'
                    . ($w !== '' ? '：' . $w : '') . ($ncost > 0 ? '；费用卡 ' . $ncost . ' 张 → 墓地' : ''));
                if (!$keep) {
                    // ④ 全部结算完 → 链清空（契约：空链 = null，不是空 items）
                    $r['chain'] = null;
                    addLog($r, $seat, '连锁 #' . $bseq . ' 结算完毕，链已清空');
                } else {
                    // 还有条目 → 仍停在结算窗口，优先权回到**原链主**（规则 868-869：TP/链主先动）
                    $keep0 = sstr($keep[0]['seat'] ?? '');
                    $r['chain'] = ['items' => array_values($keep),
                                   'priority' => ($keep0 === '1' || $keep0 === '2') ? $keep0 : $seat,
                                   'window' => 'resolve',
                                   'passes' => ['1' => false, '2' => false]];
                    addLog($r, $seat, '连锁 #' . $bseq . ' 已结算，剩余 ' . count($keep) . ' 条待结算');
                }
                // 规则 1961：宣言的解决处理后，解决本拍登记的即时诱発效果
                triggerResolveAll($r, $seat, 'immediate');
                break;
            }
        }
    }
    /* ── 开局启动（auto 模式 · 第 1 回合）──────────────────────────────
       为什么必须有这一步：第 1 回合**不会经过 turnPass**（房间建出来就是 no=1 / tp=1 / phase=start，
       turnPass 只在第 2 回合起才发生），而 auto 模式下前端已隐藏 #btnWarmup 与 #btnPhaseNext（裁决 2-A）——
       若这里也不管，第 1 回合就成了「没人能抽牌、没人能进主要阶段」的死局（auto 模式这局根本开不了）。
       挂载点：**所有 op 跑完之后**。这一局「什么时候真正开始」没有单一 op 事件
       （初始 7 张手牌是各自 init 时发的，猜拳也是各自提交后才结算），
       所以只能在 op 批次末尾做一次「开局就绪了吗」的判定。
       ⚠️ **绝不在读路径（ensureTurn / loadRoom / sanitize）里做** —— 那里每次轮询都会跑，
          抽牌会被抽很多次（这是本项目踩过的最贵的一个坑：AGENTS §5「读侧实现得漂亮，写侧根本没接」的同款）。
       ⚠️ 幂等靠下面六个条件**全部满足**才执行；抽完 warmupDraw() 会置 drawn=true，判定里也带了 !drawn（两处都有）。 */
    if (roomIsAuto($r)                                    // manual 模式老流程一字不变
        && (int)($r['turn']['no'] ?? 1) === 1              // 只管第 1 回合（之后由 turnPass 负责）
        && sstr($r['turn']['phase'] ?? '') === 'start'      // 只在开始阶段
        && empty($r['turn']['pending'])                    // 已有待决策窗口 ⇒ 不重复
        && empty($r['turn']['drawn'])                      // 本回合已抽过 ⇒ 不重复
        && sstr($r['first'] ?? '') !== '' && sstr($r['first'] ?? '') !== '0'   // 猜拳已结算（first 初始为 0）
        && !empty($r['zones']['1']['deck']) && !empty($r['zones']['2']['deck'])  // 双方都装完卡组
    ) {
        $tpStart = sstr($r['turn']['tp'] ?? '1');
        $noStart = (int)($r['turn']['no'] ?? 1);
        // 抽牌张数与 case 'warmup' **同一份表达式**（规则 1011：先攻第 1 回合目抽 1 张，其余 2 张）。
        // 🚨 不许另起一套规则 —— 两处一旦不同步，同一局就会「有人抽 1 张有人抽 2 张」且两边都测得通。
        $nStart = (sstr($r['first'] ?? '') === $tpStart && $noStart === 1) ? 1 : 2;
        warmupDraw($r, $tpStart, $nStart, '回合开始：抽牌');
        $r['turn']['pending'] = [
            'type' => 'wakeup',       // 等待「重置确认」
            'seat' => $tpStart,       // 需要决策的座位（当前 TP）
            'ts'   => (int)round(microtime(true) * 1000),
        ];
        $touched = true;   // 抽牌改了状态 → 本次请求必须 rev++（否则客户端看不到这次变化）
    }
    if ($touched) $r['rev']++;
    // 胜负判定放在**所有 op 跑完之后**统一做一次（规则 0502）：
    // 牌库归零的途径不止 draw —— 破弃牌库、`deck` 落点、加载卡组、对决结算都可能把它变 0，
    // 在每个 case 里各写一遍迟早漏掉一条（正是 ops 表 +=2 那种静默缺口的老路）。
    // 只在 $touched 时判：被拒绝的 op 不该触发判定，也不该改写 over。
    // ⚠️ **undo 例外**：撤销的语义是「回到上一步的判断」，若撤销完立刻重判，
    //    玩家只要牌库为空就会被反复钉死在「已结束」上，撤销等于没用（快照里的 ov 白存了）。
    //    所以这一次请求里只要跑过 undo，就跳过后置判定，让 over 完全由快照决定。
    if ($touched && !$sawUndo) {
        if (battleOf($r) === null) triggerResolveAll($r, $seat, 'immediate');
        checkGameOver($r, function (string $m) use (&$r, $seat): void { addLog($r, $seat, $m); });
    }
    return $secret;
}

/* ---------- auth ---------- */
// §12.3-③ 纵深防御：房间 JSON 里只存 token 的 sha256，明文不落盘。
// 静态目录暴露（§12 P0）由 hy4-sec 用 router.php 堵，这里负责**即使文件被下载也不可用**那层。
function tokenHash(string $t): string { return hash('sha256', $t); }

// 发/收 token 的统一入口。之所以要额外记一份 _tok，是因为从文件读进来的可能**已经是 hash**（新房间），
// 再 hash 一次就成了 hash(hash(明文))，永远对不上号 —— 必须有个「这个还是明文」的标记，旧房间才能无感自动升级。
// _tok 纯内存：saveRoom 落盘前会消费掉并 unset，sanitize 也绝不会回传。
function setToken(array &$r, string $seat, ?string $plain): void {
    $r['tokens'][$seat] = $plain;
    $r['_tok'][$seat] = $plain;
}

function seatByToken(array $r, ?string $token): string {
    if (!is_string($token) || $token === '') return 's';
    $h = tokenHash($token);
    foreach (['1', '2'] as $p) {
        $st = sstr($r['tokens'][$p] ?? '');
        if ($st === '') continue;
        // 双轨：明文（v3 之前落的旧房间）与 sha256（新房间）都接受。
        // 比较一律走 hash_equals，不能退化成 == —— 否则 token 校验会重新暴露计时侧信道。
        if (hash_equals($st, $token) || hash_equals($st, $h)) return $p;
    }
    return 's'; // spectator
}

/* ---------- actions ---------- */
$act = $_GET['act'] ?? '';
$in = body();
// 用户/卡组用 ?act=user&op=login 这种「act + op 都走 query」的形态：
// 它们是一次性单发操作（没有房间 ops 那种批量语义），塞进 body 只会让 curl 调试更啰嗦。
$uop = sstr($_GET['op'] ?? '');

/* ==================== 用户系统 + 卡组库（docs/14 Phase 1）====================
 * 三条安全底线（任何一条破了都是真漏洞，不是「体验问题」）：
 *  ① 密码只存 password_hash() 的 bcrypt 摘要，**任何响应都不回显 pass_hash**；
 *  ② token 只认 POST body，绝不读 query —— URL 会进访问日志 / 浏览器历史 / Referer；
 *  ③ 卡号入库前过 validCardId() 白名单：卡号最终会被前端拼进 innerHTML，是存储型 XSS 的老入口。
 */

/** 从 body 里的 token 反查当前用户；失败即 fail（观战/房间 seat token 与这里完全无关） */
function needAuth(array $in): array
{
    $t = trim(sstr($in['token'] ?? ''));
    $s = $t === '' ? null : store()->getSession($t);
    if (!$s) fail('未登录或登录已过期，请重新登录', 401);
    $u = store()->getUserById((string)($s['uid'] ?? ''));
    if (!$u) fail('未登录或登录已过期，请重新登录', 401);
    return $u;
}

/** 卡组名/卡号的统一校验。空名拒、超长拒、卡号必须过白名单 */
function normDeckName($v): string
{
    $n = trim(sstr($v));
    if ($n === '') fail('卡组名不能为空');
    if (mb_strlen($n) > 24) fail('卡组名最多 24 个字');
    return $n;
}
function normCards($raw): array
{
    if (!is_array($raw)) fail('cards 必须是卡号数组');
    $out = [];
    foreach ($raw as $c) {
        $cid = trim(sstr($c));
        // 不把用户输入回显进 err：错误文案本身也会被前端渲染，回显等于给了一条反射型 XSS 路径
        if (!validCardId($cid)) fail('卡号格式不合法（只允许「字母数字-字母数字」，如 CH-1234）');
        $out[] = $cid;
    }
    if (count($out) > DECK_MAX_CARDS) fail('卡组最多 ' . DECK_MAX_CARDS . ' 张');
    return $out;
}
function normVisibility($v): string
{
    return sstr($v) === 'public' ? 'public' : 'private';
}

/** 对外的卡组视图：**剔除 owner_uid**，只给昵称。uid 是内部主键，给出去等于送一份可枚举的账号表 */
function deckView(array $d, string $viewerUid, string $ownerNick): array
{
    $cards = is_array($d['cards'] ?? null) ? array_values(array_map('strval', $d['cards'])) : [];
    return [
        'id' => (string)$d['id'],
        'name' => (string)($d['name'] ?? ''),
        'cards' => $cards,
        'count' => count($cards),
        'visibility' => (($d['visibility'] ?? 'private') === 'public') ? 'public' : 'private',
        'copy_count' => (int)($d['copy_count'] ?? 0),
        'forked_from' => isset($d['forked_from']) && $d['forked_from'] !== '' ? (string)$d['forked_from'] : null,
        'updated_at' => (int)($d['updated_at'] ?? $d['created_at'] ?? 0),
        'mine' => ((string)($d['owner_uid'] ?? '')) === $viewerUid && $viewerUid !== '',
        'owner' => $ownerNick,
    ];
}
/** 批量取昵称（公开库列表要显示作者），同一次请求内按 uid 缓存，避免 60 条列表读 60 次盘 */
function nickOf(string $uid, array &$cache): string
{
    if ($uid === '') return '';
    if (isset($cache[$uid])) return $cache[$uid];
    $u = store()->getUserById($uid);
    $cache[$uid] = $u ? (string)($u['nick'] ?? '') : '';
    return $cache[$uid];
}

/* Phase 2（docs/14 §11.3）：存储层故障必须变成 503 + JSON，而不是 PHP 致命错误。
 *
 * 为什么整段包：act=user / act=deck 的每一行都可能碰存储，而且很多是**间接**碰 ——
 * needAuth()、nickOf()、deckView() 里都藏着 store() 调用，只包最外层的某一次调用会漏。
 *
 * ⚠️ 下面这两个 if 块的缩进故意没有跟着 try 一起缩进：业务逻辑一行都不动，
 * 本次 diff 只有新增的 try { 与末尾的 } catch {...} 两处，方便 review 时一眼确认「没夹带私货」。
 */
try {

if ($act === 'user') {
    if ($uop === 'register') {
        $name = strtolower(trim(sstr($in['username'] ?? '')));
        if (!preg_match('/^[a-z0-9_-]{3,20}$/', $name)) {
            fail('用户名只能是 3-20 位字母/数字/下划线/短横线');
        }
        $pw = sstr($in['password'] ?? '');
        if (strlen($pw) < 6) fail('密码至少 6 位');
        // bcrypt 只取前 72 字节：超长部分静默失效，用户以为设了长密码其实没用 → 直接拒
        if (strlen($pw) > 72) fail('密码最多 72 字节');
        $nick = mb_substr(trim(sstr($in['nick'] ?? '')), 0, 24);
        if ($nick === '') $nick = $name;
        try {
            $u = store()->createUser($name, password_hash($pw, PASSWORD_DEFAULT), $nick);
        } catch (RuntimeException $e) {
            // 「后端不可用」不能在这里被吃成 409：这一层只负责把业务码翻成人话，
            // 基础设施故障必须抛给最外层统一回 503 —— 否则同一次 MySQL 故障，
            // 登录报「服务暂时不可用」而注册报「注册失败，请重试」，用户会以为是账号问题。
            if (strncmp($e->getMessage(), '存储后端不可用', strlen('存储后端不可用')) === 0) throw $e;
            fail($e->getMessage() === 'USERNAME_TAKEN' ? '用户名已被占用' : '注册失败，请重试', 409);
        }
        $tok = store()->createSession($u['uid']);
        echo json_encode(['ok' => true, 'token' => $tok, 'uid' => $u['uid'],
                          'username' => $u['username'], 'nick' => $u['nick']], JSON_UNESCAPED_UNICODE);
        exit;
    }
    if ($uop === 'login') {
        $name = strtolower(trim(sstr($in['username'] ?? '')));
        $pw = sstr($in['password'] ?? '');
        $u = $name === '' ? null : store()->getUserByName($name);
        // 「用户名不存在」与「密码错」必须同一个文案：分开说等于送一套账号枚举接口
        if (!$u || !password_verify($pw, (string)($u['pass_hash'] ?? ''))) {
            fail('用户名或密码错误', 401);
        }
        $tok = store()->createSession($u['uid']);
        echo json_encode(['ok' => true, 'token' => $tok, 'uid' => $u['uid'],
                          'username' => $u['username'], 'nick' => $u['nick']], JSON_UNESCAPED_UNICODE);
        exit;
    }
    if ($uop === 'logout') {
        // 幂等：token 无效也回 ok。否则前端无法区分「已经登出」与「登出失败」而反复重试
        store()->deleteSession(trim(sstr($in['token'] ?? '')));
        echo json_encode(['ok' => true]); exit;
    }
    if ($uop === 'me') {
        $u = needAuth($in);
        echo json_encode(['ok' => true, 'uid' => $u['uid'], 'username' => $u['username'],
                          'nick' => $u['nick']], JSON_UNESCAPED_UNICODE);
        exit;
    }
    if ($uop === 'rename') {
        $u = needAuth($in);
        $nick = mb_substr(trim(sstr($in['nick'] ?? '')), 0, 24);
        if ($nick === '') fail('昵称不能为空');
        store()->updateUser($u['uid'], ['nick' => $nick]);
        echo json_encode(['ok' => true, 'nick' => $nick], JSON_UNESCAPED_UNICODE); exit;
    }
    fail('unknown user op');
}

if ($act === 'deck') {
    $cache = [];
    if ($uop === 'browse') {
        // 公开浏览：不需要登录（访客也能看，才叫「公开」）。但**只吐公开卡组**，且不带 owner_uid。
        $list = store()->listPublicDecks(80, sstr($_GET['q'] ?? ''));
        $out = [];
        foreach ($list as $d) {
            $out[] = deckView($d, '', nickOf((string)($d['owner_uid'] ?? ''), $cache));
        }
        echo json_encode(['ok' => true, 'decks' => $out], JSON_UNESCAPED_UNICODE); exit;
    }
    if ($uop === 'detail') {
        $d = store()->getDeck(trim(sstr($_GET['id'] ?? ($in['id'] ?? ''))));
        if (!$d) fail('卡组不存在', 404);
        $viewer = '';
        $t = trim(sstr($in['token'] ?? ''));
        $s = $t === '' ? null : store()->getSession($t);
        if ($s) $viewer = (string)($s['uid'] ?? '');
        $isOwner = $viewer !== '' && $viewer === (string)($d['owner_uid'] ?? '');
        if (($d['visibility'] ?? 'private') !== 'public' && !$isOwner) fail('卡组不存在', 404);  // 私有卡组对他人等同不存在
        echo json_encode(['ok' => true,
                          'deck' => deckView($d, $viewer, nickOf((string)($d['owner_uid'] ?? ''), $cache))],
                         JSON_UNESCAPED_UNICODE);
        exit;
    }

    $me = needAuth($in);            // 以下全部需要登录
    $uid = (string)$me['uid'];

    if ($uop === 'mine') {
        $out = [];
        foreach (store()->listUserDecks($uid) as $d) {
            $out[] = deckView($d, $uid, (string)($me['nick'] ?? ''));
        }
        echo json_encode(['ok' => true, 'decks' => $out], JSON_UNESCAPED_UNICODE); exit;
    }
    if ($uop === 'create') {
        if (store()->countUserDecks($uid) >= DECK_MAX_PER_USER) fail('卡组数量已达上限（' . DECK_MAX_PER_USER . ' 个）');
        $d = store()->createDeck([
            'owner_uid' => $uid,
            'name' => normDeckName($in['name'] ?? ''),
            'cards' => normCards($in['cards'] ?? []),
            'visibility' => normVisibility($in['visibility'] ?? 'private'),
            'forked_from' => null,
            'copy_count' => 0,
        ]);
        echo json_encode(['ok' => true, 'id' => $d['id'],
                          'deck' => deckView($d, $uid, (string)($me['nick'] ?? ''))], JSON_UNESCAPED_UNICODE);
        exit;
    }
    if ($uop === 'update' || $uop === 'publish' || $uop === 'unpublish' || $uop === 'delete' || $uop === 'copy') {
        $id = trim(sstr($in['id'] ?? ''));
        $src = store()->getDeck($id);
        if ($src && ($src['owner_uid'] ?? '') !== $uid) {
            // 别人的卡组：只有 copy 有意义（且必须公开）；其余操作一律按「不存在」处理，不泄露存在性
            if ($uop !== 'copy' || ($src['visibility'] ?? 'private') !== 'public') {
                $src = null;
            }
        }
        if (!$src) fail('卡组不存在', 404);
        $isMine = ($src['owner_uid'] ?? '') === $uid;

        if ($uop === 'delete') {
            store()->deleteDeck($id);
            echo json_encode(['ok' => true]); exit;
        }
        if ($uop === 'publish' || $uop === 'unpublish') {
            store()->updateDeck($id, ['visibility' => $uop === 'publish' ? 'public' : 'private']);
            echo json_encode(['ok' => true, 'id' => $id, 'visibility' => $uop === 'publish' ? 'public' : 'private'],
                             JSON_UNESCAPED_UNICODE);
            exit;
        }
        if ($uop === 'update') {
            $patch = [];
            if (array_key_exists('name', $in)) $patch['name'] = normDeckName($in['name']);
            if (array_key_exists('cards', $in)) $patch['cards'] = normCards($in['cards']);
            if (array_key_exists('visibility', $in)) $patch['visibility'] = normVisibility($in['visibility']);
            if (!$patch) fail('没有要改的字段');
            store()->updateDeck($id, $patch);
            $fresh = store()->getDeck($id);
            echo json_encode(['ok' => true, 'deck' => deckView($fresh ?: $src, $uid, (string)($me['nick'] ?? ''))],
                             JSON_UNESCAPED_UNICODE);
            exit;
        }
        // copy：核心功能（docs/14 §0 第 4 条）—— 复制一份进自己的库，源 copy_count++
        if (store()->countUserDecks($uid) >= DECK_MAX_PER_USER) fail('卡组数量已达上限（' . DECK_MAX_PER_USER . ' 个）');
        $cards = is_array($src['cards'] ?? null) ? array_values(array_map('strval', $src['cards'])) : [];
        $name = mb_substr((string)($src['name'] ?? '未命名') . '（副本）', 0, 24);
        $new = store()->createDeck([
            'owner_uid' => $uid,
            'name' => $name,
            // ⚠️ 复制必须是**深拷贝卡号数组**：直接引用 $src['cards'] 在文件后端下没问题，
            // 但换 MySQL 后若用同一份 JSON 串写库，任何「就地改副本」都会串改源（先例：房间数组引用）
            'cards' => $cards,
            'visibility' => 'private',            // 副本默认私有：是否公开由作者自己决定
            'forked_from' => $id,
            'copy_count' => 0,
        ]);
        if (!$isMine) store()->incrementCopyCount($id);   // 复制自己的卡组不该给自己刷热度
        echo json_encode(['ok' => true, 'id' => $new['id'],
                          'deck' => deckView($new, $uid, (string)($me['nick'] ?? ''))], JSON_UNESCAPED_UNICODE);
        exit;
    }
    fail('unknown deck op');
}
} catch (RuntimeException $e) {
    // 只认「存储后端不可用」这个前缀 —— store.php 里 MysqlStore 连接失败 / 表不存在时打的标。
    // 其余 RuntimeException **原样重抛**：USERNAME_TAKEN、USER_CREATE_FAILED 这些业务码，
    // 各有各的处理分支（重名要回「用户名已被占用」的 409），被这层泛化 catch 吞掉
    // 就等于把「用户重名」变成「服务不可用」，前端提示全乱。
    $msg = $e->getMessage();
    if (strncmp($msg, '存储后端不可用', strlen('存储后端不可用')) === 0) {
        // 详情（DSN / 库名 / 表名 / 主机）只进服务端日志：
        // 回给前端等于白送一份「这台机器上有什么数据库」的侦察报告。
        error_log('[store] 503 ' . $msg);
        fail('存储服务暂时不可用，请稍后再试', 503);
    }
    throw $e;
}

// v1.4 房间 GC：每个请求先扫一遍（内部 5 分钟节流，命中节流窗口时只 stat 一个戳文件）。
// act=list 强制扫：大厅刷新是人手动触发的、频率低，用户点进来时看到的就是删干净后的列表。
gcRooms($ROOMS, ROOM_TTL, $act === 'list');

/* docs/32 §2.1：站位限制点阵是**纯公开数据**（不含房间 / token / 账号），
 * 但 data/ 不在 server/router.php 的 /web/ 白名单内 —— 只能经 api.php 输出，
 * 绝不为它单独开一个静态目录（那等于把 /data/ 连同仓库其它目录一起放行）。
 * 输出走 lycee_json()：非法 UTF-8 时 json_encode 返回 false，裸 echo 会给出空 body。 */
if ($act === 'poslimit') {
    $pf = dirname(__DIR__) . '/data/card_poslimit.json';
    $pj = is_file($pf) ? json_decode((string)@file_get_contents($pf), true) : null;
    if (!is_array($pj)) {
        http_response_code(503);
        echo lycee_json(['err' => '站位限制数据暂时不可用']); exit;
    }
    header('Cache-Control: public, max-age=3600');
    echo lycee_json(['ok' => true, 'count' => count($pj), 'poslimit' => $pj]); exit;
}

/* 第四期 P2-b：卡面能力条目（docs/32 §9.1）。前端**不许**自己解析 eff（AGENTS §5 第 1 条：
   凭印象写进契约 → 整条分支变死代码），所以能力列表必须由服务端给。两种取法：
     · 批量：?act=abilities&cids=CH-1400,CH-1899 → {ok,count,abilities:{CH-1400:[…],…}}
     · 单张：?act=abilities&cid=CH-1400           → 同上（abilities 里只有这一条）
   纯公开数据（与 poslimit 同一纪律）：只读卡库，不含房间 / token / 账号，因此不需要入座。
   输出走 lycee_json()：eff 里可能有非法 UTF-8（OCR 产物），裸 echo 会给出空 body（X-08/X-09）。
   `cid` 一律过 validCardId 白名单：卡号最终会被前端拼进 DOM，脏卡号是存储型 XSS 的老入口。
   数据读不到（cards.json 缺失）→ 503 + JSON，绝不返回空 body。 */
if ($act === 'abilities') {
    $raw = sstr($_GET['cids'] ?? '');
    if ($raw === '') $raw = sstr($_GET['cid'] ?? '');
    $want = [];
    foreach (preg_split('/[,;\s]+/', $raw) ?: [] as $one) {
        $one = trim($one);
        if ($one === '' || !validCardId($one)) continue;   // 非法卡号静默跳过（不打断其它卡）
        if (!in_array($one, $want, true)) $want[] = $one;  // 去重：同一张卡问两次没有意义
        if (count($want) >= 40) break;                     // 上限：一次批量最多 40 张（前端只问场上的角色）
    }
    if (!$want) {
        http_response_code(400);
        echo lycee_json(['err' => '请指定要查询的卡号（cid 或 cids）']); exit;
    }
    $out = [];
    $itemGrants = [];
    foreach ($want as $one) {
        $out[$one] = lycee_card_abilities($one);
        $ig = itemGrantAbilitySpec($one);
        if ($ig !== null) $itemGrants[$one] = $ig;
    }
    $basicDeclNames = [];
    foreach (basicAbilityNames() as $bn) {
        if (abilityEffectType($bn) === 'decl' && basicAbilityAction($bn) !== null) {
            $basicDeclNames[] = $bn;
        }
    }
    header('Cache-Control: public, max-age=3600');   // 卡面数据不随对局变化
    echo lycee_json([
        'ok' => true,
        'count' => count($out),
        'abilities' => $out,
        'itemGrants' => $itemGrants,
        'basicDeclNames' => $basicDeclNames,
    ]); exit;
}

if ($act === 'gc') {
    // 供 cron / tools/clean_rooms.php 之外的调用方手动触发；只删过期房间，不接任何 room 参数，
    // 因此不存在「传个 id 就删谁」的越权面。
    $g = gcRooms($ROOMS, ROOM_TTL, true);
    echo json_encode(['ok' => true, 'deleted' => $g['deleted'], 'locked' => $g['locked'],
                      'scanned' => $g['scanned']], JSON_UNESCAPED_UNICODE); exit;
}

if ($act === 'list') {
    $list = [];
    foreach (glob("$ROOMS/*.json") ?: [] as $f) {
        $j = json_decode((string)file_get_contents($f), true);
        if (!$j) continue;
        // 过期房间本轮 GC 可能还没轮到（锁占用/坏文件），一律不列出来 —— 让「大厅里的房间」
        // 与「还在磁盘上的房间」不再等价，是这次改动的核心语义。
        $la = (int)($j['lastActive'] ?? 0);
        if ($la <= 0) $la = (int)@filemtime($f);
        if (time() - $la > ROOM_TTL) continue;
        $list[] = ['id' => $j['id'], 'name' => $j['name'], 'hasPass' => $j['pass'] !== '',
                   'p1' => $j['players']['1'], 'p2' => $j['players']['2'], 'rev' => $j['rev']];
    }
    usort($list, fn($a, $b) => $b['rev'] <=> $a['rev']);
    echo json_encode(['ok' => true, 'rooms' => $list]); exit;
}

if ($act === 'create') {
    $name = trim(sstr($in['name'] ?? ''));
    $pass = sstr($in['pass'] ?? '');
    $r = newRoom(mb_substr($name, 0, 24) ?: '未命名房间', $pass);
    // 规则模式由建房方决定（生产前端按顶栏「自动结算」开关传 auto；不传 / 传其它值 = manual）。
    // 为什么不默认 auto：测试脚本、AI、第三方工具都直接 act=create，默认 auto 会让它们全部按新守门被拒。
    $r['mode'] = (sstr($in['mode'] ?? '') === 'auto') ? 'auto' : 'manual';
    $id = $r['id'];
    $tok = bin2hex(random_bytes(8));
    $r['players']['1'] = mb_substr(trim(sstr($in['player'] ?? 'P1')), 0, 12) ?: 'P1';
    setToken($r, '1', $tok);   // 明文只在内存；saveRoom 落盘时自动降级为 hash
    // 建不落盘 = 返回一个不存在的房间号，玩家进不去还看不到原因 → 必须当场拒
    saveRoomOrFail($r);
    echo json_encode(['ok' => true, 'room' => $id, 'seat' => '1', 'token' => $tok]); exit;
}

if ($act === 'join') {
    $r = loadRoom(sstr($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    if (($r['pass'] ?? '') !== '' && $r['pass'] !== sstr($in['pass'] ?? '')) { unlockRoom($r); fail('密码错误'); }
    $seat = 's'; $tok = bin2hex(random_bytes(8));
    $nm = mb_substr(trim(sstr($in['player'] ?? 'P')), 0, 12) ?: 'P';
    if (!$r['tokens']['1'] || !$r['players']['1']) { $seat = '1'; $r['players']['1'] = $nm; setToken($r, '1', $tok); }
    elseif (!$r['tokens']['2'] || !$r['players']['2']) { $seat = '2'; $r['players']['2'] = $nm; setToken($r, '2', $tok); }
    else $tok = 'spectator-' . $tok;   // 观战者不占座，自然也不落任何 token
    // 座位/token 没落盘的话，发回去的 token 下次请求必然认证失败 → 必须当场拒
    saveRoomOrFail($r);
    echo json_encode(['ok' => true, 'room' => $r['id'], 'seat' => $seat, 'token' => $tok]); exit;
}

if ($act === 'leave') {
    // 离开房间：只解绑身份（tokens/players），房间与桌面状态一律保留。
    // 安全约束同 act=op —— room/token 只认 POST body，不读 query（token 进 URL 会落进日志/历史）。
    $r = loadRoom(sstr($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    // 不校验密码：离开是退出动作，token 本身就是凭证；且 join 端已校验过密码才发得出 token。
    // seatByToken 用 hash_equals 逐个比对，查不到即 's' —— 保证无效 token 绝不会误清任何座位。
    $seat = seatByToken($r, sstr($in['token'] ?? ''));
    if ($seat === 's') {
        // 观战者（含 spectator- 前缀）本无占座记录；无效 token 同样走这里 —— 幂等成功，
        // 且对「房间是否存在/座位是否有人」不返回任何额外信息，避免被当成探测接口。
        unlockRoom($r);
        echo json_encode(['ok' => true, 'seat' => 's']); exit;
    }
    // 仅清身份绑定；zones/tokensUi/log 等房间状态保留（上一局的牌仍在，座位可被新人接续）
    setToken($r, $seat, null);   // 走统一入口，确保 _tok 同步清空（否则 saveRoom 可能把旧明文 hash 回去）
    $r['players'][$seat] = null;
    $r['rev']++;                 // 与其他玩家的 rev 比对挂钩，否则对方轮询一直 same:true，看不到座位已空
    // 没落盘就等于「嘴上说走了、座位上还挂着人」（新玩家进不来）→ 必须当场拒
    saveRoomOrFail($r);
    echo json_encode(['ok' => true, 'seat' => $seat]); exit;
}

if ($act === 'state') {
    $r = loadRoom(sstr($_GET['room'] ?? ''));
    if (!$r) fail('房间不存在');
    if (($r['pass'] ?? '') !== '' && $r['pass'] !== sstr($_GET['pass'] ?? '')) { unlockRoom($r); fail('密码错误'); }
    $seat = seatByToken($r, sstr($_GET['token'] ?? ''));
    $rev = (int)($_GET['rev'] ?? 0);
    touchRoom($r);   // 轮询即「在用」：否则纯观战的房间会被 6h GC 误杀（见 touchRoom 注释）
    if ($rev === $r['rev']) { unlockRoom($r); echo json_encode(['ok' => true, 'same' => true, 'rev' => $rev]); exit; }
    $out = sanitize($r, $seat);
    unlockRoom($r);
    $out['seat'] = $seat; $out['same'] = false;
    echo lycee_json($out); exit;
}

if ($act === 'op') {
    // 安全约束：op 的 room/token 只认 POST body，绝不回退读 query ——
    // token 进 URL 会落进 access log / 浏览器历史 / Referer，等同于凭证泄漏。
    // 脚本化调用请把 room/token 放进 JSON body（与前端一致）。
    $r = loadRoom(sstr($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    $seat = seatByToken($r, sstr($in['token'] ?? ''));
    if ($seat === 's') { unlockRoom($r); fail('观战者不能操作（或 token 失效，请重新加入）'); }
    // ops 必须是数组：字符串直传 applyOps(array) 会抛 TypeError Fatal，裸 HTML 混入响应
    if (!is_array($in['ops'] ?? null)) { unlockRoom($r); fail('bad ops'); }
    $secret = applyOps($r, $seat, $in['ops']);
    // 操作没落盘 = 「客户端以为成功、盘上还停在上一步」：下一轮轮询就把画面退回，
    // 玩家会以为操作被吞。宁可当场报「本次操作未生效」，也不要给假成功。
    saveRoomOrFail($r);
    $out = sanitize($r, $seat);
    unlockRoom($r);
    $out['seat'] = $seat; $out['secret'] = $secret;
    echo lycee_json($out); exit;
}

fail('unknown act');
