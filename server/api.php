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

// D1：side（侧边区）是自制区，官方规则里不存在，本次彻底删除。
// ⚠️ 反向操作（从常量里删元素）比加元素更危险：加漏一处只是静默失效，删漏一处会让老前端仍在发的
// zone:'side' 走进「判非法直接 break」的分支 —— 卡既不移动也不报错，玩家只看到 UI 卡住。
// 所以 move / shuffle 都留了显式兜底（收编为 trash + 写日志），保证卡永远有明确去向。
const ZONES = ['deck', 'hand', 'trash', 'exile', 'field'];
// 私密区：对非本人一律隐藏卡号，与 f 无关（draw 后手牌 f=true，但对手仍不可见）
const PRIVATE_ZONES = ['deck', 'hand'];
// 第 7 区「横置区」：故意不入 ZONES。它不是普通卡区，进入时必须按 layer 区分「角色行動済み」与
// 「其它卡仅横向き」，所以由所有遍历点显式 array_merge 接入，避免普通 move 绕过这层语义。
const TAPPED = 'tapped';
// 官方 6 格位（持有者视角）：G/H/I = AF 前卫左中右，J/K/L = DF 后卫左中右（docs/09 §2.1）
const SLOTS = ['G', 'H', 'I', 'J', 'K', 'L'];
const ITEM_LIMIT = 1;   // 0240 519 行：一个角色同时只能装备 1 张道具
// 卡号格式白名单（SEC-1）：init 是全桌唯一造卡入口，卡号会被前端拼进 innerHTML（各种右键菜单标题），
// 不在这里卡死就是**存储型 XSS** —— A 装一套卡号含 <img onerror=...> 的卡组，B 右键那张卡即中招。
// 白名单只放行「字母数字-字母数字」：HTML 元字符（< > " ' & 空格 / =）天然全部出局。
// 放宽到允许 T1-A / N-1 这类占位号（e2e 与自定义代理卡在用），但不接受任何标点。
function validCardId(string $cid): bool {
    return (bool)preg_match('/^[A-Za-z0-9]{1,4}-[0-9A-Za-z]{1,7}$/', $cid);
}
// 卡号前缀 → 层：服务端不加载卡库，卡号自带类型。CH=角色 AR=场地 IT=道具，其余（EV 等）归 other
function cardLayer(string $cid): string {
    $p = strtoupper(substr($cid, 0, 2));
    if ($p === 'CH') return 'char';
    if ($p === 'AR') return 'area';
    if ($p === 'IT') return 'item';
    return 'other';
}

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
    migrateZones($r);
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
    // §12.3-③：落盘前把明文 token 换成 sha256，明文只活在这次请求的内存里。
    // 只在「当前值仍是那份明文」时才换 —— leave 已经把座位置 null，这里不能把它复活。
    foreach (['1', '2'] as $p) {
        $pt = sstr($r['_tok'][$p] ?? '');
        if ($pt !== '' && ($r['tokens'][$p] ?? null) === $pt) $r['tokens'][$p] = tokenHash($pt);
    }
    unset($r['_tok']);   // 纯内存标记，绝不落盘（sanitize 也一并 unset，双保险）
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
        // v 直接写 3：新房间按当前 schema 建，不必再走一遍懒迁移（migrateZones 早退）
        'id' => rid(), 'name' => $name, 'pass' => $pass, 'rev' => 1, 'v' => 3,
        'players' => ['1' => null, '2' => null],   // name per seat
        'tokens' => ['1' => null, '2' => null],    // auth token per seat
        'first' => 0, 'janken' => ['1' => null, '2' => null],
        'nextId' => 1, 'log' => [],
        'zones' => ['1' => newZones(), '2' => newZones()],
        'warmup' => ['1' => [], '2' => []],   // 本回合已ウォームアップ的角色 id；规则 997 禁止同一角色两次
        'tokensUi' => [],
        'revealed' => [], 'hist' => ['1' => [], '2' => []], 'opSeq' => ['1' => 0, '2' => 0], 'lastActive' => time(),
    ];
}
function newZones(): array {
    $z = [];
    foreach (ZONES as $zn) $z[$zn] = [];
    $z[TAPPED] = [];   // 横置区不在 ZONES 里，必须显式建，否则新房间到处都是 Undefined index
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
    // warmup 也一并 unset：它只是「本回合摇过谁」的内部计数，回传等于白送对手一条情报
    // （虽然能从公开区推出来，但既有约定是最小化暴露面 —— 不下发就永远谈不上泄露）
    unset($out['pass'], $out['tokens'], $out['_tok'], $out['_fp'], $out['nextId'], $out['hist'],
          $out['revealed'], $out['opSeq'], $out['lastActive'], $out['warmup']);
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
        // ⚠️ 必须显式拼上 TAPPED：tapped 不属于 ZONES，漏了这一步横置区的卡对前端完全不可见
        foreach (array_merge(ZONES, [TAPPED]) as $zn) {
            foreach (($out['zones'][$p][$zn] ?? []) as $k => $c) {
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
    foreach (($r['zones'][$seat][$zone] ?? []) as $k => $c) if ($c['i'] === $cid) return ['z' => $zone, 'k' => $k, 'c' => $c];
    return null;
}
function removeCard(array &$r, string $seat, string $zone, int $cid): ?array {
    // ?? []：tapped 是后来才加的第 7 区，任何历史快照都可能没有这个键
    foreach (($r['zones'][$seat][$zone] ?? []) as $k => $c) if ($c['i'] === $cid) {
        array_splice($r['zones'][$seat][$zone], $k, 1);
        return $c;
    }
    return null;
}
function insertCard(array &$r, string $seat, string $zone, array $card, $where): void {
    $z = &$r['zones'][$seat][$zone];
    // field / tapped 都是「平铺展示区」，没有牌序概念，一律追加（where 只在<｜hy_place▁holder▁no▁813｜>/卡组有意义）
    if ($zone === 'field' || $zone === TAPPED) { $z[] = $card; return; }
    if ($where === 'bottom') $z[] = $card;
    elseif (is_int($where)) array_splice($z, max(0, min(count($z), $where)), 0, [$card]);
    else array_unshift($z, $card); // top
}
function canSee(string $seat, string $opSeat): bool { return $seat === $opSeat; }

// §4.3-3：行動済み（tapped）区内的卡禁止改变摆放方向。r 表示的是「横向き」这一**物理摆放**，
// 翻成 0 就会出现「slot=tapped 却竖着放」的自相矛盾状态 —— 视觉上和未行動的角色完全无法区分。
// 归位必须走 move（ウォームアップ），因为要重算 slot / fromSlot 并连带搬运道具。
// 返回 [可旋转的 id, 被拦下的 id]：混选时只拦行動済み那部分，其余照常旋转。
function rotateSplit(array $r, string $seat, array $op): array {
    $ids = $op['ids'] ?? [];
    $ok = []; $blocked = [];
    if (!is_array($ids)) return [$ok, $blocked];
    foreach ($ids as $cid) {
        if (!is_scalar($cid)) continue;
        $cid = (int)$cid;
        $inTapped = false;
        foreach (($r['zones'][$seat][TAPPED] ?? []) as $c) if ((int)$c['i'] === $cid) { $inTapped = true; break; }
        if ($inTapped) $blocked[] = $cid; else $ok[] = $cid;
    }
    return [$ok, $blocked];
}
// 规则 997：ウォームアップ（スタートフェーズ）「１回のウォームアップで同じキャラを２回指定することはできません」。
// 玩家把横置区里的角色移回场上 = 一次ウォームアップ指定，同一张卡在本回合内只能算一次；
// 第二次必须被拒 —— 否则「把所有人都摇醒」会变成「把同一个人反复摇醒」，与官方意图相反。
// 与 rotateSplit 同构：在压快照/递增 opSeq **之前**分流，被拒的那部分不产生空快照帧。
function warmupSplit(array $r, string $seat, array $op): array {
    $ids = $op['ids'] ?? [];
    $ok = []; $blocked = [];
    if (!is_array($ids)) return [$ok, $blocked];
    $dst = sstr($op['zone'] ?? '');
    if ($dst !== 'field') return [$ids, $blocked];      // 只有「回场上」才算ウォームアップ
    $used = $r['warmup'][$seat] ?? [];                   // 旧房间没有这个键 → 空集合
    foreach ($ids as $cid) {
        if (!is_scalar($cid)) continue;
        $cid = (int)$cid;
        $isWarm = false;
        foreach (($r['zones'][$seat][TAPPED] ?? []) as $c) {
            if ((int)$c['i'] !== $cid) continue;
            // 只有「带着来源格的行动済み角色」才是ウォームアップ对象；
            // 横置区里那些只是被卡效横着放的道具/场地卡，移回场上不受此限。
            $isWarm = (($c['layer'] ?? 'char') === 'char') && in_array(sstr($c['fromSlot'] ?? ''), SLOTS, true);
            break;
        }
        if ($isWarm && in_array($cid, array_map('intval', $used), true)) $blocked[] = $cid;
        else $ok[] = $cid;
    }
    return [$ok, $blocked];
}

/* ---------- 场地格位 helpers（官方 6 格位 + 三层共存，见 docs/09）---------- */
// x/y → 格位：仅供懒迁移与「老前端只发 x/y」兜底。画布坐标见 app.js ZR[p].field（1080×420，3 列 ×2 行）。
// 2P 是点对称视角：它的 G 画在屏幕右侧、AF 画在自己那块的下方，所以列和行都要镜像。
function slotFromXY(string $seat, int $x, int $y): string {
    $AF = ['G', 'H', 'I'];   // 前卫（持有者视角左→右）
    $DF = ['J', 'K', 'L'];   // 后卫
    $ci = (int)floor(max(0, $x) / 360); if ($ci > 2) $ci = 2;
    $ri = (int)floor(max(0, $y) / 210); if ($ri > 1) $ri = 1;
    if ($seat === '2') { $ci = 2 - $ci; $ri = 1 - $ri; }
    return $ri === 0 ? $AF[$ci] : $DF[$ci];
}
// 严格版：只认已打过 layer 标记的卡（正常路径都由 move 写入 layer）
function slotChar(array $field, string $slot): ?array {
    foreach ($field as $c) if (($c['layer'] ?? '') === 'char' && ($c['slot'] ?? '') === $slot) return $c;
    return null;
}
// 宽松版：兼容没补过 layer 的历史快照（现算一层），只给无法确定来源的老数据兜底
function findCharInSlot(array $field, string $slot): ?array {
    foreach ($field as $c) {
        if (($c['slot'] ?? '') !== $slot) continue;
        if (($c['layer'] ?? cardLayer(sstr($c['c'] ?? ''))) === 'char') return $c;
    }
    return null;
}
function slotArea(array $field, string $slot): ?array {
    foreach ($field as $c) if (($c['layer'] ?? '') === 'area' && ($c['slot'] ?? '') === $slot) return $c;
    return null;
}
// 挂在某角色身上的道具必须跨 field+tapped 找 —— 角色横置时道具跟着搬进了横置区（§6.3①）
function slotItems(array $zones, int $hostId): array {
    $out = [];
    foreach (['field', TAPPED] as $zn) foreach (($zones[$zn] ?? []) as $c)
        if (($c['layer'] ?? '') === 'item' && (int)($c['host'] ?? 0) === $hostId) $out[] = $c;
    return $out;
}
// ⚠️ 占位判定必须同时扫 field（比 slot）和 tapped（比 fromSlot）：横置中的角色**仍算占用原格**，
// 否则会出现「G 有场地卡 + G 的角色横置了 + 又能往 G 上角色」的三卡怪状态（§6.3③）
function slotCharAnywhere(array $zones, string $slot): ?array {
    $hit = slotChar($zones['field'] ?? [], $slot);
    if ($hit !== null) return $hit;
    foreach (($zones[TAPPED] ?? []) as $c)
        if (($c['layer'] ?? '') === 'char' && ($c['fromSlot'] ?? '') === $slot) return $c;
    return null;
}
// 自动布点：area 看「场地位」，char/other 找「没有角色的格」，item 优先落到已有角色的格（无宿主反正也会被破棄）
function firstEmptySlot(array $zones, string $layer): ?string {
    $tail = null;
    foreach (SLOTS as $s) {
        $hasChar = slotCharAnywhere($zones, $s) !== null;
        if ($layer === 'area') { if (slotArea($zones['field'] ?? [], $s) === null) return $s; continue; }
        if ($layer === 'item') { if ($hasChar && $tail === null) $tail = $s; continue; }
        if (!$hasChar) return $s;   // char / other
    }
    return $layer === 'item' ? ($tail ?? 'G') : null;
}
// 破棄统一入口（0240/0310：越界一律「先进墓地 + 写日志」，不是拒绝操作）
function trashCard(array &$r, string $seat, array $card): void {
    unset($card['slot'], $card['layer'], $card['host'], $card['fromSlot'], $card['x'], $card['y']);
    $card['f'] = true;   // 墓地公开；实例 id 保留便于日志追溯
    $card['r'] = 0;
    $r['zones'][$seat]['trash'][] = $card;
}
// 角色位移时的道具连动（0229 513 行）：换格/横置 → 道具跟着走并保持 host；
// 道具进入 tapped 只表示横向き，不继承角色的 fromSlot（该字段只服务于角色ウォームアップ归位）。
// 角色真正离开棋盘（墓地/手牌/卡组/除外/侧边）→ 身上所有卡破棄。$dstZn 记的是角色**实际去**的区。
function relayItems(array &$r, string $seat, string $dstSeat, int $hostId, string $dstZn, string $slot, string $fromSlot): void {
    $carry = []; $trashed = [];
    foreach (['field', TAPPED] as $zn) {
        $keep = [];
        foreach (($r['zones'][$seat][$zn] ?? []) as $c) {
            if (($c['layer'] ?? '') === 'item' && (int)($c['host'] ?? 0) === $hostId) {
                if ($dstZn === 'field' || $dstZn === TAPPED) {
                    $c['slot'] = ($dstZn === TAPPED) ? TAPPED : $slot;
                    $c['r'] = ($dstZn === TAPPED) ? 1 : 0;
                    unset($c['fromSlot']);   // 道具在横置区只是横向き，不能伪装成可ウォームアップ的角色
                    $carry[] = $c;
                } else {
                    unset($c['slot'], $c['layer'], $c['host'], $c['fromSlot']);
                    $c['f'] = true; $c['r'] = 0;
                    $trashed[] = $c;
                }
                continue;   // 已从原区搬走
            }
            $keep[] = $c;
        }
        $r['zones'][$seat][$zn] = $keep;
    }
    // 必须先重建完原区再写入目标区：dstSeat==seat 且 dstZn==field 时，上面的赋值会把刚搬的卡覆盖掉
    if ($carry) $r['zones'][$dstSeat][$dstZn] = array_merge($r['zones'][$dstSeat][$dstZn] ?? [], $carry);
    if ($trashed) $r['zones'][$dstSeat]['trash'] = array_merge($r['zones'][$dstSeat]['trash'] ?? [], $trashed);
}
// schema v3：v2 = 旧房间的 field 卡只有自由 x/y → 就近吸附到 6 格位并补 layer；tapped 键补齐。
//           v3 = D1 删除 side 区（连撤销快照里的残留一起清，理由见下）。
// 懒迁移而不是清档：房间有 6h 归档期，中途清档会打断进行中的对局。
function migrateZones(array &$r): void {
    foreach (['1', '2'] as $p) {
        if (!isset($r['zones'][$p]) || !is_array($r['zones'][$p])) { $r['zones'][$p] = newZones(); continue; }
        foreach (array_merge(ZONES, [TAPPED]) as $zn)
            if (!isset($r['zones'][$p][$zn]) || !is_array($r['zones'][$p][$zn])) $r['zones'][$p][$zn] = [];
    }
    $v = (int)($r['v'] ?? 0);
    if ($v < 2) {
        foreach (['1', '2'] as $p) {
            // 一轮：把缺格位的卡先吸附上岗（缺 x/y 时默认 0,0 → G）
            foreach ($r['zones'][$p]['field'] as $k => $c) {
                if (!is_array($c)) { unset($r['zones'][$p]['field'][$k]); continue; }
                $slot = sstr($c['slot'] ?? '');
                if (!in_array($slot, SLOTS, true)) $slot = slotFromXY($p, (int)($c['x'] ?? 0), (int)($c['y'] ?? 0));
                $r['zones'][$p]['field'][$k]['slot'] = $slot;
                if (!isset($c['layer'])) $r['zones'][$p]['field'][$k]['layer'] = cardLayer(sstr($c['c'] ?? ''));
                unset($r['zones'][$p]['field'][$k]['x'], $r['zones'][$p]['field'][$k]['y']);
            }
            $r['zones'][$p]['field'] = array_values($r['zones'][$p]['field']);
            // 二轮：旧数据没有 host，按「同格角色」回填，让道具仍认得宿主（判不出来的就留着当无主道具）
            foreach ($r['zones'][$p]['field'] as $k => $c) {
                if (($c['layer'] ?? '') !== 'item' || isset($c['host'])) continue;
                $h = slotChar($r['zones'][$p]['field'], (string)$c['slot']);
                if ($h) $r['zones'][$p]['field'][$k]['host'] = (int)$h['i'];
            }
        }
    }
    if ($v < 3) {
        foreach (['1', '2'] as $p) {
            unset($r['zones'][$p]['side']);
            // ⚠️ 撤销快照里同样藏着 side：旧房间的 hist 是 v3 之前压的，undo 会把整个 zones 覆盖回去，
            // 幽灵区就原地复活 —— 里面的卡前端看不见、move 也扫不到，比直接丢卡更难排查。
            foreach (($r['hist'][$p] ?? []) as $k => $snap)
                foreach (['1', '2'] as $q) unset($r['hist'][$p][$k]['z'][$q]['side']);
            // 旧房间落盘的 token 是明文：登记进 _tok，本次请求内任意一次落盘（op / leave）都会把它升级成 hash
            if (!empty($r['tokens'][$p])) $r['_tok'][$p] = sstr($r['tokens'][$p]);
        }
        $r['v'] = 3;
        $r['rev'] = (int)($r['rev'] ?? 0) + 1;   // 强制双方刷新：否则对端 rev 相同会一直 same:true 看不到新结构
    }
}

function applyOps(array &$r, string $seat, array $ops): array {
    $secret = []; // per-op private results for requester
    // 本请求是否真的改了状态：被拒的 rotate 不该把 rev 顶上去 —— reveal 的 expiresRev 是按 rev 计的，
    // 白涨一次就等于白消耗公开倒计时，还会让对端多刷一次毫无变化的全量。
    $touched = false;
    if (!isset($r['opSeq'])) $r['opSeq'] = ['1' => 0, '2' => 0]; // 每座位操作序号，用于 undo 跨座位防护
    // 旧房间（v3 之前）没有 warmup 键：这里懒补，否则下方 `$r['warmup'][$seat]` 会 Notice 污染 JSON 响应
    if (!isset($r['warmup']) || !is_array($r['warmup'])) $r['warmup'] = ['1' => [], '2' => []];
    foreach (['1', '2'] as $_p) if (!isset($r['warmup'][$_p]) || !is_array($r['warmup'][$_p])) $r['warmup'][$_p] = [];
    foreach ($ops as $op) {
        if (!is_array($op)) continue;   // 脏元素（字符串/数字/null）静默跳过，避免 offset 警告混入响应
        $t = $op['op'] ?? '';
        // §4.3-3：rotate 打在行動済み区的卡上属无效操作。必须在**压快照 / 递增 opSeq 之前**就分流掉，
        // 否则撤销栈里会多一帧「什么都没变」的空快照，玩家按 undo 只看到画面不动 —— 比直接报错更难排查。
        if ($t === 'rotate') {
            [$rotIds, $rotBlocked] = rotateSplit($r, $seat, $op);
            if ($rotBlocked) {
                // 只回传给请求者（不入 log、不写 hist、不改 rev）：这是一次被拒的操作，房间状态没变过
                $secret['warn'][] = ['op' => 'rotate', 'ids' => $rotBlocked,
                                     'msg' => '行動済み区的卡不能 rotate（r 未改变），归位请走「ウォームアップ」'];
                if (!$rotIds) continue;             // 全部落在行動済み区 → 整条 op 跳过
                $op['ids'] = $rotIds;               // 混选 → 只旋转没被拦的那些
            }
        }
        // 规则 997：同一角色在一次ウォームアップ里不能归位两次。与 rotate 同理，必须在压快照之前分流，
        // 否则撤销栈里会多一帧「什么都没变」的空快照，玩家按 undo 只看到画面不动。
        if ($t === 'move') {
            [$wuOk, $wuBlocked] = warmupSplit($r, $seat, $op);
            if ($wuBlocked) {
                $secret['warn'][] = ['op' => 'move', 'ids' => $wuBlocked,
                                     'msg' => '同一角色在一次ウォームアップ中不能归位两次（规则 997），请先结束回合再归位'];
                if (!$wuOk) continue;               // 全部被拦 → 整条 op 跳过，rev 不动
                $op['ids'] = $wuOk;
            }
        }
        // 每个非 undo op 执行前：操作序号 +1，并压入快照（深拷贝，≤20）
        if ($t !== 'undo') {
            if (!isset($r['hist'])) $r['hist'] = ['1' => [], '2' => []];
            if (!isset($r['hist'][$seat])) $r['hist'][$seat] = [];
            $r['opSeq'][$seat]++;
            $r['hist'][$seat][] = json_decode(json_encode([
                'z'  => $r['zones'],
                'rv' => $r['revealed'] ?? [],
                'tk' => $r['tokensUi'] ?? [],          // WARN-6：token 一并进入快照
                // warmup 也必须进快照：撤销一次ウォームアップ后，卡虽然回到了横置区，
                // 若名单里还留着它的 id，玩家再摇一次会被 997 拒 —— 等于「撤销了却仍然摇不醒」。
                'wu' => $r['warmup'],
                's1' => $r['opSeq']['1'],
                's2' => $r['opSeq']['2'],
            ]), true);
            if (count($r['hist'][$seat]) > 20) array_shift($r['hist'][$seat]);
        }
        $touched = true;   // 走到这里说明这条 op 被受理了（被拒的已在上方 continue）
        switch ($t) {
            case 'init': {
                // §14.4：默认装**自己**的座位（老前端不传 dstSeat，这个默认行为不能破坏）；
                // 显式传 dstSeat:'1'/'2' 时可给指定座位装载 —— 单人演练时给对手也装一套就要靠它。
                // 只认 '1'/'2' 两个字面量，其它值（含数字 2、脏字符串）一律退回自己座位。
                $ds = trim(sstr($op['dstSeat'] ?? ''));
                $target = ($ds === '1' || $ds === '2') ? $ds : $seat;
                // 目标座位已被**他人**占用 → 拒绝。否则等于替对手清空牌桌（连他的手牌一起没了）。
                if (!empty($r['players'][$target]) && $target !== $seat) {
                    addLog($r, $seat, "座位 $target 已被占用，无法装载");
                    break;
                }
                $r['zones'][$target] = newZones();
                $n = 0; $bad = 0;
                $raw = $op['cards'] ?? [];
                if (!is_array($raw)) $raw = [];
                foreach ($raw as $cid) {
                    // 只接受字符串/数字卡号；嵌套数组等脏元素静默跳过（防 "Array to string conversion" Notice）
                    if (!is_string($cid) && !is_int($cid) && !is_float($cid)) continue;
                    $cid = trim((string)$cid);
                    if ($cid === '') continue;
                    // SEC-1：卡号不合格式一律丢弃（见 validCardId 注释）。不能「照单全收再靠前端转义兜底」——
                    // 卡号会落盘进房间 JSON，是存储型数据，入口就该干净。
                    if (!validCardId($cid)) { $bad++; continue; }
                    $r['zones'][$target]['deck'][] = mkcard($r, $cid);
                    $n++;
                }
                addLog($r, $seat, ($target === $seat ? '' : "P$target ")
                    . "装载卡组（$n 张）并洗牌"
                    . ($bad ? "，忽略 $bad 张非法卡号" : ''));
                shuffle($r['zones'][$target]['deck']);
                break;
            }
            case 'draw': {
                // 下限 1：负数会触发 array_splice 反向语义（牌回卡组、手牌反增）
                $n = max(1, min((int)($op['n'] ?? 1), 20));
                $taken = array_splice($r['zones'][$seat]['deck'], 0, $n);
                foreach ($taken as $k => $c) $taken[$k]['f'] = true;   // 按写回：抽到手牌即正面
                $r['zones'][$seat]['hand'] = array_merge($r['zones'][$seat]['hand'], $taken);
                // 如实记录抽到的数量：$n 是请求张数，卡组不足时实际抽到的更少，
                // 若一律写「抽 n 张」玩家会误以为真的抽到了 n 张（卡组空时尤其误导）
                $got = count($taken);
                addLog($r, $seat, $got === 0 ? '卡组已空，抽不到牌'
                    : ($got === $n ? "抽 $n 张" : "抽 $n 张（卡组不足，实际 $got 张）"));
                break;
            }
            case 'move': {
                $ids = $op['ids'] ?? [];
                if (!is_array($ids)) break;
                $dst = $op['zone'] ?? ''; $where = $op['where'] ?? 'top';
                // D1 兜底：老前端仍在发 zone:'side'。side 已从 ZONES 里摘掉，若跟着一起判非法 break，
                // 卡就会「既不移动也不报错」地留在原区 —— 正是 v0.9 静默失效的翻版，玩家只会以为 UI 卡了。
                // 显式收编为 trash（沿用本文件「规则不满足 → 破棄而非拒绝」的既有约定）并写日志，卡一定有明确去向。
                if ($dst === 'side') { $dst = 'trash'; addLog($r, $seat, '侧边区已移除，目标改为墓地'); }
                // dstSeat 允许选对手区（合法玩法：把自己的卡交给对手），但必须先规整为字符串再严格校验，
                // 否则数字 1 传进 insertCard(string $seat) 会触发 TypeError Fatal
                $dstSeat = sstr($op['dstSeat'] ?? '');
                if ($dstSeat === '') $dstSeat = $seat;
                // tapped 不入 ZONES，此处显式放行，否则 zone:"tapped" 会被判非法直接 break
                if (!in_array($dst, array_merge(ZONES, [TAPPED]), true) || !in_array($dstSeat, ['1', '2'], true)) break;
                if ($where !== 'top' && $where !== 'bottom' && !is_int($where)) $where = 'top';
                $movedN = 0;
                foreach ($ids as $cid) {
                    if (!is_scalar($cid)) continue;
                    // 只在**自己座位**的区域内查找：跨座位搜卡会让对手偷走我方手牌/卡组顶并直接读到卡号。
                    // ⚠️ 必须带上 TAPPED：漏了这一步，横置区的卡永远移不出来（解除横置静默失效）
                    $found = null; $srcZn = null;
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) {
                        if (($c = removeCard($r, $seat, $zn, (int)$cid)) !== null) { $found = $c; $srcZn = $zn; break; }
                    }
                    if (!$found) continue; // 不存在/属对手：静默跳过（与 stack/marker 语义一致）
                    $cidI = (int)$found['i'];
                    // 已落过场的卡以持久化 layer 为准；缺 layer 的旧数据/普通牌堆卡再按卡号推导，
                    // 因而旧角色仍会进入行動済み语义，而 IT/AR/EV 不会被误当角色。
                    $layer = sstr($found['layer'] ?? '');
                    if (!in_array($layer, ['char', 'area', 'item', 'other'], true)) $layer = cardLayer(sstr($found['c'] ?? ''));
                    $dstZn = $dst;   // 实际落点区：规则不满足时改写成 'trash'（官方「破棄」而非拒绝）
                    $slot  = '';     // 目标格：'' = 交给服务端自动安排
                    $from  = '';     // 进横置区时的来源格

                    if ($dstZn === TAPPED) {
                        // 横置区承载两层语义：角色是行動済み；其它 layer 只是卡效造成的横向き（144-145、2228）。
                        // fromSlot 只属于从 field 离开的角色，因为ウォームアップ归位只允许依赖这个来源格。
                        if ($layer === 'char' && $srcZn === 'field') {
                            $from = sstr($found['fromSlot'] ?? ($found['slot'] ?? ''));
                            if (!in_array($from, SLOTS, true)) {
                                $dstZn = 'trash'; $from = '';
                                addLog($r, $seat, '该角色不在格位上，无法变为行動済み');
                            }
                        } elseif ($layer === 'char' && $srcZn === TAPPED) {
                            // 同区重放不应抹掉既有来源格，否则之后ウォームアップ无法归位。
                            $from = sstr($found['fromSlot'] ?? '');
                        }
                    } elseif ($dstZn === 'field') {
                        // (b) 目标格：显式 slot > 老前端的 x/y 吸附 > 解除横置归位 > 自动补空
                        $req = strtoupper(trim(sstr($op['slot'] ?? '')));
                        if (in_array($req, SLOTS, true)) $slot = $req;
                        elseif (isset($op['x']) || isset($op['y'])) $slot = slotFromXY($dstSeat, (int)($op['x'] ?? 0), (int)($op['y'] ?? 0));
                        if ($slot === '') {
                            $fs = sstr($found['fromSlot'] ?? '');
                            // 解除横置：源得是自己的横置区，且原格还空着，才优先回原格
                            if ($srcZn === TAPPED && in_array($fs, SLOTS, true) && !slotCharAnywhere($r['zones'][$dstSeat], $fs)) $slot = $fs;
                            else $slot = (string)(firstEmptySlot($r['zones'][$dstSeat], $layer) ?? '');
                            if ($slot === '') { $dstZn = 'trash'; addLog($r, $seat, '6 格已满，卡被破坏'); }
                        }
                        // 按层做占用校验；char 的占用判定要连横置区一起算（§6.3③）
                        if ($dstZn === 'field' && $layer === 'char') {
                            $occ = slotCharAnywhere($r['zones'][$dstSeat], $slot);
                            if ($occ && (int)$occ['i'] !== $cidI) {   // 0310 716/719：一格两张角色 → 后放的破棄
                                $dstZn = 'trash';
                                addLog($r, $seat, "格 $slot 已有角色，新角色被破坏");
                            }
                        } elseif ($dstZn === 'field' && $layer === 'area') {
                            if (slotArea($r['zones'][$dstSeat]['field'] ?? [], $slot)) {   // 0310 725/728：后放的破棄
                                $dstZn = 'trash';
                                addLog($r, $seat, "格 $slot 已有场地卡，新场地卡被破坏");
                            }
                        } elseif ($dstZn === 'field' && $layer === 'item') {
                            // 硬约束①：host 只能由服务端按格反查，前端给的 host 不一致时以服务端为准
                            $ch = slotCharAnywhere($r['zones'][$dstSeat], $slot)
                                ?? findCharInSlot($r['zones'][$dstSeat]['field'] ?? [], $slot);   // 后者仅兜底没 layer 的老数据
                            if ($ch === null) {
                                $dstZn = 'trash';
                                addLog($r, $seat, "格 $slot 无角色，道具被破坏");
                            } elseif (count(slotItems($r['zones'][$dstSeat], (int)$ch['i'])) >= ITEM_LIMIT) {   // 0240 522/525
                                $dstZn = 'trash';
                                addLog($r, $seat, '角色已装备道具，新道具被破坏');
                            } else {
                                $found['host'] = (int)$ch['i'];
                            }
                        }
                        // other（EV 等）不占任何层：不校验，允许落在任意格（手动桌面不想拦玩家摆事件卡）
                    }

                    if ($dstZn === TAPPED) {
                        $found['slot'] = TAPPED; $found['layer'] = $layer;
                        if ($layer === 'char' && in_array($from, SLOTS, true)) $found['fromSlot'] = $from;
                        else unset($found['fromSlot']);   // 非角色只有横向き，不携带角色归位坐标
                        $found['r'] = 1; $found['f'] = true;   // 横置区是公开区，进区恒为横向
                        unset($found['x'], $found['y']);
                        insertCard($r, $dstSeat, TAPPED, $found, $where);
                        // 道具跟着角色一起横置；场地卡归格位不归角色，绝不带走（0250 NOTES 596）
                        if ($layer === 'char') {
                            relayItems($r, $seat, $dstSeat, $cidI, TAPPED, TAPPED, $from);
                            // ⚠️ 必须写 {$from}：紧跟着的是全角「）」（UTF-8 字节 ≥0x80），
                            // PHP 的变量解析会把 `）` 也算进变量名，直接写成 "$from）" 会 Notice: Undefined variable: from）
                            addLog($r, $seat, '卡 ' . $cidI . ' 变为行動済み' . ($from !== '' ? "（格 {$from}）" : ''));
                        } else {
                            addLog($r, $seat, '把卡 ' . $cidI . ' 横向きに置く');
                        }
                    } elseif ($dstZn === 'field') {
                        $found['slot'] = $slot; $found['layer'] = $layer; $found['r'] = 0;   // 0229 500：回到场上即未行动
                        unset($found['x'], $found['y'], $found['fromSlot']);
                        if (isset($op['f'])) $found['f'] = (bool)$op['f'];   // 手动桌面保留盖伏能力
                        insertCard($r, $dstSeat, 'field', $found, $where);
                        if ($layer === 'char') {
                            relayItems($r, $seat, $dstSeat, $cidI, 'field', $slot, '');
                            // 从横置区归位 = 一次ウォームアップ指定，记进本回合名单（规则 997 的「不能两次」靠它判定）。
                            // 只记自己座位的、且确实是「行动済み角色」的那次；其它上场方式（手牌登场等）不算。
                            if ($srcZn === TAPPED && $dstSeat === $seat) {
                                if (!isset($r['warmup'][$seat]) || !is_array($r['warmup'][$seat])) $r['warmup'][$seat] = [];
                                if (!in_array($cidI, array_map('intval', $r['warmup'][$seat]), true)) $r['warmup'][$seat][] = $cidI;
                            }
                        }
                    } else {
                        // (d) 离开 field/tapped 去其他区：清掉格位相关字段并复位「未行动」
                        unset($found['slot'], $found['layer'], $found['host'], $found['fromSlot'], $found['x'], $found['y']);
                        $found['r'] = 0;
                        if ($dstZn === 'trash' || $dstZn === 'exile' || $dstZn === 'deck') {
                            if ($dstZn !== 'deck') $found['f'] = true; else $found['f'] = false;
                        }
                        if ($dstZn === 'hand' && $dstSeat === $seat) $found['f'] = true;
                        insertCard($r, $dstSeat, $dstZn, $found, $where);
                        // (c) 角色真正离开棋盘 → 身上所有卡破棄（0229 513），道具当时在 field 还是 tapped 都要收走
                        if ($layer === 'char') relayItems($r, $seat, $dstSeat, $cidI, $dstZn, '', '');
                    }
                    $movedN++;
                }
                if ($movedN) addLog($r, $seat, '移动 ' . $movedN . " 张 → " . ($dstSeat === $seat ? '' : "P$dstSeat ") . $dst);
                break;
            }
            case 'shuffle': {
                $zn = $op['zone'] ?? 'deck';
                // D1：side 已删除。洗牌不丢卡，但仍不留静默空操作 —— 写一条日志方便排查老前端残留调用
                if ($zn === 'side') { addLog($r, $seat, '侧边区已移除，洗牌无效'); break; }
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
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c)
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
                    // rotate 在 field 上只是视觉旋转（横向き，规则 144-145）；落在行動済み区上等价于「归位」，
                    // 归位必须走 move（ウォームアップ）来重算 slot / fromSlot 并搬运道具。
                    // 行動済み区的卡已在上方 rotateSplit 分流掉，这里再 continue 一次是双保险，
                    // 防止以后新增调用入口绕过分流直接进 switch。
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) {
                        if ($zn === TAPPED) continue;
                        foreach ($r['zones'][$seat][$zn] as $k => $c)
                            if ($c['i'] === (int)$cid) $r['zones'][$seat][$zn][$k]['r'] = ($c['r'] ? 0 : 1);
                    }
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
                // 目标卡必须属于自己（桌上叠放只叠自己的卡）；横置区的卡也要能被叠
                $tloc = null;
                foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c)
                    if ($c['i'] === $onto) { $tloc = ['zn' => $zn, 'k' => $k]; break 2; }
                if (!$tloc) break;
                $moved = 0;
                foreach ($ids as $cid) {
                    $cid = (int)$cid;
                    if ($cid === $onto) continue; // 不能把自己叠到自己上
                    // 只在自己座位内查找，禁止拖对手 hand/deck。
                    // D1：这里原本有 removeCard(...,'side',...) 的回退分支 —— side 区已删除，
                    // 该分支永远取不到卡，留着只会让人误以为侧边区还在，直接去掉。
                    $card = removeCard($r, $seat, 'deck', $cid) ?? removeCard($r, $seat, 'hand', $cid)
                          ?? removeCard($r, $seat, 'trash', $cid) ?? removeCard($r, $seat, 'exile', $cid)
                          ?? removeCard($r, $seat, 'field', $cid)
                          ?? removeCard($r, $seat, TAPPED, $cid);   // 横置区的卡也要能被拿去叠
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
                    foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$seat][$zn] as $k => $c) {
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
                    foreach (['1', '2'] as $p) foreach (array_merge(ZONES, [TAPPED]) as $zn) foreach ($r['zones'][$p][$zn] as $c)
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
                // 老快照没有 'wu'（v1.2 之前压的）→ 退回空名单，不要因为少了这个键而 Notice
                $r['warmup'] = (isset($snap['wu']) && is_array($snap['wu']))
                    ? $snap['wu'] : ['1' => [], '2' => []];
                foreach (['1', '2'] as $_p) if (!isset($r['warmup'][$_p]) || !is_array($r['warmup'][$_p])) $r['warmup'][$_p] = [];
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
                $r['warmup'] = ['1' => [], '2' => []];
                addLog($r, $seat, '请求重新开局');
                break;
            }
            case 'turnEnd': { // スタートフェーズ終了（规则 997 附近的流程）：清空本回合的ウォームアップ指定名单
                // 只清自己座位：对手的ウォームアップ是他自己的回合行为，替他清等于帮他违规多摇一次。
                $r['warmup'][$seat] = [];
                addLog($r, $seat, '回合结束，ウォームアップ计数重置');
                break;
            }
        }
    }
    if ($touched) $r['rev']++;
    return $secret;
}

