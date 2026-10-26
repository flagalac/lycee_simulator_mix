<?php
/**
 * Lycee Simulator Mix — Room API (polling based, no DB)
 * State: server/rooms/{RID}.json
 * Ops mirror original Unity classes: DeckLogic/TrashLogic/ExileLogic/HandLogic,
 * JankenDialog, RightClickMenu(Shuffle/Scry/ExileAll), MoveSceneManager(restart)
 */
declare(strict_types=1);
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

$ROOMS = __DIR__ . '/rooms';
if (!is_dir($ROOMS)) { mkdir($ROOMS, 0777, true); }

const ZONES = ['deck', 'hand', 'trash', 'exile', 'side', 'field'];
// 私密区：对非本人一律隐藏卡号，与 f 无关（draw 后手牌 f=true，但对手仍不可见）
const PRIVATE_ZONES = ['deck', 'hand', 'side'];

function fail(string $msg, int $code = 400): void {
    http_response_code($code);
    echo json_encode(['ok' => false, 'err' => $msg], JSON_UNESCAPED_UNICODE);
    exit;
}
function body(): array {
    $raw = file_get_contents('php://input');
    $j = json_decode($raw ?: '[]', true);
    return is_array($j) ? $j : [];
}
// 数组/对象转 string 会抛 "Array to string conversion" Notice 并污染 JSON 响应，统一走这里
function sstr($v): string { return is_scalar($v) ? (string)$v : ''; }
function rid(): string {
    $a = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
    do {
        $s = '';
        for ($i = 0; $i < 4; $i++) $s .= $a[random_int(0, strlen($a) - 1)];
    } while (file_exists($GLOBALS['ROOMS'] . "/$s.json"));
    return $s;
}
function loadRoom(string $id): ?array {
    $f = $GLOBALS['ROOMS'] . "/$id.json";
    if (!preg_match('/^[A-Z0-9]{4}$/', $id) || !is_file($f)) return null;
    $fp = fopen($f, 'r+');
    flock($fp, LOCK_EX);
    $r = json_decode(stream_get_contents($fp), true);
    if (!is_array($r)) { flock($fp, LOCK_UN); fclose($fp); return null; }
    // M7：6h 无活动则归档。持锁完成 rename，避免锁外竞态（Windows 允许 rename 已打开句柄的文件）
    $la = (int)($r['lastActive'] ?? time());
    if (time() - $la > 21600) {
        $arch = $GLOBALS['ROOMS'] . '/_archive';
        if (!is_dir($arch)) mkdir($arch, 0777, true);
        @rename($f, $arch . "/$id.json");
        flock($fp, LOCK_UN); fclose($fp);
        return null;
    }
    $r['_fp'] = $fp; // keep locked until saveRoom/unlock
    return $r;
}
function saveRoom(array &$r): void {
    $id = $r['id'];
    $r['lastActive'] = time(); // M7：每次落盘刷新活动时间戳
    if (isset($r['_fp']) && is_resource($r['_fp'])) {
        $fp = $r['_fp'];
        unset($r['_fp']);
    } else {
        $fp = fopen($GLOBALS['ROOMS'] . "/$id.json", 'c+');
        flock($fp, LOCK_EX);
    }
    ftruncate($fp, 0); rewind($fp);
    fwrite($fp, json_encode($r, JSON_UNESCAPED_UNICODE));
    fflush($fp);
    flock($fp, LOCK_UN); fclose($fp);
    $r['id'] = $id;
    unset($r['_fp']);
}
function unlockRoom(array $r): void {
    if (isset($r['_fp']) && is_resource($r['_fp'])) { flock($r['_fp'], LOCK_UN); fclose($r['_fp']); }
}
function newRoom(string $name, string $pass): array {
    return [
        'id' => rid(), 'name' => $name, 'pass' => $pass, 'rev' => 1,
        'players' => ['1' => null, '2' => null],   // name per seat
        'tokens' => ['1' => null, '2' => null],    // auth token per seat
        'first' => 0, 'janken' => ['1' => null, '2' => null],
        'nextId' => 1, 'log' => [],
        'zones' => ['1' => newZones(), '2' => newZones()],
        'tokensUi' => [],
        'revealed' => [], 'hist' => ['1' => [], '2' => []], 'opSeq' => ['1' => 0, '2' => 0], 'lastActive' => time(),
    ];
}
function newZones(): array {
    $z = [];
    foreach (ZONES as $zn) $z[$zn] = [];
    return $z;
}
function mkcard(array &$r, string $cid, bool $face = false): array {
    return ['i' => $r['nextId']++, 'c' => $cid, 'f' => $face, 'r' => 0];
}

