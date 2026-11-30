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
        var checks: [String: String] = (j["checks"]?.object ?? [:]).reduce(into: [:]) { out, pair in
            if let s = pair.value.string, !s.isEmpty { out[pair.key] = s }
        }
        for item in j["repos"]?.array ?? [] {
            if let rid = item["id"]?.string {
                repos.append(rid)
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
            checks: checks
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
