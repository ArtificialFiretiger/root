<?php
//require_once __DIR__ . '/auth.php';
//require_auth();

$currentUser = current_auth_user() ?? 'admin';
$authCsrfToken = auth_csrf_token();

header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');

$debugMode = isset($_GET['debug']) && $_GET['debug'] === '1';
if ($debugMode) {
    header('X-Robots-Tag: noindex, nofollow');
    error_reporting(E_ALL);
}

$ignoredDirs = ['node_modules'];
$disabledRaw = function_exists('ini_get') ? (string) @ini_get('disable_functions') : '';
$disabledFunctions = array_filter(array_map('trim', explode(',', strtolower($disabledRaw))));
$openBasedir = function_exists('ini_get') ? (string) @ini_get('open_basedir') : '';

$canCall = function ($fn) use ($disabledFunctions) {
    return function_exists($fn) && !in_array(strtolower($fn), $disabledFunctions, true);
};

if ($canCall('clearstatcache')) {
    clearstatcache(true);
}

$candidateRoots = [
    ['label' => '__DIR__', 'path' => __DIR__],
];

if (!empty($_SERVER['SCRIPT_FILENAME'])) {
    $candidateRoots[] = ['label' => 'dirname(SCRIPT_FILENAME)', 'path' => dirname($_SERVER['SCRIPT_FILENAME'])];
}

if ($canCall('getcwd')) {
    $cwd = @getcwd();
    if (is_string($cwd) && $cwd !== '') {
        $candidateRoots[] = ['label' => 'getcwd()', 'path' => $cwd];
    }
}

$scanRoots = [];
$seenRealPaths = [];
foreach ($candidateRoots as $candidate) {
    $path = $candidate['path'];
    if (!is_string($path) || $path === '') {
        continue;
    }
    $resolved = @realpath($path);
    $key = $resolved !== false ? $resolved : $path;
    if (!isset($seenRealPaths[$key])) {
        $seenRealPaths[$key] = true;
        $scanRoots[] = [
            'label' => $candidate['label'],
            'path' => $path,
            'realpath' => $resolved !== false ? $resolved : '(unresolved)',
            'is_dir' => @is_dir($path),
            'is_readable' => @is_readable($path),
        ];
    }
}

$foundAppsByFolder = [];
$debugReport = [
    'roots' => [],
    'errors' => [],
];

