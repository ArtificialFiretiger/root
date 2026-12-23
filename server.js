import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const IGNORED_DIRS = new Set(['node_modules']);
const SESSION_COOKIE_NAME = 'app_dir_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const AUTH_MIN_PASSWORD_LEN = 8;
const AUTH_MAX_ATTEMPTS = 5;
const AUTH_LOCKOUT_MS = 15 * 60 * 1000;

// In-memory state for Node preview runtime (PHP host persists in .auth-config.php & PHP sessions).
const sessions = new Map();
const loginAttempts = new Map();
let claimedAccount = null;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatFolderName(folder) {
  return folder
    .replace(/[-_]/g, ' ')
    .replace(/(?:^|\s)\S/g, (char) => char.toUpperCase());
}

function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return result;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = req.get('x-forwarded-proto');
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return false;
}

function buildCookieString(name, value, isHttps, maxAgeSeconds = null) {
  const attrs = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly'];
  if (isHttps) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  if (typeof maxAgeSeconds === 'number') {
    attrs.push(`Max-Age=${maxAgeSeconds}`);
  }
  return attrs.join('; ');
}

function getOrCreateSession(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  const existingId = cookies[SESSION_COOKIE_NAME];
  const now = Date.now();

  if (existingId && sessions.has(existingId)) {
    const session = sessions.get(existingId);
    if (session.authenticatedAt && now - session.authenticatedAt > SESSION_TTL_MS) {
      session.user = null;
      session.authenticatedAt = null;
    }
    return session;
  }

  const id = crypto.randomBytes(32).toString('hex');
  const session = {
    id,
    user: null,
    authenticatedAt: null,
    csrfToken: crypto.randomBytes(32).toString('hex'),
  };
  sessions.set(id, session);
  res.append('Set-Cookie', buildCookieString(SESSION_COOKIE_NAME, id, isHttpsRequest(req)));
  return session;
}

function rotateSession(req, res, oldSession, user) {
  if (oldSession && oldSession.id) {
    sessions.delete(oldSession.id);
  }
  const id = crypto.randomBytes(32).toString('hex');
  const session = {
    id,
    user: user || null,
    authenticatedAt: user ? Date.now() : null,
    csrfToken: crypto.randomBytes(32).toString('hex'),
  };
  sessions.set(id, session);
  res.append('Set-Cookie', buildCookieString(SESSION_COOKIE_NAME, id, isHttpsRequest(req)));
  return session;
}

