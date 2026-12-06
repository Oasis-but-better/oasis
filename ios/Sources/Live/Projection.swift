import Foundation

extension Provider {
    init?(wire: String?) {
        switch wire {
        case "claude-code", "claude": self = .claude
        case "codex": self = .codex
        case "antigravity": self = .antigravity
        default: return nil
        }
    }

    var wire: String { self == .claude ? "claude-code" : rawValue }
}

extension MergeMethod {
    var wire: String { switch self { case .squash: "squash"; case .merge: "merge"; case .rebase: "rebase" } }
    init?(wire: String?) {
        switch wire { case "squash": self = .squash; case "merge": self = .merge; case "rebase": self = .rebase; default: return nil }
    }
}

// MARK: - Entities

enum Mapper {
    static func workspace(_ j: JSON, machine: String) -> Workspace? {
        guard let id = j["id"]?.string else { return nil }
        var repos: [String] = []
        var repoPaths: [String: String] = [:]
        var checks: [String: String] = (j["checks"]?.object ?? [:]).reduce(into: [:]) { out, pair in
            if let s = pair.value.string, !s.isEmpty { out[pair.key] = s }
        }
        for item in j["repos"]?.array ?? [] {
            if let rid = item["id"]?.string {
                repos.append(rid)
                if let path = item["path"]?.string { repoPaths[rid] = path }
                if let c = item["check"]?.string, !c.isEmpty { checks[rid] = c }
            } else if let s = item.string {
                repos.append(s)
            }
        }
        let primary = j["repo"]?.string ?? repos.first ?? "local"
        return Workspace(
            id: id,
            name: j["name"]?.string ?? id,
            repo: primary,
            folder: j["folder"]?.string ?? "~/Workspaces/\(id)",
            machine: machine,
            repos: repos.isEmpty ? [primary] : repos,
            archived: j["archived"]?.bool ?? false,
            checks: checks,
            repoPaths: repoPaths,
            agentFlags: agentFlags(j["agents"]),
            preapprovedChecks: j["preapproved"]?["checks"]?.bool ?? true,
            preapprovedPushPR: j["preapproved"]?["push_pr"]?.bool ?? true
        )
    }

    static func workerCli(_ j: JSON) -> (Provider, WorkerCli)? {
        guard let p = Provider(wire: j["provider"]?.string) else { return nil }
        let models = (j["models"]?.array ?? []).compactMap { m -> WorkerModelInfo? in
            guard let id = m["id"]?.string, !id.isEmpty else { return nil }
            return WorkerModelInfo(id: id, name: m["name"]?.string ?? id, alias: m["alias"]?.string)
        }
        let cli = WorkerCli(
            installed: j["installed"]?.bool ?? false,
            version: j["version"]?.string,
            signedIn: j["signed_in"]?.bool ?? false,
            account: j["account"]?.string,
            plan: j["plan"]?.string,
            hint: j["hint"]?.string,
            models: models,
            currentModel: j["current_model"]?.string,
            email: j["email"]?.string,
            configDir: j["config_dir"]?.string,
            appName: j["app"]?["name"]?.string,
            appVersion: j["app"]?["version"]?.string
        )
        return (p, cli)
    }

    static func tools(_ all: [JSON]) -> [MacTool] {
        all.compactMap(MacTool.init(wire:))
    }

    static func readiness(_ j: JSON) -> [ReadinessCheck] {
        let items = j["checks"]?.array ?? j.array ?? []
        return items.compactMap { c -> ReadinessCheck? in
            guard let id = c["id"]?.string,
                  let s = ReadinessCheck.Status(rawValue: c["status"]?.string ?? ""),
                  let title = c["title"]?.string,
                  let detail = c["detail"]?.string else { return nil }
            return ReadinessCheck(id: id, title: title, status: s, detail: detail, hint: c["hint"]?.string)
        }
    }

    static func owner(_ j: JSON) -> TailnetOwner? {
        guard let login = j["login"]?.string, !login.isEmpty else { return nil }
        let name = j["name"]?.string ?? ""
        return TailnetOwner(login: login, name: name.isEmpty ? login : name, avatarURL: j["avatar_url"]?.string.flatMap(URL.init(string:)))
    }

    static func githubAccount(_ j: JSON) -> GithubAccount? {
        guard let login = j["login"]?.string, !login.isEmpty else { return nil }
        return GithubAccount(login: login, active: j["active"]?.bool ?? false)
    }

    static func device(_ j: JSON) -> TailnetDevice? {
        guard let id = j["id"]?.string, let name = j["name"]?.string else { return nil }
        return TailnetDevice(id: id, name: name, os: j["os"]?.string ?? "", online: j["online"]?.bool ?? false,
                             lastSeen: j["last_seen"]?.string.flatMap(Wire.date), isSelf: j["self"]?.bool ?? false,
                             oasis: j["oasis"]?.bool ?? false, connected: j["connected"]?.bool ?? false)
    }

