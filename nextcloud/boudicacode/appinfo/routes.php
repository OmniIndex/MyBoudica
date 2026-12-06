<?php

// Routes for Boudica Code.
// index: serves the full-page app shell (loads the JS bundle).
// File CRUD/browsing AND the AI agent (project scaffolding, code
// generation, edits) all go straight from the frontend to WebDAV /
// Boudica respectively — see js/src/chat/boudicaApi.js's docblock for
// why there's no PHP proxy for the AI calls. This app's PHP side is
// deliberately thin: mount the UI, serve vendored assets, zip
// downloads, import a .zip / open a folder as a project (server side,
// so a zip is unpacked once with size limits), and run the compile-check
// toolchain.

return [
    'routes' => [
        ['name' => 'page#index', 'url' => '/', 'verb' => 'GET'],
        [
            'name' => 'monacoAssets#serve',
            'url' => '/vendor-assets/{path}',
            'verb' => 'GET',
            'requirements' => ['path' => '.+'],
        ],
        [
            'name' => 'projectDownload#download',
            'url' => '/download-zip',
            'verb' => 'GET',
        ],
        ['name' => 'projectImport#projects', 'url' => '/projects', 'verb' => 'GET'],
        ['name' => 'projectImport#importZip', 'url' => '/import-zip', 'verb' => 'POST'],
        ['name' => 'projectImport#openFolder', 'url' => '/open-folder', 'verb' => 'POST'],
        ['name' => 'projectImport#opened', 'url' => '/project-opened', 'verb' => 'POST'],
        // The project as .tar.gz for the test environment (runner, 2026-12-04).
        ['name' => 'projectArchive#archive', 'url' => '/project-archive', 'verb' => 'GET'],
        [
            'name' => 'compile#check',
            'url' => '/compile-check',
            'verb' => 'POST',
        ],
        [
            'name' => 'docs#serve',
            'url' => '/docs/{path}',
            'verb' => 'GET',
            'requirements' => ['path' => '.+'],
        ],
    ],
];
