# Spec: workspace env files

**Goal:** each cloned repo's `.env` is seeded, listed and edited from the iPhone app, the TUI and the CLI; values live only in the repo's `.env` (0600) on each Mac.

Built in three lanes that can ship as one PR: A daemon core, B CLI and TUI, C iOS. Lane A first.

## Verified code facts (the design rests on them)

- `Store.runCommand` (`daemon/src/store/store.ts`) writes each command's **result** (not its args) to the `commands` table; `dispatch` in `daemon/src/server/server.ts` answers a repeated id with a bare `ack`. Read commands (`READ_COMMANDS`, `onRead`) bypass the store and send one `state` frame to the requester only.
- Command args are never logged or stored. The daemon has no per-command log.
- Tokens are minted only by `issueToken` (pairing) and `cliToken` (`daemon/src/cli/wsStore.ts`). No agent or run tokens exist today, so no refusal code is added.
- `git()` in `daemon/src/github/git.ts` throws `CommandError` on any non-zero exit; `git check-ignore -q` exits 1 for "not ignored".
- iOS: `fs_file` and most read replies are memory only (`applyOpenedState` returns `false`); `commandAsync` in `LiveSync.swift` returns the ack `result` and never uses the outbox.
- `Oasis-but-better/pebble-backend` has `.env` but **no template** (`.gitignore` ignores `.env`, `*.env`, `.env.*`).

## Decisions

1. **Discovery** (`discoverEnvFiles(repoDir)`): walk the repo root and folders to depth 2 (root = 0). Skip `node_modules`, `venv`, every name starting with `.` (covers `.git`, `.venv`), and symlinked folders. In each folder the template is the first of `.env.example`, `.env.sample`, `.env.template`. Each template gives a target `.env` in the same folder. A folder with `.env` and no template is listed too. Cap: 20 files, sorted by path.
2. **Parser** (`parseDotenv(text): DotenvLine[]`, `DotenvLine = { kind: "other", text } | { kind: "pair", text, key, value, exported }`). Split on `\n`; `text` is raw, so `serializeDotenv(parseDotenv(t)) === t` for every input. Pair line: `^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$`. Value: `'…'` literal and may span lines; `"…"` may span lines, unescapes `\n \r \t \" \\`; unquoted is cut at whitespace-then-`#` and trimmed. An unterminated quote makes the line `other`. Repeated key: the last one wins on read.
3. **Writer** (`setDotenvValues(lines, values)`): a string replaces the value of every line with that key, and keeps `export `. `null` removes every line with that key. A new key goes at the end, after a newline. Other lines stay byte-identical. `encodeValue`: bare when `/^[A-Za-z0-9_.\/:@+,=%-]*$/`, else single quotes when there is no `'`, `\` or newline, else double quotes with `\\ \" \n` escaped. Key rule `/^[A-Za-z_][A-Za-z0-9_]*$/`, value ≤ 64 KiB with no NUL, ≤ 200 keys per call.
4. **Path rule** (`resolveEnvTarget(repoDir, rel)`), following `FileReader.resolve` in `daemon/src/workspace/files.ts`: refuse an absolute `rel`, a `..` or `.git` segment, or a basename that is not `.env`. `realpath(parent)` must be inside `realpath(repoDir)`. An existing target must be a regular file (lstat, not a symlink). Error text: `path not allowed: <rel>`.
5. **Atomic write** (`writeEnvFile`): write `.<name>.oasis-<random>.tmp` in the same folder with mode 0600, fsync, `rename`, then `chmod 0600`. Remove the tmp file on failure. A new file may be created when its parent folder exists (Copy from another Mac, Add key).
6. **Git safety**, added to `daemon/src/github/git.ts`:
   - `isIgnored(dir, rel)`: exit 0 is `true`, a `CommandError` with code 1 is `false`, anything else is rethrown.
   - `isTracked(dir, rel)`: `git ls-files --error-unmatch -- <rel>`.
   - `excludeLocally(dir, rel)`: append `/<rel>` to the file that `git rev-parse --git-path info/exclude` names, once only.

   Rules:
   - A tracked `.env` is always refused: `env_tracked: <rel> is tracked by git`.
   - An untracked `.env` that git does not ignore is refused with `env_not_ignored: <rel> is not ignored by git`, unless `exclude: true`. Then Oasis calls `excludeLocally` and writes.
   - Why this rule: the exclude is local and never committed. It does not touch the repo's `.gitignore`. It makes the next `git add -A` safe.
   - Oasis never runs `git add` or `git commit`.
