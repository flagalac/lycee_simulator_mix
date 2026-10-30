#!/usr/bin/env php
<?php
/**
 * tools/store_conformance.php —— 存储层等价验收（docs/14 §11.4 那 15 条语义清单）
 *
 * 干什么：把 JsonFileStore 与 MysqlStore 按**同一个 DataStore 接口**逐条对撞。
 * 每一条断言都拿「两个后端的实际返回值」互相打，而不是「MySQL 返回值 == 我手写的期望字面量」——
 * 后者只能证明我想要什么，前者才证明「换了后端业务行为没变」。
 *
 * 为什么必须是 CLI 而不是 HTTP 验收：8642 端口的 php 服务器是托管进程，改不了它的 env，
 * 没法让它跑 MySQL 分支（docs/14 §11.2）。所以 Phase 2 的等价性只能在这一层证明。
 *
 * 用法：
 *   php tools/store_conformance.php                # 跑完自动清场
 *   php tools/store_conformance.php --keep         # 保留临时目录并打印路径（排查用）
 *   php tools/store_conformance.php --verbose      # 通过的断言也打印两边实际值
 *   php tools/store_conformance.php --help
 *
 * 退出码：0 全绿 / 1 有 FAIL / 2 环境不满足（库表缺失、参数错、连不上）
 *
 * ⚠️ 三条纪律（写在最前面，改这个文件前先读）：
 *  ① JSON 侧永远用**临时目录**（sys_get_temp_dir()/lycee_cc_xxxx），
 *     **绝不**碰 server/store_data —— 那是真人的账号和卡组，一次误删就是事故。
 *  ② MySQL 侧只连测试库，且开跑前先 TRUNCATE 三张表（docs/14 §11.1 明确写了这个库允许随时清空）。
 *     连上之后还会反查一次 dbname，不是测试库就立刻退出 —— 防止有人改了 env 把生产库清空。
 *  ③ `cards` 的数字/字符串类型、`created_at` 的精度这类**两边本来就允许不同**的点，
 *     一律归一化后比较，并在紧邻的注释里写清「为什么允许不同」。硬凑相等等于给未来埋假红。
 */
declare(strict_types=1);

require_once __DIR__ . '/../server/store.php';

/** 测试库名。**这个文件里只允许出现这一个库名**（生产库名一个字都不许写，写错了就会被跑） */
const CC_DB = 'lycee_test';

/** 与两个后端内部一致的形状白名单（docs/14 §11.4 #1/#9/#6） */
const RE_UID   = '/^U[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/';
const RE_DECK  = '/^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/';
const RE_TOKEN = '/^[a-f0-9]{64}$/';

$t0 = microtime(true);

/* ============================================================================================
 * 一、命令行
 * ==========================================================================================*/

$KEEP = false;
$VERBOSE = false;
foreach (array_slice($argv, 1) as $a) {
    if ($a === '--keep') { $KEEP = true; continue; }
    if ($a === '--verbose' || $a === '-v') { $VERBOSE = true; continue; }
    if ($a === '--help' || $a === '-h') {
        fwrite(STDOUT, "用法: php tools/store_conformance.php [--keep] [--verbose]\n"
            . "  --keep     保留临时目录（默认跑完递归删除）\n"
            . "  --verbose  通过的断言也打印两边实际值\n"
            . "退出码: 0 全绿 / 1 有 FAIL / 2 环境不满足\n");
        exit(0);
    }
    // 注意 {$a} 的花括号：PHP 的变量名允许 0x80 以上的字节，写成 "$a（" 会把「（」吞进变量名
    fwrite(STDERR, "未知参数：{$a}（--help 看用法）\n");
    exit(2);
}

/* ============================================================================================
 * 二、断言收集（照 tools/e2e_check.js 的判据密度，但输出是 PHP/CLI 口径）
 * ==========================================================================================*/

$G = ['n' => 0, 'pass' => 0, 'fail' => []];

function sec(string $t): void
{
    fwrite(STDOUT, "\n══ $t ══\n");
}

