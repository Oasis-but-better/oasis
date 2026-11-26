import SwiftUI

struct HomeView: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @State private var showSearch = false
    @State private var showMachines = false
    @State private var newWorkspace = false
    @State private var showArchived = false

    private var mine: [Workspace] {
        store.activeWorkspaces.filter { $0.machine == store.selectedMachineID }
    }

    private var archivedMine: [Workspace] {
        store.archivedWorkspaces.filter { $0.machine == store.selectedMachineID }
    }

    var body: some View {
        Page(spacing: 24) {
            VStack(alignment: .leading, spacing: 6) {
                Text(greeting)
                    .font(.serif(32))
                    .foregroundStyle(T.ink)
                    .lineSpacing(3)
                Text(summary)
                    .font(.sans(15, relativeTo: .callout))
                    .foregroundStyle(T.ink2)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(.top, 4)

            LimitNotice()
            MacSetupCard()

            VStack(alignment: .leading, spacing: 14) {
                SectionLabel(text: "Workspaces", actionTitle: "New") { newWorkspace = true }
                if mine.isEmpty {
                    VStack(spacing: 14) {
                        EmptyState(icon: "folder", title: "No workspaces on \(store.selectedMachine?.label ?? "this Mac")",
                                   detail: "Clone from GitHub, start a new repo, or add an existing Mac folder.")
                        Button("New workspace") { newWorkspace = true }
                            .buttonStyle(.oasis(.primary, compact: true))
                    }
                    .frame(maxWidth: .infinity)
                } else {
                    VStack(spacing: 12) {
                        ForEach(mine) { ws in
                            Button { nav.show(.workspace(ws.id)) } label: { WorkspaceCard(ws: ws) }
                                .buttonStyle(.plain)
                        }
                    }
                }
            }

            if !archivedMine.isEmpty {
                Button { showArchived = true } label: {
                    Card {
                        Row(icon: "archive", title: "Archived workspaces", detail: "\(archivedMine.count) hidden") {
                            Chevron()
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
        .refreshable { await store.refreshLive() }
        .floatingHeader {
            MenuButton()
        } center: {
            Button { showMachines = true } label: {
                HStack(spacing: 8) {
                    StatusDot(color: store.link(of: store.selectedMachineID).color)
                    Text(store.selectedMachine?.label ?? store.primaryMachineLabel)
                        .font(.sans(15, .semibold)).foregroundStyle(T.ink).lineLimit(1)
                    if store.machines.count > 1 {
                        Icon("nav-arrow-down", size: 14, color: T.ink3)
                    }
                }
                .padding(.horizontal, 16).frame(height: 44)
                .glass(22)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Machine: \(store.selectedMachine?.label ?? store.primaryMachineLabel)")
        } trailing: {
            HStack(spacing: 8) {
                CircleButton(icon: "search", label: "Search") { showSearch = true }
                CircleButton(icon: "plus", label: "New workspace") { newWorkspace = true }
            }
        }
        .sheet(isPresented: $showSearch) { SearchSheet() }
        .sheet(isPresented: $showMachines) { MachinePane() }
        .sheet(isPresented: $newWorkspace) { NewWorkspaceSheet { id in nav.show(.workspace(id)) } }
        .sheet(isPresented: $showArchived) { ArchivedSheet() }
    }

    private var greeting: String {
        var date = Date.now
        if UserDefaults.standard.object(forKey: "hour") != nil {
            let h = UserDefaults.standard.integer(forKey: "hour")
            date = Calendar.current.date(bySettingHour: h, minute: 0, second: 0, of: date) ?? date
        }
        return Greeting.line(.init(name: store.name, date: date, needsYou: 0, running: 0, prsReady: 0))
    }

    private var summary: String {
        let w = mine.count
        var parts = ["\(w) \(w == 1 ? "workspace" : "workspaces")"]
        if let root = store.workspaceRoot { parts.append(root.abbreviatingHome) }
        return parts.joined(separator: " · ")
    }
}

struct WorkspaceCard: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace

    var body: some View {
        Card(padding: 16) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(ws.name).font(.sans(17, .semibold)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
                if !ws.hasGithubRepo {
                    Tag(text: "Local only", color: T.warning).fixedSize()
                } else if ws.isMultiRepo {
                    Tag(text: "\(ws.allRepos.count) repos", color: T.ink2).fixedSize()
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(repoLine).font(.sans(14)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
            }
            .padding(.top, 4)
            HStack(spacing: 6) {
                Icon("folder", size: 13, color: T.ink3)
                Text(ws.folder.abbreviatingHome).font(.mono(11.5)).foregroundStyle(T.ink3).lineLimit(1).truncationMode(.middle)
            }
            .padding(.top, 6)
        }
    }

    private var repoLine: String {
        let repos = ws.allRepos
        if repos == ["local"] || repos.allSatisfy({ $0.hasPrefix("local/") }) { return "Local folder · attach GitHub inside" }
        let first = repos[0]
        var line = first.repoName
        if let o = store.repoOverview(ws.id, first) { line += " · \(o.status.branch)" }
        if repos.count > 1 { line += " · +\(repos.count - 1) more" }
        return line
    }
}

/// The selected Mac's readiness & setup guide on Home.
struct MacSetupCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push

    var body: some View {
        let checks = store.readiness
        let open = checks.filter { $0.status != .ok }
        let machineLabel = store.selectedMachine?.label ?? store.primaryMachineLabel
        Button { push(.settings(.mac)) } label: {
            Card {
                HStack(spacing: 12) {
                    StatusDot(color: checks.isEmpty ? store.link.color : (open.isEmpty ? T.success : (open.contains { $0.status == .fail } ? T.danger : T.warning)))
                    VStack(alignment: .leading, spacing: 2) {
                        if checks.isEmpty {
                            Text("Connecting to \(machineLabel)…").font(.sans(16, .semibold)).foregroundStyle(T.ink)
                            Text("Waiting for readiness checks").font(.sans(13)).foregroundStyle(T.ink2)
                        } else if open.isEmpty {
                            Text("\(machineLabel) is ready").font(.sans(16, .semibold)).foregroundStyle(T.ink)
                            Text("All \(checks.count) checks pass").font(.sans(13)).foregroundStyle(T.ink2)
                        } else {
                            Text("\(open.count) \(open.count == 1 ? "item needs" : "items need") attention").font(.sans(16, .semibold)).foregroundStyle(T.ink)
                            Text(open.map(\.title).joined(separator: " · ")).font(.sans(13)).foregroundStyle(T.ink2).lineLimit(1)
                        }
                    }
                    Spacer()
                    Chevron()
                }
                .padding(.horizontal, 16).padding(.vertical, 14)
            }
        }
        .buttonStyle(.plain)
    }
}
