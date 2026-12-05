#if DEBUG
import Foundation
import UIKit

/// Launch arg `-inboxFixtures 1`: the prototype's workspaces and threads as typed values, so every screen runs
/// without a daemon. DEBUG only; it never ships in Release. Commands act on local data (`InboxHub.fixtureMode`).
enum InboxFixtures {
    static let machineID = "mac-mini"
    /// Added by `-fixtureMacs 2`: a second Mac that holds a workspace with the same id (`pebble`) as the first.
    static let secondMachineID = "macbook-pro"

    private static func ago(_ minutes: Double) -> Date { Date.now.addingTimeInterval(-minutes * 60) }
    private static func iso(_ minutes: Double) -> String { ISO8601DateFormatter().string(from: ago(minutes)) }

    // MARK: Install

    @MainActor
    static func install(in store: AppStore) {
        store.onboarded = true
        store.inbox.fixtureMode = true
        current = store
        store.userName = "Hiten"
        let two = UserDefaults.standard.integer(forKey: "fixtureMacs") >= 2
        store.machines = [Machine(id: machineID, model: "Mac mini", icon: "sf.macmini", address: "mac-mini.tail1234.ts.net", paired: "Nov 20", version: "0.1", name: "Mac mini")]
        if two {
            store.machines.append(Machine(id: secondMachineID, model: "MacBook Pro", icon: "sf.laptopcomputer", address: "macbook-pro.tail1234.ts.net", paired: "Dec 1", version: "0.1", name: "MacBook Pro"))
        }
        store.liveLinks = [machineID: .live, secondMachineID: .live]
        store.liveSynced = [machineID: .now, secondMachineID: .now]
        store.machineStartedAt = [machineID: ago(60 * 24 * 12)]
        store.machineGithubLogins = [machineID: "pebble-dev"]
        store.machineWorkspaceRoots = [machineID: "/Users/hiten/Workspaces"]
        store.machineWorkerClis = [machineID: [
            .claude: WorkerCli(installed: true, version: "2.4", signedIn: true, account: nil, plan: "Max", hint: nil),
            .antigravity: WorkerCli(installed: true, version: "1.9", signedIn: true, account: nil, plan: nil, hint: nil),
        ]]
        store.workspaces = [
            Workspace(id: "pebble", name: "pebble", repo: "pebble/pebble-swift", folder: "/Users/hiten/Workspaces/pebble", machine: machineID,
                      repos: ["pebble/pebble-backend", "pebble/pebble-swift"]),
            Workspace(id: "oasis", name: "oasis", repo: "Oasis-but-better/oasis", folder: "/Users/hiten/Workspaces/oasis", machine: machineID,
                      repos: ["Oasis-but-better/oasis"]),
            Workspace(id: "japan-trip", name: "japan-trip", repo: "local", folder: "/Users/hiten/Workspaces/japan-trip", machine: machineID,
                      repos: ["local"], agentFlags: ["antigravity": false]),
        ]
        var list = threads
        if two {
            store.workspaces.append(Workspace(id: "pebble", name: "pebble", repo: "pebble/pebble-swift", folder: "/Users/hiten/Workspaces/pebble", machine: secondMachineID,
                                              repos: ["pebble/pebble-swift"]))
            // The same repo as `oasis` on the first Mac: the two link ("On several Macs", the chip row, Hand over).
            store.workspaces.append(Workspace(id: "oasis", name: "oasis", repo: "Oasis-but-better/oasis", folder: "/Users/hiten/Workspaces/oasis", machine: secondMachineID,
                                              repos: ["Oasis-but-better/oasis"]))
            store.machineWorkerClis[secondMachineID] = store.machineWorkerClis[machineID]
            list += secondMacThreads
            // `-fixtureOffline 1`: the second Mac does not answer, so its chip shows a grey dot and the hand over is off.
            if UserDefaults.standard.bool(forKey: "fixtureOffline") { store.liveLinks[secondMachineID] = .unavailable }
            store.workspaceStatuses[WorkspaceRef(machine: machineID, id: "oasis")] = WorkspaceStatus(
                machine: machineID, workspace: "oasis", repos: [RepoGitStatus(repo: "Oasis-but-better/oasis", branch: "feat/handover", ahead: 2, behind: 0, changed: 3, untracked: 1)], readAt: .now)
            store.workspaceStatuses[WorkspaceRef(machine: secondMachineID, id: "oasis")] = WorkspaceStatus(
                machine: secondMachineID, workspace: "oasis", repos: [RepoGitStatus(repo: "Oasis-but-better/oasis", branch: "main", ahead: 0, behind: 4)], readAt: .now)
        }
        store.inbox.setThreads(list.map(\.0))
        for (t, msgs) in list { store.inbox.messages[t.ref] = msgs }
        store.inbox.sessions[ThreadRef(machine: machineID, id: "p2")] = InboxSession(
            thread: "p2", machine: machineID, agent: .antigravity, vendorSession: "7c1d9a52-0e3b-4f8e-9a4c-2b6d51e0f3aa", folder: "/Users/hiten/Workspaces/pebble",
            resumeCommand: "cd ~/Workspaces/pebble && agy --resume 7c1d9a52-0e3b-4f8e-9a4c-2b6d51e0f3aa",
            runs: [.init(id: "run-1", state: "ended", outcome: "replied", exitCode: 0, denials: [], startedAt: ago(60 * 24 * 2 + 14), endedAt: ago(60 * 24 * 2))])
        seedHubs(store)
        store.live = nil
    }

