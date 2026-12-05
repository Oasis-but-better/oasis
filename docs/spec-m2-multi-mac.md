# Milestone 2 spec: multi-Mac (one inbox, workspace identity, handover)

The owner decisions D1 to D6 below are fixed. Do not reopen them. This spec splits the work into two PRs on `feat/multi-mac`: PR A (D1 to D4, plus the TUI inbox) and PR B (D5 and D6). Build order stays TUI first, then iOS. PR B starts when PR A merges.

## 1. Decisions (fixed)

- D1. One inbox across all Macs and workspaces. A row shows agent · workspace · Mac (Mac only when 2 or more Macs are paired). Compose: tag an agent and pick a workspace (default: last used). Send starts a fresh session on that workspace's Mac. Replies continue the same session on the same Mac. The Inbox header has no workspace switcher. The Workspace tab keeps it.
- D2. No global "selected Mac". The current workspace decides the Mac in the Workspace tab. Settings › Machines opens each Mac's own page. Quotas inline stay the cross-Mac per-account view. New workspace defaults to the current workspace's Mac.
- D3. App workspace identity = Mac + id. Daemon ids do not change.
- D4. Deep links and launch args that name a workspace or thread carry the Mac.
- D5. Linked workspaces: same GitHub repo set on different Macs. Shown once, with one chip per Mac (branch, changed files, ahead/behind).
- D6. Handover through GitHub: the source saves all work to `oasis/handoff/<workspace>-<UTC time>` without touching its tree, index or branch, and pushes. The target fetches and checks out. The app orchestrates. Daemons never talk to each other.

## 2. Current state (verified on this branch)

- `AppStore.workspaces` flattens all Macs. `Workspace.machine` is set by `Mapper.workspace(_:machine:)`. Daemon ids come from `slugify(name)` (`daemon/src/workspace/manager.ts:22`), so one name on two Macs gives one id.
- Bare-id keys: `store.workspace(_ id: String)` (`ios/Sources/Model.swift:515`), `machine(of:)` (`:517`), `Nav.currentWorkspace` persisted as `oasis.workspace` (`ios/Sources/App.swift:47`), every `Route` case (`Model.swift:10`), `InboxMath.unreadCounts` (`ios/Sources/Inbox.swift:98`), `InboxHub.threads` keyed by thread id, `Nav.init` launch args (`App.swift:56`).
- `selectedMachineRaw` / `selectedMachineID` (`Model.swift:400,441`) feed `githubAccounts`, `planLimits`, `readiness`, `macTools`, `workerClis`, `listedProviders`, `lastSynced`, `syncedLabel` (`ios/Sources/Link.swift:57`), `MacSetupCard` (`ios/Sources/Home.swift`), `MacReadiness.swift:136,183,196`, the Settings Mac page (`ios/Sources/ProfileSettings.swift:23,163,196`), `NewWorkspace.swift:34,94`, `Onboarding.swift:167-246`, `Machines.swift:8,41`, `InboxFixtures.swift:22`.
- `DiskCache` already stores state, opened items and the outbox per machine id. `RepoHub`, `FileHub` and `GraphHub` already key by `machine|workspace|...`.
- Daemon machine id: the `machine.json` `host`, lowercased, with runs outside `[a-z0-9-]` turned into `-` (`daemon/src/cli/daemonctl.ts:97`). Thread ids are `randomUUID()`.
- `inbox.threads` requires `workspace` (`daemon/src/contract/guards.ts:109`; read id built in `daemon/src/server/server.ts:65`). `inbox.search` already takes an optional workspace, and the app fans it out.
- TUI `InboxLane({ client, workspace })` filters by one workspace (`daemon/src/tui/Inbox.tsx:17,25`).
- Migrations end at id 5 (`daemon/src/store/schema.ts`).

## 3. PR A: one inbox, Mac-qualified identity, no selected Mac (D1 to D4)

### 3.1 Acceptance criteria

