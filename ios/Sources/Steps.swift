import SwiftUI

// What an agent did, one line per step, shared by the lead chat and the worker transcript.
// A step reads as a verb in sans and its target in mono ("Ran `gh pr view 8`"); it opens to its output.
// A failed step keeps its colours and gets a small "Failed" tag, so a red line never drowns the rest.

/// The verbs a step title can start with; the rest of the title is its target.
private let stepVerbs = ["Ran", "Read", "Edited", "Searched the web", "Searched", "Fetched", "Listed", "Explored", "Wrote"]

/// Splits "Ran git status" into ("Ran", "git status"). A title with no known verb is all verb.
func splitStep(_ title: String) -> (verb: String, target: String) {
    // A folded group ("Ran 10 commands", "Explored 4 files") is a sentence, not a target.
    if title.range(of: #"^\w+ \d+ (commands|files|items|times)"#, options: .regularExpression) != nil { return (title, "") }
    for v in stepVerbs where title.hasPrefix(v + " ") { return (v, String(title.dropFirst(v.count + 1))) }
    return (title, "")
}

/// One step's head line, as in the Claude app: icon, verb, target on one line, then a small chevron right after the
/// text. `open` is nil when there is nothing to open. `strong` draws the line in ink, for the lead's own actions.
struct StepLine: View {
    let icon: String
    let verb: String
    let target: String
    var failed = false
    var open: Bool? = nil
    var strong = false

    var body: some View {
        let color = strong ? T.ink : T.ink2
        HStack(spacing: 10) {
            Icon(icon, size: 17, color: T.ink3)
            (Text(verb).font(.sans(16)).foregroundColor(color)
             + Text(target.isEmpty ? "" : " " + target).font(.mono(14)).foregroundColor(color))
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(1)
            // Centred on the text's lowercase letters, not its line box, which sits higher.
            if let open { Icon("nav-arrow-right", size: 13, color: T.ink3).rotationEffect(.degrees(open ? 90 : 0)).offset(y: 1.5) }
            Spacer(minLength: 0)
            if failed { Tag(text: "Failed", color: T.danger).fixedSize() }
        }
        .frame(minHeight: 28)
        .contentShape(Rectangle())
    }
}

/// A step that opens to its output: a command's result, a file's lines.
struct StepRow: View {
    let icon: String
    let title: String
    var output: String? = nil
    var failed = false
    @State private var open = false

    var body: some View {
        let s = splitStep(title)
        VStack(alignment: .leading, spacing: 6) {
            Button { if output != nil { withAnimation(.snappy) { open.toggle() } } } label: {
                StepLine(icon: icon, verb: s.verb, target: s.target, failed: failed, open: output == nil ? nil : open)
            }
            .buttonStyle(.plain)
            if open, let output { CodeBlock(text: output, isError: failed).transition(.opacity) }
        }
    }
}

/// The model's reasoning, once it ends: "Thought process", collapsed; opens to the whole text.
struct ThoughtRow: View {
    var title = "Thought process"
    let text: String?
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { if text != nil { withAnimation(.snappy) { open.toggle() } } } label: {
                StepLine(icon: "brain", verb: title, target: "", open: text == nil ? nil : open)
            }
            .buttonStyle(.plain)
            if open, let text {
                Markdown(text: text, size: 15, color: T.ink2)
                    .padding(.leading, 27)
                    .transition(.opacity)
            }
        }
    }
}

/// The lead's back-to-back read-only calls. One call shows as its own step; several fold into a summary
/// ("Ran 3 commands · read task 1") that opens to each call with the head of its result.
struct ToolsRow: View {
    @Environment(AppStore.self) private var store
    let raw: [ToolStep]
    @State private var open = false

    init(calls: [ToolStep]) { raw = calls }

    private var calls: [ToolStep] { raw.map { var c = $0; c.target = ChatText.prRefs(c.target, store.prLabel); return c } }

    var body: some View {
        if calls.count == 1, let c = calls.first {
            StepRow(icon: Self.icon(c.verb), title: "\(c.verb) \(c.target)", output: c.result, failed: c.failed)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Button { withAnimation(.snappy) { open.toggle() } } label: {
                    StepLine(icon: "tools", verb: Self.summary(calls), target: "", failed: calls.contains(where: \.failed), open: open)
                }
                .buttonStyle(.plain)
                if open {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(calls.enumerated()), id: \.offset) { _, c in
                            StepRow(icon: Self.icon(c.verb), title: "\(c.verb) \(c.target)", output: c.result, failed: c.failed)
                        }
                    }
                    .padding(.leading, 27)
                    .transition(.opacity)
                }
            }
        }
    }

    static func icon(_ verb: String) -> String {
        switch verb {
        case "Ran": "terminal"
        case "Read": "page"
        case "Searched", "Searched the web": "search"
        case "Fetched": "globe"
        case "Listed": "list"
        default: "tools"
        }
    }

    /// "Ran 3 commands · read task 1": each verb once, in order of first use.
    static func summary(_ calls: [ToolStep]) -> String {
        var order: [String] = []
        var by: [String: [ToolStep]] = [:]
        for c in calls { if by[c.verb] == nil { order.append(c.verb) }; by[c.verb, default: []].append(c) }
        let parts = order.map { verb -> String in
            let list = by[verb] ?? []
            let n = list.count
            if n == 1 { let t = list[0].target; return "\(verb) \(t.count > 28 ? String(t.prefix(28)) + "…" : t)" }
            switch verb {
            case "Ran": return "Ran \(n) commands"
            case "Searched": return "Searched \(n) times"
            case "Read": return list.allSatisfy { $0.target.contains(".") } ? "Read \(n) files" : "Read \(n) items"
            default: return "\(verb) \(n) times"
            }
        }
        // Later parts continue the sentence: "Ran 3 commands · read task 1".
        return parts.enumerated().map { i, p in i == 0 ? p : p.prefix(1).lowercased() + p.dropFirst() }.joined(separator: " · ")
    }
}