/** 把一个值压成一行可读文本（数组走 JSON，异常打印类名+消息） */
function fmt($v): string
{
    if ($v instanceof Throwable) {
        return get_class($v) . "('" . $v->getMessage() . "')";
    }
    if (is_array($v)) {
        $s = (string)json_encode($v, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        return strlen($s) > 240 ? substr($s, 0, 240) . ' …' : $s;
    }
    if (is_bool($v)) return $v ? 'true' : 'false';
    if ($v === null) return 'null';
    $s = (string)$v;
    return strlen($s) > 240 ? substr($s, 0, 240) . ' …' : $s;
}

/**
 * 一条断言。$j / $m 是两个后端的实际返回值（或异常），$pass 是判据结果。
 * 为什么把两边的值都打出来：对撞脚本的价值全在「失败时一眼看出是哪边不对」，
 * 只打一句「不相等」等于让人重跑一遍加断点。
 */
function chk(string $title, $j, $m, bool $pass, string $why = ''): void
{
    global $G, $VERBOSE;
    $G['n']++;
    $id = sprintf('%03d', $G['n']);
    if ($pass) {
        $G['pass']++;
        fwrite(STDOUT, "ok $id · $title\n");
    } else {
        $G['fail'][] = ['id' => $id, 'title' => $title, 'j' => $j, 'm' => $m, 'why' => $why];
        fwrite(STDOUT, "FAIL $id · $title\n");
    }
    if (!$pass || $VERBOSE) {
        fwrite(STDOUT, '     说明: ' . ($why !== '' ? $why : '-') . "\n");
        fwrite(STDOUT, '     json : ' . fmt($j) . "\n");
        fwrite(STDOUT, '     mysql: ' . fmt($m) . "\n");
    }
}

/* ============================================================================================
 * 三、小工具
 * ==========================================================================================*/

/** 调一个后端，把「返回值」和「异常」分开收着（异常也是一等公民：很多断言是「不许抛」） */
function call(DataStore $s, callable $fn): array
{
    try {
        return ['v' => $fn($s), 'e' => null];
    } catch (Throwable $ex) {
        return ['v' => null, 'e' => $ex];
    }
}

/** 同一个闭包打两边（参数不需要区分后端时用这个） */
function both(DataStore $js, DataStore $ms, callable $fn): array
{
    return ['json' => call($js, $fn), 'mysql' => call($ms, $fn)];
}

/** 两个闭包分别打两边（uid/token 每个后端随机，必须各用各的） */
function both2(DataStore $js, DataStore $ms, callable $fj, callable $fm): array
{
    return ['json' => call($js, $fj), 'mysql' => call($ms, $fm)];
}

/** 展示用：有异常就展示异常，否则展示返回值 */
function disp(array $r)
{
    return $r['e'] !== null ? $r['e'] : $r['v'];
}

/** 两边都「返回 null 且没抛错」—— §11.4 #3/#4/#6/#10 的共用判据 */
function nullBoth(array $P): bool
{
    foreach (['json', 'mysql'] as $k) {
        if ($P[$k]['e'] !== null || $P[$k]['v'] !== null) return false;
    }
    return true;
}

/** 两边都没抛错 */
function noThrowBoth(array $P): bool
{
    return $P['json']['e'] === null && $P['mysql']['e'] === null;
}

/** 卡组归一化成可全等的形状。
 *  ⚠️ 允许的差异（不是 bug，别硬凑）：
 *   · cards 元素类型 —— MySQL 走 JSON 列，hydrate 时统一 strval；文件后端原样保留 PHP 类型。
 *     api.php 的入参全部来自 POST JSON 的字符串卡号，所以业务上永远不可达这个差异。
 *   · 缺省的 visibility —— MySQL 有列默认值 'private'，文件后端缺键。api.php 永远显式传。 */
function deckCore(?array $d): ?array
{
    if (!$d) return null;
    $cards = $d['cards'] ?? null;
    return [
        'id'          => (string)($d['id'] ?? ''),
        'owner_uid'   => (string)($d['owner_uid'] ?? ''),
        'name'        => (string)($d['name'] ?? ''),
        'cards'       => array_map('strval', array_values(is_array($cards) ? $cards : [])),
        'visibility'  => (string)($d['visibility'] ?? 'private'),
        'forked_from' => ($d['forked_from'] ?? null) === null ? null : (string)$d['forked_from'],
        'copy_count'  => (int)($d['copy_count'] ?? 0),
    ];
}

/** 用户归一化（created_at 秒级时间戳两边都可能差 1 秒，单独用容差断言，不进全等比较） */
function userCore(?array $u): ?array
{
    if (!$u) return null;
    return [
        'uid'       => (string)($u['uid'] ?? ''),
        'username'  => (string)($u['username'] ?? ''),
        'pass_hash' => (string)($u['pass_hash'] ?? ''),
        'nick'      => (string)($u['nick'] ?? ''),
    ];
}

/** 组卡组入参（api.php 就是这么传的：显式给全字段，不给默认值留余地） */
function mkDeck(string $owner, string $name, array $cards, string $vis = 'private'): array
{
    return [
        'owner_uid'   => $owner,
        'name'        => $name,
        'cards'       => $cards,
        'visibility'  => $vis,
        'forked_from' => null,
        'copy_count'  => 0,
    ];
}

function ids(array $decks): array
{
    $o = [];
    foreach ($decks as $d) $o[] = (string)($d['id'] ?? '');
    return $o;
}

/**
 * 把一组卡组的 id 翻译成「逻辑名」（d1/d2/...）。
 * 为什么必须这么绕：uid/deck id/token 每个后端各自随机生成，**跨后端永远不相等** ——
 * 直接比 id 序列必然假红。所以每个后端各自维护「逻辑名 → 真实 id」映射，
 * 再把返回顺序翻译成逻辑名序列，两边才有可比性（顺序语义才是被测对象）。
 */
function seqOf(array $decks, array $map): array
{
    $o = [];
    foreach ($decks as $d) {
        $id = (string)($d['id'] ?? '');
        $o[] = $map[$id] ?? ('?' . $id);
    }
    return $o;
}

function names(array $decks): array
{
    $o = [];
    foreach ($decks as $d) $o[] = (string)($d['name'] ?? '');
    return $o;
}

/** §11.4 #14 的排序规则：copy_count 降序，同分 updated_at 降序 */
function sortedByHot(array $decks): bool
{
    $n = count($decks);
    for ($i = 1; $i < $n; $i++) {
        $cp = (int)($decks[$i - 1]['copy_count'] ?? 0);
        $cq = (int)($decks[$i]['copy_count'] ?? 0);
        if ($cp < $cq) return false;
        if ($cp === $cq && (int)($decks[$i - 1]['updated_at'] ?? 0) < (int)($decks[$i]['updated_at'] ?? 0)) return false;
    }
    return true;
}

/** §11.4 #13 的排序规则：updated_at 降序 */
function sortedByNew(array $decks): bool
{
    $n = count($decks);
    for ($i = 1; $i < $n; $i++) {
        if ((int)($decks[$i - 1]['updated_at'] ?? 0) < (int)($decks[$i]['updated_at'] ?? 0)) return false;
    }
    return true;
}

function rrmdir(string $dir): void
{
    if (!is_dir($dir)) return;
    foreach (scandir($dir) ?: [] as $f) {
        if ($f === '.' || $f === '..') continue;
        $p = $dir . '/' . $f;
        if (is_dir($p)) rrmdir($p); else @unlink($p);
    }
    @rmdir($dir);
}

function putJson(string $path, array $data): void
{
    $d = dirname($path);
    if (!is_dir($d)) @mkdir($d, 0777, true);
    @file_put_contents($path, (string)json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
}

/** `mysql:host=x;dbname=y;charset=z` → 把 dbname 换成测试库（其它段原样保留） */
function dsn_for_test_db(string $base): string
{
    $d = (string)preg_replace('/;?dbname=[^;]*/i', '', $base);
    $d = str_replace(':;', ':', $d);
    $d = rtrim($d, ';');
    if (preg_match('/^([A-Za-z]+):(.*)$/s', $d, $m)) {
        return $m[1] . ':dbname=' . CC_DB . ';' . ltrim($m[2], ';');
    }
    return $d . ';dbname=' . CC_DB;
}

function dsn_dbname(string $dsn): string
{
    return preg_match('/dbname=([^;]*)/i', $dsn, $m) ? $m[1] : '';
}

/** 打印用：DSN 里不该有密码，但万一有人写成 `password=` 也要挡住（终端会被截图、会被贴进 issue） */
function mask_dsn(string $dsn): string
{
    return (string)preg_replace('/(password|pass)=([^;]*)/i', '$1=***', $dsn);
}

/* ============================================================================================
 * 四、环境准备（库表探测 → 不对就 exit 2，绝不自己建库建表）
 * ==========================================================================================*/

$tmp = rtrim(sys_get_temp_dir(), '/\\') . '/lycee_cc_' . bin2hex(random_bytes(4));
if (!is_dir($tmp) && !@mkdir($tmp, 0777, true)) {
    fwrite(STDERR, "无法创建临时目录：$tmp\n");
    exit(2);
}

$dsn  = dsn_for_test_db(cfg_mysql_dsn());
$user = cfg_mysql_user();
if ($user === '') $user = 'root';
$pass = cfg_mysql_pass();

if (stripos($dsn, 'mysql:') !== 0) {
    fwrite(STDERR, "DSN 必须以 mysql: 开头，当前是：" . mask_dsn($dsn) . "\n");
    rrmdir($tmp);
    exit(2);
}

// 铁闸：只认测试库。这一步防的是「某人 export 了生产 DSN 顺手跑一下验收」——
// 下一条语句就是 TRUNCATE，宁可在这炸掉。
if (dsn_dbname($dsn) !== CC_DB) {
    fwrite(STDERR, '拒绝执行：DSN 指向的库是「' . dsn_dbname($dsn) . "」，本脚本只允许操作 " . CC_DB . "。\n");
    rrmdir($tmp);
    exit(2);
}

fwrite(STDOUT, "Lycee 存储层等价验收（JsonFileStore ⇄ MysqlStore）\n");
fwrite(STDOUT, '时间：' . date('Y-m-d H:i:s') . ' · PHP ' . PHP_VERSION . "\n");
fwrite(STDOUT, 'JSON 后端：' . $tmp . "（临时目录，不碰 server/store_data）\n");
fwrite(STDOUT, 'MySQL     ：' . mask_dsn($dsn) . ' · user=' . $user . ' · pass=' . ($pass === '' ? '（空）' : '***') . "\n");

try {
    $pdo = new PDO($dsn, $user, $pass, [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_EMULATE_PREPARES   => false,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_TIMEOUT            => 5,
    ]);
} catch (Throwable $ex) {
    fwrite(STDERR, '连不上 MySQL：' . $ex->getMessage() . "\n");
    fwrite(STDERR, '提示：先跑 php tools/install_mysql.php --db=' . CC_DB . "\n");
    rrmdir($tmp);
    exit(2);
}

foreach (['users', 'decks', 'sessions'] as $t) {
    try {
        $pdo->query('SELECT 1 FROM `' . $t . '` LIMIT 0');
    } catch (Throwable $ex) {
        fwrite(STDERR, '测试库 ' . CC_DB . " 的表 `$t` 不存在或不可读。\n");
        // 不自建库表：install 脚本是唯一真相，这里重复实现一套 DDL 必然分叉
        fwrite(STDERR, '提示：先跑 php tools/install_mysql.php --db=' . CC_DB . "\n");
        rrmdir($tmp);
        exit(2);
    }
}

// 开跑前清空：验收要的是「空库 + 我的夹具」这个确定性起点，残留数据会让计数断言假红
foreach (['users', 'decks', 'sessions'] as $t) $pdo->exec('TRUNCATE TABLE `' . $t . '`');

$js = new JsonFileStore($tmp);
try {
    $ms = new MysqlStore($dsn, $user, $pass);
} catch (Throwable $ex) {
    fwrite(STDERR, 'MysqlStore 构造失败：' . $ex->getMessage() . "\n");
    fwrite(STDERR, '提示：先跑 php tools/install_mysql.php --db=' . CC_DB . "\n");
    rrmdir($tmp);
    exit(2);
}

/* ============================================================================================
 * 五、A · createUser（§11.4 #1）
 * ==========================================================================================*/

sec('A · createUser：uid 形状 / 小写归一 / 中文昵称 / 落库字段（§11.4 #1）');

$P = both($js, $ms, fn(DataStore $s) => $s->createUser('Qa_Cc', 'hash-A', '测试甲·中文'));
$UJ = is_array($P['json']['v']) ? $P['json']['v'] : [];
$UM = is_array($P['mysql']['v']) ? $P['mysql']['v'] : [];
$uidJ = (string)($UJ['uid'] ?? '');
$uidM = (string)($UM['uid'] ?? '');

chk('createUser 两边都不抛错', disp($P['json']), disp($P['mysql']), noThrowBoth($P),
    '注册是入口；存储层抛异常时 api.php 只能回 500，前端 JSON.parse 会直接炸');

chk('uid 形如 U + 12 位基32（字符表剔 0/O/1/I）', $uidJ, $uidM,
    preg_match(RE_UID, $uidJ) === 1 && preg_match(RE_UID, $uidM) === 1,
    '§11.4#1；uid 同时是主键和文件名，形状不一致两个后端就互不兼容');

chk("username 已小写（'Qa_Cc' → 'qa_cc'）", $UJ['username'] ?? null, $UM['username'] ?? null,
    ($UJ['username'] ?? null) === 'qa_cc' && ($UM['username'] ?? null) === 'qa_cc',
    '§11.4#1；不归一小写，唯一性约束就成了摆设（大小写变体能注册两个号）');

chk('nick 中文往返不丢（utf8mb4 / JSON_UNESCAPED_UNICODE）', $UJ['nick'] ?? null, $UM['nick'] ?? null,
    ($UJ['nick'] ?? null) === '测试甲·中文' && ($UM['nick'] ?? null) === '测试甲·中文',
    '这个项目的昵称和卡组名都是中文，字节级往返错一位就是显示乱码');

chk('pass_hash 原样落库（存储层不做二次哈希）', $UJ['pass_hash'] ?? null, $UM['pass_hash'] ?? null,
    ($UJ['pass_hash'] ?? null) === 'hash-A' && ($UM['pass_hash'] ?? null) === 'hash-A',
    '哈希只由 api.php 做一次；存储层再加工一次就没法 password_verify 了');

$now = time();
$okJ = isset($UJ['created_at']) && abs((int)$UJ['created_at'] - $now) <= 5;
$okM = isset($UM['created_at']) && abs((int)$UM['created_at'] - $now) <= 5;
chk('created_at 接近 now（±5s 容差）', $UJ['created_at'] ?? null, $UM['created_at'] ?? null, $okJ && $okM,
    '两边都用 time()；秒级时间戳允许差 1~2 秒（不然后端一慢就假红），但不许差成 0 或 1970');

$R = both2($js, $ms, fn(DataStore $s) => $s->getUserById($uidJ), fn(DataStore $s) => $s->getUserById($uidM));
chk('getUserById 读回与 createUser 返回值字段级一致', userCore($R['json']['v']), userCore($R['mysql']['v']),
    userCore($R['json']['v']) === userCore($UJ) && userCore($R['mysql']['v']) === userCore($UM),
    '写进去的和读出来的必须是同一份（序列化往返不能丢字段）');

/* 另外两个账号（B/C）在后面当「别人」用：只在这里建一次，不作为断言主体 */
$PU = both($js, $ms, fn(DataStore $s) => $s->createUser('qa_dd', 'hash-B', '测试乙'));
$PU2 = both($js, $ms, fn(DataStore $s) => $s->createUser('qa_ee', 'hash-C', '测试丙'));
$uidBJ = (string)($PU['json']['v']['uid'] ?? '');
$uidBM = (string)($PU['mysql']['v']['uid'] ?? '');
$uidCJ = (string)($PU2['json']['v']['uid'] ?? '');
$uidCM = (string)($PU2['mysql']['v']['uid'] ?? '');
chk('同后端内连续注册的 uid 互不相同（随机源没被固定）',
    [$uidJ, $uidBJ, $uidCJ], [$uidM, $uidBM, $uidCM],
    noThrowBoth($PU) && noThrowBoth($PU2)
        && count(array_unique([$uidJ, $uidBJ, $uidCJ])) === 3
        && count(array_unique([$uidM, $uidBM, $uidCM])) === 3,
    'id 生成器用 random_int；如果哪天被改成「时间种子」或「自增」，并发注册就会撞主键');

/* ============================================================================================
 * 六、B · 用户名唯一性（§11.4 #2）
 * ==========================================================================================*/

sec('B · 用户名唯一性：同名 / 大小写变体 → USERNAME_TAKEN（§11.4 #2）');

$P = both($js, $ms, fn(DataStore $s) => $s->createUser('qa_cc', 'hash-X', '冒名者'));
chk('同名二次注册两边都抛异常', disp($P['json']), disp($P['mysql']), !noThrowBoth($P),
    '§11.4#2；文件后端靠抢建索引文件，MySQL 靠 UNIQUE 索引，两边都不能放行');

chk("异常消息 === 'USERNAME_TAKEN'（api.php 靠它回 409 中文提示）",
    $P['json']['e'] ? $P['json']['e']->getMessage() : null,
    $P['mysql']['e'] ? $P['mysql']['e']->getMessage() : null,
    ($P['json']['e'] instanceof RuntimeException) && ($P['mysql']['e'] instanceof RuntimeException)
        && $P['json']['e']->getMessage() === 'USERNAME_TAKEN'
        && $P['mysql']['e']->getMessage() === 'USERNAME_TAKEN',
    '消息是契约的一部分：api.php 按这段字符串决定回 409 还是 503');

$P = both($js, $ms, fn(DataStore $s) => $s->createUser('QA_CC', 'hash-Y', '大小写变体'));
chk("大小写变体 'QA_CC' 再注册也两边 USERNAME_TAKEN",
    $P['json']['e'] ? $P['json']['e']->getMessage() : $P['json']['v'],
    $P['mysql']['e'] ? $P['mysql']['e']->getMessage() : $P['mysql']['v'],
    ($P['json']['e'] ?? null) !== null && ($P['mysql']['e'] ?? null) !== null
        && $P['json']['e']->getMessage() === 'USERNAME_TAKEN'
        && $P['mysql']['e']->getMessage() === 'USERNAME_TAKEN',
    'MySQL 的 username 是 utf8mb4_unicode_ci（大小写不敏感），文件后端必须自己 strtolower —— 两边都得挡住');

$R = both2($js, $ms, fn(DataStore $s) => $s->getUserByName('qa_cc'), fn(DataStore $s) => $s->getUserByName('qa_cc'));
chk('注册失败后原账号没被覆盖（uid / nick 仍是第一次的）',
    userCore($R['json']['v']), userCore($R['mysql']['v']),
    ($R['json']['v']['uid'] ?? null) === $uidJ && ($R['mysql']['v']['uid'] ?? null) === $uidM
        && ($R['json']['v']['nick'] ?? null) === '测试甲·中文' && ($R['mysql']['v']['nick'] ?? null) === '测试甲·中文',
    '最恶心的失败是「注册报错了但账号被改了」—— 用户会以为被盗');

/* ============================================================================================
 * 七、C · getUserByName 大小写与非法名（§11.4 #3）
 * ==========================================================================================*/

sec('C · getUserByName：大小写不敏感 / 非法名返 null 不抛错（§11.4 #3）');

$R = both2($js, $ms, fn(DataStore $s) => $s->getUserByName('QA_CC'), fn(DataStore $s) => $s->getUserByName('QA_CC'));
chk("getUserByName('QA_CC') 命中同一个 uid",
    $R['json']['v']['uid'] ?? null, $R['mysql']['v']['uid'] ?? null,
    ($R['json']['v']['uid'] ?? null) === $uidJ && ($R['mysql']['v']['uid'] ?? null) === $uidM,
    '§11.4#3；登录时用户随手输入大写，不能因此「账号不存在」');

foreach ([['../x', '路径穿越串'], ['<script>', 'XSS 载荷'], ['ab', '长度 2（低于 3）'], ['', '空串']] as $case) {
    $bad = $case[0];
    $P = both($js, $ms, fn(DataStore $s) => $s->getUserByName($bad));
    chk("getUserByName('" . ($bad === '' ? '空串' : $bad) . "') → 两边 null 且不抛错", disp($P['json']), disp($P['mysql']), nullBoth($P),
        '§11.4#3；' . $case[1] . '—— 非法输入应该在格式白名单处就掉头，绝不能拼进路径或 SQL 再靠异常兜底');
}

// 长度 21（超上限）与 20（上限内但不存在）：一个必须 null，一个也必须 null，但都**不许抛**
$P = both($js, $ms, fn(DataStore $s) => $s->getUserByName(str_repeat('a', 21)));
chk('getUserByName(21 位超长名) → 两边 null 且不抛错', disp($P['json']), disp($P['mysql']), nullBoth($P),
    '§11.4#3 的「长度」边界：>20 走白名单拒绝，不该落到数据库上');

$P = both($js, $ms, fn(DataStore $s) => $s->getUserByName(str_repeat('b', 20)));
chk('getUserByName(20 位合法但不存在) → 两边 null 且不抛错', disp($P['json']), disp($P['mysql']), nullBoth($P),
    '合法格式查不到人是正常业务（不是异常），api.php 要按「用户名或密码错误」处理');

/* ============================================================================================
 * 八、D · getUserById 非法 uid（§11.4 #4）
 * ==========================================================================================*/

sec('D · getUserById：非法 uid 返 null 不抛错（§11.4 #4）');

foreach ([['../x', '路径穿越'], ['', '空串'], ['D' . str_repeat('2', 12), '前缀错（D 是卡组）'],
          ['U' . str_repeat('2', 11), '位数少一位'], ['U' . str_repeat('0', 12), '含非法字符 0']] as $case) {
    $bad = $case[0];
    $P = both($js, $ms, fn(DataStore $s) => $s->getUserById($bad));
    chk('getUserById(' . ($bad === '' ? '空串' : $bad) . ') → 两边 null 且不抛错', disp($P['json']), disp($P['mysql']), nullBoth($P),
        '§11.4#4；' . $case[1] . '—— uid 直接拼文件名，格式不卡住就是读任意文件');
}

$P = both($js, $ms, fn(DataStore $s) => $s->getUserById('U' . str_repeat('2', 12)));
chk('getUserById(形状合法但不存在) → 两边 null 且不抛错', disp($P['json']), disp($P['mysql']), nullBoth($P),
    '「查无此人」必须和「格式错误」一样安静，否则就是账号存在性探测接口');

/* ============================================================================================
 * 九、E · updateUser 只认 nick（§11.4 #5）
 * ==========================================================================================*/

sec('E · updateUser：只改 nick，username/pass_hash/uid 一律改不动（§11.4 #5）');

$patch = ['nick' => '改过的昵称', 'username' => 'hacker', 'pass_hash' => 'x', 'uid' => 'U' . str_repeat('3', 12)];
both2($js, $ms, fn(DataStore $s) => $s->updateUser($uidJ, $patch), fn(DataStore $s) => $s->updateUser($uidM, $patch));
$R = both2($js, $ms, fn(DataStore $s) => $s->getUserById($uidJ), fn(DataStore $s) => $s->getUserById($uidM));
$jU = $R['json']['v'] ?? [];
$mU = $R['mysql']['v'] ?? [];

chk('nick 改成功（两边读回都是新昵称）', $jU['nick'] ?? null, $mU['nick'] ?? null,
    ($jU['nick'] ?? null) === '改过的昵称' && ($mU['nick'] ?? null) === '改过的昵称',
    '白名单里唯一放行的字段，它必须真的能改');

chk('patch 里的 username 被忽略（仍是 qa_cc）', $jU['username'] ?? null, $mU['username'] ?? null,
    ($jU['username'] ?? null) === 'qa_cc' && ($mU['username'] ?? null) === 'qa_cc',
    '§11.4#5；能改用户名就等于能绕过唯一性与索引（文件后端的 users_idx 会立刻不一致）');

chk('patch 里的 pass_hash 被忽略（仍是 hash-A）', $jU['pass_hash'] ?? null, $mU['pass_hash'] ?? null,
    ($jU['pass_hash'] ?? null) === 'hash-A' && ($mU['pass_hash'] ?? null) === 'hash-A',
    '§11.4#5；这条一旦漏，改昵称的接口就成了「任意改密码」');

chk('patch 里的 uid 被忽略（仍是原 uid）', $jU['uid'] ?? null, $mU['uid'] ?? null,
    ($jU['uid'] ?? null) === $uidJ && ($mU['uid'] ?? null) === $uidM,
    '§11.4#5；uid 是外键（decks.owner_uid）指向的目标，改了就是断链');

$R = both($js, $ms, fn(DataStore $s) => $s->getUserByName('hacker'));
chk("被忽略的 username 没被写成新账号（getUserByName('hacker') 两边 null）",
    disp($R['json']), disp($R['mysql']), nullBoth($R),
    '文件后端如果先删索引再建，会留下一个「用户名指不到人」的僵尸索引');

$P = both($js, $ms, fn(DataStore $s) => $s->updateUser('../x', ['nick' => 'x']));
chk("updateUser 非法 uid 不抛错（静默无操作）", disp($P['json']), disp($P['mysql']), noThrowBoth($P),
    '§11.4#5 的镜像面：非法 id 一律「安静地什么也不做」，让 api.php 统一按 404 处理');

/* ============================================================================================
 * 十、F · 会话（§11.4 #6 / #8）
 * ==========================================================================================*/

sec('F · 会话：token 形状 / getSession / 伪造 / 幂等删除（§11.4 #6 #8）');

$S = both2($js, $ms, fn(DataStore $s) => $s->createSession($uidJ), fn(DataStore $s) => $s->createSession($uidM));
$tokJ = (string)($S['json']['v'] ?? '');
$tokM = (string)($S['mysql']['v'] ?? '');

chk('createSession 返回 64 位小写 hex', $tokJ, $tokM,
    preg_match(RE_TOKEN, $tokJ) === 1 && preg_match(RE_TOKEN, $tokM) === 1,
    '§11.4#6；token 同时是文件名（文件后端）和 CHAR(64) 主键（MySQL），形状不一致就互相搬不动');

$R = both2($js, $ms, fn(DataStore $s) => $s->getSession($tokJ), fn(DataStore $s) => $s->getSession($tokM));
chk('getSession 的 uid 与 createSession 入参一致',
    $R['json']['v']['uid'] ?? null, $R['mysql']['v']['uid'] ?? null,
    ($R['json']['v']['uid'] ?? null) === $uidJ && ($R['mysql']['v']['uid'] ?? null) === $uidM,
    '§11.4#6；会话就是把「你是谁」映射到 uid，这一步错了整套鉴权都错');

$expJ = (int)($R['json']['v']['expire'] ?? 0);
$expM = (int)($R['mysql']['v']['expire'] ?? 0);
$want = time() + SESSION_TTL;
chk('getSession 的 expire ≈ now + SESSION_TTL（±5s）', $expJ, $expM,
    abs($expJ - $want) <= 5 && abs($expM - $want) <= 5,
    '§11.4#6；30 天有效期是唯一兜底，两边算出来的秒数必须同一个口径');

$fake = str_repeat('9', 63) . 'a';
$P = both($js, $ms, fn(DataStore $s) => $s->getSession($fake));
chk('伪造 64 位 hex → 两边 null 且不抛错', disp($P['json']), disp($P['mysql']), nullBoth($P),
    '§11.4#6；伪造 token 是常态（浏览器残留、跨环境 cookie），必须只回 null');

foreach ([['../../etc/passwd', '路径穿越串'], ['ABC', '长度不足'], [strtoupper($tokJ), '大写 hex']] as $case) {
    $bad = $case[0];
    $P = both($js, $ms, fn(DataStore $s) => $s->getSession($bad));
    chk('getSession(' . $case[1] . ') → 两边 null 且不抛错',
        disp($P['json']), disp($P['mysql']), nullBoth($P),
        '§11.4#6；' . $case[1] . '—— token 校验的字符集必须和生成端完全一致（这里故意用大写去撞）');
}

$S2 = both2($js, $ms, fn(DataStore $s) => $s->createSession($uidJ), fn(DataStore $s) => $s->createSession($uidM));
$tokJ2 = (string)($S2['json']['v'] ?? '');
$tokM2 = (string)($S2['mysql']['v'] ?? '');
both2($js, $ms, fn(DataStore $s) => $s->deleteSession($tokJ2), fn(DataStore $s) => $s->deleteSession($tokM2));
$R = both2($js, $ms, fn(DataStore $s) => $s->getSession($tokJ2), fn(DataStore $s) => $s->getSession($tokM2));
chk('deleteSession 之后 getSession → 两边 null', disp($R['json']), disp($R['mysql']), nullBoth($R),
    '§11.4#6；登出必须真的失效，否则「我先退了」只是前端的自我安慰');

$P = both2($js, $ms, fn(DataStore $s) => $s->deleteSession($tokJ2), fn(DataStore $s) => $s->deleteSession($tokM2));
chk('重复 deleteSession 不抛错（幂等）', disp($P['json']), disp($P['mysql']), noThrowBoth($P),
    '§11.4#8；前端重复点登出、多标签页同时登出都会二次删除，这里抛错就是 500');

/* ============================================================================================
 * 十一、G · 会话过期（§11.4 #7）
 * ==========================================================================================*/

sec('G · 会话过期：expire 拨到过去 → 两边 null，且再查一次仍 null（§11.4 #7）');

$past = time() - 60;
// JSON 侧没有「改 expire」的接口，只能直接改夹具文件；MySQL 侧直接 UPDATE。
// 这不是作弊：过期的判定逻辑（<= time() → null）才是被测对象。
$sf = $tmp . '/sessions/' . $tokJ . '.json';
$raw = json_decode((string)@file_get_contents($sf), true);
if (is_array($raw)) { $raw['expire'] = $past; putJson($sf, $raw); }
$st = $pdo->prepare('UPDATE `sessions` SET `expire` = ? WHERE `token` = ?');
$st->execute([$past, $tokM]);

$R = both2($js, $ms, fn(DataStore $s) => $s->getSession($tokJ), fn(DataStore $s) => $s->getSession($tokM));
chk('过期会话 → 两边 null', disp($R['json']), disp($R['mysql']), nullBoth($R),
    '§11.4#7；过期是唯一的兜底防线（盗走的 token 最多活 30 天）');

$R = both2($js, $ms, fn(DataStore $s) => $s->getSession($tokJ), fn(DataStore $s) => $s->getSession($tokM));
chk('过期会话**再查一次**仍 null（清理动作不能影响判定）', disp($R['json']), disp($R['mysql']), nullBoth($R),
    '§11.4#7 特意强调的一点：MySQL 侧顺手 DELETE 了，但「null」不依赖 DELETE 成功；'
    . '文件后端 unlink 之后文件不存在也必须是 null，不能抛 warning 变异常');

/* ============================================================================================
 * 十二、H · createDeck（§11.4 #9）
 * ==========================================================================================*/

sec('H · createDeck：id 形状 / cards 保序 / 中文名 / 时间戳（§11.4 #9）');

$cardsA = ['CH-0002', 'CH-0001', 'CH-0002'];   // 带重复 + 非字典序：集合比较会假通过，必须逐字节比
$P = both2($js, $ms,
    fn(DataStore $s) => $s->createDeck(mkDeck($uidJ, '甲组一号', $cardsA)),
    fn(DataStore $s) => $s->createDeck(mkDeck($uidM, '甲组一号', $cardsA)));
$d1j = is_array($P['json']['v']) ? $P['json']['v'] : [];
$d1m = is_array($P['mysql']['v']) ? $P['mysql']['v'] : [];

chk('createDeck 两边都不抛错', disp($P['json']), disp($P['mysql']), noThrowBoth($P),
    '建卡组是卡组库的主入口');
chk('deck id 形如 D + 12 位基32', $d1j['id'] ?? null, $d1m['id'] ?? null,
    preg_match(RE_DECK, (string)($d1j['id'] ?? '')) === 1 && preg_match(RE_DECK, (string)($d1m['id'] ?? '')) === 1,
    '§11.4#9；id 也是文件名 / 主键，形状必须一致');
chk('cards 保序（含重复且非字典序）', $d1j['cards'] ?? null, $d1m['cards'] ?? null,
    ($d1j['cards'] ?? null) === $cardsA && ($d1m['cards'] ?? null) === $cardsA,
    '§11.4#9；卡组是**有序列表**（张数和顺序都有意义）。用 === 比数组，排序/去重/decode 掉顺序都会被抓出来');
chk('中文卡组名往返不丢', $d1j['name'] ?? null, $d1m['name'] ?? null,
    ($d1j['name'] ?? null) === '甲组一号' && ($d1m['name'] ?? null) === '甲组一号',
    'utf8mb4 与 JSON_UNESCAPED_UNICODE 两条路必须落到同一串字节');
chk('created_at 与 updated_at 都存在且相等（新建时同一时刻）', 
    [($d1j['created_at'] ?? null), ($d1j['updated_at'] ?? null)],
    [($d1m['created_at'] ?? null), ($d1m['updated_at'] ?? null)],
    (int)($d1j['created_at'] ?? 0) > 0 && ($d1j['created_at'] ?? null) === ($d1j['updated_at'] ?? null)
        && (int)($d1m['created_at'] ?? 0) > 0 && ($d1m['created_at'] ?? null) === ($d1m['updated_at'] ?? null),
    '§11.4#9；排序全靠 updated_at，新建时它必须等于 created_at');

$R = both2($js, $ms, fn(DataStore $s) => $s->getDeck((string)($d1j['id'] ?? '')), fn(DataStore $s) => $s->getDeck((string)($d1m['id'] ?? '')));
chk('getDeck 读回与 createDeck 返回值等价（归一化后全等）',
    deckCore($R['json']['v']), deckCore($R['mysql']['v']),
    deckCore($R['json']['v']) === deckCore($d1j) && deckCore($R['mysql']['v']) === deckCore($d1m),
    '写进去的必须原样读出来（cards 是 JSON 列，最容易在这里被「重新序列化」改变形状）');

/* 剩下的卡组在这里一次建好（后面 list/count 断言直接用）。
 * 刻意用 sleep(1) 把 updated_at 错开：PHP 7.4 的 usort 不稳定，两边并列时的顺序本来就允许不同，
 * 制造并列再去比顺序就是自找假红。
 *
 * $ID：逻辑名 → 该后端真实 id。id 每次随机，跨后端必然不同，所以所有「顺序」断言都比逻辑名序列。 */
$ID = ['json' => [], 'mysql' => []];
$ID['json'][(string)($d1j['id'] ?? '')] = 'd1';
$ID['mysql'][(string)($d1m['id'] ?? '')] = 'd1';

/** 建一个卡组并把它的 id 登记进逻辑名表。$own = 'A'|'B'|'C' */
$mk = function (string $key, string $own, string $name, array $cards, string $vis) use ($js, $ms, &$ID, $uidJ, $uidM, $uidBJ, $uidBM, $uidCJ, $uidCM): array {
    $oj = ['A' => $uidJ, 'B' => $uidBJ, 'C' => $uidCJ][$own];
    $om = ['A' => $uidM, 'B' => $uidBM, 'C' => $uidCM][$own];
    $P = both2($js, $ms,
        fn(DataStore $s) => $s->createDeck(mkDeck($oj, $name, $cards, $vis)),
        fn(DataStore $s) => $s->createDeck(mkDeck($om, $name, $cards, $vis)));
    $ID['json'][(string)($P['json']['v']['id'] ?? '')] = $key;
    $ID['mysql'][(string)($P['mysql']['v']['id'] ?? '')] = $key;
    return ['json' => $P['json']['v'], 'mysql' => $P['mysql']['v']];
};

sleep(1);
$d2 = $mk('d2', 'A', 'Upper Deck', ['CH-0010'], 'public');
sleep(1);
$d3 = $mk('d3', 'A', 'A%B组', ['CH-0011'], 'public');
sleep(1);
$d4 = $mk('d4', 'A', 'A_B组', ['CH-0012'], 'public');
sleep(1);
$e1 = $mk('e1', 'B', '乙的公开组', ['CH-0013'], 'public');
$e2 = $mk('e2', 'B', '乙的私藏', ['CH-0014'], 'private');
$f1 = $mk('f1', 'C', '丙的组', ['CH-0015'], 'private');
$td = $mk('td', 'B', '待改的组', ['CH-0016'], 'private');

/* 缺省字段探测：故意**不传** visibility / forked_from / copy_count。
 * 这是允许的差异：MySQL 有列默认值（'private' / NULL / 0），文件后端根本不写这些键，
 * 读回来是「键不存在」。api.php 永远显式传全字段，所以业务上不可达；
 * 但归一化之后两边必须等价 —— 否则哪天有人省了两个字段就会踩到后端相关行为。 */
$P = both2($js, $ms,
    fn(DataStore $s) => $s->createDeck(['owner_uid' => $uidCJ, 'name' => '丙的缺省组', 'cards' => ['CH-0017']]),
    fn(DataStore $s) => $s->createDeck(['owner_uid' => $uidCM, 'name' => '丙的缺省组', 'cards' => ['CH-0017']]));
$def = ['json' => $P['json']['v'], 'mysql' => $P['mysql']['v']];
$ID['json'][(string)($def['json']['id'] ?? '')] = 'def';
$ID['mysql'][(string)($def['mysql']['id'] ?? '')] = 'def';
$cj = deckCore($def['json']); $cm = deckCore($def['mysql']);
chk('createDeck 缺省 visibility/forked_from/copy_count（归一化后等价）',
    $cj, $cm,
    $cj !== null && $cm !== null && $cj['visibility'] === 'private' && $cm['visibility'] === 'private'
        && $cj['forked_from'] === null && $cm['forked_from'] === null
        && $cj['copy_count'] === 0 && $cm['copy_count'] === 0,
    '允许的差异：MySQL 用列默认值，文件后端不写键。归一化成「默认 private / null / 0」后必须一致');

/* cards 元素类型：允许的差异（见 deckCore 的注释），归一化后比 */
$P = both2($js, $ms,
    fn(DataStore $s) => $s->createDeck(mkDeck($uidCJ, '类型探测组', [123, 'CH-0002'])),
    fn(DataStore $s) => $s->createDeck(mkDeck($uidCM, '类型探测组', [123, 'CH-0002'])));
$ID['json'][(string)($P['json']['v']['id'] ?? '')] = 'typ';
$ID['mysql'][(string)($P['mysql']['v']['id'] ?? '')] = 'typ';
$tj = deckCore($P['json']['v']); $tm = deckCore($P['mysql']['v']);
chk('cards 混合数字/字符串：归一化成 str 后两边一致（@允许差异）',
    $tj['cards'] ?? null, $tm['cards'] ?? null,
    ($tj['cards'] ?? null) === ['123', 'CH-0002'] && ($tm['cards'] ?? null) === ['123', 'CH-0002'],
    '文件后端保留 PHP 类型（int 123），MySQL JSON 列 + strval 归一成 "123"。api.php 只传字符串卡号，业务不可达');

/* ============================================================================================
 * 十三、I · getDeck 非法 id（§11.4 #10）
 * ==========================================================================================*/

sec('I · getDeck：非法 id / 不存在 → 两边 null（§11.4 #10）');

foreach ([['D../x', '路径穿越串'], ['', '空串'], ['U' . str_repeat('2', 12), '前缀错（U 是用户）'],
          ['D' . str_repeat('2', 11), '位数少一位']] as $case) {
    $bad = $case[0];
    $P = both($js, $ms, fn(DataStore $s) => $s->getDeck($bad));
    chk('getDeck(' . ($bad === '' ? '空串' : $bad) . ') → 两边 null 且不抛错', disp($P['json']), disp($P['mysql']), nullBoth($P),
        '§11.4#10；' . $case[1] . '—— deck id 也直接拼路径，格式白名单是唯一防线');
}

$P = both($js, $ms, fn(DataStore $s) => $s->getDeck('D' . str_repeat('2', 12)));
chk('getDeck(形状合法但不存在) → 两边 null 且不抛错', disp($P['json']), disp($P['mysql']), nullBoth($P),
    '§11.4#10；api.php 靠 null 回 404「卡组不存在」，抛异常就变成 503 了');

/* ============================================================================================
 * 十四、J · listUserDecks / countUserDecks（§11.4 #13 #15）
 * ==========================================================================================*/

sec('J · listUserDecks：只含本人 + updated_at 降序；countUserDecks 只数本人（§11.4 #13 #15）');

$L = both2($js, $ms, fn(DataStore $s) => $s->listUserDecks($uidJ), fn(DataStore $s) => $s->listUserDecks($uidM));
$lj = is_array($L['json']['v']) ? $L['json']['v'] : [];
$lm = is_array($L['mysql']['v']) ? $L['mysql']['v'] : [];

$onlyMine = function (array $decks, string $uid): bool {
    foreach ($decks as $d) if ((string)($d['owner_uid'] ?? '') !== $uid) return false;
    return true;
};
chk('只含本人卡组（没有别人的私藏/公开组长进来）', seqOf($lj, $ID['json']), seqOf($lm, $ID['mysql']),
    count($lj) === 4 && count($lm) === 4 && $onlyMine($lj, $uidJ) && $onlyMine($lm, $uidM),
    '§11.4#13；「我的卡组」里混进别人的组既是越权也是隐私泄露（B 的 3 个、C 的 3 个都不能出现）');

$want = ['d4', 'd3', 'd2', 'd1'];
chk('按 updated_at 降序，且两边顺序完全相同（时间戳已错开，无并列）',
    seqOf($lj, $ID['json']), seqOf($lm, $ID['mysql']),
    seqOf($lj, $ID['json']) === $want && seqOf($lm, $ID['mysql']) === $want
        && sortedByNew($lj) && sortedByNew($lm),
    '§11.4#13；降序而不是升序，且新建顺序必须倒过来（这一条最容易被写反）');

$C = both2($js, $ms, fn(DataStore $s) => $s->countUserDecks($uidJ), fn(DataStore $s) => $s->countUserDecks($uidM));
chk('countUserDecks(A) = 4（A 有 4 个组）', $C['json']['v'], $C['mysql']['v'],
    $C['json']['v'] === 4 && $C['mysql']['v'] === 4,
    '§11.4#15；api.php 用它挡 DECK_MAX_PER_USER=60，数错了就能刷穿公开库');

$C2 = both2($js, $ms, fn(DataStore $s) => $s->countUserDecks('U' . str_repeat('4', 12)),
    fn(DataStore $s) => $s->countUserDecks('U' . str_repeat('4', 12)));
chk('countUserDecks(形状合法但没卡组的 uid) = 0', $C2['json']['v'], $C2['mysql']['v'],
    $C2['json']['v'] === 0 && $C2['mysql']['v'] === 0,
    '§11.4#15；空集必须是 0 而不是 null/抛错（COUNT(*) 在 MySQL 里也返回 0，这正是要验的点）');

$CB = both2($js, $ms, fn(DataStore $s) => $s->countUserDecks($uidBJ),
    fn(DataStore $s) => $s->countUserDecks($uidBM));
chk('countUserDecks(B) = 3（B 有 3 个组，与 A 的互不串号）', $CB['json']['v'], $CB['mysql']['v'],
    $CB['json']['v'] === 3 && $CB['mysql']['v'] === 3,
    '§11.4#15；「只数本人」的反面证据：如果过滤条件漏了，这里会数出全部 10 个');

chk('listUserDecks 条数 == countUserDecks（同源同口径）', count($lj), count($lm),
    count($lj) === 4 && count($lm) === 4,
    '两个接口喂同一份数据，条数对不上就是「列表里少了个组但配额已经用掉了」这种鬼故事');

$P = both($js, $ms, fn(DataStore $s) => $s->listUserDecks('../x'));
chk('listUserDecks 非法 uid → 两边空数组且不抛错',
    $P['json']['e'] ?? $P['json']['v'], $P['mysql']['e'] ?? $P['mysql']['v'],
    noThrowBoth($P) && $P['json']['v'] === [] && $P['mysql']['v'] === [],
    '非法 uid 一律「空集 + 不抛」，和 getUserById 的 null 是同一套纪律');

/* ============================================================================================
 * 十五、K · incrementCopyCount（§11.4 #15）
 * ==========================================================================================*/

sec('K · incrementCopyCount：连加 3 次 = 3（§11.4 #15）');

$id2j = (string)($d2['json']['id'] ?? '');
$id2m = (string)($d2['mysql']['id'] ?? '');
$incOk = true;
for ($i = 0; $i < 3; $i++) {
    $P = both2($js, $ms, fn(DataStore $s) => $s->incrementCopyCount($id2j), fn(DataStore $s) => $s->incrementCopyCount($id2m));
    if (!noThrowBoth($P)) $incOk = false;
}
$R = both2($js, $ms, fn(DataStore $s) => $s->getDeck($id2j), fn(DataStore $s) => $s->getDeck($id2m));
chk('连加 3 次后读回 copy_count = 3（两边）', $R['json']['v']['copy_count'] ?? null, $R['mysql']['v']['copy_count'] ?? null,
    $incOk && ($R['json']['v']['copy_count'] ?? null) === 3 && ($R['mysql']['v']['copy_count'] ?? null) === 3,
    '§11.4#15；幂等计数是公开库热度的地基（MySQL 侧必须是 copy_count = copy_count + 1，不能读改写）');

chk('incrementCopyCount 不改 updated_at（热度不等于「刚更新」）', $R['json']['v']['updated_at'] ?? null,
    $R['mysql']['v']['updated_at'] ?? null,
    ($R['json']['v']['updated_at'] ?? null) === ($d2['json']['updated_at'] ?? null)
        && ($R['mysql']['v']['updated_at'] ?? null) === ($d2['mysql']['updated_at'] ?? null),
    '两边都不刷 updated_at；刷了会让「复制一下」直接把旧组顶到列表最前面');

$P = both($js, $ms, fn(DataStore $s) => $s->incrementCopyCount('D' . str_repeat('2', 12)));
chk('incrementCopyCount(不存在的 id) 不抛错', disp($P['json']), disp($P['mysql']), noThrowBoth($P),
    '复制竞态（源组刚被删）是真实存在的，这里抛错会让复制整体 500');

/* ============================================================================================
 * 十六、L · listPublicDecks（§11.4 #14）
 * ==========================================================================================*/

sec('L · listPublicDecks：只含 public / 热度排序 / limit / q 的边界（§11.4 #14）');

$A = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(60));
$aj = is_array($A['json']['v']) ? $A['json']['v'] : [];
$am = is_array($A['mysql']['v']) ? $A['mysql']['v'] : [];

$onlyPub = function (array $decks): bool {
    foreach ($decks as $d) if ((string)($d['visibility'] ?? '') !== 'public') return false;
    return true;
};
chk('只含 public（4 个公开组，私有组一个都不许出现）', seqOf($aj, $ID['json']), seqOf($am, $ID['mysql']),
    count($aj) === 4 && count($am) === 4 && $onlyPub($aj) && $onlyPub($am),
    '§11.4#14；公开库是任何访客都能看的，混进私有组就是内容泄露（d1/e2/f1/td/def/typ 都不许出现）');

chk('排序：copy_count 降序，同分再按 updated_at 降序（两边逻辑序相同）',
    seqOf($aj, $ID['json']), seqOf($am, $ID['mysql']),
    seqOf($aj, $ID['json']) === seqOf($am, $ID['mysql'])
        && sortedByHot($aj) && sortedByHot($am)
        && (seqOf($aj, $ID['json'])[0] ?? '') === 'd2',
    '§11.4#14；复制过 3 次的组必须排第一。时间戳已用 sleep 错开，所以这里可以直接比逻辑序');

$A2 = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(2));
chk('limit 生效：limit=2 → 两边各 2 条', count($A2['json']['v'] ?? []), count($A2['mysql']['v'] ?? []),
    count($A2['json']['v'] ?? []) === 2 && count($A2['mysql']['v'] ?? []) === 2,
    '§11.4#14；limit 不生效会让 browse 一次吐几百个组，前端卡死');

