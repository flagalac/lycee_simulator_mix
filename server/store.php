<?php
/**
 * 存储抽象层 —— docs/14 §2。
 *
 * 铁律：**账号 / 卡组 / 会话** 三种「持久用户资产」只经过 DataStore；
 * 对局状态（rooms/*.json + flock）**永远不进这一层** —— 它是临时态，6h 就被 GC 删了，
 * 把它塞进用户库只会让迁移那天爆炸面翻倍。
 *
 * Phase 1：JsonFileStore（纯 PHP 标准库，零扩展，与 `php -S` 血统一致）
 * Phase 2：MysqlStore（同一接口，DDL 见 docs/14 §7）—— 届时只改 config.php 的 STORE_BACKEND
 *
 * 并发模型：所有「读-改-写」都在 `<file>.lock` 上持 LOCK_EX 完成，写入走 tmp + rename 原子替换。
 * 为什么不直接用目标文件本身加锁：rename 之后旧句柄指向的是被换掉的 inode，
 * 第二个进程会锁到一个「已经没人写」的文件上，看起来加了锁其实没互斥。
 */
declare(strict_types=1);
require_once __DIR__ . '/config.php';

interface DataStore
{
    // ── 用户 ──
    public function createUser(string $username, string $passHash, string $nick): array;
    public function getUserByName(string $username): ?array;
    public function getUserById(string $uid): ?array;
    public function updateUser(string $uid, array $patch): void;

    // ── 卡组 ──
    public function createDeck(array $d): array;
    public function getDeck(string $id): ?array;
    public function updateDeck(string $id, array $patch): void;
    public function deleteDeck(string $id): void;
    public function listUserDecks(string $uid): array;
    public function listPublicDecks(int $limit = 60, string $q = ''): array;
    public function incrementCopyCount(string $id): void;
    public function countUserDecks(string $uid): int;

    // ── 会话 ──
    public function createSession(string $uid): string;
    public function getSession(string $token): ?array;
    public function deleteSession(string $token): void;
}

class JsonFileStore implements DataStore
{
    /** @var string */
    private $root;

    public function __construct(string $root)
    {
        $this->root = rtrim($root, '/\\');
        foreach (['users', 'users_idx', 'decks', 'sessions'] as $sub) {
            $d = $this->root . '/' . $sub;
            if (!is_dir($d)) @mkdir($d, 0777, true);
        }
    }

    /* ================= 基础设施 ================= */

    /** 随机 id：'U'/'D' + 12 位 base32。字符表剔掉 0/O/1/I，贴纸抄号不会认错。 */
    private function genId(string $prefix, string $dir): string
    {
        $a = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
        do {
            $s = '';
            for ($i = 0; $i < 12; $i++) $s .= $a[random_int(0, strlen($a) - 1)];
            $p = $this->root . '/' . $dir . '/' . $prefix . $s . '.json';
        } while (file_exists($p));
        return $prefix . $s;
    }

    private function readJson(string $path): ?array
    {
        if (!is_file($path)) return null;
        $raw = @file_get_contents($path);
        if ($raw === false || $raw === '') return null;
        $j = json_decode($raw, true);
        return is_array($j) ? $j : null;
    }

    /**
     * 原子写：先写同目录 tmp 再 rename。
     * 直接 file_put_contents 到目标文件的话，别的进程可能读到「写了一半」的 JSON（decode 失败 →
     * 表现为用户突然被登出、卡组消失），rename 在同一分区内是原子的，读侧永远看到完整版本。
     */
    private function writeJson(string $path, array $data): bool
    {
        $tmp = $path . '.tmp-' . bin2hex(random_bytes(4));
        $js = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if ($js === false) return false;
        if (@file_put_contents($tmp, $js) === false) return false;
        if (@rename($tmp, $path)) return true;
        // Windows 下 rename 覆盖已存在文件偶尔会失败（占用/权限），退一步删了再换；
        // 这一步存在毫秒级空窗，但只发生在真正 rename 失败时，比「整个写丢失」好。
        @unlink($path);
        $ok = @rename($tmp, $path);
        if (!$ok) @unlink($tmp);
        return $ok;
    }

