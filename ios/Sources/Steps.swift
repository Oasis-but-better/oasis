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
            if let open { Icon("nav-arrow-right", size: 13, color: T.ink3).rotationEffect(.degrees(open ? 90 : 0)) }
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