chk('limit=2 的分页结果 == 全量的前 2 条（两边都是）',
    seqOf($A2['json']['v'] ?? [], $ID['json']), seqOf($A2['mysql']['v'] ?? [], $ID['mysql']),
    seqOf($A2['json']['v'] ?? [], $ID['json']) === array_slice(seqOf($aj, $ID['json']), 0, 2)
        && seqOf($A2['mysql']['v'] ?? [], $ID['mysql']) === array_slice(seqOf($am, $ID['mysql']), 0, 2),
    'limit 必须是「截断」而不是「另一套排序」，否则翻页会出现重复/漏项');

$A0 = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(0));
chk('limit=0 两边都按 max(1) 处理（各 1 条）',
    count($A0['json']['v'] ?? []), count($A0['mysql']['v'] ?? []),
    count($A0['json']['v'] ?? []) === 1 && count($A0['mysql']['v'] ?? []) === 1,
    '两个实现都用 max(1, limit)；这条是「随手传 0 不能变成空列表」的一致性证据');

$Q1 = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(60, 'upper'));
$Q2 = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(60, 'UPPER'));
chk("q 大小写不敏感子串：'upper' 与 'UPPER' 都命中 'Upper Deck'",
    names($Q1['json']['v'] ?? []), names($Q1['mysql']['v'] ?? []),
    names($Q1['json']['v'] ?? []) === ['Upper Deck'] && names($Q1['mysql']['v'] ?? []) === ['Upper Deck']
        && names($Q2['json']['v'] ?? []) === ['Upper Deck'] && names($Q2['mysql']['v'] ?? []) === ['Upper Deck'],
    '§11.4#14；文件后端靠 mb_strtolower、MySQL 靠 utf8mb4_unicode_ci，两条路必须同结论');

