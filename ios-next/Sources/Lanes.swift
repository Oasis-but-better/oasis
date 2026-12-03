import SwiftUI

// The three lanes under one header: Machine, Workspace, Inbox. No tab bar.

enum Lane: String, CaseIterable {
    case machine, workspace, inbox
    var title: String { rawValue.capitalized }
}

enum WorkspaceTab: String, CaseIterable {
    case repos, git, files, terminal, agents
    var title: String { rawValue.capitalized }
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

/// The segmented control under the header. Inbox carries the unread count of the current workspace.
struct LaneSwitcher: View {
    @Binding var lane: Lane
    var inboxUnread: Int
    @Namespace private var pill
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 2) {
            ForEach(Lane.allCases, id: \.self) { l in
                let on = l == lane
                Button { withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { lane = l } } label: {
                    HStack(spacing: 6) {
                        Text(l.title).font(.sans(14, on ? .semibold : .medium, relativeTo: .subheadline))
                        if l == .inbox && inboxUnread > 0 {
                            Text("\(inboxUnread)").font(.sans(12, .semibold)).monospacedDigit()
                                .foregroundStyle(T.onAccent).padding(.horizontal, 6).frame(minWidth: 18, minHeight: 18)
                                .background(T.accent, in: Capsule())
                        }
                    }
                    .foregroundStyle(on ? T.ink : T.ink2)
                    .frame(maxWidth: .infinity, minHeight: 34)
                    .background {
                        if on {
                            Capsule().fill(T.card).shadow(color: .black.opacity(0.06), radius: 2, y: 1)
                                .matchedGeometryEffect(id: "pill", in: pill)
                        }
                    }
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(3)
        .background(T.well, in: Capsule())
    }
}

/// The root of the app's one navigation stack.
struct LanesView: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @Environment(\.openURL) private var openURL
    @State private var showSwitcher = false
    @State private var showSearch = false
    @State private var showMachines = false
    @State private var wsSheet: WorkspaceSheet?
    @State private var selectedRepo: String?

    private var ws: Workspace? { nav.currentWorkspace.flatMap { store.workspace($0) } ?? store.activeWorkspaces.first }

    var body: some View {
        @Bindable var nav = nav
        VStack(spacing: 0) {
            LaneSwitcher(lane: $nav.lane, inboxUnread: ws.map { store.inbox.unreadCount(workspace: $0.id) } ?? 0)
                .padding(.horizontal, 16).padding(.top, 2).padding(.bottom, 8)
            switch nav.lane {
            case .machine:
                MachineLane()
            case .workspace:
                if let ws { WorkspaceLane(ws: ws, selectedRepo: $selectedRepo, sheet: $wsSheet) } else { noWorkspace }
            case .inbox:
                if let ws { InboxView(ws: ws).id(ws.id) } else { noWorkspace }
            }
        }
        .background(T.canvas)
        .floatingHeader {
            if nav.lane == .machine { HeaderSpacer() } else {
                CircleButton(icon: "home-simple", label: "Machine") { nav.lane = .machine }
            }
        } center: {
            if nav.lane == .machine { machinePill } else { workspacePill }
        } trailing: {
            trailing
        }
        .sheet(isPresented: $showSwitcher) { WorkspaceSwitcherSheet() }
        .sheet(isPresented: $showSearch) { SearchSheet() }
        .sheet(isPresented: $showMachines) { MachinePane() }
        .modifier(WorkspaceSheetsModifier(ws: ws, sheet: $wsSheet) { nav.show(.home) })
        .onChange(of: ws?.id) { _, id in selectedRepo = id.flatMap { nav.initialRepos[$0] } ?? (self.ws.map { $0.isMultiRepo ? nil : $0.allRepos.first } ?? nil) }
        .onAppear {
            if let ws, selectedRepo == nil { selectedRepo = nav.initialRepos[ws.id] ?? (ws.isMultiRepo ? nil : ws.allRepos.first) }
        }
    }

    @ViewBuilder private var trailing: some View {
        switch nav.lane {
        case .machine:
            CircleButton(icon: "settings", label: "Settings") { push(.settingsHome) }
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

    private var machinePill: some View {
        Button { showMachines = true } label: {
            HStack(spacing: 8) {
                StatusDot(color: store.link(of: store.selectedMachineID).color)
                Text(store.selectedMachine?.label ?? store.primaryMachineLabel)
                    .font(.sans(15, .semibold)).foregroundStyle(T.ink).lineLimit(1)
                if store.machines.count > 1 { Icon("nav-arrow-down", size: 14, color: T.ink3) }
            }
            .padding(.horizontal, 16).frame(height: 44)
            .glass(22)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Machine: \(store.selectedMachine?.label ?? store.primaryMachineLabel)")
    }

    private var workspacePill: some View {
        let others = store.activeWorkspaces.filter { $0.id != ws?.id }.reduce(0) { $0 + store.inbox.unreadCount(workspace: $1.id) }
        return Button { showSwitcher = true } label: {
            HStack(spacing: 8) {
                if let ws { WorkspaceAvatar(name: ws.name, size: 24) }
                Text(ws?.name ?? "No workspace").font(.sans(15, .semibold)).foregroundStyle(T.ink).lineLimit(1)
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
        .accessibilityLabel("Workspace: \(ws?.name ?? "none"). Switch workspace")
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

/// Pick the workspace the Workspace and Inbox lanes show. Rows carry unread counts.
struct WorkspaceSwitcherSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let current = nav.currentWorkspace ?? store.activeWorkspaces.first?.id
        NavigationStack {
            Page {
                Card {
                    ForEach(Array(store.activeWorkspaces.enumerated()), id: \.element.id) { i, w in
                        if i > 0 { Hairline(inset: 64) }
                        Button {
                            nav.currentWorkspace = w.id
                            dismiss()
                        } label: {
                            HStack(spacing: 14) {
                                WorkspaceAvatar(name: w.name, size: 36)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(w.name).font(.sans(16)).foregroundStyle(T.ink).lineLimit(1)
                                    Text(w.folder.abbreviatingHome).font(.mono(11.5)).foregroundStyle(T.ink3).lineLimit(1).truncationMode(.middle)
                                }
                                Spacer(minLength: 8)
                                let u = store.inbox.unreadCount(workspace: w.id)
                                if u > 0 {
                                    Text("\(u)").font(.sans(12, .semibold)).monospacedDigit().foregroundStyle(T.onAccent)
                                        .padding(.horizontal, 7).frame(minWidth: 20, minHeight: 20).background(T.accent, in: Capsule())
                                }
                                if w.id == current { Icon("check", size: 20, color: T.accent) }
                            }
                            .padding(.horizontal, 16).padding(.vertical, 12).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                Button { dismiss(); nav.lane = .machine } label: {
                    Card { Row(icon: "home-simple", title: "Manage on the Machine lane") { Chevron() } }
                }
                .buttonStyle(.plain)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: "Workspaces")
            } trailing: {
                HeaderSpacer()
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }
}
