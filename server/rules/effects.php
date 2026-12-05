<?php
declare(strict_types=1);
/**
 * server/rules/effects.php — 效果 AST v0（契约：docs/28 §3.3）
 *
 * 为什么要有一个「极窄白名单」而不是通用解析器：本项目的边界是**自动结算只做能一眼定死的效果**
 * （AGENTS.md §0）。规则文言（`rule/lycee_verture_rule_text_all.txt`）里绝大多数效果都带「～できる」
 * 「好きな値にする」「対象を選ぶ」这类需要玩家决策的句式，凡是要选目标 / 要延后时点的效果一律
 * **降级为「提示原文、不执行」** —— 猜错一次就是把对局改错，比不结算危险得多。
 *
 * 三条硬约束（违反任何一条就等于偷偷替玩家做决定）：
 *  ① 只做**整段文本精确命中** —— 不认子串。子串匹配会把
 *     「創作 / [T] / 自分のデッキから１枚ドローする。」（CH-0004：要先付 [T] 代价）当成
 *     「宣言就白抽 1 张」，而前置条件根本没被支付。
 *  ② 「～できる」绝不当作「必须」：可选效果一律 unknown（不执行）。
 *  ③ 命中不了就 unknown，结算时只写日志「需手动处理：<原文>」，**不动任何区**。
 *
 * v0 白名单（当前真实卡池里没有任何一张卡的整段文本正好是这些句子，因此线上实际几乎全是 unknown ——
 * 这是刻意的：v0 只保证「链能走完、命令能落地」，不保证「效果能自动跑」。等 docs/27 的解析器
 * 做到能识别「手順 + 代价」之后，再逐条放宽）。
 */

// 单次抽/弃的硬上限：AST 里的 n 来自精确解析，理论上 1~3；这里只做脏数据兜底，
// 不让一个畸形 ast 把整副卡组搬空（那种 bug 在日志里看起来完全正常）。
const EFFECT_BATCH_MAX = 10;

/**
 * 从 web/cards.json 取一张卡的效果原文（只读，进程内静态缓存）。
 *
 * 为什么不把卡库塞进 server/：服务端刻意「不加载卡库」（见 api.php 的 cardLayer 注释），
 * 卡号自带类型就够用了。效果文本只在结算这一处需要，所以这里单独按需读一次。
 * 文件不存在 / 卡号不在库里 → 返回空串，parseEffect 会把它当 unknown —— 绝不猜。
 */
