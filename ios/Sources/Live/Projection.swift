import Foundation

extension Provider {
    init?(wire: String?) {
        switch wire {
        case "claude-code", "claude": self = .claude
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
        var repoEnv: [String: EnvSummary] = [:]
        var checks: [String: String] = (j["checks"]?.object ?? [:]).reduce(into: [:]) { out, pair in
            if let s = pair.value.string, !s.isEmpty { out[pair.key] = s }
        }
        for item in j["repos"]?.array ?? [] {
            if let rid = item["id"]?.string {
                repos.append(rid)
                if let path = item["path"]?.string { repoPaths[rid] = path }
                if let env = envSummary(item["env"]) { repoEnv[rid] = env }
                if let c = item["check"]?.string, !c.isEmpty { checks[rid] = c }
            } else if let s = item.string {
                repos.append(s)
            }
        }
        let primary = j["repo"]?.string ?? repos.first ?? "local"
        func host(_ key: String) -> AgentHost {
            let st = j["host_status"]?[key]
            return AgentHost(
                on: st?["on"]?.bool ?? j["hosts"]?[key]?.bool ?? false,
                running: st?["running"]?.bool ?? false,
                url: st?["url"]?.string.flatMap(URL.init(string:)),
                error: st?["error"]?.string,
                instance: st?["instance"]?.string
            )
        }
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
            repoEnv: repoEnv,
            claude: host("claude"),
            agy: host("agy")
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

    static func prReview(_ j: JSON) -> PrReviewSignalInfo? {
        guard let id = j["id"]?.string,
              let workspace = j["workspace"]?.string,
              let repo = j["repo"]?.string,
              let prNumber = j["pr_number"]?.int else { return nil }
        return PrReviewSignalInfo(
            id: id,
            workspace: workspace,
            repo: repo,
            prNumber: prNumber,
            branch: j["branch"]?.string ?? "",
            path: j["path"]?.string ?? "",
            author: j["author"]?.string ?? "reviewer",
            url: j["url"]?.string.flatMap(URL.init(string:)),
            excerpt: j["excerpt"]?.string ?? "",
            createdAt: j["created_at"]?.string.flatMap(Wire.date)
        )
    }

    static func hostServing(_ j: JSON) -> HostServing {
        HostServing(
            claude: j["serve_claude"]?.bool ?? false,
            agy: j["serve_agy"]?.bool ?? false
        )
    }

    static func machineHostStatus(_ j: JSON) -> MachineHostStatus {
        let c = j["claude"]
        let a = j["agy"]
        return MachineHostStatus(
            claude: .init(
                on: c?["on"]?.bool ?? false,
                running: c?["running"]?.int ?? 0,
                total: c?["total"]?.int ?? 0
            ),
            agy: .init(
                on: a?["on"]?.bool ?? false,
                running: a?["running"]?.bool ?? false,
                instance: a?["instance"]?.string
            )
        )
    }

    static func openSessionResult(_ j: JSON) -> OpenSessionResult? {
        guard let urlString = j["url"]?.string,
              let url = URL(string: urlString),
              let rawHarness = j["harness"]?.string,
              let harness = Agent(rawValue: rawHarness) else { return nil }
        return OpenSessionResult(
            url: url,
            harness: harness,
            instance: j["instance"]?.string,
            folder: j["folder"]?.string ?? "",
            note: j["note"]?.string
        )
    }
}