/* ---------- card visibility: opponent hides ids of facedown/hand cards ---------- */
// $revealed=true 表示此卡正被 reveal 公开（在 expiresRev 之前对手/观战亦可看卡号）
function hideCard(array $card, bool $mine, bool $revealed = false, string $zone = ''): array {
    $priv = in_array($zone, PRIVATE_ZONES, true);   // 私密区不因 f=true 而公开
    if ($mine || $revealed || (!$priv && !empty($card['f']))) return $card; // 自己/被公开/公开区已翻开 均可见
    $o = $card;
    $o['c'] = null;            // 信息隐藏：只露张数与牌背，绝不回传卡号
    unset($o['m'], $o['stack']); // 隐藏卡不泄露计数标记与叠放内容
    return $o;
}
function sanitize(array $r, string $seat): array {
    $out = $r;
    // 以下字段绝不回传给前端
    unset($out['pass'], $out['tokens'], $out['_fp'], $out['nextId'], $out['hist'], $out['revealed'], $out['opSeq'], $out['lastActive']);
    $rev = (int)($r['rev'] ?? 0);
    $revIds = []; // 当前仍处于公开期内的卡实例 id 集合（hideCard 用，双方视角均生效）
    $ownIds = []; // M2：其中「由请求者本人发起公开」的 id —— 仅回传本人，用于前端 👁 徽标
    $isPlayer = ($seat === '1' || $seat === '2');   // 's' 观战：任何情况下都不回传
    foreach (($r['revealed'] ?? []) as $rv) {
        if (((int)($rv['expiresRev'] ?? 0)) < $rev) continue;   // 公开期已过
        $revIds[(int)$rv['id']] = true;
        if ($isPlayer && ($rv['bySeat'] ?? null) === $seat) $ownIds[] = (int)$rv['id'];
    }
    foreach (['1', '2'] as $p) {
        $mine = ($p === $seat);
        foreach (ZONES as $zn) {
            foreach ($out['zones'][$p][$zn] as $k => $c) {
                $cc = hideCard($c, $mine, isset($revIds[(int)$c['i']]), $zn);
                // 叠放的子卡同样按各自可见性过滤
                if (isset($cc['stack']) && is_array($cc['stack'])) {
                    foreach ($cc['stack'] as $sk => $sc) $cc['stack'][$sk] = hideCard($sc, $mine, isset($revIds[(int)$sc['i']]), $zn);
                }
                $out['zones'][$p][$zn][$k] = $cc;
            }
        }
    }
    // M2 公开徽标：revealedIds 只含「本人发起公开」的卡实例 id，且只在非空时才挂载字段，
    // 因此对手与观战视角的响应里根本不存在该键（最小化暴露面，遵守信息隐藏铁律）。
    if ($ownIds) $out['revealedIds'] = array_values(array_unique($ownIds));
    return $out;
}
function addLog(array &$r, string $who, string $txt): void {
    array_push($r['log'], ['t' => round(microtime(true) * 1000), 'p' => $who, 'm' => $txt]);
    if (count($r['log']) > 200) $r['log'] = array_slice($r['log'], -200);
}

