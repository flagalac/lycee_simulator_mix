<?php
/**
 * tools/install_mysql.php —— 建库建表（docs/14 §7 DDL + §11.5 工程细节）
 *
 * 用法：
 *   php tools/install_mysql.php                        # 幂等：建 lycee（已存在则跳过）
 *   php tools/install_mysql.php --db=lycee_test         # 测试库
 *   php tools/install_mysql.php --drop --db=lycee_test  # 先删库再建（**只认显式库名**）
 *   php tools/install_mysql.php --dsn=... --user=root --pass=
 *
 * 三条纪律：
 *  ① **默认绝不删数据**。`--drop` 必须与显式 `--db=名字` 同时出现；
 *     只给 `--drop` 而不给库名，脚本直接拒绝 —— 「我以为它只删测试库」这种事故一次就够。
 *  ② **幂等**：`CREATE DATABASE/TABLE IF NOT EXISTS`。重复跑不报错、不重建、不动已有数据；
 *     表已存在时还会顺手对比列名，结构漂移（旧库少列）会**明确提示**而不是假装成功。
 *  ③ 表名/库名只允许 [A-Za-z0-9_]，任何外部输入（argv）都要先过白名单再拼进 DDL ——
 *     标识符没法用占位符，这是唯一正确的做法。
 */
declare(strict_types=1);

require_once __DIR__ . '/../server/config.php';

/* ---------------- 命令行 ---------------- */

/** @return array<string,string|true> */
function parse_args(array $argv): array
{
    $opt = [];
    foreach (array_slice($argv, 1) as $a) {
        if (!preg_match('/^--([a-z][a-z0-9-]*)(?:=(.*))?$/s', $a, $m)) {
            fwrite(STDERR, "无法识别的参数：$a\n");
            fwrite(STDERR, "用法：php tools/install_mysql.php [--db=lycee] [--drop] [--dsn=] [--user=] [--pass=] [--prefix=]\n");
            exit(2);
        }
        $opt[$m[1]] = array_key_exists(2, $m) ? $m[2] : true;
    }
    return $opt;
}

function out(string $s = ''): void { echo $s, PHP_EOL; }
function bad(string $s): void     { fwrite(STDERR, $s . PHP_EOL); }

/**
 * 从 DSN 里摘掉 dbname 段：建库要连「服务器」而不是「某个库」，库还不存在时连它会直接失败。
 * 两种写法都要能处理：`mysql:host=x;dbname=y;charset=z` 与 `mysql:dbname=y;host=x`。
 */
function dsn_without_db(string $dsn): string
{
    $d = (string)preg_replace('/;?dbname=[^;]*/i', '', $dsn);
    $d = str_replace(':;', ':', $d);      // dbname 在首位时会留下 `mysql:;host=x`
    return rtrim($d, ';');
}

/** 把库名塞回 DSN（放在最前面，读起来顺；DSN 段顺序对 PDO 无影响） */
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

$dbExplicit = isset($opt['db']);
$db = $dbExplicit ? (string)$opt['db'] : 'lycee';

// 标识符白名单：库名要拼进 DDL，绝不能信任 argv
if (!preg_match('/^[A-Za-z0-9_]{1,64}$/', $db)) {
    bad("库名不合法：'$db'（只允许字母/数字/下划线，1-64 位）");
    exit(2);
}

// 表名前缀（store.php 的 MysqlStore 支持 $prefix，等价验收脚本可以借同一实例做隔离）。
// 默认空串 = 直接用 users/decks/sessions 三个表名。
$prefix = isset($opt['prefix']) ? (string)$opt['prefix'] : '';
if (!preg_match('/^[a-z0-9_]*$/', $prefix)) {
    bad("表名前缀不合法：'$prefix'（只允许小写字母/数字/下划线）");
    exit(2);
}

$dsn = isset($opt['dsn']) ? (string)$opt['dsn'] : cfg_mysql_dsn();
if (stripos($dsn, 'mysql:') !== 0) {
    bad("DSN 必须以 mysql: 开头，当前是：'$dsn'");
    exit(2);
}
// 账号：优先 --user，其次 env/常量，最后退回 root（本机 WAMP 的默认管理员；空账号连不上）
$user = isset($opt['user']) ? (string)$opt['user'] : cfg_mysql_user();
if ($user === '') $user = 'root';
$pass = isset($opt['pass']) ? (string)$opt['pass'] : cfg_mysql_pass();

