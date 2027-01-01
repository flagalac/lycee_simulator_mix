# lycee.moetcg.club 生产部署 runbook

> 线上 = 宝塔 Docker 容器 `bt`（lnmp），宿主机 AWS EC2（`ssh aws-ec2`）。
> 本目录存档 nginx 配置与复现步骤；**以线上容器内文件为事实真源**，改配置先改线上再回同步这里。
> 本项目**无数据库**：房间 = `server/rooms/*.json` + flock，账号/卡组 = `server/store_data/*.json`（JsonFileStore 是默认生产后端），不要装 MySQL。

## 文件对照

| 仓库 | 服务器（容器内） | 说明 |
|---|---|---|
| `deploy/nginx/lycee.moetcg.club.conf` | `/www/server/panel/vhost/nginx/lycee.moetcg.club.conf` | 宝塔主 conf：80+443，`root = 项目根/web/`，无顶层 enable-php |
| `deploy/nginx/extension-whitelist.conf` | `/www/server/panel/vhost/nginx/extension/lycee.moetcg.club/whitelist.conf` | 部署白名单（门禁核心）。放 extension/ 是为了**面板重写主 conf 时不丢失** |

## 安全设计（复刻 `server/router.php` 门禁）

- 静态区 `root = 项目根/web/` + `try_files $uri $uri/ =404`：web/ 目录内只有前端文件与 cards.json，无敏感物、无 .php —— `/server/**`、`/data/**`、`/tools/**`、`/.git/**` 在该目录下不存在，等效 404
- 唯一 fastcgi：精确匹配 `= /server/api.php`，location 内把 root 重设为**项目根**（否则 `$document_root` 指不到 api.php）；PHP 7.4（`/tmp/php-cgi-74.sock`，项目铁律）
- 保护对象实测 404：`server/rooms/*.json`（手牌+座位 token）、`server/store_data/**`（bcrypt+会话）、`.git/config`、`data/`、`tools/`、`docs/`、`rule/`
- ⚠️ **宝塔面板「网站设置-PHP版本」必须保持关闭**：开了会重新生成带 `enable-php-85` 的主 conf，把 `/tools/*.php` 等暴露进执行面
- ⚠️ 入口必须 HTTPS：国内对本域名明文 HTTP 是连接层 reset（IP 直连 200、带该域名 Host 即断）

## 从零复现（新机器 / 重装）

```bash
# 0. 前置：宝塔 Docker 容器 bt（lnmp）已跑，PHP 7.4 已装，域名 A 记录指向服务器
#    宿主映射：/usr/local/bt-data/www -> /www/wwwroot；bt-data/ssl -> /www/server/panel/vhost/cert

# 1. 代码落位（宿主机执行；容器内看不到宿主 /tmp）
cd /usr/local/bt-data/www
git clone --depth 1 https://gitee.com/flagalac/lycee_simulator_mix.git lycee.moetcg.club
cd lycee.moetcg.club
mkdir -p server/rooms server/store_data        # 运行时写目录（被删会自愈，api.php/store.php 自动 mkdir）
printf 'open_basedir=/www/wwwroot/lycee.moetcg.club/:/tmp/\n' > .user.ini
chown -R www:www .                              # 宿主 uid 1000 = 容器内 www

# 2. nginx 配置落位（deploy/nginx/ 两份文件 → 容器内对应路径）
docker cp deploy/nginx/lycee.moetcg.club.conf bt:/www/server/panel/vhost/nginx/
docker exec bt mkdir -p /www/server/panel/vhost/nginx/extension/lycee.moetcg.club
docker cp deploy/nginx/extension-whitelist.conf bt:/www/server/panel/vhost/nginx/extension/lycee.moetcg.club/whitelist.conf
docker exec bt nginx -t && docker exec bt nginx -s reload

# 3. 证书（容器内 acme.sh，webroot HTTP-01；nginx 已放行 /.well-known/acme-challenge/）
docker exec bt sh -c 'curl -s https://get.acme.sh | sh'
docker exec bt sh -c '/root/.acme.sh/acme.sh --set-default-ca --server letsencrypt \
  && /root/.acme.sh/acme.sh --issue -d lycee.moetcg.club -w /www/wwwroot/lycee.moetcg.club --server letsencrypt'
docker exec bt sh -c 'mkdir -p /www/server/panel/vhost/cert/lycee.moetcg.club \
  && /root/.acme.sh/acme.sh --install-cert -d lycee.moetcg.club --ecc \
     --fullchain-file /www/server/panel/vhost/cert/lycee.moetcg.club/fullchain.pem \
     --key-file      /www/server/panel/vhost/cert/lycee.moetcg.club/privkey.pem \
     --reloadcmd "nginx -s reload"'
# 续期：容器内 crond 驱动 acme.sh 自动续 + reload（2027-03-02 下次到期）
```

## 日常更新（发新版本）

```bash
# 本地：提交并 push gitee（GitHub 镜像自动同步，有延迟）
# 服务器（宿主机 git clone 的目录随 bt-data/www 挂进容器）：
ssh aws-ec2
git -C /usr/local/bt-data/www/lycee.moetcg.club pull
# ⚠️ 浅克隆仓库 pull 前先 git fetch --unshallow（否则远端历史增长后 pull 失败）
#    纯前端改动（web/）无需重启；PHP 改动也无需 reload（fastcgi 每次冷执行）
```

## 验收清单（改配置 / 发版后跑一遍）

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://lycee.moetcg.club/            # 200
curl -s -o /dev/null -w "%{http_code}\n" https://lycee.moetcg.club/app.js      # 200
curl -s https://lycee.moetcg.club/server/api.php?act=list                      # {"ok":true,"rooms":[]}
for p in /server/rooms/ /server/store.php /server/store_data/ /data/cards.json \
         /tools/e2e_check.js /docs/README.md /rule/ /rule/lycee_verture_rule_text_all.txt \
         /.git/config /web/app.js; do
  printf "%-42s " "$p"; curl -s -o /dev/null -w "%{http_code}\n" "https://lycee.moetcg.club$p"
done
# 期望：/server/rooms/ 等全 404；/web/app.js = 301（→ /app.js）
# API 冒烟：act=create → join×2 → state → leave×2，随后删除 server/rooms/<id>.json 清测试房
```

## 已知注意事项

- **web/cards 本地兜底图（9728 张 jpg，917MB）未上传**：卡图降级链 CDN(webp，`www.moetcg.club/Public/lycee-img/`) → 本地 jpg（缺）→ SVG 卡背。CDN 挂了只剩卡背；要补传用多路并发 scp（本机单 SSH 仅 ~20KB/s）
- 测试/冒烟房间**必须清理**（删 `server/rooms/<id>.json`），否则污染线上房间列表
- e2e/ui_flow 测试脚本**绝不能对准生产跑**（自建自清测试房 + 会清理房间，污染线上）