// MARK: - Folded work

/// A worker's steps after folding: a long run of thoughts and tool calls becomes one group, as the Claude app does,
/// so prose, notes, checks and restarts stand out between them.
enum WorkItem: Identifiable {
    case single(Activity)
    case group([Activity])

    var id: UUID {
        switch self { case .single(let a): a.id; case .group(let g): g[0].id }
    }

    /// A thought or a tool call: what folds. Prose, notes, phase lines, checks, PR steps and errors stay single.
    static func foldable(_ a: Activity) -> Bool {
        !a.prose && !a.divider && !a.title.hasPrefix("Your note: ") && !a.title.hasPrefix("Handoff: ")
            && ["brain", "terminal", "page", "search", "edit-pencil", "globe", "tools"].contains(a.icon)
    }

    /// Runs of at least `min` foldable steps become one group.
    static func fold(_ acts: [Activity], min: Int = 3) -> [WorkItem] {
        var out: [WorkItem] = [], run: [Activity] = []
        func flush() {
            if run.count >= min { out.append(.group(run)) } else { out += run.map { .single($0) } }
            run = []
        }
        for a in acts {
            if foldable(a) { run.append(a) } else { flush(); out.append(.single(a)) }
        }
        flush()
        return out
    }

    /// "Ran 14 commands · explored 9 files · 6 thoughts". A folded step ("Ran 5 commands") counts as 5.
    static func summary(_ g: [Activity]) -> String {
        func n(_ a: Activity) -> Int {
            a.title.range(of: #"^\w+ (\d+) (commands|files)"#, options: .regularExpression)
                .flatMap { Int(a.title[$0].split(separator: " ")[1]) } ?? 1
        }
        var counts: [(String, Int)] = [("commands", 0), ("files", 0), ("edits", 0), ("thoughts", 0), ("other", 0)]
        for a in g {
            let k: Int = switch a.icon { case "terminal": 0; case "page", "search": 1; case "edit-pencil": 2; case "brain": 3; default: 4 }
            counts[k].1 += n(a)
        }
        let words: [String] = counts.compactMap { key, c in
            guard c > 0 else { return nil }
            switch key {
            case "commands": return c == 1 ? "ran 1 command" : "ran \(c) commands"
            case "files": return c == 1 ? "explored 1 file" : "explored \(c) files"
            case "edits": return c == 1 ? "edited 1 file" : "edited \(c) files"
            case "thoughts": return c == 1 ? "1 thought" : "\(c) thoughts"
            default: return c == 1 ? "1 other step" : "\(c) other steps"
            }
        }
        let s = words.joined(separator: " · ")
        return s.prefix(1).uppercased() + s.dropFirst()
    }

    /// Failed calls in a group, counting each failure inside a folded step ("Ran 5 commands · 2 failed").
    static func failures(_ g: [Activity]) -> Int {
        g.reduce(0) { sum, a in
            guard a.isError else { return sum }
            let inner = a.title.range(of: #"(\d+) failed$"#, options: .regularExpression).flatMap { Int(a.title[$0].split(separator: " ")[0]) }
            return sum + (inner ?? 1)
        }
    }
}

/// A folded run of steps: one summary line that opens to every step. Closed, it names the last step,
/// so a long run still says where the worker got to.
struct WorkGroupRow: View {
    let steps: [Activity]
    @State private var open: Bool

    init(steps: [Activity], open: Bool = false) {
        self.steps = steps
        _open = State(initialValue: open)
    }

    var body: some View {
        let failed = WorkItem.failures(steps)
        VStack(alignment: .leading, spacing: 6) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                VStack(alignment: .leading, spacing: 2) {
                    StepLine(icon: "tools", verb: WorkItem.summary(steps) + (failed > 0 ? " · \(failed) failed" : ""), target: "", failed: failed > 0, open: open)
                    if !open, let last = steps.last {
                        Text(last.icon == "brain" ? "Last: thinking" : "Last: \(last.title)")
                            .font(.mono(12)).foregroundStyle(T.ink3).lineLimit(1).truncationMode(.middle)
                            .padding(.leading, 27)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(steps) { a in
                        if a.icon == "brain" { ThoughtRow(title: a.title, text: a.output) }
                        else { StepRow(icon: a.icon, title: a.title, output: a.output, failed: a.isError) }
                    }
                }
                .padding(.leading, 27)
                .transition(.opacity)
            }
        }
    }
}

// MARK: - Worker status

/// Whether a worker is doing something right now, read from its status and the time of its last log line.
enum WorkerPulse: Equatable {
    case working
    /// Running, but nothing logged for this many seconds: a long command, or a stalled worker.
    case quiet(TimeInterval)
    case queued, waiting
    case stopped(String)
    case finished(String)

