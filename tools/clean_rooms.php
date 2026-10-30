#!/usr/bin/env php
<?php
/**
 * tools/clean_rooms.php — 手动 / cron 删除过期房间
 *
 * 与 server/api.php 共用 server/rooms_gc.php 的同一份实现（阈值、锁协议、归档清理全在一处），
 * 避免「API 里 6h、脚本里 24h」这种分叉 —— 分叉最后一定会有一边悄悄失准。
 *
 * 用法：
 *   php tools/clean_rooms.php                 # 删除超过 6 小时无人使用的房间
 *   php tools/clean_rooms.php --hours=2       # 自定义阈值（验收/临时排查用）
 *   php tools/clean_rooms.php --dry-run       # 只列出将被删的，不动文件
 *   php tools/clean_rooms.php --help
 *
 * 退出码：0 正常（含「没有可删的」）/ 1 有房间因持锁被跳过 / 2 参数错误
 */
declare(strict_types=1);

require_once __DIR__ . '/../server/rooms_gc.php';

$dir = __DIR__ . '/../server/rooms';
$hours = 6.0;
$dry = false;

foreach (array_slice($argv, 1) as $a) {
    if ($a === '--dry-run' || $a === '-n') { $dry = true; continue; }
    if ($a === '--help' || $a === '-h') {
        fwrite(STDOUT, "用法: php tools/clean_rooms.php [--hours=6] [--dry-run]\n");
        exit(0);
    }
    if (preg_match('/^--hours=(\d+(?:\.\d+)?)$/', $a, $m) && (float)$m[1] > 0) {
        $hours = (float)$m[1];
        continue;
    }
    fwrite(STDERR, "未知参数：$a（--help 看用法）\n");
    exit(2);
}

$ttl = (int)round($hours * 3600);
$r = gcRooms($dir, $ttl, true, $dry);

fwrite(STDOUT, sprintf("房间目录：%s\n阈值：%s 小时（%d 秒）%s\n扫描：%d 个\n",
    realpath($dir) ?: $dir, rtrim(rtrim(sprintf('%.2f', $hours), '0'), '.'), $ttl,
    $dry ? '  [DRY-RUN 只列不删]' : '', $r['scanned']));

$gone = $dry ? $r['expired'] : $r['deleted'];
if ($gone) {
    fwrite(STDOUT, ($dry ? '将删除' : '已删除') . ' ' . count($gone) . " 个：\n");
    foreach (array_chunk($gone, 12) as $chunk) fwrite(STDOUT, '  ' . implode('  ', $chunk) . "\n");
} else {
    fwrite(STDOUT, "没有超过阈值的房间，什么都没删。\n");
}

if ($r['locked']) {
    fwrite(STDOUT, '跳过（正在对局、持锁中，下轮再删）' . count($r['locked']) . " 个：\n  "
        . implode('  ', $r['locked']) . "\n");
}
exit($r['locked'] ? 1 : 0);
