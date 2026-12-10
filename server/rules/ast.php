<?php
declare(strict_types=1);
/**
 * server/rules/ast.php — 效果 AST v1 解析器（第二期 · T-027，全新文件）
 *
 * 契约：docs/29 §3（三档口径）+ §4（AST v1 语法）；硬约束继承 docs/28 §3.3。
 * 独立实现，**不 require 也不改** server/rules/effects.php（那是第一期返工现场，合并留给第三期）。
 *
 * 三档，只有两种落点会「执行」，其中只有 auto 会自动执行：
 *   auto   整段解析成单一路径、无分支、无目标选择 → 可自动结算
 *   choice 含选择词（好きな / 選ぶ / 対象 / できる …）→ 不执行，原文交回玩家
 *   unknown 解析不出来 / 文本为空 / 判定有歧义 → 不执行，只提示原文
 *   costed 有前置代价（[T] / このキャラを横に置く / コストとして宣言する）→ **只标记，绝不自动支付**
 *
 * 为什么不猜（这条比「能解析多少张」重要得多）：
 *   猜错一次就是把对局改错，比不结算危险得多。所以：
 *   ① 只做**整段 / 整句相等**匹配，不做子串匹配；
 *   ② 数量只认确定数字，出现「好きな数」一律 choice；
 *   ③ 「～できる」绝不当作「必须」；
 *   ④ 任何拿不准的路径唯一落点是 unknown，并且必须带 raw 原文。
 *
 * 规则全部放在 data/ast_rules.json（数据不是代码）：改句式不改 PHP。本文件只实现
 * 「折叠空白 → 查表 → 逐句分解 → 判代价/选择/限制 → 降级」这一条固定流程。
 *
 * 返回值**永远**是可 json_encode 的数组，调用方不需要判 null。
 */

const AST_VERSION   = 'ast-v1';
const AST_RAW_EMPTY = '（无效果文本）';

/** 仓库根：server/rules/ast.php → ../.. */
function ast_root(): string
{
    return dirname(__DIR__, 2);
}

/**
 * 规则表（进程内静态缓存）。表缺失/损坏时退化成「空表」—— 结果是全部 unknown，
 * 也就是「什么都不做」，这是唯一可接受的失败模式（绝不是猜一条规则出来）。
 */
function ast_rules(): array
{
    static $rules = null;
    if ($rules !== null) return $rules;

    $rules = [
        'clause'      => [],
        'whole'       => [],
        'cost_marker' => [],
        'cost_prefix' => [],
        'protect'     => [],
        'choice'      => [],
        '_notes'      => [],
    ];
    $file = ast_root() . '/data/ast_rules.json';
    if (is_file($file)) {
        $j = json_decode((string)file_get_contents($file), true);
        if (is_array($j)) {
            foreach (array_keys($rules) as $k) {
                if (isset($j[$k]) && is_array($j[$k])) $rules[$k] = $j[$k];
            }
        }
    }
    return $rules;
}

/** 卡库（只读，进程内静态缓存）。服务端刻意不加载卡库，这里按需读一次。 */
function ast_cards(): array
{
    static $cards = null;
    if ($cards !== null) return $cards;

    $cards = [];
    $file  = ast_root() . '/web/cards.json';
    if (is_file($file)) {
        $j = json_decode((string)file_get_contents($file), true);
        if (is_array($j) && isset($j['cards']) && is_array($j['cards'])) $cards = $j['cards'];
    }
    return $cards;
}

/** 取一张卡的效果原文；卡号不在库 / 无 eff → 空串（绝不猜） */
function ast_card_text(string $cid): string
{
    // 2026-12-11：房间级缓存优先（api.php 的 cardMetaApply 装填）。CLI/单测没有这个全局时照旧读文件。
    $ov = $GLOBALS['CARD_EFF_OVERRIDE'] ?? null;
    if (is_array($ov) && array_key_exists($cid, $ov)) return (string)$ov[$cid];
    $cards = ast_cards();
    $c = $cards[$cid] ?? null;
    if (!is_array($c)) return '';
    $e = $c['eff'] ?? null;
    return is_scalar($e) ? (string)$e : '';
}

/**
 * 归一：折叠所有空白（含 U+3000 全角空格 / 换行）→ 单空格，trim，去掉句末「。」。
 * 只做这三件事。改标点、改语序、做同义替换都属于「猜」，一律不做。
 */
function ast_fold(string $raw): string
{
    $s = preg_replace('/[\s\x{3000}]+/u', ' ', $raw);
    $s = trim((string)$s);
    $s = preg_replace('/。+$/u', '', $s);
    return (string)$s;
}

/** 「原文」字段：原文为空时给固定说明，保证 raw 永远非空字符串 */
function ast_show(string $raw): string
{
    return ($raw === '') ? AST_RAW_EMPTY : $raw;
}

/** 命中列表里的任意一个词（用于 protect / choice 这类判定词表） */
function ast_hits(string $fold, array $list): bool
{
    foreach ($list as $kw) {
        if (!is_scalar($kw)) continue;
        $k = (string)$kw;
        if ($k !== '' && strpos($fold, $k) !== false) return true;
    }
    return false;
}

/**
 * 句首可剥离的 token？
 * 只允许两类，其它一律不许剥（剥错了就等于在猜）：
 *   ① 已知的前置代价本身（data/ast_rules.json 的 cost_prefix.text）
 *   ② [T] / [0] / [月] 这类方括号标记，或纯汉字/片假名/英数（能力名、卡名）
 *      —— 不含助词「をはに」与标点，否则它是句子不是名字。
 */
