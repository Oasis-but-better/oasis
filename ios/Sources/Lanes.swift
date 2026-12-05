import SwiftUI

// Inbox, Workspace and Settings, in a native bottom tab bar. Mac details live in Settings.

enum Lane: String, CaseIterable {
    case inbox, workspace, settings
    var title: String { rawValue.capitalized }
    /// Iconoir glyph for the tab bar.
    var icon: String {
        switch self {
        case .workspace: "i-folder"
        case .inbox: "i-mail"
        case .settings: "i-settings"
        }
    }
}

/// A rounded square with the workspace's initial, in a colour taken from its name.
struct WorkspaceAvatar: View {
    let name: String
    var size: CGFloat = 36
    private static let palette: [Color] = [
        Color(red: 0.56, green: 0.70, blue: 0.60), Color(red: 0.76, green: 0.70, blue: 0.42),
        Color(red: 0.71, green: 0.56, blue: 0.72), Color(red: 0.49, green: 0.61, blue: 0.77), Color(red: 0.79, green: 0.53, blue: 0.42),
    ]
    var body: some View {
        let hash = name.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xffff }
        Text(String(name.first ?? "W").uppercased())
            .font(.sans(size * 0.42, .semibold)).foregroundStyle(Color.white)
            .frame(width: size, height: size)
            .background(Self.palette[hash % Self.palette.count], in: RoundedRectangle(cornerRadius: size * 0.3, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// The root of one lane's navigation stack.
struct LanesView: View {
    let lane: Lane
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @Environment(\.openURL) private var openURL
    @State private var showSwitcher = false
    @State private var showSearch = false
    @State private var wsSheet: WorkspaceSheet?
    @State private var selectedRepo: String?

    private var ws: Workspace? { nav.currentWorkspace.flatMap { store.workspace($0) } ?? store.activeWorkspaces.first }

    var body: some View {
        VStack(spacing: 0) {
            switch lane {
            case .workspace:
                if let ws { WorkspaceLane(ws: ws, selectedRepo: $selectedRepo, sheet: $wsSheet) } else { noWorkspace }
            case .inbox:
                InboxView()
            case .settings:
                SettingsTab()
            }
        }
        .background(T.canvas.ignoresSafeArea())
        .floatingHeader {
            HeaderSpacer()
        } center: {
            switch lane {
            case .settings: HeaderTitle(title: "Settings")
            case .inbox: HeaderTitle(title: "Inbox")
            case .workspace: workspacePill
            }
        } trailing: {
            trailing
        }
        .sheet(isPresented: $showSwitcher) { WorkspaceSwitcherSheet() }
        .sheet(isPresented: $showSearch) { SearchSheet() }
        .modifier(WorkspaceSheetsModifier(ws: ws, sheet: $wsSheet) { nav.show(.home) })
        .onChange(of: ws?.ref) { _, ref in selectedRepo = ref.flatMap { nav.initialRepos[$0] } ?? (self.ws.map { $0.isMultiRepo ? nil : $0.allRepos.first } ?? nil) }
        .onAppear {
            if let ws, selectedRepo == nil { selectedRepo = nav.initialRepos[ws.ref] ?? (ws.isMultiRepo ? nil : ws.allRepos.first) }
        }
    }

    @ViewBuilder private var trailing: some View {
        switch lane {
        case .settings:
            HeaderSpacer()
        case .workspace:
            HStack(spacing: 8) {
                CircleButton(icon: "search", label: "Search") { showSearch = true }
                if let ws {
                    CircleMenu(icon: "more-horiz", label: "Workspace actions",
                               items: workspaceMenuItems(ws, store: store, push: push, openURL: openURL, repo: selectedRepo) { wsSheet = $0 })
                }
            }
        case .inbox:
            CircleButton(icon: "search", label: "Search") { showSearch = true }
        }
    }

    private var workspacePill: some View {
        let others = store.activeWorkspaces.filter { $0.ref != ws?.ref }.reduce(0) { $0 + store.inbox.unreadCount($1.ref) }
        return Button { showSwitcher = true } label: {
            HStack(spacing: 8) {
                if let ws { WorkspaceAvatar(name: ws.name, size: 24) }
                if let ws, store.link(of: ws.machine) != .live { StatusDot(color: store.link(of: ws.machine).color) }
                VStack(alignment: .leading, spacing: 0) {
                    Text(ws?.name ?? "No workspace").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                    // The Mac goes under the name, so neither is cut short.
                    if let ws, store.multiMac { Text(store.machineLabel(ws.machine)).font(.sans(11)).foregroundStyle(T.ink3) }
                }
                .lineLimit(1).minimumScaleFactor(0.75)
                Icon("nav-arrow-down", size: 14, color: T.ink3)
                if others > 0 {
                    Text("\(others)").font(.sans(12, .semibold)).monospacedDigit().foregroundStyle(T.onAccent)
                        .padding(.horizontal, 6).frame(minWidth: 18, minHeight: 18).background(T.accent, in: Capsule())
                }
            }
            .padding(.horizontal, 14).frame(height: 44)
            .glass(22)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Workspace: \(ws?.name ?? "none")\(ws.map { store.link(of: $0.machine) != .live ? ", Mac not connected" : "" } ?? ""). Switch workspace")
    }

    private var noWorkspace: some View {
        VStack(spacing: 14) {
            EmptyState(icon: "folder", title: "No workspaces yet", detail: "Clone from GitHub, start a new repo, or add an existing Mac folder.")
            Button("New workspace") { store.openNewWorkspace = true }.buttonStyle(.oasis(.primary, compact: true))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct WorkspaceSheetsModifier: ViewModifier {
    let ws: Workspace?
    @Binding var sheet: WorkspaceSheet?
    var gone: () -> Void
    func body(content: Content) -> some View {
        if let ws { content.workspaceSheets(ws, sheet: $sheet, onGone: gone) } else { content }
    }
}

/// Pick the workspace the Workspace and Inbox lanes show, grouped by Mac. Rows carry unread counts.
/// New workspace and Archived live here since the Machine tab is gone.
struct WorkspaceSwitcherSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @State private var showArchived = false

    var body: some View {
        let current = nav.currentWorkspace ?? store.activeWorkspaces.first?.ref
        let linked = store.linkGroups
        let linkedRefs = Set(linked.flatMap(\.members))
        let groups = store.machines.map { m in (m, store.activeWorkspaces.filter { $0.machine == m.id }) }
        let orphans = store.activeWorkspaces.filter { w in !store.machines.contains { $0.id == w.machine } }
        NavigationStack {
            Page {
                if !linked.isEmpty {
                    VStack(alignment: .leading, spacing: 18) {
                        SectionLabel(text: "On several Macs")
                        Card {
                            ForEach(Array(linked.enumerated()), id: \.element.id) { i, g in
                                if i > 0 { Hairline(inset: 64) }
                                linkedRow(g, current: current)
                            }
                        }
                    }
                }
                ForEach(groups, id: \.0.id) { m, all in
                    let list = all.filter { !linkedRefs.contains($0.ref) }
                    if !list.isEmpty || all.isEmpty {
                        VStack(alignment: .leading, spacing: 18) {
                            if store.machines.count > 1 || orphans.count > 0 {
                                HStack(spacing: 8) {
                                    SectionLabel(text: m.label)
                                    StatusDot(color: store.link(of: m.id).color)
                                }
                            }
                            if list.isEmpty {
                                Card { Row(icon: "folder", title: "No workspaces", detail: store.detail(of: m)) { EmptyView() } }
                            } else {
                                Card { rows(list, current: current) }
                            }
                        }
                    }
                }
                if !orphans.isEmpty {
                    VStack(alignment: .leading, spacing: 18) {
                        SectionLabel(text: "Other Macs")
                        Card { rows(orphans, current: current) }
                    }
                }
                Card {
                    Button {
                        dismiss()
                        store.openNewWorkspace = true
                    } label: {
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
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: "Workspaces")
            } trailing: {
                HeaderSpacer()
            }
            .sheet(isPresented: $showArchived) { ArchivedSheet() }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }

    /// A linked group once, with its Macs. It opens the current workspace if that is in the group, else the first live Mac's.
    private func linkedRow(_ g: LinkGroup, current: WorkspaceRef?) -> some View {
        let name = LinkMath.name(of: g, current: current, in: store.workspaces)
        let anyLive = g.members.contains { store.link(of: $0.machine) == .live }
        let unread = g.members.reduce(0) { $0 + store.inbox.unreadCount($1) }
        return Button {
            nav.currentWorkspace = current.flatMap { g.contains($0) ? $0 : nil }
                ?? g.members.first { store.link(of: $0.machine) == .live } ?? g.members.first
            dismiss()
        } label: {
            HStack(spacing: 14) {
                WorkspaceAvatar(name: name, size: 36)
                VStack(alignment: .leading, spacing: 3) {
                    Text(name).font(.sans(16)).foregroundStyle(T.ink).lineLimit(1)
                    HStack(spacing: 10) {
                        ForEach(g.members, id: \.self) { r in
                            HStack(spacing: 5) {
                                StatusDot(color: store.link(of: r.machine).color)
                                Text(store.machineLabel(r.machine)).font(.sans(12)).foregroundStyle(T.ink3).lineLimit(1)
                            }
                        }
                    }
                }
                Spacer(minLength: 8)
                if unread > 0 {
                    Text("\(unread)").font(.sans(12, .semibold)).monospacedDigit().foregroundStyle(T.onAccent)
                        .padding(.horizontal, 7).frame(minWidth: 20, minHeight: 20).background(T.accent, in: Capsule())
                }
                if let current, g.contains(current) { Icon("check", size: 20, color: T.accent) }
            }
            .padding(.horizontal, 16).padding(.vertical, 12).contentShape(Rectangle())
            .opacity(anyLive ? 1 : 0.5)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(name), on \(g.members.map { store.machineLabel($0.machine) }.joined(separator: " and "))")
    }

    @ViewBuilder private func rows(_ list: [Workspace], current: WorkspaceRef?) -> some View {
        ForEach(Array(list.enumerated()), id: \.element.ref) { i, w in
            if i > 0 { Hairline(inset: 64) }
            Button {
                nav.currentWorkspace = w.ref
                dismiss()
            } label: {
                HStack(spacing: 14) {
                    WorkspaceAvatar(name: w.name, size: 36)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(w.name).font(.sans(16)).foregroundStyle(T.ink).lineLimit(1)
                        // A name that also exists on another Mac shows its Mac, so the two stay apart.
                        let twin = LinkMath.nameExistsElsewhere(w, in: store.workspaces)
                        Text((twin ? "\(store.machineLabel(w.machine)) · " : "") + w.folder.abbreviatingHome)
                            .font(.mono(11.5)).foregroundStyle(T.ink3).lineLimit(1).truncationMode(.middle)
                    }
                    Spacer(minLength: 8)
                    let u = store.inbox.unreadCount(w.ref)
                    if u > 0 {
                        Text("\(u)").font(.sans(12, .semibold)).monospacedDigit().foregroundStyle(T.onAccent)
                            .padding(.horizontal, 7).frame(minWidth: 20, minHeight: 20).background(T.accent, in: Capsule())
                    }
                    if w.ref == current { Icon("check", size: 20, color: T.accent) }
                }
                .padding(.horizontal, 16).padding(.vertical, 12).contentShape(Rectangle())
                .opacity(store.link(of: w.machine) == .live ? 1 : 0.5)
            }
            .buttonStyle(.plain)
        }
    }
}