    /** 在 `<file>.lock` 上持排他锁执行 $fn，$fn 返回数组即写回，返回 null 表示不改。 */
    private function mutate(string $path, callable $fn)
    {
        $lf = @fopen($path . '.lock', 'c');
        if ($lf === false) {                 // 拿不到锁文件：降级为无锁直写，宁可冒险也不让操作失败
            $cur = $this->readJson($path);
            $ret = $fn($cur);
            if (is_array($ret)) $this->writeJson($path, $ret);
            return $ret;
        }
        flock($lf, LOCK_EX);
        try {
            $cur = $this->readJson($path);
            $ret = $fn($cur);
            if (is_array($ret)) $this->writeJson($path, $ret);
            return $ret;
        } finally {
            flock($lf, LOCK_UN);
            fclose($lf);
        }
    }

    private function userPath(string $uid): string   { return $this->root . '/users/' . $uid . '.json'; }
    private function deckPath(string $id): string    { return $this->root . '/decks/' . $id . '.json'; }
    private function sessPath(string $token): string { return $this->root . '/sessions/' . $token . '.json'; }

    /* ================= 用户 ================= */

    public function createUser(string $username, string $passHash, string $nick): array
    {
        $username = strtolower($username);
        $uid = $this->genId('U', 'users');

        // 用户名唯一性靠「抢建索引文件」实现：fopen('x') 在文件已存在时必失败，且是**原子**的。
        // 先查 file_exists 再写是典型 TOCTOU —— 两个并发注册会双双通过，最后一份覆盖另一份。
        $idx = $this->root . '/users_idx/' . $username . '.txt';
        $fp = @fopen($idx, 'x');
        if ($fp === false) {
            throw new RuntimeException('USERNAME_TAKEN');
        }
        fwrite($fp, $uid);
        fclose($fp);

        $u = [
            'uid' => $uid,
            'username' => $username,
            'pass_hash' => $passHash,
            'nick' => $nick,
            'created_at' => time(),
        ];
        if (!$this->writeJson($this->userPath($uid), $u)) {
            @unlink($idx);                   // 用户文件写失败必须把索引一起撤掉，否则这个用户名永久占死
            throw new RuntimeException('USER_CREATE_FAILED');
        }
        return $u;
    }

    public function getUserByName(string $username): ?array
    {
        $username = strtolower($username);
        if (!preg_match('/^[a-z0-9_-]{3,20}$/', $username)) return null;  // 防 ../ 之类拼出越界路径
        $uid = @file_get_contents($this->root . '/users_idx/' . $username . '.txt');
        if ($uid === false || $uid === '') return null;
        return $this->getUserById(trim($uid));
    }

    public function getUserById(string $uid): ?array
    {
        if (!preg_match('/^U[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/', $uid)) return null;
        return $this->readJson($this->userPath($uid));
    }

    public function updateUser(string $uid, array $patch): void
    {
        if (!preg_match('/^U[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/', $uid)) return;
        $this->mutate($this->userPath($uid), function (?array $cur) use ($patch) {
            if (!$cur) return null;
            foreach (['nick'] as $k) {       // 白名单：只允许改展示字段，username/pass_hash 走专门入口
                if (array_key_exists($k, $patch)) $cur[$k] = (string)$patch[$k];
            }
            return $cur;
        });
    }

    /* ================= 卡组 ================= */

    public function createDeck(array $d): array
    {
        $id = $this->genId('D', 'decks');
        $d['id'] = $id;
        $d['created_at'] = time();
        $d['updated_at'] = $d['created_at'];
        $this->writeJson($this->deckPath($id), $d);
        return $d;
    }

    public function getDeck(string $id): ?array
    {
        if (!preg_match('/^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/', $id)) return null;
        return $this->readJson($this->deckPath($id));
    }