function lycee_card_eff(string $cid): string
{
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
 * parseEffect($cid) → ast（docs/28 §3.3 的白名单 v0）
 *
 * 返回值**永远**是一个可落盘的数组，调用方不需要判 null：
 *   命中 → ['type'=>'draw','n'=>1] 这类确定结构
 *   未命中 → ['type'=>'unknown','raw'=>'<原文>']
 */
function parseEffect(string $cid): array
{
    $raw = lycee_card_eff($cid);
    // 折叠所有空白（含全角空格/换行）：卡池里的效果文本换行与缩进不统一，
    // 但**只做空白归一**，绝不做标点或语序归一 —— 那一步就开始猜了。
    $flat = trim((string)preg_replace('/[\s\x{3000}]+/u', ' ', $raw));
    // 句末「。」可有可无（卡池里两种写法都存在）；除了这一个字符，别的都不许变
    $key = rtrim($flat, '。');

    // 白名单：**整段文本**必须与下面某一句**完全相等**（不是包含）
    static $table = [
        '自分のデッキから１枚ドローする' => ['type' => 'draw', 'n' => 1],
        '自分のデッキから２枚ドローする' => ['type' => 'draw', 'n' => 2],
        '自分のデッキから３枚ドローする' => ['type' => 'draw', 'n' => 3],
        '自分の手札から１枚破棄する'     => ['type' => 'discard', 'n' => 1, 'from' => 'hand'],
        '自分の手札から２枚破棄する'     => ['type' => 'discard', 'n' => 2, 'from' => 'hand'],
        'このキャラを横に置く'           => ['type' => 'rest', 'target' => 'self'],
        'このキャラをウェイクアップする' => ['type' => 'wakeup', 'target' => 'self'],
        'このキャラを破棄する'           => ['type' => 'trash', 'target' => 'self'],
    ];
    if ($key !== '' && isset($table[$key])) return $table[$key];

    // unknown 也必须带原文：结算日志要写给玩家看「请自己处理这条」，没原文等于什么都没说。
    if ($raw === '') return ['type' => 'unknown', 'raw' => '（卡 ' . $cid . ' 的效果文本为空，不在卡库内）'];
    return ['type' => 'unknown', 'raw' => $raw];
}

/**
 * 降级通道：任何「不合法 / 不认得 / 定位不到」的路径最终都走这里。
 * 只写一条日志，**不动任何区** —— 这是「不猜、不静默结算」的唯一落点。
 * 单独成函数而不是写在内联分支里，是为了让「漏写提示」这件事在代码结构上不可能发生
 * （switch 里每一处 reject 都是 $this 一行，读代码时一眼就能数清有几处）。
 */
function effectFallback(array &$r, string $seat, array $ast): void
{
    $raw = is_scalar($ast['raw'] ?? null) ? (string)$ast['raw'] : '';
    if ($raw === '') $raw = '（无效果文本）';
    addLog($r, $seat, '需手动处理：' . $raw);
}

/**
 * applyEffect(array &$r, string $seat, array $item) —— 执行一条已结算的链条目
 *
 * $seat 是**宣言者**的座位（抽自己的牌、弃自己的手牌），不是结算按钮的点击者：
 * 对应宣言逆序结算时（规则 1092-1099），点结算的可能是链主，效果却必须落在各自宣言者的名下。
 * $item 就是 chain.items 里那一条：['seq','seat','i','card','layer','ast','paid']。
 *
 * 只动 `zones` 与 `log` 两处，**不碰 chain**（chain 的增删由 api.php 的 resolve 分支负责）。
 */
function applyEffect(array &$r, string $seat, array $item): void
{
    $ast   = (isset($item['ast']) && is_array($item['ast'])) ? $item['ast'] : ['type' => 'unknown', 'raw' => ''];
    $type  = is_scalar($ast['type'] ?? null) ? (string)$ast['type'] : 'unknown';
    $card  = is_scalar($item['card'] ?? null) ? (string)$item['card'] : '';
    $seq   = (int)($item['seq'] ?? 0);
    $tag   = '结算 #' . $seq . '（' . ($card !== '' ? $card : '未知卡') . '）：';

    switch ($type) {
        case 'draw': {
            $n = (int)($ast['n'] ?? 0);
            if ($n < 1 || $n > EFFECT_BATCH_MAX) { effectFallback($r, $seat, $ast); break; }   // 数量不合法 → 降级，不猜
            $deck = $r['zones'][$seat]['deck'] ?? [];
            $taken = array_splice($deck, 0, $n);
            $r['zones'][$seat]['deck'] = $deck;
            foreach ($taken as $k => $c) $taken[$k]['f'] = true;   // 抽到手牌即正面（与 op draw 一致）
            $r['zones'][$seat]['hand'] = array_merge($r['zones'][$seat]['hand'] ?? [], $taken);
            // 如实记录实际抽到的张数：卡组不足时不能谎报（同 case 'draw' 的口径）
            $got = count($taken);
            addLog($r, $seat, $tag . ($got === 0 ? '卡组已空，抽不到牌'
                : ($got === $n ? "抽 $n 张" : "抽 $n 张（卡组不足，实际 $got 张）")));
            break;
        }
        case 'discard': {
            $n = (int)($ast['n'] ?? 0);
            if ($n < 1 || $n > EFFECT_BATCH_MAX) { effectFallback($r, $seat, $ast); break; }
            $hand = $r['zones'][$seat]['hand'] ?? [];
            $gone = array_splice($hand, 0, $n);
            $r['zones'][$seat]['hand'] = $hand;
            foreach ($gone as $c) trashCard($r, $seat, $c);
            addLog($r, $seat, $tag . '弃 ' . count($gone) . ' 张 → 墓地');
            break;
        }
        case 'rest':
        case 'wakeup':
        case 'trash': {
            // target=self → 只认「宣言的那一张卡」本身，而且只认它**还在自己场上**的情况。
            // 找不到就按 unknown 口径提示原文：猜「大概是某个角色」正是 v0 明令禁止的事。
            // （宣言时卡「仍在手牌」，所以真卡走 rest/wakeup/trash 时多半会落到提示分支 —— 这没问题，
            //   因为 v0 的白名单里这三条本来就没在真实卡池命中过。）
            $cid = (int)($item['i'] ?? 0);
            $k = null;
            foreach (($r['zones'][$seat]['field'] ?? []) as $idx => $c)
                if ((int)($c['i'] ?? 0) === $cid) { $k = $idx; break; }
            if ($k === null) { effectFallback($r, $seat, $ast); break; }
            if ($type === 'wakeup') {
                $r['zones'][$seat]['field'][$k]['r'] = 0;
                addLog($r, $seat, $tag . '卡 ' . $cid . ' 恢复未行动（r 1 → 0）');
            } elseif ($type === 'rest') {
                // 「横に置く」= 进横置区（TAPPED），与 [T] 支付的原地旋转是两条路径（docs/13 §3.2）
                $c = $r['zones'][$seat]['field'][$k];
                array_splice($r['zones'][$seat]['field'], $k, 1);
                unset($c['fromSlot'], $c['x'], $c['y']);
                $c['slot'] = TAPPED; $c['r'] = 1; $c['f'] = true;
                $r['zones'][$seat][TAPPED][] = $c;
                addLog($r, $seat, $tag . '卡 ' . $cid . ' 横置（→ 横置区）');
            } else {
                $c = $r['zones'][$seat]['field'][$k];
                array_splice($r['zones'][$seat]['field'], $k, 1);
                trashCard($r, $seat, $c);
                addLog($r, $seat, $tag . '卡 ' . $cid . ' 破棄 → 墓地');
            }
            break;
        }
        case 'unknown':
        default: {
            effectFallback($r, $seat, $ast);
            break;
        }
    }
}
