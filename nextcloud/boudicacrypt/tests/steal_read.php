<?php
// Used by run_boudicacrypt_test.sh inside a throwaway copy of the Nextcloud
// (data, config, app code; database reachable; NO key socket): try to read
// a file the way Nextcloud would. Prints "READ <bytes>", "nothing" or
// "refused: <exception>".
error_reporting(0);
require '/var/www/html/lib/base.php';
[$u, $path] = [$argv[1], $argv[2]];
\OC_Util::setupFS($u);
$v = new \OC\Files\View('/' . $u . '/files');
try {
    $c = $v->file_get_contents($path);
    echo $c === false ? 'nothing' : 'READ ' . strlen($c);
} catch (\Throwable $e) {
    echo 'refused: ', get_class($e);
}
echo "\n";
