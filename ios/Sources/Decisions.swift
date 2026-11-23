import SwiftUI

/// What the agent recorded as decided in a workspace. It reads each one before it plans, so only
/// you change them: Retire stops the agent applying one, Restore brings it back. The history stays.
struct DecisionsView: View {
    @Environment(AppStore.self) private var store
    let id: String
    @State private var showRetired = false

    var body: some View {
        let all = store.workspace(id)?.decisions ?? []
        let active = all.filter { !$0.retired }
        let retired = all.filter(\.retired)
        Page(spacing: 16) {
            if all.isEmpty {
                EmptyState(icon: "check-circle", title: "No decisions yet",
                           detail: "When you settle something in the chat, the agent records it here and keeps to it.")
            } else {
                if active.isEmpty {
                    Card(padding: 16) { Text("Nothing is active. Restore one below.").font(.sans(15)).foregroundStyle(T.ink2) }
                }
                ForEach(active.reversed()) { DecisionCard(workspace: id, decision: $0) }
                if !retired.isEmpty {
                    SectionLabel(text: "Retired (\(retired.count))", actionTitle: showRetired ? "Hide" : "Show") { withAnimation(.snappy) { showRetired.toggle() } }
                    if showRetired { ForEach(retired.reversed()) { DecisionCard(workspace: id, decision: $0) } }
                }
            }
        }
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: "Decisions", subtitle: store.workspace(id)?.name ?? "")
        } trailing: { HeaderSpacer() }
    }
}

private struct DecisionCard: View {
    @Environment(AppStore.self) private var store
    let workspace: String
    let decision: Decision
    @State private var showSource = false

    var body: some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    Text(decision.title).font(.sans(16, .semibold, relativeTo: .body)).foregroundStyle(decision.retired ? T.ink2 : T.ink)
                    Spacer(minLength: 8)
                    Text(decision.retired ? "Retired" : "Active").font(.sans(12, .semibold, relativeTo: .caption)).foregroundStyle(decision.retired ? T.ink3 : T.success)
                }
                if let date = decision.date {
                    Text(date.formatted(.dateTime.day().month(.abbreviated).year().hour().minute())).font(.mono(12)).foregroundStyle(T.ink3)
                }
                Text(decision.decision).font(.sans(15, relativeTo: .callout)).foregroundStyle(T.ink)
                if !decision.why.isEmpty { labeled("Why", decision.why) }
                if !decision.rejected.isEmpty {
                    labeled("Rejected", decision.rejected.map { "• " + $0 }.joined(separator: "\n"))
                }
                if let note = decision.note, !note.isEmpty { labeled("Your note", note) }
                if let source = decision.source {
                    Button { withAnimation(.snappy) { showSource.toggle() } } label: {
                        HStack(spacing: 6) {
                            Text("Source").font(.sans(13, .semibold, relativeTo: .footnote))
                            Icon(showSource ? "nav-arrow-up" : "nav-arrow-down", size: 12, color: T.accent)
                        }.foregroundStyle(T.accent)
                    }.buttonStyle(.plain)
                    if showSource {
                        Text("\u{201C}\(source)\u{201D}").font(.sans(14, relativeTo: .footnote)).foregroundStyle(T.ink2)
                            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                            .background(T.well, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
                Button(decision.retired ? "Restore" : "Retire") { store.setDecision(workspace, decision.id, retired: !decision.retired) }
                    .font(.sans(14, .semibold, relativeTo: .subheadline))
                    .foregroundStyle(decision.retired ? T.accent : T.danger)
                    .buttonStyle(.plain)
            }
        }
    }

    private func labeled(_ label: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.sans(12, .semibold, relativeTo: .caption)).foregroundStyle(T.ink3)
            Text(text).font(.sans(14, relativeTo: .footnote)).foregroundStyle(T.ink2)
        }
    }
}