    public function updateDeck(string $id, array $patch): void
    {
        if (!preg_match('/^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/', $id)) return;
        $this->mutate($this->deckPath($id), function (?array $cur) use ($patch) {
            if (!$cur) return null;
            foreach (['name', 'cards', 'visibility'] as $k) {
                if (array_key_exists($k, $patch)) $cur[$k] = $patch[$k];
            }
            $cur['updated_at'] = time();
            return $cur;
        });
    }

    public function deleteDeck(string $id): void
    {
        if (!preg_match('/^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/', $id)) return;
        // 删除不需要走 mutate：unlink 本身是原子的，也不存在「写一半」。
        // 这里唯一要防的是路径穿越，已由上面的 id 白名单挡掉。
        @unlink($this->deckPath($id));
        @unlink($this->deckPath($id) . '.lock');
    }

    public function listUserDecks(string $uid): array
    {
        $out = [];
        foreach (glob($this->root . '/decks/*.json') ?: [] as $f) {
            $d = $this->readJson($f);
            if (!$d || ($d['owner_uid'] ?? '') !== $uid) continue;
            $out[] = $d;
        }
        usort($out, function ($a, $b) {
            return ($b['updated_at'] ?? 0) <=> ($a['updated_at'] ?? 0);
        });
        return $out;
    }

    public function listPublicDecks(int $limit = 60, string $q = ''): array
    {
        $q = mb_strtolower(trim($q));
        $out = [];
        foreach (glob($this->root . '/decks/*.json') ?: [] as $f) {
            $d = $this->readJson($f);
            if (!$d || ($d['visibility'] ?? 'private') !== 'public') continue;
            if ($q !== '' && mb_strpos(mb_strtolower((string)($d['name'] ?? '')), $q) === false) continue;
            $out[] = $d;
        }
        usort($out, function ($a, $b) {
            $c = ((int)($b['copy_count'] ?? 0)) <=> ((int)($a['copy_count'] ?? 0));
            if ($c !== 0) return $c;
            return ($b['updated_at'] ?? 0) <=> ($a['updated_at'] ?? 0);
        });
        return array_slice($out, 0, max(1, $limit));
    }

    public function incrementCopyCount(string $id): void
    {
        if (!preg_match('/^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/', $id)) return;
        $this->mutate($this->deckPath($id), function (?array $cur) {
            if (!$cur) return null;
            $cur['copy_count'] = ((int)($cur['copy_count'] ?? 0)) + 1;
            return $cur;
        });
    }

    public function countUserDecks(string $uid): int
    {
        $n = 0;
        foreach (glob($this->root . '/decks/*.json') ?: [] as $f) {
            $d = $this->readJson($f);
            if ($d && ($d['owner_uid'] ?? '') === $uid) $n++;
        }
        return $n;
    }

    /* ================= 会话 ================= */

    public function createSession(string $uid): string
    {
        $token = bin2hex(random_bytes(32));           // 64 hex，同时天然满足「可作文件名」的要求
        $this->writeJson($this->sessPath($token), [
            'token' => $token,
            'uid' => $uid,
            'created_at' => time(),
            'expire' => time() + SESSION_TTL,
        ]);
        return $token;
    }

    public function getSession(string $token): ?array
    {
        // 先卡格式再碰文件系统：token 直接拼路径，不校验就是 ../ 穿越写读
        if (!preg_match('/^[a-f0-9]{64}$/', $token)) return null;
        $s = $this->readJson($this->sessPath($token));
        if (!$s) return null;
        if ((int)($s['expire'] ?? 0) <= time()) {
            @unlink($this->sessPath($token));
            return null;
        }
        return $s;
    }

    public function deleteSession(string $token): void
    {
        if (!preg_match('/^[a-f0-9]{64}$/', $token)) return;
        @unlink($this->sessPath($token));
        @unlink($this->sessPath($token) . '.lock');
    }
}

