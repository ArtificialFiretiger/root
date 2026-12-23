<?php
declare(strict_types=1);

/**
 * Standalone PHP session authentication helper & login endpoint.
 *
 * To protect another PHP page (for example index.php), add these lines at the top:
 *
 *   <?php
 *   require_once __DIR__ . '/auth.php';
 *   require_auth();
 *   ?>
 *
 * Optional environment variables (always override the first-run setup file):
 *   AUTH_USERNAME       Username (defaults to "admin" when a password env var is set)
 *   AUTH_PASSWORD_HASH  Output of PHP password_hash('your-password', PASSWORD_DEFAULT)
 *   AUTH_PASSWORD       Plaintext secret from server environment (use AUTH_PASSWORD_HASH if possible)
 */

const AUTH_CONFIG_FILE = __DIR__ . '/.auth-config.php';
const AUTH_CONFIG_GUARD = "<?php http_response_code(403); exit; ?>\n";
const AUTH_MIN_PASSWORD_LEN = 8;
const AUTH_MAX_ATTEMPTS = 5;
const AUTH_LOCKOUT_SECONDS = 900; // 15 minutes
const AUTH_SESSION_TTL = 28800; // 8 hours

function auth_is_https(): bool
{
    if (!empty($_SERVER['HTTPS']) && strtolower((string) $_SERVER['HTTPS']) !== 'off') {
        return true;
    }
    if (!empty($_SERVER['HTTP_X_FORWARDED_PROTO'])) {
        $proto = strtolower(trim(explode(',', (string) $_SERVER['HTTP_X_FORWARDED_PROTO'])[0]));
        if ($proto === 'https') {
            return true;
        }
    }
    return isset($_SERVER['SERVER_PORT']) && (int) $_SERVER['SERVER_PORT'] === 443;
}

function start_auth_session(): void
{
    if (session_status() === PHP_SESSION_ACTIVE) {
        return;
    }

    if (function_exists('ini_set')) {
        @ini_set('session.use_strict_mode', '1');
        @ini_set('session.use_only_cookies', '1');
        @ini_set('session.cookie_httponly', '1');
    }

    $isHttps = auth_is_https();
    $cookieParams = [
        'lifetime' => 0,
        'path' => '/',
        'domain' => '',
        'secure' => $isHttps,
        'httponly' => true,
        'samesite' => $isHttps ? 'None' : 'Lax',
    ];

    if (PHP_VERSION_ID >= 70300) {
        session_set_cookie_params($cookieParams);
    } else {
        session_set_cookie_params(
            $cookieParams['lifetime'],
            $cookieParams['path'] . '; samesite=' . $cookieParams['samesite'],
            $cookieParams['domain'],
            $cookieParams['secure'],
            $cookieParams['httponly']
        );
    }

    session_name('app_dir_session');
    session_start();

    // Expire idle or overly old sessions.
    if (!empty($_SESSION['auth_authenticated_at'])) {
        $age = time() - (int) $_SESSION['auth_authenticated_at'];
        if ($age > AUTH_SESSION_TTL) {
            auth_clear_session_identity();
        }
    }
}

function auth_clear_session_identity(): void
{
    unset($_SESSION['auth_user'], $_SESSION['auth_authenticated_at']);
}

function auth_csrf_token(): string
{
    start_auth_session();
    if (empty($_SESSION['auth_csrf']) || !is_string($_SESSION['auth_csrf'])) {
        $_SESSION['auth_csrf'] = bin2hex(random_bytes(32));
    }
    return $_SESSION['auth_csrf'];
}

function auth_verify_csrf(?string $token): bool
{
    start_auth_session();
    if (!is_string($token) || $token === '' || empty($_SESSION['auth_csrf'])) {
        return false;
    }
    return hash_equals((string) $_SESSION['auth_csrf'], $token);
}

function auth_read_env(string $key): string
{
    $value = getenv($key);
    if ($value === false && isset($_ENV[$key])) {
        $value = $_ENV[$key];
    }
    if ($value === false && isset($_SERVER[$key])) {
        $value = $_SERVER[$key];
    }
    return is_string($value) ? trim($value) : '';
}

