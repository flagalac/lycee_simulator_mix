<?php
declare(strict_types=1);

/**
 * DataStore 两后端的**静态对等检查**（不需要 MySQL）。
 *
 * 与 tools/store_conformance.php 的分工：
 *   · store_conformance.php 是**行为**对撞（真连 MySQL 跑同一组调用，比返回值）——没有 MySQL 就 exit 2；
 *   · 本文件是**结构**对等（反射 + 源码正则），1 秒跑完，零依赖。
 * 两者不重叠：结构性分叉（少一个方法、签名不一致、ID 字符表不同）行为测试也能抓到，
 * 但要等到有人真的跑起 MySQL；而结构检查在 CI/本地随手就能跑。
 *
 * 覆盖：
 *   ① 两个类都完整实现 DataStore 的每个方法；
 *   ② public 方法集合与接口完全一致（多出来的也报 —— 多一个「只有文件后端有」的方法
 *      就是切换后端才会炸的定时炸弹）；
 *   ③ 逐方法签名对等（必填参数个数、总参数个数、参数名）；
 *   ④ ID 字符表对等：JsonFileStore::genId 的字符表 == MysqlStore 的 RE_UID/RE_DECK 字符表；
 *   ⑤ 用户名与 token 的形状约束两边一致；
 *   ⑥ 每个方法里出现的「字段名字符串」集合差异（仅报告，不算失败 —— 可能是 SQL 关键字）。
 *
 * 用法：php tools/store_parity_check.php [--verbose]
 * 退出码：0 一致 / 1 有 FAIL
 */

require_once __DIR__ . '/../server/store.php';

$VERBOSE = in_array('--verbose', array_slice($argv, 1), true)
    || in_array('-v', array_slice($argv, 1), true);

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
function fmt($v): string
{
    if (is_bool($v)) return $v ? 'true' : 'false';
    if ($v === null) return 'null';
    return is_scalar($v) ? (string)$v : json_encode($v, JSON_UNESCAPED_UNICODE);
}

$src = file_get_contents(__DIR__ . '/../server/store.php');
if (!is_string($src)) { fwrite(STDERR, "读不到 server/store.php\n"); exit(2); }

fwrite(STDOUT, "DataStore 静态对等检查（JsonFileStore ⇄ MysqlStore，不需要 MySQL）\n");
fwrite(STDOUT, '时间：' . date('Y-m-d H:i:s') . ' · PHP ' . PHP_VERSION . "\n");

/* ══ ① 接口完整性 ══ */
sec('① 接口完整性');

$iface = new ReflectionClass('DataStore');
$ifaceMethods = [];
foreach ($iface->getMethods() as $m) $ifaceMethods[$m->getName()] = $m;
ksort($ifaceMethods);
ok('DataStore 接口可反射', count($ifaceMethods) > 0, count($ifaceMethods) . ' 个方法');

$classes = ['JsonFileStore', 'MysqlStore'];
$allMethods = [];
foreach ($classes as $cname) {
    ok("$cname 类存在", class_exists($cname));
    if (!class_exists($cname)) continue;
    $rc = new ReflectionClass($cname);
    ok("$cname 实现了 DataStore", $rc->implementsInterface('DataStore'));

    $pub = [];
    foreach ($rc->getMethods(ReflectionMethod::IS_PUBLIC) as $m) $pub[$m->getName()] = $m;
    ksort($pub);
    $allMethods[$cname] = $pub;

    $missing = array_diff(array_keys($ifaceMethods), array_keys($pub));
    ok("$cname 不缺接口方法", count($missing) === 0, '缺：' . fmt(array_values($missing)));

    // 多出来的 public 方法（除 __construct）就是「只有这个后端有」的分叉
    $extra = array_values(array_diff(array_keys($pub), array_keys($ifaceMethods)));
    $extra = array_values(array_filter($extra, fn($x) => $x !== '__construct'));
    ok("$cname 没有接口之外的 public 方法", count($extra) === 0, '多出：' . fmt($extra));
}

