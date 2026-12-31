<?php

// Questions go straight from the browser to the Boudica server's
// /api/boudica/homework/* (src/homework_cgi.hpp), like the other Boudica apps.
// Here: the page, and the pupil's school year (kept with their account).

return [
    'routes' => [
        ['name' => 'page#index', 'url' => '/', 'verb' => 'GET'],
        ['name' => 'page#saveYear', 'url' => '/year', 'verb' => 'POST'],
    ],
];
