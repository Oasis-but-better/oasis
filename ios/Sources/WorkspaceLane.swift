import SwiftUI

/// The Workspace lane: the workspace's repos (chips per repo when there are several). Each repo page holds its git
/// history, pull requests, branches and files; "All" adds Browse files and Open terminal for the workspace folder.
struct WorkspaceLane: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace
    @Binding var selectedRepo: String?
    @Binding var sheet: WorkspaceSheet?

    var body: some View {
        VStack(spacing: 0) {
            if let group = store.linkGroup(of: ws.ref) {
                LinkChipRow(group: group, current: ws.ref)
                    .task(id: group) { store.loadWorkspaceStatuses(group) }
            }
            WorkspaceReposTab(ws: ws, selectedRepo: $selectedRepo, sheet: $sheet)
                .id(ws.ref)
        }
    }
}

/// One chip per Mac for a linked workspace: `<Mac> · <branch> · <n> changed · ↑<ahead> ↓<behind>`.
/// Tapping a chip makes that Mac's workspace current. An offline Mac shows its cached status and a grey dot.
struct LinkChipRow: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    let group: LinkGroup
    let current: WorkspaceRef

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(group.members, id: \.self) { ref in chip(ref) }
            }
            .padding(.horizontal, 16).padding(.vertical, 8)
        }
        .accessibilityLabel("Linked workspace on \(group.members.count) Macs")
    }

    private func chip(_ ref: WorkspaceRef) -> some View {
        let on = ref == current
        let live = store.link(of: ref.machine) == .live
        let text = WorkspaceStatus.chipText(mac: store.machineLabel(ref.machine), status: store.workspaceStatuses[ref])
        return Button { nav.currentWorkspace = ref } label: {
            HStack(spacing: 7) {
                StatusDot(color: live ? T.success : T.ink3)
                Text(text).font(.sans(13, on ? .semibold : .regular)).foregroundStyle(on ? T.onAccent : T.ink).lineLimit(1)
            }
            .padding(.horizontal, 12).frame(height: 34)
            .background(on ? T.accent : T.card, in: Capsule())
            .overlay(Capsule().strokeBorder(on ? .clear : T.hairline, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(text)\(live ? "" : ", Mac not connected")")
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// Browse files and Open terminal for the workspace folder.
struct WorkspaceFolderCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace

    var body: some View {
        Card {
            Button { push(.files(workspace: ws.ref, path: "")) } label: {
                Row(icon: "folder", title: "Browse files", detail: ws.folder.abbreviatingHome, detailLines: nil) { Chevron() }
            }
            .buttonStyle(.plain)
            Hairline()
            Button { push(.terminal(workspace: ws.ref)) } label: {
                Row(icon: "terminal", title: "Open terminal", detail: "A shell on \(store.machineLabel(ws.machine))", detailLines: nil) { Chevron() }
            }
            .buttonStyle(.plain)
            .needsMac("Terminal")
            .environment(\.machine, ws.machine)
        }
    }
}
