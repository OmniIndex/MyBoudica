# boudicacrypt

Nextcloud server-side encryption module `BOUDICA_KEYS`: file keys are kept
only locked by the Boudica key service (boudica_slm `src/file_keys_server.cpp`,
compose service `keys`), reached over this Nextcloud's own Unix socket.

Setup, conversion, tokens, backups: boudica_slm
`product_templates/multiuser/FILE_ENCRYPTION_ADMIN.md`.

Commands: `occ boudicacrypt:status`, `occ boudicacrypt:convert [--dry-run] [-u user]`.
Test (local Nextcloud only): `tests/run_boudicacrypt_test.sh` (read its header).