7. **Seed on clone** (`seedEnvFromTemplates(repoDir)`): `WorkspaceManager.cloneRepo` (`daemon/src/workspace/manager.ts`) calls it in try/catch, only after a fresh `this.gh.cloneRepo`. For each target that has a template, has no `.env`, and is ignored, it copies the template bytes through `writeEnvFile`. A target that is not ignored is skipped. `workspace.create` (github) and `repo.add`, and so `oasis workspace new --repo` and the TUI, all reach it. `createRepo`, `attachGithub` and `inspectFolder` do not seed.
8. **Summary**: `Repo.env?: { files, set, total }`. `total` counts keys per file (template ∪ `.env`). `set` counts keys with a non-empty value in `.env`.
   - It is computed by an in-memory `EnvSummaries` cache in `daemon/src/daemon/daemon.ts` and added in `decorate`. It is never stored.
   - `decorate` now always runs. Today it is passed only when `opts.hosts`; `host_status` stays conditional.
   - The cache refreshes at start, every `STATUS_EVERY_MS` (60 s), after `env.set` and `env.status`, on a `workspace` state frame, and on `refresh` `repos`.
   - It emits a `workspace` state frame only when a summary changed. That also stops a refresh loop.

## Protocol (update `docs/protocol.md` in the same change)

Types in `daemon/src/contract/entities.ts`:
- `EnvKey { key, set, in_template, in_env }`
- `EnvFile { path, template?, exists, ignored, tracked, keys: EnvKey[] }`
- `RepoEnv { workspace, repo, files: EnvFile[], read_at }`
- `EntityMap.repo_env: RepoEnv`, also added to `ENTITY_NAMES`.

Commands go in `commands.ts` (also `COMMAND_NAMES`) and `guards.ts`. None of them queue.

| Command | Args | Path in `server.ts` | Reply |
|---|---|---|---|
| `env.status` | `{ workspace, repo }` | `READ_COMMANDS`, `READ_ENTITY` -> `repo_env`, `readId` `<workspace>\|<repo>` | `state` `repo_env` to the requester. No values. |
| `env.reveal` | `{ workspace, repo, path }` | new `ENV_COMMANDS` -> `onEnv` (like `onRevoke`) | `ack.result = { path, values: Record<string,string> }`, to the requester only |
| `env.set` | `{ workspace, repo, path, values: Record<string,string\|null>, exclude? }` | `onEnv` | `ack.result = { file: EnvFile }` (no values). Then the bus emits `repo_env` and `workspace` |

- `onEnv` never calls `store.runCommand` or `getCommandResult`. Ids are not recorded. A repeated `env.set` writes again and is idempotent by content.
- `ServerOptions.env?: { reveal(args), set(args) }`. When it is missing, `onEnv` acks with `ok:false`.
- Implementations live in `daemon/src/workspace/env.ts`. Repos are looked up as in `findRepo` (`github/handlers.ts`).
- No `console.*` call anywhere in the env code prints a value.

## Lane B: CLI and TUI

- **`daemon/src/cli/envCmd.ts`** (new). It is dispatched from `main.ts` `case "env"`, with help in `help.ts`.
  - It works on files directly through `env.ts` and `listWorkspaces`. The daemon is not needed.
  - `oasis env [<ws> [<repo>]]` prints status lines such as `<ws>  <repo>  .env  3 of 8 set  missing: A, B`. With a repo it prints each key as `set`, `missing` or `template only`.
  - `oasis env set <ws> <repo> KEY [--file <rel>] [--exclude]`. The first positional `set` is the subcommand.
  - The value comes from `io.secret`, never from argv. A `KEY=value` argument is refused with the usage text.
  - Default file: the root `.env`, or the only file found. With several files, `--file` is required.
  - `Io` (`cli/context.ts`) gets an optional `secret?(question): Promise<string>`.
    - `terminalIo`: on a TTY it prompts without echo. Otherwise it reads all of stdin and strips one trailing newline.
    - `scriptedIo` (`cli/testkit.ts`) takes `secrets?: string[]`.