$Q3 = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(60, '公开'));
chk("q 中文子串命中（'公开' → '乙的公开组'）", names($Q3['json']['v'] ?? []), names($Q3['mysql']['v'] ?? []),
    names($Q3['json']['v'] ?? []) === ['乙的公开组'] && names($Q3['mysql']['v'] ?? []) === ['乙的公开组'],
    '§11.4#14；中文搜索走的是同样的 LIKE / mb_strpos，mb_* 缺失或 collation 用错这里就空手');

$Q4 = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(60, '%'));
chk("q='%' 只匹配名字里真含百分号的（不是通配符）", names($Q4['json']['v'] ?? []), names($Q4['mysql']['v'] ?? []),
    names($Q4['json']['v'] ?? []) === ['A%B组'] && names($Q4['mysql']['v'] ?? []) === ['A%B组'],
    '§11.4#14；MySQL 侧不转义 % 就会返回全部 4 条 —— 搜索功能直接失效');

$Q5 = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(60, '_'));
chk("q='_' 只匹配名字里真含下划线的（不是「任意单字符」）", names($Q5['json']['v'] ?? []), names($Q5['mysql']['v'] ?? []),
    names($Q5['json']['v'] ?? []) === ['A_B组'] && names($Q5['mysql']['v'] ?? []) === ['A_B组'],
    '§11.4#14；LIKE 的 _ 是单字符通配，不转义就会「搜什么都命中」；文件后端用 mb_strpos 天然没这问题');

