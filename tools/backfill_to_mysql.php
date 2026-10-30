<?php
/**
 * tools/backfill_to_mysql.php —— 把 Phase 1 的 JSON 文件回填进 MySQL（docs/14 §11.5）
 *
 * 用法：
 *   php tools/backfill_to_mysql.php --dry-run                      # 只统计，不写库
 *   php tools/backfill_to_mysql.php                                # 写 cfg 里配的库
 *   php tools/backfill_to_mysql.php --from=server/store_data --db=lycee_test
 *
 * 设计要点：
 *  ① **幂等**：全部 `INSERT ... ON DUPLICATE KEY UPDATE`。回填脚本一定会被跑第二遍
 *     （第一次跑到一半被打断、或者想再核一次），所以它不能是「先清表再灌」，
 *     也不能因为唯一键已存在就整批失败。
 *  ② **坏文件不整批失败**：单个 JSON 解析失败 / 字段缺失只跳过并计数，
 *     最后把「写入 / 跳过 / 失败」逐类打出来。一个坏文件毁掉整个迁移是最没必要的伤害。
 *  ③ `users_idx/*.txt` **不单独建行**：它只是「用户名 → uid」的反查索引，
 *     在 MySQL 里由 users.username 的 UNIQUE 索引天然承担。这里只用来**核对**两边是否自洽，
 *     对不上就打出来（这通常是历史上抢注中断留下的脏数据）。
 *  ④ 会话过期的不回填：它们本来就会被 MysqlStore::getSession 判 null 并清掉，
 *     搬过去只是给表添垃圾，计进「跳过」。
 */
declare(strict_types=1);

require_once __DIR__ . '/../server/config.php';

/* ---------------- 命令行 ---------------- */

function parse_args(array $argv): array
{
    $opt = [];
    foreach (array_slice($argv, 1) as $a) {
        if (!preg_match('/^--([a-z][a-z0-9-]*)(?:=(.*))?$/s', $a, $m)) {
            fwrite(STDERR, "无法识别的参数：$a\n");
            fwrite(STDERR, "用法：php tools/backfill_to_mysql.php [--from=server/store_data] [--dry-run] [--dsn=] [--user=] [--pass=] [--db=] [--prefix=]\n");
            exit(2);
        }
        $opt[$m[1]] = array_key_exists(2, $m) ? $m[2] : true;
    }
    return $opt;
}

function out(string $s = ''): void { echo $s, PHP_EOL; }
function bad(string $s): void     { fwrite(STDERR, $s . PHP_EOL); }

/** `mysql:host=x;dbname=y;charset=z` → 去掉 dbname 段（--db 覆盖时要用） */
function dsn_without_db(string $dsn): string
{
    $d = (string)preg_replace('/;?dbname=[^;]*/i', '', $dsn);
    $d = str_replace(':;', ':', $d);
    return rtrim($d, ';');
}

/** 把库名塞回 DSN */
function dsn_with_db(string $dsn, string $db): string
{
    $d = dsn_without_db($dsn);
    if (preg_match('/^([A-Za-z]+):(.*)$/s', $d, $m)) {
        return $m[1] . ':dbname=' . $db . ';' . ltrim($m[2], ';');
    }
    return $d . ';dbname=' . $db;
}

/* ---------------- 入参 ---------------- */

$opt = parse_args($argv);
$dry = isset($opt['dry-run']);

$from = isset($opt['from']) ? (string)$opt['from'] : __DIR__ . '/../server/store_data';
// 允许相对路径（默认就是相对的），统一成绝对路径后再判目录
if (!preg_match('/^([A-Za-z]:[\\\\\/]|\/)/', $from)) $from = getcwd() . '/' . $from;
$from = rtrim(str_replace('\\', '/', $from), '/');
// 归一化显示用路径（去掉 `tools/../server` 这种噪音）；realpath 失败时保留原样即可
$real = realpath($from);
if ($real !== false) $from = rtrim(str_replace('\\', '/', $real), '/');

$prefix = isset($opt['prefix']) ? (string)$opt['prefix'] : '';
if (!preg_match('/^[a-z0-9_]*$/', $prefix)) {
    bad("表名前缀不合法：'$prefix'（只允许小写字母/数字/下划线）");
    exit(2);
}