/* ============================================================================================
 * Phase 2：MysqlStore（docs/14 §7 DDL + §11.3 签名 + §11.4 语义等价清单）
 *
 * 与 JsonFileStore 的关系：**同一份 DataStore 契约的两种落地**，业务层（api.php / 前端）
 * 不认识「表」「PDO」这些词。所以这个类里的每个方法都要和文件实现逐条对齐语义，
 * 包括那些「看起来吹毛求疵」的地方（非法 id 返 null 而不是抛错、cards 保序、排序方向）。
 *
 * 三条历史教训的落地方式：
 *  ① 锁（前两次踩过：锁目标文件被 rename 换掉 inode，锁了个空气）→ MySQL 侧**不用任何应用层锁**，
 *    全靠 InnoDB 行锁 / 唯一索引 / 原子 UPDATE。这里没有一处「读-改-写」。
 *  ② 用户名唯一性只能靠原子抢占 → UNIQUE(username) + 捕获 SQLSTATE 23000 转成 'USERNAME_TAKEN'。
 *    绝不「先 SELECT 查重再 INSERT」，那是教科书级 TOCTOU。
 *  ③ 任何响应不许回显敏感字段 → 这个类只返回表里头的业务字段；连接串/账号/密码一律不出现在返回值里，
 *    连异常文案也只在 error_log() 里出现（api.php 只回一句中文 503）。
 * ==========================================================================================*/

class MysqlStore implements DataStore
{
    /** uid / deck id 的合法形状：'U'|'D' + 12 位 base32（字符表与 JsonFileStore::genId 完全一致） */
    const ID_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
    const RE_UID   = '/^U[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/';
    const RE_DECK  = '/^D[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/';
    const RE_USERNAME = '/^[a-z0-9_-]{3,20}$/';
    const RE_TOKEN = '/^[a-f0-9]{64}$/';

    /** @var PDO */
    private $pdo;
    /** @var string 表名前缀（只影响表名，不影响任何语义） */
    private $prefix;
    /** @var string users 表名（含前缀） */
    private $tUsers;
    /** @var string decks 表名（含前缀） */
    private $tDecks;
    private $tSessions;

    /**
     * 构造即建连：把「连不上」这种基础设施故障**在最早的时刻**变成一条可识别的 RuntimeException，
     * 而不是等到业务查询时才炸出一堆 PDOException 栈。消息必须以「存储后端不可用」开头 ——
     * api.php 靠这个前缀把 500 + HTML 报错页换成 503 + JSON，前端才不会 JSON.parse 直接崩。
     *
     * @param string $prefix 表名前缀，只允许 [a-z0-9_]*；用于「同一实例上借用测试库」时做隔离
     */
    public function __construct(string $dsn, string $user = '', string $pass = '', string $prefix = '')
    {
        // 表名是要拼进 SQL 的（标识符不能用占位符），所以这里必须白名单，绝不能来自请求参数。
        if (!preg_match('/^[a-z0-9_]*$/', $prefix)) {
            throw new InvalidArgumentException('表名前缀只允许小写字母 / 数字 / 下划线');
        }
        $this->prefix    = $prefix;
        $this->tUsers    = $prefix . 'users';
        $this->tDecks    = $prefix . 'decks';
        $this->tSessions = $prefix . 'sessions';

        try {
            $this->pdo = new PDO($dsn, $user, $pass, [
                PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
                // 真预处理：让 MySQL 端编译语句，而不是让 PDO 在客户端拼串。
                // 关掉模拟预处理之后，占位符与语句结构彻底分离，注入面归零。
                PDO::ATTR_EMULATE_PREPARES   => false,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                PDO::ATTR_STRINGIFY_FETCHES  => false,
                // 连不上时别让请求挂在那里：5 秒够本机/内网建连，超时就走 503 分支
                PDO::ATTR_TIMEOUT            => 5,
            ]);
        } catch (Throwable $e) {
            // 原文只留给 error_log，不往响应里塞（DSN 里有库名/主机，是侦察情报）
            throw new RuntimeException('存储后端不可用：MySQL 连接失败（' . $e->getMessage() . '）', 0, $e);
        }

        // 建连成功 ≠ 能干活：库在、表没建（忘了跑 tools/install_mysql.php）照样是「后端不可用」。
        // `SELECT 1 ... LIMIT 0` 走元数据，不扫行、不产生结果，是最便宜的存在性探测。
        foreach ([$this->tUsers, $this->tDecks, $this->tSessions] as $t) {
            try {
                $this->pdo->query('SELECT 1 FROM `' . $t . '` LIMIT 0');
            } catch (PDOException $e) {
                throw new RuntimeException('存储后端不可用：数据表 ' . $t . ' 不存在或不可读（' . $e->getMessage() . '）', 0, $e);
            }
        }
    }

