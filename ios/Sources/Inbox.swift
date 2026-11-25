import SwiftUI

struct InboxView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @State private var filter: InboxKind?

    var body: some View {
        let items = store.inbox.filter { filter == nil || $0.kind == filter }
        List {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    Chip(title: "All", count: store.inbox.count, on: filter == nil) { filter = nil }
                    ForEach(InboxKind.allCases, id: \.self) { kind in
                        Chip(title: kind.rawValue, count: store.inbox.filter { $0.kind == kind }.count, on: filter == kind) {
                            filter = filter == kind ? nil : kind
                        }
                    }
                }
                .padding(.horizontal, 16)
            }
            .scrollIndicators(.hidden)
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 8, trailing: 0))
            .plainRow()

            if items.isEmpty {
                EmptyState(icon: "check-circle", title: "All clear",
                           detail: filter == nil ? "Questions, ready PRs and stuck workers land here." : "Nothing in \(filter!.rawValue.lowercased()) right now.")
                    .plainRow()
            } else {
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: 0) {
                        InboxLink(item: item) { InboxRow(item: item) }
                        actions(for: item)
                    }
                    .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                    .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
                    .plainRow()
                    .swipeActions(edge: .trailing) {
                        Button { withAnimation { _ = store.dismissedInbox.insert(item.id) } } label: { Text("Done") }
                            .tint(T.success)
                    }
                    .swipeActions(edge: .leading) {
                        Button { store.flash("Snoozed for an hour"); withAnimation { _ = store.dismissedInbox.insert(item.id) } } label: { Text("Snooze") }
                            .tint(T.warning)
                    }
                }
            }

            if filter == nil {
                Text("Earlier").font(.sans(13, .semibold)).foregroundStyle(T.ink2)
                    .listRowInsets(EdgeInsets(top: 22, leading: 20, bottom: 4, trailing: 16))
                    .plainRow()
                ForEach(store.history) { item in
                    InboxLink(item: item) { InboxRow(item: item).opacity(0.8) }
                        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                        .plainRow()
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(T.canvas)
        .refreshable { await store.refreshLive() }
        .animation(.snappy, value: items.map(\.id))
        .floatingHeader {
            MenuButton()
        } center: {
            HeaderTitle(title: "Inbox")
        } trailing: {
            CircleMenu(icon: "more-horiz", label: "Inbox actions", items: [
                MenuItem(title: "Mark all done", icon: "check-circle") { withAnimation { store.inbox.forEach { store.dismissedInbox.insert($0.id) } } },
                MenuItem(title: "Restore cleared", icon: "refresh-double") { withAnimation { store.dismissedInbox = [] } },
            ])
        }
    }

    /// Inline quick actions so common replies need no extra screen.
    @ViewBuilder private func actions(for item: InboxItem) -> some View {
        switch item.kind {
        case .review:
            if case .pr(let n) = item.route {
                quick {
                    // A conflict needs the review page's fix, so Merge opens it instead.
                    Button("Merge") { if store.mergeConflict { push(.pr(n)) } else { store.merge(n) } }.buttonStyle(.oasis(.primary, compact: true)).needsMac("Merge")
                    Button("Review") { push(.pr(n)) }.buttonStyle(.oasis(.secondary, compact: true))
                }
            }
        case .stuck:
            if case .task(let id) = item.route {
                quick {
                    Button("Retry") { store.retry(id) }.buttonStyle(.oasis(.primary, compact: true)).needsMac("Retry")
                    Button("Stop") { store.stop(id) }.buttonStyle(.oasis(.secondary, compact: true)).needsMac("Stop")
                }
            }
        case .question:
            if case .task(let id) = item.route, let t = store.task(id), let r = t.request {
                quick {
                    Button("Allow once") { store.approve(task: id, request: r.id) }.buttonStyle(.oasis(.primary, compact: true))
                        .disabled(!r.scopes.contains("once"))
                    Button("Deny") { store.deny(task: id, request: r.id) }.buttonStyle(.oasis(.destructive, compact: true))
                    Button("Open") { push(.task(id)) }.buttonStyle(.oasis(.secondary, compact: true))
                }
            }
        case .system:
            EmptyView()
        }
    }

    private func quick<C: View>(@ViewBuilder _ content: () -> C) -> some View {
        HStack(spacing: 8) { content(); Spacer() }
            .padding(.leading, 64).padding(.trailing, 14).padding(.bottom, 14).padding(.top, -4)
    }
}

extension View {
    func plainRow() -> some View {
        listRowBackground(Color.clear).listRowSeparator(.hidden)
    }
}
