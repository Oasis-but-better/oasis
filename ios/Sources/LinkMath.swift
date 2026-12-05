import Foundation

/// Workspaces on different Macs that hold the same GitHub repos (spec D5). One workspace per Mac.
struct LinkGroup: Hashable, Identifiable {
    let key: String
    /// One workspace per Mac, in paired-Mac order.
    let members: [WorkspaceRef]
    var id: String { key }
    func contains(_ ref: WorkspaceRef) -> Bool { members.contains(ref) }
}

/// Pure link rules, so they can be tested without a view.
enum LinkMath {
    /// The GitHub slugs of a repo list: `local` and `local/*` left out, lowercased, sorted, no repeats.
    static func slugs(_ repos: [String]) -> [String] {
        Array(Set(repos.filter { $0 != "local" && !$0.hasPrefix("local/") && $0.contains("/") }.map { $0.lowercased() })).sorted()
    }

    /// The link key: the sorted, lowercased slugs joined. Empty when the workspace has no GitHub repo.
    static func key(_ ws: Workspace) -> String { slugs(ws.allRepos).joined(separator: ",") }

    /// Linked groups. Only active workspaces link. An empty key never links. If one Mac holds two active workspaces with
    /// the same key, none of that Mac's workspaces with that key link. A group needs two or more Macs.
    static func groups(_ workspaces: [Workspace], macOrder: [String]) -> [LinkGroup] {
        var keys: [String] = []
        var byKey: [String: [Workspace]] = [:]
        for w in workspaces where !w.archived {
            let k = key(w)
            if k.isEmpty { continue }
            if byKey[k] == nil { keys.append(k) }
            byKey[k, default: []].append(w)
        }
        var out: [LinkGroup] = []
        for k in keys {
            let list = byKey[k] ?? []
            let perMac = Dictionary(grouping: list, by: \.machine)
            let single = perMac.compactMap { $0.value.count == 1 ? $0.value[0] : nil }
            guard single.count >= 2 else { continue }
            let rank: (Workspace) -> Int = { w in macOrder.firstIndex(of: w.machine) ?? Int.max }
            let ordered = single.sorted { (rank($0), $0.machine) < (rank($1), $1.machine) }
            out.append(LinkGroup(key: k, members: ordered.map(\.ref)))
        }
        return out
    }

    /// The name a group shows: the current workspace's name if it is in the group, else the name on the first paired Mac.
    static func name(of group: LinkGroup, current: WorkspaceRef?, in workspaces: [Workspace]) -> String {
        let pick = current.flatMap { group.contains($0) ? $0 : nil } ?? group.members.first
        return workspaces.first { $0.ref == pick }?.name ?? pick?.id ?? ""
    }

    /// An unlinked workspace whose name is also used on another Mac shows its Mac label.
    static func nameExistsElsewhere(_ ws: Workspace, in workspaces: [Workspace]) -> Bool {
        workspaces.contains { !$0.archived && $0.machine != ws.machine && $0.name.lowercased() == ws.name.lowercased() }
    }
}

// MARK: - Workspace status

/// One repo's local git state, from `workspace.status` (docs/protocol.md "Handover").
struct RepoGitStatus: Hashable {
    var repo: String
    var branch: String?
    var detached = false
    var upstream: String?
    var ahead = 0
    var behind = 0
    var changed = 0
    var untracked = 0
    var head: String?

    /// What the chip and the sheet call a branch: the name, "detached", or "no commits" on an unborn branch.
    var branchLabel: String { detached ? "detached" : (branch ?? "no commits") }
    /// Staged, unstaged and conflicted paths plus untracked ones: everything a handover carries.
    var changedTotal: Int { changed + untracked }
}

/// `workspace.status` of one workspace on one Mac.
struct WorkspaceStatus: Hashable {
    var machine: String
    var workspace: String
    var repos: [RepoGitStatus]
    var readAt: Date?

    var ref: WorkspaceRef { WorkspaceRef(machine: machine, id: workspace) }

    /// The branch when all repos agree, else "<n> branches". Empty with no repos.
    var branchLabel: String {
        let names = Set(repos.map(\.branchLabel))
        if names.count == 1, let n = names.first { return n }
        return names.isEmpty ? "" : "\(names.count) branches"
    }
    var changed: Int { repos.reduce(0) { $0 + $1.changedTotal } }
    var ahead: Int { repos.reduce(0) { $0 + $1.ahead } }
    var behind: Int { repos.reduce(0) { $0 + $1.behind } }

    /// `<Mac> · <branch> · <n> changed · ↑<ahead> ↓<behind>`. Just the Mac before the first reading.
    static func chipText(mac: String, status: WorkspaceStatus?) -> String {
        guard let s = status, !s.repos.isEmpty else { return mac }
        return [mac, s.branchLabel, "\(s.changed) changed", "↑\(s.ahead) ↓\(s.behind)"].joined(separator: " · ")
    }
}

extension Mapper {
    static func workspaceStatus(_ j: JSON, machine: String) -> WorkspaceStatus? {
        guard let ws = j["workspace"]?.string else { return nil }
        let repos = (j["repos"]?.array ?? []).compactMap { r -> RepoGitStatus? in
            guard let repo = r["repo"]?.string else { return nil }
            return RepoGitStatus(repo: repo, branch: r["branch"]?.string, detached: r["detached"]?.bool ?? false, upstream: r["upstream"]?.string,
                                 ahead: r["ahead"]?.int ?? 0, behind: r["behind"]?.int ?? 0, changed: r["changed"]?.int ?? 0,
                                 untracked: r["untracked"]?.int ?? 0, head: r["head"]?.string)
        }
        return WorkspaceStatus(machine: machine, workspace: ws, repos: repos, readAt: j["read_at"]?.string.flatMap(Wire.date))
    }
}
