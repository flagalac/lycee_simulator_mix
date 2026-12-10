<?php
declare(strict_types=1);
/**
 * server/rules/abilities.php — 卡面「能力条目」结构化（第四期 · P2-a）
 *
 * 只做**解析与数据**：不碰 api.php 的 op、不碰 respond、不碰 effects.php 的执行分支。
 * 返回值**永远**是可 json_encode 的数组，调用方不需要判 null（最差情况是 []）。
 *
 * 为什么要这一层：cards.json 的字段只有 n/t/a/jp/cost/ex/ap/dp/sp/eff/orig/ill/qa/k，
 * 没有任何能力条目字段 —— 能力信息全在 eff 自由文本里。而 respond 要判「这次宣言对应的是
 * 哪条能力」，就必须先有「一张卡有哪几条能力、各自代偿是什么」。
 *
 * 卡面真实形态（换行分隔，实测）：
 *     Repeat                          ← 能力名（[0]）
 *      [T][日][日][日][日]            ← 使用代偿行（可整行、也可与正文同一行）
 *      このキャラがＡＦに…            ← 效果正文（可多段）
 * 一张卡可以有多个能力：能力名行 = 条目边界；代偿行与正文归最近的那条能力。
 *
 * 判据纪律（与 AGENTS.md §0「不猜、不静默结算」同源）：
 *   ① 只做**行级**切分：只 trim 行首行尾与「代偿串与正文之间那一处分隔空白」，
 *      **绝不在行内删字符**（行内删字符会把真实语义咬掉）。
 *   ② 认不出就不产出：卡号不在库 / eff 为空 → 返回 []，绝不造条目。
 *   ③ `declarable` 只在**解析到明确代偿行**时为 true；解析不出必须是 false，
 *      并附带 `why` 说明。绝不把「不确定」写成「可宣言」。
 *   ④ 代偿符号只认规则 `1256-1261` 的映射 + `[T]`：
 *      `[雪]=Snow` `[月]=Moon` `[花]=Flower` `[宙]=Sky` `[日]=Sun` `[無]=Star`，`[T]=T`。
 *      `[0]`（规则 `0712`：使用型标记，实质不支付）**不算属性代偿**，不产出 cost 元素，
 *      但它确实是代偿行 → 该能力仍计为 declarable=true（cost 为空数组）。
 *
 * `declarable` 为什么用「有代偿行」这个**间接**判据（这是本任务的唯一判据设计，务必别改坏）：
 *   规则 `1457-1458`（特殊能力）与 `1491`（基本能力）规定宣言时「指定一条可宣言的能力」；
 *   而规则 `0712` 明确 `[0]` 就是「特殊能力が使用型であることを表現するための便宜的な使用代償」。
 *   即：卡面是否印了代偿，就是官方用来区分「使用型 / 非使用型」的**唯一书面标记**
 *   （FAQ 亦以「特殊能力名右侧没有写使用代償」来定义常时型）。所以：
 *     有代偿行 → 该能力在支付步骤里可被指定 → 可宣言。
 *   ⚠️ 但这是**间接**判据，不是原文直述。两端的失效都已实测并写进 docs/32：
 *     · 误报 54 / 7411（0.73%）—— 有代偿行但属非宣言型（タックス系 / エンゲージ），docs/32 §9.2；
 *     · 漏报 378 条 —— 代偿写成青文字日语（规则 0223 的第二种写法），本层不解析，docs/32 §9.2-b。
 *   所以 `declarable=false` 的语义是「**未解析到图标代偿行**」，消费方必须当 unknown 用。
 *
 * 独立实现：**不 require 也不改** ast.php / effects.php。复刻两份卡库读取器是刻意的 ——
 * 让 AST 解析规则的任何改动都不可能悄悄改变能力条目的输出；本文件只读 web/cards.json。
 */

const ABILITY_VERSION   = 'ability-v1';
const ABILITY_NAME_MAX  = 32;

/** 仓库根：server/rules/abilities.php → ../.. */
function ability_root(): string
{
    return dirname(__DIR__, 2);
}

/**
 * 代偿符号表：卡面字形 → cards.json 的属性名。
 * '0' 映射为空串 = 「使用型标记，但不产生属性代偿」（规则 0712）。
 */
function ability_glyphs(): array
{
    static $g = null;
    if ($g !== null) return $g;
    $g = [
        '0'  => '',
        'T'  => 'T',
        '雪' => 'Snow',
        '月' => 'Moon',
        '花' => 'Flower',
        '宙' => 'Sky',
        '日' => 'Sun',
        '無' => 'Star',
    ];
    return $g;
}

/** 卡库（只读，进程内静态缓存）。读不到 → 空库，结果是全部返回 []（唯一可接受的失败模式）。 */
function ability_cards(): array
{
    static $cards = null;
    if ($cards !== null) return $cards;

    $cards = [];
    $file  = ability_root() . '/web/cards.json';
    if (is_file($file)) {
        $j = json_decode((string)file_get_contents($file), true);
        if (is_array($j) && isset($j['cards']) && is_array($j['cards'])) $cards = $j['cards'];
    }
    return $cards;
}

/** 取一张卡的效果原文；卡号不在库 / 无 eff → 空串（绝不猜） */
function ability_card_text(string $cid): string
{
    // 2026-12-11：房间级缓存优先（api.php 的 cardMetaApply 装填）。CLI/单测没有这个全局时照旧读文件。
    $ov = $GLOBALS['CARD_EFF_OVERRIDE'] ?? null;
    if (is_array($ov) && array_key_exists($cid, $ov)) return (string)$ov[$cid];
    $cards = ability_cards();
    $c = $cards[$cid] ?? null;
    if (!is_array($c)) return '';
    $e = $c['eff'] ?? null;
    return is_scalar($e) ? (string)$e : '';
}

