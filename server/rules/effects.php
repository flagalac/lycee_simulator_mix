<?php
declare(strict_types=1);
/**
 * server/rules/effects.php — 效果**执行**层（契约：docs/28 §3.3 + docs/31 §2.5）
 *
 * 第三期起「解析」不再属于本文件：parseEffect($cid) 直接委托 server/rules/ast.php 的
 * lycee_ast_parse()（T-027 交付的 AST v1，独立实现、自带 --selftest、自己读 data/ast_rules.json）。
 * 本文件只剩两件事：
 *   ① parseEffect() 的兼容外壳 —— 返回结构不变（永远是数组，最差是 unknown + raw）；
 *   ② applyEffect() 按 docs/31 §2.5 那张表**消费** AST。
 *
 * 为什么执行口径必须这么窄（AGENTS.md §0）：自动结算只做能一眼定死的效果。规则文言里绝大多数
 * 效果都带「～できる」「好きな値にする」「対象を選ぶ」，凡是要选目标 / 要延后时点的一律降级为
 * 「提示原文、不执行」。猜错一次就是把对局改错，比不结算危险得多。
 *
 * 四个落点，只有前两个会「执行」：
 *   auto    draw / discard / rest / wakeup / trash（以及**每一句都认得**的 seq） → 照做
 *   costed  + requires **只含用法标记**（cost-declare） → 执行 steps；unparsed 逐句提示
 *   costed  + requires 含 tap（[T] / このキャラを横に置く …） → **一步都不执行**，整条提示原文
 *   人工登记 partial → 执行 steps，manual 逐句提示
 *   choice / unknown / 任一句不认得 → 一步都不执行，逐句提示原文
 *
 * `tap` 那档为什么必须整条拒执行：payCost 只处理宣言区的费用卡，**不校验 [T] 是否真付过**；
 * 放行就等于「宣言白抽 1 张」（CH-0004 正是这个反例）。而 `cost-declare` 是**用法标记**，
 * 「使用」这个动作本身就让条件成立 —— 两者混为一谈，要么 EV-0656 的抽 1 被误禁，
 * 要么 CH-0004 的 [T] 被白嫖。
 */

// 解析器（只读依赖）：它自己负责 data/ast_rules.json 与卡库，本文件不碰规则表。
require_once __DIR__ . '/ast.php';

// 单次抽/弃的硬上限：AST 里的 n 来自精确解析，理论上 1~3；这里只做脏数据兜底，
// 不让一个畸形 ast 把整副卡组搬空（那种 bug 在日志里看起来完全正常）。
const EFFECT_BATCH_MAX = 10;
// 「照做」的单步类型表：applyEffect 与 effectStep / seq 分支共用一份，
// 三个地方各写一份的话，加一种类型时迟早漏掉其中一处（后果是静默不结算）。
const EFFECT_AUTO_TYPES = ['draw', 'discard', 'rest', 'wakeup', 'trash'];
// 可自动放行的**用法标记**代价（白名单，不是黑名单）：不在表里的 requires 一律当作
// 「要真付的场上代价」处理 —— 宁可少结算，也绝不替玩家白打一张。
const EFFECT_USAGE_COST = ['cost-declare'];

/** 标量转字符串（本文件被 api.php require，但不依赖它里面的 sstr()：单独 php -l 也能跑） */
function effectStr($v): string { return is_scalar($v) ? (string)$v : ''; }

/**
 * 从 web/cards.json 取一张卡的效果原文（只读，进程内静态缓存）。
 *
 * 现在只在**降级提示**里用到（tap 那档必须把整条原文交回玩家，而 costed AST 不携带 raw）。
 * 文件不存在 / 卡号不在库里 → 返回空串，提示会退化成「（无效果文本）」—— 绝不猜。
 */
