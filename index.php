
<?php
$dirs = glob('*', GLOB_ONLYDIR);

$apps = [];

foreach ($dirs as $dir) {
    $metadataFile = $dir . '/metadata.json';

    // Default values if metadata.json is missing
    $app = [
        'folder' => $dir,
        'name' => ucwords(str_replace(['-', '_'], ' ', $dir)),
        'description' => 'No description available.'
    ];

    if (file_exists($metadataFile)) {
        $json = file_get_contents($metadataFile);
        $metadata = json_decode($json, true);

        if (is_array($metadata)) {
            $app['name'] = $metadata['name'] ?? $app['name'];
            $app['description'] = $metadata['description'] ?? $app['description'];
        }
    }

    $apps[] = $app;
}
?>

<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">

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

        <?php foreach ($apps as $app): ?>

            <div class="card">

                <h2>
                    <?= htmlspecialchars($app['name'], ENT_QUOTES, 'UTF-8') ?>
                </h2>

                <p>
                    <?= htmlspecialchars($app['description'], ENT_QUOTES, 'UTF-8') ?>
                </p>

                <a href="<?= htmlspecialchars(rawurlencode($app['folder']), ENT_QUOTES, 'UTF-8') ?>/">
                    Open Application &rarr;
                </a>

            </div>

        <?php endforeach; ?>

        <?php if (empty($apps)): ?>
            <p class="empty">No applications found.</p>
        <?php endif; ?>

    </div>

</div>

</body>
</html>
