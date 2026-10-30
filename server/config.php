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