function ast_skippable(string $tok, array $rules): bool
{
    if ($tok === '') return false;
    foreach ($rules['cost_prefix'] as $m) {
        if (is_array($m) && isset($m['text']) && (string)$m['text'] === $tok) return true;
    }
    if (preg_match('/^\[[^\[\]]*\]$/u', $tok) === 1) return true;
    if (preg_match('/[をはに、。・（）：]/u', $tok) === 1) return false;
    return preg_match('/^[\p{Han}\p{Katakana}\p{Latin}\p{Nd}ー]+$/u', $tok) === 1;
}

/**
 * 单句 → 单步 AST；解析不出来返回 null。
 *
 * 匹配顺序：整句相等 → 剥掉句首 1..n-1 个 token 后再整句相等。
 * 被剥掉的 token 必须是 ast_skippable()（能力名 / 标记 / 前置代价），
 * 而剩下那一段仍然必须**整句相等** —— 所以这一步不会把「. . . 抽 1」的子串当成效果。
 */
function ast_clause_step(string $clause, array $rules): ?array
{
    $clause = trim($clause);
    if ($clause === '') return null;

    if (isset($rules['clause'][$clause]) && is_array($rules['clause'][$clause])) {
        return $rules['clause'][$clause];
    }

    // v2：带数量的句式模式（整句词表装不下「N 枚 / N 体」的组合，逐句硬编码会无限膨胀）。
    // 只收**能一眼定死动作和数量**的几类（实测占未识别结果句的绝大多数）。
    // ⚠️ 只认「する」收尾（确定执行）；「することができる」是**可选**效果 —— 归 choice，
    //    不在自动结算里执行（docs/29 §9.3 的「できる 一律不当必须」）。
    $num = '[０-９0-9]+';
    if (preg_match('/^(相手|自分)のデッキを(' . $num . ')枚破棄する$/u', $clause, $m)) {
        $n = ast_num($m[2]);
        if ($n > 0) return ['type' => 'discard', 'n' => $n, 'from' => 'deck', 'who' => $m[1] === '相手' ? 'opp' : 'self'];
    }
    if (preg_match('/^自分のデッキから(' . $num . ')枚ドローする$/u', $clause, $m)) {
        $n = ast_num($m[1]);
        if ($n > 0) return ['type' => 'draw', 'n' => $n];
    }
    // 「自分は自分のデッキから N 枚ドローする」—— 同一动作的另一种主语写法（实测 43 句）
    if (preg_match('/^自分は自分のデッキから(' . $num . ')枚ドローする$/u', $clause, $m)) {
        $n = ast_num($m[1]);
        if ($n > 0) return ['type' => 'draw', 'n' => $n];
    }
    // 「相手の手札をランダムに N 枚破棄する」—— 动作与数量都确定；随机只是选哪几张，
    // 而「破弃 N 张」这个**结果**是定死的（服务端只需从对手手牌里随手取 N 张，不需要选）。
    if (preg_match('/^相手の手札をランダムに(' . $num . ')枚破棄する$/u', $clause, $m)) {
        $n = ast_num($m[1]);
        if ($n > 0) return ['type' => 'discard', 'n' => $n, 'from' => 'hand', 'who' => 'opp', 'random' => true];
    }
    // 「そのキャラを…」这类**目标未绑定**的句子一律不收：「そのキャラ」指向谁要由前置句决定，
    // 收进来就是猜（AGENTS §0）。同理「持ち主の手札に入れる」（bounce）也不收 ——
    // AST 认得出但 effects.php 没有对应执行分支，等于「解析成功、执行静默跳过」，
    // 那是最难查的一类失效（AGENTS §5 第 4 条）。要么两边一起加，要么都不加。
    // （`このキャラを行動済み状態にする` 已由整句词表覆盖，这里不再重复。）

    $tokens = preg_split('/ /u', $clause, -1, PREG_SPLIT_NO_EMPTY);
    if (!is_array($tokens)) return null;
    $n = count($tokens);
    for ($k = 1; $k < $n; $k++) {
        $rest = implode(' ', array_slice($tokens, $k));
        if (!isset($rules['clause'][$rest]) || !is_array($rules['clause'][$rest])) continue;
        $ok = true;
        for ($i = 0; $i < $k; $i++) {
            if (!ast_skippable((string)$tokens[$i], $rules)) { $ok = false; break; }
        }
        if ($ok) return $rules['clause'][$rest];
    }
    return null;
}

/** 全角/半角数字 → int（只认 0-9，认不出返回 0 = 调用方放弃这条） */
function ast_num(string $s): int
{
    $s = str_replace(
        ['０', '１', '２', '３', '４', '５', '６', '７', '８', '９'],
        ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
        $s
    );
    return ctype_digit($s) ? (int)$s : 0;
}

/**
 * 前置代价识别（只识别、只标记，绝不自动支付）。
 *   cost_marker：文本任意位置出现（例：CH-2199 的「この特殊能力はコストとして宣言する」）
 *   cost_prefix：句首出现且其后仍有文本（例：「このキャラを横に置く 自分のデッキから１枚ドローする」）
 * 注意：EV-0292 的「コストとして宣言**されている**」不含「コストとして宣言する」这个子串，
 * 所以不会被误判成 costed —— 被动引用别人代价的卡，不是本卡自身的代价。
 */