    /* ================= 基础设施 ================= */

    /**
     * 统一执行入口：全部走准备语句。
     * 23000（唯一键/主键冲突）**原样抛出** —— 调用方要靠它区分「用户名被占」和「随机 id 撞车」，
     * 在这里统一转成「存储不可用」会让注册接口永远报 503，而真正的原因是重名。
     */
    private function run(string $sql, array $params = []): PDOStatement
    {
        try {
            $st = $this->pdo->prepare($sql);
            $st->execute($params);
            return $st;
        } catch (PDOException $e) {
            if ((string)$e->getCode() === '23000') throw $e;
            throw new RuntimeException('存储后端不可用：' . $e->getMessage(), 0, $e);
        }
    }

    /** 这次唯一键冲突是不是撞在 PRIMARY 上（随机 id 撞车，换一个重试即可） */
    private function dupOnPrimary(PDOException $e): bool
    {
        $msg = (string)($e->errorInfo[2] ?? $e->getMessage());
        return (bool)preg_match("/for key 'PRIMARY'/i", $msg);
    }

    /** 随机 id：'U'/'D' + 12 位 base32（字符表剔掉 0/O/1/I，贴纸抄号不会认错） */
    private function genId(string $prefix): string
    {
        $a = self::ID_CHARS;
        $n = strlen($a) - 1;
        $s = $prefix;
        for ($i = 0; $i < 12; $i++) $s .= $a[random_int(0, $n)];
        return $s;
    }

    /** users 行 → 与 JsonFileStore 完全同形的数组（int 字段强制转 int，PDO 取回来是字符串） */
    private function hydUser(array $r): array
    {
        return [
            'uid'        => (string)$r['uid'],
            'username'   => (string)$r['username'],
            'pass_hash'  => (string)$r['pass_hash'],
            'nick'       => (string)$r['nick'],
            'created_at' => (int)$r['created_at'],
        ];
    }

    /** decks 行 → 同形数组。cards 是 JSON 列，读出来是字符串，必须 decode 回数组（保序） */
    private function hydDeck(array $r): array
    {
        $cards = json_decode((string)($r['cards'] ?? '[]'), true);
        if (!is_array($cards)) $cards = [];
        $fork = $r['forked_from'] ?? null;
        return [
            'id'          => (string)$r['id'],
            'owner_uid'   => (string)$r['owner_uid'],
            'name'        => (string)$r['name'],
            'cards'       => array_values(array_map('strval', $cards)),
            'visibility'  => ((string)($r['visibility'] ?? 'private')) === 'public' ? 'public' : 'private',
            'forked_from' => ($fork === null || $fork === '') ? null : (string)$fork,
            'copy_count'  => (int)$r['copy_count'],
            'created_at'  => (int)$r['created_at'],
            'updated_at'  => (int)$r['updated_at'],
        ];
    }

    /** cards → JSON 列的值：中文卡名不转义，别让库里出现 \uXXXX（人肉排查时看不出是啥） */
    private function encCards(array $cards): string
    {
        $js = json_encode(array_values(array_map('strval', $cards)), JSON_UNESCAPED_UNICODE);
        return $js === false ? '[]' : $js;
    }

    /* ================= 用户 ================= */