/** 原文 → 行数组（按换行切、逐行 trim、丢空行）。只 trim，不删行内字符。 */
function ability_lines(string $raw): array
{
    $lines = preg_split('/\r\n|\r|\n/u', $raw);
    if (!is_array($lines)) return [];
    $out = [];
    foreach ($lines as $ln) {
        $t = trim((string)$ln);
        if ($t !== '') $out[] = $t;
    }
    return $out;
}

/**
 * 卡面注解行（`※構築制限：…` / `※補足 …` / `※このキャラは別番号の…`）。
 * 它们是印刷在卡面上的说明，**不是效果**。docs/30 §2 的归一化第 1 步已把整行 `※` 排除，
 * 这里沿用同一口径：整行不进任何能力的 text。
 */
function ability_is_note(string $line): bool
{
    return mb_strpos($line, '※', 0, 'UTF-8') === 0;
}

/**
 * 行首代偿串扫描。
 *
 * 认「行首连续 [..] 且方括号内只由代偿字形构成」为代偿行；且代偿串之后
 * **必须紧跟空白或行尾**，否则它是属性引用 / 支付说明而不是代偿行，例如：
 *   `[月]属性のキャラ全てにＡＰ－１・ＤＰ－２する。`  ← 属性引用，不是代偿
 *   `[無]属性の味方キャラが４体以上の場合、[無]を支払う` ← 条件+支付，不是代偿行
 *   `[雪][宙]を支払う。（１バトルに１回まで使用可能）`   ← 支付说明，不是代偿行
 *
 * ⚠️ 这条「紧贴即拒绝」是**故意**往保守方向偏的：宁可把代偿行误判成正文（该能力
 *    declarable=false，少报），也不把正文误判成代偿（多报 → respond 会凭空多出可宣言项）。
 *
 * 返回 null = 这行不是代偿行；返回数组 = ['cost'=>属性名数组, 'cost_len'=>字节数, 'text'=>同行剩余正文]。
 */
function ability_cost_scan(string $line): ?array
{
    $glyphs = ability_glyphs();
    $n = strlen($line);
    $i = 0;
    $syms = [];
    $end = 0;
    $tokens = 0;

    while (true) {
        $sp = $i;
        while ($i < $n && $line[$i] === ' ') $i++;          // 允许半角空格分隔
        while ($i < $n && $line[$i] === "\xE3\x80\x80") {   // 允许全角空格
            $i += 3;
        }
        if ($i >= $n || $line[$i] !== '[') { $i = $sp; break; }

        $close = strpos($line, ']', $i);
        if ($close === false) { $i = $sp; break; }
        $inner = substr($line, $i + 1, $close - $i - 1);
        if ($inner === '') { $i = $sp; break; }

        $chars = preg_split('//u', $inner, -1, PREG_SPLIT_NO_EMPTY);
        if (!is_array($chars) || !$chars) { $i = $sp; break; }

        $ok = true;
        foreach ($chars as $ch) {
            if (!isset($glyphs[$ch])) { $ok = false; break; }
        }
        if (!$ok) { $i = $sp; break; }

        foreach ($chars as $ch) {
            $sym = $glyphs[$ch];
            if ($sym !== '') $syms[] = $sym;   // '0' 是使用型标记，不是属性代偿
        }
        $i = $close + 1;
        $end = $i;
        $tokens++;
    }

    if ($tokens === 0) return null;

    $rest = substr($line, $end);
    if ($rest !== '') {
        $first = mb_substr($rest, 0, 1, 'UTF-8');
        if ($first !== ' ' && $first !== '　') return null;   // 紧贴正文 = 不是代偿行
    }

    return [
        'cost'     => array_values($syms),
        'cost_len' => $end,
        'text'     => trim($rest),
    ];
}

/**
 * 这一行是「能力名」吗？
 *
 * ⚠️ 这是一个**只靠形态**的判定，判错的两个方向代价并不对称，所以整套阈值是往
 *    「更愿意当成名字」一侧偏的 —— 理由写在这里，后人别照着「看起来更保守」去收紧：
 *
 *   · 把**名字**误判成正文 → 两条能力被并成一条。后果不只是少切一刀：紧随其后的
 *     代偿行会挂到**上一条**能力头上，于是「ペナルティ（誘発型）」这种永远不可宣言的
 *     能力被标成 declarable=true —— 这是**凭空造出一条可宣言能力**，正是本任务
 *     最不能出的错（实测会命中 CH-2272 / CH-3306 一类卡）。
 *   · 把**正文**误判成名字 → 多一条空正文的能力名条目，代价只是「多切了一刀」，
 *     而 declarable 的归属不会跑错（代偿行本来就位于名字之后）。
 *
 *   所以只拦「几乎不可能是名字」的形态，剩下的宁可放成名字。
 *
 * 拒绝条件（任一命中即不是名字）：
 *   ① 含 `。｡`：句末标点。能力名从不以句号收尾（实测 0 例）。
 *      ⚠️ `！？` **不拦**：卡池里 43 行能力名带感叹/疑问（「スズスポ！」「雨はいつ上がる？」
 *      「グルルルシロ！」…），拦掉它们就是上面说的那种「造出可宣言能力」的错。
 *   ② 以 `、，,` **收尾**：那是被换行截断的句子片段（「自ターン中に使用する、」
 *      「相手のデッキを２枚破棄する、」，实测 2 例）。
 *      ⚠️ 「**含**逗号」**不能**当拒绝条件 —— 卡池里 13 行带逗号的短行有 11 行是真实能力名
 *      （「八束流奥義、飛龍天翔」「灰は灰に、塵は塵に」「ハイル、おっぱい！」…），
 *      按「含逗号」一刀切会把它们全部吞进上一条能力。实测教训。
 *   ③ 含 `[` `]`：内联代偿 / 被 OCR 拆断的碎片，都不是干净的名字。
 *   ④ 含 `:` `：`：那是「能力名:效果」的内联写法，整行归正文。
 *   ⑤ 以 `（` `(` 开头：使用限制注解（「（１ターンに１回まで使用可能）」。
 *   ⑥ 以**明确的谓语**收尾：正文句即使漏了「。」也以谓语收尾，而名字是名词短语。
 *      ⚠️ 这份表里**故意不含** `ない` 与 `指定`：「おまじない」「学園指定」是真实能力名
 *      （共 10 例），把它们算成谓语会把名字吞进正文 —— 又是上面那个「造出可宣言能力」的错。
 *      也不含 `使い`：那是名词（「使い」）。
 *   ⑦ 长度 > ABILITY_NAME_MAX：最长真实能力名 31 字
 *      （「ミラちゃん特製１メガスペシャルギガハイパーテラバズーカアタック」）。
 */
