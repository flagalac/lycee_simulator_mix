@echo off
REM LYCEE simulator local server launcher.
REM
REM Comments here are ASCII-only on purpose: cmd.exe decodes this file with the
REM system ANSI codepage (GBK on zh-CN Windows), so mojibake would corrupt it.
REM
REM Why router.php is required: plain "php -S 127.0.0.1:8642 -t ." exposes the
REM whole repo as the web root -- server/rooms/*.json (both hands + seat tokens),
REM .git/config, plan.md and tools/ were all downloadable. The router allows
REM only /web/ and /server/api.php.
REM
REM No -t means the docroot is the current working directory, so cd to the repo
REM root first.

cd /d "%~dp0.."

echo docroot(cwd) : %CD%
echo LYCEE simulator -^> http://127.0.0.1:8642/web/
echo Ctrl+C to stop.

php -S 127.0.0.1:8642 server/router.php

echo.
echo Server stopped.
pause
