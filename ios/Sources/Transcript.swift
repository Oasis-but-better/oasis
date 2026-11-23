import SwiftUI

/// One worker's Claude Code session, read back from the session log the daemon tails on the Mac.
/// Rendered from the task's activity: the brief, the worker's own words, folded tool steps with their output,
/// and notes sent to it (by you or the lead). Nothing is invented: a step shows only what the log holds.
struct TranscriptView: View {
    @Environment(AppStore.self) private var store
    let taskID: Int
    @State private var briefOpen = false

    var body: some View {
        if let t = store.task(taskID) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        Icon(t.provider.icon, size: 14, color: T.ink3)
                        Text("\(t.provider.title) · \(t.branch.isEmpty ? "no branch yet" : t.branch)").font(.mono(11)).foregroundStyle(T.ink3)
                        Spacer()
                        if live(t) {
                            HStack(spacing: 5) { StatusDot(color: T.accent); Text("Live").font(.sans(12, .semibold)).foregroundStyle(T.accent) }
                        }
                    }
                    ForEach(entries(t)) { e in row(e) }
                    if live(t) {
                        HStack(spacing: 10) { ProgressView().controlSize(.small); Text(t.thinking ? "Thinking" : store.statusText(t)).font(.sans(14)).foregroundStyle(T.ink2) }
                    }
                }
                .padding(.horizontal, 20).padding(.vertical, 12)
            }
            .background(T.canvas)
            // Live mode asks the Mac for the whole worker session; the reply arrives as a `transcript` state frame.
            .task { store.live?.read("task.transcript", .obj(["task": .num(taskID)]), machine: store.machine(of: t.workspace)) }
            .floatingHeader { BackButton() } center: { HeaderTitle(title: "Transcript", subtitle: "Task \(taskID) worker") } trailing: {
                CircleButton(icon: "copy", label: "Copy branch") { UIPasteboard.general.string = t.branch; store.flash("Branch copied") }
            }
        } else {
            EmptyState(icon: "message-text", title: "Not found", detail: "This task was removed.")
                .floatingHeader { BackButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    // MARK: Entries

    private struct Entry: Identifiable {
        enum Kind { case brief(String, [String]), note(String), handoff(Activity), divider(String), text(String), thought(Activity), tool(Activity) }
        let id = UUID()
        var kind: Kind
    }

    private func entries(_ t: WorkerTask) -> [Entry] {
        var out = [Entry(kind: .brief(t.title, t.criteria.map(\.text) + (t.checkCommand.isEmpty ? [] : ["Check: \(t.checkCommand)"])))]
        for a in t.activity {
            if a.title.hasPrefix("Handoff: ") { out.append(Entry(kind: .handoff(a))); continue }
            if a.title.hasPrefix("Your note: ") { out.append(Entry(kind: .note(String(a.title.dropFirst("Your note: ".count))))); continue }
            if a.prose { out.append(Entry(kind: .text(a.output ?? a.title))); continue }
            if a.divider {
                // Back-to-back phase rows (a summary line, then the phase) keep only the last.
                if case .divider = out.last?.kind { out.removeLast() }
                out.append(Entry(kind: .divider(a.title))); continue
            }
            if a.icon == "brain" { out.append(Entry(kind: .thought(a))); continue }
            out.append(Entry(kind: .tool(a)))
        }
        return out
    }

    @ViewBuilder private func row(_ e: Entry) -> some View {
        switch e.kind {
        case .brief(let title, let lines):
            // Long briefs (a dozen criteria) open on the first few; the rest is one tap away.
            let shown = briefOpen ? lines : Array(lines.prefix(3))
            VStack(alignment: .leading, spacing: 6) {
                Text("Brief from the agent").font(.sans(12, .semibold)).foregroundStyle(T.ink3)
                Text(title).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                ForEach(shown, id: \.self) { l in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("•").font(.sans(14)).foregroundStyle(T.ink3)
                        Text(LocalizedStringKey(l)).font(.sans(14)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
                    }
                }
                if lines.count > 3 {
                    Button(briefOpen ? "Show less" : "Show all \(lines.count)") { withAnimation(.snappy) { briefOpen.toggle() } }
                        .font(.sans(14, .semibold)).foregroundStyle(T.accent).padding(.top, 2)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.well, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        case .note(let text):
            VStack(alignment: .leading, spacing: 4) {
                Text("Note to the worker").font(.sans(12, .semibold)).foregroundStyle(T.ink3)
                Text(text).font(.sans(15)).foregroundStyle(T.ink)
            }
            .padding(.horizontal, 15).padding(.vertical, 11)
            .background(T.well, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .frame(maxWidth: 300, alignment: .trailing)
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .handoff(let a):
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Rectangle().fill(T.hairline).frame(height: 0.5)
                    Text(a.title.replacingOccurrences(of: "Handoff: ", with: "New session · ")).font(.mono(11)).foregroundStyle(T.ink3).fixedSize()
                    Rectangle().fill(T.hairline).frame(height: 0.5)
                }
                if let out = a.output { CodeBlock(text: out) }
            }
            .padding(.vertical, 4)
        case .divider(let title):
            HStack(spacing: 10) {
                Text(title).font(.sans(12, .semibold)).foregroundStyle(T.ink3).textCase(.uppercase).lineLimit(1)
                Rectangle().fill(T.hairline).frame(height: 0.5)
            }
            .padding(.top, 6)
        case .text(let text):
            Markdown(text: text).textSelection(.enabled)
        case .thought(let a):
            ThoughtRow(title: a.title, text: a.output)
        case .tool(let a):
            StepRow(icon: a.icon, title: a.title, output: a.output, failed: a.isError)
        }
    }


    private func live(_ t: WorkerTask) -> Bool {
        switch t.status { case .running, .retrying, .changesRequested, .queued: true; default: false }
    }
}
