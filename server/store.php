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

/** 工厂：api.php 只认这一个入口，换后端时业务代码零改动 */
function store(): DataStore
{
    static $inst = null;
    if ($inst !== null) return $inst;
    if (STORE_BACKEND === 'mysql') {
        // Phase 2 落点：new MysqlStore(MYSQL_DSN, MYSQL_USER, MYSQL_PASS)
        // 现在没实现就明确报错，不要静默退回 JSON —— 那会让「我已切到 MySQL」成为假象。
        throw new RuntimeException('MysqlStore 尚未实现（docs/14 §7 Phase 2）');
    }
    $inst = new JsonFileStore(STORE_DIR);
    return $inst;
}