- **TUI.** New `daemon/src/tui/screens/WorkspaceEnv.tsx` (`EnvView`), opened from `Workspaces.tsx` by the Enter-menu action "Environment" and key `v` (`e` is taken).
  - It picks a repo with `Choose` when there are several, then lists files and keys with `Rows` (set or missing).
  - Enter edits a key in `TextField` with a new `mask` prop that renders `•` per character. It saves through `runJob` with `writeEnvFile` and `setDotenvValues`.
  - `env_not_ignored` asks `io.confirm` before it retries with `exclude`.
  - Output names the key and the file, never the value. There is no copy between Macs.

## Lane C: iOS (design-system tokens `T.*`, `Card`, `Row`, `Hairline`, `Tag`, `SectionLabel`)

- `ios/Sources/Env.swift` (new):
  - Structs `EnvSummary`, `EnvKeyInfo`, `EnvFileInfo`, `RepoEnvInfo`, and `extension Mapper { static func repoEnv(_:) }`.
  - Pure functions `envLabel(_:) -> String` ("3 of 8 set") and `envCopyPlan(local:remote:) -> [EnvChange]`. Each change is added or changed; an empty remote value is skipped.
  - `EnvView`:
    - One section per file. Each key row has a `SecureField` that starts empty with placeholder "Set" or "Not set".
    - An eye toggle (`eye`, `eye-closed`) calls `env.reveal` and fills the fields.
    - "Add key" appends a row. Save sends only the changed keys through `commandAsync("env.set")`.
    - `env_not_ignored` shows a confirm, "Add to this Mac's git exclude and save?", then retries with `exclude: true`.
    - Values live only in `@State`. They are cleared on `onDisappear` and when `scenePhase` leaves `.active`.
  - "Copy from <Mac>" shows for each other live Mac with a repo of the same id (slug) and `env.files > 0`.
    - It reads `env.status` there, then `env.reveal` for the same `path` on both Macs.
    - It shows a sheet with the changed key names (values masked), then calls `env.set` on this Mac.
    - It may create the file. It never sends `null`.
- `Model.swift`: add `Workspace.repoEnv: [String: EnvSummary]` and `Route.env(workspace:repo:)`.
- `Live/Projection.swift`: parse `repos[].env`.
- `Live/LiveSync.swift`: in `applyOpenedState`, `"repo_env"` goes to the store and returns `false`, so it is never written to disk.
- `App.swift`: a destination for `.env` and the launch arg `env:<mac>/<id>|<repo>`. Add the launch arg to `ios/README.md`.
- `Repos.swift`:
  - `RepoDetail` gets a Card row, `Row(icon: "key", title: "Environment", detail: envLabel)`. Its detail is "No env file" when `files == 0`. It shows `Tag(text: "\(missing) missing", color: T.warning)` when `set < total`, and pushes `.env`.
  - `RepoSummaryRow` gets the trailing `Tag("Env \(set)/\(total)", T.warning)` before `Chevron` when `set < total`.

## Acceptance criteria

1. A fresh clone through `repo.add` of a repo with an ignored `.env.example` has a `.env` with the template's bytes and mode `0600`.
2. With no template, or with a `.env` that is not ignored, the clone creates no `.env`.
3. `env.status` lists template keys merged with `.env` keys. Its frame contains no value.
4. `env.reveal` values appear only in the requester's `ack`. Other clients get no frame with them. `getCommandResult(id).found` is `false`.
5. After `env.set` with a sentinel value, the bytes of `oasis.db` and `oasis.db-wal`, every frame sent, and `~/.oasis/logs` do not contain the sentinel.
6. `env.set` keeps comments, order and `export `. It appends new keys, removes keys set to `null`, and leaves mode `0600`.
7. Traversal, `.git`, a symlink escape and a name other than `.env` are refused.
8. A tracked target fails with `env_tracked`. An untracked target that is not ignored fails with `env_not_ignored`. With `exclude: true` the write succeeds and `info/exclude` holds `/<rel>`.
9. The `workspace` frame's `repos[].env` shows `{files,set,total}` and updates after `env.set`.
10. `oasis env set` never takes the value from argv and never prints it.
11. iOS shows "Environment · 3 of 8 set", masked fields and the Copy preview. Values are not in `DiskCache`.
12. `docs/protocol.md`, `README.md`, `daemon/README.md` and `ios/README.md` are updated. `scripts/verify.sh --full` prints `VERIFY PASS`.