function sanitizeRedirect(target) {
  if (typeof target !== 'string') return '/';
  const trimmed = target.trim();
  if (
    trimmed === '' ||
    trimmed[0] !== '/' ||
    (trimmed.length > 1 && (trimmed[1] === '/' || trimmed[1] === '\\')) ||
    trimmed.includes('\\') ||
    /[\r\n]/.test(trimmed)
  ) {
    return '/';
  }
  return trimmed;
}

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPasswordScrypt(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPasswordScrypt(password, stored) {
  const [salt, expectedHex] = String(stored).split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function getConfiguredCredentials() {
  const envUser = (process.env.AUTH_USERNAME || '').trim() || 'admin';
  const envPass = (process.env.AUTH_PASSWORD || '').trim();
  const envHash = (process.env.AUTH_PASSWORD_HASH || '').trim();

  if (envPass) {
    return {
      source: 'env-plain',
      username: envUser,
      passwordPlain: envPass,
      scryptHash: null,
    };
  }

  if (envHash && envHash.includes(':') && !envHash.startsWith('$')) {
    return {
      source: 'env-scrypt',
      username: envUser,
      passwordPlain: null,
      scryptHash: envHash,
    };
  }

  if (claimedAccount) {
    return claimedAccount;
  }

  return null;
}

function verifyLoginCredentials(username, password) {
  const creds = getConfiguredCredentials();
  if (!creds) return null;

  const userOk = safeTimingEqual(creds.username.toLowerCase(), String(username).toLowerCase());
  if (!userOk) return null;

  if (creds.scryptHash) {
    return verifyPasswordScrypt(password, creds.scryptHash) ? creds.username : null;
  }
  if (creds.passwordPlain != null) {
    return safeTimingEqual(creds.passwordPlain, password) ? creds.username : null;
  }
  return null;
}

function isSameOriginPost(req) {
  const origin = req.get('origin');
  if (!origin) {
    // Allow form submissions without Origin only if X-Requested-With is set or referer matches host
    const referer = req.get('referer');
    if (!referer) return Boolean(req.get('x-requested-with'));
    try {
      const refHost = new URL(referer).host;
      const expectedHost = req.get('x-forwarded-host') || req.get('host');
      return Boolean(expectedHost && refHost === expectedHost);
    } catch {
      return false;
    }
  }
  try {
    const originHost = new URL(origin).host;
    const expectedHost = req.get('x-forwarded-host') || req.get('host');
    return Boolean(expectedHost && originHost === expectedHost);
  } catch {
    return false;
  }
}

function getRateLimitState(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry) return { count: 0, windowStart: now, lockedUntil: 0 };
  if (entry.lockedUntil > 0 && entry.lockedUntil <= now) {
    loginAttempts.delete(ip);
    return { count: 0, windowStart: now, lockedUntil: 0 };
  }
  if (entry.lockedUntil === 0 && now - entry.windowStart > AUTH_LOCKOUT_MS) {
    loginAttempts.delete(ip);
    return { count: 0, windowStart: now, lockedUntil: 0 };
  }
  return entry;
}

function recordLoginFailure(ip) {
  const state = getRateLimitState(ip);
  state.count += 1;
  if (state.count >= AUTH_MAX_ATTEMPTS) {
    state.lockedUntil = Date.now() + AUTH_LOCKOUT_MS;
  }
  loginAttempts.set(ip, state);
}

async function listAppDirectories() {
  const entries = await fs.readdir(ROOT_DIR, { withFileTypes: true });
  const dirs = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) {
      continue;
    }

    if (entry.isDirectory()) {
      dirs.push(entry.name);
    } else if (entry.isSymbolicLink()) {
      try {
        const stats = await fs.stat(path.join(ROOT_DIR, entry.name));
        if (stats.isDirectory()) {
          dirs.push(entry.name);
        }
      } catch {
        // Ignore broken symlinks.
      }
    }
  }

  return dirs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

async function getApps() {
  const dirs = await listAppDirectories();
  const apps = [];

  for (const dir of dirs) {
    const app = {
      folder: dir,
      name: formatFolderName(dir),
      description: 'No description available.',
    };

    const metadataPath = path.join(ROOT_DIR, dir, 'metadata.json');

    try {
      const raw = await fs.readFile(metadataPath, 'utf-8');
      const metadata = JSON.parse(raw);

      if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
        if (metadata.name != null) {
          app.name = String(metadata.name);
        }
        if (metadata.description != null) {
          app.description = String(metadata.description);
        }
      }
    } catch {
      // Missing or invalid metadata.json falls back to defaults.
    }

    apps.push(app);
  }

  return apps;
}