function ability_is_name(string $line): bool
{
    if ($line === '') return false;
    if (preg_match('/[。｡]/u', $line) === 1) return false;
    if (preg_match('/[、，,]$/u', $line) === 1) return false;
    if (strpos($line, '[') !== false || strpos($line, ']') !== false) return false;
    if (strpos($line, ':') !== false || strpos($line, '：') !== false) return false;
    if (preg_match('/^[（(]/u', $line) === 1) return false;
    if (preg_match('/(する|した|して|できる|される|されている|いる|ある|なる|受ける|得る|得ている|置く|破棄|移動|登場|支払う|支払い|失われる|選ぶ|加える|含む|戻る|入れる|取り除く|公開する|並び替える|使う|使用する|宣言する)$/u', $line) === 1) return false;
    if (mb_strlen($line, 'UTF-8') > ABILITY_NAME_MAX) return false;
    return true;
}

/** 新建一条能力草稿 */
function ability_new(string $name): array
{
    return ['name' => $name, 'cost' => [], 'has_cost' => false, 'has_blue' => false, 'texts' => []];
}

/**
 * 效果型基本能力名单 —— 它们的「[0] / 青文字」是**触发条件或维持费**，不是使用代偿。
 *
 * 依据：规则 2187「■基本能力：ペナルティ[効果] ○効果型 誘発型」、2164「ターンリカバリー」、
 * 2205「ボーナス[効果]」等，逐条把下列能力标为 誘発型 / 常時型 / 特殊型。
 * 非宣言型 → 不参与「对应」（规则 1457-1458「宣言型の特殊能力」、1491「宣言型・コスト型の基本能力」）。
 *
 * ⚠️ 这是**白名单式剔除**，不是语义判定。它只能覆盖规则书逐条列出名字的基本能力；
 *    特殊能力（名字各不相同）无法用名单处理，只能靠位置/形态判据 —— 见 ability_blue_cost()。
 *    名单增长会随卡池漂移，改这里必须同时核对规则 2057+ / 2155+ 的 ○効果型 小节。
 */
function ability_effect_only_names(): array
{
    return [
        'ペナルティ', 'リカバリー', 'ターンリカバリー', 'ボーナス', 'デッキ・ボーナス',
        'ガッツ', 'プリンシパル', 'アグレッシブ', 'アシスト', 'サプライズ', 'コンバート',
        'エンゲージ', 'タックス・トラッシュ', 'タックス・ウェイクアップ',
    ];
}

/**
 * 青文字代偿（规则 0223「アイコンもしくは**青文字**もしくは「：」」/ 1342「特殊能力名の横もしくは下に青文字」）。
 *
 * 卡面上青文字与能力名同行；但 ETL 把 `eff` 拆成多行，同行内容可能落到下一行。
 * 因此**不能用「同一行」判定**（实测卡图 CH-0404B 同行、而 eff 里独占一行）。
 *
 * 采用的判据是**位置 + 形态**两条同时满足：
 *   ① 位置：该行紧跟在「能力名」之后（上一行是短名字、不以句号/顿号结尾）；
 *   ② 形态：整行是规则 0714 逐条列出的**单一裸代偿动作**，且以「。」收尾、无选项词/条件词。
 *
 * 取规则 0714（1344-1379）明列的三类：○カードを破棄する（デッキ）/○自分の手札を破棄する（手札）/
 * ○キャラを行動済み状態にする（横置）。
 *
 * ⚠️ 三条**故意往保守方向收**的理由（别照着「覆盖更多」去放宽）：
 *   · 只认「。」结尾的肯定句：`〜することができる` 是可选效果，归 choice；
 *   · 只认整行裸动作：`〜した場合、〜する` 是条件效果，不是代偿；
 *   · 只认上述三类：其余青文字形态（如「〜を失う」）未在 0714 明列，收进来就是猜。
 *
 * 返回 null = 不是青文字代偿行；返回数组 = ['text'=>该行动作原文]。
 */
function ability_blue_cost(string $line): ?array
{
    $pure = [
        '/^自分のデッキを[０-９0-9]+枚破棄する。\z/u',
        '/^自分の手札を[０-９0-9]+枚破棄する。\z/u',
        '/^未行動状態の味方(ＡＦ|ＤＦ|)キャラ[０-９0-9]+体を行動済み状態にする。\z/u',
    ];
    foreach ($pure as $p) {
        if (preg_match($p, $line)) return ['text' => $line];
    }
    return null;
}

/** 草稿 → 对外条目 */
function ability_finish(array $draft): array
{
    $text  = $draft['texts'] ? implode("\n", $draft['texts']) : '';
    // 效果型基本能力（規則 2187+ 的 誘発型/常時型）即便印了代偿也不是「使用代偿」，
    // 不参与对应 —— 白名单剔除，见 ability_effect_only_names()。
    $effectOnly = in_array((string)$draft['name'], ability_effect_only_names(), true);
    $entry = [
        'name'  => (string)$draft['name'],
        'cost'  => array_values(array_map('strval', $draft['cost'])),
        'declarable' => ((bool)$draft['has_cost'] || (bool)$draft['has_blue']) && !$effectOnly,
        'text'  => $text,
    ];
    if ($entry['declarable'] && !$draft['has_cost']) {
        // 只有青文字代偿、没有图标代偿：cost 数组为空但确实可宣言（规则 0712 同型）
        $entry['cost_from'] = 'blue-text';
    }
    if (!$entry['declarable']) {
        if ($effectOnly && ($draft['has_cost'] || $draft['has_blue'])) {
            $entry['why'] = 'effect-type';
        } else {
            // 解析不出**图标或青文字**代偿行就只能是 false，并如实说明原因（不许猜成 true）。
            // ⚠️ false 的语义是「未解析到代偿行」，**不是**「该能力不可宣言」：
            //    规则 0223/1342 允许代偿以多种形态出现，本层只收 0714 明列的三类裸动作；
            //    其余形态（如「〜を失う」、带条件的支付句）仍落在这里。
            //    消费方必须把 false 当 unknown，不能当 false。
            $entry['why'] = 'no-cost-line';
        }
    }
    return $entry;
}