function ast_requires(string $fold, array $rules): array
{
    $req = [];
    foreach ($rules['cost_marker'] as $m) {
        if (!is_array($m)) continue;
        $t = isset($m['text']) ? (string)$m['text'] : '';
        $r = isset($m['require']) ? (string)$m['require'] : '';
        if ($t === '' || $r === '') continue;
        if (strpos($fold, $t) !== false && !in_array($r, $req, true)) $req[] = $r;
    }
    foreach ($rules['cost_prefix'] as $m) {
        if (!is_array($m)) continue;
        $t = isset($m['text']) ? (string)$m['text'] : '';
        $r = isset($m['require']) ? (string)$m['require'] : '';
        if ($t === '' || $r === '') continue;
        if (strpos($fold, $t) === 0 && strlen($fold) > strlen($t) && !in_array($r, $req, true)) $req[] = $r;
    }
    return $req;
}

/**
 * AST v2 · 条件触发切分（docs/32 §1 的 P3 / docs/29 §9.2 第 2 条）。
 *
 * 实测依据（docs/29 §9.2）：放宽阶梯 930 → 996 → **2561** 里，只拆格式噪声只 +66（几乎白干），
 * **拆条件触发 +1565**（差「とき」/「場合」两类）。所以第三期方向是给 AST 长 trigger 节点，
 * 而不是继续堆动作词汇（堆词汇的天花板就是 996）。
 *
 * ⚠️ 必须在**单句**上切，不能在整段上切：卡面原文长这样
 *     `オーダーステップ\n[0]\n 闇の住人\n 相手ターン開始時、…する。未行動状態にしたとき、…ドローする。`
 *   折叠后能力名 / 代价行 / 前一句效果全挤进同一串。在整段上找「とき」会把这一大坨都当成 `when`，
 *   产出的 trigger 条件侧根本不是「条件」。所以这里先按「。」切句，再逐句判条件结构。
 *
 * 结构：单句形如「〈条件〉とき、〈结果〉」/「〈条件〉場合、〈结果〉」
 *   → ['type'=>'trigger','when'=>条件句,'then'=>[结果步...]]
 *
 * ⚠️ 三条纪律（全部来自 AGENTS §0「不猜、不静默结算」）：
 *   ① 条件句必须真的以 とき / 場合 结尾，且紧跟「、」；否则不算条件结构；
 *   ② 结果侧必须解析得出来；认不出 → 不作 trigger（宁可退回 unknown，也不执行半截）；
 *   ③ 条件本身**从不执行**：服务端没有「时机」状态机，产出 trigger 只是告诉玩家
 *      「这是条件触发、要你自己判时机」，绝不在结算时凭空认定条件成立 —— 那正是「改错对局」的来源。
 *
 * 返回 null = 这一句不是可识别的条件触发；返回数组 = trigger 步。
 */
function ast_trigger_clause(string $clause, array $rules): ?array
{
    $clause = trim($clause);
    if ($clause === '') return null;

    // 条件收尾词只认「とき」「場合」（docs/29 §9.2 实测这两类占绝大多数）。
    // 注意「時」汉字不在此列 —— 官方两种写法混用，但只认平假名这两个词表可控；
    // 把「時、」也收进来会误伤「相手ターン開始時、」这种**时机词**（它后面接的是效果而非条件成立）。
    foreach (['とき', '場合'] as $kw) {
        $kwLen = mb_strlen($kw, 'UTF-8');
        // 找到「とき、」/「場合、」这个边界：关键字后紧跟全角/半角逗号
        $needle = $kw . '、';
        $p = mb_strpos($clause, $needle, 0, 'UTF-8');
        if ($p === false) {
            $needle = $kw . '，';
            $p = mb_strpos($clause, $needle, 0, 'UTF-8');
        }
        if ($p === false) continue;

        $when = trim(mb_substr($clause, 0, $p + $kwLen, 'UTF-8'));
        $thenRaw = trim(mb_substr($clause, $p + $kwLen + 1, null, 'UTF-8'));
        if ($when === '' || $thenRaw === '') continue;

        // ② 结果侧必须解析得出；认不出就放弃这一句
        $then = [];
        foreach (explode('。', $thenRaw) as $one) {
            $one = trim($one);
            if ($one === '') continue;
            $step = ast_clause_step($one, $rules);
            if ($step === null) return null;
            $then[] = $step;
        }
        if (!$then) return null;

        // 条件句本身也要「像条件」：至少 3 个字，避免「とき、」这种残句被当成条件
        if (mb_strlen($when, 'UTF-8') < 3) return null;

        return [
            'type' => 'trigger',
            'when' => $when,        // 条件句原文：**只展示，不执行**（服务端没有时机状态机）
            'then' => $then,        // 结果步：等玩家确认条件成立后再手动处理
        ];
    }
    return null;
}