/* ---------- janken: 1=Gu 2=Choki 3=Pa ---------- */
function jankenCheck(array &$r): void {
    $a = $r['janken']['1']; $b = $r['janken']['2'];
    if ($a === null || $b === null || $r['first'] !== 0) return;
    if ($a === $b) { addLog($r, 'sys', '猜拳平局，再来一次'); $r['janken'] = ['1' => null, '2' => null]; return; }
    $win = (($a === 1 && $b === 2) || ($a === 2 && $b === 3) || ($a === 3 && $b === 1)) ? '1' : '2';
    $r['first'] = $win;
    $n = $r['players'][$win] ?? $win;
    addLog($r, 'sys', "猜拳结束：$n 先攻");
}

/* ---------- op application ---------- */
function findZone(array $r, string $seat, string $zone, int $cid): ?array {
    foreach ($r['zones'][$seat][$zone] as $k => $c) if ($c['i'] === $cid) return ['z' => $zone, 'k' => $k, 'c' => $c];
    return null;
}
function removeCard(array &$r, string $seat, string $zone, int $cid): ?array {
    foreach ($r['zones'][$seat][$zone] as $k => $c) if ($c['i'] === $cid) {
        array_splice($r['zones'][$seat][$zone], $k, 1);
        return $c;
    }
    return null;
}
function insertCard(array &$r, string $seat, string $zone, array $card, $where): void {
    $z = &$r['zones'][$seat][$zone];
    if ($zone === 'field') { $z[] = $card; return; }
    if ($where === 'bottom') $z[] = $card;
    elseif (is_int($where)) array_splice($z, max(0, min(count($z), $where)), 0, [$card]);
    else array_unshift($z, $card); // top
}
function canSee(string $seat, string $opSeat): bool { return $seat === $opSeat; }