/**
 * 效果原文 → 能力条目数组。lycee_card_abilities() 与 CLI --text 都走这里。
 *
 * 切分规则（行级状态机，没有任何一条规则依赖句意）：
 *   · 注解行 `※…`        → 丢弃（不是效果）
 *   · 代偿行              → 归当前能力
 *   · 能力名行            → 另起一条能力
 *   · 其余                → 追加到当前能力的正文
 * 当前能力为空而先遇到正文/代偿 → 先建一条 name='' 的能力再接住（EV 卡常这样开头）。
 *
 * 代偿行归属哪条能力 —— 这是本状态机唯一需要判断的地方，判据是**位置**，不是句意：
 *   · 卡面形态是「能力名 → 代偿行 → 正文」，所以正常的代偿行出现在当前能力**还没有正文**时；
 *   · 如果当前能力**已经有正文**了，那么这行代偿属于**下一条**能力（它的能力名行缺失/被并到
 *     上一行里了）。实测 45 例长这样：
 *         CH-1724A  [0]サイドステップ [1][0] [2]"ファイナルスーパーエクストラサービス！"
 *                   [3][日][日][無]                        ← 属于「ファイナル…」这条
 *         CH-2272   [0]ペナルティ [1]自分のデッキから１枚ドローする。 [2]花のおまじない
 *                   [3][0]                                 ← 属于「花のおまじない」这条
 *     这两种都必须另起一条。**否则**「ペナルティ（誘発型，永远不可宣言）」会把下面那条
 *     使用型能力的 [0] 认领走，产出一条**凭空可宣言的诱発型能力** —— 本任务最不能出的错。
 *   · 当前能力**已有代偿行**时同理另起（规则 0224：一条能力只有一个使用代偿）。
 */
function lycee_card_abilities_from_text(string $raw): array
{
    $out   = [];
    $cur   = null;

    $flush = function () use (&$out, &$cur): void {
        if ($cur === null) return;
        $hasBody = ($cur['name'] !== '') || $cur['has_cost'] || $cur['texts'];
        if ($hasBody) $out[] = ability_finish($cur);
        $cur = null;
    };

    foreach (ability_lines($raw) as $line) {
        if (ability_is_note($line)) continue;

        $cost = ability_cost_scan($line);
        if ($cost !== null) {
            // 已有代偿行、或已经有正文 → 这条代偿属于下一条能力
            if ($cur !== null && ($cur['has_cost'] || $cur['texts'])) $flush();
            if ($cur === null) $cur = ability_new('');
            $cur['has_cost'] = true;
            $cur['cost']     = array_values(array_merge($cur['cost'], $cost['cost']));
            if ($cost['text'] !== '') $cur['texts'][] = $cost['text'];
            continue;
        }

        if (ability_is_name($line)) {
            $flush();
            $cur = ability_new($line);
            continue;
        }

        // 青文字代偿：必须紧跟在能力名之后（$cur 有名字、还没有任何正文、也没有图标代偿）。
        // 位置判据与形态判据是**与**关系 —— 单看形态会把「効果就是破棄一张」的卡判成代偿。
        if ($cur !== null && $cur['name'] !== '' && !$cur['has_cost'] && !$cur['has_blue'] && !$cur['texts']) {
            $blue = ability_blue_cost($line);
            if ($blue !== null) {
                $cur['has_blue'] = true;
                continue;   // 代偿行不进 text（它是代价，不是效果原文）
            }
        }

        if ($cur === null) $cur = ability_new('');
        $cur['texts'][] = $line;
    }
    $flush();

    return $out;
}

/**
 * 公开 API：lycee_card_abilities(string $cid): array
 *
 * 返回形如：
 *   [
 *     ['name'=>'Repeat','cost'=>['T','Sun','Sun','Sun','Sun'],'declarable'=>true,'text'=>'…'],
 *     ['name'=>'先生','cost'=>[],'declarable'=>false,'why'=>'no-cost-line','text'=>'…'],
 *   ]
 * 卡号不在库 / 无 eff / eff 只有注解 → []（绝不造条目）。
 */
function lycee_card_abilities(string $cid): array
{
    return lycee_card_abilities_from_text(ability_card_text($cid));
}

// ─────────────────────────────────────────────────────────────
// 全卡池统计（只报告事实，不做判定）
// ─────────────────────────────────────────────────────────────

/**
 * 全卡池跑一遍，统计覆盖率。
 * 口径写死在这里，报告与文档引用同一份数字，避免「换个算法口径又变一次」。
 */