$dsn = isset($opt['dsn']) ? (string)$opt['dsn'] : cfg_mysql_dsn();
if (isset($opt['db'])) {
    $db = (string)$opt['db'];
    if (!preg_match('/^[A-Za-z0-9_]{1,64}$/', $db)) { bad("库名不合法：'$db'"); exit(2); }
    $dsn = dsn_with_db($dsn, $db);
}
if (stripos($dsn, 'mysql:') !== 0) {
    bad("DSN 必须以 mysql: 开头，当前是：'$dsn'");
    exit(2);
}
$user = isset($opt['user']) ? (string)$opt['user'] : cfg_mysql_user();
if ($user === '') $user = 'root';
$pass = isset($opt['pass']) ? (string)$opt['pass'] : cfg_mysql_pass();

$tUsers = $prefix . 'users';
$tDecks = $prefix . 'decks';
$tSess  = $prefix . 'sessions';

/* ---------------- 连库 ---------------- */

try {
    $pdo = new PDO($dsn, $user, $pass, [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_EMULATE_PREPARES   => false,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
} catch (PDOException $e) {
    bad('连不上 MySQL：' . $e->getMessage());
    bad('提示：先跑 php tools/install_mysql.php --db=... 建库建表。');
    exit(1);
}

// 表不存在就早死：否则每条 INSERT 都会失败，最后打出一屏「失败 N 条」而根因只有一句「忘了建表」
foreach ([$tUsers, $tDecks, $tSess] as $t) {
    try {
        $pdo->query('SELECT 1 FROM `' . $t . '` LIMIT 0');
    } catch (PDOException $e) {
        bad('数据表 `' . $t . '` 不可用：' . $e->getMessage());
        bad('先跑：php tools/install_mysql.php --db=<库名>' . ($prefix !== '' ? ' --prefix=' . $prefix : ''));
        exit(1);
    }
}

out('源目录：' . $from);
out('目标库：' . preg_replace('/pass=[^;]*/i', '', $dsn) . ($prefix !== '' ? '（表前缀 ' . $prefix . '）' : ''));
out($dry ? '模式：--dry-run（只统计，不写库）' : '模式：写入（幂等 upsert，可重复执行）');
out('');

/* ---------------- 工具 ---------------- */

/** @return array{ok:int,skip:int,fail:int} */
function zero(): array { return ['ok' => 0, 'skip' => 0, 'fail' => 0]; }

/** 记一条问题（只留前 8 条，避免一屏几百行把真正的根因淹掉） */
function note(array &$notes, string $msg): void
{
    if (count($notes) < 8) $notes[] = $msg;
}

/** 目录里的 *.json 文件；目录不存在返回空数组（新装环境 store_data 就是空的） */
function json_files(string $dir): array
{
    if (!is_dir($dir)) return [];
    $out = [];
    foreach (glob($dir . '/*.json') ?: [] as $f) $out[] = $f;
    sort($out);
    return $out;
}

function read_json_file(string $path): ?array
{
    $raw = @file_get_contents($path);
    if ($raw === false || $raw === '') return null;
    $j = json_decode($raw, true);
    return is_array($j) ? $j : null;
}

const RE_UID  = '/^U[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/';
const RE_DECK = '/^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/';
const RE_TOKEN = '/^[a-f0-9]{64}$/';

/* ---------------- 用户 ---------------- */

$cUsers = zero();
$nUsers = [];
$seenUsers = [];     // uid => username（供 users_idx 核对用）

$sqlUser = 'INSERT INTO `' . $tUsers . '` (`uid`,`username`,`pass_hash`,`nick`,`created_at`) VALUES (?,?,?,?,?)'
         . ' ON DUPLICATE KEY UPDATE `username` = VALUES(`username`), `pass_hash` = VALUES(`pass_hash`),'
         . ' `nick` = VALUES(`nick`), `created_at` = VALUES(`created_at`)';

// dry-run 不开事务：开了却从不 commit/rollback，会在连接销毁时被隐式回滚，
// 虽然不影响「不写库」这个结论，但会让 SHOW PROCESSLIST 里挂一条 idle in transaction。
if (!$dry) $pdo->beginTransaction();
foreach (json_files($from . '/users') as $f) {
    $u = read_json_file($f);
    if (!$u) { $cUsers['skip']++; note($nUsers, '坏 JSON：' . basename($f)); continue; }

    $uid = (string)($u['uid'] ?? '');
    $name = strtolower(trim((string)($u['username'] ?? '')));
    $hash = (string)($u['pass_hash'] ?? '');
    // 三个必填字段缺一个就是坏数据：宁可少一条让人工补，也不要往库里灌一条永远登录不了的账号
    if (!preg_match(RE_UID, $uid) || $name === '' || $hash === '') {
        $cUsers['skip']++;
        note($nUsers, '字段缺失/uid 非法：' . basename($f));
        continue;
    }
    $nick = (string)($u['nick'] ?? '');
    $created = (int)($u['created_at'] ?? 0);
    if ($created <= 0) $created = (int)@filemtime($f);   // 老文件没写时间戳时用文件时间兜底

    $seenUsers[$uid] = $name;
    try {
        if (!$dry) {
            $st = $pdo->prepare($sqlUser);
            $st->execute([$uid, $name, $hash, $nick, $created]);
        }
        $cUsers['ok']++;
    } catch (PDOException $e) {
        // 典型原因：两个不同 uid 用了同一个 username（历史抢注中断）。这类必须人工裁决，不能自动吞。
        $cUsers['fail']++;
        note($nUsers, 'user ' . $uid . ' 写入失败：' . $e->getMessage());
    }
}
if (!$dry && $pdo->inTransaction()) $pdo->commit();

/* ---------------- 卡组 ---------------- */

$cDecks = zero();
$nDecks = [];

$sqlDeck = 'INSERT INTO `' . $tDecks . '` (`id`,`owner_uid`,`name`,`cards`,`visibility`,`forked_from`,`copy_count`,`created_at`,`updated_at`)'
         . ' VALUES (?,?,?,?,?,?,?,?,?)'
         . ' ON DUPLICATE KEY UPDATE `owner_uid` = VALUES(`owner_uid`), `name` = VALUES(`name`),'
         . ' `cards` = VALUES(`cards`), `visibility` = VALUES(`visibility`), `forked_from` = VALUES(`forked_from`),'
         . ' `copy_count` = VALUES(`copy_count`), `created_at` = VALUES(`created_at`), `updated_at` = VALUES(`updated_at`)';

if (!$dry) $pdo->beginTransaction();
foreach (json_files($from . '/decks') as $f) {
    $d = read_json_file($f);
    if (!$d) { $cDecks['skip']++; note($nDecks, '坏 JSON：' . basename($f)); continue; }

    $id = (string)($d['id'] ?? '');
    $owner = (string)($d['owner_uid'] ?? '');
    $cards = $d['cards'] ?? null;
    if (!preg_match(RE_DECK, $id) || $owner === '' || !is_array($cards)) {
        $cDecks['skip']++;
        note($nDecks, '字段缺失/id 非法：' . basename($f));
        continue;
    }
    // 卡号保持原样、保持顺序：array_values 只重排键（json_decode 出来本来就是 0..n-1，这里只是防御）
    $cardsJson = json_encode(array_values(array_map('strval', $cards)), JSON_UNESCAPED_UNICODE);
    if ($cardsJson === false) { $cDecks['skip']++; note($nDecks, 'cards 无法序列化：' . basename($f)); continue; }

    $vis = ((string)($d['visibility'] ?? 'private')) === 'public' ? 'public' : 'private';
    $fork = $d['forked_from'] ?? null;
    $fork = ($fork === null || $fork === '') ? null : (string)$fork;
    $copy = (int)($d['copy_count'] ?? 0);
    $created = (int)($d['created_at'] ?? 0);
    if ($created <= 0) $created = (int)@filemtime($f);
    $updated = (int)($d['updated_at'] ?? $created);
    if ($updated <= 0) $updated = $created;

    try {
        if (!$dry) {
            $st = $pdo->prepare($sqlDeck);
            $st->execute([$id, $owner, (string)($d['name'] ?? ''), $cardsJson, $vis, $fork, $copy, $created, $updated]);
        }
        $cDecks['ok']++;
    } catch (PDOException $e) {
        $cDecks['fail']++;
        note($nDecks, 'deck ' . $id . ' 写入失败：' . $e->getMessage());
    }
}
if (!$dry && $pdo->inTransaction()) $pdo->commit();

/* ---------------- 会话 ---------------- */

$cSess = zero();
$nSess = [];
$now = time();

$sqlSess = 'INSERT INTO `' . $tSess . '` (`token`,`uid`,`expire`) VALUES (?,?,?)'
         . ' ON DUPLICATE KEY UPDATE `uid` = VALUES(`uid`), `expire` = VALUES(`expire`)';

if (!$dry) $pdo->beginTransaction();
foreach (json_files($from . '/sessions') as $f) {
    $s = read_json_file($f);
    if (!$s) { $cSess['skip']++; note($nSess, '坏 JSON：' . basename($f)); continue; }

    // 文件名就是 token（Phase 1 落盘约定）；文件里没写 token 时用它兜底
    $token = (string)($s['token'] ?? basename($f, '.json'));
    $uid = (string)($s['uid'] ?? '');
    $expire = (int)($s['expire'] ?? 0);
    if (!preg_match(RE_TOKEN, $token) || !preg_match(RE_UID, $uid)) {
        $cSess['skip']++;
        note($nSess, 'token/uid 非法：' . basename($f));
        continue;
    }
    if ($expire <= $now) {          // 已过期：搬过去也是等清，不搬
        $cSess['skip']++;
        note($nSess, '已过期（跳过）：' . substr($token, 0, 8) . '…');
        continue;
    }
    try {
        if (!$dry) {
            $st = $pdo->prepare($sqlSess);
            $st->execute([$token, $uid, $expire]);
        }
        $cSess['ok']++;
    } catch (PDOException $e) {
        $cSess['fail']++;
        note($nSess, 'session ' . substr($token, 0, 8) . '… 写入失败：' . $e->getMessage());
    }
}
if (!$dry && $pdo->inTransaction()) $pdo->commit();

/* ---------------- users_idx 核对（只核对，不建行） ----------------
 * 文件名 = username_lower，内容 = uid。在 MySQL 里这层索引由 users.username 的 UNIQUE 承担，
 * 所以这里只回答一个问题：「文件索引与用户文件是否互相自洽」。
 * 不自洽（有索引没用户 / 有用户没索引 / uid 对不上）才是回填后真正会咬人的地方 —— 登录查不到人。
 */
$idxOk = 0; $idxBad = 0;
$nIdx = [];
if (is_dir($from . '/users_idx')) {
    foreach (glob($from . '/users_idx/*.txt') ?: [] as $f) {
        $name = strtolower(basename($f, '.txt'));
        $uid = trim((string)@file_get_contents($f));
        if (isset($seenUsers[$uid]) && $seenUsers[$uid] === $name) {
            $idxOk++;
        } else {
            $idxBad++;
            note($nIdx, '索引不一致：' . $name . ' → ' . $uid . '（用户文件里查无此对应）');
        }
    }
    // 反向：有用户但没索引 —— MySQL 侧不影响登录（按 username 直查），只是提示文件后端可能已脏
    foreach ($seenUsers as $uid => $name) {
        if (!is_file($from . '/users_idx/' . $name . '.txt')) {
            note($nIdx, '缺少索引文件：' . $name . '.txt（用户 ' . $uid . '）');
        }
    }
}

/* ---------------- 汇总 ---------------- */

out('回填结果' . ($dry ? '（dry-run，未写库）' : '') . '：');
out(sprintf('  用户　：写入 %d / 跳过 %d / 失败 %d', $cUsers['ok'], $cUsers['skip'], $cUsers['fail']));
out(sprintf('  卡组　：写入 %d / 跳过 %d / 失败 %d', $cDecks['ok'], $cDecks['skip'], $cDecks['fail']));
out(sprintf('  会话　：写入 %d / 跳过 %d / 失败 %d', $cSess['ok'], $cSess['skip'], $cSess['fail']));
if (is_dir($from . '/users_idx')) {
    out(sprintf('  username 索引核对：一致 %d / 不一致 %d（索引不建行，只核对）', $idxOk, $idxBad));
}

$allNotes = array_merge($nUsers, $nDecks, $nSess, $nIdx);
if ($allNotes) {
    out('');
    out('明细（最多 8 条）：');
    foreach ($allNotes as $n) out('  · ' . $n);
}

$failTotal = $cUsers['fail'] + $cDecks['fail'] + $cSess['fail'];
if ($failTotal > 0) {
    out('');
    bad('有 ' . $failTotal . ' 条写入失败，请按上面明细处理后重跑（本脚本幂等，重跑不会产生重复行）。');
    exit(1);
}
out('');
out('完成。' . ($dry ? '去掉 --dry-run 即真正写入。' : '可用同样命令重复执行，结果不变。'));
