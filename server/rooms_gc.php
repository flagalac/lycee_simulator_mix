<?php
/**
 * rooms_gc.php — 房间垃圾回收（api.php 与 tools/clean_rooms.php 共用）
 *
 * 背景：M7 时期的「6h 惰性归档」把死房间 rename 到 server/rooms/_archive/。
 * 归档只是把垃圾从一个目录搬到另一个目录 —— 磁盘照样涨，而且从来没有人去捞回来。
 * v1.4（Master 2026-10-30 裁决）改为**直接删除**：超过 ROOM_TTL 无人使用即消失。
 *
 * 「有人用」的判定口径（重要）：state 轮询也算（见 api.php touchRoom）。
 * 若只认 op，两个玩家开着牌桌互相思考 6 小时没碰牌，房间就会被当成死房间删掉。
 */
declare(strict_types=1);

// 6 小时：超过即视为死房间。改这里等于改全局口径，测试（E-06）按这个常量取证。
const ROOM_TTL = 21600;
// GC 节流：每个请求都扫一遍 glob 没必要，5 分钟最多一次。
const GC_MIN_INTERVAL = 300;
// rename 后若进程被掐断会留下 .trash-*.tmp，超过这个年龄视作垃圾。
const GC_TRASH_TTL = 600;

/**
 * 删除一个房间文件。返回「确实删掉了」。
 *
 * 为什么不直接 unlink：
 *  1) Windows 上**已打开的句柄**无法删除（会 EBUSY/Permission denied），只能先改名；
 *  2) 改名必须发生在持锁期间，否则会和另一个请求的 saveRoom 撞在同一个文件上
 *     （它 truncate 我们 rename，结果是两个人都以为成功、房间内容半截）。
 * → 顺序固定为：fopen r+ → flock EX|NB → rename 到 .trash-*.tmp → 解锁关句柄 → unlink。
 *   NB（非阻塞）是硬要求：拿不到锁说明有人正在对局，这一轮就跳过，绝不能等。
 */
function purgeRoomFile(string $f): bool
{
    if (!is_file($f)) return false;
    $fp = @fopen($f, 'r+');
    if (!$fp) return false;
    if (!flock($fp, LOCK_EX | LOCK_NB)) { fclose($fp); return false; }
    $tmp = dirname($f) . '/.trash-' . bin2hex(random_bytes(4)) . '.tmp';
    $renamed = @rename($f, $tmp);
    flock($fp, LOCK_UN);
    fclose($fp);
    if (!$renamed) return false;
    @unlink($tmp);                       // 句柄已释放，这次才删得掉
    return !is_file($f);
}

/**
 * 扫一遍房间目录，删掉超过 TTL 的。
 *
 * @param string $dir    房间目录（server/rooms）
 * @param int    $ttl    秒；<=0 时用 ROOM_TTL
 * @param bool   $force  忽略节流戳（act=list / CLI 用）
 * @param bool   $dryRun 只统计不删
 * @return array{scanned:int,deleted:string[],locked:string[],expired:string[],dry:bool}
 */
function gcRooms(string $dir, int $ttl = 0, bool $force = false, bool $dryRun = false): array
{
    $ttl = $ttl > 0 ? $ttl : ROOM_TTL;
    $res = ['scanned' => 0, 'deleted' => [], 'locked' => [], 'expired' => [], 'dry' => $dryRun];
    if (!is_dir($dir)) return $res;

    $stamp = $dir . '/.lastgc';
    if (!$force && !$dryRun && is_file($stamp) && time() - (int)@filemtime($stamp) < GC_MIN_INTERVAL) {
        return $res;                      // 节流窗口内：一个文件都不碰
    }
    if (!$dryRun) @touch($stamp);

    $now = time();
    foreach (glob($dir . '/*.json') ?: [] as $f) {
        $id = basename($f, '.json');
        if (!preg_match('/^[A-Z0-9]{4}$/', $id)) continue;
        $res['scanned']++;
        // 以 lastActive 为准（每次落盘刷新）；读不出（坏文件 / 极老格式）才退回文件 mtime
        $j = json_decode((string)@file_get_contents($f), true);
        $la = is_array($j) ? (int)($j['lastActive'] ?? 0) : 0;
        if ($la <= 0) $la = (int)@filemtime($f);
        if ($la > 0 && $now - $la <= $ttl) continue;
        $res['expired'][] = $id;
        if ($dryRun) continue;
        if (purgeRoomFile($f)) $res['deleted'][] = $id;
        else $res['locked'][] = $id;      // 正在被对局持锁 → 下一轮再删
    }

    // v1.3 及更早的惰性归档遗留：能进 _archive 的都已经死过一次了（进门前就已闲置 6h），
    // 所以这里**不按 mtime 再等一轮** —— 否则刚归档的文件会白活 6 小时，而它永远不会被捞回来。
    foreach (glob($dir . '/_archive/*.json') ?: [] as $f) {
        $id = basename($f, '.json');
        $res['expired'][] = '_archive/' . $id;
        if ($dryRun) continue;
        if (purgeRoomFile($f)) $res['deleted'][] = '_archive/' . $id;
        else $res['locked'][] = '_archive/' . $id;
    }

    // 孤儿 .trash-*.tmp（rename 成功但 unlink 前进程退出）
    if (!$dryRun) {
        foreach (glob($dir . '/.trash-*.tmp') ?: [] as $f) {
            if ($now - (int)@filemtime($f) > GC_TRASH_TTL) @unlink($f);
        }
    }
    return $res;
}