function ability_pool_stats(): array
{
    $out = [
        'cards'              => 0,   // 卡池总数
        'with_eff'           => 0,   // eff 非空
        'parsed'             => 0,   // 成功切出 >=1 条能力
        'with_text'          => 0,   // 至少一条能力带正文
        'no_entry'           => 0,   // eff 非空但一条都没切出
        'entries'            => 0,   // 能力条目总数
        'declarable'         => 0,   // declarable=true 的条目数
        'with_cost_symbols'  => 0,   // cost 非空的条目数（排除只写 [0] 的）
        'text_entries'       => 0,   // 带正文的条目数
        'json_fail'          => 0,   // 不可 json_encode 的条目（必须为 0）
        'ch_cards'           => 0,   // CH 角色卡（与 docs/30 的 8368 对齐）
        'ch_parsed'          => 0,
        'ch_declarable'      => 0,
    ];
    $hist = [];   // 每张卡的能力条数 → 张数
    $glyphHist = [];

    foreach (ability_cards() as $cid => $c) {
        if (!is_array($c)) continue;
        $out['cards']++;
        $isCh = (strpos((string)$cid, 'CH-') === 0);
        if ($isCh) $out['ch_cards']++;

        $raw = ability_card_text((string)$cid);
        if (trim($raw) === '') continue;
        $out['with_eff']++;

        $list = lycee_card_abilities((string)$cid);
        if (!$list) {
            $out['no_entry']++;
            continue;
        }
        $out['parsed']++;
        if ($isCh) $out['ch_parsed']++;
        $n = count($list);
        $hist[$n] = ($hist[$n] ?? 0) + 1;
        $hasText = false;
        foreach ($list as $a) {
            $out['entries']++;
            if (json_encode($a) === false) $out['json_fail']++;
            if ($a['declarable']) {
                $out['declarable']++;
                if ($isCh) $out['ch_declarable']++;
            }
            if ($a['cost']) {
                $out['with_cost_symbols']++;
                foreach ($a['cost'] as $sym) $glyphHist[$sym] = ($glyphHist[$sym] ?? 0) + 1;
            }
            if ($a['text'] !== '') { $out['text_entries']++; $hasText = true; }
        }
        if ($hasText) $out['with_text']++;
    }

    ksort($hist);
    ksort($glyphHist);
    $out['ability_count_hist'] = $hist;
    $out['cost_symbol_hist']   = $glyphHist;
    return $out;
}

// ─────────────────────────────────────────────────────────────
// 自测 / CLI
// ─────────────────────────────────────────────────────────────

/** 断言收集器：一条 = ['id','what','ok','got']（got 只放可打印的短值） */
function ability_assert(array &$A, string $id, string $what, bool $ok, $got = null): void
{
    $row = ['id' => $id, 'what' => $what, 'ok' => $ok];
    if ($got !== null) $row['got'] = $got;
    $A[] = $row;
}

/** 条目摘要（给断言失败时看，不给玩家看） */
function ability_brief(array $list): array
{
    $o = [];
    foreach ($list as $a) {
        $o[] = [
            'name'       => $a['name'],
            'cost'       => $a['cost'],
            'declarable' => $a['declarable'],
            'text_len'   => mb_strlen((string)$a['text'], 'UTF-8'),
        ];
    }
    return $o;
}

/**
 * --selftest 的断言集。
 * 覆盖：5 张实测样本卡 + 多能力卡 + 无代偿卡 + 解析不出返回空数组 + 构造文本的形状守卫。
 */
