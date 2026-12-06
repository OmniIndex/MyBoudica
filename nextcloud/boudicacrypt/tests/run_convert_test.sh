#!/bin/bash
# occ boudicacrypt:convert on a LOCAL Nextcloud that uses BOUDICA_KEYS as its
# default module (2026-12-06, after the first ts-1 run on the main site):
#  - plain files (written to the data folder + files:scan) are converted,
#    read back identical, header ours, no temporary copies left
#  - a file with an edit lock (files_lock app, as the Text editor leaves) is
#    reported and left plain; the run goes on with the other files
#  - a journal from a run stopped before the switch (original still in place,
#    a key entry of ours already written) is put back even while the file is
#    edit-locked, and never stops the run
#  - a journal for a file saved again since is NOT put back (the save is
#    kept); its old copy is kept as .raw.kept
#  - unlocked, the locked file converts
# Writes only under a new folder of USER_A (moved to the trash at the end).
#
# Env: NC (collabora-nextcloud-1), USER_A + PASS_A_FILE (as run_boudicacrypt_test.sh)
set -uo pipefail
NC=${NC:-collabora-nextcloud-1}
USER_A=${USER_A:-audit-b@audit-test.local}
PASS_A_FILE=${PASS_A_FILE:?file with USER_A password}
PA=$(cat "$PASS_A_FILE")
D="conv-test-$(date +%s)"
DATA=/var/www/html/data
F="$DATA/$USER_A/files/$D"
FAILS=0
ok()   { echo "ok   $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS+1)); }
in_nc() { docker exec "$NC" sh -c "$1"; }
occ() { docker exec -u www-data "$NC" php occ "$@"; }
ocs() { docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -o /dev/null -w "%{http_code}" -u "$U:$P" -H "OCS-APIRequest: true" -X "$1" "http://localhost/ocs/v2.php/apps/files_lock/lock/$2"' _ "$@"; }
fid() { docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -u "$U:$P" -X PROPFIND -H "Depth: 0" --data "<?xml version=\"1.0\"?><d:propfind xmlns:d=\"DAV:\" xmlns:oc=\"http://owncloud.org/ns\"><d:prop><oc:fileid/></d:prop></d:propfind>" "http://localhost/remote.php/dav/files/$U/$1" | grep -o "<oc:fileid>[0-9]*" | cut -d">" -f2' _ "$1"; }
get() { docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -u "$U:$P" "http://localhost/remote.php/dav/files/$U/$1" | sha256sum | cut -c1-64' _ "$1"; }
ours() { in_nc "head -c 45 '$F/$1' | grep -q BOUDICA_KEYS"; }
keyentry() { in_nc "test -s '$DATA/$USER_A/files_encryption/keys/files/$D/$1/BOUDICA_KEYS/fileKey'"; }
leftovers() { in_nc "ls -A '$F' | grep -c '^\.bcconv-'"; }

echo "== plain files"
in_nc "mkdir -p '$F' && for n in p1 p2 p3; do head -c 20000 /dev/urandom > '$F/'\$n.bin; done && chown -R www-data:www-data '$F'"
occ files:scan --path="$USER_A/files/$D" >/dev/null 2>&1
for n in p1 p2 p3; do eval "h_$n=\$(in_nc \"sha256sum '$F/$n.bin' | cut -c1-64\")"; done
[ "$(get $D/p1.bin)" = "$h_p1" ] && ! ours p1.bin && ok "plain files readable before" || fail "plain files before"

echo "== edit lock: reported, left plain, run goes on"
id1=$(fid "$D/p1.bin")
[ "$(ocs PUT "$id1")" = 200 ] || fail "lock p1 (files_lock)"
out=$(occ boudicacrypt:convert -u "$USER_A" 2>&1); e=$?
echo "$out" | grep -q "locked for editing, not converted.*$D/p1.bin" && ok "locked file reported" || fail "locked file not reported: $(echo "$out" | tail -3)"
[ $e = 1 ] && ok "exit 1 while something is left" || fail "exit $e"
! ours p1.bin && [ "$(get $D/p1.bin)" = "$h_p1" ] && ! keyentry p1.bin && ok "locked file untouched, no key entry" || fail "locked file changed"
ours p2.bin && ours p3.bin && [ "$(get $D/p2.bin)" = "$h_p2" ] && [ "$(get $D/p3.bin)" = "$h_p3" ] && ok "other files converted, identical" || fail "other files"
[ "$(leftovers)" = 0 ] && ok "no temporary copies left" || fail "temporary copies left"

echo "== journal of a run stopped before the switch, file still edit-locked"
J="$DATA/$USER_A/bcconv/$(printf %s "files/$D/p1.bin" | sha256sum | cut -c1-64)"
row=$(docker exec -u www-data "$NC" php -r '
require "/var/www/html/lib/base.php";
\OC_Util::setupFS($argv[1]); $v = new \OC\Files\View("/".$argv[1]."/files");
$i = $v->getFileInfo($argv[2]); echo json_encode(["size"=>$i->getSize(),"encrypted"=>0,"encryptedVersion"=>0,"unencrypted_size"=>0,"mtime"=>$i->getMTime(),"etag"=>$i->getEtag()]);' "$USER_A" "$D/p1.bin")
in_nc "mkdir -p '$DATA/$USER_A/bcconv' && cp -p '$F/p1.bin' '$J.raw' && printf '%s' '{\"path\":\"files/$D/p1.bin\",\"kind\":\"file\",\"fields\":$row}' > '$J.json' \
  && mkdir -p '$DATA/$USER_A/files_encryption/keys/files/$D/p1.bin/BOUDICA_KEYS' && printf '{\"f\":1,\"d\":\"x\",\"w\":\"x\"}' > '$DATA/$USER_A/files_encryption/keys/files/$D/p1.bin/BOUDICA_KEYS/fileKey' \
  && chown -R www-data:www-data '$DATA/$USER_A/bcconv' '$DATA/$USER_A/files_encryption/keys/files/$D'"
out=$(occ boudicacrypt:convert -u "$USER_A" 2>&1)
echo "$out" | grep -q "put back after an interrupted run" && ok "journal put back while edit-locked" || fail "journal not put back: $(echo "$out" | head -3)"
in_nc "test ! -e '$J.json' && test ! -e '$J.raw'" && ok "journal removed" || fail "journal still there"
! keyentry p1.bin && ok "stray key entry removed" || fail "stray key entry kept"
! ours p1.bin && [ "$(get $D/p1.bin)" = "$h_p1" ] && ok "locked file still plain and identical" || fail "locked file after put-back"

echo "== journal of a file saved again since: the save is kept"
J2="$DATA/$USER_A/bcconv/$(printf %s "files/$D/p2.bin" | sha256sum | cut -c1-64)"
in_nc "head -c 500 /dev/urandom > '$J2.raw' && printf '%s' '{\"path\":\"files/$D/p2.bin\",\"kind\":\"file\",\"fields\":{\"size\":500,\"encrypted\":0,\"encryptedVersion\":0,\"unencrypted_size\":0,\"mtime\":1,\"etag\":\"etag-of-an-older-save\"}}' > '$J2.json' && chown www-data:www-data '$J2.raw' '$J2.json'"
out=$(occ boudicacrypt:convert -u "$USER_A" 2>&1)
echo "$out" | grep -q "saved again since the interrupted run.*$D/p2.bin" && ok "newer save reported" || fail "newer save not reported: $(echo "$out" | head -3)"
ours p2.bin && [ "$(get $D/p2.bin)" = "$h_p2" ] && ok "newer save kept" || fail "newer save overwritten"
in_nc "test -s '$J2.raw.kept' && test ! -e '$J2.json'" && ok "old copy kept as .raw.kept" || fail "old copy"

echo "== unlocked: converts"
[ "$(ocs DELETE "$id1")" = 200 ] || fail "unlock p1"
out=$(occ boudicacrypt:convert -u "$USER_A" 2>&1); e=$?
ours p1.bin && [ "$(get $D/p1.bin)" = "$h_p1" ] && ok "converted after unlock, identical" || fail "p1 after unlock: $(echo "$out" | tail -2)"
[ $e = 0 ] && ok "exit 0 when nothing is left" || fail "exit $e: $(echo "$out" | tail -2)"
[ "$(leftovers)" = 0 ] && ok "no temporary copies left" || fail "temporary copies left"

docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -o /dev/null -u "$U:$P" -X DELETE "http://localhost/remote.php/dav/files/$U/$1"' _ "$D"
in_nc "rm -f '$J2.raw.kept'"
[ $FAILS = 0 ] && echo "CONVERT TEST PASSED" || { echo "CONVERT TEST FAILED: $FAILS"; exit 1; }