foreach ($scanRoots as $rootInfo) {
    $rootDir = $rootInfo['path'];
    $methodResults = [];
    $allRawEntries = [];

    // 1. DirectoryIterator
    if (class_exists('DirectoryIterator')) {
        $iterEntries = [];
        try {
            $iterator = new DirectoryIterator($rootDir);
            foreach ($iterator as $fileInfo) {
                if ($fileInfo->isDot()) {
                    continue;
                }
                $name = $fileInfo->getFilename();
                $iterEntries[] = $name;
                $allRawEntries[$name] = true;
            }
            $methodResults['DirectoryIterator'] = 'ok (' . count($iterEntries) . ' entries)';
        } catch (Throwable $e) {
            $methodResults['DirectoryIterator'] = 'error: ' . $e->getMessage();
            $debugReport['errors'][] = 'DirectoryIterator(' . $rootDir . '): ' . $e->getMessage();
        }
    } else {
        $methodResults['DirectoryIterator'] = 'unavailable';
    }

    // 2. opendir / readdir
    if ($canCall('opendir') && $canCall('readdir') && $canCall('closedir')) {
        $handle = @opendir($rootDir);
        if ($handle !== false) {
            $count = 0;
            while (($entry = readdir($handle)) !== false) {
                if ($entry === '.' || $entry === '..') {
                    continue;
                }
                $allRawEntries[$entry] = true;
                $count++;
            }
            closedir($handle);
            $methodResults['opendir/readdir'] = 'ok (' . $count . ' entries)';
        } else {
            $lastErr = $canCall('error_get_last') ? error_get_last() : null;
            $methodResults['opendir/readdir'] = 'failed' . ($lastErr ? ': ' . $lastErr['message'] : '');
        }
    } else {
        $methodResults['opendir/readdir'] = 'disabled';
    }

    // 3. scandir
    if ($canCall('scandir')) {
        $scanned = @scandir($rootDir);
        if (is_array($scanned)) {
            $count = 0;
            foreach ($scanned as $entry) {
                if ($entry === '.' || $entry === '..') {
                    continue;
                }
                $allRawEntries[$entry] = true;
                $count++;
            }
            $methodResults['scandir'] = 'ok (' . $count . ' entries)';
        } else {
            $lastErr = $canCall('error_get_last') ? error_get_last() : null;
            $methodResults['scandir'] = 'failed' . ($lastErr ? ': ' . $lastErr['message'] : '');
        }
    } else {
        $methodResults['scandir'] = 'disabled';
    }

    // 4. glob (with GLOB_ONLYDIR and general wildcard)
    $globOnlyDirs = [];
    if ($canCall('glob')) {
        $globAll = @glob(rtrim($rootDir, '/\\') . DIRECTORY_SEPARATOR . '*');
        $globDirs = @glob(rtrim($rootDir, '/\\') . DIRECTORY_SEPARATOR . '*', GLOB_ONLYDIR);
        if (is_array($globAll)) {
            foreach ($globAll as $fullPath) {
                $allRawEntries[basename($fullPath)] = true;
            }
        }
        if (is_array($globDirs)) {
            foreach ($globDirs as $fullPath) {
                $base = basename($fullPath);
                $globOnlyDirs[$base] = true;
                $allRawEntries[$base] = true;
            }
        }
        $methodResults['glob(*)'] = is_array($globAll) ? 'ok (' . count($globAll) . ' entries)' : 'failed';
        $methodResults['glob(GLOB_ONLYDIR)'] = is_array($globDirs) ? 'ok (' . count($globDirs) . ' dirs)' : 'failed';
    } else {
        $methodResults['glob'] = 'disabled';
    }

    $entryNames = array_keys($allRawEntries);
    natcasesort($entryNames);

    $entryDetails = [];

    foreach ($entryNames as $dir) {
        $fullPath = rtrim($rootDir, '/\\') . DIRECTORY_SEPARATOR . $dir;
        $isDir = @is_dir($fullPath);
        $isFile = @is_file($fullPath);
        $isLink = @is_link($fullPath);
        $isReadable = @is_readable($fullPath);
        $inGlobOnlyDir = isset($globOnlyDirs[$dir]);
        $permsRaw = @fileperms($fullPath);
        $perms = $permsRaw !== false ? substr(sprintf('%o', $permsRaw), -4) : 'n/a';
        $resolvedTarget = $isLink ? (@realpath($fullPath) ?: 'broken') : '';

        if (!$isDir && $inGlobOnlyDir) {
            $isDir = true;
        }

        if (!$isDir && $isLink && $resolvedTarget !== '' && $resolvedTarget !== 'broken') {
            $isDir = @is_dir($resolvedTarget);
        }

        $status = 'INCLUDED';
        $metaStatus = 'n/a';

        if ($dir === '') {
            $status = 'SKIPPED: empty name';
        } elseif ($dir[0] === '.') {
            $status = 'SKIPPED: hidden (starts with ".")';
        } elseif (in_array($dir, $ignoredDirs, true)) {
            $status = 'SKIPPED: ignoredDirs';
        } elseif (!$isDir) {
            $status = $isFile ? 'SKIPPED: file (not a directory)' : 'SKIPPED: is_dir() returned false';
        } elseif (isset($foundAppsByFolder[$dir])) {
            $status = 'SKIPPED: already listed from earlier root';
        } else {
            $metadataFile = $fullPath . DIRECTORY_SEPARATOR . 'metadata.json';

            // Default values if metadata.json is missing
            $app = [
                'folder' => $dir,
                'name' => ucwords(str_replace(['-', '_'], ' ', $dir)),
                'description' => 'No description available.'
            ];

            if (@is_file($metadataFile)) {
                if (@is_readable($metadataFile)) {
                    $json = @file_get_contents($metadataFile);
                    if (is_string($json)) {
                        // Strip UTF-8 BOM if present
                        if (strncmp($json, "\xEF\xBB\xBF", 3) === 0) {
                            $json = substr($json, 3);
                        }
                        $metadata = json_decode($json, true);

                        if (is_array($metadata)) {
                            $metaStatus = 'valid JSON';
                            if (isset($metadata['name']) && $metadata['name'] !== '') {
                                $app['name'] = (string) $metadata['name'];
                            }
                            if (isset($metadata['description']) && $metadata['description'] !== '') {
                                $app['description'] = (string) $metadata['description'];
                            }
                        } else {
                            $jsonErr = function_exists('json_last_error_msg') ? json_last_error_msg() : ('code ' . json_last_error());
                            $metaStatus = 'invalid JSON: ' . $jsonErr;
                        }
                    } else {
                        $metaStatus = 'read failed';
                    }
                } else {
                    $metaStatus = 'unreadable';
                }
            } else {
                $metaStatus = 'missing (using defaults)';
            }

            $foundAppsByFolder[$dir] = $app;
        }

        if ($debugMode) {
            $entryDetails[] = [
                'name' => $dir,
                'perms' => $perms,
                'type' => $isDir ? ($isLink ? 'symlink->dir' : 'dir') : ($isFile ? 'file' : ($isLink ? 'symlink(' . $resolvedTarget . ')' : 'unknown')),
                'readable' => $isReadable ? 'yes' : 'no',
                'metadata' => $metaStatus,
                'status' => $status,
            ];
        }
    }

    if ($debugMode) {
        $debugReport['roots'][] = [
            'info' => $rootInfo,
            'methods' => $methodResults,
            'entries' => $entryDetails,
        ];
    }
}