    @MainActor
    private static func seedHubs(_ store: AppStore) {
        let m = machineID
        func js(_ s: String) -> JSON { JSON.parse(s) ?? .null }
        for (repo, branch, ahead, unstaged) in [("pebble/pebble-swift", "feat/streak-fix", 1, 3), ("pebble/pebble-backend", "main", 0, 0)] {
            store.repoHub.apply(overview: js("""
            {"workspace":"pebble","repo":"\(repo)","default_branch":"main","github":true,"url":"https://github.com/\(repo)",
             "status":{"branch":"\(branch)","upstream":"origin/\(branch)","ahead":\(ahead),"behind":\(branch == "main" ? 2 : 0),"staged":0,"unstaged":\(unstaged),"untracked":0,"conflicted":0},
             "prs":[{"number":42,"title":"Fix streak day boundary","author":"you","state":"open","draft":false,"branch":"feat/streak-fix","updated_at":"\(iso(30))","checks":"success"}],
             "counts":{"open":1,"merged":12,"closed":2},
             "branches":[{"name":"main","subject":"Merge PR #40: onboarding copy","date":"\(iso(60 * 48))","ahead":0,"behind":0,"presence":"both","is_default":true,"current":\(branch == "main")},
                         {"name":"feat/streak-fix","subject":"Fix streak day boundary","date":"\(iso(60 * 26))","ahead":2,"behind":0,"presence":"both","is_default":false,"current":\(branch != "main"),"pr":42}],
             "commits":[{"sha":"a41c9e2f1","subject":"Fix streak day boundary","author":"Antigravity","date":"\(iso(60 * 26))"},
                        {"sha":"77d0b13aa","subject":"Add time-zone tests","author":"Antigravity","date":"\(iso(60 * 26 + 8))"},
                        {"sha":"c2e8f40b3","subject":"Merge PR #40: onboarding copy","author":"you","date":"\(iso(60 * 48))"},
                        {"sha":"5be12aa90","subject":"Onboarding copy pass","author":"Claude","date":"\(iso(60 * 72))"},
                        {"sha":"0f9a7d1c4","subject":"Bump deps","author":"you","date":"\(iso(60 * 96))"}],
             "commits_from":"main","default_behind":0,"read_at":"\(iso(1))"}
            """), machine: m)
        }
        store.repoHub.apply(overview: js("""
        {"workspace":"oasis","repo":"Oasis-but-better/oasis","default_branch":"main","github":true,"url":"https://github.com/Oasis-but-better/oasis",
         "status":{"branch":"main","upstream":"origin/main","ahead":0,"behind":0,"staged":0,"unstaged":1,"untracked":0,"conflicted":0},
         "prs":[],"counts":{"open":0,"merged":9,"closed":1},"branches":[{"name":"main","subject":"Daemon: workspace sync","date":"\(iso(60 * 48))","ahead":0,"behind":0,"presence":"both","is_default":true,"current":true}],
         "commits":[{"sha":"3bff87c10","subject":"Daemon: workspace sync","author":"you","date":"\(iso(60 * 48))"},{"sha":"91aa0d2e7","subject":"iOS: files view","author":"Claude","date":"\(iso(60 * 72))"}],
         "commits_from":"main","default_behind":0,"read_at":"\(iso(1))"}
        """), machine: m)
        store.fileHub.apply(dir: js("""
        {"workspace":"pebble","path":"","entries":[{"name":"pebble-backend","kind":"dir","repo":"pebble/pebble-backend"},{"name":"pebble-swift","kind":"dir","repo":"pebble/pebble-swift","git":"modified"},
         {"name":"MEMORY.md","kind":"file","size":2048,"modified":"\(iso(60 * 5))"},{"name":"AGENTS.md","kind":"file","size":1310,"modified":"\(iso(60 * 80))"}],"read_at":"\(iso(1))"}
        """), machine: m)
        store.fileHub.apply(dir: js("""
        {"workspace":"oasis","path":"","entries":[{"name":"daemon","kind":"dir"},{"name":"ios","kind":"dir"},{"name":"docs","kind":"dir"},{"name":"AGENTS.md","kind":"file","size":2100,"modified":"\(iso(60 * 3))"}],"read_at":"\(iso(1))"}
        """), machine: m)
        store.fileHub.apply(dir: js("""
        {"workspace":"japan-trip","path":"","entries":[{"name":"notes","kind":"dir"},{"name":"MEMORY.md","kind":"file","size":900}],"read_at":"\(iso(1))"}
        """), machine: m)
        store.graphHub.apply(page: js("""
        {"workspace":"pebble","repo":"pebble/pebble-swift","head":"feat/streak-fix","commits":[
         {"sha":"a41c9e2f1","parents":["77d0b13aa"],"subject":"Fix streak day boundary","author":"Antigravity","date":"\(iso(60 * 26))","refs":["feat/streak-fix"]},
         {"sha":"77d0b13aa","parents":["c2e8f40b3"],"subject":"Add time-zone tests","author":"Antigravity","date":"\(iso(60 * 26 + 8))","refs":[]},
         {"sha":"c2e8f40b3","parents":["5be12aa90"],"subject":"Merge PR #40: onboarding copy","author":"you","date":"\(iso(60 * 48))","refs":["main"]},
         {"sha":"5be12aa90","parents":["0f9a7d1c4"],"subject":"Onboarding copy pass","author":"Claude","date":"\(iso(60 * 72))","refs":[]},
         {"sha":"0f9a7d1c4","parents":[],"subject":"Bump deps","author":"you","date":"\(iso(60 * 96))","refs":[]}]}
        """), id: "pebble|pebble/pebble-swift|0", machine: m)
    }