$Q6 = both($js, $ms, fn(DataStore $s) => $s->listPublicDecks(60, '不存在的东西zzz'));
chk('q 无命中 → 两边空数组且不抛错', $Q6['json']['v'] ?? null, $Q6['mysql']['v'] ?? null,
    noThrowBoth($Q6) && ($Q6['json']['v'] ?? null) === [] && ($Q6['mysql']['v'] ?? null) === [],
    '空结果是正常业务，不能是 null（前端 decks.map 会炸）');

/* ============================================================================================
 * 十七、M · updateDeck（§11.4 #11）
 * ==========================================================================================*/

sec('M · updateDeck：能改 name/cards/visibility，改不动 owner_uid/id/copy_count（§11.4 #11）');

$tdJ = (string)($td['json']['id'] ?? '');
$tdM = (string)($td['mysql']['id'] ?? '');
$beforeJ = $td['json'];
$beforeM = $td['mysql'];

sleep(1);   // 为了让「updated_at 必须前进」这条能严格断言（秒级时间戳同秒内不算前进）

$hijack = [
    'name'        => '改过的组名',
    'cards'       => ['CH-0020', 'CH-0021', 'CH-0020'],
    'visibility'  => 'public',
    'owner_uid'   => 'U' . str_repeat('5', 12),   // 越权尝试：想把组挂到别人名下
    'id'          => 'D' . str_repeat('5', 12),   // 越权尝试：想改主键
    'copy_count'  => 999,                          // 越权尝试：想自封热门
];
both2($js, $ms, fn(DataStore $s) => $s->updateDeck($tdJ, $hijack), fn(DataStore $s) => $s->updateDeck($tdM, $hijack));
$R = both2($js, $ms, fn(DataStore $s) => $s->getDeck($tdJ), fn(DataStore $s) => $s->getDeck($tdM));
$aj2 = $R['json']['v'] ?? [];
$am2 = $R['mysql']['v'] ?? [];

