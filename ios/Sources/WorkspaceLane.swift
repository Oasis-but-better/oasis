import SwiftUI

/// The Workspace lane: the workspace's repos (chips per repo when there are several). Each repo page holds its git
/// history, pull requests, branches and files; "All" adds Browse files and Open terminal for the workspace folder.
struct WorkspaceLane: View {
    let ws: Workspace
    @Binding var selectedRepo: String?
    @Binding var sheet: WorkspaceSheet?

    var body: some View {
        WorkspaceReposTab(ws: ws, selectedRepo: $selectedRepo, sheet: $sheet)
            .id(ws.ref)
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