    // MARK: Threads (transcribed from oasis-prototype-v3.html)

    static func plain(_ s: String) -> String {
        var t = s.replacingOccurrences(of: #"!\[[^\]]*\]\([^)]*\)"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: #"\[( |x)\] "#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: #"\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        t = t.replacingOccurrences(of: #"[#*`|>]"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: #"-{3,}"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        return String(t.prefix(140))
    }

    private static func img(_ key: String, _ name: String, w: Int = 603, h: Int = 1311) -> InboxAttachment {
        InboxAttachment(id: "att-\(key)", sha256: "fixture-\(key)", name: name, mime: "image/png", bytes: 120_000, width: w, height: h)
    }

    private static func owner(_ thread: String, _ seq: Int, _ body: String, at minutes: Double) -> InboxMessage {
        InboxMessage(id: "\(thread)-m\(seq)", thread: thread, seq: seq, sender: .owner, kind: .ask, body: body, prURL: nil, workedMs: nil,
                     synthesized: false, attachments: [], createdAt: ago(minutes), readAt: ago(minutes))
    }

    private static func agent(_ thread: String, _ seq: Int, _ body: String, worked min: Int, at minutes: Double, question: Bool = false,
                              unread: Bool = false, pr: String? = nil, images: [InboxAttachment] = []) -> InboxMessage {
        InboxMessage(id: "\(thread)-m\(seq)", thread: thread, seq: seq, sender: .agent, kind: question ? .question : .reply, body: body, prURL: pr,
                     workedMs: min * 60_000, synthesized: false, attachments: images, createdAt: ago(minutes), readAt: unread ? nil : ago(minutes))
    }

    private static func thread(_ id: String, _ ws: String, _ agent: Provider, machine: String = machineID, status: ThreadStatus, last: InboxMessage, first: InboxMessage, unread: Bool,
                               done: Bool = false) -> InboxThread {
        InboxThread(id: id, machine: machine, workspace: ws, agent: agent, title: first.body.split(separator: "\n").first.map(String.init) ?? first.body, status: status,
                    done: done, unread: unread, lastSender: last.sender, lastKind: last.kind, preview: plain(last.body), lastAt: last.createdAt,
                    workedMs: last.workedMs, prURL: last.prURL, forwardedFrom: nil, createdAt: first.createdAt, updatedAt: last.createdAt)
    }

    static var threads: [(InboxThread, [InboxMessage])] {
        var out: [(InboxThread, [InboxMessage])] = []

        let p1a = owner("p1", 1, "Add Sign in with Apple to the iOS app. Match what the backend already supports.", at: 62)
        let p1b = agent("p1", 2, "I read the backend auth. It supports **Sign in with Apple** and **email codes**.\n\nWhich do you want first?\n\n1. **Apple only.** Smaller, ships this week.\n2. **Both.** About two more days, and a mail template to write.",
                        worked: 6, at: 26, question: true, unread: true)
        out.append((thread("p1", "pebble", .claude, status: .question, last: p1b, first: p1a, unread: true), [p1a, p1b]))

        let p2a = owner("p2", 1, "Streaks reset at UTC midnight, not local midnight. Fix it.", at: 60 * 26 + 20)
        let p2body = """
        ## Fixed: streak reset
        Streaks now reset at the user's **local** midnight.

        ### Changes
        - [x] Day boundary uses the user's time zone
        - [x] Tests: across midnight, and across a time-zone change
        - [ ] Backend check, not needed: it stores UTC

        ### Checks
        | Check | Result |
        |---|---|
        | verify.sh --full | PASS |
        | Unit tests | 128 of 128 |
        | Simulator | streak kept at 23:59 |

        ```swift
        let day = calendar.startOfDay(for: now) // user's time zone
        ```

        ### Evidence
        ![Home, streak kept](oasis-blob:fixture-home)
        ![Workspace view](oasis-blob:fixture-workspace)
        ![Repo view](oasis-blob:fixture-repo)

        The same screenshots are in the pull request.
        """
        let p2b = agent("p2", 2, p2body, worked: 14, at: 60 * 26, pr: "https://github.com/pebble/pebble-swift/pull/42",
                        images: [img("home", "home-streak-kept.png"), img("workspace", "workspace-view.png"), img("repo", "repo-view.png"), img("files", "files-view.png"),
                                 InboxAttachment(id: "att-chart", sha256: "fixture-streak-chart", name: "Streaks kept", mime: "text/html", bytes: 1_400)])
        out.append((thread("p2", "pebble", .antigravity, status: .replied, last: p2b, first: p2a, unread: false), [p2a, p2b]))

        let p3a = owner("p3", 1, """
        Review PR #42 before I merge it.

        ## Check
        - The **streak** survives a missed day.
        - `PlanStore` keeps the order.

        Reply with *blockers* first.
        """, at: 4)
        var p3 = thread("p3", "pebble", .claude, status: .working, last: p3a, first: p3a, unread: false)
        p3.activity = "Reading Sources/Plan/PlanStore.swift"
        out.append((p3, [p3a]))

        let o1a = owner("o1", 1, "Update the ws dependency to the latest patch.", at: 140)
        let o1b = agent("o1", 2, "I need to run `npm install` in `daemon/`. It changes `package-lock.json`.\n\nIs that okay?", worked: 2, at: 133, question: true, unread: true)
        out.append((thread("o1", "oasis", .antigravity, status: .question, last: o1b, first: o1a, unread: true), [o1a, o1b]))

        let o2a = owner("o2", 1, "Write the M1 spec for the mail model.", at: 60 * 30)
        let o2b = agent("o2", 2, "## Milestone 1 spec\nThe spec is in `docs/spec-m1-mail.md`.\n\n- 7 lanes, test lane first\n- 10 open questions at the end\n\n> Tell me when to start lane 0.", worked: 25, at: 60 * 29)
        out.append((thread("o2", "oasis", .claude, status: .replied, last: o2b, first: o2a, unread: false, done: true), [o2a, o2b]))

        let j1a = owner("j1", 1, "Find five ryokans in Kyoto for late March. Quiet, with an onsen.", at: 60 * 50)
        let j1b = agent("j1", 2, "## Kyoto ryokans, late March\n| Name | Area | Per night | Walk |\n|---|---|---|---|\n| Yoshida-sanso | Higashiyama | ¥58,000 | 15 min |\n| **Seikoro** | Gojo | ¥46,000 | 6 min |\n| Hiiragiya | Nakagyo | ¥72,000 | 8 min |\n| Matsui Honkan | Nakagyo | ¥31,000 | 5 min |\n| Kinmata | Shijo | ¥39,000 | 4 min |\n\nMy pick is **Seikoro**: good value, close to the station.\n\nNotes are in `notes/kyoto.md`.",
                        worked: 9, at: 60 * 49, unread: true)
        out.append((thread("j1", "japan-trip", .claude, status: .replied, last: j1b, first: j1a, unread: true), [j1a, j1b]))
        return out
    }

    /// With `-fixtureMacs 2`: a thread on the second Mac, in a workspace that shares its id with one on the first.
    static var secondMacThreads: [(InboxThread, [InboxMessage])] {
        let a = owner("m2a", 1, "Check that the streak fix also builds on the MacBook.", at: 90)
        let b = agent("m2a", 2, "## Builds clean\nThe streak fix builds and its tests pass on this Mac.", worked: 7, at: 80, unread: true)
        return [(thread("m2a", "pebble", .claude, machine: secondMachineID, status: .replied, last: b, first: a, unread: true), [a, b])]
    }

    // MARK: Blobs

    private static var uploaded: [String: Data] = [:]

    static func blobData(_ sha: String) -> Data? {
        if let d = uploaded[sha] { return d }
        guard sha.hasPrefix("fixture-") else { return nil }
        let key = String(sha.dropFirst("fixture-".count))
        let file = ["home": "01-home", "workspace": "03-workspace-pebble", "repo": "04-workspace-repo", "files": "05-files"][key] ?? key
        guard let url = Bundle.main.url(forResource: file, withExtension: "png", subdirectory: "Fixtures")
                ?? Bundle.main.url(forResource: file, withExtension: "html", subdirectory: "Fixtures") else { return nil }
        return try? Data(contentsOf: url)
    }

    // MARK: Commands on local data

    private static func attach(_ items: [PendingAttachment]) -> [InboxAttachment] {
        items.map { item in
            let sha = "local-\(item.id.uuidString)"
            uploaded[sha] = item.data
            let mime = item.isImage ? "image/jpeg" : "application/octet-stream"
            let w = item.thumbnail.map { Int($0.size.width) }
            let h = item.thumbnail.map { Int($0.size.height) }
            return InboxAttachment(id: item.id.uuidString, sha256: sha, name: item.name, mime: mime, bytes: item.data.count, width: w, height: h)
        }
    }

    @MainActor
    static func send(workspace: WorkspaceRef, agent: Provider, text: String, attachments: [PendingAttachment] = [], in store: AppStore) -> ThreadRef {
        let id = "n\(Int(Date.now.timeIntervalSince1970))"
        let ref = ThreadRef(machine: workspace.machine, id: id)
        var ask = owner(id, 1, text, at: 0)
        ask.attachments = attach(attachments)
        store.inbox.messages[ref] = [ask]
        store.inbox.threads[ref] = thread(id, workspace.id, agent, machine: workspace.machine, status: .working, last: ask, first: ask, unread: false)
        answer(ref, after: 5)
        return ref
    }

    @MainActor
    static func reply(thread ref: ThreadRef, text: String, handTo: Provider? = nil, attachments: [PendingAttachment] = [], in store: AppStore) {
        guard var t = store.inbox.threads[ref] else { return }
        var seq = (store.inbox.messages[ref]?.last?.seq ?? 0) + 1
        if let to = handTo, to != t.agent {
            // As the daemon does: earlier replies keep their sender, a note, then the thread belongs to the new agent.
            let old = t.agent
            store.inbox.messages[ref] = store.inbox.messages[ref]?.map { m in
                var m = m
                if m.sender == .agent, m.agent == nil { m.agent = old }
                return m
            }
            store.inbox.messages[ref, default: []].append(InboxMessage(
                id: "\(ref.id)-m\(seq)", thread: ref.id, seq: seq, sender: .system, kind: .note, body: "Handed over to \(to.shortName)",
                prURL: nil, workedMs: nil, synthesized: false, attachments: [], createdAt: .now, readAt: .now))
            seq += 1
            t.agent = to
        }
        var m = owner(ref.id, seq, text, at: 0)
        m.attachments = attach(attachments)
        store.inbox.messages[ref, default: []].append(m)
        t.done = false; t.status = .working; t.lastSender = .owner; t.lastKind = .ask; t.preview = plain(text); t.updatedAt = .now; t.lastAt = .now
        store.inbox.threads[ref] = t
        answer(ref, after: 4)
    }

    @MainActor
    static func forward(thread ref: ThreadRef, to agent: Provider, note: String?, in store: AppStore) -> ThreadRef {
        guard let old = store.inbox.threads[ref] else { return ref }
        return send(workspace: old.workspaceRef, agent: agent, text: old.title, in: store)
    }

    @MainActor
    private static func answer(_ ref: ThreadRef, after seconds: Double) {
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            guard let store = Self.current, var t = store.inbox.threads[ref] else { return }
            let seq = (store.inbox.messages[ref]?.last?.seq ?? 0) + 1
            let body = "## Done\n\(t.title.trimmingCharacters(in: CharacterSet(charactersIn: "."))): built and checked.\n\n### Changes\n- [x] New code on branch `feat/task-\(seq)`\n- [x] verify.sh --full: **PASS**"
            var m = agent(ref.id, seq, body, worked: 4, at: 0, unread: true)
            m.agent = t.agent
            store.inbox.messages[ref, default: []].append(m)
            t.status = .replied; t.unread = true; t.lastSender = .agent; t.lastKind = .reply; t.preview = plain(body); t.updatedAt = .now; t.lastAt = .now
            store.inbox.threads[ref] = t
        }
    }

