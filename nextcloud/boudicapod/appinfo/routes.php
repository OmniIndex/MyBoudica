<?php

// Every podcast call goes straight from the browser to the Boudica server's
// /api/boudica/podcast/* (same direct-from-browser pattern as boudicanarrate).
// This app's PHP side only mounts the page shell.

return [
    'routes' => [
        ['name' => 'page#index', 'url' => '/', 'verb' => 'GET'],
    ],
];