function lycee_card_eff(string $cid): string
{
    // 2026-12-11：房间级缓存优先（api.php 的 cardMetaApply 装填）。效果原文在房间的 cardData 里
    // 已经有一份时，不再读 5.4MB 的 cards.json；CLI/单测没有这个全局时照旧走文件。
    $ov = $GLOBALS['CARD_EFF_OVERRIDE'] ?? null;
    if (is_array($ov) && array_key_exists($cid, $ov)) return (string)$ov[$cid];
    static $cards = null;
    if ($cards === null) {
        $cards = [];
        // server/rules/effects.php → 仓库根/web/cards.json
        $file = dirname(__DIR__, 2) . '/web/cards.json';
        if (is_file($file)) {
            $j = json_decode((string)file_get_contents($file), true);
            if (is_array($j) && isset($j['cards']) && is_array($j['cards'])) $cards = $j['cards'];
        }
    }
    $c = $cards[$cid] ?? null;
    if (!is_array($c)) return '';
    return is_scalar($c['eff'] ?? null) ? (string)$c['eff'] : '';
}

/**
 * parseEffect($cid) → ast —— **委托** server/rules/ast.php（docs/31 §2.5）。
 *
 * 返回值的契约与第一期一致：**永远**是可落盘的数组，调用方不需要判 null。
 *   auto    → ['type'=>'draw','n'=>1] 这类确定结构
 *   costed  → ['type'=>'costed','requires'=>[...],'steps'=>[...], 'unparsed'=>[...]]
 *   其余    → ['type'=>'unknown'|'choice','raw'=>'<原文>']（raw **必须**非空，日志要写给玩家看）
 */
function parseEffect(string $cid): array
{
    $ast = lycee_ast_parse($cid);
    if (is_array($ast)) return $ast;
    // 理论上到不了这里（ast.php 保证返回数组）；真到了也必须是「不执行 + 带原文」。
    return ['type' => 'unknown', 'raw' => '（卡 ' . $cid . ' 的效果无法解析，需手动处理）'];
}

/** 提示用的原文：优先 ast.raw（unknown/choice 自带），否则回读卡库（costed 不带 raw） */
function effectTextOf(array $ast, string $card): string
{
    $raw = effectStr($ast['raw'] ?? '');
    if ($raw !== '') return $raw;
    $raw = $card !== '' ? lycee_card_eff($card) : '';
    return $raw !== '' ? $raw : '（无效果文本）';
}

/**
 * 降级通道：任何「不合法 / 不认得 / 定位不到」的路径最终都走这里。
 * 只写日志，**不动任何区** —— 这是「不猜、不静默结算」的唯一落点。
 * 逐句调用（unparsed 的每一句各写一条），玩家照着日志就知道还剩哪几句要自己处理。
 */
function effectManual(array &$r, string $seat, array $lines): void
{
    $n = 0;
    foreach ($lines as $ln) {
        $s = effectStr($ln);
        if ($s === '') continue;
        addLog($r, $seat, '需手动处理：' . $s, 'activation');
        $n++;
    }
    if ($n === 0) addLog($r, $seat, '需手动处理：（无效果文本）', 'activation');
}

/** 老名字保留：一期就是它把「降级」收敛成一个出口，调用方/文档都在引用这个名字 */
function effectFallback(array &$r, string $seat, array $ast): void
{
    effectManual($r, $seat, [effectTextOf($ast, '')]);
}

/**
 * 执行**一个** auto 步（draw / discard / rest / wakeup / trash）。
 * 返回 false = 这一步的类型不认识（调用方负责降级，本函数绝不自己猜）。
 *
 * $tag 由 applyEffect 统一拼（「结算 #seq（卡号）：」），这样一条多句效果的每行日志都能对上同一条宣言。
 */
