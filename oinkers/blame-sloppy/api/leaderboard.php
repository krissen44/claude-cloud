<?php
/**
 * Blame Sloppy – Sack Throw: shared leaderboard.
 *
 * No database needed: everything lives in one JSON file in api/data/
 * (protected by .htaccess and a ".ht" file name, which Apache/LiteSpeed never serve).
 *
 *   GET  api/leaderboard.php            -> { ok, top:[{name,total,games,best}], players }
 *   POST api/leaderboard.php  (JSON)    -> adds one finished game to a player's total
 *        { name, token, score, gid, throws, hits, sloppy }
 *
 * A name is claimed by the first browser that uses it (random token stored in that
 * browser); other browsers get 409 name_taken. Scores are sanity-checked, not proven:
 * it is a fun board and the prize is nothing anyway (reason: Blame Sloppy).
 *
 * Moderation: set ADMIN_KEY below, then  api/leaderboard.php?admin=KEY&delete=Name
 */
declare(strict_types=1);

const ADMIN_KEY   = '';      // empty = admin off. Set a long random string to enable deleting names.
const TOP_N       = 100;     // rows returned
const MAX_SCORE   = 20000;   // per game
const MIN_SCORE   = -5000;
const MAX_THROWS  = 400;     // 60 s round, 0.26 s cooldown -> ~230 max
const NAME_WAIT   = 20;      // seconds between two games of the same name (a round lasts 60 s)
const IP_WAIT     = 3;       // seconds between two submissions from one IP

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

