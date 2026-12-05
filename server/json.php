<?php
/**
 * Lycee Simulator Mix — JSON 序列化兜底（A 域，T-029）
 *
 * 为什么单独成文件：`api.php` 一被 require 就会执行整段请求逻辑（读 GET/POST、加锁、echo），
 * 没法在 `php -r` 里单独断言。把它做成**纯函数、零副作用**才测得到 —— 序列化这一层的 bug
 * 一旦漏出去，前端看到的是「桌面突然不刷新」（JSON.parse('') 抛错），不是一句能看懂的报错。
 *
 * 背景：`json_encode()` 遇到非法 UTF-8 / INF / NAN 会返回 `false`，`echo false` 输出**空串**。
 * PHP 7.4 起有 JSON_INVALID_UTF8_SUBSTITUTE（7.2 就有）可以救回非法字节，但 INF/NAN 不在它的
 * 覆盖范围内，所以要留最后一层「合法但表明失败」的响应，而不是空 body。
 */

/**
 * 严格编码：成功返回 JSON 字符串，救不回来返回 null。
 * 两级：① 原样编码（不改任何字节，正常路径 99.99% 走这里）；② 非法 UTF-8 换成 U+FFFD 再编。
 * 第 ② 级只在确实有坏字节时触发 —— 用它的地方必须清楚「这会把坏字节改写掉」。
 */
function lycee_json_strict($v): ?string {
    $s = json_encode($v);
    if (is_string($s) && $s !== '') return $s;
    $s = json_encode($v, JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR);
    return (is_string($s) && $s !== '') ? $s : null;
}

/**
 * 响应编码：**永不返回空串**（T-029 唯一验收点）。
 * 客户端拿到 '{"ok":false,"err":"响应序列化失败"}' 至少能进自己的错误分支；
 * 拿到空串只会让 JSON.parse 抛在轮询循环里、连是谁的错都看不出来。
 */
function lycee_json($v): string {
    $s = lycee_json_strict($v);
    return $s ?? '{"ok":false,"err":"响应序列化失败"}';
}
