# Boudica speaker map: a filter between the signalling server's log output
# and the container's stdout. Every line is passed through unchanged; three
# kinds of line are also written, reduced to ids only, to a small
# tab-separated file the Nextcloud container reads when it transcribes a
# call (boudicaai CallSpeakerMap). This is what lets a call summary say who
# said what: Janus records each person's audio as its own file named after
# a Janus room number, and only the signalling server knows which person
# owns that room.
#
#   S <time> <public session id> <Nextcloud user id>     (Register user)
#   J <time> <public session id> <Talk room token>       (joined room)
#   R <time> <Janus room number> <public session id>     (subscriber attached)
#
# No IP address, country, browser or private session id is copied.
# The R line only appears once someone else subscribes to that person's
# stream, i.e. in any call with two or more people; a one-person call has
# one track, which needs no name matching.
#
# The log wording comes from the vendored signalling source (VENDOR_PIN.md):
#   server/hub.go     "Register user %s@%s from %s in %s (%s) %s (private=%s)"
#   server/clientsession.go "Session %s joined room %s with room session id %s"
#   sfu/janus/janus.go "Attached subscriber to room %d of publisher %s ..."
# After a signalling upgrade, check these three still match (the
# Dockerfile fails the build if the source strings change).
#
# The file is rotated to <file>.1 after MAX_LINES lines, so it never grows
# past about two files of that size.

BEGIN {
    if (OUT == "") OUT = "/var/lib/boudica-speakers/speakers.tsv"
    if (MAX_LINES == "") MAX_LINES = 20000
    written = 0
}

function emit(kind, a, b) {
    # Ids never contain tabs or newlines in practice; strip them anyway so
    # one odd value can never break the file's columns.
    gsub(/[\t\r\n]/, "", a); gsub(/[\t\r\n]/, "", b)
    if (a == "" || b == "") return
    if (written >= MAX_LINES) {
        close(OUT)
        system("mv -f '" OUT "' '" OUT ".1'")
        written = 0
    }
    printf "%s\t%d\t%s\t%s\n", kind, systime(), a, b >> OUT
    fflush(OUT)
    written++
}

{
    print
    fflush()
}

/Register user .* from .* \(private=/ {
    # "Register user <userId>@<backend> from <addr> in <country> (<ua>) <publicId> (private=..."
    line = $0
    sub(/^.*Register user /, "", line)
    split(line, parts, " from ")
    who = parts[1]
    # Backend ids never contain "@"; user ids may (e-mail logins), so cut at the LAST "@".
    at = 0
    for (i = length(who); i > 0; i--) if (substr(who, i, 1) == "@") { at = i; break }
    if (at > 1) who = substr(who, 1, at - 1)
    rest = line
    sub(/ \(private=.*$/, "", rest)
    n = split(rest, w, " ")
    emit("S", w[n], who)
    next
}

/Session [^ ]+ joined room [^ ]+ with room session id/ {
    line = $0
    sub(/^.*Session /, "", line)
    split(line, w, " ")
    emit("J", w[1], w[4])
    next
}

/Attached subscriber to room [0-9]+ of publisher [^ ]+ / {
    line = $0
    sub(/^.*Attached subscriber to room /, "", line)
    split(line, w, " ")
    room = w[1]; pub = w[4]
    if (!(room in seen)) {
        seen[room] = 1
        emit("R", room, pub)
    }
    next
}