    public function createUser(string $username, string $passHash, string $nick): array
    {
        $username = strtolower($username);          // 落库前统一小写，和 JsonFileStore 一致
        $created  = time();

        // id 撞车主键冲突 → 换一个 id 重试；最多 5 次（12 位 base32 ≈ 2^59，撞 5 次等于中彩票）
        for ($try = 0; $try < 5; $try++) {
            $uid = $this->genId('U');
            try {
                $this->run(
                    'INSERT INTO `' . $this->tUsers . '` (`uid`,`username`,`pass_hash`,`nick`,`created_at`) VALUES (?,?,?,?,?)',
                    [$uid, $username, $passHash, $nick, $created]
                );
                return ['uid' => $uid, 'username' => $username, 'pass_hash' => $passHash,
                        'nick' => $nick, 'created_at' => $created];
            } catch (PDOException $e) {
                if ($this->dupOnPrimary($e)) continue;
                // 其余唯一键只有 username：**唯一性完全交给 UNIQUE 索引**，
                // 不做「先查再插」—— 并发注册会双双通过预检，最后覆盖掉一个账号。
                throw new RuntimeException('USERNAME_TAKEN');
            }
        }
        throw new RuntimeException('USER_CREATE_FAILED');
    }

    public function getUserByName(string $username): ?array
    {
        $username = strtolower($username);
        // 先做格式白名单再碰库：`../x`、`<script>` 这类输入连一条查询都不该产生。
        // （真预处理已经免疫注入，但「非法输入不落在数据库上」本身也是一层可观测的防线）
        if (!preg_match(self::RE_USERNAME, $username)) return null;
        $st = $this->run('SELECT * FROM `' . $this->tUsers . '` WHERE `username` = ? LIMIT 1', [$username]);
        $r = $st->fetch();
        return $r ? $this->hydUser($r) : null;
    }

    public function getUserById(string $uid): ?array
    {
        if (!preg_match(self::RE_UID, $uid)) return null;
        $st = $this->run('SELECT * FROM `' . $this->tUsers . '` WHERE `uid` = ? LIMIT 1', [$uid]);
        $r = $st->fetch();
        return $r ? $this->hydUser($r) : null;
    }

    public function updateUser(string $uid, array $patch): void
    {
        if (!preg_match(self::RE_UID, $uid)) return;      // 非法 uid：静默无操作，绝不抛错
        if (!array_key_exists('nick', $patch)) return;    // 白名单：username / pass_hash / uid 一律改不动
        $this->run('UPDATE `' . $this->tUsers . '` SET `nick` = ? WHERE `uid` = ?', [(string)$patch['nick'], $uid]);
    }

    /* ================= 卡组 ================= */

    public function createDeck(array $d): array
    {
        $now = time();
        $deck = [
            'owner_uid'   => (string)($d['owner_uid'] ?? ''),
            'name'        => (string)($d['name'] ?? ''),
            // cards 是**有序列表**（构筑器的张数是有意义的），array_values 只重排键、不排序不去重
            'cards'       => is_array($d['cards'] ?? null) ? array_values(array_map('strval', $d['cards'])) : [],
            'visibility'  => (($d['visibility'] ?? 'private') === 'public') ? 'public' : 'private',
            'forked_from' => (isset($d['forked_from']) && $d['forked_from'] !== '' && $d['forked_from'] !== null)
                             ? (string)$d['forked_from'] : null,
            'copy_count'  => (int)($d['copy_count'] ?? 0),
            'created_at'  => $now,
            'updated_at'  => $now,
        ];
        $cardsJson = $this->encCards($deck['cards']);

        for ($try = 0; $try < 5; $try++) {
            $deck['id'] = $this->genId('D');
            try {
                $this->run(
                    'INSERT INTO `' . $this->tDecks . '` (`id`,`owner_uid`,`name`,`cards`,`visibility`,`forked_from`,`copy_count`,`created_at`,`updated_at`)'
                    . ' VALUES (?,?,?,?,?,?,?,?,?)',
                    [$deck['id'], $deck['owner_uid'], $deck['name'], $cardsJson, $deck['visibility'],
                     $deck['forked_from'], $deck['copy_count'], $deck['created_at'], $deck['updated_at']]
                );
                // 返回前把 id 放到第一位只是为了让输出顺序贴近文件后端（数组顺序不影响语义）
                return ['id' => $deck['id']] + $deck;
            } catch (PDOException $e) {
                if ($this->dupOnPrimary($e)) continue;
                throw new RuntimeException('DECK_CREATE_FAILED', 0, $e);
            }
        }
        throw new RuntimeException('DECK_CREATE_FAILED');
    }

