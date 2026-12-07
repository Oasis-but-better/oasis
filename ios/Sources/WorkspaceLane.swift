import SwiftUI

/// The Workspace lane: the workspace's agents and repos. A single repo shows its page inline; with several, each repo
/// is a row that pushes its page, and Browse files opens the workspace folder.
struct WorkspaceLane: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace
    @Binding var sheet: WorkspaceSheet?

    var body: some View {
        VStack(spacing: 0) {
            WorkspaceReposTab(ws: ws, sheet: $sheet)
                .id(ws.ref)
        }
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
