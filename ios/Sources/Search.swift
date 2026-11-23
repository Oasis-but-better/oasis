import SwiftUI

/// Searches workspaces, tasks and pull requests by name, number, branch or repo.
struct SearchSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @FocusState private var focused: Bool

    private func matches(_ fields: String...) -> Bool {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty || fields.contains { $0.lowercased().contains(q) }
    }

    private var workspaces: [Workspace] { store.activeWorkspaces.filter { matches($0.name, $0.repo) } }
    private var active: Set<String> { Set(store.activeWorkspaces.map(\.id)) }
    private var tasks: [WorkerTask] { store.tasks.filter { active.contains($0.workspace) && matches($0.title, $0.branch, "\($0.id)") } }
    private var prs: [PullRequest] { store.prs.filter { active.contains($0.workspace) && matches($0.title, $0.branch, $0.label, "\($0.number ?? $0.id)") } }

    var body: some View {
        NavigationStack {
            Page(spacing: 20) {
                HStack(spacing: 10) {
                    Icon("search", size: 18)
                    TextField("Workspaces, tasks, PRs", text: $query)
                        .font(.sans(16))
                        .focused($focused)
                        .submitLabel(.search)
                    if !query.isEmpty {
                        Button { query = "" } label: { Icon("xmark-circle", size: 18, color: T.ink3) }
                            .buttonStyle(.plain).accessibilityLabel("Clear")
                    }
                }
                .padding(.horizontal, 16).frame(height: 48)
                .background(T.card, in: Capsule())
                .overlay(Capsule().strokeBorder(T.hairline, lineWidth: 0.5))

                if workspaces.isEmpty && tasks.isEmpty && prs.isEmpty {
                    EmptyState(icon: "search", title: "Nothing found", detail: "Try a branch name or a PR number.")
                        .padding(.top, 40)
                }
                if !workspaces.isEmpty {
                    SectionLabel(text: "Workspaces")
                    Card {
                        ForEach(Array(workspaces.enumerated()), id: \.element.id) { i, ws in
                            if i > 0 { Hairline() }
                            result(icon: "folder", title: ws.name, detail: ws.repo) {
                                dismiss(); nav.show(.workspace(ws.id))
                            }
                        }
                    }
                }
                if !tasks.isEmpty {
                    SectionLabel(text: "Tasks")
                    Card {
                        ForEach(Array(tasks.enumerated()), id: \.element.id) { i, t in
                            if i > 0 { Hairline() }
                            result(icon: "cpu", title: t.title, detail: "Task \(t.id) · \(store.workspace(t.workspace)?.name ?? t.workspace)") {
                                dismiss(); push(.task(t.id))
                            }
                        }
                    }
                }
                if !prs.isEmpty {
                    SectionLabel(text: "Pull requests")
                    Card {
                        ForEach(Array(prs.enumerated()), id: \.element.id) { i, pr in
                            if i > 0 { Hairline() }
                            result(icon: pr.state == .merged ? "git-merge" : "git-pull-request", title: pr.title, detail: "\(pr.label) · \(pr.branch)") {
                                dismiss(); push(.pr(pr.id))
                            }
                        }
                    }
                }
            }
            .floatingHeader(inSheet: true) {
                HeaderSpacer()
            } center: {
                HeaderTitle(title: "Search")
            } trailing: {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            }
        }
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
        .onAppear { focused = true }
    }

    private func result(icon: String, title: String, detail: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Row(icon: icon, title: title, detail: detail) { Chevron() }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