    @MainActor static weak var current: AppStore?
}
#endif

#if DEBUG
/// `-handoverFixture <mode>` with `-inboxFixtures 1 -fixtureMacs 2`: the handover runs on local data.
/// Modes: (none) each step takes about a second; `slow` four seconds; `dirty` the target asks to save its work;
/// `fail` the check out fails; `noteFail` the note never arrives.
@MainActor
final class FixtureHandoverBackend: HandoverBackend {
    unowned let store: AppStore
    private let mode = UserDefaults.standard.string(forKey: "handoverFixture") ?? ""
    init(store: AppStore) { self.store = store }

    func isLive(_ machine: String) -> Bool { store.link(of: machine) == .live }

    func command(_ cmd: String, _ args: JSON, machine: String, timeout: Double) async throws -> JSON? {
        try await Task.sleep(for: .seconds(mode == "slow" ? 4 : 0.9))
        switch cmd {
        case "handoff.save":
            let id = args["workspace"]?.string ?? ""
            let repos = (store.workspace(WorkspaceRef(machine: machine, id: id))?.allRepos ?? []).map { r in
                JSON.obj(["repo": .string(r), "commit": .string("a41c9e2f1d0b"), "base": .string("c2e8f40b3a11"), "source_branch": .string("feat/handover"), "kind": .string("snapshot")])
            }
            return .obj(["handoff": .obj(["workspace": .string(id), "branch": .string("oasis/handoff/\(id)-20261204-101500Z"), "created_at": .string("2026-12-04T10:15:00Z"),
                                           "repos": .array(repos), "skipped": .array([])])])
        case "handoff.receive":
            let repos = args["repos"]?.array ?? []
            if mode == "dirty", args["save_local"] == nil {
                return .obj(["received": .bool(false), "dirty": .array(repos.map { .obj(["repo": $0["repo"], "branch": .string("main"), "changed": .number(2), "untracked": .number(1)]) })])
            }
            if mode == "fail" { throw ConnectError.daemon("handoff_checkout_failed: Your local changes to the following files would be overwritten by checkout: ios/Sources/App.swift") }
            return .obj(["received": .bool(true), "carrier_deleted": .bool(true),
                         "repos": .array(repos.map { .obj(["repo": $0["repo"], "branch": $0["source_branch"] ?? .string("feat/handover"), "commit": $0["commit"]]) })])
        case "inbox.send":
            let ws = WorkspaceRef(machine: machine, id: args["workspace"]?.string ?? "")
            let agent = Provider(wire: args["agent"]?.string) ?? .claude
            let ref = InboxFixtures.send(workspace: ws, agent: agent, text: args["text"]?.string ?? "", in: store)
            if let from = Mapper.handoffLink(args["handoff_from"]) { store.inbox.threads[ref]?.handoffFrom = from }
            return .obj(["thread": .obj(["id": .string(ref.id)])])
        default:
            return .obj([:])
        }
    }

    func awaitNote(_ thread: ThreadRef, timeout: Double) async throws -> String {
        try await Task.sleep(for: .seconds(mode == "slow" ? 4 : 1.2))
        if mode == "noteFail" { throw HandoverError.noteTimeout }
        return "## Done\nThe handover branch code is in place.\n\n## Open\nThe link chips need a pass on small phones.\n\n## Next steps\nRun the two-Mac check."
    }

    func didHandOver(source: ThreadRef, to: ThreadRef) {
        store.inbox.threads[source]?.done = true
        store.inbox.threads[source]?.handoffTo = HandoffLink(machine: to.machine, thread: to.id)
    }
}
#endif