function renderAuthPage({ authenticatedUser, needsSetup, error, notice, nextUrl, usernameInput, csrfToken }) {
  const pageTitle = authenticatedUser ? 'Account' : needsSetup ? 'Set Up Account' : 'Sign In';

  let cardContent = '';
  if (authenticatedUser) {
    cardContent = `
        <header class="auth-header">
            <h1>Signed in</h1>
            <p>Active account: <span class="signed-in-user">${escapeHtml(authenticatedUser)}</span></p>
        </header>
        ${notice ? `<div class="alert alert-notice" role="status">${escapeHtml(notice)}</div>` : ''}
        <div class="actions-row">
            <a class="btn btn-primary" href="${escapeHtml(nextUrl)}">Open App Directory</a>
            <form method="post" action="/auth.php" class="auth-form">
                <input type="hidden" name="action" value="logout">
                <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
                <button type="submit" class="btn btn-secondary">Sign out</button>
            </form>
        </div>`;
  } else if (needsSetup) {
    cardContent = `
        <header class="auth-header">
            <h1>Create admin account</h1>
            <p>Set your username and password to enable sign-in for this directory.</p>
        </header>
        ${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ''}
        <form method="post" action="/auth.php" class="auth-form" autocomplete="off">
            <input type="hidden" name="action" value="setup">
            <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
            <input type="hidden" name="next" value="${escapeHtml(nextUrl)}">
            <div class="field">
                <label for="setup-username">Username</label>
                <input id="setup-username" name="username" type="text" required minlength="3" maxlength="64" pattern="[a-zA-Z0-9._@-]{3,64}" autocomplete="username" value="${escapeHtml(usernameInput)}">
            </div>
            <div class="field">
                <label for="setup-password">Password</label>
                <input id="setup-password" name="password" type="password" required minlength="${AUTH_MIN_PASSWORD_LEN}" autocomplete="new-password">
            </div>
            <div class="field">
                <label for="setup-confirm">Confirm password</label>
                <input id="setup-confirm" name="password_confirm" type="password" required minlength="${AUTH_MIN_PASSWORD_LEN}" autocomplete="new-password">
            </div>
            <button type="submit" class="btn btn-primary">Save and sign in</button>
        </form>
        <footer class="auth-footer">
            <span>First-run setup</span>
            <span>Locked after first save</span>
        </footer>`;
  } else {
    cardContent = `
        <header class="auth-header">
            <h1>Sign in</h1>
            <p>Enter your credentials to access the hosted directory.</p>
        </header>
        ${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ''}
        ${notice ? `<div class="alert alert-notice" role="status">${escapeHtml(notice)}</div>` : ''}
        <form method="post" action="/auth.php" class="auth-form">
            <input type="hidden" name="action" value="login">
            <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
            <input type="hidden" name="next" value="${escapeHtml(nextUrl)}">
            <div class="field">
                <label for="login-username">Username</label>
                <input id="login-username" name="username" type="text" required autocomplete="username" value="${escapeHtml(usernameInput)}">
            </div>
            <div class="field">
                <label for="login-password">Password</label>
                <input id="login-password" name="password" type="password" required autocomplete="current-password">
            </div>
            <button type="submit" class="btn btn-primary">Sign in</button>
        </form>
        <footer class="auth-footer">
            <span>Protected session</span>
            <span>App Directory</span>
        </footer>`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(pageTitle)} · App Directory</title>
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
*, *::before, *::after { box-sizing: border-box; }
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
.auth-header p { margin: 0; font-size: 14px; color: var(--text-secondary); }
.alert { padding: 12px 14px; border-radius: var(--radius-control); font-size: 13px; line-height: 1.45; }
.alert-error { background: var(--danger-bg); border: 1px solid var(--danger-border); color: var(--danger-text); }
.alert-notice { background: var(--notice-bg); border: 1px solid var(--notice-border); color: var(--notice-text); }
.auth-form { display: flex; flex-direction: column; gap: 16px; }
.field { display: flex; flex-direction: column; gap: 6px; }
.field label { font-size: 13px; font-weight: 500; color: var(--text-primary); }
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
.field input:hover { border-color: var(--border-hover); }
.field input:focus-visible { border-color: var(--accent-focus); box-shadow: 0 0 0 3px rgba(116, 143, 252, 0.22); }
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
.btn:focus-visible { outline: 2px solid var(--accent-focus); outline-offset: 2px; }
.btn-primary { background: var(--accent); color: #ffffff; }
.btn-primary:hover { background: var(--accent-hover); }
.btn-secondary { background: transparent; border-color: var(--border-hover); color: var(--text-primary); }
.btn-secondary:hover { background: var(--surface-hover); border-color: var(--accent-focus); }
.signed-in-user { font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: var(--text-primary); }
.actions-row { display: flex; flex-direction: column; gap: 10px; }
.auth-footer {
    padding-top: 16px;
    border-top: 1px solid var(--divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
    color: var(--text-muted);
}
@media (max-width: 480px) {
    .auth-card { padding: 24px 20px; }
    .field input, .btn { height: 44px; }
}
@media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition-duration: 0.01ms !important; }
}
</style>
</head>
<body>
<main class="auth-card">${cardContent}
</main>
</body>
</html>
`;
}

function renderPage(apps, currentUser, csrfToken) {
  const appCountLabel =
    apps.length === 1 ? '1 application' : `${apps.length} applications`;

  const searchHtml =
    apps.length > 0
      ? `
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
            </div>`
      : '';

  const cardsHtml = apps
    .map((app, index) => {
      const displayIndex = String(index + 1).padStart(2, '0');
      const folderPath = `/${app.folder}/`;
      const searchText = `${app.name} ${app.description} ${app.folder}`.toLowerCase();

      return `
            <article class="card" data-search="${escapeHtml(searchText)}">

                <div class="card-top">
                    <span class="card-index">${escapeHtml(displayIndex)}</span>
                    <svg class="card-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
                    </svg>
                </div>

                <div class="card-body">
                    <h2>${escapeHtml(app.name)}</h2>
                    <p>${escapeHtml(app.description)}</p>
                </div>

                <div class="card-footer">
                    <span class="card-path" title="${escapeHtml(folderPath)}">${escapeHtml(folderPath)}</span>
                    <a class="card-action" href="${escapeHtml(encodeURIComponent(app.folder))}/">
                        <span>Open App</span>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <line x1="5" y1="12" x2="19" y2="12"></line>
                            <polyline points="12 5 19 12 12 19"></polyline>
                        </svg>
                    </a>
                </div>

            </article>`;
    })
    .join('');

  const stateHtml =
    apps.length === 0
      ? `
            <div class="state-panel">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
                </svg>
                <h2>No applications found</h2>
                <p>Add a project folder to this directory to list it here automatically. Include an optional metadata.json file to customize its title and description.</p>
                <span class="state-code">{ "name": "My App", "description": "Short summary" }</span>
            </div>`
      : `
            <div id="no-results" class="state-panel hidden" aria-live="polite">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="8"></circle>
                    <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                </svg>
                <h2>No matching applications</h2>
                <p>Try a different name, description, or folder path.</p>
                <button type="button" id="clear-search" class="btn-secondary">Clear filter</button>
            </div>`;

  const scriptHtml =
    apps.length > 0
      ? `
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
            countEl.textContent = visible === 1 ? '1 application' : \`\${visible} applications\`;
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
</script>`
      : '';

  return `<!DOCTYPE html>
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
                <span class="header-count" id="app-count">${escapeHtml(appCountLabel)}</span>
                <span aria-hidden="true">&middot;</span>
                <span>${escapeHtml(currentUser)}</span>
            </p>
        </div>

        <div class="header-actions">
${searchHtml}
            <form method="post" action="/auth.php" class="logout-form">
                <input type="hidden" name="action" value="logout">
                <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
                <button type="submit" class="btn-signout">Sign out</button>
            </form>
        </div>
    </header>

    <section class="apps" aria-label="Application list">
${cardsHtml}${stateHtml}
    </section>

</main>
${scriptHtml}

</body>
</html>
`;
}