/* ---------- auth ---------- */
// §12.3-③ 纵深防御：房间 JSON 里只存 token 的 sha256，明文不落盘。
// 静态目录暴露（§12 P0）由 hy4-sec 用 router.php 堵，这里负责**即使文件被下载也不可用**那层。
function tokenHash(string $t): string { return hash('sha256', $t); }

// 发/收 token 的统一入口。之所以要额外记一份 _tok，是因为从文件读进来的可能**已经是 hash**（新房间），
// 再 hash 一次就成了 hash(hash(明文))，永远对不上号 —— 必须有个「这个还是明文」的标记，旧房间才能无感自动升级。
// _tok 纯内存：saveRoom 落盘前会消费掉并 unset，sanitize 也绝不会回传。
function setToken(array &$r, string $seat, ?string $plain): void {
    $r['tokens'][$seat] = $plain;
    $r['_tok'][$seat] = $plain;
}

function seatByToken(array $r, ?string $token): string {
    if (!is_string($token) || $token === '') return 's';
    $h = tokenHash($token);
    foreach (['1', '2'] as $p) {
        $st = sstr($r['tokens'][$p] ?? '');
        if ($st === '') continue;
        // 双轨：明文（v3 之前落的旧房间）与 sha256（新房间）都接受。
        // 比较一律走 hash_equals，不能退化成 == —— 否则 token 校验会重新暴露计时侧信道。
        if (hash_equals($st, $token) || hash_equals($st, $h)) return $p;
    }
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
    setToken($r, '1', $tok);   // 明文只在内存；saveRoom 落盘时自动降级为 hash
    saveRoom($r);
    echo json_encode(['ok' => true, 'room' => $id, 'seat' => '1', 'token' => $tok]); exit;
}