function effectStep(array &$r, string $seat, array $ast, array $item, string $tag): bool
{
    $type = effectStr($ast['type'] ?? '');
    $card = effectStr($item['card'] ?? '');

    switch ($type) {
        case 'draw': {
            $n = (int)($ast['n'] ?? 0);
            // 数量不合法 → 降级，不猜
            if ($n < 1 || $n > EFFECT_BATCH_MAX) { effectManual($r, $seat, [effectTextOf($ast, $card)]); return true; }
            $deck = $r['zones'][$seat]['deck'] ?? [];
            $taken = array_splice($deck, 0, $n);
            $r['zones'][$seat]['deck'] = $deck;
            foreach ($taken as $k => $c) $taken[$k]['f'] = true;   // 抽到手牌即正面（与 op draw 一致）
            $r['zones'][$seat]['hand'] = array_merge($r['zones'][$seat]['hand'] ?? [], $taken);
            // 如实记录实际抽到的张数：卡组不足时不能谎报（同 case 'draw' 的口径）
            $got = count($taken);
            addLog($r, $seat, $tag . ($got === 0 ? '卡组已空，抽不到牌'
                : ($got === $n ? "抽 $n 张" : "抽 $n 张（卡组不足，实际 $got 张）")), 'activation');
            return true;
        }
        case 'discard': {
            $n = (int)($ast['n'] ?? 0);
            if ($n < 1 || $n > EFFECT_BATCH_MAX) { effectManual($r, $seat, [effectTextOf($ast, $card)]); return true; }
            $hand = $r['zones'][$seat]['hand'] ?? [];
            $gone = array_splice($hand, 0, $n);
            $r['zones'][$seat]['hand'] = $hand;
            foreach ($gone as $c) trashCard($r, $seat, $c);
            addLog($r, $seat, $tag . '弃 ' . count($gone) . ' 张 → 墓地', 'activation');
            return true;
        }
        case 'rest':
        case 'wakeup':
        case 'trash': {
            // target=self → 只认「宣言的那一张卡」本身，而且只认它**还在自己场上**的情况。
            // 找不到就按降级口径提示原文：猜「大概是某个角色」正是本层明令禁止的事。
            // （宣言时卡「仍在手牌」，所以真卡走 rest/wakeup/trash 时多半会落到提示分支。）
            $cid = (int)($item['i'] ?? 0);
            $k = null;
            foreach (($r['zones'][$seat]['field'] ?? []) as $idx => $c)
                if ((int)($c['i'] ?? 0) === $cid) { $k = $idx; break; }
            if ($k === null) { effectManual($r, $seat, [effectTextOf($ast, $card)]); return true; }
            if ($type === 'wakeup') {
                $r['zones'][$seat]['field'][$k]['r'] = 0;
                addLog($r, $seat, $tag . '卡 ' . $cid . ' 恢复未行动（r 1 → 0）', 'activation');
            } elseif ($type === 'rest') {
                // 「横に置く」= 进横置区（TAPPED），与 [T] 支付的原地旋转是两条路径（docs/13 §3.2）
                $c = $r['zones'][$seat]['field'][$k];
                array_splice($r['zones'][$seat]['field'], $k, 1);
                unset($c['fromSlot'], $c['x'], $c['y']);
                $c['slot'] = TAPPED; $c['r'] = 1; $c['f'] = true;
                $r['zones'][$seat][TAPPED][] = $c;
                addLog($r, $seat, $tag . '卡 ' . $cid . ' 横置（→ 横置区）', 'activation');
            } else {
                $c = $r['zones'][$seat]['field'][$k];
                array_splice($r['zones'][$seat]['field'], $k, 1);
                trashCard($r, $seat, $c);
                addLog($r, $seat, $tag . '卡 ' . $cid . ' 破棄 → 墓地', 'activation');
                if (function_exists('triggerOnLeave')) triggerOnLeave($r, $seat, $c, 'immediate');
            }
            return true;
        }
    }
    return false;
}

/**
 * applyEffect(array &$r, string $seat, array $item) —— 按 docs/31 §2.5 消费一条已结算的链条目
 *
 * $seat 是**宣言者**的座位（抽自己的牌、弃自己的手牌），不是结算按钮的点击者：
 * 对应宣言逆序结算时（规则 1092-1099），点结算的可能是链主，效果却必须落在各自宣言者的名下。
 * $item 就是 chain.items 里那一条：['seq','seat','i','cards','card','layer','dst','needsCost','paid','ast']。
 *
 * 只动 `zones` 与 `log` 两处，**不碰 chain**（chain 的增删由 api.php 的 resolve 分支负责）。
 */