function ability_selftest(): array
{
    $A = [];

    // ── ① CH-1899：能力名 + [T] 四日 代偿 + 两段 AF/DF 分支正文 ──
    // ⚠️ 这两段正文属于**同一条**能力「Repeat」：卡面只有一处能力名、一处代偿行，
    //    规则 0224 定义「一条特殊能力 = 一个使用代偿 + 一个效果」，故不拆成两条。
    $r = lycee_card_abilities('CH-1899');
    ability_assert($A, 'ch1899_count', 'CH-1899 切出 1 条能力（AF/DF 两段同属 Repeat）', count($r) === 1, ability_brief($r));
    ability_assert($A, 'ch1899_name', 'CH-1899 name = Repeat', ($r[0]['name'] ?? null) === 'Repeat');
    ability_assert($A, 'ch1899_cost', 'CH-1899 cost = T+4×Sun', ($r[0]['cost'] ?? null) === ['T', 'Sun', 'Sun', 'Sun', 'Sun']);
    ability_assert($A, 'ch1899_decl', 'CH-1899 declarable = true（有代偿行）', ($r[0]['declarable'] ?? null) === true);
    ability_assert(
        $A,
        'ch1899_text',
        'CH-1899 text 含 AF/DF 两段、且不含能力名行与代偿行',
        isset($r[0]['text'])
            && mb_strpos($r[0]['text'], 'ＡＦに登場している場合') !== false
            && mb_strpos($r[0]['text'], 'ＤＦに登場している場合') !== false
            && mb_strpos($r[0]['text'], 'Repeat') === false
            && mb_strpos($r[0]['text'], '[T]') === false
    );

    // ── ② CH-1400：代偿行与正文同一行 ──
    $r = lycee_card_abilities('CH-1400');
    ability_assert($A, 'ch1400_count', 'CH-1400 切出 1 条能力', count($r) === 1, ability_brief($r));
    ability_assert($A, 'ch1400_name', 'CH-1400 name = チェス盤思考術', ($r[0]['name'] ?? null) === 'チェス盤思考術');
    ability_assert($A, 'ch1400_cost', 'CH-1400 cost = 3×Moon', ($r[0]['cost'] ?? null) === ['Moon', 'Moon', 'Moon']);
    ability_assert($A, 'ch1400_decl', 'CH-1400 declarable = true', ($r[0]['declarable'] ?? null) === true);
    ability_assert(
        $A,
        'ch1400_text',
        'CH-1400 text = 同行正文 + 下一行正文（两段都在，且不含代偿符号）',
        isset($r[0]['text'])
            && mb_strpos($r[0]['text'], '自分のデッキを２枚破棄する。') === 0
            && mb_strpos($r[0]['text'], '相手ＡＦキャラ全てを好きな順番に並び替える。') !== false
            && mb_strpos($r[0]['text'], '[月]') === false
    );

    // ── ③ CH-0314：无代偿行 → declarable 必须 false ──
    $r = lycee_card_abilities('CH-0314');
    ability_assert($A, 'ch0314_count', 'CH-0314 切出 1 条能力', count($r) === 1, ability_brief($r));
    ability_assert($A, 'ch0314_name', 'CH-0314 name = 夏やすみ', ($r[0]['name'] ?? null) === '夏やすみ');
    ability_assert($A, 'ch0314_cost', 'CH-0314 cost = []', ($r[0]['cost'] ?? null) === []);
    ability_assert($A, 'ch0314_decl', 'CH-0314 declarable = false（没有代偿行，不许猜 true）', ($r[0]['declarable'] ?? null) === false);
    ability_assert($A, 'ch0314_why', 'CH-0314 带 why=no-cost-line', ($r[0]['why'] ?? '') === 'no-cost-line');

    // ── ④ CH-0460B：[無][無][無] 纯代偿行 + 正文另起一行 ──
    $r = lycee_card_abilities('CH-0460B');
    ability_assert($A, 'ch0460b_count', 'CH-0460B 切出 1 条能力', count($r) === 1, ability_brief($r));
    ability_assert($A, 'ch0460b_cost', 'CH-0460B cost = 3×Star', ($r[0]['cost'] ?? null) === ['Star', 'Star', 'Star']);
    ability_assert($A, 'ch0460b_decl', 'CH-0460B declarable = true', ($r[0]['declarable'] ?? null) === true);
    ability_assert($A, 'ch0460b_text', 'CH-0460B text 以正文开头且不含代偿行', isset($r[0]['text']) && mb_strpos($r[0]['text'], '自分のゴミ箱の「バイナリィ・ポット」') === 0);

    // ── ⑤ 多能力卡（一张卡多条能力，各自独立代偿）──
    $r = lycee_card_abilities('CH-5608');   // デッキ・ボーナス / サイドステップ[0] / 仮想の少女
    $names = array_map(static fn($a) => $a['name'], $r);
    ability_assert($A, 'ch5608_names', 'CH-5608 切出 3 条能力，名字依次正确', $names === ['デッキ・ボーナス', 'サイドステップ', '仮想の少女'], ability_brief($r));
    ability_assert(
        $A,
        'ch5608_decl',
        'CH-5608 只有 サイドステップ 可宣言（[0] 是使用型标记：cost=[] 但 declarable=true）',
        ($r[1]['declarable'] ?? null) === true && ($r[1]['cost'] ?? null) === []
            && ($r[0]['declarable'] ?? null) === false && ($r[2]['declarable'] ?? null) === false
    );
    $r = lycee_card_abilities('CH-4780');   // アグレッシブ / ステップ[0] / 敏腕高校生記者
    $names = array_map(static fn($a) => $a['name'], $r);
    ability_assert($A, 'ch4780_names', 'CH-4780 连续两条无正文能力名各成一条（3 条）', $names === ['アグレッシブ', 'ステップ', '敏腕高校生記者'], ability_brief($r));
    $r = lycee_card_abilities('CH-2388A');  // サポーター[花][花] / サイドステップ[0] / デッキ・ボーナス / 気づかい
    ability_assert($A, 'ch2388a_count', 'CH-2388A 切出 4 条能力', count($r) === 4, ability_brief($r));
    ability_assert($A, 'ch2388a_cost', 'CH-2388A 第一条 cost = 2×Flower', ($r[0]['cost'] ?? null) === ['Flower', 'Flower']);

    // ── ⑤-b 回归：代偿行出现在「当前能力已有正文」之后 → 必须归下一条能力 ──
    // 实测踩过的坑：按「有代偿行就算」会把诱発型能力（ペナルティ）认领走下面那条使用型
    // 能力的 [0]，产出**凭空可宣言的诱発型能力**。下面两卡是原样复现。
    $r = lycee_card_abilities('CH-2272');   // ペナルティ（无正文代偿） / 花のおまじない[0]
    ability_assert(
        $A,
        'ch2272_split',
        'CH-2272 的 [0] 归「花のおまじない」，ペナルティ 必须 declarable=false',
        count($r) === 2
            && $r[0]['name'] === 'ペナルティ' && $r[0]['declarable'] === false
            && $r[1]['name'] === '花のおまじない' && $r[1]['declarable'] === true,
        ability_brief($r)
    );
    $r = lycee_card_abilities('CH-1724A');  // サイドステップ[0] / ファイナル…[日][日][無]
    ability_assert(
        $A,
        'ch1724a_split',
        'CH-1724A 切出 2 条：[0] 归 サイドステップ、[日][日][無] 归下一条能力',
        count($r) === 2
            && $r[0]['name'] === 'サイドステップ' && $r[0]['cost'] === [] && $r[0]['declarable'] === true
            && $r[1]['name'] === 'ファイナルスーパーエクストラサービス！'
            && $r[1]['cost'] === ['Sun', 'Sun', 'Star'] && $r[1]['declarable'] === true,
        ability_brief($r)
    );

    // ── ⑤-c 回归：带 `！？` 的能力名必须能被切出来（否则会并进上一条、代偿也跟着跑错）──
    $r = lycee_card_abilities('CH-4596');
    $names = array_map(static fn($a) => $a['name'], $r);
    ability_assert($A, 'ch4596_bang', 'CH-4596 带感叹号的能力名被正确切出', in_array('ケミカル！マジカル！メディカル！', $names, true), $names);
    $r = lycee_card_abilities_from_text("能力Ａ\n本文だ。\n雨はいつ上がる？\n[無]\n本文二。");
    ability_assert(
        $A,
        'tpl_bang_name',
        '构造文本：「…？」结尾的行算能力名，其后的 [無] 归它而不是上一条',
        count($r) === 2 && $r[1]['name'] === '雨はいつ上がる？' && $r[1]['cost'] === ['Star'] && $r[1]['declarable'] === true,
        ability_brief($r)
    );

    // ── ⑤-d 回归：以「ない」「指定」结尾的真实能力名不能被当成谓语 ──
    $r = lycee_card_abilities_from_text("能力Ａ\n[無]\n本文一。\nおまじない\n[月]\n本文二。\n学園指定\n[花]\n本文三。");
    $names = array_map(static fn($a) => $a['name'], $r);
    ability_assert(
        $A,
        'tpl_nai_name',
        '构造文本：「おまじない」「学園指定」是能力名，各自另起一条',
        $names === ['能力Ａ', 'おまじない', '学園指定'],
        $names
    );

    // ── ⑤-e 回归：带逗号的真实能力名不能被吞掉（「含逗号」不是拒绝条件）──
    $r = lycee_card_abilities_from_text("能力Ａ\n[無]\n本文一。\nハイル、おっぱい！\n[花]\n本文二。");
    ability_assert(
        $A,
        'tpl_comma_name',
        '构造文本：带逗号的能力名另起一条（只有「以逗号收尾」才算句子片段）',
        count($r) === 2 && $r[1]['name'] === 'ハイル、おっぱい！' && $r[1]['cost'] === ['Flower'],
        ability_brief($r)
    );
    $r = lycee_card_abilities_from_text("能力Ａ\n自ターン中に使用する、\n[無]\n本文一。");
    $names = array_map(static fn($a) => $a['name'], $r);
    ability_assert(
        $A,
        'tpl_comma_tail',
        '构造文本：以逗号收尾的行是句子片段，不被当成能力名（不产出该名字的条目）',
        !in_array('自ターン中に使用する、', $names, true) && $names[0] === '能力Ａ',
        $names
    );

    // ── ⑥ 解析不出 → 空数组（绝不造条目）──
    ability_assert($A, 'unknown_cid', '卡号不在库 → []', lycee_card_abilities('CH-99999') === []);
    ability_assert($A, 'empty_eff', 'eff 为空串（EV-0492）→ []', lycee_card_abilities('EV-0492') === []);
    ability_assert($A, 'note_only', '只有注解行 → []', lycee_card_abilities_from_text("※構築制限：Version 戯画(GG)") === []);
    ability_assert($A, 'blank_text', '空文本 → []', lycee_card_abilities_from_text("  \n \n") === []);

    // ── ⑦ 构造文本的形状守卫（卡池里没有这些形状，防回归）──
    $t = lycee_card_abilities_from_text("[花]属性の味方キャラが４体以上の場合、[花][花]を支払う");
    ability_assert($A, 'tpl_cost_ref', '「[花]属性…」不是代偿行 → 不产出 declarable=true', count($t) === 1 && $t[0]['declarable'] === false && $t[0]['cost'] === [], ability_brief($t));

    // ── ⑦-b 青文字代偿（规则 0223/1342 + 0714 三类裸动作）──
    // 实测卡图 CH-0404B：サポーター 右侧青字「自分のデッキを１枚破棄する。」= 真代偿，与名字同行；
    // 但 eff 把同行内容拆到下一行，所以判据用「紧跟在名字之后」而不是「同一行」。
    $t = lycee_card_abilities_from_text("サポーター\n自分のデッキを１枚破棄する。\n母性本能\nサポートしたとき、ＡＰ＋１する。");
    ability_assert(
        $A,
        'blue_deck_cost',
        '青文字「自分のデッキをN枚破棄する。」紧跟名字 → declarable=true、cost=[]、cost_from=blue-text、该行不进 text',
        count($t) === 2
            && $t[0]['name'] === 'サポーター' && $t[0]['declarable'] === true
            && $t[0]['cost'] === [] && ($t[0]['cost_from'] ?? '') === 'blue-text'
            && $t[0]['text'] === ''
            && $t[1]['name'] === '母性本能' && $t[1]['declarable'] === false,
        ability_brief($t)
    );
    $t = lycee_card_abilities_from_text("能力Ａ\n自分の手札を２枚破棄する。\n本文。");
    ability_assert($A, 'blue_hand_cost', '青文字「自分の手札をN枚破棄する。」也认', count($t) === 1 && $t[0]['declarable'] === true && $t[0]['text'] === '本文。', ability_brief($t));
    $t = lycee_card_abilities_from_text("能力Ａ\n未行動状態の味方キャラ１体を行動済み状態にする。\n本文。");
    ability_assert($A, 'blue_rest_cost', '青文字「〜を行動済み状態にする。」也认', count($t) === 1 && $t[0]['declarable'] === true && $t[0]['text'] === '本文。', ability_brief($t));

    // 保守方向的三个反例：这两类**不能**被认成青文字代偿（认了就是凭空多出可宣言项）
    $t = lycee_card_abilities_from_text("能力Ａ\nこのキャラが場を離れたとき、自分のデッキを１枚破棄する。");
    ability_assert($A, 'blue_not_conditional', '带条件词「〜したとき」的整句不当代偿（条件效果，不是代价）', count($t) === 1 && $t[0]['declarable'] === false, ability_brief($t));
    $t = lycee_card_abilities_from_text("能力Ａ\n自分のデッキを１枚破棄することができる。");
    ability_assert($A, 'blue_not_optional', '「〜することができる」是可选效果 → 不当代偿', count($t) === 1 && $t[0]['declarable'] === false, ability_brief($t));
    $t = lycee_card_abilities_from_text("能力Ａ\n本文一。\n自分のデッキを１枚破棄する。");
    ability_assert($A, 'blue_not_after_body', '代偿若出现在正文之后则不当（位置判据：必须在名字紧后）', count($t) === 1 && $t[0]['declarable'] === false, ability_brief($t));

    // 效果型基本能力白名单：ペナルティ 印了明明是「破棄一张」的代偿，仍必须 false（规则 2187 = 誘発型）
    $t = lycee_card_abilities_from_text("ペナルティ\n自分のデッキを１枚破棄する。\n本文。");
    ability_assert(
        $A,
        'blue_effect_type_excluded',
        'ペナルティ（規則 2187 誘発型）印了青文字代偿也必须 declarable=false，why=effect-type',
        count($t) === 1 && $t[0]['declarable'] === false && ($t[0]['why'] ?? '') === 'effect-type',
        ability_brief($t)
    );
    $t = lycee_card_abilities_from_text("ボーナス\n[0]\n本文。");
    ability_assert($A, 'icon_effect_type_excluded', 'ボーナス（規則 2205 誘発型）印了 [0] 也必须 false', count($t) === 1 && $t[0]['declarable'] === false, ability_brief($t));

    // 真卡复现（实测锚点，防止改坏）
    $r = lycee_card_abilities('CH-0404B');   // サポーター 青文字代偿 / 母性本能 效果
    ability_assert($A, 'real_ch0404b', 'CH-0404B サポーター declarable=true(blue-text)、母性本能 false', count($r) === 2 && $r[0]['declarable'] === true && ($r[0]['cost_from'] ?? '') === 'blue-text' && $r[1]['declarable'] === false, ability_brief($r));
    $r = lycee_card_abilities('CH-1800');    // ペナルティ 青文字 / コーダイン
    ability_assert($A, 'real_ch1800', 'CH-1800 ペナルティ declarable=false(effect-type)、コーダイン false', count($r) === 2 && $r[0]['declarable'] === false && ($r[0]['why'] ?? '') === 'effect-type', ability_brief($r));
    $r = lycee_card_abilities('CH-1372');    // 陸上部 青文字代偿 / ダッシュを得る
    ability_assert($A, 'real_ch1372', 'CH-1372 陸上部 declarable=true(blue-text) 且效果正文保留', count($r) === 1 && $r[0]['declarable'] === true && $r[0]['text'] !== '', ability_brief($r));

    $t = lycee_card_abilities_from_text("味方「X」が登場している場合[雪][雪]を支払う");
    ability_assert($A, 'tpl_pay_line', '条件支付句整行归正文，不产出代偿', count($t) === 1 && $t[0]['cost'] === [] && $t[0]['declarable'] === false);
    $t = lycee_card_abilities_from_text("テスト能力\n[0]\n 何もしない。");
    ability_assert($A, 'tpl_zero_cost', '[0] → declarable=true、cost=[]（规则 0712 的使用型标记）', count($t) === 1 && $t[0]['declarable'] === true && $t[0]['cost'] === []);
    $t = lycee_card_abilities_from_text("テスト能力\n[雪][無]");
    ability_assert($A, 'tpl_cost_only', '只有代偿行没有正文 → text=\'\'' , count($t) === 1 && $t[0]['text'] === '' && $t[0]['cost'] === ['Snow', 'Star']);
    $t = lycee_card_abilities_from_text("このキャラを破棄する。");
    ability_assert($A, 'tpl_body_first', '首个非空行是正文 → name=\'\'（不编能力名）', count($t) === 1 && $t[0]['name'] === '' && $t[0]['declarable'] === false);
    $t = lycee_card_abilities_from_text("能力Ａ\n[月]\n本文一。\n本文二。");
    ability_assert($A, 'tpl_multiline_text', '多行正文用 \n 拼接，行内字符不删', count($t) === 1 && $t[0]['text'] === "本文一。\n本文二。", $t[0]['text'] ?? null);
    $t = lycee_card_abilities_from_text("能力Ａ\n※補足 这不是效果。\n本文。");
    ability_assert($A, 'tpl_note_skip', '注解行不进 text', count($t) === 1 && $t[0]['text'] === '本文。', $t[0]['text'] ?? null);
    // 残句 / 括号不闭合 / 纯空白：确保不会因奇怪输入崩掉，且返回值永远是数组
    $badInputs = [
        'odd_unclosed'  => "能力Ａ\n[雪",
        'odd_brackets'  => "]]][[[\n[月]\n本文。",
        'odd_whitespace' => "　\n\t\n",
        'odd_huge'      => str_repeat('本文。', 500),
    ];
    $robustOk = true;
    foreach ($badInputs as $one) {
        $t = lycee_card_abilities_from_text($one);
        if (!is_array($t) || json_encode($t, JSON_UNESCAPED_UNICODE) === false) $robustOk = false;
    }
    ability_assert($A, 'tpl_robust', '异常输入不崩、返回可 json_encode 的数组', $robustOk);

    // ── ⑧ json_encode 永远成功 ──
    $bad = 0;
    foreach (['CH-1899', 'CH-1400', 'CH-0314', 'CH-0460B', 'CH-5608', 'CH-4780', 'CH-2388A'] as $cid) {
        if (json_encode(lycee_card_abilities($cid), JSON_UNESCAPED_UNICODE) === false) $bad++;
    }
    ability_assert($A, 'json_ok', '样本卡全部可 json_encode', $bad === 0);

    $failed = [];
    foreach ($A as $row) if (!$row['ok']) $failed[] = $row['id'];

    return [
        'ok'      => ($failed === []),
        'version' => ABILITY_VERSION,
        'failed'  => $failed,
        'asserts' => count($A),
        'cases'   => $A,
    ];
}