/**
 * AST v2 · 卡面结构切分（docs/29 §9.2 第 3 条）。
 *
 * 为什么必须先做这一步（实测数字）：**40.4%（3927 张）**的卡把「代价行 `[0]`」「属性行」
 * 和效果正文混在同一段文本里。折叠成一行之后，能力名标题、代价标记、正文全挤成一串，
 * 条件触发的 `when` 会把整个标题+代价行都吞进去（实测样本：
 *   `オーダーステップ [0] 竜の因子 このキャラを相手が…の対象に指定したとき`），
 * 产出的「条件」根本不是条件。所以条件切分之前，必须先把正文摘出来。
 *
 * 卡面真实形态（换行分隔，见 data 样本）：
 *   `オーダーステップ\n[0]\nイチゴさん\n[0]\n相手のデッキを２枚破棄する。…`
 *   ↑ 能力名（可多行）  ↑ 代价行   ↑ 能力名    ↑ 正文
 *
 * 切分规则（**只做行级过滤，不改一个字**）：
 *   · 丢弃「纯代价行」：整行只由 `[0]` / `[宙宙]` / `[雪]` 这类属性标记构成（可带空格）；
 *   · 丢弃「纯标题行」：不含句末「。」且不含动词性收尾的短行（能力名 / 属性名）；
 *   · 其余按换行拼回正文。
 * ⚠️ 只丢**整行**，绝不在行内删字符 —— 行内删除会把「[0]を支払う」这类真实语义咬掉。
 * 返回：正文串（不含标题/代价行）。全被过滤掉时返回空串，调用方按「无正文」处理（不猜）。
 */
function ast_body_segments(string $raw): string
{
    $lines = preg_split('/\r\n|\r|\n/u', $raw);
    if (!is_array($lines)) return $raw;
    $keep = [];
    foreach ($lines as $line) {
        $t = trim((string)$line);
        if ($t === '') continue;
        // ① 纯代价行：整行只是 [..] / 属性标记的组合（允许空格与中点分隔）
        if (preg_match('/^(?:\[[^\]]*\]\s*)+$/u', $t)) continue;
        // ② 纯属性行（例：「[宙][宙]」「[雪]」已被 ① 覆盖；这里补「属性名并列」形态）
        if (preg_match('/^(?:[雪月花宙日](?:\s*[・、,]\s*|\s*))+$/u', $t)) continue;
        // ③ 标题行：**不含任何句末标点**且不含「する / した / できる」这类谓语收尾的短行。
        //    能力名（「オーダーステップ」「イチゴさん」「ブースト」）都长这样；
        //    而正文句子一定带「。」或至少一个谓语 —— 用这两个特征把它们分开。
        //    ⚠️ 只丢**整行**、且只在「短 + 无句末标点 + 无谓语收尾」三条同时满足时丢，
        //       避免把「相手キャラが４体以上の場合、[宙宙]を支払う」这种真实条件行误删（它含「支払う」）。
        if (mb_strlen($t, 'UTF-8') <= 20
            && !preg_match('/[。！？!?]/u', $t)
            && !preg_match('/(する|した|できる|される|される|いる|ある|ない|なる|受ける|得る|置く|破棄|移動|登場)/u', $t)) {
            // 进一步收紧：标题行通常不含逗号（有逗号的多半是句子片段）
            if (!preg_match('/[、，,]/u', $t)) continue;
        }
        $keep[] = $t;
    }
    if (!$keep) return '';
    return implode("\n", $keep);
}

/** unknown / choice 一律补 raw（原文，未折叠，交给玩家看） */
function ast_with_raw(array $ast, string $raw): array
{
    if (!isset($ast['type']) || !is_scalar($ast['type'])) $ast['type'] = 'unknown';
    $type = (string)$ast['type'];
    if (($type === 'unknown' || $type === 'choice') && !isset($ast['raw'])) {
        $ast['raw'] = ast_show($raw);
    }
    return $ast;
}