function auth_load_credentials(): ?array
{
    $envHash = auth_read_env('AUTH_PASSWORD_HASH');
    $envPlain = auth_read_env('AUTH_PASSWORD');
    $envUser = auth_read_env('AUTH_USERNAME');

    if ($envHash !== '' || $envPlain !== '') {
        return [
            'source' => 'env',
            'username' => $envUser !== '' ? $envUser : 'admin',
            'password_hash' => $envHash !== '' ? $envHash : null,
            'password_plain' => $envHash === '' ? $envPlain : null,
        ];
    }

    if (is_file(AUTH_CONFIG_FILE) && is_readable(AUTH_CONFIG_FILE)) {
        $raw = @file_get_contents(AUTH_CONFIG_FILE);
        if (is_string($raw) && strpos($raw, AUTH_CONFIG_GUARD) === 0) {
            $json = substr($raw, strlen(AUTH_CONFIG_GUARD));
            $data = json_decode($json, true);
            if (
                is_array($data) &&
                !empty($data['username']) &&
                is_string($data['username']) &&
                !empty($data['password_hash']) &&
                is_string($data['password_hash'])
            ) {
                return [
                    'source' => 'file',
                    'username' => $data['username'],
                    'password_hash' => $data['password_hash'],
                    'password_plain' => null,
                ];
            }
        }
    }

    return null;
}

