#!/usr/bin/env bash
# 本地开发服务器启动脚本。
#
# 关键点：必须带 server/router.php。老的 `php -S 127.0.0.1:8642 -t .` 把整个仓库当
# web root，server/rooms/*.json（双方手牌 + 座位 token）、.git/config、plan.md、
# tools/ 全都能直接下载；router.php 只放行 /web/ 与 /server/api.php。
#
# 不加 -t 时 docroot 就是进程的当前工作目录，所以必须先 cd 到仓库根再启动。
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

echo "docroot(cwd) : $(pwd)"
echo "LYCEE simulator: http://127.0.0.1:8642/web/"
echo "Ctrl+C to stop."

exec php -S 127.0.0.1:8642 server/router.php