const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false }));

app.all(['/auth.php', '/auth'], (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.set('Pragma', 'no-cache');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');

  let session = getOrCreateSession(req, res);
  let creds = getConfiguredCredentials();
  let needsSetup = creds === null;
  let error = '';
  let notice = '';
  const nextUrl = sanitizeRedirect(req.body?.next ?? req.query?.next ?? '/');
  let usernameInput = '';

  if (req.method === 'POST') {
    const action = String(req.body?.action || 'login');
    const csrf = String(req.body?.csrf_token || '');

    if (!isSameOriginPost(req) || !safeTimingEqual(session.csrfToken, csrf)) {
      error = 'Your session expired. Please refresh and try again.';
    } else if (action === 'logout') {
      session = rotateSession(req, res, session, null);
      notice = 'You have been signed out.';
      creds = getConfiguredCredentials();
      needsSetup = creds === null;
    } else if (action === 'setup' && needsSetup) {
      usernameInput = String(req.body?.username || '').trim();
      const password = String(req.body?.password || '');
      const confirm = String(req.body?.password_confirm || '');

      if (!/^[a-zA-Z0-9._@-]{3,64}$/.test(usernameInput)) {
        error = 'Username must be 3–64 characters using letters, numbers, or . _ @ -';
      } else if (password.length < AUTH_MIN_PASSWORD_LEN) {
        error = `Password must be at least ${AUTH_MIN_PASSWORD_LEN} characters long.`;
      } else if (!safeTimingEqual(password, confirm)) {
        error = 'Passwords do not match.';
      } else {
        claimedAccount = {
          source: 'claimed',
          username: usernameInput,
          passwordPlain: null,
          scryptHash: hashPasswordScrypt(password),
        };
        rotateSession(req, res, session, usernameInput);
        return res.redirect(302, nextUrl);
      }
    } else if (action === 'login' && !needsSetup) {
      const clientIp = req.ip || 'unknown';
      const rate = getRateLimitState(clientIp);
      usernameInput = String(req.body?.username || '').trim();
      const password = String(req.body?.password || '');

      if (rate.lockedUntil > Date.now()) {
        const mins = Math.max(1, Math.ceil((rate.lockedUntil - Date.now()) / 60000));
        error = `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
      } else if (!usernameInput || !password) {
        error = 'Enter both your username and password.';
      } else {
        const matchedUser = verifyLoginCredentials(usernameInput, password);
        if (matchedUser) {
          loginAttempts.delete(clientIp);
          rotateSession(req, res, session, matchedUser);
          return res.redirect(302, nextUrl);
        }
        recordLoginFailure(clientIp);
        error = 'Invalid username or password.';
      }
    } else {
      error = 'Unsupported authentication request.';
    }
  }

  return res.type('html').send(
    renderAuthPage({
      authenticatedUser: session.user,
      needsSetup,
      error,
      notice,
      nextUrl,
      usernameInput,
      csrfToken: session.csrfToken,
    })
  );
});

app.get(['/', '/index.php'], async (req, res, next) => {
  try {
    const session = getOrCreateSession(req, res);
    if (!session.user) {
      const nextTarget = sanitizeRedirect(req.originalUrl || '/');
      return res.redirect(302, `/auth.php?next=${encodeURIComponent(nextTarget)}`);
    }

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.set('Pragma', 'no-cache');
    const apps = await getApps();
    return res.type('html').send(renderPage(apps, session.user, session.csrfToken));
  } catch (error) {
    return next(error);
  }
});

// Serve files only from valid visible app subdirectories when authenticated.
app.use(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return next();
  }

  const session = getOrCreateSession(req, res);
  if (!session.user) {
    const nextTarget = sanitizeRedirect(req.originalUrl || '/');
    return res.redirect(302, `/auth.php?next=${encodeURIComponent(nextTarget)}`);
  }

  const parts = req.path.split('/').filter(Boolean);
  if (parts.length === 0) {
    return next();
  }

  let folder;
  try {
    folder = decodeURIComponent(parts[0]);
  } catch {
    return res.status(400).send('Invalid path');
  }

  if (folder.startsWith('.') || IGNORED_DIRS.has(folder) || folder.includes('/') || folder.includes('\\')) {
    return res.status(404).send('Not Found');
  }

  try {
    const allowedDirs = await listAppDirectories();
    if (!allowedDirs.includes(folder)) {
      return res.status(404).send('Not Found');
    }

    const firstSegmentMatch = req.path.match(/^\/+([^/]+)(.*)$/);
    const rest = firstSegmentMatch && firstSegmentMatch[2] ? firstSegmentMatch[2] : '';

    if (rest === '') {
      const queryIndex = req.originalUrl.indexOf('?');
      const query = queryIndex === -1 ? '' : req.originalUrl.slice(queryIndex);
      return res.redirect(301, `/${encodeURIComponent(folder)}/${query}`);
    }

    const appDir = path.join(ROOT_DIR, folder);
    const originalUrl = req.url;
    req.url = rest;

    return express.static(appDir, { dotfiles: 'ignore' })(req, res, (err) => {
      req.url = originalUrl;
      return next(err);
    });
  } catch (error) {
    return next(error);
  }
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).send('Internal Server Error');
});

app.listen(PORT, HOST, () => {
  console.log(`App Directory running at http://${HOST}:${PORT}`);
});
