<?php
declare(strict_types=1);

/**
 * JsonFileStore 契约测试（**不依赖 MySQL**）。
 *
 * 为什么需要这个文件：
 *   `tools/store_conformance.php` 是「JsonFileStore ⇄ MysqlStore 逐条对撞」的**差分**测试，
 *   没有 MySQL 就直接 exit 2。而 **JsonFileStore 才是默认生产后端**
 *   （`STORE_BACKEND` 默认走文件，MySQL 是 Phase 2），相当于生产后端在本机零可运行覆盖。
 *
 * 这里补的是**往返属性测试**（round-trip），不是差分测试：
 *   写入什么 → 读出什么 → 改了什么 → 读到的就是改后的。不需要第二个后端来对撞。
 *
 * 重点覆盖两处历史上真踩过的坑：
 *   ① **并发注册的 TOCTOU**：注释写着「先查 file_exists 再写是典型 TOCTOU —— 两个并发注册会
 *      双双通过」。现在用 `fopen($idx,'x')` 原子抢建，这里用**多个真实子进程**同时抢同一个用户名，
 *      断言「恰好 1 个成功」。
 *   ② **原子写**：写入走 tmp + rename，跑完不许在目录里留下 `.tmp` 残骸。
 *
 * 用法：`php tools/store_json_check.php [--verbose]`
 * 退出码：0 全绿 / 1 有 FAIL / 2 环境不满足
 */

require_once __DIR__ . '/../server/store.php';

/* ── worker 模式：子进程只做「抢注一个用户名」，用于并发测试 ── */
if (($argv[1] ?? '') === '--worker') {
    $root = (string)($argv[2] ?? '');
    $user = (string)($argv[3] ?? '');
    try {
        $s = new JsonFileStore($root);
        $s->createUser($user, 'hash', 'worker');
        fwrite(STDOUT, 'OK');
    } catch (Throwable $e) {
        fwrite(STDOUT, 'ERR:' . $e->getMessage());
    }
    exit(0);
}

$VERBOSE = in_array('--verbose', array_slice($argv, 1), true)
    || in_array('-v', array_slice($argv, 1), true);

/* ── 断言收集 ── */
$G = ['n' => 0, 'pass' => 0, 'fail' => []];
function sec(string $t): void { fwrite(STDOUT, "\n── $t ──\n"); }
function ok(string $name, bool $cond, string $detail = ''): void
{
    global $G, $VERBOSE;
    $G['n']++;
    if ($cond) {
        $G['pass']++;
        if ($VERBOSE) fwrite(STDOUT, '  ✓ ' . $name . ($detail !== '' ? '  [' . $detail . ']' : '') . "\n");
    } else {
        $G['fail'][] = $name . ($detail !== '' ? '  [' . $detail . ']' : '');
        fwrite(STDOUT, '  ✗ ' . $name . ($detail !== '' ? '  [' . $detail . ']' : '') . "\n");
    }
}
function eq(string $name, $got, $want): void
{
    ok($name, $got === $want, 'got=' . fmt($got) . ' want=' . fmt($want));
}
function fmt($v): string
{
    if (is_bool($v)) return $v ? 'true' : 'false';
    if ($v === null) return 'null';
    if (is_scalar($v)) return (string)$v;
    return json_encode($v, JSON_UNESCAPED_UNICODE);
}
function rrmdir(string $d): void
{
    if (!is_dir($d)) return;
    foreach (scandir($d) ?: [] as $f) {
        if ($f === '.' || $f === '..') continue;
        $p = $d . '/' . $f;
        is_dir($p) ? rrmdir($p) : @unlink($p);
    }
    @rmdir($d);
}
/** 目录下递归找 .tmp 残骸 */
function findTmp(string $d, array &$out = []): array
{
    foreach (scandir($d) ?: [] as $f) {
        if ($f === '.' || $f === '..') continue;
        $p = $d . '/' . $f;
        if (is_dir($p)) findTmp($p, $out);
        elseif (strpos($f, '.tmp') !== false) $out[] = $p;
    }
    return $out;
}