/** CLI 入口（被 require 时不执行） */
function ability_cli(): void
{
    $args  = array_slice($GLOBALS['argv'] ?? [], 1);
    $mode  = isset($args[0]) ? (string)$args[0] : '';
    $flags = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT;

    if ($mode === '--selftest') {
        $out = ability_selftest();
        echo json_encode($out, $flags), "\n";
        exit($out['ok'] ? 0 : 1);
    }
    if ($mode === '--cid') {
        $cid = isset($args[1]) ? (string)$args[1] : '';
        echo json_encode(['cid' => $cid, 'abilities' => lycee_card_abilities($cid)], $flags), "\n";
        exit(0);
    }
    if ($mode === '--text') {
        $text = isset($args[1]) ? (string)$args[1] : '';
        echo json_encode(['text' => $text, 'abilities' => lycee_card_abilities_from_text($text)], $flags), "\n";
        exit(0);
    }
    if ($mode === '--pool') {
        echo json_encode(ability_pool_stats(), $flags), "\n";
        exit(0);
    }
    fwrite(STDERR, "用法：php server/rules/abilities.php --selftest | --cid <卡号> | --text <效果原文> | --pool\n");
    exit(1);
}

if (PHP_SAPI === 'cli' && isset($GLOBALS['argv'][0])
    && realpath((string)$GLOBALS['argv'][0]) === realpath(__FILE__)) {
    ability_cli();
}
