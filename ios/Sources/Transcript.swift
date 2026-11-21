import SwiftUI

/// One worker's Claude Code session, read back from the session log the daemon tails on the Mac.
/// The stub derives it from the task's activity; the real one renders the session's JSONL
/// events: the brief, assistant text, tool calls with their results, and your notes.
struct TranscriptView: View {
    @Environment(AppStore.self) private var store
    let taskID: Int
    @State private var open: Set<UUID> = []

    var body: some View {
        if let t = store.task(taskID) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 8) {
                        Icon(t.provider.icon, size: 14, color: T.ink3)
                        Text("\(t.provider.title) · session \(sessionID(t)) · turn \(turn(t))").font(.mono(11)).foregroundStyle(T.ink3)
                        Spacer()
                        if live(t) {
                            HStack(spacing: 5) { StatusDot(color: T.accent); Text("Live").font(.sans(12, .semibold)).foregroundStyle(T.accent) }
                        }
                    }
                    ForEach(entries(t)) { e in row(e) }
                    if live(t) {
                        HStack(spacing: 10) { ProgressView().controlSize(.small); Text(store.statusText(t)).font(.sans(14)).foregroundStyle(T.ink2) }
                    }
                }
                .padding(.horizontal, 20).padding(.vertical, 12)
            }
            .background(T.canvas)
            // Live mode asks the Mac for the whole worker session; the reply arrives as a `transcript` state frame.
            .task { store.live?.read("task.transcript", .obj(["task": .num(taskID)]), machine: store.machine(of: t.workspace)) }
            .floatingHeader { BackButton() } center: { HeaderTitle(title: "Transcript", subtitle: "Task \(taskID) worker") } trailing: {
                CircleButton(icon: "copy", label: "Copy session id") { UIPasteboard.general.string = sessionID(t); store.flash("Session id copied") }
            }
        } else {
            EmptyState(icon: "message-text", title: "Not found", detail: "This task was removed.")
                .floatingHeader { BackButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    // MARK: Entries

    private struct Entry: Identifiable {
        enum Kind { case brief(String, [String]), note(String), handoff(Activity), text(String), tool(Activity) }
        let id = UUID()
        var kind: Kind
    }

    private func entries(_ t: WorkerTask) -> [Entry] {
        var out = [Entry(kind: .brief(t.title, t.criteria.map(\.text) + ["Check: \(t.checkCommand)"]))]
        var phase: Phase?
        for a in t.activity {
            if a.title.hasPrefix("Handoff: ") {
                out.append(Entry(kind: .handoff(a)))
                phase = nil
                continue
            }
            if a.title.hasPrefix("Your note: ") {
                out.append(Entry(kind: .note(String(a.title.dropFirst("Your note: ".count)))))
                continue
            }
            if a.phase != phase {
                phase = a.phase
                out.append(Entry(kind: .text(narration(a.phase))))
            }
            out.append(Entry(kind: .tool(a)))
        }
        return out
    }

    private func narration(_ p: Phase) -> String {
        switch p {
        case .plan: "I'll read the code this touches before changing anything."
        case .build: "Making the change now."
        case .check: "Running the check from the brief."
        case .pr: "The check passes. Opening the pull request."
        }
    }

    @ViewBuilder private func row(_ e: Entry) -> some View {
        switch e.kind {
        case .brief(let title, let lines):
            VStack(alignment: .leading, spacing: 6) {
                Text("Brief from the agent").font(.sans(12, .semibold)).foregroundStyle(T.ink3)
                Text(title).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                ForEach(lines, id: \.self) { l in Text("• \(l)").font(.sans(14)).foregroundStyle(T.ink2) }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.well, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        case .note(let text):
            VStack(alignment: .leading, spacing: 4) {
                Text("You").font(.sans(12, .semibold)).foregroundStyle(T.ink3)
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
        case .text(let text):
            Text(text).font(.sans(16)).foregroundStyle(T.ink).lineSpacing(3)
        case .tool(let a):
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    guard a.output != nil else { return }
                    withAnimation(.snappy) { if open.contains(a.id) { open.remove(a.id) } else { open.insert(a.id) } }
                } label: {
                    HStack(spacing: 10) {
                        Icon(a.icon, size: 16, color: a.isError ? T.danger : T.ink3)
                        Text(a.title).font(.mono(12.5)).foregroundStyle(a.isError ? T.danger : T.ink2).multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        if a.output != nil { Icon("nav-arrow-down", size: 13, color: T.ink3).rotationEffect(.degrees(open.contains(a.id) ? 180 : 0)) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if let out = a.output, open.contains(a.id) { CodeBlock(text: out, isError: a.isError) }
            }
            .padding(.leading, 2)
        }
    }

    /// Each handoff starts a new session, so the id changes with the number of handoffs.
    private func sessionID(_ t: WorkerTask) -> String { String(format: "%04x…", (t.id * 2749 + handoffs(t) * 977) % 65536) }
    private func handoffs(_ t: WorkerTask) -> Int { t.activity.filter { $0.title.hasPrefix("Handoff:") }.count }
    /// Turns in the current session: all of them before any handoff, else the steps since the last one.
    private func turn(_ t: WorkerTask) -> Int {
        guard let last = t.activity.lastIndex(where: { $0.title.hasPrefix("Handoff:") }) else { return t.turn }
        return t.activity.count - last
    }

    private func live(_ t: WorkerTask) -> Bool {
        switch t.status { case .running, .retrying, .changesRequested, .queued: true; default: false }
    }
}