    static func keepAwake(_ j: JSON) -> KeepAwakeState? {
        guard let held = j["held"]?.bool else { return nil }
        return KeepAwakeState(held: held, reason: j["reason"]?.string ?? "", onBattery: j["on_battery"]?.bool ?? false, until: j["until"]?.string.flatMap(Wire.date))
    }

    /// One Mac's plan limits fold per provider. A provider with several groups (Antigravity) keeps each window's group.
    /// The account is the newest reading's `account` (the daemon labels Claude and Codex only when it knows it).
    static func planLimits(_ all: [JSON], machine: String) -> [PlanLimits] {
        var out: [PlanLimits] = []
        for p in Provider.allCases {
            let rows = all
                .filter { Provider(wire: $0["provider"]?.string) == p }
                .sorted { ($0["read_at"]?.string.flatMap(Wire.date) ?? .distantPast) > ($1["read_at"]?.string.flatMap(Wire.date) ?? .distantPast) }
            guard !rows.isEmpty else { continue }
            var windows: [LimitWindow] = []
            var seen: Set<String> = []
            var updated = Date.distantPast
            let plan = rows.compactMap { $0["plan"]?.string }.first { !$0.isEmpty }
            let account = rows.first?["account"]?.string.flatMap { $0.isEmpty ? nil : $0 }
            for r in rows {
                let group = r["group"]?.string
                if let read = r["read_at"]?.string.flatMap(Wire.date), read > updated { updated = read }
                for w in r["windows"]?.array ?? [] {
                    let label = windowLabel(w["window"]?.string ?? "")
                    let key = "\(group ?? "")|\(label)"
                    guard seen.insert(key).inserted else { continue }
                    windows.append(LimitWindow(
                        label: label,
                        group: group,
                        used: min(1, max(0, w["used"]?.double ?? 0)),
                        resets: w["resets_at"]?.string.flatMap(Wire.date) ?? .now
                    ))
                }
            }
            out.append(PlanLimits(provider: p, plan: plan, account: account, machines: [machine], windows: windows, updated: updated == .distantPast ? .now : updated))
        }
        return out
    }

    static func windowLabel(_ w: String) -> String {
        switch w {
        case "5h": "5-hour"
        case "weekly": "Weekly"
        case "30d": "30-day"
        default: w
        }
    }

    static func githubRepo(_ j: JSON) -> GitHubRepoInfo? {
        guard let id = j["id"]?.string, !id.isEmpty else { return nil }
        return GitHubRepoInfo(
            id: id,
            name: j["name"]?.string ?? id.repoName,
            owner: j["owner"]?.string ?? String(id.split(separator: "/").first ?? ""),
            isPrivate: j["private"]?.bool ?? false,
            description: j["description"]?.string,
            defaultBranch: j["default_branch"]?.string ?? "main",
            updatedAt: j["updated_at"]?.string.flatMap(Wire.date),
            role: j["role"]?.string ?? "owner"
        )
    }

    static func hostDir(_ j: JSON) -> HostDirInfo? {
        guard let path = j["path"]?.string else { return nil }
        let entries = (j["entries"]?.array ?? []).compactMap { e -> HostDirEntry? in
            guard let name = e["name"]?.string, let entryPath = e["path"]?.string else { return nil }
            return HostDirEntry(
                name: name,
                path: entryPath,
                isRepo: e["is_repo"]?.bool ?? false,
                repoSlug: e["repo_slug"]?.string,
                hasRemote: e["has_remote"]?.bool ?? false
            )
        }
        return HostDirInfo(path: path, parent: j["parent"]?.string, entries: entries, readAt: j["read_at"]?.string.flatMap(Wire.date))
    }

    static func unpushedWork(_ j: JSON) -> UnpushedWork? {
        guard let repo = j["repo"]?.string else { return nil }
        return UnpushedWork(
            repo: repo,
            unpushedCommits: j["unpushed_commits"]?.int ?? 0,
            uncommittedChanges: j["uncommitted_changes"]?.int ?? 0,
            stashes: j["stashes"]?.int ?? 0,
            detachedCommits: j["detached_commits"]?.int ?? 0,
            ignoredFiles: j["ignored_files"]?.int ?? 0,
            openWorktrees: j["open_worktrees"]?.int ?? 0
        )
    }

    static func workspaceInspect(_ j: JSON) -> WorkspaceInspectInfo? {
        guard let workspace = j["workspace"]?.string else { return nil }
        return WorkspaceInspectInfo(
            workspace: workspace,
            folder: j["folder"]?.string ?? "",
            managed: j["managed"]?.bool ?? false,
            unpushed: (j["unpushed"]?.array ?? []).compactMap(unpushedWork),
            readAt: j["read_at"]?.string.flatMap(Wire.date)
        )
    }
}

// Inbox entities (docs/protocol.md "Inbox") to models.

