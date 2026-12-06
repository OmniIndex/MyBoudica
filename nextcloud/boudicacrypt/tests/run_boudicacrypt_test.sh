#!/bin/bash
# boudicacrypt (BOUDICA_KEYS encryption module) end-to-end test on a LOCAL
# Nextcloud that uses it as its default module (2026-12-06).
#  - round trip at every size around the block edges, header is ours
#  - versions, trash, copy, move
#  - share to a person of another domain (read + their save), public link
#  - tampering: flipped byte, swapped blocks, block of an older save,
#    cut short, whole older save put back -> never returned as content
#  - key service stopped: read and write refused, nothing written plain;
#    started: works without restarting Nextcloud
#  - theft: a second Nextcloud with this one's data, config and database but
#    no key socket reads nothing; another Nextcloud's socket and a wrong
#    token are refused
#  - every refusal reached the activity log (source keys)
# Writes only under a new folder of USER_A (moved to the trash at the end).
#
# Env (defaults for the sibain dev box):
#   NC            Nextcloud container (collabora-nextcloud-1)
#   USER_A / PASS_A_FILE   owner test account + file holding its password
#   USER_B / PASS_B_FILE   test account in ANOTHER email domain
#   KEYS          key service container (multiuser-keys-1)
#   KEYS_SOCK_DIR host folder with <instance>/keys.sock
#   PG            Postgres container with the activity log (multiuser-postgres-1)
set -uo pipefail
NC=${NC:-collabora-nextcloud-1}
USER_A=${USER_A:-audit-b@audit-test.local}
USER_B=${USER_B:-enc-share@other-test.local}
PASS_A_FILE=${PASS_A_FILE:?file with USER_A password}
PASS_B_FILE=${PASS_B_FILE:?file with USER_B password}
KEYS=${KEYS:-multiuser-keys-1}
KEYS_SOCK_DIR=${KEYS_SOCK_DIR:?host folder with <instance>/keys.sock}
PG=${PG:-multiuser-postgres-1}
PA=$(cat "$PASS_A_FILE"); PB=$(cat "$PASS_B_FILE")
D="enc-test-$(date +%s)"
W=/tmp/bctest-$D                       # scratch folder inside the Nextcloud container
DATA=/var/www/html/data
FAILS=0
ok()   { echo "ok   $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS+1)); }
# curl inside the Nextcloud container as A or B; prints the HTTP code (broken transfer -> "broken<exit>")
ca() { docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'code=$(curl -s -m 120 -u "$U:$P" -w "%{http_code}" "$@"); e=$?; [ $e != 0 ] && code=broken$e; printf %s "$code"' _ "$@"; }
cb() { docker exec -e U="$USER_B" -e P="$PB" "$NC" sh -c 'code=$(curl -s -m 120 -u "$U:$P" -w "%{http_code}" "$@"); e=$?; [ $e != 0 ] && code=broken$e; printf %s "$code"' _ "$@"; }
A="http://localhost/remote.php/dav/files/$USER_A/$D"
in_nc() { docker exec "$NC" sh -c "$1"; }
same() { in_nc "cmp -s '$1' '$2'"; }
header() { in_nc "head -c 45 '$DATA/$USER_A/files/$D/$1' 2>/dev/null | grep -o BOUDICA_KEYS"; }
refused_before=$(docker exec "$PG" psql -U boudislm_dba -d boudislm -Atc "select count(*) from boudislm.code_audit_v2 where source='keys' and event='key_refused'")

docker exec "$NC" mkdir -p "$W"
echo "== round trip around block edges (8164 plain bytes per block)"
[ "$(ca -o /dev/null -X MKCOL "$A")" = 201 ] || fail "make test folder"
for n in 1 8163 8164 8165 16327 16328 16329 24492 24493 65536 1000000; do
    in_nc "head -c $n /dev/urandom > $W/bc_$n"
    p=$(ca -o /dev/null -T $W/bc_$n "$A/s$n.bin"); g=$(ca -o $W/bc_$n.back "$A/s$n.bin")
    if [ "$p" = 201 ] && [ "$g" = 200 ] && same $W/bc_$n $W/bc_$n.back && [ -n "$(header s$n.bin)" ]; then ok "size $n"; else fail "size $n (put $p get $g)"; fi
done
in_nc ": > $W/bc_0"; ca -o /dev/null -T $W/bc_0 "$A/s0.bin" >/dev/null
[ "$(ca -o $W/bc_0.back "$A/s0.bin")" = 200 ] && in_nc "test ! -s $W/bc_0.back" && ok "empty file" || fail "empty file"

echo "== versions, trash, copy, move"
in_nc "printf version-1 > $W/bc_v1; printf version-2-longer > $W/bc_v2"
ca -o /dev/null -T $W/bc_v1 "$A/v.txt" >/dev/null; ca -o /dev/null -T $W/bc_v2 "$A/v.txt" >/dev/null
fid=$(docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -u "$U:$P" -X PROPFIND -H "Depth: 0" --data "<?xml version=\"1.0\"?><d:propfind xmlns:d=\"DAV:\" xmlns:oc=\"http://owncloud.org/ns\"><d:prop><oc:fileid/></d:prop></d:propfind>" "$1" | grep -o "<oc:fileid>[0-9]*" | cut -d">" -f2' _ "$A/v.txt")
ver=$(docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -u "$U:$P" -X PROPFIND -H "Depth: 1" "http://localhost/remote.php/dav/versions/$U/versions/$1" | grep -o "versions/[0-9]*/[0-9]*" | sed -n 2p' _ "$fid")
[ -n "$ver" ] && [ "$(ca -o $W/bc_ver.back "http://localhost/remote.php/dav/versions/$USER_A/$ver")" = 200 ] && same $W/bc_v1 $W/bc_ver.back \
    && ok "older version reads its own content" || fail "older version ($ver)"
[ "$(ca -o /dev/null -X COPY -H "Destination: $A/v-copy.txt" "$A/v.txt")" = 201 ] && [ "$(ca -o $W/bc_c.back "$A/v-copy.txt")" = 200 ] && same $W/bc_v2 $W/bc_c.back \
    && ok "copy" || fail "copy"
ca -o /dev/null -X MKCOL "$A/sub" >/dev/null
[ "$(ca -o /dev/null -X MOVE -H "Destination: $A/sub/moved.txt" "$A/v-copy.txt")" = 201 ] && [ "$(ca -o $W/bc_m.back "$A/sub/moved.txt")" = 200 ] && same $W/bc_v2 $W/bc_m.back \
    && ok "move into a folder" || fail "move"
ca -o /dev/null -X DELETE "$A/sub/moved.txt" >/dev/null
T="http://localhost/remote.php/dav/trashbin/$USER_A"
item=$(docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -u "$U:$P" -X PROPFIND -H "Depth: 1" "$1/trash" | grep -o "trash/moved.txt.d[0-9]*" | tail -1' _ "$T")
[ -n "$item" ] && [ "$(ca -o /dev/null -X MOVE -H "Destination: $T/restore/moved.txt" "$T/$item")" = 201 ] \
    && [ "$(ca -o $W/bc_r.back "$A/sub/moved.txt")" = 200 ] && same $W/bc_v2 $W/bc_r.back && ok "trash and restore" || fail "trash and restore ($item)"

echo "== sharing"
OCS="http://localhost/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json"
in_nc "head -c 30000 /dev/urandom > $W/bc_sh"; ca -o /dev/null -T $W/bc_sh "$A/shared-$D.bin" >/dev/null
docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -u "$U:$P" -H "OCS-APIRequest: true" -X POST --data-urlencode "path=/$1/shared-$1.bin" -d shareType=0 --data-urlencode "shareWith=$2" -d permissions=19 "$3" > "$4"' _ "$D" "$USER_B" "$OCS" $W/bc_share.json
target=$(in_nc "php -r '\$j=json_decode(file_get_contents(\"$W/bc_share.json\"),true); echo \$j[\"ocs\"][\"data\"][\"file_target\"] ?? \"\";'")
B="http://localhost/remote.php/dav/files/$USER_B"
[ -n "$target" ] && [ "$(cb -o $W/bc_shb.back "$B$target")" = 200 ] && same $W/bc_sh $W/bc_shb.back && ok "person of another domain reads a shared file" || fail "share read ($target)"
in_nc "head -c 20000 /dev/urandom > $W/bc_sh2"
[ -n "$target" ] && [[ "$(cb -o /dev/null -T $W/bc_sh2 "$B$target")" =~ ^20[14]$ ]] && [ "$(ca -o $W/bc_sha.back "$A/shared-$D.bin")" = 200 ] && same $W/bc_sh2 $W/bc_sha.back \
    && ok "their save is read by the owner" || fail "share save"
docker exec -e U="$USER_A" -e P="$PA" "$NC" sh -c 'curl -s -u "$U:$P" -H "OCS-APIRequest: true" -X POST --data-urlencode "path=/$1/shared-$1.bin" -d shareType=3 "$2" > "$3"' _ "$D" "$OCS" $W/bc_link.json
tok=$(in_nc "php -r '\$j=json_decode(file_get_contents(\"$W/bc_link.json\"),true); echo \$j[\"ocs\"][\"data\"][\"token\"] ?? \"\";'")
[ -n "$tok" ] && [ "$(in_nc "curl -s -o $W/bc_pub.back -w %{http_code} http://localhost/public.php/dav/files/$tok")" = 200 ] && same $W/bc_sh2 $W/bc_pub.back \
    && ok "public link download" || fail "public link ($tok)"

echo "== tampering (raw edits on disk)"
F="$DATA/$USER_A/files/$D/t.bin"
in_nc "head -c 20000 /dev/urandom > $W/bc_tA; head -c 20000 /dev/urandom > $W/bc_tB"
ca -o /dev/null -T $W/bc_tA "$A/t.bin" >/dev/null; in_nc "cp '$F' $W/bc_rawA"
ca -o /dev/null -T $W/bc_tB "$A/t.bin" >/dev/null; in_nc "cp '$F' $W/bc_rawB"
tamper() {  # name, php that edits $d (B's raw bytes; $a = A's raw bytes)
    in_nc "php -r '\$f=\"$F\"; \$a=file_get_contents(\"$W/bc_rawA\"); \$d=file_get_contents(\$f); $2 file_put_contents(\$f,\$d);'"
    local g; g=$(ca -o $W/bc_t.back "$A/t.bin")
    if [ "$g" = 200 ]; then fail "$1: returned as content"; else ok "$1 -> refused ($g)"; fi
    in_nc "cp $W/bc_rawB '$F' && chown www-data:www-data '$F'"
}
tamper "flipped byte"            '$d[8192+100]=chr(ord($d[8192+100])^1);'
tamper "swapped blocks"          '$d=substr($d,0,8192).substr($d,16384,8192).substr($d,8192,8192).substr($d,24576);'
tamper "block of an older save"  '$d=substr($d,0,8192).substr($a,8192,8192).substr($d,16384);'
tamper "cut short"               '$d=substr($d,0,8192*3);'
tamper "whole older save"        '$d=$a;'
[ "$(ca -o $W/bc_t.back "$A/t.bin")" = 200 ] && same $W/bc_tB $W/bc_t.back && ok "untouched file still reads" || fail "file after tamper tests"

echo "== key service stopped / started"
docker stop "$KEYS" >/dev/null
r=$(ca -o /dev/null "$A/s8164.bin"); w=$(ca -o /dev/null -T $W/bc_v1 "$A/written-while-down.txt")
[ "$r" = 503 ] && ok "read refused while down (503)" || fail "read while down: $r"
[ "$w" = 503 ] && ok "write refused while down (503)" || fail "write while down: $w"
in_nc "test ! -e '$DATA/$USER_A/files/$D/written-while-down.txt'" && ok "nothing written while down" || fail "a file was written while down"
docker start "$KEYS" >/dev/null
for i in $(seq 100); do docker exec "$NC" test -S /var/run/boudica/keys/keys.sock && break; sleep 0.2; done
[ "$(ca -o $W/bc_up.back "$A/s8164.bin")" = 200 ] && same $W/bc_8164 $W/bc_up.back && ok "works again after start, no Nextcloud restart" || fail "after start"

echo "== theft"
IMG=$(docker inspect -f '{{.Config.Image}}' "$NC")
VOL=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/www/html"}}{{.Name}}{{end}}{{end}}' "$NC")
NET=$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$NC")
# A full copy (data, config, app code) in a throwaway container: same database, no key socket.
APP=$(cd "$(dirname "$0")/.." && pwd)
stolen=$(docker run --rm --network "$NET" -v "$VOL:/stolen:ro" -v "$APP:/app:ro" --entrypoint sh "$IMG" -c '
    tar -C /stolen --exclude="./data.failedconvert-*" -cf - . | tar -C /var/www/html -xf - &&
    mkdir -p /var/www/html/custom_apps/boudicacrypt && cp -r /app/. /var/www/html/custom_apps/boudicacrypt/ &&
    chown -R www-data:www-data /var/www/html/custom_apps/boudicacrypt &&
    su -s /bin/sh www-data -c "php /app/tests/steal_read.php \"$0\" \"$1\""' "$USER_A" "$D/s8164.bin" 2>/dev/null | tail -1)
case "$stolen" in refused*|nothing) ok "copy of data + config + database without the key socket: $stolen";; *) fail "stolen copy: $stolen";; esac
# The entry as the module stores it (Nextcloud's key storage also wraps it on disk with its secret).
wrapped=$(docker exec -u www-data "$NC" php -r 'require "/var/www/html/lib/base.php";
    echo \OCP\Server::get(\OCP\Encryption\Keys\IStorage::class)->getFileKey("/".$argv[1]."/files/".$argv[2], "fileKey", "BOUDICA_KEYS");' "$USER_A" "$D/s8164.bin")
OTHER=bctest-other            # fixed name: a new token for it replaces the old one, so runs do not pile up entries
other_tok=$(docker exec "$KEYS" boudica_keys --add-instance "$OTHER" 2>/dev/null | tail -1)
for i in $(seq 60); do [ -S "$KEYS_SOCK_DIR/$OTHER/keys.sock" ] && break; sleep 0.2; done
python3 -I - "$KEYS_SOCK_DIR" "$wrapped" "$other_tok" "$OTHER" <<'EOF' || FAILS=$((FAILS+1))
import json, socket, sys
d, entry, other, name = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3], sys.argv[4]
def call(sock, req):
    s = socket.socket(socket.AF_UNIX); s.connect(sock); s.sendall(json.dumps(req).encode() + b"\n")
    r = json.loads(s.makefile().readline()); s.close(); return r
bad = 0
r = call(f"{d}/{name}/keys.sock", {"op": "unwrap", "token": other, "domain": entry["d"], "wrapped": entry["w"]})
print(("ok   " if not r["ok"] else "FAIL ") + "this Nextcloud's file key refused on another Nextcloud's socket"); bad += r["ok"]
r = call(f"{d}/local-collabora/keys.sock", {"op": "unwrap", "token": "0" * 64, "domain": entry["d"], "wrapped": entry["w"]})
print(("ok   " if not r["ok"] else "FAIL ") + "wrong token on this Nextcloud's socket refused"); bad += r["ok"]
sys.exit(1 if bad else 0)
EOF
docker exec "$KEYS" boudica_keys --revoke "$OTHER" >/dev/null 2>&1
# The service never removes an instance folder (a Nextcloud may have it mounted); this one is the test's own.
for i in $(seq 60); do [ -S "$KEYS_SOCK_DIR/$OTHER/keys.sock" ] || break; sleep 0.2; done
docker exec "$KEYS" sh -c 'rmdir "${BOUDICA_KEYS_SOCKET_DIR:-/var/run/boudica/keys}/$1"' _ "$OTHER" 2>/dev/null
grep -q -F "$other_tok" <(in_nc "grep -rh -F '$other_tok' $DATA/nextcloud.log 2>/dev/null") && fail "token in Nextcloud log" || true

echo "== activity log"
for i in $(seq 90); do
    n=$(docker exec "$PG" psql -U boudislm_dba -d boudislm -Atc "select count(*) from boudislm.code_audit_v2 where source='keys' and event='key_refused'")
    [ "$n" -ge $((refused_before + 2)) ] && break; sleep 1
done
[ "$n" -ge $((refused_before + 2)) ] && ok "refusals reached the activity log ($((n - refused_before)) new)" || fail "refusals not in the activity log ($refused_before -> $n)"

ca -o /dev/null -X DELETE "$A" >/dev/null
in_nc "rm -r -- '$W'"
[ $FAILS = 0 ] && echo "BOUDICACRYPT TEST PASSED" || echo "BOUDICACRYPT TEST FAILED ($FAILS)"
exit $FAILS
