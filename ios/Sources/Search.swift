import SwiftUI

struct InboxSearchHit: Identifiable, Equatable {
    var id: String { "\(machine)/\(message)" }
    /// The Mac that answered.
    let machine: String
    let thread: String
    let workspace: String
    let title: String
    let message: String
    let sender: InboxMessage.Sender
    let snippet: String
    let at: Date
    var threadRef: ThreadRef { ThreadRef(machine: machine, id: thread) }
}

struct InboxSearchResult: Equatable {
    let query: String
    let hits: [InboxSearchHit]
}

extension AppStore {
    /// `inbox.search` on every paired Mac; replies land in `inboxSearch` per machine.
    func searchInbox(_ query: String) {
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        for m in machines {
            live?.read("inbox.search", .obj(["query": .string(query), "limit": .number(20)]), machine: m.id)
        }
    }
}

struct SearchSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @FocusState private var focused: Bool

    /// Trimmed query as typed, sent to the Macs.
    private var typed: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Hits from every Mac for the current query only, one per thread; replies for older queries are ignored.
    private var messageHits: [InboxSearchHit] {
        guard typed.count >= 2 else { return [] }
        var seen = Set<ThreadRef>()
        // One row per thread: its newest matching message.
        return store.inboxSearch.values.filter { $0.query == typed }.flatMap(\.hits).sorted { $0.at > $1.at }
            .filter { seen.insert($0.threadRef).inserted }
    }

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

    private func open(_ hit: InboxSearchHit) {
        dismiss()
        let ref = hit.threadRef
        if store.inbox.threads[ref] == nil { store.loadInboxThread(ref) }
        nav.openThread(ref)
    }

    var body: some View {
        NavigationStack {
            Page {
                HStack(spacing: 10) {
                    Icon("search", size: 18, color: T.ink3)
                    TextField("Workspaces, repos, messages", text: $query)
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
                    Text("Search workspaces, repos and messages.")
                        .font(.sans(15)).foregroundStyle(T.ink2).padding(.top, 24).frame(maxWidth: .infinity)
                } else if workspaces.isEmpty && repos.isEmpty && messageHits.isEmpty {
                    EmptyState(icon: "search", title: "Nothing matches “\(query)”", detail: "Try a workspace, repo or words from a message.")
                } else {
                    if !workspaces.isEmpty {
                        SectionLabel(text: "Workspaces")
                        Card {
                            ForEach(Array(workspaces.enumerated()), id: \.element.ref) { i, ws in
                                if i > 0 { Hairline() }
                                Button {
                                    dismiss()
                                    nav.show(.workspace(ws.ref))
                                } label: {
                                    Row(icon: ws.hasGithubRepo ? "github" : "folder", title: ws.name,
                                        detail: store.multiMac ? "\(store.machineLabel(ws.machine)) · \(ws.folder.abbreviatingHome)" : ws.folder.abbreviatingHome,
                                        detailLines: nil, titleLines: nil) { Chevron() }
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
                                    if item.workspace.isMultiRepo { nav.initialRepos[item.workspace.ref] = item.repo }
                                    nav.show(.workspace(item.workspace.ref))
                                } label: {
                                    Row(icon: "github", title: item.repo,
                                        detail: store.multiMac ? "\(item.workspace.name) · \(store.machineLabel(item.workspace.machine))" : item.workspace.name,
                                        detailLines: nil, titleLines: nil) { Chevron() }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    if !messageHits.isEmpty {
                        SectionLabel(text: "Messages")
                        Card {
                            ForEach(Array(messageHits.enumerated()), id: \.element.id) { i, hit in
                                if i > 0 { Hairline() }
                                Button { open(hit) } label: { MessageHitRow(hit: hit) }
                                    .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .task(id: typed) {
                guard typed.count >= 2 else { return }
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled else { return }
                store.searchInbox(typed)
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

private struct MessageHitRow: View {
    @Environment(AppStore.self) private var store
    let hit: InboxSearchHit

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            if let agent = store.inbox.threads[hit.threadRef]?.agent {
                AgentAvatar(provider: agent, size: 28)
            } else {
                Icon("chat-bubble", size: 20, color: T.ink2).frame(width: 28, height: 28)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(hit.title).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(hit.snippet).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Text(hit.at.inboxStamp).font(.sans(12, relativeTo: .caption)).foregroundStyle(T.ink3)
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
        .contentShape(Rectangle())
    }
}
