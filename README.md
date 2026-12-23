# App Directory

A lightweight PHP directory portal that automatically discovers hosted application subdirectories and reads optional `metadata.json` descriptors.

## Files

- `index.php` — Standalone application directory listing with live search, card grid UI, multi-method folder discovery, and opt-in `?debug=1` diagnostics (does not require `auth.php`).
- `auth.php` — Optional standalone session authentication handler (`require_auth()`, sign in, sign out, and locked first-run admin account setup) for protecting individual sub-apps.
- `ftp-upload.cjs` & `.github/workflows/main.yml` — Automated FTP deployment script and GitHub Actions workflow.
- `server.js` & `package.json` — Node.js preview server mirroring `index.php` and `auth.php` for environments without PHP installed.

## Optional Authentication (`auth.php`)

`index.php` does not require login. To protect an individual sub-app (for example `a1/index.php`), add at the top of that file:

```php
<?php
require_once __DIR__ . '/../auth.php';
require_auth();
?>
```

1. **First-run setup (default):** Visit `/auth.php` (or a protected sub-app). If no credentials are configured yet, `auth.php` displays a one-time setup form to create your username and password (stored hashed in `.auth-config.php` with a `403` guard).
2. **Environment variables (optional override):** Set `AUTH_USERNAME` and `AUTH_PASSWORD_HASH` (generated via PHP `password_hash()`) on your server. Environment credentials always override `.auth-config.php`.

## Adding Applications

Place each application in a non-hidden subfolder next to `index.php`. Add an optional `metadata.json` inside the folder to customize its card title and description:

```json
{
  "name": "My App",
  "description": "Short summary shown on the directory card."
}
```
