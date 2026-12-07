import SwiftUI

// Workspace, Agents and Settings, in a native bottom tab bar. Mac details live in Settings.

enum Lane: String, CaseIterable {
    case workspace, agents, settings
    var title: String { rawValue.capitalized }
    /// Iconoir glyph for the tab bar.
    var icon: String {
        switch self {
        case .workspace: "i-folder"
        case .agents: "i-brain"
        case .settings: "i-settings"
        }
    }
}

/// The root of one lane's navigation stack.
struct LanesView: View {
    let lane: Lane

    var body: some View {
        VStack(spacing: 0) {
            switch lane {
            case .workspace: WorkspaceList()
            case .agents: AgentsTab()
            case .settings: SettingsTab()
            }
        }
        .background(T.canvas.ignoresSafeArea())
        .floatingHeader {
            HeaderSpacer()
        } center: {
            switch lane {
            case .settings: HeaderTitle(title: "Settings")
            case .agents: HeaderTitle(title: "Agents")
            case .workspace: HeaderTitle(title: "Workspaces")
            }
        } trailing: {
            HeaderSpacer()
        }
    }
}

/// The Workspace tab's root: every active workspace, grouped by Mac only when several Macs have workspaces, then
/// New workspace and Archived. A tap pushes the workspace page.
struct WorkspaceList: View {
    @Environment(AppStore.self) private var store
    @State private var showArchived = false

    var body: some View {
        let groups = workspaceGroups(store.activeWorkspaces, macs: store.machines.map(\.id))
        Group {
            if store.multiMac {
                multiMacList
            } else if groups.isEmpty && store.archivedWorkspaces.isEmpty {
                VStack(spacing: 14) {
                    EmptyState(icon: "folder", title: "No workspaces yet", detail: "Clone from GitHub, start a new repo, or add an existing Mac folder.")
                    Button("New workspace") { store.openNewWorkspace = true }.buttonStyle(.oasis(.primary, compact: true))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Page {
                    ForEach(groups, id: \.mac) { g in
                        VStack(alignment: .leading, spacing: 18) {
                            if groups.count > 1 {
                                HStack(spacing: 8) {
                                    SectionLabel(text: store.machineLabel(g.mac))
                                    StatusDot(color: store.link(of: g.mac).color)
                                }
                            }
                            Card {
                                ForEach(Array(g.workspaces.enumerated()), id: \.element.ref) { i, w in
                                    if i > 0 { Hairline(inset: 16) }
                                    WorkspaceListRow(ws: w)
                                }
                            }
                        }
                    }
                    Card {
                        Button { store.openNewWorkspace = true } label: {
                            Row(icon: "plus", title: "New workspace", detail: "Clone, new repository or folder", iconColor: T.accent) { EmptyView() }
                        }
                        .buttonStyle(.plain)
                        if !store.archivedWorkspaces.isEmpty {
                            Hairline()
                            Button { showArchived = true } label: {
                                Row(icon: "archive", title: "Archived workspaces", detail: "\(store.archivedWorkspaces.count) hidden") { Chevron() }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
        .sheet(isPresented: $showArchived) { ArchivedSheet() }
    }

    /// Several Macs: one section per paired Mac, empty ones too, each with its own New workspace row.
    private var multiMacList: some View {
        Page {
            ForEach(macSections(store.activeWorkspaces, macs: store.machines.map(\.id)), id: \.mac) { s in
                VStack(alignment: .leading, spacing: 12) {
                    if s.paired {
                        MacSectionHeader(mid: s.mac)
                    } else {
                        HStack(spacing: 8) {
                            Text(s.mac).font(.sans(15, .semibold, relativeTo: .subheadline)).foregroundStyle(T.ink).lineLimit(1)
                            Spacer(minLength: 8)
                            StatusDot(color: store.link(of: s.mac).color)
                            Text("Not paired").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                        }
                        .padding(.horizontal, 4)
                    }
                    Card {
                        ForEach(Array(s.workspaces.enumerated()), id: \.element.ref) { i, w in
                            if i > 0 { Hairline(inset: 16) }
                            WorkspaceListRow(ws: w)
                        }
                        if s.workspaces.isEmpty {
                            Row(icon: nil, title: "No workspaces on \(store.machineLabel(s.mac))", titleColor: T.ink2) { EmptyView() }
                        }
                        if s.paired {
                            if !s.workspaces.isEmpty { Hairline(inset: 16) }
                            Button {
                                store.requestNewWorkspace(on: s.mac)
                            } label: {
                                Row(icon: "plus", title: "New workspace on \(store.machineLabel(s.mac))", iconColor: T.accent, titleColor: T.accent) { EmptyView() }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            if !store.archivedWorkspaces.isEmpty {
                Card {
                    Button { showArchived = true } label: {
                        Row(icon: "archive", title: "Archived workspaces", detail: "\(store.archivedWorkspaces.count) hidden") { Chevron() }
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

/// Workspaces by Mac, in paired order, skipping Macs with none; workspaces of an unpaired Mac come last.
func workspaceGroups(_ list: [Workspace], macs: [String]) -> [(mac: String, workspaces: [Workspace])] {
    var order = macs
    for w in list where !order.contains(w.machine) { order.append(w.machine) }
    return order.compactMap { m in
        let ws = list.filter { $0.machine == m }
        return ws.isEmpty ? nil : (m, ws)
    }
}

/// One workspace in the list: its name, then its folder or repo count. Dimmed while its Mac is offline.
private struct WorkspaceListRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace

    var body: some View {
        let live = store.link(of: ws.machine) == .live
        Button { push(.workspace(ws.ref)) } label: {
            HStack(spacing: 14) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(ws.name).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(2)
                    Text(ws.isMultiRepo ? "\(ws.allRepos.count) repositories" : ws.folder.abbreviatingHome)
                        .font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                if !live { StatusDot(color: store.link(of: ws.machine).color) }
                Chevron()
            }
            .padding(.horizontal, 16).padding(.vertical, 12).frame(minHeight: 44).contentShape(Rectangle())
            .opacity(live ? 1 : 0.5)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(ws.name)\(live ? "" : ", Mac not connected")")
    }
}