/** 解析一段效果文本（原文）→ AST。lycee_ast_parse() 与 CLI --text 都走这里。 */
function lycee_ast_parse_text(string $raw): array
{
    $rules = ast_rules();
    $fold  = ast_fold($raw);

    // 空文本：不算「无效果」的判定，只如实说「没有效果文本」，绝不往下猜
    if ($fold === '') return ['type' => 'unknown', 'raw' => AST_RAW_EMPTY];

    // ① 整段定档（人工复核过的，优先级最高，用来锁住降级结论）
    if (isset($rules['whole'][$fold]) && is_array($rules['whole'][$fold])) {
        return ast_with_raw($rules['whole'][$fold], $raw);
    }

    // ② 前置代价 → costed（只标记，不执行）
    $requires = ast_requires($fold, $rules);

    // ②-b AST v2 · 结构切分（docs/29 §9.2 第 3 条）：把「能力名标题行 / 代价行 [0]」从正文里剥掉。
    //      40.4% 的卡把代价行与正文混在一起，不切分的话条件侧会把标题整段吞进去。
    //      ⚠️ 切分只用于**解析**；整段定档表（①）与 raw 展示仍用原文，玩家看到的永远是卡面原文。
    $segSource = $fold;
    $bodyRaw = ast_body_segments($raw);
    if ($bodyRaw !== '') {
        $bodyFold = ast_fold($bodyRaw);
        // 只有切出「有实质内容且确实变短」的正文时才采用，否则保持原样（切口不可靠时宁可不动）
        if ($bodyFold !== '' && $bodyFold !== $fold) $segSource = $bodyFold;
    }

    // ③ 逐句分解（「。」切句；任一子句解析不出来 → 记 unparsed，整张不许自动结算）
    //    AST v2（P3）：每句先试**条件触发**（单句内「〈条件〉とき、〈结果〉」），再退v1 的整句词表。
    //    必须在单句上判 —— 见 ast_trigger_clause() 的注释：整段上找「とき」会把能力名/代价行/前一句
    //    全吞进 when，产出的条件侧根本不是条件。
    $steps    = [];
    $unparsed = [];
    foreach (explode('。', $segSource) as $clause) {
        $clause = trim($clause);
        if ($clause === '') continue;
        $step = ast_trigger_clause($clause, $rules);   // v2：先试条件触发
        if ($step === null) $step = ast_clause_step($clause, $rules);   // 退回 v1 整句词表
        if ($step === null) $unparsed[] = $clause;
        else $steps[] = $step;
    }

    if ($requires) {
        $ast = ['type' => 'costed', 'requires' => $requires, 'steps' => $steps];
        if ($unparsed) $ast['unparsed'] = $unparsed;
        return $ast;
    }

    if ($steps && !$unparsed) {
        if (count($steps) === 1) return $steps[0];
        return ['type' => 'seq', 'steps' => $steps];
    }

    // ③-b 整段就是一条条件触发（单句形态、无前置代价）：这时 $steps 里已经是 trigger 步。
    // 单独判一次是为了让「整张卡只有一个条件触发」直接返回 trigger 而不是被包成 seq，
    // 前端/AST 消费者只需认一种形状。有 unparsed 时**不**走这条（宁可 unknown，不执行半截）。
    if (!$requires && !$unparsed && count($steps) === 1 && ($steps[0]['type'] ?? '') === 'trigger') {
        return $steps[0];
    }

    // ④ 静态限制优先于选择词：否则「対象に指定できない」会被 choice 词「対象」误伤
    if (ast_hits($fold, $rules['protect'])) return ['type' => 'unknown', 'raw' => ast_show($raw)];

    // ⑤ 选择词 / 可选性（できる 一律不当「必须」）
    if (ast_hits($fold, $rules['choice'])) return ['type' => 'choice', 'raw' => ast_show($raw)];

    // ⑥ 唯一降级落点
    return ['type' => 'unknown', 'raw' => ast_show($raw)];
}

/**
 * 公开 API：lycee_ast_parse(string $cid): array
 * 永远返回可 json_encode 的数组（最差情况是 unknown + raw）。
 */
function lycee_ast_parse(string $cid): array
{
    /* ⚠️ 关键：**必须先试「拆分后的单个能力文本」**（2026-12-09 实测修正）。
       原因：`cards.json` 的 `eff` 字段是**多能力混杂的一段文本**，例如 CH-4052Z：
         「サポーター ⏎ 自分のデッキを２枚破棄する。 ⏎ デッキ・ボーナス ⏎ 相手のデッキを１枚破棄する。 ⏎ 総統 ⏎ …」
       直接拿这段去解析，能力名/费用行/多段效果会全部搅在一起 —— 实测 **88.5% 的卡因此解析不出**。
       而 `abilities.php`（`lycee_card_abilities`）**已经正确拆分**出「能力名 + 费用 + 该能力的 text」。
       实测对比（12044 条带文本的能力条目）：
         · 解析原始混杂 eff   → 完整解析 1.6%
         · 解析拆分后的 text  → 完整解析 **15.4%**（近 10 倍）
       所以顺序是：先逐条试拆分文本，任一成功就用它；全都失败才退回原来整段解析（保持旧行为兜底）。 */
    $best = null;
    if (function_exists('lycee_card_abilities')) {
        $abilities = lycee_card_abilities($cid);
        if (is_array($abilities) && $abilities) {
            foreach ($abilities as $a) {
                $text = trim((string)($a['text'] ?? ''));
                if ($text === '') continue;             // 纯能力名（无效果文本）不参与
                $one = lycee_ast_parse_text($text);
                $t = isset($one['type']) && is_scalar($one['type']) ? (string)$one['type'] : 'unknown';
                // 只要不是 unknown/choice，且没有残留子句，就算「这个能力能整条结算」
                if ($t !== 'unknown' && $t !== 'choice' && empty($one['unparsed'])) {
                    /* ⚠️ **必须补回这条能力的费用信息**（2026-12-09 实测回归修正）。
                       拆分后的 text 是「效果正文」，**不含该能力的费用行**（费用在 `$a['cost']` 里）。
                       若只返回 text 解析结果，`requires` 会丢失 —— 带 [T] 的卡就会**绕过代价直接执行**，
                       那是规则错误（实测 Y-07 立刻变红：CH-0004 应 type=costed/requires=[tap]，却变成了裸 draw）。
                       处理：能力有费用时，把结果包成 costed 并把 requires 拼回去。 */
                    $costList = is_array($a['cost'] ?? null) ? $a['cost'] : [];
                    if ($costList) {
                        $req = [];
                        foreach ($costList as $c) {
                            $cs = is_scalar($c) ? strtolower((string)$c) : '';
                            if ($cs === '') continue;
                            // 「T」= 支付行动状态（[T]）；其余属性代偿走通用 cost 标记
                            $req[] = ($cs === 't') ? 'tap' : 'cost-attr';
                        }
                        if ($req) {
                            // text 解析结果若本身已是 costed，取其 steps；否则它自己就是一个 step
                            $stepsIn = ($one['type'] === 'costed')
                                ? (is_array($one['steps'] ?? null) ? $one['steps'] : [])
                                : [$one];
                            // 把外层已有的 requires（若有）与费用合并，去重
                            $reqOut = array_values(array_unique(array_merge(
                                is_array($one['requires'] ?? null) ? $one['requires'] : [], $req)));
                            $one = ['type' => 'costed', 'requires' => $reqOut, 'steps' => $stepsIn];
                        }
                    }
                    $best = $one;
                    break;
                }
            }
        }
    }
    if ($best !== null) return $best;

    // 回退：整段解析（与旧行为一致，保证不倒退）
    $ast = lycee_ast_parse_text(ast_card_text($cid));
    $type = isset($ast['type']) && is_scalar($ast['type']) ? (string)$ast['type'] : 'unknown';
    if ($type === 'unknown' || $type === 'choice') {
        if (!isset($ast['raw']) || (string)$ast['raw'] === '') $ast['raw'] = AST_RAW_EMPTY;
    }
    return $ast;
}

