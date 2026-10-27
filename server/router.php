<?php
/**
 * php -S 路由脚本 —— 静态文件层的唯一门禁。
 *
 * 为什么需要它：项目原来用 `php -S 127.0.0.1:8642 -t .` 启动，web root 就是整个仓库根，
 * 于是 server/rooms/*.json（双方手牌 + 座位 token）、.git/config、plan.md、tools/ 全成了
 * 可下载的静态文件。业务层（api.php 的 sanitize / hideCard）是干净的，但这种请求根本
 * 走不到业务逻辑 —— 前端再怎么藏都没用，只能在文件层堵。
 *
 * 启动方式（没有 -t，docroot 就是进程的当前工作目录，所以必须先 cd 到仓库根）：
 *   cd <repo> && php -S 127.0.0.1:8642 server/router.php
 *
 * 返回值语义（php -S 的约定，别搞反）：
 *   return false → 交回内置服务器按静态文件 / PHP 脚本处理
 *   return true  → 本脚本已经自己把响应写完了
 *
 * 策略是「前缀白名单」而不是「黑名单」：只放行 web/ 这棵子树和 server/api.php 一个入口。
 * 黑名单每补一个目录，都是下一次泄露的伏笔。
 */
declare(strict_types=1);

// 为什么用闭包而不是 function：php -S 在同一个进程里反复 include 本文件，
// 顶层 function 声明到第二次请求就会 "Cannot redeclare"，闭包变量重赋值则没事。

$deny = function (string $why): bool {
    http_response_code(403);
    header('Content-Type: text/plain; charset=utf-8');
    header('X-Content-Type-Options: nosniff');
    // 把命中哪条规则说出来，排查误伤时不用猜；这里不含任何仓库内部信息
    echo "403 Forbidden ({$why})\n";
    return true;
};

/**
 * 把请求路径规范化成「绝对、无 . / ..、无重复斜杠」的形态，再拿去做白名单比较。
 * 不先规范化就做前缀匹配，等于把 ../ 、// 、%2e%2e 这些绕过原样放过。
 */
$normalize = function (string $p): string {
    // 百分号编码要反复解到稳定为止：只解一次的话 %252e%252e 还剩 %2e%2e，
    // 我们这一侧看不出它是 ".."，但内置服务器在自己那侧会再解一次 —— 于是穿越复活。
    for ($i = 0; $i < 5; $i++) {
        $decoded = rawurldecode($p);
        if ($decoded === $p) {
            break;
        }
        $p = $decoded;
    }
    // Windows 内核同样把反斜杠当目录分隔符：/web/..\plan.md 若只按 / 切段，
    // 看起来还躺在 web/ 下，落到文件系统那层就跑到仓库根去了。
    $p = str_replace('\\', '/', $p);
    $segments = [];
    foreach (explode('/', $p) as $seg) {
        if ($seg === '' || $seg === '.') {
            continue;                 // 折叠 "//" 与 "/./"，让 //web/ 不会被当成白名单外
        }
        if ($seg === '..') {
            array_pop($segments);      // 弹到空数组也不会越出根，天然免疫 /../../..
            continue;
        }
        $segments[] = $seg;
    }
    return '/' . implode('/', $segments);
};

// 手工切 '#' '?'：parse_url 会把 //web/app.js 认成 protocol-relative URL
// （host=web、path=/app.js），双斜杠请求就被误判成白名单外了。
$requestUri = isset($_SERVER['REQUEST_URI']) ? (string) $_SERVER['REQUEST_URI'] : '';
$cut = strcspn($requestUri, "?#");
$rawPath = $cut === strlen($requestUri) ? $requestUri : substr($requestUri, 0, $cut);

// 控制字符 / NUL 交给文件系统会被静默截断（Windows 尤其明显），先掐掉
if ($rawPath === '' || $rawPath[0] !== '/' || preg_match('/[\x00-\x1f\x7f]/', $rawPath)) {
    return $deny('malformed path');
}

$path = $normalize($rawPath);
$lower = strtolower($path);

// 仓库根没有 index.html，直接放行只会拿到 404 或目录列表，指过去更明确
if ($path === '/') {
    header('Location: /web/', true, 302);
    return true;
}

// 大小写不敏感比较：NTFS 不区分大小写，严格小写匹配会让 /WEB/app.js 白白 403，
// 而放行 /WEB/ 依旧只可能命中 web/ 这棵子树本身，不会漏到别的地方去。
$isApi = ($lower === '/server/api.php');
$isWeb = ($lower === '/web' || strpos($lower, '/web/') === 0);
if (!$isApi && !$isWeb) {
    return $deny('outside allow-list');
}

// 纵深防御：即便 web/ 里将来多出一个 .env / .git，也不会跟着静态服务一起裸奔
foreach (explode('/', trim($path, '/')) as $seg) {
    if ($seg !== '' && $seg[0] === '.') {
        return $deny('dot segment');
    }
}

return false;   // 已确认落在白名单内，交回内置服务器按静态文件 / PHP 脚本处理