## Test plan

- `daemon/src/workspace/env.test.ts` (new, real temp git repos):
  - Round-trip fixture: comments, blank lines, `export`, both quote styles, an inline comment, a multiline value, a CRLF line, no final newline.
  - `set`, `null` and append cases.
  - `encodeValue` re-parses to the same value.
  - Discovery: depth and skip rules.
  - Path escapes and mode `0600`.
  - Tracked, not-ignored and `exclude` cases.
  - Seeding through `cloneRepo` with a fake `gh` that creates the repo.
- `daemon/src/server/server.test.ts`: criteria 4, 5 and 9.
- `daemon/src/contract/guards.test.ts`: bad keys, non-string values, `null` accepted.
- `daemon/src/contract/docs.test.ts` passes.
- `daemon/src/cli/cli.test.ts` (`makeCtx`, `fakeRunner`, temp HOME): status output; `set` through `secrets`; the `KEY=value` argv form refused; the value absent from `out`.
- `daemon/src/tui/tui.test.tsx`: the key list, masked input, the value never in `lastFrame()`.
- `ios/Tests/EnvTests.swift`: `Mapper` parsing of `repos[].env` and `repo_env`, `envLabel`, `envCopyPlan`.
- Gates: `scripts/verify.sh --fast` while working, `scripts/verify.sh --full` before done. UI evidence: screenshots from the simulator against two dev daemons (`ios/README.md`).

## Out of scope

- `.env.local`, `.env.production` and other target names; editing templates.
- `${VAR}` interpolation semantics.
- Keychain or any secret store; automatic sync; daemon-to-daemon traffic.
- Matching a fork to its upstream slug.
- Copy between Macs in the TUI or CLI.
- Changing `.gitignore`.
- Fixing the stale "agent run tokens left out" wording in the `paired` row.

## Resolved by the lead

1. `pebble-backend` gains a `.env.example` in its own PR (chore/env-example), so seeding works there once merged.
2. Files: `fs.read` refuses a file whose name is `.env` (code `env_file`, message "Open it in Environment"). `fs.list` still lists it. In the iOS Files screen, tapping a `.env` row opens the Env screen for that repo instead of the file viewer. Add a daemon test that `fs.read` of `.env` is refused and that `.env.example` still reads.

## Addendum: add, edit, delete keys and sync the template (2026-12-08)

Owner ask: adding and editing keys everywhere, and carrying new or deleted keys back into the repo's template.

**Keys**
- Add, edit and delete a key in iOS, the TUI and the CLI. Delete uses the existing `env.set` with `null`.
- iOS: each key row gets a delete action (swipe and context menu) with a confirmation that names the key and the file. Save sends `null` for deleted keys. Add key already exists.
- TUI: in the Environment view, `a` adds a key (name, then masked value), `d` deletes the selected key (confirm). Enter still edits.
- CLI: `oasis env unset <workspace> <repo> KEY [--file <path>]`.

**Template sync** (new command `env.template`)
- `{ workspace, repo, path, add?: string[], remove?: string[] }`, where `path` is the `.env` path. It edits the template next to that `.env` (the one discovery found), or creates `.env.example` there when there is none and `add` is not empty.
- `add` appends `KEY=` lines with empty values. Keys already in the template are skipped. Values from `.env` are never copied into the template.
- `remove` deletes every line of that key, keeping comments and order otherwise (reuse `setDotenvValues` with `null`).
- Same path rules as `env.set` (`resolveEnvTarget` for the `.env`, then the template in the same folder; refuse a symlinked template, refuse `.git`). The template's own git state is not checked: it is meant to be tracked. Oasis never stages or commits; the edit shows as an uncommitted change on the repo page.
- It carries no secret values, so it may go through the normal command path. Reply: ack `result: { file }` (an `EnvFile`), then `repo_env` and `workspace` frames as for `env.set`.
- Status already has `in_template` and `in_env`. Drift = keys with `in_env && !in_template` (only in `.env`) and `in_template && !in_env` (only in the template).

