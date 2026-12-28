#!/bin/bash
# Throwaway Nextcloud (SQLite) with the boudicaai app: the Knowledge Base
# folder over WebDAV. Usage: nckb.sh <image> <boudicaai dir>
set -uo pipefail
IMG="$1" APP="$2" C=nckbtest-$$
trap 'docker rm -f -v $C >/dev/null 2>&1' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (got '$2', want '$3')"; fails=$((fails + 1)); fi; }
docker run -d --name $C -e SQLITE_DATABASE=t -e NEXTCLOUD_ADMIN_USER=ann -e NEXTCLOUD_ADMIN_PASSWORD=Throwaway-12345 \
   -e NEXTCLOUD_TRUSTED_DOMAINS='*' "$IMG" >/dev/null
occ() { docker exec -u www-data $C php occ "$@"; }
for i in $(seq 80); do occ status 2>/dev/null | grep -q 'installed: true' && break; sleep 1; done
IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' $C)
for i in $(seq 40); do [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://$IP/status.php)" = 200 ] && break; sleep 0.5; done
docker cp -q "$APP" $C:/var/www/html/custom_apps/boudicaai && docker exec $C chown -R www-data /var/www/html/custom_apps/boudicaai
occ app:enable files_external >/dev/null; occ app:enable boudicaai >/dev/null || echo "FAIL app not enabled"
D=/mnt/kb; R="Boudica AI Knowledge Base"
docker exec $C bash -c "mkdir -p $D/sub; cd $D; for f in a.txt b.txt c.txt sub/d.txt; do echo doc > \$f; echo person-1 > \$f.owner; done; echo x > a.txt.driveid; echo x > w.txt.bcpart; chown -R www-data $D"
id=$(occ files_external:create "$R" local null::null -c datadir=$D | grep -oE '[0-9]+$')
# The options RagStorageMountListener gives it.
opts="$(grep -oE "'(encrypt|filesystem_check_changes)' => (false|[0-9])" "$APP/lib/Listener/RagStorageMountListener.php" | sed "s/'//g; s/ => / /" | tr '\n' ';')"
check "sign-in connects it with these options" "$opts" "encrypt false;filesystem_check_changes 1;"
occ files_external:option "$id" encrypt false >/dev/null
occ files_external:option "$id" filesystem_check_changes 1 >/dev/null
occ files_external:applicable "$id" --add-user ann >/dev/null
check "folder connected" "$(occ files_external:verify "$id" | grep -c 'status: ok')" 1
B="http://$IP/remote.php/dav/files/ann"; K="$B/Boudica%20AI%20Knowledge%20Base"
dav() { curl -s -o /dev/null -w '%{http_code}' -u ann:Throwaway-12345 "$@"; }
names() { curl -s -u ann:Throwaway-12345 -X PROPFIND -H 'Depth: 1' "$1" | grep -o '<d:href>[^<]*' | sed 's#.*/\([^/]\)#\1#; s#/$##' | tail -n +2 | sort | tr '\n' ' '; }
disk() { docker exec $C bash -c "cd $D; find . -type f | sort | tr '\n' ' '"; }
# Web requests keep the list of enabled apps for about 3 s: wait until they see it.
for i in $(seq 20); do names "$B/" | grep -q 'Knowledge%20Base' && break; sleep 0.5; done
check "folder is in Files" "$(names "$B/" | grep -c 'Knowledge%20Base')" 1
check "folder lists documents only" "$(names "$K/")" "a.txt b.txt c.txt sub "
check "subfolder too" "$(names "$K/sub/")" "d.txt "
check "asked for by name: not found" "$(dav "$K/a.txt.owner") $(dav "$K/a.txt.driveid") $(dav "$K/w.txt.bcpart")" "404 404 404"
check "a document still opens" "$(curl -s -u ann:Throwaway-12345 "$K/a.txt")" "doc"
check "upload works" "$(echo new | dav -T - "$K/new.txt") $(docker exec $C cat $D/new.txt)" "201 new"
p="$(echo evil | dav -T - "$K/new.txt.owner")"; check "forged owner refused" "${p:0:1} $(disk | grep -c new.txt.owner)" "4 0"
p="$(echo evil | dav -T - "$K/b.txt.OWNER")"; check "capitals refused too" "${p:0:1}" 4
p="$(dav -X MOVE -H "Destination: $K/b.txt.owner" "$K/new.txt")"; check "rename onto an owner file refused" "${p:0:1} $(docker exec $C cat $D/b.txt.owner)" "4 person-1"
p="$(dav -X DELETE "$K/b.txt.owner")"; check "delete of an owner file refused" "${p:0:1} $(docker exec $C cat $D/b.txt.owner)" "4 person-1"
check "rename keeps the owner" "$(dav -X MOVE -H "Destination: $K/a2.txt" "$K/a.txt") $(docker exec $C bash -c "cat $D/a2.txt.owner; ls $D/a.txt* 2>/dev/null | wc -l" | tr '\n' ' ')" "201 person-1 0 "
check "delete leaves nothing behind" "$(dav -X DELETE "$K/b.txt") $(disk | grep -c 'b\.txt')" "204 0"
check "moved out: arrives, nothing behind" "$(dav -X MOVE -H "Destination: $B/c.txt" "$K/c.txt") $(curl -s -u ann:Throwaway-12345 "$B/c.txt") $(disk | grep -c 'c\.txt')" "201 doc 0"
check "folder delete" "$(dav -X DELETE "$K/sub") $(disk | grep -c sub)" "204 0"
echo keep > /tmp/ow$$; check "an ordinary folder is untouched" "$(dav -T /tmp/ow$$ "$B/x.owner") $(curl -s -u ann:Throwaway-12345 "$B/x.owner")" "201 keep"; rm /tmp/ow$$
check "trash shows documents only" "$(curl -s -u ann:Throwaway-12345 -X PROPFIND -H 'Depth: 1' "http://$IP/remote.php/dav/trashbin/ann/trash/" | grep -c 'owner')" 0
docker exec $C bash -c "echo doc > $D/late.txt; echo person-2 > $D/late.txt.owner; chown www-data $D/late*"
check "a file Boudica adds later" "$(names "$K/")" "a2.txt late.txt new.txt "
# Same second as the last look: the folder's time put back to what Nextcloud has.
t=$(docker exec $C stat -c %Y $D)
docker exec $C bash -c "echo doc > $D/same.txt; chown www-data $D/same.txt; touch -d @$t $D"
check "a file added in the same second" "$(names "$K/")" "a2.txt late.txt new.txt same.txt "
docker exec $C sh -c 'grep -c "\"level\":[34]" data/nextcloud.log 2>/dev/null' | sed 's/^/errors in its log: /'
docker exec $C sh -c 'grep "\"level\":[34]" data/nextcloud.log' | grep -oE '"(app|method|url|message)":"[^"]{0,160}' | paste - - - - | sort | uniq -c
echo "$fails failed"; exit $((fails > 0))