if ($act === 'join') {
    $r = loadRoom(sstr($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    if (($r['pass'] ?? '') !== '' && $r['pass'] !== sstr($in['pass'] ?? '')) { unlockRoom($r); fail('密码错误'); }
    $seat = 's'; $tok = bin2hex(random_bytes(8));
    $nm = mb_substr(trim(sstr($in['player'] ?? 'P')), 0, 12) ?: 'P';
    if (!$r['tokens']['1'] || !$r['players']['1']) { $seat = '1'; $r['players']['1'] = $nm; setToken($r, '1', $tok); }
    elseif (!$r['tokens']['2'] || !$r['players']['2']) { $seat = '2'; $r['players']['2'] = $nm; setToken($r, '2', $tok); }
    else $tok = 'spectator-' . $tok;   // 观战者不占座，自然也不落任何 token
    saveRoom($r);
    echo json_encode(['ok' => true, 'room' => $r['id'], 'seat' => $seat, 'token' => $tok]); exit;
}

if ($act === 'leave') {
    // 离开房间：只解绑身份（tokens/players），房间与桌面状态一律保留。
    // 安全约束同 act=op —— room/token 只认 POST body，不读 query（token 进 URL 会落进日志/历史）。
    $r = loadRoom(sstr($in['room'] ?? ''));
    if (!$r) fail('房间不存在');
    // 不校验密码：离开是退出动作，token 本身就是凭证；且 join 端已校验过密码才发得出 token。
    // seatByToken 用 hash_equals 逐个比对，查不到即 's' —— 保证无效 token 绝不会误清任何座位。
    $seat = seatByToken($r, sstr($in['token'] ?? ''));
    if ($seat === 's') {
        // 观战者（含 spectator- 前缀）本无占座记录；无效 token 同样走这里 —— 幂等成功，
        // 且对「房间是否存在/座位是否有人」不返回任何额外信息，避免被当成探测接口。
        unlockRoom($r);
        echo json_encode(['ok' => true, 'seat' => 's']); exit;
    }
    // 仅清身份绑定；zones/tokensUi/log 等房间状态保留（上一局的牌仍在，座位可被新人接续）
    setToken($r, $seat, null);   // 走统一入口，确保 _tok 同步清空（否则 saveRoom 可能把旧明文 hash 回去）
    $r['players'][$seat] = null;
    $r['rev']++;                 // 与其他玩家的 rev 比对挂钩，否则对方轮询一直 same:true，看不到座位已空
    saveRoom($r);
    echo json_encode(['ok' => true, 'seat' => $seat]); exit;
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