**Where the owner meets it**
- iOS add key: a switch "Also add to <template name>", on by default. Save sends `env.set`, then `env.template add`.
- iOS delete key: the confirmation has "Delete" and "Delete and remove from <template name>" (the second only when the key is in the template).
- iOS drift: when keys are only in `.env`, a row above the keys: "2 keys not in .env.example" with action "Add to template". It lists the names first.
- TUI: after `a` or `d`, a y/n question for the template, default yes. `t` adds every only-in-`.env` key to the template.
- CLI: `oasis env set … --template` and `oasis env unset … --template` also update the template; `oasis env template <workspace> <repo> [--file <path>]` adds every only-in-`.env` key; `--remove KEY` (repeatable) removes keys from the template.

**Tests**: template add skips existing keys and never copies values; remove keeps other lines byte-identical; template created when missing; symlinked template refused; CLI unset/template; TUI a/d/t with the value never in a frame; iOS mapper and drift helpers.

## Addendum 2: an editor that feels like editing env vars (2026-12-08)

Owner: the screen should feel like editing a file, like the env var pages of Vercel or Render. Today every key is an always-open text field with one global Save bar.

What those consoles do, and what we take:
- A list of variables: key in mono, value masked as a fixed `••••••••` (never hinting at length), an eye per row to show that one value. Tap a row to edit it. A `…` per row (here: context menu and swipe) with Copy value, Edit, Delete.
- Add variable: a form with Key and Value, and a paste box that takes a whole `.env` (several `KEY=value` lines are split into variables, shown before saving).
- Edit as a file (Render's ".env" editor): the whole file as text, comments included.
- Each change saves on its own. No page-wide Save bar.

**iOS Environment screen** (ios/Sources/Env.swift; design system components)
1. One section per env file. Its header: the path, "N of M set", and the template name. Keys missing a value carry a "Not set" warning tag; the row still opens the editor.
2. Row: KEY (mono) on the first line, value on the second: `••••••••`, the value when shown (mono, up to 3 lines), or "Empty". A trailing eye shows or hides that row's value (uses `env.reveal`, kept in @State, wiped on leave and backgrounding). Tap → Edit sheet. Long press → Copy value, Edit, Delete. Swipe left → Delete (confirmation as today, with the template choice).
3. Header trailing: a `+` (Add) and a `…` menu: Show all values / Hide values, Edit as file, Paste .env, Copy from <Mac> (one item per other Mac), Add N keys to <template> (only when drift).
4. Edit sheet: Key field (rename = set new key, then remove the old one, one `env.set`), Value as a multiline mono field, hidden until its eye is tapped (an empty value is allowed and shown as Empty), a switch "In <template>" reflecting `in_template` (turning it on or off sends `env.template add/remove`), and a destructive "Delete variable" at the bottom. Save at top right, Cancel at top left. Save sends one `env.set`, then a toast.
5. Add sheet: the same form, empty, with "In <template>" on by default. A segmented control "One / Paste .env": the paste mode is a mono text editor; the parsed variables are listed under it (new or replaces, values masked) and Save writes them all in one `env.set`.
6. Edit as file: a full-screen mono text editor with the whole file shown (a banner says values are visible), Save replaces the file, Cancel discards. The file is wiped from memory on leave.
7. Copy from <Mac> keeps today's sheet. When keys are missing, a one-line notice above the list offers it.
8. The template drift notice stays, as a compact row above the list.
9. Remove the global Save bar and the always-open fields.

**Daemon**: `env.set` accepts `content: string` instead of `values` (exactly one of them): the whole new file. It is parsed; every key must pass the shared key rule; at most 256 KiB, no NUL; written atomically with mode 0600 through the same path, tracked and ignore rules. Same own path (`onEnv`), never stored or logged. Update docs/protocol.md.

**Tests**: daemon `content` replace (comments kept as typed, refusals, size cap, values never in store/logs/frames); iOS helpers for paste parsing (`KEY=value`, `export`, quotes, comments, duplicates: last wins) and rename.