1. `scripts/verify.sh --full` prints `VERIFY PASS`.
2. `grep -rn "selectedMachine" ios/Sources ios/Tests` prints nothing. At launch the app removes the `selectedMachine` UserDefaults key.
3. `grep -rnE "func workspace\(_ id: String\)|func machine\(of ws: String\)" ios/Sources` prints nothing. Every `Route` case that names a workspace takes a `WorkspaceRef`. `Route.thread` takes a `ThreadRef`.
4. Two dev daemons, each with a workspace named `demo` (see 5.2). The app shows both in the switcher, each under its Mac. Each opens with its own folder path and repos. Unread counts are per Mac. Stopping one daemon greys only its rows.
5. The Inbox tab shows threads from all workspaces on all Macs in one list, newest first. Filters All, Unread and Done apply across all. The tab badge is the total unread count.
6. Each row shows `<Agent> · <workspace name>` and, when 2 or more Macs are paired, `· <Mac label>`. With one paired Mac, no Mac label appears.
7. The Inbox header center is the title "Inbox". It has no workspace pill. The Workspace tab header keeps the pill and the switcher sheet.
8. Compose: the bar shows a workspace chip. It defaults to the last workspace used to send (`oasis.inbox.composeWorkspace`), else the Workspace tab's current workspace, else the first active one. Tapping the chip opens a picker grouped by Mac. The `@` list shows the agents enabled in the picked workspace. Picking a workspace where the chosen agent is off clears the agent chip and shows "<Agent> is off in <workspace>".
9. Send calls `inbox.send` on the picked workspace's Mac and pushes the new thread. Send is disabled, with "<Mac> is not connected", when that Mac is not live.
10. The thread view header shows `<workspace> · <Mac>` (Mac only with 2 or more paired Macs). Reply, done, reopen, forward, read and session go to the thread's own Mac.
11. Done filter: the app sends `inbox.threads { filter: "done" }` without `workspace` to every live Mac and merges the pages.
12. Daemon: `inbox.threads` without `workspace` returns threads of every workspace, newest first, 50 per page, with a working `next_cursor`. With `workspace` it behaves as before.
13. Settings › Machines: each row pushes `.settings(.mac(<machine id>))`. That page shows only that Mac: connection, checks, tools, agent CLIs, GitHub accounts, power, Forget. Opening two Macs one after the other carries no state over.
14. `MacSetupCard` shows one card per Mac with an open check, titled "<Mac>: N items need attention" when 2 or more Macs are paired. Each card opens that Mac's page.
15. New workspace: the Mac picker defaults to the Mac of the Workspace tab's current workspace, else the first live Mac. `loadGithubRepos` and `browseHostDir` require a `machine:` argument.
16. Launch args take `<mac>/<id>`: `-start workspace:<mac>/<id>`, `thread:<mac>/<thread>`, `inbox:<mac>/<id>` (opens the Inbox with the compose chip set to that workspace), `repo:<mac>/<id>|<repo>`, `workspaceSettings:<mac>/<id>`, `files:<mac>/<id>`, `commitGraph:<mac>/<id>|<repo>`, `repoPRs:<mac>/<id>|<repo>|<state>`. A bare `<id>` still works. It resolves to the first active workspace with that id, in paired-Mac order.
17. Deep links: `oasis://workspace?mac=<machine id>&id=<workspace id>[&repo=<repo>]` opens the Workspace tab on it. `oasis://thread?mac=<machine id>&id=<thread id>` opens the thread. An unpaired `mac` shows the toast "That Mac is not paired". A missing workspace or thread shows "Not found on <Mac>". `oasis://connect?host=` is unchanged.
18. Persisted nav: `oasis.workspace` holds `<mac>/<id>`. A bare id stored by an older build resolves once, as in item 16, and is then rewritten.
19. `-connectHost` and `-connectToken` accept comma-separated lists of equal length (connect to each, in order). One value works as before.
20. Search: a message hit opens the thread on the Mac that answered (`ThreadRef(machine: m, id: hit.thread)`). Workspace hits show the Mac label when 2 or more Macs are paired.
21. TUI: the Inbox lane lists threads of every workspace of its Mac. Each row shows the workspace name. Compose asks for the agent, then the workspace (default: the current workspace). `w` still sets the current workspace for the Workspace lane. `daemon/src/tui/inbox.test.tsx` covers both.
22. Screenshots in the PR: the two-Mac switcher, the unified inbox with Mac labels, a one-Mac inbox without them, the compose workspace picker, the thread header, the Settings Mac page of each Mac, the TUI inbox.

### 3.2 Contract changes (copy into `docs/protocol.md`, section Inbox)

| Command | Queues while away | Args & Behavior |
|---|---|---|
| `inbox.threads` | No (read) | `{ workspace?, filter: "all" \| "unread" \| "done", cursor? }` -> `inbox_threads`. Without `workspace`: threads of every workspace on this Mac |

| Entity | Id | Value |
|---|---|---|
| `inbox_threads` (read) | `<workspace or empty>\|<filter>\|<cursor or 0>` | `{ workspace?, filter, threads: Thread[], next_cursor? }`, 50 per page, newest first |