// ─────────────────────────────────────────────────────────────
// 自测 / CLI
// ─────────────────────────────────────────────────────────────

/** 取一条说明（按卡号或按折叠句式），没有就返回空串 —— 只用于报告，不参与判定 */
function ast_note(string $text, string $cid): string
{
    $rules = ast_rules();
    if ($cid !== '' && isset($rules['_notes'][$cid]) && is_scalar($rules['_notes'][$cid])) {
        return (string)$rules['_notes'][$cid];
    }
    if ($text !== '' && isset($rules['_notes'][$text]) && is_scalar($rules['_notes'][$text])) {
        return (string)$rules['_notes'][$text];
    }
    return '';
}

/** 整段文本 → cid 索引（用于给每条 whole 规则找「代表卡」） */
function ast_whole_index(): array
{
    static $idx = null;
    if ($idx !== null) return $idx;
    $idx = [];
    foreach (ast_cards() as $cid => $c) {
        if (!is_array($c)) continue;
        $e = $c['eff'] ?? null;
        $f = ast_fold(is_scalar($e) ? (string)$e : '');
        if ($f === '') continue;
        $idx[$f][] = (string)$cid;
    }
    return $idx;
}

/** 全卡池三档计数（只用于报告事实：本表是抽样，unknown 绝大多数是「未收录」） */
function ast_pool_stats(): array
{
    $autoTypes = ['draw', 'discard', 'rest', 'wakeup', 'trash', 'seq'];
    $out = ['cards' => 0, 'auto' => 0, 'costed' => 0, 'choice' => 0, 'unknown' => 0];
    foreach (ast_cards() as $cid => $c) {
        $out['cards']++;
        $ast  = lycee_ast_parse((string)$cid);
        $type = isset($ast['type']) && is_scalar($ast['type']) ? (string)$ast['type'] : 'unknown';
        $bucket = in_array($type, $autoTypes, true) ? 'auto' : $type;
        if (!isset($out[$bucket])) $bucket = 'unknown';
        $out[$bucket]++;
    }
    return $out;
}

/**
 * --selftest 的数据源。cases 里每条都带 id / kind / ast / why：
 *   kind = rule-whole（整段规则 → 代表卡，整段文本完全相等才算代表卡）
 *        | rule-clause（子句规则 → 文本模式断言；卡池里没有整段等于该句的卡）
 *        | card（指定卡号）
 *        | template（构造的文本，覆盖 seq / 前置代价 / 空文本等形状）
 */