function auth_save_initial_credentials(string $username, string $password): ?string
{
    if (auth_load_credentials() !== null) {
        return 'An account is already configured.';
    }

    $hash = password_hash($password, PASSWORD_DEFAULT);
    if ($hash === false) {
        return 'Unable to hash password on this server.';
    }

    $payload = AUTH_CONFIG_GUARD . json_encode([
        'username' => $username,
        'password_hash' => $hash,
        'created_at' => gmdate('c'),
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);

    $handle = @fopen(AUTH_CONFIG_FILE, 'x');
    if ($handle === false) {
        return 'Setup is already locked or this directory is not writable by PHP.';
    }

    $written = false;
    if (flock($handle, LOCK_EX)) {
        $written = fwrite($handle, $payload) !== false;
        fflush($handle);
        flock($handle, LOCK_UN);
    }
    fclose($handle);

    if (!$written) {
        @unlink(AUTH_CONFIG_FILE);
        return 'Failed to write credentials file.';
    }

    @chmod(AUTH_CONFIG_FILE, 0600);
    return null;
}

function auth_verify_credentials(string $username, string $password): bool
{
    $creds = auth_load_credentials();
    if ($creds === null) {
        return false;
    }

    $userMatch = hash_equals(strtolower($creds['username']), strtolower($username));

    if ($creds['password_hash'] !== null) {
        $passMatch = password_verify($password, $creds['password_hash']);
    } else {
        $passMatch = hash_equals((string) $creds['password_plain'], $password);
    }

    return $userMatch && $passMatch;
}

function auth_rate_limit_file(): string
{
    $ip = isset($_SERVER['REMOTE_ADDR']) ? (string) $_SERVER['REMOTE_ADDR'] : 'unknown';
    $key = hash('sha256', __FILE__ . '|' . $ip);
    return rtrim(sys_get_temp_dir(), '/\\') . DIRECTORY_SEPARATOR . 'app_dir_auth_' . substr($key, 0, 24) . '.json';
}

function auth_rate_limit_state(): array
{
    $now = time();
    $default = ['count' => 0, 'window_start' => $now, 'locked_until' => 0];
    $file = auth_rate_limit_file();

    if (!is_file($file) || !is_readable($file)) {
        return $default;
    }

    $raw = @file_get_contents($file);
    $data = is_string($raw) ? json_decode($raw, true) : null;
    if (!is_array($data)) {
        return $default;
    }

    $lockedUntil = isset($data['locked_until']) ? (int) $data['locked_until'] : 0;
    $windowStart = isset($data['window_start']) ? (int) $data['window_start'] : $now;

    if ($lockedUntil > 0 && $lockedUntil <= $now) {
        return $default;
    }
    if ($lockedUntil === 0 && ($now - $windowStart) > AUTH_LOCKOUT_SECONDS) {
        return $default;
    }

    return [
        'count' => isset($data['count']) ? (int) $data['count'] : 0,
        'window_start' => $windowStart,
        'locked_until' => $lockedUntil,
    ];
}

function auth_record_failure(): void
{
    $state = auth_rate_limit_state();
    $now = time();
    $state['count']++;

    if ($state['count'] >= AUTH_MAX_ATTEMPTS) {
        $state['locked_until'] = $now + AUTH_LOCKOUT_SECONDS;
    }

    @file_put_contents(auth_rate_limit_file(), json_encode($state), LOCK_EX);
}

function auth_clear_failures(): void
{
    $file = auth_rate_limit_file();
    if (is_file($file)) {
        @unlink($file);
    }
}

function auth_base_path(): string
{
    $authDir = realpath(__DIR__);
    $docRoot = !empty($_SERVER['DOCUMENT_ROOT']) ? realpath((string) $_SERVER['DOCUMENT_ROOT']) : false;

    if ($authDir !== false && $docRoot !== false) {
        $normAuth = rtrim(str_replace('\\', '/', $authDir), '/');
        $normDoc = rtrim(str_replace('\\', '/', $docRoot), '/');

        if ($normAuth === $normDoc) {
            return '/';
        }

        if ($normDoc === '' || strpos($normAuth, $normDoc . '/') === 0) {
            $rel = substr($normAuth, strlen($normDoc));
            return '/' . trim($rel, '/') . '/';
        }
    }

    if ($authDir !== false && !empty($_SERVER['SCRIPT_FILENAME']) && !empty($_SERVER['SCRIPT_NAME'])) {
        $scriptDir = realpath(dirname((string) $_SERVER['SCRIPT_FILENAME']));
        if ($scriptDir !== false) {
            $normAuth = rtrim(str_replace('\\', '/', $authDir), '/');
            $normScript = rtrim(str_replace('\\', '/', $scriptDir), '/');

            if ($normScript === $normAuth) {
                $urlDir = str_replace('\\', '/', dirname((string) $_SERVER['SCRIPT_NAME']));
                return $urlDir === '/' || $urlDir === '.' ? '/' : '/' . trim($urlDir, '/') . '/';
            }

            if (strpos($normScript, $normAuth . '/') === 0) {
                $extra = trim(substr($normScript, strlen($normAuth)), '/');
                $depth = $extra === '' ? 0 : count(explode('/', $extra));
                $urlDir = trim(str_replace('\\', '/', dirname((string) $_SERVER['SCRIPT_NAME'])), '/');
                $parts = $urlDir === '' || $urlDir === '.' ? [] : explode('/', $urlDir);
                if (count($parts) >= $depth) {
                    $baseParts = array_slice($parts, 0, count($parts) - $depth);
                    return empty($baseParts) ? '/' : '/' . implode('/', $baseParts) . '/';
                }
            }
        }
    }

    return '/';
}

function auth_endpoint_url(): string
{
    return auth_base_path() . 'auth.php';
}

function auth_sanitize_redirect(?string $target): string
{
    $fallback = auth_base_path();
    if (!is_string($target)) {
        return $fallback;
    }
    $target = trim($target);
    if (
        $target === '' ||
        $target[0] !== '/' ||
        (isset($target[1]) && ($target[1] === '/' || $target[1] === '\\')) ||
        strpos($target, '\\') !== false ||
        preg_match('/[\r\n]/', $target)
    ) {
        return $fallback;
    }
    return $target;
}

function is_authenticated(): bool
{
    start_auth_session();
    return !empty($_SESSION['auth_user']) && is_string($_SESSION['auth_user']);
}

function current_auth_user(): ?string
{
    return is_authenticated() ? (string) $_SESSION['auth_user'] : null;
}

function auth_logout(): void
{
    start_auth_session();
    $_SESSION = [];

    if (ini_get('session.use_cookies')) {
        $params = session_get_cookie_params();
        setcookie(
            session_name(),
            '',
            time() - 42000,
            $params['path'],
            $params['domain'],
            (bool) $params['secure'],
            (bool) $params['httponly']
        );
    }

    session_destroy();
}

function require_auth(?string $loginPath = null): void
{
    if (is_authenticated()) {
        return;
    }

    $targetLogin = ($loginPath !== null && $loginPath !== '') ? $loginPath : auth_endpoint_url();
    $currentUri = isset($_SERVER['REQUEST_URI']) ? auth_sanitize_redirect((string) $_SERVER['REQUEST_URI']) : auth_base_path();
    $separator = strpos($targetLogin, '?') === false ? '?' : '&';
    header('Location: ' . $targetLogin . $separator . 'next=' . rawurlencode($currentUri));
    exit;
}

function auth_esc(string $value): string
{
    return htmlspecialchars($value, ENT_QUOTES, 'UTF-8');
}

// Run the web endpoint only when auth.php is requested directly.
$isDirectRequest = !empty($_SERVER['SCRIPT_FILENAME'])
    ? realpath((string) $_SERVER['SCRIPT_FILENAME']) === realpath(__FILE__)
    : (count(get_included_files()) === 1);

if ($isDirectRequest) {
    header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
    header('Pragma: no-cache');
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: same-origin');

    start_auth_session();

    $credentials = auth_load_credentials();
    $needsSetup = $credentials === null;
    $error = '';
    $notice = '';
    $authUrl = auth_endpoint_url();
    $next = auth_sanitize_redirect($_POST['next'] ?? $_GET['next'] ?? auth_base_path());
    $usernameInput = '';

    $requestMethod = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));

    if ($requestMethod === 'POST') {
        $action = isset($_POST['action']) ? (string) $_POST['action'] : 'login';
        $csrf = isset($_POST['csrf_token']) ? (string) $_POST['csrf_token'] : '';

        if (!auth_verify_csrf($csrf)) {
            $error = 'Your session expired. Please refresh and try again.';
        } elseif ($action === 'logout') {
            auth_logout();
            start_auth_session();
            session_regenerate_id(true);
            $notice = 'You have been signed out.';
            $credentials = auth_load_credentials();
            $needsSetup = $credentials === null;
        } elseif ($action === 'setup' && $needsSetup) {
            $usernameInput = trim((string) ($_POST['username'] ?? ''));
            $password = (string) ($_POST['password'] ?? '');
            $confirm = (string) ($_POST['password_confirm'] ?? '');

            if ($usernameInput === '' || !preg_match('/^[a-zA-Z0-9._@-]{3,64}$/', $usernameInput)) {
                $error = 'Username must be 3–64 characters using letters, numbers, or . _ @ -';
            } elseif (strlen($password) < AUTH_MIN_PASSWORD_LEN) {
                $error = 'Password must be at least ' . AUTH_MIN_PASSWORD_LEN . ' characters long.';
            } elseif (!hash_equals($password, $confirm)) {
                $error = 'Passwords do not match.';
            } else {
                $saveError = auth_save_initial_credentials($usernameInput, $password);
                if ($saveError !== null) {
                    $error = $saveError;
                } else {
                    session_regenerate_id(true);
                    $_SESSION['auth_user'] = $usernameInput;
                    $_SESSION['auth_authenticated_at'] = time();
                    $_SESSION['auth_csrf'] = bin2hex(random_bytes(32));
                    header('Location: ' . $next);
                    exit;
                }
            }
        } elseif ($action === 'login' && !$needsSetup) {
            $rate = auth_rate_limit_state();
            $usernameInput = trim((string) ($_POST['username'] ?? ''));
            $password = (string) ($_POST['password'] ?? '');

            if ($rate['locked_until'] > time()) {
                $remainingMins = max(1, (int) ceil(($rate['locked_until'] - time()) / 60));
                $error = 'Too many failed attempts. Try again in ' . $remainingMins . ' minute' . ($remainingMins === 1 ? '' : 's') . '.';
            } elseif ($usernameInput === '' || $password === '') {
                $error = 'Enter both your username and password.';
            } elseif (auth_verify_credentials($usernameInput, $password)) {
                auth_clear_failures();
                session_regenerate_id(true);
                $_SESSION['auth_user'] = $credentials['username'];
                $_SESSION['auth_authenticated_at'] = time();
                $_SESSION['auth_csrf'] = bin2hex(random_bytes(32));
                header('Location: ' . $next);
                exit;
            } else {
                auth_record_failure();
                usleep(250000);
                $error = 'Invalid username or password.';
            }
        } else {
            $error = 'Unsupported authentication request.';
        }
    }

    $authenticatedUser = current_auth_user();
    $csrfToken = auth_csrf_token();
    $pageTitle = $authenticatedUser !== null
        ? 'Account'
        : ($needsSetup ? 'Set Up Account' : 'Sign In');
    ?>
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title><?= auth_esc($pageTitle) ?> · App Directory</title>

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
    --danger-bg: rgba(220, 38, 38, 0.12);
    --danger-border: rgba(248, 113, 113, 0.35);
    --danger-text: #fca5a5;
    --notice-bg: rgba(22, 163, 74, 0.12);
    --notice-border: rgba(74, 222, 128, 0.32);
    --notice-text: #86efac;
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
    padding: 32px 16px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: 'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-size: 15px;
    line-height: 1.5;
    color: var(--text-primary);
    background-color: var(--bg);
    background-image: radial-gradient(ellipse 80% 50% at 50% -15%, rgba(59, 91, 219, 0.10), transparent 70%);
    -webkit-font-smoothing: antialiased;
}