/* ══ ② 方法集合对等 ══ */
sec('② 两个后端的方法集合对等');

if (count($allMethods) === 2) {
    $a = array_keys($allMethods['JsonFileStore']);
    $b = array_keys($allMethods['MysqlStore']);
    ok('两边 public 方法名完全一致', $a === $b,
        'json=' . count($a) . ' mysql=' . count($b)
        . ' 仅json=' . fmt(array_values(array_diff($a, $b)))
        . ' 仅mysql=' . fmt(array_values(array_diff($b, $a))));
}

/* ══ ③ 签名对等 ══ */
sec('③ 逐方法签名对等（必填参数个数 / 参数个数 / 参数名）');

if (count($allMethods) === 2) {
    $sig = function (ReflectionMethod $m): string {
        $ps = [];
        foreach ($m->getParameters() as $p) {
            $ps[] = ($p->isOptional() ? '?' : '') . $p->getName();
        }
        return $m->getNumberOfRequiredParameters() . '|' . $m->getNumberOfParameters() . '|' . implode(',', $ps);
    };
    $diff = [];
    foreach ($allMethods['JsonFileStore'] as $name => $m) {
        if ($name === '__construct') continue;
        $other = $allMethods['MysqlStore'][$name] ?? null;
        if ($other === null) continue;                 // 已在②报过
        if ($sig($m) !== $sig($other)) $diff[$name] = 'json=' . $sig($m) . ' mysql=' . $sig($other);
    }
    ok('所有方法的参数签名一致', count($diff) === 0, fmt($diff));
}

/* ══ ④ ID 字符表对等 ══ */
sec('④ ID 字符表对等（生成端与校验端必须同一套）');

// JsonFileStore::genId 里的字符表是局部变量，从源码里抠出来
$jsonCharset = null;
// ⚠️ 签名与 `{` 之间还有返回类型（`: string`），所以中间要允许任意非 `{` 字符
if (preg_match('/function genId\([^)]*\)[^{]*\{[^}]*?\$a\s*=\s*\'([^\']+)\'/', $src, $m)) {
    $jsonCharset = $m[1];
}
// MysqlStore 用类常量 RE_UID / RE_DECK 校验
$mysqlCharset = null;
if (preg_match("/RE_UID\s*=\s*'\/\^U\[([^\]]+)\]\{12\}\\\$\//", $src, $m)) {
    $mysqlCharset = $m[1];
}
ok('抠到了 JsonFileStore 的 ID 字符表', $jsonCharset !== null, fmt($jsonCharset));
ok('抠到了 MysqlStore 的 RE_UID 字符表', $mysqlCharset !== null, fmt($mysqlCharset));
ok('两个字符表完全一致（否则一边生成的 ID 另一边读不了）',
    $jsonCharset !== null && $mysqlCharset !== null && $jsonCharset === $mysqlCharset,
    'json=' . fmt($jsonCharset) . ' mysql=' . fmt($mysqlCharset));

// 字符表本身必须不含易混字符 0/O/1/I（贴纸抄号场景）
if ($jsonCharset !== null) {
    $bad = [];
    foreach (['0', 'O', '1', 'I', 'L'] as $c) if (strpos($jsonCharset, $c) !== false) $bad[] = $c;
    ok('ID 字符表剔除了易混字符 0/O/1/I/L', count($bad) === 0, '含：' . fmt($bad));
}

/* ══ ⑤ 用户名 / token 形状约束一致 ══ */
sec('⑤ 用户名 / token 形状约束');