function ast_selftest(): array
{
    $rules = ast_rules();
    $index = ast_whole_index();      // fold => [cid, ...]
    $cases = [];

    $emptyNote = isset($rules['_notes']['_empty']) && is_scalar($rules['_notes']['_empty'])
        ? (string)$rules['_notes']['_empty'] : '原文为空 / 卡号不在卡库 → unknown(raw=无效果文本)，绝不猜。';

    // ① whole 规则：必须能在卡池里找到整段完全相同的代表卡
    $i = 0;
    foreach ($rules['whole'] as $text => $ast) {
        $i++;
        $text = (string)$text;
        $rep  = $index[$text] ?? [];
        $cid  = $rep ? (string)$rep[0] : '';
        // 说明按「任一张代表卡」查（同名异版卡如 EV-0304A/EV-0304 只给其中一张写了说明）
        $why = '';
        foreach ($rep as $rcid) {
            $why = ast_note($text, (string)$rcid);
            if ($why !== '') break;
        }
        if ($why === '') $why = ast_note($text, '');
        if ($cid === '') {
            $why = ($why !== '' ? $why . ' ' : '') . '（本条目在卡池里找不到整段相同的卡——疑似笔误，需修表）';
        }
        $cases[] = [
            'id'   => 'rule_whole_' . $i,
            'kind' => 'rule-whole',
            'cid'  => ($cid !== '' ? $cid : null),
            'text' => $text,
            'reps' => count($rep),
            'ast'  => ($cid !== '' ? lycee_ast_parse($cid) : null),
            'why'  => $why,
        ];
    }

    // ② clause 规则：卡池里没有整段等于该句的卡（docs/29 §2），用文本模式断言
    $i = 0;
    foreach ($rules['clause'] as $text => $ast) {
        $i++;
        $text = (string)$text;
        $reps = [];
        foreach ($index as $fold => $cids) {
            if (strpos((string)$fold, $text) === false) continue;
            foreach ($cids as $cid) { if (count($reps) < 3) $reps[] = (string)$cid; }
        }
        $cases[] = [
            'id'   => 'rule_clause_' . $i,
            'kind' => 'rule-clause',
            'cid'  => null,
            'text' => $text,
            'reps' => count($reps),
            'rep_sample' => $reps,
            'ast'  => lycee_ast_parse_text($text),
            'why'  => ast_note($text, '').' 卡池中没有任何一张卡的整段文本正好等于这句，故用文本模式断言；reps 是『含有这句式』的真实卡样本。',
        ];
    }

    // ③ 指定卡（含任务卡钦定的 4 张已知卡）
    $cards = [
        ['ch0004',  'CH-0004'],
        ['ev0656',  'EV-0656'],
        ['ch2199',  'CH-2199'],
        ['ev0292',  'EV-0292'],
        ['ch0050',  'CH-0050'],
        ['ch0286',  'CH-0286'],
        ['it0059',  'IT-0059'],
        ['ev0072',  'EV-0072'],
        ['ev0255',  'EV-0255'],
        ['ev0011c', 'EV-0011C'],
        ['it0019',  'IT-0019'],
        ['it0102',  'IT-0102'],
        ['ev0144',  'EV-0144'],
        ['ev0249',  'EV-0249'],
        ['ch0651',  'CH-0651'],
        ['zz0000',  'ZZ-0000'],
    ];
    foreach ($cards as $pair) {
        $id  = $pair[0];
        $cid = $pair[1];
        $why = ast_note('', $cid);
        if ($why === '') $why = $emptyNote;
        $cases[] = [
            'id'   => $id,
            'kind' => 'card',
            'cid'  => $cid,
            'text' => null,
            'ast'  => lycee_ast_parse($cid),
            'why'  => $why,
        ];
    }

    // ④ 构造文本（形状覆盖：seq / 前置代价 / 可选 / 空文本已由 zz0000 覆盖）
    $templates = [
        ['tpl_seq',      '自分のデッキから１枚ドローする。自分の手札から１枚破棄する'],
        ['tpl_tapdraw',  'このキャラを横に置く 自分のデッキから１枚ドローする'],
        ['tpl_choice_n', '好きな枚数ドローする'],
        ['tpl_dekiru',   '自分のデッキから１枚ドローすることができる'],
        // ── AST v2（P3）：条件触发的正反例，三条硬约束 ──
        // 正例：条件 + 可解析结果 → trigger，when 只含条件句（不能把前面的文本吞进来）
        ['tpl_trigger_ok',     'このキャラが登場したとき、自分のデッキから１枚ドローする'],
        // 反例一：结果侧认不出 → **不得**产出 trigger（宁可 unknown，也不执行半截）
        ['tpl_trigger_bad',    'このキャラが登場したとき、よくわからない処理をする'],
        // 反例二：没有「とき、/場合、」边界 → 不是条件结构，不得误判
        ['tpl_trigger_nocomma', 'このキャラが登場したとき自分のデッキから１枚ドローする'],
        // ── AST v2：带数量的句式模式（整句词表装不下 N 的组合）──
        // 「する」收尾 = 确定执行；「できる」收尾 = 可选，绝不能当必须执行（docs/29 §9.3）
        ['tpl_num_deck',   '相手のデッキを２枚破棄する'],
        ['tpl_num_dekiru', '相手のデッキを２枚破棄することができる'],
        ['tpl_num_hand',   '相手の手札をランダムに２枚破棄する'],
    ];
    foreach ($templates as $pair) {
        $cases[] = [
            'id'   => $pair[0],
            'kind' => 'template',
            'cid'  => null,
            'text' => $pair[1],
            'ast'  => lycee_ast_parse_text((string)$pair[1]),
            'why'  => '构造文本：卡池里没有这种整段文本，只用来验证形状（不是对某张卡的判定）。',
        ];
    }

    // 汇总：缺口 = whole 规则找不到代表卡 / 任何 case 的 ast 不是数组
    $missing  = [];
    $broken   = [];
    $tiers    = ['auto' => 0, 'trigger' => 0, 'costed' => 0, 'choice' => 0, 'unknown' => 0];
    $autoTypes = ['draw', 'discard', 'rest', 'wakeup', 'trash', 'seq'];
    foreach ($cases as $c) {
        if (!is_array($c['ast'])) { $broken[] = (string)$c['id']; continue; }
        $t = isset($c['ast']['type']) && is_scalar($c['ast']['type']) ? (string)$c['ast']['type'] : 'unknown';
        $tiers[in_array($t, $autoTypes, true) ? 'auto' : (isset($tiers[$t]) ? $t : 'unknown')]++;
    }
    foreach ($cases as $c) {
        if ($c['kind'] === 'rule-whole' && $c['reps'] < 1) $missing[] = (string)$c['text'];
    }

    return [
        'ok'      => ($broken === [] && $missing === [] && $tiers['auto'] > 0 && $tiers['costed'] > 0
                      && $tiers['choice'] > 0 && $tiers['unknown'] > 0),
        'version' => AST_VERSION,
        'rules'   => [
            'clause'      => count($rules['clause']),
            'whole'       => count($rules['whole']),
            'cost_marker' => count($rules['cost_marker']),
            'cost_prefix' => count($rules['cost_prefix']),
            'protect'     => count($rules['protect']),
            'choice'      => count($rules['choice']),
        ],
        'cases'      => $cases,
        'tiers'      => $tiers,
        'broken_ast' => $broken,
        'missing_rep_rules' => $missing,
        'pool'       => ast_pool_stats(),
        'pool_note'  => '本表是人工抽样，不是全卡池：pool.unknown 绝大多数是「未收录」而不是「判定为无效果」。',
    ];
}