function out(int $code, array $data): void {
    http_response_code($code);
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

$dir = __DIR__ . '/data';
if (!is_dir($dir) && !@mkdir($dir, 0755, true)) out(500, ['ok' => false, 'error' => 'storage']);
if (!file_exists($dir . '/.htaccess')) @file_put_contents($dir . '/.htaccess', "Require all denied\nDeny from all\n");
if (!file_exists($dir . '/index.html')) @file_put_contents($dir . '/index.html', '');
$file = $dir . '/.htleaderboard.json';

$lock = @fopen($dir . '/.htlock', 'c');
if (!$lock) out(500, ['ok' => false, 'error' => 'storage']);

function load(string $file): array {
    $db = is_file($file) ? json_decode((string)file_get_contents($file), true) : null;
    if (!is_array($db)) $db = [];
    $db += ['players' => [], 'ip' => [], 'gids' => [], 'salt' => ''];
    if ($db['salt'] === '') $db['salt'] = bin2hex(random_bytes(16));
    return $db;
}
function save(string $file, array $db): bool {
    $tmp = $file . '.tmp';
    if (@file_put_contents($tmp, json_encode($db, JSON_UNESCAPED_UNICODE)) === false) return false;
    return @rename($tmp, $file);
}
function ranked(array $db): array {
    $rows = array_values(array_map(fn($p) => [
        'name' => $p['name'], 'total' => $p['total'], 'games' => $p['games'], 'best' => $p['best'],
    ], $db['players']));
    usort($rows, fn($a, $b) => [$b['total'], $b['best']] <=> [$a['total'], $a['best']]);
    return $rows;
}
function key_of(string $name): string { return mb_strtolower($name, 'UTF-8'); }

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

/* ---------- read ---------- */
if ($method === 'GET') {
    flock($lock, LOCK_SH);
    $db = load($file);
    flock($lock, LOCK_UN);

    if (ADMIN_KEY !== '' && isset($_GET['admin'], $_GET['delete']) && hash_equals(ADMIN_KEY, (string)$_GET['admin'])) {
        flock($lock, LOCK_EX);
        $db = load($file);
        $k = key_of(trim((string)$_GET['delete']));
        $found = isset($db['players'][$k]);
        unset($db['players'][$k]);
        save($file, $db);
        flock($lock, LOCK_UN);
        out(200, ['ok' => true, 'deleted' => $found]);
    }

    $rows = ranked($db);
    out(200, ['ok' => true, 'top' => array_slice($rows, 0, TOP_N), 'players' => count($rows)]);
}

if ($method !== 'POST') out(405, ['ok' => false, 'error' => 'method']);

/* ---------- write: validate input ---------- */
$in = json_decode((string)file_get_contents('php://input', false, null, 0, 4096), true);
if (!is_array($in)) out(400, ['ok' => false, 'error' => 'bad_json']);

$name   = preg_replace('/\s+/u', ' ', trim((string)($in['name'] ?? '')));
$token  = (string)($in['token'] ?? '');
$gid    = (string)($in['gid'] ?? '');
$score  = $in['score'] ?? null;
$throws = $in['throws'] ?? null;
$hits   = $in['hits'] ?? null;
$sloppy = $in['sloppy'] ?? null;

$len = mb_strlen((string)$name, 'UTF-8');
if ($len < 2 || $len > 16 || !preg_match('/^[\p{L}\p{N} _.\-]+$/u', (string)$name)) out(400, ['ok' => false, 'error' => 'bad_name']);
if (!preg_match('/^[a-f0-9]{32}$/', $token)) out(400, ['ok' => false, 'error' => 'bad_token']);
if (!preg_match('/^[a-f0-9]{16,32}$/', $gid)) out(400, ['ok' => false, 'error' => 'bad_game']);
foreach ([$score, $throws, $hits, $sloppy] as $v) if (!is_int($v)) out(400, ['ok' => false, 'error' => 'bad_numbers']);
if ($score < MIN_SCORE || $score > MAX_SCORE || $throws < 0 || $throws > MAX_THROWS
    || $hits < 0 || $hits > $throws || $sloppy < 0 || $sloppy > $hits
    || $score > ($hits - $sloppy) * 250 + $sloppy * 500       // best case: every hit a x5 large green
    || $score < -50 * $hits) {                                // worst case: every hit a large red
    out(422, ['ok' => false, 'error' => 'implausible']);
}

/* ---------- write: store ---------- */
flock($lock, LOCK_EX);
$db  = load($file);
$now = time();
$k   = key_of((string)$name);
$ip  = substr(hash('sha256', ($_SERVER['REMOTE_ADDR'] ?? '') . $db['salt']), 0, 16);
$th  = hash('sha256', $token . $db['salt']);

// drop stale rate-limit entries
foreach ($db['ip'] as $h => $t) if ($now - $t > 3600) unset($db['ip'][$h]);

$p = $db['players'][$k] ?? null;
if ($p !== null && !hash_equals($p['token'], $th)) { flock($lock, LOCK_UN); out(409, ['ok' => false, 'error' => 'name_taken']); }

if (in_array($gid, $db['gids'], true)) {               // same game sent twice: no double points
    flock($lock, LOCK_UN);
    $rows = ranked($db);
    $rank = 1 + (int)array_search($p['name'] ?? $name, array_column($rows, 'name'), true);
    out(200, ['ok' => true, 'duplicate' => true, 'entry' => ['name' => $p['name'], 'total' => $p['total'], 'games' => $p['games'], 'best' => $p['best']], 'rank' => $rank]);
}
if (($p !== null && $now - $p['last'] < NAME_WAIT) || (isset($db['ip'][$ip]) && $now - $db['ip'][$ip] < IP_WAIT)) {
    flock($lock, LOCK_UN); out(429, ['ok' => false, 'error' => 'slow_down']);
}

if ($p === null) $p = ['name' => $name, 'token' => $th, 'total' => 0, 'games' => 0, 'best' => null, 'first' => $now];
$p['name']  = $name;                                   // latest spelling wins
$p['total'] += $score;
$p['games'] += 1;
$p['best']  = $p['best'] === null ? $score : max($p['best'], $score);
$p['last']  = $now;
$db['players'][$k] = $p;
$db['ip'][$ip] = $now;
$db['gids'][] = $gid;
if (count($db['gids']) > 500) $db['gids'] = array_slice($db['gids'], -500);

if (!save($file, $db)) { flock($lock, LOCK_UN); out(500, ['ok' => false, 'error' => 'storage']); }
flock($lock, LOCK_UN);

$rows = ranked($db);
$rank = 1 + (int)array_search($name, array_column($rows, 'name'), true);
out(200, [
    'ok' => true,
    'entry' => ['name' => $p['name'], 'total' => $p['total'], 'games' => $p['games'], 'best' => $p['best']],
    'rank' => $rank,
]);
