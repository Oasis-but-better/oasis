import SwiftUI

/// The Machine lane: this Mac, its agents and accounts, and every workspace on it.
struct MachineLane: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @State private var newWorkspace = false
    @State private var showArchived = false

    private var mine: [Workspace] { store.activeWorkspaces.filter { $0.machine == store.selectedMachineID } }
    private var archivedMine: [Workspace] { store.archivedWorkspaces.filter { $0.machine == store.selectedMachineID } }

    var body: some View {
        let m = store.selectedMachine
        Page(spacing: 24, onRefresh: { await store.refreshLive() }) {
            LimitNotice()
            MacSetupCard()

            Card(padding: 16) {
                HStack(spacing: 12) {
                    Icon(m?.icon ?? "sf.macmini", size: 26, color: T.ink2).frame(width: 30)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(m?.label ?? store.primaryMachineLabel).font(.sans(19, .semibold, relativeTo: .title3)).foregroundStyle(T.ink).lineLimit(1)
                        Text(store.macDetail).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(2)
                    }
                    Spacer(minLength: 8)
                    Tag(text: store.link.short.capitalized, color: store.link.color)
                }
            }

            VStack(alignment: .leading, spacing: 18) {
                SectionLabel(text: "Workspaces", actionTitle: "New") { newWorkspace = true }
                if mine.isEmpty {
                    VStack(spacing: 14) {
                        EmptyState(icon: "folder", title: "No workspaces on \(m?.label ?? "this Mac")",
                                   detail: "Clone from GitHub, start a new repo, or add an existing Mac folder.")
                        Button("New workspace") { newWorkspace = true }.buttonStyle(.oasis(.primary, compact: true))
                    }
                    .frame(maxWidth: .infinity)
                } else {
                    Card {
                        ForEach(Array(mine.enumerated()), id: \.element.id) { i, ws in
                            if i > 0 { Hairline(inset: 66) }
                            Button { nav.show(.workspace(ws.id)) } label: { workspaceRow(ws) }.buttonStyle(.plain)
                        }
                        Hairline(inset: 66)
                        Button { newWorkspace = true } label: {
                            Row(icon: "plus", title: "New workspace", detail: "Clone, new repository or folder", iconColor: T.accent) { EmptyView() }
                        }
                        .buttonStyle(.plain)
                    }
                }
                if !archivedMine.isEmpty {
                    Button { showArchived = true } label: {
                        Card { Row(icon: "archive", title: "Archived workspaces", detail: "\(archivedMine.count) hidden") { Chevron() } }
                    }
                    .buttonStyle(.plain)
                }
            }

            VStack(alignment: .leading, spacing: 18) {
                SectionLabel(text: "Agents on this Mac")
                Card {
                    ForEach(Array(Provider.taggable.enumerated()), id: \.element) { i, p in
                        if i > 0 { Hairline(inset: 66) }
                        agentRow(p)
                    }
                }
            }

            VStack(alignment: .leading, spacing: 18) {
                SectionLabel(text: "Accounts and notifications")
                Card {
                    Button { push(.settings(.github)) } label: {
                        Row(icon: "github", title: "GitHub", detail: store.githubHandle.map { "Signed in as @\($0)" } ?? "Not signed in on the Mac") { Chevron() }
                    }
                    .buttonStyle(.plain)
                    Hairline()
                    Row(icon: "bell", title: "Push notifications", detail: "Off until the Apple developer account") {
                        Toggle("", isOn: .constant(false)).labelsHidden().disabled(true).tint(T.toggle)
                    }
                    Hairline()
                    Button { push(.profile) } label: {
                        Row(icon: "user-circle", title: "Profile and quotas", detail: store.name.isEmpty ? "Name, agent usage, devices" : store.name) { Chevron() }
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .sheet(isPresented: $newWorkspace) { NewWorkspaceSheet { id in nav.show(.workspace(id)) } }
        .sheet(isPresented: $showArchived) { ArchivedSheet() }
    }

    private func workspaceRow(_ ws: Workspace) -> some View {
        HStack(spacing: 14) {
            WorkspaceAvatar(name: ws.name, size: 38)
            VStack(alignment: .leading, spacing: 2) {
                Text(ws.name).font(.sans(16)).foregroundStyle(T.ink).lineLimit(1)
                Text(ws.folder.abbreviatingHome).font(.mono(11.5)).foregroundStyle(T.ink3).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 8)
            let u = store.inbox.unreadCount(workspace: ws.id)
            if u > 0 {
                Text("\(u)").font(.sans(12, .semibold)).monospacedDigit().foregroundStyle(T.onAccent)
                    .padding(.horizontal, 7).frame(minWidth: 20, minHeight: 20).background(T.accent, in: Capsule())
                    .accessibilityLabel("\(u) unread")
            }
            Chevron()
        }
        .padding(.horizontal, 16).padding(.vertical, 12).contentShape(Rectangle())
    }

    private func agentRow(_ p: Provider) -> some View {
        let cli = store.workerClis[p]
        let ready = cli?.installed == true && cli?.signedIn == true
        let detail: String = {
            guard let cli, cli.installed else { return "Not installed" }
            let v = cli.version.map { "\(p.title) \($0)" } ?? p.title
            return cli.signedIn ? "\(v) · signed in" : "\(v) · sign in on the Mac"
        }()
        return HStack(spacing: 14) {
            AgentAvatar(provider: p, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(p.title).font(.sans(16)).foregroundStyle(T.ink)
                Text(detail).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(2)
            }
            Spacer(minLength: 8)
            Tag(text: ready ? "Ready" : "Needs setup", color: ready ? T.success : T.warning)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }
}