/* ---------------- 连服务器（不带库名） ---------------- */

$serverDsn = dsn_without_db($dsn);
try {
    $pdo = new PDO($serverDsn, $user, $pass, [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_EMULATE_PREPARES   => false,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
} catch (PDOException $e) {
    bad('连不上 MySQL：' . $e->getMessage());
    bad('提示：本机实况是 127.0.0.1:3306 / MySQL 5.7 / root + 空密码；3307 是 MariaDB，不要用。');
    exit(1);
}

$ver = (string)$pdo->query('SELECT VERSION()')->fetchColumn();
out('MySQL 版本：' . $ver . '（连接串不含库名，' . $serverDsn . '）');

/* ---------------- 删库（危险动作，前置门槛） ---------------- */

if (isset($opt['drop'])) {
    // 「--drop 与库名必须同时出现」——这句话的落地方式就是：没有显式 --db 一律拒绝。
    // 因为 --db 的默认值是 lycee（生产库），只给 --drop 就等于「删生产」，绝不能让默认值替人做决定。
    if (!$dbExplicit) {
        bad('拒绝执行：--drop 必须同时显式指定库名，例如 --drop --db=lycee_test');
        bad('（--db 的默认值是生产库 lycee，用它当默认删除目标太危险）');
        exit(2);
    }
    out('');
    out('⚠️  即将 DROP DATABASE `' . $db . '`（连同其中所有表与数据）');
    try {
        $pdo->exec('DROP DATABASE IF EXISTS `' . $db . '`');
    } catch (PDOException $e) {
        bad('删库失败：' . $e->getMessage());
        exit(1);
    }
    out('已删除：`' . $db . '`');
}

/* ---------------- 建库 ---------------- */

$existed = false;
try {
    $st = $pdo->prepare('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?');
    $st->execute([$db]);
    $existed = (bool)$st->fetch();
} catch (PDOException $e) {
    bad('查询库是否存在失败：' . $e->getMessage());
    exit(1);
}

try {
    // utf8mb4 + unicode_ci：昵称/卡组名会是中文，排序与大小写不敏感匹配都靠它
    $pdo->exec('CREATE DATABASE IF NOT EXISTS `' . $db . '` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
} catch (PDOException $e) {
    bad('建库失败：' . $e->getMessage());
    exit(1);
}
out($existed ? '数据库：`' . $db . '` 已存在，复用（不改任何设置）' : '数据库：`' . $db . '` 已创建');

/* ---------------- 连目标库 ---------------- */

try {
    $db_ = new PDO(dsn_with_db($dsn, $db), $user, $pass, [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_EMULATE_PREPARES   => false,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
} catch (PDOException $e) {
    bad('连不上库 `' . $db . '`：' . $e->getMessage());
    exit(1);
}

/* ---------------- 表结构（docs/14 §7） ----------------
 *
 * §11.5 的三处工程细节，逐条都有理由：
 *  · uid / owner_uid / token 用 CHARACTER SET ascii COLLATE ascii_bin：
 *    这些是 base32 与 hex，只含 ASCII；ascii_bin 是**逐字节精确比较**，
 *    而 utf8mb4 的 _ci 会把 'UABC' 与 'uabc' 视为相等（主键/外键比较时是隐患），
 *    而且 CHAR(13) 在 utf8mb4 下占 52 字节，在 ascii 下只占 13 字节，索引更小更快。
 *  · cards 用 JSON 列：Phase 1 落盘本来就是 JSON 串，回填几乎是原样搬运；
 *    顺便还能被 MySQL 校验「必须是合法 JSON」，坏数据进不去。
 *  · 每表显式 ENGINE=InnoDB DEFAULT CHARSET=utf8mb4：不依赖服务器默认值（WAMP 默认可能是 latin1）。
 */

$tables = [];

$tables[$prefix . 'users'] = [
    'sql' => 'CREATE TABLE IF NOT EXISTS `' . $prefix . 'users` (
  `uid`        CHAR(13)     CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `username`   VARCHAR(64)  NOT NULL,
  `pass_hash`  VARCHAR(255) NOT NULL,
  `nick`       VARCHAR(24)  NOT NULL DEFAULT \'\',
  `created_at` INT          NOT NULL,
  PRIMARY KEY (`uid`),
  UNIQUE KEY `uniq_username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
    // pass_hash 必须 VARCHAR(255)：bcrypt 是 60 字符，但 PASSWORD_DEFAULT 将来可能变长（argon2 是 96+），
    // 给 255 是「换算法不用改表」的余量，不是浪费。
    'cols' => ['uid', 'username', 'pass_hash', 'nick', 'created_at'],
    'note' => '账号（username 唯一索引 = 并发注册的原子抢占点）',
];

$tables[$prefix . 'decks'] = [
    'sql' => 'CREATE TABLE IF NOT EXISTS `' . $prefix . 'decks` (
  `id`          CHAR(13)   CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `owner_uid`   CHAR(13)   CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `name`        VARCHAR(24) NOT NULL,
  `cards`       JSON       NOT NULL,
  `visibility`  ENUM(\'private\',\'public\') NOT NULL DEFAULT \'private\',
  `forked_from` CHAR(13)   CHARACTER SET ascii COLLATE ascii_bin NULL,
  `copy_count`  INT        NOT NULL DEFAULT 0,
  `created_at`  INT        NOT NULL,
  `updated_at`  INT        NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_owner` (`owner_uid`),
  KEY `idx_public` (`visibility`,`copy_count`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
    'cols' => ['id', 'owner_uid', 'name', 'cards', 'visibility', 'forked_from', 'copy_count', 'created_at', 'updated_at'],
    'note' => '卡组（cards 保序存 JSON；idx_public 服务公开库排序）',
];

$tables[$prefix . 'sessions'] = [
    'sql' => 'CREATE TABLE IF NOT EXISTS `' . $prefix . 'sessions` (
  `token`  CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `uid`    CHAR(13) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `expire` INT      NOT NULL,
  PRIMARY KEY (`token`),
  KEY `idx_uid` (`uid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
    'cols' => ['token', 'uid', 'expire'],
    'note' => '登录会话（token = 64 hex；过期判断在应用侧做，见 MysqlStore::getSession）',
];

$failed = 0;
out('');
foreach ($tables as $name => $def) {
    // 先看存在性 → 才能把「建了什么 / 跳过什么」说清楚（IF NOT EXISTS 自己不会告诉你结果）
    $st = $db_->prepare('SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?');
    $st->execute([$db, $name]);
    $before = (int)$st->fetch()['n'];

    try {
        $db_->exec($def['sql']);
    } catch (PDOException $e) {
        bad('建表失败 `' . $name . '`：' . $e->getMessage());
        $failed++;
        continue;
    }

    if ($before === 0) {
        out('表 `' . $name . '` 已创建　—　' . $def['note']);
        continue;
    }

    // 已存在：对比列名，结构漂移要**说出来**。
    // 静默「跳过」是运维事故的温床：表在、列少一个，脚本报成功，写入时才 500。
    $st = $db_->prepare('SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?');
    $st->execute([$db, $name]);
    $have = array_map(static function ($r) { return (string)$r['c']; }, $st->fetchAll());
    $miss = array_values(array_diff($def['cols'], $have));
    $extra = array_values(array_diff($have, $def['cols']));
    if ($miss || $extra) {
        out('表 `' . $name . '` 已存在，但结构与本脚本不一致：'
            . ($miss ? '缺列 [' . implode(',', $miss) . '] ' : '')
            . ($extra ? '多列 [' . implode(',', $extra) . ']' : ''));
        out('　　→ 如确认可以重置，请用：--drop --db=' . $db . '（会清空该库全部数据）');
    } else {
        out('表 `' . $name . '` 已存在，结构一致，跳过　—　' . $def['note']);
    }
}

/* ---------------- 收尾 ---------------- */

out('');
if ($failed > 0) {
    bad('有 ' . $failed . ' 张表建失败，请按上面的报错处理后重跑（本脚本幂等，重跑是安全的）');
    exit(1);
}

out('完成。切到 MySQL 后端（不改仓库默认配置，仓库里的 STORE_BACKEND 常量仍是 json）：');
out('  LYCEE_STORE_BACKEND=mysql');
out('  LYCEE_MYSQL_DSN="' . dsn_with_db($dsn, $db) . '"');
out('  LYCEE_MYSQL_USER=' . $user . '   # config.php 默认 MYSQL_USER 为空，不设 env 会连成匿名用户 → Access denied');
if ($pass !== '') out('  LYCEE_MYSQL_PASS=***   # 本机 root 是空密码，可省');
out('  然后：php -S 127.0.0.1:8643 server/router.php（PowerShell 用 $env:NAME="值" 的形式导出）');