$jsonUserRe = null;
// ⚠️ 源码里带分隔符：preg_match('/^[a-z0-9_-]{3,20}$/', ...)，所以要连 `/` 一起抠再剥掉
if (preg_match('#preg_match\(\\s*\'(/\^[^\']+\$/)\'#', $src, $mm)) $jsonUserRe = trim($mm[1], '/');
$mysqlUserRe = null;
if (preg_match("/RE_USERNAME\s*=\s*'\/([^\/]+)\/'/", $src, $m)) $mysqlUserRe = $m[1];
ok('抠到了 JsonFileStore 的用户名正则', $jsonUserRe !== null, fmt($jsonUserRe));
ok('抠到了 MysqlStore 的 RE_USERNAME', $mysqlUserRe !== null, fmt($mysqlUserRe));
ok('用户名正则两边一致', $jsonUserRe !== null && $mysqlUserRe !== null && $jsonUserRe === $mysqlUserRe,
    'json=' . fmt($jsonUserRe) . ' mysql=' . fmt($mysqlUserRe));

// token：文件后端用 bin2hex(random_bytes(32)) → 64 hex；MySQL 侧 RE_TOKEN 应同为 64 hex
$jsonTokenHex = strpos($src, 'bin2hex(random_bytes(32))') !== false;
$mysqlToken64 = (bool)preg_match('/RE_TOKEN\s*=\s*\'\/\^\[a-f0-9\]\{64\}\$\//', $src);
ok('session token 两边都是 64 位 hex', $jsonTokenHex && $mysqlToken64,
    'json用32字节hex=' . fmt($jsonTokenHex) . ' mysql要求64hex=' . fmt($mysqlToken64));

/* ══ ⑥ 字段名字面量差异（仅报告）══ */
sec('⑥ 每个方法里出现的「字段名候选字符串」差异（仅报告，不算失败）');

/** 从某个类的方法体里抠出形如 'owner_uid' 的字符串字面量 */
function fieldLits(string $src, string $class, string $method): array
{
    $start = strpos($src, 'class ' . $class);
    if ($start === false) return [];
    $pos = strpos($src, 'function ' . $method . '(', $start);
    if ($pos === false) return [];
    // 粗略取到下一个 "function " 之前
    $next = strpos($src, 'function ', $pos + 10);
    $body = substr($src, $pos, ($next === false ? strlen($src) : $next) - $pos);
    preg_match_all("/'([a-z][a-z0-9_]{2,24})'/", $body, $m);
    $out = [];
    foreach ($m[1] as $w) {
        // 去掉明显不是字段名的（正则片段、目录名、SQL 片段）
        if (preg_match('/^(json|php|users|decks|sessions|users_idx|lock|tmp|id|uid|now)$/', $w)) continue;
        $out[$w] = true;
    }
    return array_keys($out);
}

if (count($allMethods) === 2) {
    $reported = 0;
    foreach (array_keys($allMethods['JsonFileStore']) as $name) {
        if ($name === '__construct') continue;
        $j = fieldLits($src, 'JsonFileStore', $name);
        $m2 = fieldLits($src, 'MysqlStore', $name);
        $onlyJ = array_values(array_diff($j, $m2));
        $onlyM = array_values(array_diff($m2, $j));
        if ($onlyJ || $onlyM) {
            $reported++;
            if ($VERBOSE) {
                fwrite(STDOUT, "  · $name 仅json=" . fmt($onlyJ) . " 仅mysql=" . fmt($onlyM) . "\n");
            }
        }
    }
    fwrite(STDOUT, "  有字面量差异的方法数：$reported / " . (count($allMethods['JsonFileStore']) - 1) . "\n");
    fwrite(STDOUT, "  （差异本身不是错误：MySQL 侧会写 SQL 关键字与表名，文件侧会写目录名。\n"
        . "    加 --verbose 可逐条看；真正的语义等价仍由 store_conformance.php 在有 MySQL 时证明）\n");
}

fwrite(STDOUT, "\n通过 {$G['pass']} / 总数 {$G['n']}，失败 " . count($G['fail']) . "\n");
if ($G['fail']) {
    foreach ($G['fail'] as $f) fwrite(STDOUT, '  ✗ ' . $f . "\n");
    exit(1);
}
exit(0);