Add the two link forms of item 17 under "QR Deep Link" in `docs/protocol.md` and in `docs/connection-and-cache.md`. Add there: "A workspace in the app is the pair (machine id, workspace id). Workspace ids are unique per Mac only."

No other command, event or error changes in PR A.

### 3.3 Data migration

- Daemon: migration 6 `threads_updated_index`: `CREATE INDEX threads_updated ON threads (updated_at, id);`. No data changes.
- App disk cache: no file migration. State and opened items are already per machine dir. Opened `inbox_thread-*` files load with the machine of their dir (`Mapper.thread(_:machine:)`).
- App UserDefaults: drop `selectedMachine`. Rewrite `oasis.workspace` from a bare id to `<mac>/<id>` on first resolve. New key `oasis.inbox.composeWorkspace` (`<mac>/<id>`).
- Outbox entries already carry `machine`. No change.

### 3.4 Files

Daemon:
- `daemon/src/contract/commands.ts`, `contract/inbox.ts`: `workspace?` on `inbox.threads` args and on `InboxThreadsPage`.
- `daemon/src/contract/guards.ts`: `workspace: opt(idText)` for `inbox.threads`.
- `daemon/src/server/server.ts`: read id `${a.workspace ?? ""}|...`.
- `daemon/src/inbox/store.ts`: `page(workspace: string | undefined, ...)`.
- `daemon/src/store/schema.ts`: append migration 6.
- `daemon/src/tui/Inbox.tsx`, `tui/App.tsx`, `tui/inbox.test.tsx`, `daemon/tui.md`.

iOS:
- `ios/Sources/Model.swift`: add `struct WorkspaceRef: Hashable, Codable` (`machine`, `id`, `key` = `"<machine>/<id>"`, `init?(key:)`) and `ThreadRef` (same shape). Add `Workspace.ref` and `store.workspace(_ ref:)`. Remove `selectedMachineRaw`, `selectedMachineID`, `selectedMachine`, the selected-Mac convenience properties, `planLimits`, `githubAccounts`, `machine(of:)` and `machineName(for:)`. Keep the `(for m:)` functions. `planLabel` and `versionLabel` take a required `on:`. Add `onboardingMachineID` (in memory only, set by `connect`). Change `Route` and make `SettingsPage.mac(String)`.
- `ios/Sources/App.swift`: `Nav.currentWorkspace: WorkspaceRef?`, launch args, `openThread(_ ref: ThreadRef)`, `ScreenStack` badge and `\.machine`.
- `ios/Sources/Inbox.swift`: `InboxThread.machine` and `ref`; `InboxHub.threads: [ThreadRef: InboxThread]`; `InboxMath.list` without a workspace; `unreadCounts` keyed by `WorkspaceRef`; `InboxView` without `ws`; row labels; every command takes a `ThreadRef`.
- `ios/Sources/Composer.swift`: workspace chip and picker.
- `ios/Sources/InboxThread.swift`, `Search.swift`, `Lanes.swift`, `WorkspaceLane.swift`, `Workspace.swift`, `Repos.swift`, `Files.swift`, `CommitGraph.swift`, `Terminal.swift`, `WorkspaceManagement.swift`, `Agents.swift`: refs instead of bare ids.
- `ios/Sources/ProfileSettings.swift`, `Home.swift`, `MacReadiness.swift`, `Machines.swift`, `Link.swift`, `Onboarding.swift`, `NewWorkspace.swift`: an explicit machine everywhere.
- `ios/Sources/Live/LiveSync.swift`, `Live/Projection.swift`: threads carry their machine; comma lists in `connectHost`.
- `ios/Sources/InboxFixtures.swift`: no selected Mac; fixtures on two machine ids.
- `ios/Tests/NavTests.swift`, `ios/Tests/InboxProjectionTests.swift`, new `ios/Tests/WorkspaceRefTests.swift`.
- Docs: `docs/protocol.md`, `docs/connection-and-cache.md`, `ios/README.md` (launch args, two daemons).
- `scripts/dev-daemon.sh` (see 5.2).

Do not touch the id rules in `daemon/src/workspace/manager.ts`.

### 3.5 Test plan

