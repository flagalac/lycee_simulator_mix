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
    $r['_fp'] = $fp; // keep locked until saveRoom/unlock
    return $r;
}
function saveRoom(array &$r): void {
    $id = $r['id'];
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
function hideCard(array $card, bool $mine): array {
    if ($mine || $card['f']) return $card;
    $o = $card; $o['c'] = null; return $o;
}
function sanitize(array $r, string $seat): array {
    $out = $r;
    unset($out['pass'], $out['tokens'], $out['_fp'], $out['nextId']);
    foreach (['1', '2'] as $p) {
        foreach (ZONES as $zn) {
            if ($zn === 'field') {
                foreach ($out['zones'][$p][$zn] as $k => $c)
                    $out['zones'][$p][$zn][$k] = hideCard($c, $p === $seat);
            } elseif ($zn === 'hand') {
                foreach ($out['zones'][$p][$zn] as $k => $c)
                    $out['zones'][$p][$zn][$k] = hideCard($c, $p === $seat);
            } else {
                foreach ($out['zones'][$p][$zn] as $k => $c)
                    $out['zones'][$p][$zn][$k] = hideCard($c, $p === $seat);
            }
        }
    }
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
    foreach ($ops as $op) {
        $t = $op['op'] ?? '';
        switch ($t) {
            case 'init': {
                $r['zones'][$seat] = newZones();
                foreach (($op['cards'] ?? []) as $cid)
                    $r['zones'][$seat]['deck'][] = mkcard($r, (string)$cid);
                $n = count($op['cards'] ?? []);
                addLog($r, $seat, "装载卡组（$n 张）并洗牌");
                shuffle($r['zones'][$seat]['deck']);
                break;
            }
            case 'draw': {
                $n = min((int)($op['n'] ?? 1), 20);
                $taken = array_splice($r['zones'][$seat]['deck'], 0, $n);
                foreach ($taken as $c) $c['f'] = true;
                $r['zones'][$seat]['hand'] = array_merge($r['zones'][$seat]['hand'], $taken);
                addLog($r, $seat, "抽 $n 张");
                break;
            }
            case 'move': {
                $ids = $op['ids'] ?? [];
                $dst = $op['zone'] ?? ''; $where = $op['where'] ?? 'top';
                $dstSeat = ($op['dstSeat'] ?? null) ?: $seat;
                if (!in_array($dst, ZONES) || !in_array($dstSeat, ['1', '2'])) break;
                foreach ($ids as $cid) {
                    // search all zones of both seats (field cards belong to a seat)
                    $found = null;
                    foreach (['1', '2'] as $p) { foreach (ZONES as $zn) { if (($c = removeCard($r, $p, $zn, (int)$cid)) !== null) { $found = $c; break 2; } } }
                    if (!$found) continue;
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
                foreach (($op['ids'] ?? []) as $cid) {
                    foreach (['1', '2'] as $p) foreach (ZONES as $zn)
                        foreach ($r['zones'][$p][$zn] as $k => $c) if ($c['i'] === (int)$cid)
                            $r['zones'][$p][$zn][$k]['f'] = !$c['f'];
                }
                addLog($r, $seat, '翻面 ' . count($op['ids'] ?? []));
                break;
            }
            case 'rotate': {
                foreach (($op['ids'] ?? []) as $cid) {
                    foreach (['1', '2'] as $p) foreach (ZONES as $zn)
                        foreach ($r['zones'][$p][$zn] as $k => $c) if ($c['i'] === (int)$cid)
                            $r['zones'][$p][$zn][$k]['r'] = ($c['r'] ? 0 : 1);
                }
                break;
            }
            case 'see': { // private peek at deck top/bottom
                $n = min((int)($op['n'] ?? 1), 20);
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
                $r['tokensUi'][] = ['id' => $r['nextId']++, 'p' => $seat, 'text' => (string)($op['text'] ?? ''), 'x' => (int)($op['x'] ?? 0), 'y' => (int)($op['y'] ?? 0)];
                break;
            }
            case 'tokenDel': {
                $id = (int)($op['id'] ?? 0);
                foreach ($r['tokensUi'] as $k => $tk) if ($tk['id'] === $id) { array_splice($r['tokensUi'], $k, 1); break; }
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
    $name = trim((string)($in['name'] ?? ''));
    $pass = (string)($in['pass'] ?? '');
    $r = newRoom(mb_substr($name, 0, 24) ?: '未命名房间', $pass);
    $id = $r['id'];
    $tok = bin2hex(random_bytes(8));
    $r['players']['1'] = mb_substr(trim((string)($in['player'] ?? 'P1')), 0, 12) ?: 'P1';
    $r['tokens']['1'] = $tok;
    saveRoom($r);
    echo json_encode(['ok' => true, 'room' => $id, 'seat' => '1', 'token' => $tok]); exit;
}

if ($act === 'join') {
    $r = loadRoom((string)($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    if (($r['pass'] ?? '') !== '' && $r['pass'] !== (string)($in['pass'] ?? '')) { unlockRoom($r); fail('密码错误'); }
    $seat = 's'; $tok = bin2hex(random_bytes(8));
    $nm = mb_substr(trim((string)($in['player'] ?? 'P')), 0, 12) ?: 'P';
    if (!$r['tokens']['1'] || !$r['players']['1']) { $seat = '1'; $r['players']['1'] = $nm; $r['tokens']['1'] = $tok; }
    elseif (!$r['tokens']['2'] || !$r['players']['2']) { $seat = '2'; $r['players']['2'] = $nm; $r['tokens']['2'] = $tok; }
    else $tok = 'spectator-' . $tok;
    saveRoom($r);
    echo json_encode(['ok' => true, 'room' => $r['id'], 'seat' => $seat, 'token' => $tok]); exit;
}

if ($act === 'state') {
    $r = loadRoom((string)($_GET['room'] ?? ''));
    if (!$r) fail('房间不存在');
    if (($r['pass'] ?? '') !== '' && $r['pass'] !== (string)($_GET['pass'] ?? '')) { unlockRoom($r); fail('密码错误'); }
    $seat = seatByToken($r, $_GET['token'] ?? null);
    $rev = (int)($_GET['rev'] ?? 0);
    if ($rev === $r['rev']) { unlockRoom($r); echo json_encode(['ok' => true, 'same' => true, 'rev' => $rev]); exit; }
    $out = sanitize($r, $seat);
    unlockRoom($r);
    $out['seat'] = $seat; $out['same'] = false;
    echo json_encode($out); exit;
}

if ($act === 'op') {
    $r = loadRoom((string)($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    $seat = seatByToken($r, (string)($in['token'] ?? ''));
    if ($seat === 's') { unlockRoom($r); fail('观战者不能操作（或 token 失效，请重新加入）'); }
    $secret = applyOps($r, $seat, $in['ops'] ?? []);
    saveRoom($r);
    $out = sanitize($r, $seat);
    unlockRoom($r);
    $out['seat'] = $seat; $out['secret'] = $secret;
    echo json_encode($out); exit;
}

fail('unknown act');
