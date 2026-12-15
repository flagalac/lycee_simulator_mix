<?php
/**
 * 卡库唯一读取入口（不解析效果，只做 file_get_contents + json_decode 一次）。
 *
 * 背景：api.php / effects.php / ast.php / abilities.php 原先各自持有一份 static $cards，
 * 同一请求里同一份 web/cards.json 被反序列化四次。四个文件的**解析目标**确实不同
 * （效果 / AST / 能力 / 规则判定），所以各自保留自己的派生缓存；但「把 JSON 读成数组」
 * 这一步没有理由做四遍，统一到这里。
 *
 * 失败模式：读不到 / 解析失败 → 空数组（全部调用方按「数据缺失」放行或提示原文，绝不猜）。
 */
function lycee_cards_all(): array
{
    static $cards = null;
    if ($cards !== null) return $cards;
    $cards = [];
    $file = dirname(__DIR__, 2) . DIRECTORY_SEPARATOR . 'web' . DIRECTORY_SEPARATOR . 'cards.json';
    if (is_file($file)) {
        $j = json_decode((string)file_get_contents($file), true);
        if (is_array($j) && isset($j['cards']) && is_array($j['cards'])) $cards = $j['cards'];
    }
    return $cards;
}
