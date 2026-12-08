#!/bin/sh
# Boudica wrapper around the upstream /entrypoint.sh: sends the signalling
# server's output through speakermap.awk (see that file) and then hands
# over to the upstream entrypoint with exec, so the signalling server is
# still PID 1 and still receives STOPSIGNAL (SIGUSR1) directly.
#
# The filter reads from a FIFO and writes to this container's original
# stdout. If the speaker-map directory is not writable, the filter still
# passes every line through and only the map is missing.
set -e

MAP_DIR=/var/lib/boudica-speakers
FIFO=/tmp/signaling-log.fifo

mkdir -p "$MAP_DIR" 2>/dev/null || true
chmod 755 "$MAP_DIR" 2>/dev/null || true
rm -f "$FIFO"
mkfifo "$FIFO"

awk -v OUT="$MAP_DIR/speakers.tsv" -f /usr/local/share/boudica/speakermap.awk < "$FIFO" &

exec /entrypoint.sh "$@" > "$FIFO" 2>&1