$dirs = array_keys($foundAppsByFolder);
natcasesort($dirs);

$apps = [];
foreach ($dirs as $dir) {
    $apps[] = $foundAppsByFolder[$dir];
}

$appCount = count($apps);
$appCountLabel = $appCount === 1 ? '1 application' : $appCount . ' applications';
?>
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="description" content="Browse and launch hosted applications from subdirectories with optional metadata.json descriptors.">
<meta property="og:title" content="App Directory">
<meta property="og:description" content="Browse and launch hosted applications from subdirectories with optional metadata.json descriptors.">

<title>App Directory</title>

<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500&family=JetBrains+Mono:wght@400;500&family=Plus+Jakarta+Sans:wght@600;700&display=swap" rel="stylesheet">

<style>
:root {
    --bg: #0b0f17;
    --surface: #121824;
    --surface-hover: #171f2e;
    --border: rgba(148, 163, 184, 0.14);
    --border-hover: rgba(148, 163, 184, 0.30);
    --divider: rgba(148, 163, 184, 0.10);
    --text-primary: #f1f5f9;
    --text-secondary: #94a3b8;
    --text-muted: #8b9bb4;
    --accent: #3b5bdb;
    --accent-hover: #4c6ef5;
    --accent-focus: #748ffc;
    --radius-card: 12px;
    --radius-control: 8px;
    --ease: cubic-bezier(0.16, 1, 0.3, 1);
}

*,
*::before,
*::after {
    box-sizing: border-box;
}

body {
    margin: 0;
    min-height: 100vh;
    padding: 56px 24px 72px;
    font-family: 'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-size: 15px;
    line-height: 1.6;
    letter-spacing: 0.005em;
    color: var(--text-primary);
    background-color: var(--bg);
    background-image: radial-gradient(ellipse 80% 50% at 50% -15%, rgba(59, 91, 219, 0.10), transparent 70%);
    -webkit-font-smoothing: antialiased;
}

.container {
    max-width: 1200px;
    margin: 0 auto;
}