chk('name 与 cards 改成功（cards 仍保序）', [$aj2['name'] ?? null, $aj2['cards'] ?? null],
    [$am2['name'] ?? null, $am2['cards'] ?? null],
    ($aj2['name'] ?? null) === '改过的组名' && ($am2['name'] ?? null) === '改过的组名'
        && ($aj2['cards'] ?? null) === ['CH-0020', 'CH-0021', 'CH-0020']
        && ($am2['cards'] ?? null) === ['CH-0020', 'CH-0021', 'CH-0020'],
    '§11.4#11；改卡组后顺序还要在（JSON 列重新编码最容易在这里掉顺序）');

chk('visibility 改成 public 生效（两边）', $aj2['visibility'] ?? null, $am2['visibility'] ?? null,
    ($aj2['visibility'] ?? null) === 'public' && ($am2['visibility'] ?? null) === 'public',
    '§11.4#11；publish/unpublish 就是靠它');

chk('patch 里的 owner_uid 被忽略（越权迁移无效）', $aj2['owner_uid'] ?? null, $am2['owner_uid'] ?? null,
    ($aj2['owner_uid'] ?? null) === ($beforeJ['owner_uid'] ?? null)
        && ($am2['owner_uid'] ?? null) === ($beforeM['owner_uid'] ?? null),
    '§11.4#11；能改 owner_uid 就等于能把别人的组据为己有（或把自己的组甩锅给别人）');

