# App Directory

A lightweight PHP directory portal that automatically discovers hosted application subdirectories, reads optional `metadata.json` descriptors, and gates access behind session-based authentication.

## Files

- `index.php` — Protected application directory listing with live search, card grid UI, multi-method folder discovery, and opt-in `?debug=1` diagnostics.
- `auth.php` — Standalone session authentication handler (`require_auth()`, sign in, sign out, and locked first-run admin account setup).
- `ftp-upload.cjs` & `.github/workflows/main.yml` — Automated FTP deployment script and GitHub Actions workflow.
- `server.js` & `package.json` — Node.js preview server mirroring `index.php` and `auth.php` for environments without PHP installed.

## Authentication Setup

`index.php` calls `require_once __DIR__ . '/auth.php'; require_auth();` before rendering any content. Subdirectories (for example `a1/index.php`) can also protect themselves with `require_once __DIR__ . '/../auth.php'; require_auth();` and will automatically redirect to `/auth.php` at the root.

1. **First-run setup (default):** Visit the site in a browser. If no credentials are configured yet, `auth.php` displays a one-time setup form to create your username and password (stored hashed in `.auth-config.php` with a `403` guard).
2. **Environment variables (optional override):** Set `AUTH_USERNAME` and `AUTH_PASSWORD_HASH` (generated via PHP `password_hash()`) on your server. Environment credentials always override `.auth-config.php`.

## Adding Applications

Place each application in a non-hidden subfolder next to `index.php`. Add an optional `metadata.json` inside the folder to customize its card title and description:

```json
{
  "name": "My App",
  "description": "Short summary shown on the directory card."
}
```
