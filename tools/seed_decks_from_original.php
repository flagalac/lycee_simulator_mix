<?php
/**
 * tools/seed_decks_from_original.php —— 把原版 LYCEE Simulator 的本地卡组导入公共卡组库
 *
 * 数据来源：原版 Unity 客户端的本地存档
 *   %USERPROFILE%\AppData\LocalLow\riki Games\Lycee Simulator\savedata.json
 *   结构 { UserName, MasterVolume, Decks: [ { DeckName, CardAssetIDs: [...], Sleeve, Playmat } ] }
 *
 * 为什么要这个脚本（而不是手写 SQL/JSON）：
 *  ① 走 store()->createDeck()，字段结构与线上完全一致（id/created_at/updated_at 由 store 生成）；
 *  ② 幂等：同名卡组已存在就跳过，重复运行不会刷出一堆副本；
 *  ③ 导入前先做合规校验（60 张 / 同卡号 ≤4 / 卡号格式 / 名字长度），不合格的卡组明确报出来而不静默写入。
 *
 * 用法：
 *   php tools/seed_decks_from_original.php [--user flagalac] [--dry-run] [--src <savedata.json>]
 *
 *   --dry-run  只校验并打印，不写库
 *   --user     卡组归属账号（默认 flagalac）
 *   --src      指定存档路径（默认 LocalLow 那份）
 */
declare(strict_types=1);

require_once __DIR__ . '/../server/config.php';
require_once __DIR__ . '/../server/store.php';

/** 官方构筑规则（规则书 96-100）：卡组 60 张、同编号 ≤4 张 */
const DECK_SIZE = 60;
const MAX_COPIES = 4;

/** 与 api.php validCardId() 完全一致，避免导入后才被前端/接口拒掉 */
function deck_card_id_ok(string $cid): bool
{
    return (bool)preg_match('/^[A-Za-z0-9]{1,4}-[0-9A-Za-z]{1,7}$/', $cid);
}

function arg(string $name, ?string $default = null): ?string
{
    global $argv;
    $i = array_search('--' . $name, $argv, true);
    if ($i === false) return $default;
    $v = $argv[$i + 1] ?? null;
    return ($v === null || substr($v, 0, 2) === '--') ? $default : $v;
}

function hasFlag(string $name): bool
{
    global $argv;
    return in_array('--' . $name, $argv, true);
}

/* ---------- 1. 定位存档 ---------- */

$defaultSrc = getenv('USERPROFILE') . '\\AppData\\LocalLow\\riki Games\\Lycee Simulator\\savedata.json';
$src = arg('src', $defaultSrc);
if (!is_file($src)) {
    fwrite(STDERR, "找不到原版存档：{$src}\n");
    fwrite(STDERR, "可用 --src <path> 指定，或确认原版游戏在本机运行过。\n");
    exit(1);
}
$raw = file_get_contents($src);
$data = json_decode((string)$raw, true);
if (!is_array($data) || !isset($data['Decks']) || !is_array($data['Decks'])) {
    fwrite(STDERR, "存档格式不符：缺少 Decks 数组。\n");
    exit(1);
}
echo "源文件：{$src}\n";
echo "原版用户名：" . ($data['UserName'] ?? '(空)') . "，卡组数：" . count($data['Decks']) . "\n\n";

/* ---------- 2. 解析 + 校验 ---------- */

$parsed = [];
$invalid = [];
foreach ($data['Decks'] as $i => $d) {
    $name = trim((string)($d['DeckName'] ?? ''));
    $cards = $d['CardAssetIDs'] ?? [];
    if (!is_array($cards)) $cards = [];
    $cards = array_values(array_map('strval', $cards));

    $problems = [];
    if ($name === '') $problems[] = '卡组名为空';
    if (mb_strlen($name) > 24) $problems[] = '卡组名超过 24 字（' . mb_strlen($name) . '）';
    if (count($cards) !== DECK_SIZE) $problems[] = '张数 ' . count($cards) . ' ≠ ' . DECK_SIZE;

    $cnt = [];
    foreach ($cards as $c) {
        if (!deck_card_id_ok($c)) { $problems[] = "卡号格式非法：{$c}"; continue; }
        $cnt[$c] = ($cnt[$c] ?? 0) + 1;
    }
    foreach ($cnt as $c => $n) {
        if ($n > MAX_COPIES) $problems[] = "同卡号超过 " . MAX_COPIES . " 张：{$c} x{$n}";
    }

    if ($problems) {
        $invalid[] = ['idx' => $i, 'name' => $name, 'problems' => $problems];
    } else {
        $parsed[] = ['name' => $name, 'cards' => $cards, 'uniq' => count($cnt)];
    }
}

foreach ($parsed as $p) {
    printf("  ✓ %-22s %d 张 / %d 种\n", $p['name'], count($p['cards']), $p['uniq']);
}
foreach ($invalid as $bad) {
    printf("  ✗ [%d] %s：%s\n", $bad['idx'], $bad['name'] ?: '(无名)', implode('；', $bad['problems']));
}
echo "\n可导入 " . count($parsed) . " 个，不合格 " . count($invalid) . " 个\n";

if (!$parsed) { echo "没有可导入的卡组。\n"; exit(0); }
if (hasFlag('dry-run')) { echo "--dry-run：未写库。\n"; exit(0); }

/* ---------- 3. 找 owner ---------- */

$username = strtolower(trim((string)arg('user', 'flagalac')));
$owner = store()->getUserByName($username);
if (!$owner) {
    fwrite(STDERR, "账号不存在：{$username}（用 --user 指定已有账号）\n");
    exit(1);
}
$uid = (string)$owner['uid'];
echo "归属账号：{$username}（{$uid}）\n";

/* ---------- 4. 幂等写入 ---------- */

$existing = [];
foreach (store()->listUserDecks($uid) as $d) $existing[(string)($d['name'] ?? '')] = true;

$created = 0; $skipped = 0;
foreach ($parsed as $p) {
    if (isset($existing[$p['name']])) { echo "  - 跳过（已存在同名）：{$p['name']}\n"; $skipped++; continue; }
    $rec = store()->createDeck([
        'owner_uid' => $uid,
        'name' => $p['name'],
        'cards' => $p['cards'],
        'visibility' => 'public',      // 目标就是公共卡组库
        'forked_from' => null,
        'copy_count' => 0,
    ]);
    printf("  + 已导入：%-22s id=%s（公开）\n", $p['name'], $rec['id']);
    $created++;
}

echo "\n完成：新增 {$created} 个，跳过 {$skipped} 个，不合格 " . count($invalid) . " 个\n";
echo "公开库现有：" . count(store()->listPublicDecks(500)) . " 个卡组\n";