chk('patch 里的 id 被忽略（主键没被改）', $aj2['id'] ?? null, $am2['id'] ?? null,
    ($aj2['id'] ?? null) === $tdJ && ($am2['id'] ?? null) === $tdM,
    '§11.4#11；id 是外链（forked_from 也指向它），改了整条血缘就断');

chk('patch 里的 copy_count 被忽略（仍是原值）', $aj2['copy_count'] ?? null, $am2['copy_count'] ?? null,
    ($aj2['copy_count'] ?? null) === ($beforeJ['copy_count'] ?? null)
        && ($am2['copy_count'] ?? null) === ($beforeM['copy_count'] ?? null),
    '§11.4#11；热度只能通过 incrementCopyCount 涨，否则谁都能自封第一');

chk('updated_at 前进（sleep 1s 后严格 >，两边都是）', $aj2['updated_at'] ?? null, $am2['updated_at'] ?? null,
    (int)($aj2['updated_at'] ?? 0) > (int)($beforeJ['updated_at'] ?? 0)
        && (int)($am2['updated_at'] ?? 0) > (int)($beforeM['updated_at'] ?? 0),
    '§11.4#11；不刷 updated_at 的话「改了但列表顺序没变」会变成后端差异；'
    . '注意两边都是 time() 秒级粒度，所以这里先 sleep(1) 再比，不给同秒的伪并列留口子');

chk('created_at 没被 update 触碰', $aj2['created_at'] ?? null, $am2['created_at'] ?? null,
    ($aj2['created_at'] ?? null) === ($beforeJ['created_at'] ?? null)
        && ($am2['created_at'] ?? null) === ($beforeM['created_at'] ?? null),
    '§11.4#11 只允许 updated_at 动；created_at 变了就是「新建时间被抹掉」');

$P = both($js, $ms, fn(DataStore $s) => $s->updateDeck('D' . str_repeat('2', 12), ['name' => '幽灵']));
chk('updateDeck(不存在的 id) 不抛错', disp($P['json']), disp($P['mysql']), noThrowBoth($P),
    '前端「保存」时组刚好在别的标签页被删，这时抛错只会让用户看到一个莫名其妙的 500');

/* ============================================================================================
 * 十八、N · deleteDeck（§11.4 #12）
 * ==========================================================================================*/

sec('N · deleteDeck：删完读不到，重复删不抛错（§11.4 #12）');

both2($js, $ms, fn(DataStore $s) => $s->deleteDeck($tdJ), fn(DataStore $s) => $s->deleteDeck($tdM));
$R = both2($js, $ms, fn(DataStore $s) => $s->getDeck($tdJ), fn(DataStore $s) => $s->getDeck($tdM));
chk('删除后 getDeck → 两边 null', disp($R['json']), disp($R['mysql']), nullBoth($R),
    '§11.4#12；删了还查得到等于「删除按钮没用」');

$P = both2($js, $ms, fn(DataStore $s) => $s->deleteDeck($tdJ), fn(DataStore $s) => $s->deleteDeck($tdM));
chk('重复 deleteDeck 不抛错（幂等）', disp($P['json']), disp($P['mysql']), noThrowBoth($P),
    '§11.4#12；连点两次删除、或列表页和详情节同时删，都会走到这里');

$C = both2($js, $ms, fn(DataStore $s) => $s->countUserDecks($beforeJ['owner_uid'] ?? ''),
    fn(DataStore $s) => $s->countUserDecks($beforeM['owner_uid'] ?? ''));