    public function getDeck(string $id): ?array
    {
        if (!preg_match(self::RE_DECK, $id)) return null;
        $st = $this->run('SELECT * FROM `' . $this->tDecks . '` WHERE `id` = ? LIMIT 1', [$id]);
        $r = $st->fetch();
        return $r ? $this->hydDeck($r) : null;
    }

    public function updateDeck(string $id, array $patch): void
    {
        if (!preg_match(self::RE_DECK, $id)) return;
        $set = [];
        $args = [];
        // 白名单三个字段；owner_uid / id / copy_count 就算传进来也无视（copy_count 只能走 increment）
        foreach (['name', 'cards', 'visibility'] as $k) {
            if (!array_key_exists($k, $patch)) continue;
            if ($k === 'cards') {
                $set[] = '`cards` = ?';
                $args[] = $this->encCards(is_array($patch[$k]) ? $patch[$k] : []);
            } elseif ($k === 'visibility') {
                $set[] = '`visibility` = ?';
                $args[] = ((string)$patch[$k] === 'public') ? 'public' : 'private';
            } else {
                $set[] = '`' . $k . '` = ?';
                $args[] = (string)$patch[$k];
            }
        }
        // updated_at 无条件前进：与 JsonFileStore 一致（它对任何 patch 都会刷新时间戳），
        // 否则「改了但列表顺序没变」会变成后端差异。
        $set[] = '`updated_at` = ?';
        $args[] = time();
        $args[] = $id;
        $this->run('UPDATE `' . $this->tDecks . '` SET ' . implode(', ', $set) . ' WHERE `id` = ?', $args);
    }

    public function deleteDeck(string $id): void
    {
        if (!preg_match(self::RE_DECK, $id)) return;
        // DELETE 命中 0 行不报错 → 天然幂等（重复删不抛错），与 unlink 语义一致
        $this->run('DELETE FROM `' . $this->tDecks . '` WHERE `id` = ?', [$id]);
    }

    public function listUserDecks(string $uid): array
    {
        if (!preg_match(self::RE_UID, $uid)) return [];
        $st = $this->run('SELECT * FROM `' . $this->tDecks . '` WHERE `owner_uid` = ? ORDER BY `updated_at` DESC', [$uid]);
        $out = [];
        foreach ($st->fetchAll() as $r) $out[] = $this->hydDeck($r);
        return $out;
    }

    public function listPublicDecks(int $limit = 60, string $q = ''): array
    {
        // 只在公开库里搜：私有卡组名不该被任何人通过 q 探到（否则等于一个存在性探测接口）
        $sql = 'SELECT * FROM `' . $this->tDecks . '` WHERE `visibility` = ?';
        $args = ['public'];
        $q = trim($q);
        if ($q !== '') {
            // LIKE 的通配符必须转义：用户搜一个 '%' 本意是找含百分号的名字，
            // 不转义就变成「匹配全部」—— 这不是安全问题，但会让搜索功能直接失效。
            $sql .= ' AND `name` LIKE ?';
            $args[] = '%' . addcslashes($q, '%_\\') . '%';
            // 大小写不敏感由列的 collation（utf8mb4_unicode_ci）保证，不用 LOWER() 包列
            //（包了就用不上索引，且中文场景 LOWER 本来就无意义）
        }
        // 排序与 JsonFileStore 的 usort 一致：热度优先，同热度看新鲜度
        $sql .= ' ORDER BY `copy_count` DESC, `updated_at` DESC LIMIT ' . max(1, $limit);
        $st = $this->run($sql, $args);
        $out = [];
        foreach ($st->fetchAll() as $r) $out[] = $this->hydDeck($r);
        return $out;
    }

