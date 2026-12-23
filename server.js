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
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !IGNORED_DIRS.has(entry.name)
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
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
  const cardsHtml = apps
    .map(
      (app) => `
            <div class="card">

                <h2>
                    ${escapeHtml(app.name)}
                </h2>

                <p>
                    ${escapeHtml(app.description)}
                </p>

                <a href="${escapeHtml(encodeURIComponent(app.folder))}/">
                    Open Application &rarr;
                </a>

            </div>
`
    )
    .join('');

  const emptyHtml =
    apps.length === 0
      ? `
            <p class="empty">No applications found.</p>
`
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

<style>
* {
    box-sizing: border-box;
}

body {
    margin: 0;
    padding: 40px 24px;
    font-family: Arial, sans-serif;
    background: #10131b;
    color: #fff;
}

.container {
    max-width: 1200px;
    margin: auto;
}

h1 {
    margin-bottom: 30px;
    font-size: 30px;
}

.apps {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 22px;
}

.card {
    background: #1c2230;
    border: 1px solid #30394b;
    border-radius: 14px;
    padding: 24px;
    display: flex;
    flex-direction: column;
    min-height: 210px;
    transition: transform .2s, border-color .2s;
}

.card:hover {
    transform: translateY(-4px);
    border-color: #818cf8;
}

.card h2 {
    margin: 0 0 12px;
    font-size: 20px;
    color: #a5b4fc;
}

.card p {
    margin: 0 0 24px;
    color: #aab3c5;
    font-size: 14px;
    line-height: 1.6;
    flex: 1;
}

.card a {
    display: inline-block;
    width: fit-content;
    padding: 10px 18px;
    border-radius: 8px;
    background: #6366f1;
    color: white;
    text-decoration: none;
    font-size: 14px;
    font-weight: bold;
}

.card a:hover {
    background: #818cf8;
}

.empty {
    color: #aab3c5;
}
</style>
</head>

<body>

<div class="container">

    <h1>Applications</h1>

    <div class="apps">
${cardsHtml}${emptyHtml}
    </div>

</div>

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
