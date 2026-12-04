# xterm.js (vendored, MIT)

Terminal for Boudica Code's test environment (2026-12-04).

| File | Package | sha512 (npm integrity of the .tgz) |
|---|---|---|
| xterm.js, ../../../css/xterm.css | @xterm/xterm 6.0.0 | TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg== |
| addon-fit.js | @xterm/addon-fit 0.11.0 | jYcgT6xtVYhnhgxh3QgYDnnNMYTcf8ElbxxFzX0IZo+vabQqSPAjC3c1wJrKB5E19VwQei89QCiZZP86DCPF7g== |

Copied unchanged from each package's lib/ (UMD builds). Both are UMD: with
Monaco's AMD loader on the page they would register as AMD modules instead
of setting window.Terminal / window.FitAddon, so templates/main.php loads
them BEFORE vendor/monaco/vs/loader.js.
