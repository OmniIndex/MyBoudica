# Boudica Code

An AI pair-programming workspace built into Nextcloud: a file tree, a
Monaco code editor (the same editor VS Code uses), and a chat panel
where Boudica writes and edits your code — all in one browser tab,
working directly on your Nextcloud files.

---

## What's New (0.13)

**Run and test your code: the Terminal.** Press **▦ Terminal** in the
editor toolbar and a terminal opens under the editor, in a throwaway
test environment for this project, with your project already copied in.
Build it, run it, run its tests, install packages: it is a real Linux
shell with the usual languages and build tools. Your Nextcloud files are
not touched by anything you do there. See
[Testing in the terminal](#testing-in-the-terminal).

**Fix this.** When a command fails, press **Fix this** above the
terminal. Boudica gets the output of the last command (or the lines you
selected) and proposes a fix to the file the error points at, as a
review card like any other change. One press: it sends by itself.

**Copy changes back.** Changed or added files in the terminal (a fix
you made there, a generated file, a lock file)? **Copy changes back**
compares the test environment with your project and shows the
differences as a review card. Nothing is saved until you **Apply**.

**Saving keeps the terminal up to date.** A file you save in the
editor, or a change you apply, is copied into the open test environment
too, so the next build uses it.

**Whole-file changes are checked.** If Boudica sends back only part of
a file instead of the whole file, the change is not offered (it would
delete the rest). The chat says so; try again.

## What's New (0.9)

**Boudica reads your project once.** Press **Read project** under the
chat (or type `/index`), and Boudica reads each file and notes what it is
for. Questions, plans and documentation then draw on the whole project,
with the files most related to your message read in full. The notes are
kept in `.boudica/index.json` inside the project, so they move with it.
Files Boudica changes are read again by themselves; after changing files
yourself, press **Read project** again (only changed files are re-read).

**Plan first, then do.** Work that needs several files (a feature with
its tests, a new module and the code that uses it), or a request for a
plan, now comes back as a **plan**: one line per file, saying what each
gets. Untick what you don't want, edit a line, add a file, then press
**Go**. Boudica writes the files in order, each one seeing the files
already written, and shows them all in one review card: nothing is saved
before **Apply**. Files you left out stay on the plan with **Do the
rest**. Type `/plan <task>` to ask for a plan directly.

**Documentation.** Ask for documentation (or type `/docs`) and Boudica
plans a README for each part of the project, an `ARCHITECTURE.md` and the
main `README.md`, from the project's folders. You check the list, then
**Go**. Anything the code can't tell (a licence, a contact) is left as
`[to fill in: ...]` for you, never made up.

**A next step.** After you apply changes, Boudica may suggest one next
step: code that nothing uses yet, a file without tests (when the project
has tests), or a README that doesn't mention a new file. **Do it** or
**Not now**; nothing happens unless you click.

**Code no longer trips the safety filter.** Your project's files are now
sent to Boudica separately from your message, so the safety checks read
what you typed, not your code. Before this, a C++ file with
`std::filesystem::path` in it could be refused as an injection attempt.

## What's New (0.8.0)

**Bring in code you already have.** The new **⇣ Import** button in the
editor toolbar takes a `.zip` from your computer, a `.zip` already in
your Nextcloud files, or a folder already in your files, and makes it a
project. Boudica Code works out the language, opens the README if there
is one, and tells you in the chat what came in and what was left out.
Projects inside other folders now show up in the project list too.
See [Importing existing code](#importing-existing-code).

**Questions about the whole project (0.8.2).** A question now comes with
the project's file list and the files that say what it is: the README,
build files (`CMakeLists.txt`, `package.json`, ...), any file you name,
then the main source files, up to about 20,000 characters. Before this,
"summarise this project" with no file open was answered without seeing
any file. For a large project, open the file you mean or name it.

## What's New (0.7.0)

**Questions never change your files.** Boudica now works out what each
message wants, in any language: a **question** (an explanation, advice,
a review, "is there a way to...") is answered in the chat and nothing is
written; a **change** to existing files, or a **new file**, is prepared
for you to check. If Boudica took a request for a question, the answer
has a **Change *file* instead** button.

**You see every change before it is saved.** A change to one file opens
in the editor as a review tab (⇄): the file as it is now on the left,
Boudica's version on the right, changes highlighted. **You can type in
the right-hand side** to fix anything before saving. **Apply** saves it,
**Discard** drops it, **Next change** jumps between changes, and
**Inline** shows both in one column (it switches by itself when the
editor is narrow). The same change also appears as a card in the chat,
with **Ask for changes** to have Boudica revise it. One message can
change up to three files; those open from the card's **Review in
editor**, one tab per file. Closing a review tab keeps the proposal in
the chat.

**Questions see your code.** A question is sent with the file it is
about (normally the open one) and the lines you have selected, so "what
does this do?" and "why is this slow?" are answered about your code.
Select some lines first and a change request is about those lines.

If a file changed after Boudica proposed something (you edited it
meanwhile), Apply tells you and asks before replacing your edit.

## What's New (0.6.0)

- **Project memory.** Boudica now remembers things for each project, in
  its own database rather than in files. See *Project memory* below.
  - **Rules**: how you want things done in this project ("Use pytest for
    tests"). A rule can be limited to some files ("src/api/**"). Boudica
    follows your rules whenever it writes or changes code in the project.
  - **Facts**: things that are true about the project ("The database is
    Postgres 16"). Boudica uses a fact when your request needs it.
  - **Save for next time**: Boudica drafts where you got to and what is
    still outstanding. You check and edit it, then save. Next time you
    open the project, the chat starts with *Last time*, and each item
    has a **Start on this** button.
- Project memory is **yours alone**. On a shared project, everyone has
  their own rules and their own outstanding list.

## What's New (0.5.0)

- **Real builds, not just syntax checks.** The `▶ Check` button now
  does an actual compile/build for more stacks — see *Checking and
  building your code* below.
- **A visible Save button.** Saving used to be Ctrl/Cmd+S only — the
  editor toolbar now has a `💾 Save` button too, which turns amber with
  a `*` whenever the open file has unsaved changes.
- **Your work is protected.** Closing a tab or switching projects with
  unsaved changes open now asks first instead of silently discarding
  them.
- **See what an edit actually changed.** Boudica's edit messages now
  include a compact diff (`+N -M` lines) right in the chat log, instead
  of only being recoverable by pulling up a backup.
- **Stop a request mid-flight.** A `Stop` button appears next to Send
  while Boudica's working, so you're not stuck waiting one out.
- **Retry without retyping.** A failed request gets an inline `Retry`
  button in the same chat message.
- **Rename files and folders.** Right-click → Rename in the file tree.
  Renaming a folder that has open files inside it keeps their tabs open
  at the new path.
- **Find in files.** A new 🔍 button in the file tree searches every
  file in the current project for a piece of text — click a result to
  jump straight to that line.
- **Manage projects, not just switch between them.** Hover a project in
  the project-bar dropdown for Rename/Delete.

---

## What it is

Boudica Code combines three things you'd normally juggle separately:

- **A file browser** — the same folders and files sitting in your
  Nextcloud storage, not a separate copy.
- **A code editor** — Monaco, with syntax highlighting for the stacks
  Boudica Code scaffolds (C++, Python, Node.js, TypeScript, Java,
  Bash, Windows Batch) and anything else Monaco recognizes by file
  extension.
- **An AI chat panel** — ask Boudica to create a project, generate a
  file, or edit whatever's currently open, in plain language.
- **A compile/build check** — the `▶ Check` button verifies your code
  (a real build for some stacks, a syntax check for others — see
  *Checking and building your code* below). It never runs anything.
- **A terminal** — **▦ Terminal** opens a throwaway test environment
  with your project copied in, where you can build, run and test it
  (see *Testing in the terminal* below).

---

## How to use it

### The layout

- **Top bar** — the project switcher. Click it to see every project in
  your account, jump between them, or return to **🏠 Home (no
  project)** — your Nextcloud storage's true top level.
- **Left panel** — the file tree for whichever project is currently
  open. Collapsible via the `⟨` toggle if you want the editor wider.
- **Center panel** — the editor. Tabs across the top, a `+ New
  Project` / `💾 Save` / `▶ Check` toolbar underneath, and this Home
  tab itself, which you're reading right now.
- **Right panel** — chat with Boudica. Resizable by dragging its left
  edge.

### Talking to Boudica

Two ways to ask for something. **Just write it, in any language.**
Boudica works out whether you are asking a question (answered in the
chat, nothing is written), asking for a change to existing files (the
open file unless you name others), or asking for a new file. Changes
and new files come back as a review card: see **Editing safely**.

Or use a **slash command** when you want to be explicit:

- `/new <name> <stack>` — scaffold a brand-new project (`cpp`,
  `python`, `nodejs`, `typescript`, `java`, `bash`, `batch`) and switch
  into it. Example: `/new inventory-api python`
- `/create <path> <description>` — write a new file at an exact
  path (shown for review first). Example: `/create src/parser.cpp a CSV line parser`
- `/edit <description>` — change the file currently open in the
  editor (shown for review first).
- `/restore <path> [N]` — undo an AI edit. `N` picks how far back
  (1 = most recent, the default).
- `/status` — a quick summary of the current project.
- `/boudica-key <key>` — manually set your Boudica API key for this
  browser. Rarely needed — Boudica Code tries to connect
  automatically using your Nextcloud identity first.
- `/help` — lists all of this again, in the chat panel itself.

Every AI request shows a live "On it — ..." style message while it's
working, and finishes as a color-coded result: green for success, red
for a real failure, amber for something worth double-checking (like a
guessed project stack). Errors anywhere in the app — not just chat —
now surface here too, so a failed action is never silent.

While a request is working, a `Stop` button appears next to Send if
you want to cancel it — cancelling shows up as a plain "Cancelled.",
not an error. If a request genuinely fails, its message gets an inline
`Retry` button instead of making you retype the whole thing.

### Editing safely

Every time Boudica edits a file that already exists, the *previous*
version is backed up automatically first — you don't have to ask.
`/restore <path>` (or right-click the file → **Restore previous
version…**) brings it back if the edit went the wrong way. Nothing is
ever silently, permanently overwritten.

Nothing Boudica writes is saved until you have seen it. Each change
or new file opens as a review tab in the editor (one file) and appears
as a card in the chat with its diff. Edit the proposed side in the
review tab if something is not quite right: what you see there is what
Apply saves. **Apply** (in the tab or the card) saves every file of the
proposal and backs up the ones that existed, **Discard** saves nothing,
**Ask for changes** revises it. If the file changed after the proposal
was made, Apply says so and offers **Apply anyway**. "Save for next
time" knows which proposals you applied, discarded or edited.

Boudica Code also won't let unsaved work disappear quietly: closing a
tab, or switching projects, with unsaved changes open asks for
confirmation first instead of just discarding them.

### Checking and building your code

The `▶ Check` button (next to the tabs) sends whatever file is open to
be checked. What actually happens depends on the file type:

- **Python, C/C++, Java, TypeScript** — a real compile/build (bytecode
  for Python and Java, an object file for C/C++, transpiled JS for
  TypeScript). Catches more than a plain syntax check would.
- **JavaScript, Bash** — a syntax check.
- **C/C++ headers (`.h`/`.hpp`)** — a syntax/type check (a header on
  its own isn't something that gets built the way a `.cpp` file does).
- **Windows Batch (`.bat`/`.cmd`)** — not supported yet.

None of this ever runs your code — it only parses or compiles it.
To run or test your program, use the terminal (next section).

### Testing in the terminal

**▦ Terminal** in the editor toolbar opens a terminal under the editor.
Behind it is a test environment made just for you and this project:

1. **It starts fresh** ("Starting a fresh test environment…") and your
   project is copied into `~/project` ("Copying your project in…"). The
   terminal opens there.
2. **Use it like any Linux shell.** It has C/C++ (gcc, cmake, make,
   ninja, gdb), Python 3 with pip and venv, Node.js with npm, Java with
   Maven, Go, SQLite, git and the usual command-line tools.
3. **Packages can be installed** from the main package registries
   (PyPI, npm, Maven Central and Gradle, Go modules, crates.io,
   RubyGems, Packagist). The rest of the internet, your company network
   and Boudica's own services cannot be reached from it.
4. **Your files are safe.** The test environment works on a copy. To
   bring changes made there into your project, press **Copy changes
   back** (below). Files you save in the editor, and changes you apply,
   are copied in by themselves ("Saved ... into the test environment
   too").

**Fix this.** After a command fails (a build error, a failing test, a
stack trace), press **Fix this**. Boudica gets the output of the last
command, or only the lines you selected in the terminal, and proposes a
fix to the file and line the error names. The change comes as a review
card: check it, **Apply**, then run the command again. Long output is
shortened, keeping its start and end.

**Copy changes back.** Press it to see what is different in
`~/project` from your project: changed, new and deleted files, shown as
one review card ("Made in the terminal. Nothing is saved until you
apply it."). Left out: build and tool folders (`.git`,
`node_modules`, `__pycache__`, virtual environments and similar),
binary files, and any text file over 1 MB; the chat lists what was
left out. At most 500 files at a time.

**Limits.** Each test environment has 2 CPU cores, 4 GB of memory and
3 GB of disk; a program that uses more memory stops the environment
(the terminal says so). Only a few can run at once on a server: if all
are in use, you see your place in line and yours starts by itself.

**It is thrown away.** **Close** deletes the test environment and
everything in it, and so does switching project. After 15 minutes with
no typing or output it is deleted too (the terminal warns you a minute
before). Copy back anything you want to keep first. Hiding the terminal
with the toolbar button keeps it running.

### C++ header/implementation pairs

Ask for a new `.cpp` file in a C++ project (e.g. *"build a
BankAccount class with deposit and withdraw"*) and Boudica Code
generates the header first, then writes the implementation to match
it exactly — the same two-file pattern you'd write by hand, done in
one request. This is specific to C++ for now; other stacks generate a
single file per request.

---

## Project memory

Open it with the **Project memory** button above the chat (or `/memory`).
It lists:

- **Outstanding**: what is still to do, from your saved sessions or added
  by hand. Tick an item when it is done (it moves to *Done recently*,
  where you can reopen it). **Start on this** puts the item in the
  message box for you to send or adjust; nothing runs by itself. An item
  is marked *may be out of date* when a file it is about has changed or
  gone since you saved it, or when it is over 30 days old.
- **Rules for this project**: added here or with `/remember <rule>`. Fill
  in *Only for files* to limit a rule to some files, e.g. `src/api/**`,
  `*.py` or `tests/`. Each rule shows when it was last used; one that
  has not been used for 60 days is flagged so you can decide whether to
  keep it. If you add a rule that says nearly the same as an older one,
  the new one replaces the old one.
- **Facts about this project**: added here or with `/fact <fact>`.

Rules and facts are checked by Boudica's safety rules before they are
used. One that fails says so in the list; edit or remove it.

**Save for next time** (button above the chat, or `/save`): Boudica reads
this session and drafts *where things stand* plus any new items still to
do. It only suggests an item it can point to in the session. You can
edit the summary, change, remove or add items, then **Save**. Saving
replaces your previous *Last time* summary; items you remove from the
list are treated as done.

Where it is kept: in Boudica's database, under the project's id. The id
is a random number stored in the project's `.boudica_project.json`
(added the first time you use project memory), so memory follows the
project if you rename or move its folder.

## Project management

### Creating a project

Either:

- The **`+ New Project`** button in the editor toolbar — opens a
  dialog for the name, stack, and (via Nextcloud's own folder picker)
  where it should live, or
- `/new <name> <stack>` in chat — always creates at the top level of
  your storage.

Either way, the new project is scaffolded with a sensible starting
structure for its stack (a `CMakeLists.txt` for C++, `package.json`
for Node/TypeScript, etc.), a `.gitignore`, a `README.md`, and a small
`.boudica_project.json` marker file Boudica Code uses to remember the
project's name and stack later.

### Importing existing code

The **⇣ Import** button in the editor toolbar offers three ways in:

- **A .zip from this computer** — uploaded and unpacked into a new
  project folder. Give it a name (taken from the file name to start
  with) and, if you like, a location.
- **A .zip in your files** — the same, for a `.zip` already in your
  Nextcloud storage.
- **A folder in your files** — the folder becomes a project where it
  is. Nothing in it is moved or changed; Boudica Code only adds its
  small `.boudica_project.json` file. A folder that already is a
  project just opens.

When unpacking a `.zip`:

- A `.zip` that holds a single folder (like `myapp-main.zip` downloaded
  from a code host) imports that folder's contents.
- Folders nobody edits by hand are left out: `.git`, `node_modules`,
  `__pycache__`, virtual environments (`venv`, `.venv`) and tool caches,
  plus files like `.DS_Store`. Symbolic links are left out too. The chat
  says what was left out and how many files.
- Limits: 200 MB zipped, 5,000 files, 50 MB for one file and 500 MB in
  all once unpacked. A `.zip` over a limit is refused and nothing is
  left behind.
- A `.zip` whose paths would land outside its own folder is refused.
- A few names Nextcloud never stores (for example `.htaccess`) can't be
  imported; the chat lists any file that couldn't be written.
- An exported Boudica Code project keeps its name and language, but as a
  copy it starts with its own, empty project memory.

Nothing from the imported code is run.

### Switching, renaming, and deleting projects

Click the project name at the very top of the screen. The dropdown
lists every project Boudica Code recognizes in your account (anything
with that `.boudica_project.json` marker, in any folder; a project
inside another folder shows that folder before its name), plus **🏠 Home (no
project)** to step back out to your Nextcloud storage's real top
level — useful if you want to browse or manage files outside any
particular project.

Hover a project in that dropdown for two more actions: a pencil icon to
**rename** it, and a trash icon to **delete** it, along with
everything inside — this can't be undone, so it asks for confirmation
first. Switching to a different project with unsaved changes open
asks too, since the tabs you have open get cleared; renaming the
project you're currently in doesn't have that problem — your open
tabs stay exactly where they were.

### Managing files

Right-click anything in the file tree for **Rename, Cut, Copy, Paste,
Download, Delete**, and — on files — **Restore previous version…**.
Paste behaves like a desktop file manager: drop it on a folder and it
goes inside; drop it on empty space and it lands in the current
directory. Renaming or moving a file that's currently open in the
editor keeps its tab open at the new path — nothing gets orphaned.
The toolbar above the tree also has quick buttons for new
files/folders, refreshing, and zipping the whole project for download.

### Finding things

The 🔍 button in the file tree's toolbar opens a search box that greps
every file in the current project for a piece of text (case-
insensitive). Results show the file, line number, and a snippet of
that line — click one to open the file with the cursor already on
that line. It needs a project open: searching from **🏠 Home** would
mean scanning your entire Nextcloud storage rather than one project,
so that's blocked.

### Recovering from a bad edit

Covered above under *Editing safely* — worth repeating here since it's
squarely a project-management concern: `/restore <path> [N]` or the
file tree's right-click menu, any time an AI edit isn't what you
wanted.

---

## Known issues

Some of these are deliberate scope decisions, not bugs — noted where
that's the case.

- **Running code is in the terminal only.** The `▶ Check` button still
  only compiles or parses; to run or test, open **▦ Terminal**. The
  test environment has no graphical display, and the internet is
  limited to package registries.
- **No git integration.** *Deliberate, for now.* Projects scaffold
  with a `.gitignore`, but there's no `init`/`commit`/`push` from
  within the app.
- **Multi-file generation is C++-only.** Header/implementation pairs
  work for C++; every other stack generates one file per request.
- **One active project at a time.** There's no split view across two
  projects simultaneously — switching projects replaces what the file
  tree and editor are pointed at.
- **Find in files reads every file in the project, one at a time.**
  Fine for a small scripting project; a very large one will take
  longer to search. Binary-looking files (images, archives, etc.) are
  skipped automatically.
- **External content in the editor (like this page, if it's ever
  pointed at an outside site) depends on that site's own CORS
  settings.** Content bundled inside Boudica Code itself, like this
  guide, doesn't have this limitation.
- **Auto-connecting to Boudica depends on your Nextcloud identity
  matching an existing Boudica account**, or successfully signing up
  for a new one automatically on first use. If that fails, `/boudica-key`
  is the manual fallback.
- **Very large accounts may make project-switching slightly slower** —
  the switcher checks each top-level folder in your storage for a
  Boudica Code project marker, which scales with how much you keep at
  the top level of your account.

If something here doesn't match what you're actually seeing, that's
worth reporting — this guide describes the app as built, not as
planned.
