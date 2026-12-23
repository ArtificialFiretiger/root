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

function renderPage(apps) {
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

.search-wrap {
    position: relative;
    flex: 0 1 280px;
    min-width: 220px;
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
            </p>
        </div>
${searchHtml}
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

app.get('/', async (_req, res, next) => {
  try {
    const apps = await getApps();
    res.type('html').send(renderPage(apps));
  } catch (error) {
    next(error);
  }
});

// Serve files only from valid visible app subdirectories.
app.use(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return next();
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