function applyEffect(array &$r, string $seat, array $item): void
{
    $ast   = (isset($item['ast']) && is_array($item['ast'])) ? $item['ast'] : ['type' => 'unknown', 'raw' => ''];
    $type  = effectStr($ast['type'] ?? 'unknown');
    $card  = effectStr($item['card'] ?? '');
    $seq   = (int)($item['seq'] ?? 0);
    $tag   = '结算 #' . $seq . '（' . ($card !== '' ? $card : '未知卡') . '）：';
    $steps = (isset($ast['steps']) && is_array($ast['steps'])) ? array_values($ast['steps']) : [];

    // ① 单步 auto：照做（一期就是这么做的，行为一个字不变）
    if (in_array($type, EFFECT_AUTO_TYPES, true)) { effectStep($r, $seat, $ast, $item, $tag); return; }

    // ② seq：ast.php 只在**每一句都认得**时才产出 seq（否则给 unknown）→ 逐句照做。
    //    先整体验一遍再执行：跑到一半才发现第三句不认得，就等于「部分执行」——那是最危险的落点。
    if ($type === 'seq') {
        if ($steps) {
            foreach ($steps as $st)
                if (!is_array($st) || !in_array(effectStr($st['type'] ?? ''), EFFECT_AUTO_TYPES, true)) {
                    effectManual($r, $seat, [effectTextOf($ast, $card)]);
                    return;
                }
            foreach ($steps as $st) effectStep($r, $seat, $st, $item, $tag);
            return;
        }
        effectManual($r, $seat, [effectTextOf($ast, $card)]);
        return;
    }

    // ③ costed：代价分两类，处置完全不同（docs/29 §9.3）
    if ($type === 'costed') {
        $req = (isset($ast['requires']) && is_array($ast['requires'])) ? array_map('effectStr', $ast['requires']) : [];
        $unp = (isset($ast['unparsed']) && is_array($ast['unparsed'])) ? array_map('effectStr', $ast['unparsed']) : [];
        // 只放行「用法标记」；tap / 横に置く / 未来新增的标记一律按「要真付的代价」处理。
        $onlyUsage = ($req !== []) && (array_diff($req, EFFECT_USAGE_COST) === []);
        if (!$onlyUsage) {
            // 整条提示原文，一步都不执行：[T] 这类代价系统无法验证，放行就是替玩家白抽一张
            effectManual($r, $seat, [effectTextOf($ast, $card)]);
            return;
        }
        foreach ($steps as $st)
            if (!is_array($st) || !in_array(effectStr($st['type'] ?? ''), EFFECT_AUTO_TYPES, true)) {
                effectManual($r, $seat, [effectTextOf($ast, $card)]);
                return;
            }
        foreach ($steps as $st) effectStep($r, $seat, $st, $item, $tag);
        // 没解析到的句子逐句提示：EV-0656 就靠这条把「条件装备」那句交回玩家
        if ($unp) effectManual($r, $seat, $unp);
        return;
    }

    // ④ 人工登记 partial（data/ast_rules.json 的 whole 表）：执行 steps，manual 逐句提示
    if ($type === 'partial') {
        $man = (isset($ast['manual']) && is_array($ast['manual'])) ? array_map('effectStr', $ast['manual']) : [];
        foreach ($steps as $st)
            if (!is_array($st) || !in_array(effectStr($st['type'] ?? ''), EFFECT_AUTO_TYPES, true)) {
                effectManual($r, $seat, array_merge([effectTextOf($ast, $card)], $man));
                return;
            }
        foreach ($steps as $st) effectStep($r, $seat, $st, $item, $tag);
        if ($man) effectManual($r, $seat, $man);
        return;
    }

    // ⑤ choice / unknown / 其它：一步都不执行，只把原文交回玩家
    effectManual($r, $seat, [effectTextOf($ast, $card)]);
}