- Vitest: `daemon/src/inbox/inbox.test.ts`: `page(undefined, "all")` across two workspaces, the cursor over 51 threads, `done` and `unread`. `daemon/src/contract/guards.test.ts`: `inbox.threads` with and without `workspace`. `daemon/src/server/server.test.ts`: read id with an empty workspace. `daemon/src/store/store.test.ts`: migration 6 applies on a migration-5 DB.
- OasisTests: `WorkspaceRefTests` (key round trip; bare id resolve; two Macs with the same id stay apart in `unreadCounts` and `store.workspace`). `NavTests` (every launch arg form, bare and qualified; `oasis://workspace` and `oasis://thread` parse). `InboxProjectionTests` (the same thread JSON from two machines gives two rows; the Mac label rule for 1 and 2 Macs).
- Sim against two dev daemons (5.2): items 4 to 11 and 13 to 20, launched with `-connectHost "127.0.0.1:7879,127.0.0.1:7880"`.
- Gate: `cd daemon && npx vitest run src/inbox src/contract src/server src/tui && ../scripts/verify.sh --fast`, then `scripts/verify.sh --full`.

## 4. PR B: linked workspaces and handover (D5, D6)

### 4.1 Acceptance criteria

1. `scripts/verify.sh --full` prints `VERIFY PASS`.
2. Link rule (pure function `LinkMath.groups`, unit tested): key = the sorted, lowercased GitHub slugs of `allRepos` (the `hasGithubRepo` rule; `local` and `local/*` left out). An empty key never links. Two active workspaces on different Macs with equal keys link. If one Mac has two active workspaces with the same key, none of that Mac's workspaces with that key link.
3. Switcher: a section "On several Macs" lists each linked group once, with its Mac labels. The per-Mac sections list the rest. An unlinked workspace whose name exists on another Mac shows its Mac label in the row.
4. Workspace tab, linked workspace: a chip row under the header, one chip per Mac: `<Mac> · <branch> · <n> changed · ↑<ahead> ↓<behind>`. A multi-repo workspace shows the branch when all repos agree, else `<n> branches`; the counts are sums. Tapping a chip makes that Mac's workspace current (D2). An offline Mac's chip shows its cached status and a grey dot.
5. Chip data comes from `workspace.status`. The app reads it on appear, on pull to refresh, and after a handover.
6. The ⋯ menu of a linked workspace has one item "Hand over to <Mac>" per other Mac in the group. Unless both Macs are live, it is disabled with "<Mac> is not connected".
7. The handover sheet shows: each source repo with its branch and changed count; "Agent note from" (default: the newest not-done thread of the source workspace; option "No agent note"); "Continue with" (the agent on the target; default: the source thread's agent if it is enabled on the target workspace, else the first enabled one). Button "Hand over".
8. The flow shows each step with a state: Note (if a thread is picked), Save and push, Check out, New thread. A failed step stops the flow and shows the daemon's error text. No later step runs.
9. Source after handover: `git status --porcelain=v2 --branch`, `git rev-parse HEAD`, the index file bytes and the working tree are the same as before. The e2e test compares them.
10. The handoff commit holds tracked changes (staged and unstaged), deletions, and untracked files that are not ignored. It never holds a file ignored by `.gitignore`, `.git/info/exclude` or `core.excludesFile` (test with an ignored `.env`).
11. Dirty target: `handoff.receive` returns `{ received: false, dirty }`. The app asks "Save <Mac>'s uncommitted work as a branch first?". Yes retries with `save_local: true`. No cancels. After a save, the saved branch holds the work and a stash holds it too.
12. Target after success (owner decision Q1): each handed-over repo is on the source's branch name (`source_branch`; for a detached source, a local `oasis/handoff/<workspace>-<time>`). The branch points at the source's `base`, so real commits arrive as commits. For `kind: "snapshot"` the working tree then equals the snapshot tree and the index equals `HEAD`: changes show as uncommitted, new files as untracked, deletions as deleted, as on the source. `git status --porcelain=v1 -uall` on the target equals the source's, staged/unstaged columns aside. The target leaves repos alone that were clean on the source.
12a. Q3: after a successful receive the target deletes the carrier branch on origin (`git push origin --delete <branch>`) and its remote-tracking ref. A failed delete is not an error; the result says `carrier_deleted: false`. A failed receive leaves the carrier on origin for a retry. `oasis/saved/*` branches stay local; the daemon never pushes them.
12b. Q2: after the new target thread exists, the app calls `inbox.handed_over` on the source thread. The source thread gets `handoff_to: { machine, thread }`, is marked done, and its view shows a closing line "Handed over to <Mac>" that opens the new thread. Reopen still works.
13. A new thread on the target Mac: its ask holds "Handed over from <Mac>. Branch <branch> is checked out in: <repos>." and then the note. The thread has `handoff_from`. Its view shows "Handed over from <Mac>", which opens the source thread.
14. Every failure case in 4.4 has a Vitest case and returns its error code.
15. Screenshots in the PR: the switcher with a linked group, the chip row, the handover sheet, each step state, the dirty-target prompt, the new thread with its back link.

### 4.2 Contract changes (copy into `docs/protocol.md`)

New section "Handover", after Inbox. Every command here needs a live Mac.

| Entity | Id | Value |
|---|---|---|
| `workspace_status` (read) | `<workspace>` | `{ workspace, repos: [{ repo, branch?, detached, upstream?, ahead, behind, changed, untracked, head? }], read_at }`. Local git only: no fetch, no `gh`. `changed` counts staged, unstaged and conflicted paths. `untracked` counts untracked paths that are not ignored. `head` is absent on an unborn branch |

| Command | Queues while away | Args & Behavior |
|---|---|---|
| `workspace.status` | No (read) | `{ workspace }` -> `workspace_status` |
| `handoff.save` | No | `{ workspace, repos?: string[] }` -> `{ handoff: { workspace, branch, created_at, repos: [{ repo, commit, base?, source_branch?, kind: "snapshot" \| "head" }], skipped: [{ repo, reason: "clean" \| "not_github" }] } }`. Saves each repo that has changes, or commits on no remote branch, into one commit and pushes it to `origin` as `branch`. Never changes the working tree, the index, `HEAD` or any local branch. `kind: "head"` means the tree had no changes and the current commit was pushed as it is |
| `handoff.receive` | No | `{ workspace, branch, repos: [{ repo, commit, base?, source_branch?, kind }], save_local?: boolean }` -> `{ received: true, carrier_deleted: boolean, repos: [{ repo, branch, commit, saved_branch?, stash? }] }` or `{ received: false, dirty: [{ repo, branch?, changed, untracked }] }`. Checks every repo before it changes any. With `save_local`, it first saves each dirty repo as `oasis/saved/<workspace>-<time>` (a local branch, never pushed), then stashes with untracked files, then fetches, puts the work on the source's branch name (uncommitted part left uncommitted) and deletes the carrier branch on origin |
| `inbox.handed_over` | No | `{ thread, to: { machine, thread } }` -> `{ thread }`. Stores `handoff_to` on the source thread and marks it done |
| `inbox.handoff_note` | No | `{ thread, to }` -> `{ thread }`. Adds an owner message with the daemon's fixed text and resumes the thread's session, as `inbox.reply` does. Text: "Write a handoff note for <to>. The work moves to that Mac on a git branch. Do not change files. Reply with three short sections: Done, Open, Next steps." |
| `inbox.send` | No | Gains `handoff_from?: { machine, thread }`, stored on the new thread |

The `thread` entity gains `handoff_from?: { machine, thread }` (the machine id and thread id on the source Mac) and `handoff_to?: { machine, thread }`.

Branch names: `oasis/handoff/<workspace>-<YYYYMMDD>-<HHMMSS>Z` and `oasis/saved/<workspace>-<YYYYMMDD>-<HHMMSS>Z`, in UTC. On a name clash the daemon adds `-2`, once.

Errors (the `error` of a failed `ack` starts with the code; a `: detail` may follow, redacted, one line): `unknown_workspace`, `handoff_nothing` (every repo is clean), `handoff_run_active` (a run of this workspace is `queued` or `running`), `handoff_no_origin`, `handoff_auth_failed`, `handoff_push_rejected`, `handoff_push_failed`, `handoff_file_too_large` (an added file is over 50 MB; the detail lists paths), `handoff_unknown_repo`, `handoff_fetch_failed`, `handoff_commit_mismatch`, `handoff_branch_exists`, `handoff_checkout_failed`.

### 4.3 Git plumbing (daemon `daemon/src/github/handoff.ts`)

Every git call uses an argv array (`git` and `gitEnv` in `daemon/src/github/git.ts`), cwd = the repo path from the store, and env adds `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` and `GIT_OPTIONAL_LOCKS=0`. Push and fetch time out after 300 s.

Save, per repo:
1. `git remote get-url origin`. If it fails: `handoff_no_origin`.
2. `base = git rev-parse -q --verify HEAD` (empty: unborn). `source_branch = git symbolic-ref -q --short HEAD` (empty: detached HEAD; that is allowed, and `base` is the parent).
3. `tmp = <data>/handoff/<uuid>/index` (dir mode 0700). With `GIT_INDEX_FILE=tmp`: `git read-tree HEAD` (unborn: `git read-tree --empty`), then `git add -A -- .`, then `tree = git write-tree`. The real index and its lock are never touched; git locks `tmp.lock`.
4. Size check, with `GIT_INDEX_FILE=tmp`: `git diff-index --cached --name-only <base, or the empty tree>`, then `git cat-file -s` per added blob. Over 50 MB: `handoff_file_too_large`.
5. If `base` is set and `tree` equals `git rev-parse <base>^{tree}`: `commit = base`, `kind = "head"`. If also `git branch -r --contains <base>` is not empty, the repo is `clean` and skipped.
6. Else `commit = git commit-tree <tree> [-p <base>] -F <msgfile>`. Message: "Oasis handoff from <Mac name>", a blank line, `Workspace: <id>`, `Source branch: <name or detached>`, `Base: <sha or none>`. Identity: the repo's git config. If `git var GIT_AUTHOR_IDENT` fails, set `GIT_AUTHOR_NAME` and `GIT_COMMITTER_NAME` to `Oasis`, and `GIT_AUTHOR_EMAIL` and `GIT_COMMITTER_EMAIL` to `oasis@<machine id>.local`.
7. `git push --porcelain origin <commit>:refs/heads/<branch>`. Never `--force`. Hooks run (a pre-push hook also carries Git LFS objects). Map the exit code and stderr: "Authentication failed", "could not read Username", "Permission denied" or "403" -> `handoff_auth_failed`; "[rejected]" or "already exists" -> retry once with `-2`, then `handoff_push_rejected`; anything else -> `handoff_push_failed`.
8. Remove `<data>/handoff/<uuid>` in `finally`.

Before step 1 of any repo: refuse with `handoff_run_active` if the inbox store has a run `queued` or `running` for a thread of this workspace. Repos run one after the other. On a failure the save stops. Branches already pushed stay on origin, and the error detail lists them.

Receive, per repo:
1. A repo id not in the workspace: `handoff_unknown_repo`. Check all repos first. Dirty = `git status --porcelain=v1 -uall` is not empty (ignored files do not count). If any repo is dirty and `save_local` is not set: return `{ received: false, dirty }`.
2. With `save_local`, per dirty repo: run save steps 3 to 6 to get `commit_s`. Then `git update-ref refs/heads/oasis/saved/<workspace>-<time> <commit_s> ""` (create only). No push. Then `git stash push --include-untracked -m "oasis: saved as <branch>"`. The repo must then be clean, else `handoff_checkout_failed`.
3. `git fetch --no-tags origin +refs/heads/<branch>:refs/remotes/origin/<branch>`. A failure: `handoff_fetch_failed` (auth text maps to `handoff_auth_failed`).
4. `git rev-parse refs/remotes/origin/<branch>` must equal `commit`, else `handoff_commit_mismatch`.
5. Target branch `T` = `source_branch`, or `oasis/handoff/<workspace>-<time>` for a detached source. Head commit `H` = `base` for `kind: "snapshot"` (unborn source: no base, see below), else `commit`.
   - `refs/heads/T` absent: `git branch T H`; if `refs/remotes/origin/T` exists, `git branch --set-upstream-to=origin/T T`.
   - `refs/heads/T` equals `H` or is an ancestor of `H`: fast-forward with `git update-ref refs/heads/T H <old>` (only while `T` is not checked out; if it is checked out, `git merge --ff-only H`).
   - Otherwise (diverged, or ahead of `H`): `handoff_branch_exists`.
   - Pre-check before any repo changes: refuse with `handoff_checkout_failed` if `T` is checked out in another worktree, or if any path in `commit` or `H` clashes with an ignored file or folder on the target ("ignored here, in the handover", checking file/folder clashes, `core.ignorecase`, and NFC normalization, scoped to tree paths). Re-check `runActive` after all fetches, before any change.
   - `git switch T`. A failure gives `handoff_checkout_failed` with git's first line.
6. For `kind: "snapshot"`: `git read-tree -u --reset <commit>` (the tree is clean, so this only writes the snapshot), then `git reset -q` (index back to `HEAD`, working tree kept). Unborn source: `git switch --orphan T`, then the same two steps.
7. `git push origin --delete <branch>` and `git update-ref -d refs/remotes/origin/<branch>`. A failure sets `carrier_deleted: false`.
8. Emit a fresh `workspace_status` for the workspace.

### 4.4 Failure cases (one Vitest case each)

No origin. Auth fail (an origin URL with a credential helper that exits 1). Detached HEAD on the source (works; `source_branch` absent). Unborn HEAD (works; no parent). Push rejected (pre-create the branch on the bare origin at another commit, and the `-2` name too). File over 50 MB (a test override of the limit). Run active (before fetch and after fetch). All clean. Dirty target, without and with `save_local`. Target branch exists at another commit. Target branch exists at the same commit (works). Fetch fails (origin removed on the target). Commit mismatch (the branch moved on origin between save and receive). Source branch exists on the target and is behind `base` (fast-forward works) or diverged (`handoff_branch_exists`). Ignored file or folder clash on target (carrier tree, base tree, file/folder clash in both directions, `core.ignorecase`, NFD/NFC). Carrier delete fails (`carrier_deleted: false`, receive still succeeds). Snapshot with a deleted file, a new file and an edit: target status equals source status.

### 4.5 App orchestration (`ios/Sources/Handover.swift`)

1. Check that both Macs are live. If a source thread is picked: send `inbox.handoff_note`, then wait until that thread leaves `queued` and `working` with a new agent message, at most 10 minutes. The note is that message's body. On timeout or `failed`: offer "Continue without note".
2. `handoff.save` on the source.
3. `handoff.receive` on the target. Map repo ids by GitHub slug, since target repo ids can differ. On `received: false`: the prompt of item 11.
4. `inbox.send` on the target workspace with the agent from the sheet, the text of item 13, and `handoff_from: { machine: <source>, thread: <source thread> }` (left out with "No agent note").
4a. If a source thread was picked: `inbox.handed_over { thread: <source thread>, to: { machine: <target>, thread: <new thread> } }` on the source Mac.
5. Make the target workspace current in the Workspace tab, read `workspace.status` on both Macs, and open the new thread.

Cancelling after `handoff.save` returns stops before `handoff.receive` and leaves the carrier branch on origin. Cancelling while `handoff.receive` is in flight stops the sheet from advancing to step 4, while the daemon's `handoff.receive` runs to completion (either finishing the checkout and deleting the carrier, or failing with no rollback and keeping the carrier).

### 4.6 Data migration

- Daemon migration 7 `thread_handoff`: `ALTER TABLE threads ADD COLUMN handoff_from TEXT; ALTER TABLE threads ADD COLUMN handoff_to TEXT;` (JSON `{ machine, thread }`; NULL for old threads).
- App: `workspace_status` is cached as an opened item per Mac (`workspace_status-<id>`). Nothing else.

### 4.7 Files

Daemon: create `daemon/src/github/handoff.ts`, `daemon/src/github/handoff.test.ts` (temp repos and a bare origin), `daemon/src/inbox/handoff.e2e.test.ts` (two `startDaemon` instances on port 0, each with its own `dataDir` and machine id, one bare origin, two clones; the full flow over WebSockets). Change `daemon/src/contract/{commands,entities,inbox,guards,index}.ts`, `server/server.ts` (read `workspace.status`), `daemon/handlers.ts`, `github/handlers.ts` (save, receive), `inbox/{handlers,store}.ts` (`handoff_note`, `handoff_from`), `store/schema.ts` (migration 7), `tui/Thread.tsx` (one line "Handed over from <machine>"), `daemon/README.md`, `daemon/CONTEXT.md`.

iOS: create `ios/Sources/Handover.swift`, `ios/Sources/LinkMath.swift`, `ios/Tests/LinkMathTests.swift`, `ios/Tests/HandoverFlowTests.swift` (the step machine with a fake command layer). Change `Lanes.swift` (switcher sections), `WorkspaceLane.swift` (chip row), `Workspace.swift` (⋯ items), `Inbox.swift`, `InboxThread.swift` (`handoffFrom`), `Live/LiveSync.swift`, `Live/Projection.swift`.

Docs: `docs/protocol.md`, `docs/connection-and-cache.md` (`workspace_status` cached when opened; handover commands need live Macs).

### 4.8 Test plan

- Vitest: `handoff.test.ts` (4.3 and 4.4, plus the checks of items 9 and 10), `handoff.e2e.test.ts`, `inbox.test.ts` (`handoff_note` text and resume; `handoff_from` round trip), `store.test.ts` (migration 7). `docs.test.ts` passes with the new names.
- OasisTests: `LinkMathTests` (the rules of item 2), `HandoverFlowTests` (step order, stop on failure, the dirty prompt path, the note timeout path).
- Sim: two dev daemons (5.2) whose workspaces clone the same bare origin. Hand over both ways. Then one real check with a throwaway private GitHub repo, on the dev daemons only.
- Gate: `cd daemon && npx vitest run src/github src/inbox src/contract && ../scripts/verify.sh --fast`, then `scripts/verify.sh --full`.

## 5. Dev setup

### 5.1 One daemon

As in M1: `scripts/dev-daemon.sh seed`, then `scripts/dev-daemon.sh run --fake` on `127.0.0.1:7879`. Never run `autostart`, `update` or `setup` with dev variables.

### 5.2 Two Macs on one machine

Change `scripts/dev-daemon.sh` in PR A:
- New env `OASIS_DEV_SUFFIX` (default `dev`): the `machine.json` host becomes `<LocalHostName>-<suffix>`. This gives a distinct machine id.
- New env `OASIS_DEV_WORKSPACES` (default `$HOME/Workspaces`), passed as `OASIS_WORKSPACES`.
- New subcommand `init`: as `seed`, but with an empty DB (no copy of the live DB). It still writes `machine.json` and the token.

Second daemon:
```sh
OASIS_DEV_HOME=~/.oasis-dev2 OASIS_DEV_SUFFIX=dev2 scripts/dev-daemon.sh init
OASIS_DEV_HOME=~/.oasis-dev2 OASIS_DEV_PORT=7880 OASIS_DEV_WORKSPACES=~/Scratch/oasis/mac2-ws scripts/dev-daemon.sh run --fake
xcrun simctl launch booted dev.oasis.app -connectHost "127.0.0.1:7879,127.0.0.1:7880" -connectToken "$(cat ~/.oasis-dev/dev-token),$(cat ~/.oasis-dev2/dev-token)"
```
For PR B, give both daemons throwaway workspace homes (`OASIS_DEV_WORKSPACES=~/Scratch/oasis/mac1-ws` and `~/Scratch/oasis/mac2-ws`). Clone one bare origin at `~/Scratch/oasis/remotes/oasis-test/handoff.git` into each, so `originSlug` gives `oasis-test/handoff` on both. Handover tests never run in `~/Workspaces`. `OASIS_DEV=1` gives no peers, so the comma lists are how the app joins both.

## 6. Defaults chosen

1. The ref string form is `<machine id>/<workspace id>`. Machine ids and slugs have no `/`.
2. The app keys threads by `ThreadRef` (Mac + id), though ids are UUIDs.
3. A stored or launched bare workspace id resolves to the first active match in paired-Mac order.
4. Compose default: the last workspace sent to, then the Workspace tab's current one, then the first active one.
5. Onboarding shows the Mac just connected (`onboardingMachineID`, in memory only). It is not a global selection.
6. `MacSetupCard` shows one card per Mac with open checks.
7. The Done filter pages from every live Mac. Offline Macs show only their cached done threads.
8. Linking needs exactly one active workspace per Mac with the repo set. Archived workspaces never link.
9. The group name shown is the current workspace's name if it is in the group, else the name on the first paired Mac.
10. Handover refuses while a run of the workspace is `queued` or `running` (`handoff_run_active`).
11. "Has changes" includes commits on no remote branch. Clean repos are skipped on both sides.
12. (Decided Q1) The work lands on the source's branch name; the snapshot part comes back as uncommitted.
13. Staged content that differs from the working tree is not kept apart. The working tree version is saved.
14. Push hooks run (no `--no-verify`), so Git LFS works. Timeout 300 s.
15. A file over 50 MB stops the save.
16. A failure mid-way rolls nothing back. Pushed carrier branches stay and are listed; a later successful receive deletes them.
17. Target save: a local branch (never pushed) plus a stash. Never `reset --hard` or `clean`.
18. Note wait: 10 minutes, then "Continue without note".
19. Target agent: the source thread's agent if it is enabled there, else the first enabled one.
20. Submodules go over as gitlinks only. Their own changes are not handed over.

## 7. Owner decisions on the open questions (2026-12-04)

1. Q1: yes. The target lands on the source's branch name; the snapshot comes back as uncommitted (4.1 item 12, 4.3 receive 5 and 6).
2. Q2: yes. The source thread is marked done with a "Handed over to <Mac>" line that opens the new thread (item 12b, `inbox.handed_over`).
3. Q3: the target deletes the carrier branch on origin after a successful receive (item 12a). `oasis/saved/*` stays local.

## 8. Out of scope

Daemon-to-daemon traffic. Moving an agent session between Macs. Handover without a GitHub origin (`not_github` skips the repo). Handover in the TUI. Linking by anything but the repo set. Renaming daemon workspace ids or making them globally unique. Auto-merge of handoff branches. Handing over ignored files, stashes or other worktrees. Submodule contents. Push notifications. A phone-side offline queue for inbox or handover commands.