.page-header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 24px;
    flex-wrap: wrap;
    padding-bottom: 24px;
    margin-bottom: 32px;
    border-bottom: 1px solid var(--divider);
}

.header-copy h1 {
    margin: 0 0 6px;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: clamp(1.75rem, 3vw, 2.25rem);
    font-weight: 700;
    line-height: 1.15;
    letter-spacing: -0.02em;
    color: var(--text-primary);
    text-wrap: balance;
}

.header-meta {
    margin: 0;
    font-size: 14px;
    color: var(--text-secondary);
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.header-count {
    font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 13px;
    color: var(--text-muted);
}

.header-actions {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
}

.search-wrap {
    position: relative;
    flex: 0 1 280px;
    min-width: 220px;
}

.logout-form {
    margin: 0;
}

.btn-signout {
    height: 40px;
    padding: 0 16px;
    border-radius: var(--radius-control);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-primary);
    font-family: inherit;
    font-size: 13px;
    font-weight: 500;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 180ms var(--ease), border-color 180ms var(--ease);
}

.btn-signout:hover {
    background: var(--surface-hover);
    border-color: var(--border-hover);
}

.btn-signout:focus-visible {
    outline: 2px solid var(--accent-focus);
    outline-offset: 2px;
}

.search-icon {
    position: absolute;
    left: 12px;
    top: 50%;
    transform: translateY(-50%);
    width: 16px;
    height: 16px;
    color: var(--text-muted);
    pointer-events: none;
}

.search-input {
    width: 100%;
    height: 40px;
    padding: 0 14px 0 38px;
    font-family: inherit;
    font-size: 14px;
    color: var(--text-primary);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-control);
    outline: none;
    transition: border-color 180ms var(--ease), background-color 180ms var(--ease);
}

.search-input::placeholder {
    color: var(--text-muted);
}

.search-input:hover {
    border-color: var(--border-hover);
}

.search-input:focus-visible {
    border-color: var(--accent-focus);
    box-shadow: 0 0 0 3px rgba(116, 143, 252, 0.22);
}

.apps {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr));
    gap: 20px;
}

.card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 24px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-height: 232px;
    transition:
        transform 180ms var(--ease),
        border-color 180ms var(--ease),
        background-color 180ms var(--ease);
}

.card:hover {
    transform: translateY(-2px);
    background: var(--surface-hover);
    border-color: var(--border-hover);
}

.card:focus-within {
    border-color: var(--accent-focus);
}

.card-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
}

.card-index {
    font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    color: var(--text-muted);
    letter-spacing: 0.04em;
}

.card-glyph {
    width: 18px;
    height: 18px;
    color: var(--text-muted);
    flex-shrink: 0;
    transition: color 180ms var(--ease);
}

.card:hover .card-glyph {
    color: var(--accent-focus);
}

.card-body {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.card h2 {
    margin: 0;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 18px;
    font-weight: 600;
    line-height: 1.3;
    letter-spacing: -0.015em;
    color: var(--text-primary);
    text-wrap: balance;
}

.card p {
    margin: 0;
    color: var(--text-secondary);
    font-size: 14px;
    line-height: 1.6;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
}

.card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-top: 16px;
    border-top: 1px solid var(--divider);
}

.card-path {
    font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
}

.card-action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 36px;
    padding: 0 14px;
    border-radius: var(--radius-control);
    background: var(--accent);
    color: #ffffff;
    text-decoration: none;
    font-size: 13px;
    font-weight: 500;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background-color 180ms var(--ease);
}

.card-action:hover {
    background: var(--accent-hover);
}

.card-action:focus-visible {
    outline: 2px solid var(--accent-focus);
    outline-offset: 2px;
}

.card-action svg {
    width: 14px;
    height: 14px;
    transition: transform 180ms var(--ease);
}

.card-action:hover svg {
    transform: translateX(2px);
}

.state-panel {
    grid-column: 1 / -1;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 48px 24px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
}

.state-panel svg {
    width: 28px;
    height: 28px;
    color: var(--text-muted);
    margin-bottom: 4px;
}