chk('删除后 countUserDecks 减 1（B 从 3 变 2，两边一致）', $C['json']['v'], $C['mysql']['v'],
    $C['json']['v'] === 2 && $C['mysql']['v'] === 2,
    '§11.4#12 的连带证据：删除必须同时从「配额计数」里消失，否则用户删了组还是建不了新组');

/* ============================================================================================
 * 十九、O · 回填幂等（§11.5 / §7）
 * ==========================================================================================*/

sec('O · 回填幂等：tools/backfill_to_mysql.php 连跑两遍，写入数一致、行数不翻倍');

$bf = rtrim(sys_get_temp_dir(), '/\\') . '/lycee_cc_bf_' . bin2hex(random_bytes(4));
@mkdir($bf, 0777, true);
foreach (['users', 'users_idx', 'decks', 'sessions'] as $s) @mkdir($bf . '/' . $s, 0777, true);

$bu1 = 'U' . '23456789ABC2';
$bu2 = 'U' . '23456789ABC3';
putJson($bf . '/users/' . $bu1 . '.json', ['uid' => $bu1, 'username' => 'bf_one', 'pass_hash' => 'h1', 'nick' => '回填甲', 'created_at' => time() - 100]);
putJson($bf . '/users/' . $bu2 . '.json', ['uid' => $bu2, 'username' => 'bf_two', 'pass_hash' => 'h2', 'nick' => '回填乙', 'created_at' => time() - 90]);
putJson($bf . '/users_idx/bf_one.txt', ['x']);      // 故意写错，覆盖成纯文本
@file_put_contents($bf . '/users_idx/bf_one.txt', $bu1);
@file_put_contents($bf . '/users_idx/bf_two.txt', $bu2);

$bd = [['D' . '23456789ABC4', '一', ['CH-0001', 'CH-0002', 'CH-0001']],
       ['D' . '23456789ABC5', '二', ['CH-0003']],
       ['D' . '23456789ABC6', '三', []]];
foreach ($bd as $i => $row) {
    putJson($bf . '/decks/' . $row[0] . '.json', [
        'id' => $row[0], 'owner_uid' => $i === 2 ? $bu2 : $bu1, 'name' => '回填组' . $row[1],
        'cards' => $row[2], 'visibility' => $i === 0 ? 'public' : 'private', 'forked_from' => null,
        'copy_count' => $i, 'created_at' => time() - 80 + $i, 'updated_at' => time() - 80 + $i,
    ]);
}
$bt1 = str_repeat('a', 64);
$bt2 = str_repeat('b', 64);
putJson($bf . '/sessions/' . $bt1 . '.json', ['token' => $bt1, 'uid' => $bu1, 'created_at' => time(), 'expire' => time() + 3600]);
putJson($bf . '/sessions/' . $bt2 . '.json', ['token' => $bt2, 'uid' => $bu2, 'created_at' => time(), 'expire' => time() + 3600]);

/** 跑一遍回填脚本，返回 [退出码, 输出行, 三处「写入 N」] */
function runBackfill(string $from): array
{
    $cmd = escapeshellarg(PHP_BINARY) . ' ' . escapeshellarg(__DIR__ . '/backfill_to_mysql.php')
         . ' --from=' . escapeshellarg($from) . ' --db=' . CC_DB;
    $out = [];
    $rc = 0;
    exec($cmd . ' 2>&1', $out, $rc);
    $w = [];
    foreach ($out as $ln) if (preg_match('/写入 (\d+)/u', $ln, $m)) $w[] = (int)$m[1];
    return [$rc, $out, $w];
}

function tblCounts(PDO $pdo): array
{
    $o = [];
    foreach (['users', 'decks', 'sessions'] as $t) $o[$t] = (int)$pdo->query('SELECT COUNT(*) FROM `' . $t . '`')->fetchColumn();
    return $o;
}

// 回填前先清空：不清的话「不翻倍」这条断言会被上一轮的残留数据污染
foreach (['users', 'decks', 'sessions'] as $t) $pdo->exec('TRUNCATE TABLE `' . $t . '`');

list($rc1, $out1, $w1) = runBackfill($bf);
$c1 = tblCounts($pdo);

chk('第 1 遍回填退出码 0', $rc1, '-', $rc1 === 0,
    '退出码非 0 说明有行写失败（backfill 会按「失败数 > 0」返回 1），必须当红处理');

chk('第 1 遍写入数 = 用户 2 / 卡组 3 / 会话 2', $w1, '-',
    $w1 === [2, 3, 2],
    '夹具就是 2 用户 + 3 卡组 + 2 会话（未过期），写入数对不上说明有行被静默跳过');

chk('第 1 遍之后三表行数 = 2/3/2', $c1, '-', $c1 === ['users' => 2, 'decks' => 3, 'sessions' => 2],
    '「写入 N」是脚本自述，行数才是事实；两者必须对得上');

list($rc2, $out2, $w2) = runBackfill($bf);
$c2 = tblCounts($pdo);

chk('第 2 遍回填退出码仍为 0（幂等，不因唯一键冲突整批失败）', $rc2, '-', $rc2 === 0,
    '§11.5；回填脚本一定会被跑第二遍（跑到一半被打断、或想再核一次）');

chk('两遍「写入数」完全一致', $w1, $w2, $w1 === $w2 && $w2 === [2, 3, 2],
    '§11.5；upsert 的语义是「第二遍做同样的功、改同样的行」，不是「第二遍什么都跳过」');

chk('第 2 遍之后行数不翻倍（仍 2/3/2）', $c1, $c2, $c2 === $c1 && $c2 === ['users' => 2, 'decks' => 3, 'sessions' => 2],
    '§11.5；ON DUPLICATE KEY UPDATE 若被写成 INSERT ... SELECT 或漏了唯一键，这里就会变成 4/6/4');

if ($VERBOSE) {
    fwrite(STDOUT, "     —— 第 1 遍回填输出 ——\n");
    foreach ($out1 as $ln) fwrite(STDOUT, '       ' . $ln . "\n");
}

$R = both2($js, $ms, fn(DataStore $s) => $s->getUserByName('bf_one'), fn(DataStore $s) => $s->getUserByName('bf_one'));
// 这里只验 MySQL 侧（JSON 侧是另一个临时目录，当然没有回填数据），所以用 null 占位保持判据形状
chk('回填出来的账号能被 MysqlStore 正常读到（回填格式与运行时一致）',
    '（json 侧为另一目录，不参与）', userCore($R['mysql']['v']),
    ($R['mysql']['v']['uid'] ?? null) === $bu1 && ($R['mysql']['v']['nick'] ?? null) === '回填甲',
    '回填最容易分叉的地方：文件里的字段名/类型与 hydrate 期望不一致，回填「成功」但读出来是空');
chk('回填出来的卡组 cards 保序且能被 getDeck 读到',
    '（json 侧为另一目录，不参与）', deckCore(call($ms, fn(DataStore $s) => $s->getDeck('D' . '23456789ABC4'))['v']),
    deckCore(call($ms, fn(DataStore $s) => $s->getDeck('D' . '23456789ABC4'))['v'])
        === deckCore(['id' => 'D' . '23456789ABC4', 'owner_uid' => $bu1, 'name' => '回填组一',
                      'cards' => ['CH-0001', 'CH-0002', 'CH-0001'], 'visibility' => 'public',
                      'forked_from' => null, 'copy_count' => 0]),
    'JSON 列里的顺序是最容易在「回填一次 + 读一次」之间被重排的东西');

/* ============================================================================================
 * 二十、清场与汇总
 * ==========================================================================================*/

foreach (['users', 'decks', 'sessions'] as $t) {
    try { $pdo->exec('TRUNCATE TABLE `' . $t . '`'); } catch (Throwable $ex) { /* 清场失败不该掩盖结论 */ }
}

if ($KEEP) {
    fwrite(STDOUT, "\n临时目录已保留：\n  JSON 夹具：" . $tmp . "\n  回填夹具：" . $bf . "\n");
} else {
    rrmdir($tmp);
    rrmdir($bf);
    fwrite(STDOUT, "\n已清场：TRUNCATE " . CC_DB . " 三张表，删除两个临时目录。\n");
}

$cost = microtime(true) - $t0;
fwrite(STDOUT, "\n══════════ 汇总 ══════════\n");

if (!$G['fail']) {
    fwrite(STDOUT, 'ALL PASS (' . $G['n'] . ' checks) · 耗时 ' . sprintf('%.1fs', $cost) . "\n");
    exit(0);
}

fwrite(STDOUT, count($G['fail']) . ' FAIL / ' . $G['n'] . " checks · 耗时 " . sprintf('%.1fs', $cost) . "\n");
fwrite(STDOUT, "\n失败清单（每条都能独立复现）：\n");
foreach ($G['fail'] as $f) {
    fwrite(STDOUT, '  ' . $f['id'] . ' ' . $f['title'] . "\n");
    fwrite(STDOUT, '     说明: ' . $f['why'] . "\n");
    fwrite(STDOUT, '     json : ' . fmt($f['j']) . "\n");
    fwrite(STDOUT, '     mysql: ' . fmt($f['m']) . "\n");
}
exit(1);