/** 卡号 → layer：只取「-」前的类型前缀（CH/EV/IT/AR），不做别的推断 */
function ast_layer(string $cid): string
{
    $p = strpos($cid, '-');
    return ($p === false) ? '' : substr($cid, 0, $p);
}

/** CSV 单元格转义（本表字段全是 ASCII，只有逗号/引号/换行需要处理） */
function ast_csv_cell(string $v): string
{
    if ($v === '') return '';
    if (strpbrk($v, ",\"\r\n") === false) return $v;
    return '"' . str_replace('"', '""', $v) . '"';
}

/**
 * 导出全卡池判定表 CSV（第三期接入 effects.php 前的回归基准）：
 *   cid,tier,requires,steps_count,unparsed_count,layer
 *
 * tier 用**本解析器**的实际定档（auto / costed / choice / unknown），不是 T-028 的文本特征档。
 * 幂等：不含时间戳、按 cid 字典序（strcmp）、LF 换行、UTF-8 无 BOM —— 重复跑字节一致，
 * 这样「某张卡定档变了」在 git diff 里一眼可见，而不是整文件翻新。
 */
function ast_pool_scan_csv(string $path): array
{
    $autoTypes = ['draw', 'discard', 'rest', 'wakeup', 'trash', 'seq'];

    $cids = array_map('strval', array_keys(ast_cards()));
    sort($cids, SORT_STRING);

    $lines = ['cid,tier,requires,steps_count,unparsed_count,layer'];
    $tiers = ['auto' => 0, 'costed' => 0, 'choice' => 0, 'unknown' => 0];
    $reqs  = [];
    $layers = [];

    foreach ($cids as $cid) {
        $ast  = lycee_ast_parse($cid);
        $type = (isset($ast['type']) && is_scalar($ast['type'])) ? (string)$ast['type'] : 'unknown';
        $tier = in_array($type, $autoTypes, true) ? 'auto' : $type;
        if (!isset($tiers[$tier])) $tier = 'unknown';
        $tiers[$tier]++;

        $req = (isset($ast['requires']) && is_array($ast['requires'])) ? array_map('strval', $ast['requires']) : [];
        foreach ($req as $r) $reqs[$r] = ($reqs[$r] ?? 0) + 1;

        $steps = (isset($ast['steps']) && is_array($ast['steps'])) ? count($ast['steps']) : 0;
        $unp   = (isset($ast['unparsed']) && is_array($ast['unparsed'])) ? count($ast['unparsed']) : 0;
        $layer = ast_layer($cid);
        $layers[$layer] = ($layers[$layer] ?? 0) + 1;

        $lines[] = implode(',', [
            ast_csv_cell($cid),
            $tier,
            ast_csv_cell(implode('|', $req)),
            (string)$steps,
            (string)$unp,
            ast_csv_cell($layer),
        ]);
    }

    $csv = implode("\n", $lines) . "\n";
    $dir = dirname($path);
    if ($dir !== '' && !is_dir($dir)) @mkdir($dir, 0777, true);
    $ok = ($path !== '' && file_put_contents($path, $csv) !== false);

    ksort($reqs);
    ksort($layers);
    return [
        'ok'       => $ok,
        'path'     => $path,
        'rows'     => count($lines) - 1,
        'lines'    => count($lines),        // 含表头
        'bytes'    => strlen($csv),
        'tiers'    => $tiers,
        'requires' => $reqs,
        'layers'   => $layers,
    ];
}

/** CLI 入口（被 require 时不执行） */
function ast_cli(): void
{
    $args = array_slice($GLOBALS['argv'] ?? [], 1);
    $mode = isset($args[0]) ? (string)$args[0] : '';
    $flags = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT;

    if ($mode === '--selftest') {
        $out = ast_selftest();
        echo json_encode($out, $flags), "\n";
        exit($out['ok'] ? 0 : 1);
    }
    if ($mode === '--cid') {
        $cid = isset($args[1]) ? (string)$args[1] : '';
        echo json_encode(['cid' => $cid, 'ast' => lycee_ast_parse($cid)], $flags), "\n";
        exit(0);
    }
    if ($mode === '--text') {
        $text = isset($args[1]) ? (string)$args[1] : '';
        echo json_encode(['text' => $text, 'ast' => lycee_ast_parse_text($text)], $flags), "\n";
        exit(0);
    }
    if ($mode === '--rules') {
        $r = ast_rules();
        unset($r['_notes']);
        echo json_encode($r, $flags), "\n";
        exit(0);
    }
    if ($mode === '--csv') {
        $path = isset($args[1]) ? (string)$args[1] : '';
        if ($path === '') {
            fwrite(STDERR, "用法：php server/rules/ast.php --csv <输出路径>\n");
            exit(1);
        }
        $r = ast_pool_scan_csv($path);
        echo json_encode($r, $flags), "\n";
        exit($r['ok'] ? 0 : 1);
    }
    fwrite(STDERR, "用法：php server/rules/ast.php --selftest | --cid <卡号> | --text <效果原文> | --rules | --csv <输出路径>\n");
    exit(1);
}

if (PHP_SAPI === 'cli' && isset($GLOBALS['argv'][0])
    && realpath((string)$GLOBALS['argv'][0]) === realpath(__FILE__)) {
    ast_cli();
}