.auth-card {
    width: 100%;
    max-width: 420px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 32px;
    display: flex;
    flex-direction: column;
    gap: 24px;
}

.auth-header h1 {
    margin: 0 0 6px;
    font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 24px;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.02em;
    color: var(--text-primary);
}

.auth-header p {
    margin: 0;
    font-size: 14px;
    color: var(--text-secondary);
}

.alert {
    padding: 12px 14px;
    border-radius: var(--radius-control);
    font-size: 13px;
    line-height: 1.45;
}

.alert-error {
    background: var(--danger-bg);
    border: 1px solid var(--danger-border);
    color: var(--danger-text);
}

.alert-notice {
    background: var(--notice-bg);
    border: 1px solid var(--notice-border);
    color: var(--notice-text);
}

.auth-form {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.field label {
    font-size: 13px;
    font-weight: 500;
    color: var(--text-primary);
}

.field input {
    width: 100%;
    height: 42px;
    padding: 0 12px;
    font-family: inherit;
    font-size: 14px;
    color: var(--text-primary);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-control);
    outline: none;
    transition: border-color 180ms var(--ease), box-shadow 180ms var(--ease);
}

.field input:hover {
    border-color: var(--border-hover);
}

.field input:focus-visible {
    border-color: var(--accent-focus);
    box-shadow: 0 0 0 3px rgba(116, 143, 252, 0.22);
}

.btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 42px;
    padding: 0 18px;
    border-radius: var(--radius-control);
    font-family: inherit;
    font-size: 14px;
    font-weight: 500;
    text-decoration: none;
    cursor: pointer;
    border: 1px solid transparent;
    transition: background-color 180ms var(--ease), border-color 180ms var(--ease);
}

.btn:focus-visible {
    outline: 2px solid var(--accent-focus);
    outline-offset: 2px;
}

.btn-primary {
    background: var(--accent);
    color: #ffffff;
}

.btn-primary:hover {
    background: var(--accent-hover);
}

.btn-secondary {
    background: transparent;
    border-color: var(--border-hover);
    color: var(--text-primary);
}

.btn-secondary:hover {
    background: var(--surface-hover);
    border-color: var(--accent-focus);
}

.signed-in-user {
    font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 13px;
    color: var(--text-primary);
}

.actions-row {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.auth-footer {
    padding-top: 16px;
    border-top: 1px solid var(--divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
    color: var(--text-muted);
}

.auth-footer a {
    color: var(--text-secondary);
    text-decoration: none;
}

.auth-footer a:hover {
    color: var(--text-primary);
    text-decoration: underline;
}

@media (max-width: 480px) {
    .auth-card {
        padding: 24px 20px;
    }

    .field input,
    .btn {
        height: 44px;
    }
}

@media (prefers-reduced-motion: reduce) {
    *,
    *::before,
    *::after {
        transition-duration: 0.01ms !important;
    }
}
</style>
</head>
<body>

<main class="auth-card">
    <?php if ($authenticatedUser !== null): ?>
        <header class="auth-header">
            <h1>Signed in</h1>
            <p>Active account: <span class="signed-in-user"><?= auth_esc($authenticatedUser) ?></span></p>
        </header>

        <?php if ($notice !== ''): ?>
            <div class="alert alert-notice" role="status"><?= auth_esc($notice) ?></div>
        <?php endif; ?>

        <div class="actions-row">
            <a class="btn btn-primary" href="<?= auth_esc($next) ?>">Open App Directory</a>
            <form method="post" action="<?= auth_esc($authUrl) ?>" class="auth-form">
                <input type="hidden" name="action" value="logout">
                <input type="hidden" name="csrf_token" value="<?= auth_esc($csrfToken) ?>">
                <button type="submit" class="btn btn-secondary">Sign out</button>
            </form>
        </div>
    <?php elseif ($needsSetup): ?>
        <header class="auth-header">
            <h1>Create admin account</h1>
            <p>Set your username and password to enable sign-in for this directory.</p>
        </header>

        <?php if ($error !== ''): ?>
            <div class="alert alert-error" role="alert"><?= auth_esc($error) ?></div>
        <?php endif; ?>

        <form method="post" action="<?= auth_esc($authUrl) ?>" class="auth-form" autocomplete="off">
            <input type="hidden" name="action" value="setup">
            <input type="hidden" name="csrf_token" value="<?= auth_esc($csrfToken) ?>">
            <input type="hidden" name="next" value="<?= auth_esc($next) ?>">

            <div class="field">
                <label for="setup-username">Username</label>
                <input
                    id="setup-username"
                    name="username"
                    type="text"
                    required
                    minlength="3"
                    maxlength="64"
                    pattern="[a-zA-Z0-9._@-]{3,64}"
                    autocomplete="username"
                    value="<?= auth_esc($usernameInput) ?>"
                >
            </div>

            <div class="field">
                <label for="setup-password">Password</label>
                <input
                    id="setup-password"
                    name="password"
                    type="password"
                    required
                    minlength="<?= AUTH_MIN_PASSWORD_LEN ?>"
                    autocomplete="new-password"
                >
            </div>

            <div class="field">
                <label for="setup-confirm">Confirm password</label>
                <input
                    id="setup-confirm"
                    name="password_confirm"
                    type="password"
                    required
                    minlength="<?= AUTH_MIN_PASSWORD_LEN ?>"
                    autocomplete="new-password"
                >
            </div>

            <button type="submit" class="btn btn-primary">Save and sign in</button>
        </form>

        <footer class="auth-footer">
            <span>First-run setup</span>
            <span>Locked after first save</span>
        </footer>
    <?php else: ?>
        <header class="auth-header">
            <h1>Sign in</h1>
            <p>Enter your credentials to access the hosted directory.</p>
        </header>

        <?php if ($error !== ''): ?>
            <div class="alert alert-error" role="alert"><?= auth_esc($error) ?></div>
        <?php endif; ?>

        <?php if ($notice !== ''): ?>
            <div class="alert alert-notice" role="status"><?= auth_esc($notice) ?></div>
        <?php endif; ?>

        <form method="post" action="<?= auth_esc($authUrl) ?>" class="auth-form">
            <input type="hidden" name="action" value="login">
            <input type="hidden" name="csrf_token" value="<?= auth_esc($csrfToken) ?>">
            <input type="hidden" name="next" value="<?= auth_esc($next) ?>">

            <div class="field">
                <label for="login-username">Username</label>
                <input
                    id="login-username"
                    name="username"
                    type="text"
                    required
                    autocomplete="username"
                    value="<?= auth_esc($usernameInput) ?>"
                >
            </div>

            <div class="field">
                <label for="login-password">Password</label>
                <input
                    id="login-password"
                    name="password"
                    type="password"
                    required
                    autocomplete="current-password"
                >
            </div>

            <button type="submit" class="btn btn-primary">Sign in</button>
        </form>

        <footer class="auth-footer">
            <span>Protected session</span>
            <span>App Directory</span>
        </footer>
    <?php endif; ?>
</main>

</body>
</html>
<?php
}