function applyOps(array &$r, string $seat, array $ops): array {
    $secret = []; // per-op private results for requester
    if (!isset($r['opSeq'])) $r['opSeq'] = ['1' => 0, '2' => 0]; // 每座位操作序号，用于 undo 跨座位防护
    foreach ($ops as $op) {
        if (!is_array($op)) continue;   // 脏元素（字符串/数字/null）静默跳过，避免 offset 警告混入响应
        $t = $op['op'] ?? '';
        // 每个非 undo op 执行前：操作序号 +1，并压入快照（深拷贝，≤20）
        if ($t !== 'undo') {
            if (!isset($r['hist'])) $r['hist'] = ['1' => [], '2' => []];
            if (!isset($r['hist'][$seat])) $r['hist'][$seat] = [];
            $r['opSeq'][$seat]++;
            $r['hist'][$seat][] = json_decode(json_encode([
                'z'  => $r['zones'],
                'rv' => $r['revealed'] ?? [],
                'tk' => $r['tokensUi'] ?? [],          // WARN-6：token 一并进入快照
                's1' => $r['opSeq']['1'],
                's2' => $r['opSeq']['2'],
            ]), true);
            if (count($r['hist'][$seat]) > 20) array_shift($r['hist'][$seat]);
        }
        switch ($t) {
            case 'init': {
                $r['zones'][$seat] = newZones();
                $n = 0;
                $raw = $op['cards'] ?? [];
                if (!is_array($raw)) $raw = [];
                foreach ($raw as $cid) {
                    // 只接受字符串/数字卡号；嵌套数组等脏元素静默跳过（防 "Array to string conversion" Notice）
                    if (!is_string($cid) && !is_int($cid) && !is_float($cid)) continue;
                    $cid = trim((string)$cid);
                    if ($cid === '') continue;
                    $r['zones'][$seat]['deck'][] = mkcard($r, $cid);
                    $n++;
                }
                addLog($r, $seat, "装载卡组（$n 张）并洗牌");
                shuffle($r['zones'][$seat]['deck']);
                break;
            }
            case 'draw': {
                // 下限 1：负数会触发 array_splice 反向语义（牌回卡组、手牌反增）
                $n = max(1, min((int)($op['n'] ?? 1), 20));
                $taken = array_splice($r['zones'][$seat]['deck'], 0, $n);
                foreach ($taken as $k => $c) $taken[$k]['f'] = true;   // 按写回：抽到手牌即正面
                $r['zones'][$seat]['hand'] = array_merge($r['zones'][$seat]['hand'], $taken);
                addLog($r, $seat, "抽 $n 张");
                break;
            }
            case 'move': {
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                $dst = $op['zone'] ?? ''; $where = $op['where'] ?? 'top';
                // dstSeat 允许选对手区（合法玩法：把自己的卡交给对手），但必须先规整为字符串再严格校验，
                // 否则数字 1 传进 insertCard(string $seat) 会触发 TypeError Fatal
                $dstSeat = sstr($op['dstSeat'] ?? '');
                if ($dstSeat === '') $dstSeat = $seat;
                if (!in_array($dst, ZONES, true) || !in_array($dstSeat, ['1', '2'], true)) break;
                if ($where !== 'top' && $where !== 'bottom' && !is_int($where)) $where = 'top';
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    // 只在**自己座位**的区域内查找：跨座位搜卡会让对手偷走我方手牌/卡组顶并直接读到卡号
                    $found = null;
                    foreach (ZONES as $zn) { if (($c = removeCard($r, $seat, $zn, (int)$cid)) !== null) { $found = $c; break; } }
                    if (!$found) continue; // 不存在/属对手：静默跳过（与 stack/marker 语义一致）
                    if ($dst === 'field') {
                        $found['x'] = (int)($op['x'] ?? 0); $found['y'] = (int)($op['y'] ?? 0);
                        if (isset($op['f'])) $found['f'] = (bool)$op['f'];
                    } elseif ($dst === 'trash' || $dst === 'exile' || $dst === 'deck') {
                        if ($dst !== 'deck') $found['f'] = true; else $found['f'] = false;
                    }
                    if ($dst === 'hand' && $dstSeat === $seat) $found['f'] = true;
                    insertCard($r, $dstSeat, $dst, $found, $where);
                }
                if ($ids) addLog($r, $seat, '移动 ' . count($ids) . " 张 → " . ($dstSeat === $seat ? '' : "P$dstSeat ") . $dst);
                break;
            }
            case 'shuffle': {
                $zn = $op['zone'] ?? 'deck';
                if (in_array($zn, ZONES)) { shuffle($r['zones'][$seat][$zn]); addLog($r, $seat, "洗牌：$zn"); }
                break;
            }
            case 'flip': {
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                $n = 0;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    // 仅自己座位：跨座位翻面会替对手翻开盖伏卡（直接泄露卡号）
                    foreach (ZONES as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c)
                        if ($c['i'] === (int)$cid) { $r['zones'][$seat][$zn][$k]['f'] = !$c['f']; $n++; }
                }
                if ($n) addLog($r, $seat, '翻面 ' . $n);
                break;
            }
            case 'rotate': {
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    foreach (ZONES as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c)
                        if ($c['i'] === (int)$cid) $r['zones'][$seat][$zn][$k]['r'] = ($c['r'] ? 0 : 1);
                }
                break;
            }
            case 'see': { // private peek at deck top/bottom
                $n = max(1, min((int)($op['n'] ?? 1), 20));   // 下限 1：负数会得到反向切片
                $from = ($op['from'] ?? 'top') === 'bottom' ? 'bottom' : 'top';
                $deck = $r['zones'][$seat]['deck'];
                $slice = $from === 'top' ? array_slice($deck, 0, $n) : array_slice(array_reverse($deck), 0, $n);
                $secret['see'] = array_map(fn($c) => ['i' => $c['i'], 'c' => $c['c']], $slice);
                addLog($r, $seat, "查看了卡组$from " . count($slice) . ' 张');
                break;
            }
            case 'exileAll': { // TrashLogic.ExileAll
                $n = count($r['zones'][$seat]['trash']);
                $r['zones'][$seat]['exile'] = array_merge($r['zones'][$seat]['exile'], $r['zones'][$seat]['trash']);
                $r['zones'][$seat]['trash'] = [];
                addLog($r, $seat, "墓地全部除外（$n 张）");
                break;
            }
            case 'token': {
                $r['tokensUi'][] = ['id' => $r['nextId']++, 'p' => $seat, 'text' => sstr($op['text'] ?? ''), 'x' => (int)($op['x'] ?? 0), 'y' => (int)($op['y'] ?? 0)];
                break;
            }
            case 'tokenDel': {
                $id = (int)($op['id'] ?? 0);
                // 只删自己座位放置的标记：token 元素带 'p'=>seat 属主信息
                foreach ($r['tokensUi'] as $k => $tk)
                    if ($tk['id'] === $id && ($tk['p'] ?? null) === $seat) { array_splice($r['tokensUi'], $k, 1); break; }
                break;
            }
            /* ---- M2 新增 ops（全部纯函数，除随机外无副作用）---- */
            case 'stack': { // 把多张自己的卡叠到自己的目标卡上，被叠卡保留各自实例（存于目标卡 stack 数组）
                $ids = $op['ids'] ?? [];
                $onto = (int)($op['onto'] ?? 0);
                if (!is_array($ids) || $onto <= 0) break;
                // 目标卡必须属于自己（桌上叠放只叠自己的卡）
                $tloc = null;
                foreach (ZONES as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c)
                    if ($c['i'] === $onto) { $tloc = ['zn' => $zn, 'k' => $k]; break 2; }
                if (!$tloc) break;
                $moved = 0;
                foreach ($ids as $cid) {
                    $cid = (int)$cid;
                    if ($cid === $onto) continue; // 不能把自己叠到自己上
                    // 只在自己座位内查找，禁止拖对手 hand/deck
                    $card = removeCard($r, $seat, 'deck', $cid) ?? removeCard($r, $seat, 'hand', $cid)
                          ?? removeCard($r, $seat, 'trash', $cid) ?? removeCard($r, $seat, 'exile', $cid)
                          ?? removeCard($r, $seat, 'side', $cid) ?? removeCard($r, $seat, 'field', $cid);
                    if (!$card) continue; // 越界/不存在/属对手：静默跳过
                    if (!isset($r['zones'][$seat][$tloc['zn']][$tloc['k']]['stack']))
                        $r['zones'][$seat][$tloc['zn']][$tloc['k']]['stack'] = [];
                    $r['zones'][$seat][$tloc['zn']][$tloc['k']]['stack'][] = $card;
                    $moved++;
                }
                if ($moved) addLog($r, $seat, "叠放 $moved 张到卡 $onto");
                break;
            }
            case 'marker': { // 卡实例加计数标记 m:{text:count}，count 归零时移除（仅限自己的卡）
                $ids = $op['ids'] ?? [];
                $text = mb_substr(sstr($op['text'] ?? ''), 0, 16); // WARN-10：文本长度限制
                $delta = (int)($op['delta'] ?? 0);
                if (!is_array($ids) || $text === '' || $delta === 0) break;
                $n = 0;
                foreach ($ids as $cid) {
                    $cid = (int)$cid;
                    foreach (ZONES as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c) {
                        if ($c['i'] === $cid) {
                            if (!isset($r['zones'][$seat][$zn][$k]['m'])) $r['zones'][$seat][$zn][$k]['m'] = [];
                            $cur = (int)($r['zones'][$seat][$zn][$k]['m'][$text] ?? 0) + $delta;
                            if ($cur <= 0) unset($r['zones'][$seat][$zn][$k]['m'][$text]);
                            else $r['zones'][$seat][$zn][$k]['m'][$text] = $cur;
                            $n++;
                        }
                    }
                }
                if ($n) addLog($r, $seat, "标记 $text " . ($delta > 0 ? '+' : '') . "$delta ×$n");
                break;
            }
            case 'reveal': { // 把指定的「自己」卡（含手牌）临时公开给对手/观战，expiresRev 前可见，过期后 sanitize 重新隐藏
                $ids = $op['ids'] ?? [];
                $dur = (int)($op['dur'] ?? 100);
                $dur = max(1, min($dur, 1000)); // WARN-7：上限 1000，防整数溢出
                if (!is_array($ids)) break;
                if (!isset($r['revealed'])) $r['revealed'] = [];
                $exp = $r['rev'] + $dur;
                $n = 0;
                foreach ($ids as $cid) {
                    $cid = (int)$cid;
                    // 只允许公开自己的牌：定位所属座位，属对手则跳过（信息隐藏铁律）
                    $owner = null;
                    foreach (['1', '2'] as $p) foreach (ZONES as $zn) foreach ($r['zones'][$p][$zn] as $c)
                        if ($c['i'] === $cid) { $owner = $p; break 2; }
                    if ($owner === null || $owner !== $seat) continue; // 不存在或属对手：静默跳过
                    $found = false;
                    foreach ($r['revealed'] as $k => $rv) if ((int)$rv['id'] === $cid) { $r['revealed'][$k]['expiresRev'] = $exp; $found = true; break; }
                    if (!$found) $r['revealed'][] = ['id' => $cid, 'bySeat' => $seat, 'expiresRev' => $exp];
                    $n++;
                }
                if ($n) addLog($r, $seat, "公开 $n 张（至 rev " . $exp . "）");
                break;
            }
            case 'roll': { // 骰子：结果进 log，双方均可见（公开信息）
                $n = (int)($op['n'] ?? 6);
                if ($n < 2) $n = 2; if ($n > 100) $n = 100;
                $res = random_int(1, $n);
                addLog($r, $seat, "掷骰子 D$n = $res");
                break;
            }
            case 'coin': { // 硬币：结果进 log，双方均可见
                $res = random_int(0, 1) ? '表' : '裏';
                addLog($r, $seat, "抛硬币 = $res");
                break;
            }
            case 'undo': { // 回退本座位最近一次自己发起的 op
                if (empty($r['hist'][$seat])) { addLog($r, $seat, '无可撤销的操作'); break; }
                $snap = array_pop($r['hist'][$seat]);
                // BLOCKER-1：快照之后若有任意座位操作过（opSeq 已变化），拒绝撤销，避免回滚他人操作
                if (($snap['s1'] ?? $r['opSeq']['1']) !== $r['opSeq']['1'] || ($snap['s2'] ?? $r['opSeq']['2']) !== $r['opSeq']['2']) {
                    $r['hist'][$seat][] = $snap; // 压回栈，保留后续再撤销可能
                    addLog($r, $seat, '期间有其他操作，无法撤销');
                    break;
                }
                $r['zones'] = $snap['z'];
                $r['revealed'] = $snap['rv'];
                $r['tokensUi'] = $snap['tk'] ?? []; // WARN-6：一并恢复 token
                $r['opSeq'][$seat]--;               // 回退本座位操作计数，支持连续 undo
                addLog($r, $seat, '撤销上一步');
                break;
            }
            case 'janken': {
                $ch = (int)($op['choice'] ?? 0);
                if ($ch >= 1 && $ch <= 3) { $r['janken'][$seat] = $ch; jankenCheck($r); }
                break;
            }
            case 'restart': { // SettingsButton.RequestRebattle
                $r['zones'] = ['1' => newZones(), '2' => newZones()];
                $r['first'] = 0; $r['janken'] = ['1' => null, '2' => null]; $r['tokensUi'] = [];
                $r['hist'] = ['1' => [], '2' => []]; $r['revealed'] = []; // WARN-6：清空撤销栈与公开记录
                addLog($r, $seat, '请求重新开局');
                break;
            }
        }
    }
    $r['rev']++;
    return $secret;
}