    /// No log line for this long while running reads as quiet.
    static let quietAfter: TimeInterval = 180

    static func of(_ t: WorkerTask, now: Date) -> WorkerPulse {
        switch t.status {
        case .running, .retrying, .changesRequested:
            if let last = t.lastActive, now.timeIntervalSince(last) > quietAfter { return .quiet(now.timeIntervalSince(last)) }
            return .working
        case .queued: return .queued
        case .waiting: return .waiting
        case .waitingLimit(let at): return .stopped(TaskStatus.limitText(at) + ". It restarts on its own.")
        case .stopped: return .stopped("Stopped. The branch is kept; a note or a retry starts it again.")
        case .stuck(let reason): return .stopped(reason)
        case .prReady: return .finished("Finished. The PR is ready for review.")
        case .merged: return .finished("Done. The PR is merged.")
        }
    }

    /// "now", "40 s ago", "4 min ago", "2 h ago".
    static func ago(_ d: TimeInterval) -> String {
        if d < 10 { return "now" }
        if d < 60 { return "\(Int(d)) s ago" }
        if d < 3600 { return "\(Int(d / 60)) min ago" }
        return "\(Int(d / 3600)) h ago"
    }

    /// "Run 3 · resumed 2 times · started 04:45", or nil for a first run.
    static func runLine(_ t: WorkerTask) -> String? {
        guard t.sessions > 1 else { return nil }
        let resumed = t.sessions - 1
        var parts = ["Run \(t.sessions)", resumed == 1 ? "resumed once" : "resumed \(resumed) times"]
        if let s = t.sessionStart { parts.append("started " + s.formatted(date: .omitted, time: .shortened)) }
        return parts.joined(separator: " · ")
    }
}

/// The task page's live line: working (with dots), quiet for N minutes, queued, stopped or finished,
/// plus the last step, its age, and how many times the worker was resumed.
struct WorkerStatusCard: View {
    @Environment(AppStore.self) private var store
    let task: WorkerTask

    var body: some View {
        TimelineView(.periodic(from: .now, by: 5)) { ctx in
            let pulse = WorkerPulse.of(task, now: ctx.date)
            let last = task.activity.last(where: { !$0.divider })
            let age = task.lastActive.map { WorkerPulse.ago(ctx.date.timeIntervalSince($0)) }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 10) {
                    switch pulse {
                    case .working: TypingDots()
                    case .quiet: StatusDot(color: T.warning)
                    case .queued, .waiting: StatusDot(color: T.warning)
                    case .stopped: StatusDot(color: T.ink3)
                    case .finished: StatusDot(color: T.success)
                    }
                    Text(headline(pulse)).font(.sans(16, .semibold)).foregroundStyle(color(pulse))
                    Spacer(minLength: 0)
                }
                Text(detail(pulse, last: last, age: age)).font(.sans(14)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
                if let run = WorkerPulse.runLine(task) {
                    Text(run).font(.mono(12)).foregroundStyle(T.ink3)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.well, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .accessibilityElement(children: .combine)
        }
    }

    private func headline(_ p: WorkerPulse) -> String {
        switch p {
        case .working: task.thinking ? "Working · thinking" : "Working · \(store.statusText(task))"
        case .quiet(let d): "No activity for \(Int(d / 60)) min"
        case .queued: store.statusText(task)
        case .waiting: "Waiting for you"
        case .stopped: "Not running"
        case .finished: "Finished"
        }
    }

    private func color(_ p: WorkerPulse) -> Color {
        switch p {
        case .working: T.accent
        case .quiet, .queued, .waiting: T.warning
        case .stopped: T.ink
        case .finished: T.success
        }
    }

    private func detail(_ p: WorkerPulse, last: Activity?, age: String?) -> String {
        let step = last.map { $0.icon == "brain" ? "thinking" : $0.title }
        let lastLine = [step.map { "Last step: \($0)" }, age].compactMap { $0 }.joined(separator: " · ")
        switch p {
        case .working: return lastLine.isEmpty ? "Starting up" : lastLine
        case .quiet: return [lastLine, "It may be on a long command, or stalled. Message it or stop it."].filter { !$0.isEmpty }.joined(separator: ". ")
        case .queued: return "Starts when a worker slot frees up."
        case .waiting: return "Blocked on a command you need to allow."
        case .stopped(let why): return [why, age.map { "Last log line \($0)" }].compactMap { $0 }.joined(separator: " ")
        case .finished(let what): return what
        }
    }
}
