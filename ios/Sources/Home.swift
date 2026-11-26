import SwiftUI

struct HomeView: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @State private var draft = ""
    @State private var target: String?
    @State private var searching = false
    /// `-push machine` opens the machine pane at launch, for screenshots.
    @State private var showMachines = UserDefaults.standard.string(forKey: "push") == "machine"

    var body: some View {
        Page {
            VStack(alignment: .leading, spacing: 6) {
                Text(greeting).font(.serif(34)).lineLimit(1).minimumScaleFactor(0.7).foregroundStyle(T.ink)
                Text(summary).font(.sans(15)).foregroundStyle(T.ink2)
            }
            .padding(.top, 8)

            OutageBanner()
            LimitNotice()

            if !store.agentsOn {
                MacSetupCard()
            }

            if store.agentsOn && !store.inbox.isEmpty {
                SectionLabel(text: "Needs you", actionTitle: "See all") { nav.show(.inbox) }
                Card {
                    ForEach(Array(store.inbox.prefix(3).enumerated()), id: \.element.id) { i, item in
                        if i > 0 { Hairline(inset: 64) }
                        InboxLink(item: item) { InboxRow(item: item) }
                    }
                }
            }

            SectionLabel(text: "Workspaces", actionTitle: "New") { store.openNewWorkspace = true }
            VStack(spacing: 10) {
                ForEach(store.activeWorkspaces) { ws in
                    Button { nav.show(.workspace(ws.id)) } label: { WorkspaceCard(ws: ws) }
                        .buttonStyle(.plain)
                }
            }
        }
        .floatingHeader {
            MenuButton()
        } center: {
            Button { showMachines = true } label: {
                HeaderCapsule {
                    let up = store.machines.filter { store.link(of: $0.id) == .live }.count
                    let name = store.machines.count > 1 ? "\(up) of \(store.machines.count) Macs" : store.primaryMachineLabel
                    StatusDot(color: up == store.machines.count ? T.success : (up == 0 ? store.link.color : T.warning))
                    Text(name).font(.sans(14, .semibold)).foregroundStyle(T.ink).lineLimit(1)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(store.machines.count > 1 ? "\(store.machines.filter { store.link(of: $0.id) == .live }.count) of \(store.machines.count) Macs online" : "\(store.primaryMachineLabel), \(store.link.short)")
            .accessibilityHint("Shows your Macs")
        } trailing: {
            CircleButton(icon: "search", label: "Search") { searching = true }
        }
        .sheet(isPresented: $searching) { SearchSheet() }
        .sheet(isPresented: $showMachines) { MachinePane() }
        .safeAreaInset(edge: .bottom) {
            if store.agentsOn {
                Composer(placeholder: "Ask any agent", text: $draft, isMention: isMention, onSend: { _ in send() }) {
                    EmptyView()
                } caption: {
                    caption
                }
            }
        }
    }

    /// The workspace the message goes to: an @ mention, else the pick from the caption menu,
    /// else the workspace that most needs you.
    private var resolved: Workspace? {
        if let m = mentioned { return m }
        if let target, let ws = store.workspace(target) { return ws }
        return store.activeWorkspaces.first { store.status(of: $0).0 == "Asks you" } ?? store.activeWorkspaces.first
    }

    /// A workspace named by a whole `@word` anywhere in the draft.
    private var mentioned: Workspace? {
        for word in draft.split(separator: " ") where word.hasPrefix("@") && word.count > 1 {
            let key = word.dropFirst().lowercased()
            if let ws = store.activeWorkspaces.first(where: { slug($0) == key }) { return ws }
        }
        return nil
    }

    /// The `@partial` being typed at the end of the draft, if any.
    private var partial: String? {
        guard let last = draft.split(separator: " ", omittingEmptySubsequences: false).last, last.hasPrefix("@") else { return nil }
        return String(last.dropFirst()).lowercased()
    }

    private func isMention(_ word: Substring) -> Bool {
        word.hasPrefix("@") && store.activeWorkspaces.contains { "@" + slug($0) == word.lowercased() }
    }

    private func slug(_ ws: Workspace) -> String { ws.name.lowercased().replacingOccurrences(of: " ", with: "-") }

    @ViewBuilder private var caption: some View {
        if let partial, mentioned == nil {
            let hits = store.activeWorkspaces.filter { partial.isEmpty || slug($0).hasPrefix(partial) }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(hits) { ws in
                        Button { complete(ws) } label: {
                            Text("@" + slug(ws)).font(.mono(12.5)).foregroundStyle(T.ink)
                                .padding(.horizontal, 10).frame(height: 28)
                                .background(T.well, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    if hits.isEmpty { Text("No workspace matches").font(.sans(13)).foregroundStyle(T.ink3) }
                }
            }
        } else {
            Menu {
                Picker("Send to", selection: Binding(get: { resolved?.id ?? "" }, set: { target = $0; stripMention() })) {
                    ForEach(store.activeWorkspaces) { ws in Text(ws.name).tag(ws.id) }
                }
                .pickerStyle(.inline)
            } label: {
                HStack(spacing: 4) {
                    Text("To").foregroundStyle(T.ink3)
                    Text("\(resolved?.name ?? "") agent").foregroundStyle(T.ink2)
                    Text(mentioned == nil ? "· type @ to switch" : "").foregroundStyle(T.ink3)
                }
                .font(.sans(13, .semibold))
                .lineLimit(1)
            }
            .accessibilityLabel("Sending to the \(resolved?.name ?? "") agent. Change")
        }
    }

    private func complete(_ ws: Workspace) {
        var words = draft.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
        words.removeLast()
        words.append("@" + slug(ws) + " ")
        draft = words.joined(separator: " ")
    }

    private func stripMention() {
        draft = draft.split(separator: " ").filter { !$0.hasPrefix("@") }.joined(separator: " ")
    }

    private func send() {
        guard let ws = resolved else { return }
        let body = draft.split(separator: " ").filter { w in !(w.hasPrefix("@") && store.activeWorkspaces.contains { "@" + slug($0) == w.lowercased() }) }.joined(separator: " ")
        store.send(body, to: ws.id)
        draft = ""
        target = nil
        nav.show(.workspace(ws.id))
    }

    /// `-hour N` at launch previews another hour band.
    private var greeting: String {
        var date = Date.now
        if UserDefaults.standard.object(forKey: "hour") != nil { let h = UserDefaults.standard.integer(forKey: "hour")
            date = Calendar.current.date(bySettingHour: h, minute: 0, second: 0, of: date) ?? date
        }
        let ready = store.tasks.filter { if case .prReady = $0.status { true } else { false } }.count
        if !store.agentsOn { return Greeting.line(.init(name: store.name, date: date, needsYou: 0, running: 0, prsReady: 0)) }
        return Greeting.line(.init(name: store.name, date: date, needsYou: store.inbox.count, running: store.busyWorkers, prsReady: ready))
    }

    private var summary: String {
        if !store.agentsOn {
            let w = store.workspaces.count
            let r = Set(store.workspaces.flatMap(\.allRepos).filter { $0 != "local" }).count
            return "\(w) \(w == 1 ? "workspace" : "workspaces") · \(r) GitHub \(r == 1 ? "repo" : "repos")"
        }
        let n = store.inbox.count
        let w = store.busyWorkers
        if n == 0 && w == 0 { return "Nothing needs you. Ask an agent for something." }
        return [n > 0 ? "\(n) \(n == 1 ? "thing needs" : "things need") you" : nil,
                w > 0 ? "\(w) \(w == 1 ? "worker" : "workers") running" : nil].compactMap { $0 }.joined(separator: " · ")
    }
}

struct WorkspaceCard: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace

    var body: some View {
        let chip = chip
        Card(padding: 16) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(ws.name).font(.sans(17, .semibold)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
                if let chip { Tag(text: chip.0, color: chip.1).fixedSize() }
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(store.agentsOn ? store.line(of: ws) : repoLine).font(.sans(14)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
                if let at = lastActive { Text(at.shortAgo).font(.mono(11)).foregroundStyle(T.ink3).lineLimit(1).fixedSize() }
            }
            .padding(.top, 4)
            if let place {
                HStack(spacing: 6) {
                    Icon("git-branch", size: 14, color: T.ink3)
                    Text(place).font(.mono(12)).foregroundStyle(T.ink3).lineLimit(1).truncationMode(.middle)
                }
                .padding(.top, 8)
            }
        }
    }

    /// Only states that need a look: no chip for Idle, Agent ready or a plain PR.
    private var chip: (String, Color)? {
        if !store.agentsOn { return nil }
        if store.waitingForLimit(ws) { return ("Waiting for limit", T.warning) }
        switch store.status(of: ws).0 {
        case "Asks you", "Stuck", "PR ready": return ("Needs you", T.warning)
        case let s where s.hasSuffix("running"): return ("Working", T.accent)
        default: return nil
        }
    }

    /// Agents off: the repos and the default repo's branch, instead of task state.
    private var repoLine: String {
        let repos = ws.allRepos
        if repos == ["local"] { return "Local folder" }
        let first = repos[0]
        var line = first.repoName
        if let o = store.repoOverview(ws.id, first) { line += " · \(o.status.branch)" }
        if repos.count > 1 { line += " · +\(repos.count - 1) more" }
        return line
    }

    private var lastActive: Date? { guard store.agentsOn else { return nil }; return store.tasks(in: ws.id).compactMap(\.lastActive).max() }

    /// The repo and branch, only when the branch is not the default or the repo is local.
    private var place: String? {
        guard store.agentsOn else { return nil }
        let repo = ws.allRepos[0]
        if repo == "local" { return "local" }
        guard let o = store.repoOverview(ws.id, repo), o.status.branch != o.defaultBranch else { return nil }
        return "\(repo.repoName) · \(o.status.branch)"
    }
}

// MARK: - Inbox rows shared by Home and Inbox

/// Opens an inbox item: workspaces swap the root screen, everything else pushes.
struct InboxLink<Label: View>: View {
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    let item: InboxItem
    @ViewBuilder var label: Label

    var body: some View {
        switch item.route {
        case .workspace(let id):
            Button { nav.show(.workspace(id)) } label: { label }.buttonStyle(.plain)
        case .some(let route):
            Button { push(route) } label: { label }.buttonStyle(.plain)
        case .none:
            label
        }
    }
}

struct InboxRow: View {
    let item: InboxItem
    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Icon(item.icon, size: 20, color: T.ink2)
                .frame(width: 36, height: 36)
                .background(T.well, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(item.workspace).font(.sans(12, .medium)).foregroundStyle(T.ink2).lineLimit(1)
                    Spacer()
                    Text(item.age).font(.mono(11)).foregroundStyle(T.ink3)
                }
                Text(item.title).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                Text(item.detail).font(.sans(13)).foregroundStyle(T.ink2).lineLimit(2)
            }
        }
        .padding(14)
        .contentShape(Rectangle())
    }
}

/// Agents off: the Mac's setup guide on Home. Counts the readiness checks that pass and opens the Mac page,
/// where each open check shows the command that fixes it.
struct MacSetupCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push

    var body: some View {
        let checks = store.readiness
        let open = checks.filter { $0.status != .ok }
        SectionLabel(text: "This Mac")
        Button { push(.settings(.mac)) } label: {
            Card {
                HStack(spacing: 12) {
                    StatusDot(color: checks.isEmpty ? T.ink2 : open.contains { $0.status == .fail } ? T.danger : open.isEmpty ? T.success : T.warning)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(checks.isEmpty ? "Checking the Mac" : open.isEmpty ? "Set up" : "\(checks.count - open.count) of \(checks.count) ready")
                            .font(.sans(16, .semibold, relativeTo: .body)).foregroundStyle(T.ink)
                        Text(checks.isEmpty ? "GitHub, Xcode, Claude Code, Antigravity" : open.isEmpty ? "GitHub, Xcode and the agent CLIs are ready" : "Next: \(open.first!.title)")
                            .font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    Chevron()
                }
                .padding(.horizontal, 16).padding(.vertical, 14)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