.state-panel h2 {
    margin: 0;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 17px;
    font-weight: 600;
    color: var(--text-primary);
}

.state-panel p {
    margin: 0;
    max-width: 46ch;
    font-size: 14px;
    color: var(--text-secondary);
}

.state-code {
    margin-top: 8px;
    font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    color: var(--text-muted);
}

.btn-secondary {
    margin-top: 8px;
    height: 36px;
    padding: 0 16px;
    border-radius: var(--radius-control);
    border: 1px solid var(--border-hover);
    background: transparent;
    color: var(--text-primary);
    font-family: inherit;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 180ms var(--ease), border-color 180ms var(--ease);
}

.btn-secondary:hover {
    background: var(--surface-hover);
    border-color: var(--accent-focus);
}

.btn-secondary:focus-visible {
    outline: 2px solid var(--accent-focus);
    outline-offset: 2px;
}

.hidden {
    display: none !important;
}

.debug-panel {
    margin-top: 40px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 24px;
    font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    line-height: 1.6;
    color: var(--text-secondary);
}

.debug-panel h2 {
    margin: 0 0 12px;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 16px;
    font-weight: 600;
    color: var(--text-primary);
}

.debug-panel h3 {
    margin: 20px 0 8px;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
}

.debug-kv {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 4px 16px;
    margin: 0 0 12px;
}

.debug-kv dt {
    color: var(--text-muted);
}

.debug-kv dd {
    margin: 0;
    color: var(--text-primary);
    word-break: break-all;
}

.debug-table-wrap {
    overflow-x: auto;
    margin-top: 8px;
}

.debug-table {
    width: 100%;
    border-collapse: collapse;
    text-align: left;
    font-variant-numeric: tabular-nums;
}

.debug-table th,
.debug-table td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--divider);
    white-space: nowrap;
}

.debug-table th {
    color: var(--text-muted);
    font-weight: 500;
}

.debug-ok {
    color: #4ade80;
}

.debug-skip {
    color: #fbbf24;
}

.debug-note {
    margin: 16px 0 0;
    font-family: 'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-size: 13px;
    color: var(--text-muted);
}

@media (max-width: 640px) {
    body {
        padding: 32px 16px 48px;
    }

    .page-header {
        align-items: stretch;
        gap: 16px;
        margin-bottom: 24px;
    }

    .search-wrap {
        flex: 1 1 100%;
    }

    .card {
        padding: 20px;
    }

    .card-action {
        height: 44px;
        padding: 0 16px;
    }
}

@media (prefers-reduced-motion: reduce) {
    *,
    *::before,
    *::after {
        transition-duration: 0.01ms !important;
        animation-duration: 0.01ms !important;
    }
}
</style>
</head>

<body>

