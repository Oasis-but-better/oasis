import SwiftUI

struct SearchSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @FocusState private var focused: Bool

    private var q: String { query.trimmingCharacters(in: .whitespaces).lowercased() }
    private func matches(_ strings: String?...) -> Bool {
        strings.compactMap { $0?.lowercased() }.contains { $0.contains(q) }
    }

    private var workspaces: [Workspace] {
        store.activeWorkspaces.filter { matches($0.name, $0.repo, $0.folder) }
    }

    private var repos: [(workspace: Workspace, repo: String)] {
        store.activeWorkspaces.flatMap { ws in
            ws.allRepos.filter { $0 != "local" && matches($0, ws.name) }.map { (ws, $0) }
        }
    }

    var body: some View {
        NavigationStack {
            Page {
                HStack(spacing: 10) {
                    Icon("search", size: 18, color: T.ink3)
                    TextField("Workspaces, repos, folders", text: $query)
                        .font(.sans(16))
                        .focused($focused)
                        .submitLabel(.search)
                    if !query.isEmpty {
                        Button { query = "" } label: { Icon("xmark-circle", size: 18, color: T.ink3) }.buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 13)
                .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))

                if q.isEmpty {
                    Text("Search active workspaces, cloned repos, and folder paths.")
                        .font(.sans(15)).foregroundStyle(T.ink2).padding(.top, 24).frame(maxWidth: .infinity)
                } else if workspaces.isEmpty && repos.isEmpty {
                    EmptyState(icon: "search", title: "Nothing matches “\(query)”", detail: "Try a workspace name or owner/repo slug.")
                } else {
                    if !workspaces.isEmpty {
                        SectionLabel(text: "Workspaces")
                        Card {
                            ForEach(Array(workspaces.enumerated()), id: \.element.id) { i, ws in
                                if i > 0 { Hairline() }
                                Button {
                                    dismiss()
                                    nav.show(.workspace(ws.id))
                                } label: {
                                    Row(icon: ws.hasGithubRepo ? "github" : "folder", title: ws.name, detail: ws.folder) { Chevron() }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    if !repos.isEmpty {
                        SectionLabel(text: "Repositories")
                        Card {
                            ForEach(Array(repos.enumerated()), id: \.offset) { i, item in
                                if i > 0 { Hairline() }
                                Button {
                                    dismiss()
                                    nav.show(.workspace(item.workspace.id))
                                    if item.workspace.isMultiRepo {
                                        push(.repo(workspace: item.workspace.id, repo: item.repo))
                                    }
                                } label: {
                                    Row(icon: "github", title: item.repo, detail: item.workspace.name) { Chevron() }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: "Search")
            } trailing: {
                HeaderSpacer()
            }
        }
        .onAppear { focused = true }
        .presentationDetents([.large])
        .presentationBackground(T.canvas)
    }
}
