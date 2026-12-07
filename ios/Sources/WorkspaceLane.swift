import SwiftUI

/// One workspace's page, pushed from the workspace list: its agents and repos. A single repo shows its page inline;
/// with several, each repo is a row that pushes its page, and Browse files opens the workspace folder.
struct WorkspacePageView: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @Environment(\.openURL) private var openURL
    let ref: WorkspaceRef
    @State private var sheet: WorkspaceSheet?

    var body: some View {
        let ws = store.workspace(ref)
        let link = store.link(of: ref.machine)
        Group {
            if let ws {
                WorkspaceReposTab(ws: ws, sheet: $sheet)
                    .workspaceSheets(ws, sheet: $sheet) { nav.show(.home) }
            } else {
                EmptyState(icon: "folder", title: "Workspace not found", detail: "It may have been archived or deleted.")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(T.canvas.ignoresSafeArea())
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: ws?.name ?? "Workspace",
                        subtitle: link != .live ? (store.multiMac ? "\(store.machineLabel(ref.machine)) not connected" : "Mac not connected") : store.multiMac ? store.machineLabel(ref.machine) : nil,
                        tint: link != .live ? link.color : nil)
        } trailing: {
            if let ws {
                // A multi-repo workspace has no selected repo here; each pushed repo page has its own menu.
                CircleMenu(icon: "more-horiz", label: "Workspace actions",
                           items: workspaceMenuItems(ws, store: store, push: push, openURL: openURL, repo: nil) { sheet = $0 })
            } else {
                HeaderSpacer()
            }
        }
        .environment(\.machine, ref.machine)
        .onAppear { nav.currentWorkspace = ref }
    }
}

/// Browse files for the workspace folder.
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
        }
    }
}
