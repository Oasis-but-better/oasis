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
                    }
                    WorkerStatusCard(task: t)
                    let all = entries(t)
                    ForEach(all) { e in row(e, last: e.id == all.last?.id && live(t)) }
                    if live(t) {
                        TimelineView(.periodic(from: .now, by: 5)) { ctx in
                            if case .quiet(let d) = WorkerPulse.of(t, now: ctx.date) {
                                HStack(spacing: 10) { StatusDot(color: T.warning); Text("No activity for \(Int(d / 60)) min").font(.sans(16)).foregroundStyle(T.warning) }
                            } else {
                                WorkingLine(text: t.thinking ? "Thinking" : store.statusText(t))
                            }
                        }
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
        enum Kind { case brief(String, [String]), note(String, steered: Bool), notice(String), handoff(Activity), divider(String), text(String), thought(Activity), tool(Activity), work([Activity]) }
        let id = UUID()
        var kind: Kind
    }

    private func entries(_ t: WorkerTask) -> [Entry] {
        var out = [Entry(kind: .brief(t.title, t.criteria.map(\.text) + (t.checkCommand.isEmpty ? [] : ["Check: \(t.checkCommand)"])))]
        for a in t.activity {
            if a.title.hasPrefix("Handoff: ") { out.append(Entry(kind: .handoff(a))); continue }
            if a.notice { out.append(Entry(kind: .notice(a.title))); continue }
            if a.title.hasPrefix("Your note: ") { out.append(Entry(kind: .note(String(a.title.dropFirst("Your note: ".count)), steered: a.steered))); continue }
            if a.prose { out.append(Entry(kind: .text(a.output ?? a.title))); continue }
            if a.divider {
                // Back-to-back phase rows (a summary line, then the phase) keep only the last.
                // A run marker ("Worker resumed") is never dropped: it is how a restart shows.
                if case .divider(let prev) = out.last?.kind, prev != "Worker resumed", prev != "Worker started" { out.removeLast() }
                out.append(Entry(kind: .divider(a.title))); continue
            }
            if a.icon == "brain" { out.append(Entry(kind: .thought(a))); continue }
            out.append(Entry(kind: .tool(a)))
        }
        // Three or more back-to-back thoughts and tool calls fold into one group, so the worker's words stand out.
        var folded: [Entry] = [], run: [Activity] = []
        func flush() {
            if run.count >= 3 { folded.append(Entry(kind: .work(run))) }
            else { folded += run.map { Entry(kind: $0.icon == "brain" ? .thought($0) : .tool($0)) } }
            run = []
        }
        for e in out {
            switch e.kind {
            case .thought(let a), .tool(let a): run.append(a)
            default: flush(); folded.append(e)
            }
        }
        flush()
        return folded
    }

    @ViewBuilder private func row(_ e: Entry, last: Bool) -> some View {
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
                        Text(LocalizedStringKey(l.withoutListMarker)).font(.sans(14)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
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
        case .notice(let title):
            Text(title).font(.sans(12, .semibold)).foregroundStyle(T.ink3).textCase(.uppercase)
                .frame(maxWidth: .infinity).padding(.vertical, 2)
        case .note(let text, let steered):
            VStack(alignment: .leading, spacing: 4) {
                Text(steered ? "Note to the worker · sent while running" : "Note to the worker").font(.sans(12, .semibold)).foregroundStyle(T.ink3)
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
            let restart = title == "Worker resumed" || title == "Worker started"
            HStack(spacing: 10) {
                if restart { Icon("refresh-double", size: 14, color: T.accent) }
                Text(title).font(.sans(12, .semibold)).foregroundStyle(restart ? T.accent : T.ink3).textCase(.uppercase).lineLimit(1)
                Rectangle().fill(T.hairline).frame(height: 0.5)
            }
            .padding(.top, 6)
        case .text(let text):
            Markdown(text: text).textSelection(.enabled)
        case .thought(let a):
            ThoughtRow(title: a.title, text: a.output)
        case .tool(let a):
            StepRow(icon: a.icon, title: a.title, output: a.output, failed: a.isError)
        case .work(let steps):
            // The live tail stays open so the newest steps show as they land.
            WorkGroupRow(steps: steps, open: last)
        }
    }


    private func live(_ t: WorkerTask) -> Bool {
        switch t.status { case .running, .retrying, .changesRequested, .queued: true; default: false }
    }
}