const RE_UID   = '/^U[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/';
const RE_DECK  = '/^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/';
const RE_TOKEN = '/^[a-f0-9]{64}$/';

// ⚠️ 必须用 DIRECTORY_SEPARATOR：sys_get_temp_dir() 在 Windows 返回反斜杠路径，
//    再拼 '/xxx' 就变成 `C:\\...\\Temp/xxx` —— **子进程 php 会直接报
//    「The filename, directory name, or volume label syntax is incorrect.」**（实测踩到，白查半天）。
$tmpRoot = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'lycee_store_json_' . bin2hex(random_bytes(4));
@mkdir($tmpRoot, 0777, true);
if (!is_dir($tmpRoot)) { fwrite(STDERR, "无法创建临时目录\n"); exit(2); }

fwrite(STDOUT, "JsonFileStore 契约测试（无 MySQL 依赖）\n");
fwrite(STDOUT, '时间：' . date('Y-m-d H:i:s') . ' · PHP ' . PHP_VERSION . "\n");
fwrite(STDOUT, '临时目录：' . $tmpRoot . "（跑完删除，不碰 server/store_data）\n");

try {
    $S = new JsonFileStore($tmpRoot);

    /* ══ 一、用户 ══ */
    sec('一、用户：建 / 查 / 改');

    $u = $S->createUser('Alice_01', 'HASH_A', '爱丽丝');
    ok('createUser 返回 uid 形状正确', (bool)preg_match(RE_UID, (string)$u['uid']), (string)($u['uid'] ?? ''));
    eq('createUser 用户名统一小写', $u['username'], 'alice_01');
    eq('createUser 保留昵称', $u['nick'], '爱丽丝');
    eq('createUser 保留密码哈希（不落明文）', $u['pass_hash'], 'HASH_A');

    $byName = $S->getUserByName('ALICE_01');       // 大小写不敏感
    ok('getUserByName 能按大写查回同一个人', $byName !== null && $byName['uid'] === $u['uid'],
        'uid=' . fmt($byName['uid'] ?? null));
    $byId = $S->getUserById($u['uid']);
    ok('getUserById 往返一致', $byId !== null && $byId['username'] === 'alice_01',
        'username=' . fmt($byId['username'] ?? null));

    eq('查不存在的用户名 → null', $S->getUserByName('nobody_here'), null);
    eq('用户名含路径穿越 → null（防 ../ 拼出越界路径）', $S->getUserByName('../../etc/passwd'), null);
    eq('用户名太短 → null', $S->getUserByName('ab'), null);

    // 重名必须被拒（这是「用户名唯一」的核心保证）
    $dup = '';
    try { $S->createUser('alice_01', 'H', 'x'); } catch (Throwable $e) { $dup = $e->getMessage(); }
    eq('重名注册抛 USERNAME_TAKEN', $dup, 'USERNAME_TAKEN');

    $S->updateUser($u['uid'], ['nick' => '新昵称']);
    $u2 = $S->getUserById($u['uid']);
    eq('updateUser 改动生效', $u2['nick'], '新昵称');
    eq('updateUser 没碰其他字段', $u2['username'], 'alice_01');

    /* ══ 二、卡组 ══ */
    sec('二、卡组：建 / 查 / 改 / 列 / 删');

    // ⚠️ 字段名一律以 server/store.php 的实现为准（AGENTS §5 第 1 条）：
    //    listUserDecks/countUserDecks 认的是 owner_uid（不是 uid）、
    //    listPublicDecks 认的是 visibility==='public'（不是 public:true）、
    //    incrementCopyCount 写的是 copy_count（不是 copies）。
    //    我第一次写错这三个字段名，8 条断言全红 —— 还以为存储层有 bug。
    $d = $S->createDeck([
        'owner_uid' => $u['uid'], 'name' => '我的套牌', 'cards' => ['CH-0001', 'CH-0002'],
        'visibility' => 'public', 'note' => '测试用',
    ]);
    ok('createDeck 返回 deck id 形状正确', (bool)preg_match(RE_DECK, (string)$d['id']), (string)($d['id'] ?? ''));
    eq('createDeck 保留卡列表', $d['cards'], ['CH-0001', 'CH-0002']);

    $dg = $S->getDeck($d['id']);
    ok('getDeck 往返一致', $dg !== null && $dg['name'] === '我的套牌', 'name=' . fmt($dg['name'] ?? null));
    eq('getDeck 不存在的 id → null', $S->getDeck('DZZZZZZZZZZZZ'), null);

    eq('countUserDecks = 1', $S->countUserDecks($u['uid']), 1);
    $list = $S->listUserDecks($u['uid']);
    eq('listUserDecks 条数 = 1', count($list), 1);
    eq('listUserDecks 命中同一张', $list[0]['id'] ?? null, $d['id']);

    $d2 = $S->createDeck(['owner_uid' => $u['uid'], 'name' => '第二套', 'cards' => [], 'visibility' => 'private']);
    eq('countUserDecks 变成 2', $S->countUserDecks($u['uid']), 2);

    $S->updateDeck($d2['id'], ['name' => '改名了']);
    eq('updateDeck 生效', ($S->getDeck($d2['id']) ?: [])['name'] ?? null, '改名了');

    $S->incrementCopyCount($d['id']);
    $S->incrementCopyCount($d['id']);
    $after = $S->getDeck($d['id']);
    ok('incrementCopyCount 累加到 2', (int)($after['copy_count'] ?? 0) === 2, 'copy_count=' . fmt($after['copy_count'] ?? null));

    // 公开卡组列表：只应有 public=true 的那张
    $pub = $S->listPublicDecks(60, '');
    $pubIds = array_map(fn($x) => $x['id'] ?? '', $pub);
    ok('listPublicDecks 只含公开卡组', in_array($d['id'], $pubIds, true) && !in_array($d2['id'], $pubIds, true),
        'ids=' . fmt($pubIds));
    $search = $S->listPublicDecks(60, '我的');
    eq('listPublicDecks 关键字命中 1 条', count($search), 1);
    $searchNone = $S->listPublicDecks(60, '不存在的关键字ZZZ');
    eq('listPublicDecks 关键字不命中 → 0 条', count($searchNone), 0);

    $S->deleteDeck($d2['id']);
    eq('deleteDeck 后查到 null', $S->getDeck($d2['id']), null);
    eq('deleteDeck 后 countUserDecks = 1', $S->countUserDecks($u['uid']), 1);

    /* ══ 三、会话 ══ */
    sec('三、会话：建 / 查 / 删');

    $tok = $S->createSession($u['uid']);
    ok('createSession 返回 64 位 hex', (bool)preg_match(RE_TOKEN, $tok), $tok);
    $se = $S->getSession($tok);
    eq('getSession 命中同一 uid', $se['uid'] ?? null, $u['uid']);
    eq('getSession 不存在的 token → null', $S->getSession(str_repeat('a', 64)), null);
    eq('getSession 非法形状 → null', $S->getSession('not-a-token'), null);
    $S->deleteSession($tok);
    eq('deleteSession 后查到 null', $S->getSession($tok), null);

    /* ══ 四、并发注册（TOCTOU）══
       用**真实子进程**同时抢同一个用户名。若唯一性靠「先 file_exists 再写」，
       多个进程会同时通过 → 出现多个用户共用一个名字（或最后一份覆盖前一份）。
       现在靠 fopen($idx,'x') 原子抢建 ⇒ 必须恰好 1 个成功。 */
    sec('四、并发注册：同名抢注必须恰好 1 个成功');

    $N = 6;
    $raceUser = 'raceuser';
    $procs = [];
    for ($i = 0; $i < $N; $i++) {
        /* ⚠️ 必须用**数组形式**的 proc_open。
           字符串形式在 Windows 会经 cmd.exe 中转：同一条命令我在 PowerShell 里手跑 exit=0，
           而经 proc_open 走 shell 就变成 exit=1、stdout/stderr 全空 —— 连错在哪都看不到。
           数组形式直接 CreateProcess，不经过 shell，也不受引号/分隔符影响。 */
        $cmdArr = [PHP_BINARY, __FILE__, '--worker', $tmpRoot, $raceUser];
        $descr = [1 => ['pipe', 'w'], 2 => ['pipe', 'w']];
        $p = proc_open($cmdArr, $descr, $pipes);
        if (is_resource($p)) $procs[] = [$p, $pipes];
    }
    $oks = 0; $errs = []; $stderrs = []; $rcs = [];
    foreach ($procs as [$p, $pipes]) {
        $out = (string)stream_get_contents($pipes[1]);
        $errOut = (string)stream_get_contents($pipes[2]);
        fclose($pipes[1]); fclose($pipes[2]);
        $rcs[] = proc_close($p);
        if (trim($out) === 'OK') $oks++;
        else { $errs[] = trim($out); $stderrs[] = trim($errOut); }
    }
    // 子进程全空时，把 stderr 与退出码一并报出来 —— 否则只能看到「全是空字符串」，
    // 完全不知道是路径错了、还是 php 起不来（实测第一次就是这么卡住的）。
    if ($oks === 0) {
        fwrite(STDOUT, '  · 子进程 stderr：' . fmt(array_values(array_filter($stderrs))) . "\n");
        fwrite(STDOUT, '  · 子进程 exit code：' . fmt($rcs) . "\n");
        fwrite(STDOUT, '  · 第一条命令：' . fmt([PHP_BINARY, __FILE__, '--worker', $tmpRoot, $raceUser]) . "\n");
    }
    eq("并发 $N 个进程抢同一用户名 → 恰好 1 个成功", $oks, 1);
    ok('失败的进程都报 USERNAME_TAKEN（而不是别的错）',
        count($errs) === $N - 1 && count(array_filter($errs, fn($m) => strpos($m, 'USERNAME_TAKEN') === false)) === 0,
        'errs=' . fmt($errs));
    // 索引与用户文件必须一一对应，不能出现「索引指向不存在的 uid」
    $raceIdx = @file_get_contents($tmpRoot . '/users_idx/' . $raceUser . '.txt');
    $raceU = $raceIdx ? $S->getUserById(trim($raceIdx)) : null;
    ok('抢注成功后索引指向的用户真实存在', $raceU !== null && $raceU['username'] === $raceUser,
        'uid=' . fmt($raceIdx) . ' user=' . fmt($raceU['username'] ?? null));

    /* ══ 五、磁盘卫生 ══ */
    sec('五、磁盘卫生：原子写不留残骸');

    $tmps = findTmp($tmpRoot);
    eq('跑完后目录里没有 .tmp 残骸', count($tmps), 0);
    // 所有落盘文件都必须是合法 JSON
    $badJson = [];
    $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($tmpRoot, FilesystemIterator::SKIP_DOTS));
    foreach ($it as $f) {
        $p = $f->getPathname();
        if (substr($p, -3) !== '.md' && strpos($p, '.lock') !== false) continue;
        $raw = @file_get_contents($p);
        if ($raw === false || $raw === '') continue;
        if (substr($p, -5) === '.json') {
            json_decode($raw, true);
            if (json_last_error() !== JSON_ERROR_NONE) $badJson[] = $p;
        }
    }
    eq('所有 .json 文件都能被解码（没有写了一半的）', count($badJson), 0);
} catch (Throwable $e) {
    fwrite(STDERR, "EXCEPTION: " . $e->getMessage() . "\n" . $e->getTraceAsString() . "\n");
    rrmdir($tmpRoot);
    exit(1);
}

rrmdir($tmpRoot);

fwrite(STDOUT, "\n通过 {$G['pass']} / 总数 {$G['n']}，失败 " . count($G['fail']) . "\n");
if ($G['fail']) {
    foreach ($G['fail'] as $f) fwrite(STDOUT, '  ✗ ' . $f . "\n");
    exit(1);
}
exit(0);
