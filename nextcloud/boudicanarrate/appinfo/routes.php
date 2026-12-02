<?php

// Every narration call goes straight from the browser to the Boudica
// server's /api/boudica/narrate/* (same direct-from-browser pattern as
// boudicaagent). This app's PHP side only mounts the page shell.

return [
    'routes' => [
        ['name' => 'page#index', 'url' => '/', 'verb' => 'GET'],
    ],
];