/* ---------- auth ---------- */
function seatByToken(array $r, ?string $token): string {
    foreach (['1', '2'] as $p) if ($token && $r['tokens'][$p] && hash_equals($r['tokens'][$p], $token)) return $p;
    return 's'; // spectator
}

/* ---------- actions ---------- */
$act = $_GET['act'] ?? '';
$in = body();

if ($act === 'list') {
    $list = [];
    foreach (glob("$ROOMS/*.json") as $f) {
        $j = json_decode((string)file_get_contents($f), true);
        if (!$j) continue;
        if (time() - (filemtime($f)) > 86400) { unlink($f); continue; }
        $list[] = ['id' => $j['id'], 'name' => $j['name'], 'hasPass' => $j['pass'] !== '',
                   'p1' => $j['players']['1'], 'p2' => $j['players']['2'], 'rev' => $j['rev']];
    }
    usort($list, fn($a, $b) => $b['rev'] <=> $a['rev']);
    echo json_encode(['ok' => true, 'rooms' => $list]); exit;
}

if ($act === 'create') {
    $name = trim(sstr($in['name'] ?? ''));
    $pass = sstr($in['pass'] ?? '');
    $r = newRoom(mb_substr($name, 0, 24) ?: '未命名房间', $pass);
    $id = $r['id'];
    $tok = bin2hex(random_bytes(8));
    $r['players']['1'] = mb_substr(trim(sstr($in['player'] ?? 'P1')), 0, 12) ?: 'P1';
    $r['tokens']['1'] = $tok;
    saveRoom($r);
    echo json_encode(['ok' => true, 'room' => $id, 'seat' => '1', 'token' => $tok]); exit;
}

