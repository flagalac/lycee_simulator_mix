<?php
/**
 * 全局存储配置 —— docs/14 §2。
 *
 * 为什么单独一个 config.php：**业务代码（api.php / 前端）里不许出现任何后端细节**。
 * Phase 1 用 JSON 文件，Phase 2 换 MySQL，唯一要改的就是这里的两行；
 * 如果 dsN/账号密码散落在 api.php 里，迁移那天就得全仓库找。
 *
 * 注意 const 里可以直接用 __DIR__（编译期常量表达式），所以这份配置放哪都能自洽。
 */
declare(strict_types=1);

/** 存储后端：'json' = 零依赖文件实现（默认）｜ 'mysql' = PDO（Phase 2） */
const STORE_BACKEND = 'json';

/** JSON 后端的数据根目录。⚠️ 必须在 server/ 下：router.php 只白名单放行 /web/ 与 /server/api.php，
 *  任何 /server/store_data/... 都会被 403，与 rooms/ 同一层防线。 */
const STORE_DIR = __DIR__ . '/store_data';

/** 登录会话有效期（秒）。30 天：个人牌桌工具，不该天天逼人重登；过期字段是唯一兜底。 */
const SESSION_TTL = 2592000;

/**
 * 卡组容量上限。官方构筑规则是 60 张主卡组（Lycee Overture），这里放到 200 只为容纳
 * 「演练/自定义」场景，同时挡住「一次塞 10 万条卡号把 rooms 目录写爆」这类滥用。
 */
const DECK_MAX_CARDS = 200;

/** 单用户卡组数量上限：防止一个人刷公开库把 browse 列表挤满。 */
const DECK_MAX_PER_USER = 60;

/** Phase 2 才会用到；Phase 1 留空即可 */
const MYSQL_DSN  = 'mysql:host=127.0.0.1;dbname=lycee;charset=utf8mb4';
const MYSQL_USER = '';
const MYSQL_PASS = '';

/* ============================================================================
 * 取值函数（docs/14 §11.2）—— 运行时优先级：环境变量 > 上面的常量
 *
 * 为什么需要 env 这一层（不是「为了灵活」这种空话，是被部署方式逼出来的）：
 *  ① 8642 端口那个 php 服务器是**托管进程**，启动环境不由我们控制，改不了它的 env，
 *     所以它只能读常量（= 仓库默认 json 后端，零依赖照跑）；
 *  ② `php -S 127.0.0.1:8643` 是我们自己起的进程，`LYCEE_STORE_BACKEND=mysql php -S ...` 即可
 *     跑 MySQL 分支；所有 CLI 脚本（install / backfill / 等价验收）同理。
 *  这样「仓库默认配置」和「我这一台机器正在验 MySQL」两件事互不干扰，
 *  不会出现「为了测 MySQL 改了 config.php，忘了改回来，下次提交把生产带沟里」。
 *
 * 为什么不认第三个值：只允许 json / mysql。**绝不静默退回 json** ——
 * 拼错一个字母就悄悄跑回文件后端，会让人对着 MySQL 空表排查半天「为什么数据没进去」。
 * 与 Phase 1「选了 mysql 但没实现就明确报错」是同一条纪律。
 * ==========================================================================*/

/**
 * 读一个环境变量；未设置或空串都视为「没设置」（空串在 shell 里通常是 export X= 的误用，
 * 当成有值会把 DSN 变空串这种更难查的故障引入）。
 */
function cfg_env(string $name): ?string
{
    $v = getenv($name);
    if ($v === false || $v === '') return null;
    return $v;
}

/** 存储后端：env LYCEE_STORE_BACKEND > const STORE_BACKEND。只认 json / mysql。 */
function cfg_store_backend(): string
{
    $b = cfg_env('LYCEE_STORE_BACKEND');
    if ($b === null) $b = defined('STORE_BACKEND') ? STORE_BACKEND : 'json';
    $b = strtolower(trim($b));
    if ($b !== 'json' && $b !== 'mysql') {
        // 报错文案里带上「看到了什么」，但不打印任何账号/DSN（那是信息泄露，日志里也不行）
        throw new RuntimeException("未知的存储后端：'" . $b . "'（只允许 json / mysql）");
    }
    return $b;
}

/** MySQL DSN：env LYCEE_MYSQL_DSN > const MYSQL_DSN */
function cfg_mysql_dsn(): string
{
    $v = cfg_env('LYCEE_MYSQL_DSN');
    if ($v !== null) return $v;
    return defined('MYSQL_DSN') ? MYSQL_DSN : '';
}

/** MySQL 账号：env LYCEE_MYSQL_USER > const MYSQL_USER */
function cfg_mysql_user(): string
{
    $v = cfg_env('LYCEE_MYSQL_USER');
    if ($v !== null) return $v;
    return defined('MYSQL_USER') ? MYSQL_USER : '';
}

/** MySQL 密码：env LYCEE_MYSQL_PASS > const MYSQL_PASS（本机 root 是空密码，空串是合法值） */
function cfg_mysql_pass(): string
{
    $v = cfg_env('LYCEE_MYSQL_PASS');
    if ($v !== null) return $v;
    return defined('MYSQL_PASS') ? MYSQL_PASS : '';
}

/**
 * 是否允许请求体里的测试专用旁路字段（testAllowAutoSandbox / testNoTurnLimit）。
 *
 * 为什么需要这道闸门：这两个字段只给回归脚本造态用，生产前端永不传；但服务端若无条件放行，
 * 公网任意客户端只要在请求体附加 `testAllowAutoSandbox:1` 就能绕过 autoModeOpDeny() 总守门。
 *
 * 优先级：
 *  1) 环境变量 LYCEE_DISABLE_TEST_BYPASS=1 → 一律禁止（用于生产强制锁死或本地安全回归）
 *  2) 环境变量 LYCEE_ALLOW_TEST_BYPASS=1   → 显式放行（用于容器/非回环 CI 环境）
 *  3) 缺省（未设环境变量）→ 仅当满足全部三条才放行：
 *       a. 运行在 PHP 内置开发服或 CLI（PHP_SAPI === 'cli-server' || PHP_SAPI === 'cli'）
 *       b. 直连来源 IP 为本机回环（127.0.0.1 / ::1）
 *       c. 请求头未携带反向代理转发标记（HTTP_X_FORWARDED_FOR / HTTP_X_REAL_IP / HTTP_CF_CONNECTING_IP），
 *          防止 Nginx / Cloudflare 反代回环流量绕过判定。
 *  本机 8642 的 `php -S` 是托管进程、不能假设它带了 env，所以缺省必须零配置放行本机直连回归。
 */
function cfg_allow_test_bypass(): bool
{
    if (cfg_env('LYCEE_DISABLE_TEST_BYPASS') === '1') return false;
    if (cfg_env('LYCEE_ALLOW_TEST_BYPASS') === '1') return true;
    $sapi = PHP_SAPI;
    if ($sapi !== 'cli-server' && $sapi !== 'cli') return false;
    if ($sapi === 'cli') return true;
    $ip = (string)($_SERVER['REMOTE_ADDR'] ?? '');
    if ($ip !== '127.0.0.1' && $ip !== '::1') return false;
    foreach (['HTTP_X_FORWARDED_FOR', 'HTTP_X_REAL_IP', 'HTTP_CF_CONNECTING_IP'] as $hdr) {
        if (!empty($_SERVER[$hdr])) return false;
    }
    return true;
}