extension Mapper {
    static func attachment(_ j: JSON) -> InboxAttachment? {
        guard let id = j["id"]?.string, let sha = j["sha256"]?.string else { return nil }
        return InboxAttachment(id: id, sha256: sha, name: j["name"]?.string ?? "file", mime: j["mime"]?.string ?? "application/octet-stream",
                               bytes: j["bytes"]?.int ?? 0, width: j["width"]?.int, height: j["height"]?.int)
    }

    static func message(_ j: JSON) -> InboxMessage? {
        guard let id = j["id"]?.string, let thread = j["thread"]?.string else { return nil }
        return InboxMessage(
            id: id, thread: thread, seq: j["seq"]?.int ?? 0,
            sender: InboxMessage.Sender(rawValue: j["sender"]?.string ?? "") ?? .agent,
            kind: InboxMessage.Kind(rawValue: j["kind"]?.string ?? "") ?? .reply,
            body: j["body"]?.string ?? "", prURL: j["pr_url"]?.string, workedMs: j["worked_ms"]?.int,
            synthesized: j["synthesized"]?.bool ?? ((j["synthesized"]?.int ?? 0) != 0),
            attachments: (j["attachments"]?.array ?? []).compactMap(attachment),
            createdAt: j["created_at"]?.string.flatMap(Wire.date) ?? .now,
            readAt: j["read_at"]?.string.flatMap(Wire.date),
            agent: Provider(wire: j["agent"]?.string))
    }

    static func thread(_ j: JSON, machine: String) -> InboxThread? {
        guard let id = j["id"]?.string, let ws = j["workspace"]?.string, let agent = Provider(wire: j["agent"]?.string) else { return nil }
        let last = j["last"]
        return InboxThread(
            id: id, machine: machine, workspace: ws, agent: agent, title: j["title"]?.string ?? "",
            status: ThreadStatus(rawValue: j["status"]?.string ?? "") ?? .replied,
            done: j["done"]?.bool ?? false, unread: j["unread"]?.bool ?? ((j["unread"]?.int ?? 0) > 0),
            lastSender: InboxMessage.Sender(rawValue: last?["sender"]?.string ?? "") ?? .agent,
            lastKind: InboxMessage.Kind(rawValue: last?["kind"]?.string ?? "") ?? .reply,
            preview: last?["preview"]?.string ?? "",
            lastAt: last?["at"]?.string.flatMap(Wire.date) ?? j["updated_at"]?.string.flatMap(Wire.date) ?? .now,
            workedMs: j["worked_ms"]?.int, prURL: j["pr_url"]?.string, forwardedFrom: j["forwarded_from"]?.string,
            createdAt: j["created_at"]?.string.flatMap(Wire.date) ?? .now,
            updatedAt: j["updated_at"]?.string.flatMap(Wire.date) ?? .now,
            handoffFrom: handoffLink(j["handoff_from"]), handoffTo: handoffLink(j["handoff_to"]),
            activity: j["activity"]?["text"]?.string.flatMap { $0.isEmpty ? nil : $0 })
    }

    static func inboxSearch(_ j: JSON, machine: String) -> InboxSearchResult? {
        guard let query = j["query"]?.string else { return nil }
        let hits = (j["hits"]?.array ?? []).compactMap { h -> InboxSearchHit? in
            guard let thread = h["thread"]?.string, let message = h["message"]?.string else { return nil }
            return InboxSearchHit(machine: machine, thread: thread, workspace: h["workspace"]?.string ?? "", title: h["title"]?.string ?? "", message: message,
                                  sender: InboxMessage.Sender(rawValue: h["sender"]?.string ?? "") ?? .agent,
                                  snippet: h["snippet"]?.string ?? "", at: h["at"]?.string.flatMap(Wire.date) ?? .now)
        }
        return InboxSearchResult(query: query, hits: hits)
    }

    static func session(_ j: JSON, machine: String) -> InboxSession? {
        guard let t = j["thread"], let tid = t["id"]?.string ?? t.string else { return nil }
        let runs = (j["runs"]?.array ?? []).compactMap { r -> InboxSession.Run? in
            guard let id = r["id"]?.string else { return nil }
            return InboxSession.Run(id: id, state: r["state"]?.string ?? "", outcome: r["outcome"]?.string, exitCode: r["exit_code"]?.int,
                                    denials: (r["denials"]?.array ?? []).compactMap(\.string),
                                    startedAt: r["started_at"]?.string.flatMap(Wire.date), endedAt: r["ended_at"]?.string.flatMap(Wire.date))
        }
        return InboxSession(thread: tid, machine: machine, agent: Provider(wire: j["agent"]?.string) ?? .claude, vendorSession: j["vendor_session"]?.string,
                            folder: j["folder"]?.string ?? "", resumeCommand: j["resume_command"]?.string, runs: runs)
    }

    /// Wire shape of `agents` on a workspace: `{ "claude-code": { "enabled": true }, ... }`.
    static func agentFlags(_ j: JSON?) -> [String: Bool] {
        (j?.object ?? [:]).reduce(into: [:]) { out, pair in
            if let e = pair.value["enabled"]?.bool { out[pair.key] = e }
        }
    }
}