if ($act === 'join') {
    $r = loadRoom(sstr($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    if (($r['pass'] ?? '') !== '' && $r['pass'] !== sstr($in['pass'] ?? '')) { unlockRoom($r); fail('密码错误'); }
    $seat = 's'; $tok = bin2hex(random_bytes(8));
    $nm = mb_substr(trim(sstr($in['player'] ?? 'P')), 0, 12) ?: 'P';
    if (!$r['tokens']['1'] || !$r['players']['1']) { $seat = '1'; $r['players']['1'] = $nm; $r['tokens']['1'] = $tok; }
    elseif (!$r['tokens']['2'] || !$r['players']['2']) { $seat = '2'; $r['players']['2'] = $nm; $r['tokens']['2'] = $tok; }
    else $tok = 'spectator-' . $tok;
    saveRoom($r);
    echo json_encode(['ok' => true, 'room' => $r['id'], 'seat' => $seat, 'token' => $tok]); exit;
}

if ($act === 'state') {
    $r = loadRoom(sstr($_GET['room'] ?? ''));
    if (!$r) fail('房间不存在');
    if (($r['pass'] ?? '') !== '' && $r['pass'] !== sstr($_GET['pass'] ?? '')) { unlockRoom($r); fail('密码错误'); }
    $seat = seatByToken($r, sstr($_GET['token'] ?? ''));
    $rev = (int)($_GET['rev'] ?? 0);
    if ($rev === $r['rev']) { unlockRoom($r); echo json_encode(['ok' => true, 'same' => true, 'rev' => $rev]); exit; }
    $out = sanitize($r, $seat);
    unlockRoom($r);
    $out['seat'] = $seat; $out['same'] = false;
    echo json_encode($out); exit;
}

if ($act === 'op') {
    // 安全约束：op 的 room/token 只认 POST body，绝不回退读 query ——
    // token 进 URL 会落进 access log / 浏览器历史 / Referer，等同于凭证泄漏。
    // 脚本化调用请把 room/token 放进 JSON body（与前端一致）。
    $r = loadRoom(sstr($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    $seat = seatByToken($r, sstr($in['token'] ?? ''));
    if ($seat === 's') { unlockRoom($r); fail('观战者不能操作（或 token 失效，请重新加入）'); }
    // ops 必须是数组：字符串直传 applyOps(array) 会抛 TypeError Fatal，裸 HTML 混入响应
    if (!is_array($in['ops'] ?? null)) { unlockRoom($r); fail('bad ops'); }
    $secret = applyOps($r, $seat, $in['ops']);
    saveRoom($r);
    $out = sanitize($r, $seat);
    unlockRoom($r);
    $out['seat'] = $seat; $out['secret'] = $secret;
    echo json_encode($out); exit;
}

fail('unknown act');