<main class="container">

    <header class="page-header">
        <div class="header-copy">
            <h1>Applications</h1>
            <p class="header-meta">
                <span>Hosted directory</span>
                <span aria-hidden="true">&middot;</span>
                <span class="header-count" id="app-count"><?= htmlspecialchars($appCountLabel, ENT_QUOTES, 'UTF-8') ?></span>
                <span aria-hidden="true">&middot;</span>
                <span><?= htmlspecialchars($currentUser, ENT_QUOTES, 'UTF-8') ?></span>
            </p>
        </div>

        <div class="header-actions">
            <?php if (!empty($apps)): ?>
                <div class="search-wrap">
                    <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <circle cx="11" cy="11" r="8"></circle>
                        <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                    </svg>
                    <input
                        id="app-search"
                        class="search-input"
                        type="search"
                        placeholder="Filter applications..."
                        aria-label="Filter applications"
                        autocomplete="off"
                    >
                </div>
            <?php endif; ?>

            <form method="post" action="<?= htmlspecialchars(auth_endpoint_url(), ENT_QUOTES, 'UTF-8') ?>" class="logout-form">
                <input type="hidden" name="action" value="logout">
                <input type="hidden" name="csrf_token" value="<?= htmlspecialchars($authCsrfToken, ENT_QUOTES, 'UTF-8') ?>">
                <button type="submit" class="btn-signout">Sign out</button>
            </form>
        </div>
    </header>

    <section class="apps" aria-label="Application list">

        <?php foreach ($apps as $index => $app): ?>
            <?php
            $displayIndex = sprintf('%02d', $index + 1);
            $folderPath = '/' . $app['folder'] . '/';
            $rawSearchText = $app['name'] . ' ' . $app['description'] . ' ' . $app['folder'];
            $searchText = function_exists('mb_strtolower') ? mb_strtolower($rawSearchText, 'UTF-8') : strtolower($rawSearchText);
            ?>
            <article class="card" data-search="<?= htmlspecialchars($searchText, ENT_QUOTES, 'UTF-8') ?>">

                <div class="card-top">
                    <span class="card-index"><?= htmlspecialchars($displayIndex, ENT_QUOTES, 'UTF-8') ?></span>
                    <svg class="card-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
                    </svg>
                </div>

                <div class="card-body">
                    <h2><?= htmlspecialchars($app['name'], ENT_QUOTES, 'UTF-8') ?></h2>
                    <p><?= htmlspecialchars($app['description'], ENT_QUOTES, 'UTF-8') ?></p>
                </div>

                <div class="card-footer">
                    <span class="card-path" title="<?= htmlspecialchars($folderPath, ENT_QUOTES, 'UTF-8') ?>"><?= htmlspecialchars($folderPath, ENT_QUOTES, 'UTF-8') ?></span>
                    <a class="card-action" href="<?= htmlspecialchars(rawurlencode($app['folder']), ENT_QUOTES, 'UTF-8') ?>/">
                        <span>Open App</span>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <line x1="5" y1="12" x2="19" y2="12"></line>
                            <polyline points="12 5 19 12 12 19"></polyline>
                        </svg>
                    </a>
                </div>

            </article>
        <?php endforeach; ?>

        <?php if (empty($apps)): ?>
            <div class="state-panel">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
                </svg>
                <h2>No applications found</h2>
                <p>Add a project folder to this directory to list it here automatically. Include an optional metadata.json file to customize its title and description.</p>
                <span class="state-code">{ "name": "My App", "description": "Short summary" }</span>
            </div>
        <?php else: ?>
            <div id="no-results" class="state-panel hidden" aria-live="polite">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="8"></circle>
                    <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                </svg>
                <h2>No matching applications</h2>
                <p>Try a different name, description, or folder path.</p>
                <button type="button" id="clear-search" class="btn-secondary">Clear filter</button>
            </div>
        <?php endif; ?>

    </section>

    <?php if ($debugMode): ?>
        <?php
        $scriptMtime = @filemtime(__FILE__);
        $lastPhpError = $canCall('error_get_last') ? error_get_last() : null;
        $esc = function ($v) {
            return htmlspecialchars((string) $v, ENT_QUOTES, 'UTF-8');
        };
        ?>
        <section class="debug-panel" aria-label="Directory diagnostics">
            <h2>Directory Diagnostics</h2>
            <dl class="debug-kv">
                <dt>PHP Version</dt>
                <dd><?= $esc(PHP_VERSION) ?> (<?= $esc(php_sapi_name()) ?>)</dd>
                <dt>index.php Modified</dt>
                <dd><?= $esc($scriptMtime ? date('c', $scriptMtime) : 'unknown') ?></dd>
                <dt>DOCUMENT_ROOT</dt>
                <dd><?= $esc($_SERVER['DOCUMENT_ROOT'] ?? '(unset)') ?></dd>
                <dt>SCRIPT_FILENAME</dt>
                <dd><?= $esc($_SERVER['SCRIPT_FILENAME'] ?? '(unset)') ?></dd>
                <dt>open_basedir</dt>
                <dd><?= $esc($openBasedir !== '' ? $openBasedir : '(none)') ?></dd>
                <dt>disable_functions</dt>
                <dd><?= $esc($disabledRaw !== '' ? $disabledRaw : '(none)') ?></dd>
                <dt>Last PHP Error</dt>
                <dd><?= $esc($lastPhpError ? ($lastPhpError['message'] . ' (line ' . $lastPhpError['line'] . ')') : '(none)') ?></dd>
            </dl>

            <?php if (!empty($debugReport['errors'])): ?>
                <h3>Caught Errors</h3>
                <?php foreach ($debugReport['errors'] as $err): ?>
                    <p class="debug-skip"><?= $esc($err) ?></p>
                <?php endforeach; ?>
            <?php endif; ?>

            <?php foreach ($debugReport['roots'] as $root): ?>
                <h3>Root: <?= $esc($root['info']['label']) ?> — <?= $esc($root['info']['path']) ?></h3>
                <dl class="debug-kv">
                    <dt>realpath</dt>
                    <dd><?= $esc($root['info']['realpath']) ?></dd>
                    <dt>is_dir / is_readable</dt>
                    <dd><?= $root['info']['is_dir'] ? 'yes' : 'no' ?> / <?= $root['info']['is_readable'] ? 'yes' : 'no' ?></dd>
                    <?php foreach ($root['methods'] as $methodName => $methodStatus): ?>
                        <dt><?= $esc($methodName) ?></dt>
                        <dd><?= $esc($methodStatus) ?></dd>
                    <?php endforeach; ?>
                </dl>

                <div class="debug-table-wrap">
                    <table class="debug-table">
                        <thead>
                            <tr>
                                <th>Entry</th>
                                <th>Type</th>
                                <th>Perms</th>
                                <th>Readable</th>
                                <th>metadata.json</th>
                                <th>Result</th>
                            </tr>
                        </thead>
                        <tbody>
                            <?php if (empty($root['entries'])): ?>
                                <tr>
                                    <td colspan="6">No entries returned by any PHP directory method.</td>
                                </tr>
                            <?php else: ?>
                                <?php foreach ($root['entries'] as $entry): ?>
                                    <tr>
                                        <td><?= $esc($entry['name']) ?></td>
                                        <td><?= $esc($entry['type']) ?></td>
                                        <td><?= $esc($entry['perms']) ?></td>
                                        <td><?= $esc($entry['readable']) ?></td>
                                        <td><?= $esc($entry['metadata']) ?></td>
                                        <td class="<?= $entry['status'] === 'INCLUDED' ? 'debug-ok' : 'debug-skip' ?>"><?= $esc($entry['status']) ?></td>
                                    </tr>
                                <?php endforeach; ?>
                            <?php endif; ?>
                        </tbody>
                    </table>
                </div>
            <?php endforeach; ?>

            <p class="debug-note">Remove <code>?debug=1</code> from the URL once troubleshooting is complete (or remove this debug block before leaving the page public).</p>
        </section>
    <?php endif; ?>

</main>

<?php if (!empty($apps)): ?>
<script>
(() => {
    const input = document.getElementById('app-search');
    const countEl = document.getElementById('app-count');
    const noResults = document.getElementById('no-results');
    const clearBtn = document.getElementById('clear-search');
    const cards = Array.from(document.querySelectorAll('.card'));

    if (!input) return;

    function updateFilter() {
        const query = input.value.trim().toLowerCase();
        let visible = 0;

        for (const card of cards) {
            const haystack = card.getAttribute('data-search') || '';
            const match = !query || haystack.includes(query);
            card.classList.toggle('hidden', !match);
            if (match) visible++;
        }

        if (countEl) {
            countEl.textContent = visible === 1 ? '1 application' : `${visible} applications`;
        }

        if (noResults) {
            noResults.classList.toggle('hidden', visible > 0);
        }
    }

    input.addEventListener('input', updateFilter);

    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            input.value = '';
            updateFilter();
            input.focus();
        });
    }
})();
</script>
<?php endif; ?>

</body>
</html>