    public function incrementCopyCount(string $id): void
    {
        if (!preg_match(self::RE_DECK, $id)) return;
        // 原子自增：copy_count = copy_count + 1 由 InnoDB 行锁保证，
        // 不要「读出来 +1 再写回」—— 两个并发复制会丢掉一次计数（文件后端正是靠 flock 才没这问题）
        $this->run('UPDATE `' . $this->tDecks . '` SET `copy_count` = `copy_count` + 1 WHERE `id` = ?', [$id]);
    }

    public function countUserDecks(string $uid): int
    {
        if (!preg_match(self::RE_UID, $uid)) return 0;
        $st = $this->run('SELECT COUNT(*) AS `n` FROM `' . $this->tDecks . '` WHERE `owner_uid` = ?', [$uid]);
        $r = $st->fetch();
        return $r ? (int)$r['n'] : 0;
    }

    /* ================= 会话 ================= */

    public function createSession(string $uid): string
    {
        for ($try = 0; $try < 5; $try++) {
            $token = bin2hex(random_bytes(32));       // 64 hex：与文件后端同格式，长度也正好等于 CHAR(64)
            try {
                $this->run(
                    'INSERT INTO `' . $this->tSessions . '` (`token`,`uid`,`expire`) VALUES (?,?,?)',
                    [$token, $uid, time() + SESSION_TTL]
                );
                return $token;
            } catch (PDOException $e) {
                if ($this->dupOnPrimary($e)) continue;   // 32 字节随机撞车？换一个就是了
                throw $e;
            }
        }
        throw new RuntimeException('存储后端不可用：会话 token 连续冲突');
    }

    public function getSession(string $token): ?array
    {
        // 先卡格式：伪造/畸形 token 连一条 SELECT 都不该发出去（也顺手挡掉超长串打库）
        if (!preg_match(self::RE_TOKEN, $token)) return null;
        $st = $this->run('SELECT `token`,`uid`,`expire` FROM `' . $this->tSessions . '` WHERE `token` = ? LIMIT 1', [$token]);
        $r = $st->fetch();
        if (!$r) return null;
        if ((int)$r['expire'] <= time()) {
            // 过期顺手清掉（省得表无限涨）。但**返回 null 不依赖这次 DELETE 成功** ——
            // 上面已经判过期了，即使 DELETE 失败，「再查仍为 null」也成立。
            try { $this->deleteSession($token); } catch (Throwable $e) { /* 清理失败不影响语义 */ }
            return null;
        }
        return ['token' => (string)$r['token'], 'uid' => (string)$r['uid'], 'expire' => (int)$r['expire']];
    }

    public function deleteSession(string $token): void
    {
        if (!preg_match(self::RE_TOKEN, $token)) return;
        $this->run('DELETE FROM `' . $this->tSessions . '` WHERE `token` = ?', [$token]);
    }
}

/* ============================================================================================
 * 工厂
 * ==========================================================================================*/

/**
 * 按后端名取一个实例。**不缓存** —— 测试/运维脚本需要在同一进程里同时持有两个后端做对撞
 * （等价验收就是这么干的），单例会把第二个请求变成「拿到同一个对象」。
 */
function store_for(string $backend): DataStore
{
    $b = strtolower(trim($backend));
    if ($b === 'json') return new JsonFileStore(STORE_DIR);
    if ($b === 'mysql') return new MysqlStore(cfg_mysql_dsn(), cfg_mysql_user(), cfg_mysql_pass());
    // 不认识的取值要炸，不能悄悄退回 json：否则「我已经切到 MySQL 了」会变成一场假象
    throw new RuntimeException("未知的存储后端：'" . $backend . "'（只允许 json / mysql）");
}

/**
 * api.php 只认这一个入口，换后端时业务代码零改动。
 * 单例缓存的意义：一次请求里 needAuth() + deck 操作会调用 store() 好几次，
 * 每次新建 MysqlStore 就是每次重新建连（一次请求开 5 个连接，很快就打满 max_connections）。
 */
function store(): DataStore
{
    static $inst = null;
    if ($inst !== null) return $inst;
    $inst = store_for(cfg_store_backend());
    return $inst;
}
