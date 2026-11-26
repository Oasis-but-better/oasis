import Foundation

// Wire values to the model types the views already use, and session events to chat rows and
// worker steps. The rules follow docs/session-projection.md; they are expected to change once
// real recorded sessions are replayed here.

extension Provider {
    /// Worker CLI ids on the wire. The lead's pi-ai provider id (for example `deepseek`) has no case here.
    init?(wire: String?) {
        switch wire {
        case "claude-code", "claude": self = .claude
        case "codex": self = .codex
        case "antigravity": self = .antigravity
        case "kimi": self = .kimi
        default: return nil
        }
    }

    var wire: String { self == .claude ? "claude-code" : rawValue }
}

extension MergeMethod {
    var wire: String { switch self { case .squash: "squash"; case .merge: "merge"; case .rebase: "rebase" } }
    init?(wire: String?) {
        switch wire { case "squash": self = .squash; case "merge": self = .merge; case "rebase": self = .rebase; default: return nil }
    }
}

extension Pushback {
    var wire: String { rawValue.lowercased() }
    init?(wire: String?) { self.init(rawValue: (wire ?? "").capitalized) }
}

extension Phase {
    init?(wire: String?) {
        switch wire {
        case "plan": self = .plan
        case "build": self = .build
        case "check": self = .check
        case "pr": self = .pr
        default: return nil
        }
    }
    var icon: String { ["list", "edit-pencil", "check-circle", "git-pull-request"][rawValue] }
}

extension TaskStatus {
    init(wire j: JSON?) {
        switch j?["kind"]?.string {
        case "running": self = .running(Phase(wire: j?["phase"]?.string) ?? .build)
        case "retrying": self = .retrying(attempt: j?["attempt"]?.int ?? 1)
        case "stuck": self = .stuck(j?["reason"]?.string ?? "")
        case "waiting": self = .waiting(j?["command"]?.string ?? "")
        case "waitingLimit": self = .waitingLimit(j?["resume_at"]?.string.flatMap(Wire.date))
        case "prReady": self = .prReady(j?["pr"]?.int ?? 0)
        case "changesRequested": self = .changesRequested(j?["pr"]?.int ?? 0)
        case "merged": self = .merged(j?["pr"]?.int ?? 0)
        case "stopped": self = .stopped
        default: self = .queued
        }
    }
}

// MARK: - Entities

enum Mapper {
    static func task(_ j: JSON, activity: [Activity]) -> WorkerTask? {
        guard let id = j["id"]?.int else { return nil }
        return WorkerTask(
            id: id, workspace: j["workspace"]?.string ?? "", title: j["title"]?.string ?? "Task \(id)",
            branch: j["branch"]?.string ?? "", checkCommand: j["check_command"]?.string ?? "",
            status: TaskStatus(wire: j["status"]), turn: j["turn"]?.int ?? 0,
            criteria: (j["criteria"]?.array ?? []).map { Criterion(text: $0["text"]?.string ?? "", done: $0["done"]?.bool ?? false) },
            activity: activity, provider: Provider(wire: j["provider"]?.string) ?? .claude, repo: j["repo"]?.string,
            model: j["model"]?.string, permission: j["permission"]?.string, request: TaskRequest(wire: j["request"]))
    }

    /// `diffs` holds the lines `pr.diff` returned, by path; files without them keep an empty diff.
    static func pr(_ j: JSON, diffs: [String: [String]], evidence: [Evidence] = []) -> PullRequest? {
        guard let id = j["id"]?.int else { return nil }
        let files = (j["files"]?.array ?? []).map { f -> FileChange in
            let path = f["path"]?.string ?? ""
            let own = f["diff"]?.array?.compactMap(\.string)
            return FileChange(path: path, added: f["added"]?.int ?? 0, removed: f["removed"]?.int ?? 0, diff: own ?? diffs[path] ?? [])
        }
        let state: PRState = switch j["state"]?.string { case "merged": .merged; case "closed": .closed; default: .open }
        return PullRequest(
            id: id, workspace: j["workspace"]?.string ?? "", taskID: j["task"]?.int ?? 0, title: j["title"]?.string ?? "PR #\(id)",
            branch: j["branch"]?.string ?? "", summary: j["summary"]?.string ?? "", oasisCheck: j["oasis_check"]?.string ?? "",
            actions: "", files: files, state: state, touchesUI: j["touches_ui"]?.bool ?? false, evidence: evidence, number: j["number"]?.int, repo: j["repo"]?.string,
            base: j["base"]?.string, url: j["url"]?.string.flatMap(URL.init(string:)), body: j["body"]?.string,
            githubChecks: j["checks"]?.string, review: j["review"]?.string)
    }

    /// An `evidence.get` reply: the latest description's screenshots, then the Oasis checks.
    static func evidence(_ v: JSON) -> [Evidence] {
        let all = (v["items"]?.array ?? []).compactMap { i -> Evidence? in
            switch i["type"]?.string {
            case "evidence":
                let caption = i["caption"]?.string ?? i["name"]?.string ?? "Screenshot"
                guard let b64 = i["data"]?.string, let data = Data(base64Encoded: b64) else { return nil }
                return Evidence(kind: .photo(data), title: caption, caption: i["name"]?.string ?? "")
            case "check":
                let ok = i["ok"]?.bool ?? false
                return Evidence(kind: .log(command: i["command"]?.string ?? "check", output: i["output"]?.string ?? "", passed: ok),
                                title: ok ? "Check passed" : "Check failed", caption: i["summary"]?.string ?? "")
            default:
                return nil
            }
        }
        // Every screenshot, and only the latest check run.
        let photos = all.filter { if case .photo = $0.kind { true } else { false } }
        let lastCheck = all.last { if case .log = $0.kind { true } else { false } }
        return photos + (lastCheck.map { [$0] } ?? [])
    }

    /// Plan states arrive one per version. They fold into the app's `Plan` with every version.
    static func plans(_ all: [JSON], workerProvider: (String) -> Provider) -> (plans: [String: Plan], started: Set<String>) {
        var byID: [String: [JSON]] = [:]
        for p in all { if let id = p["id"]?.string { byID[id, default: []].append(p) } }
        var out: [String: Plan] = [:]
        var started: Set<String> = []
        for (id, versions) in byID {
            let sorted = versions.sorted { ($0["version"]?.int ?? 0) < ($1["version"]?.int ?? 0) }
            let ws = sorted.last?["workspace"]?.string ?? ""
            let provider = workerProvider(ws)
            let vs = sorted.map { v in
                PlanVersion(number: v["version"]?.int ?? 1, time: "", note: "", tasks: (v["tasks"]?.array ?? []).enumerated().map { i, t in
                    PlanTask(id: i + 1, title: t["title"]?.string ?? "", repo: t["repo"]?.string ?? "", goal: "",
                             criteria: (t["criteria"]?.array ?? []).compactMap(\.string), check: t["check"]?.string ?? "",
                             inScope: [], evidence: t["evidence"]?.string, context: [], provider: provider)
                })
            }
            out[id] = Plan(id: id, workspace: ws, versions: vs)
            if sorted.contains(where: { $0["started"]?.bool == true }) { started.insert(id) }
        }
        return (out, started)
    }

    /// Plan limits fold per provider. A provider with several groups (Antigravity) keeps each window's group.
    static func planLimits(_ all: [JSON]) -> [PlanLimits] {
        var out: [PlanLimits] = []
        for p in Provider.allCases {
            let rows = all.filter { Provider(wire: $0["provider"]?.string) == p }
            guard !rows.isEmpty else { continue }
            var windows: [LimitWindow] = []
            var updated = Date.distantPast
            let plan = rows.compactMap { $0["plan"]?.string }.first { !$0.isEmpty }
            for r in rows {
                let group = r["group"]?.string
                if let read = r["read_at"]?.string.flatMap(Wire.date), read > updated { updated = read }
                for w in r["windows"]?.array ?? [] {
                    let name = windowLabel(w["window"]?.string ?? "")
                    windows.append(LimitWindow(label: name, group: group,
                                               used: min(1, max(0, w["used"]?.double ?? 0)),
                                               resets: w["resets_at"]?.string.flatMap(Wire.date) ?? .now))
                }
            }
            out.append(PlanLimits(provider: p, plan: plan, windows: windows, updated: updated == .distantPast ? .now : updated))
        }
        return out
    }

    static func windowLabel(_ w: String) -> String {
        switch w {
        case "5h": "5-hour"
        case "weekly": "Weekly"
        case "30d": "30-day"
        default: w
        }
    }

    static func clock(_ d: Date?) -> String? {
        d?.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits))
    }
}

// MARK: - Agent session to chat

/// Builds one workspace's chat from its `agent:<workspace>` events, oldest first.
struct AgentProjector {
    static let maxItems = 300

    private(set) var chat: [ChatItem] = []
    private(set) var busy = false
    /// Questions of every `oasis.ask_user` call, by ask id; the open one is `workspace.pending_ask`.
    private(set) var asks: [String: [AskQuestion]] = [:]
    /// Every `oasis.request_approval` call, by approval id.
    private(set) var approvals: [String: (task: Int, command: String, reason: String)] = [:]
    /// Every `oasis.propose_memory` call, by call id.
    private(set) var memories: [String: MemoryProposal] = [:]
    /// An Oasis PR id as the chat writes it. The view swaps it for the GitHub number when it draws
    /// (`ChatText.prRefs`), since PRs may load after the log is read.
    let prLabel: (Int) -> String = { ChatText.prRef($0) }
    private var callItems: [String: UUID] = [:]
    /// Tool call id to its tools row and its index in that row.
    private var toolCalls: [String: (item: UUID, index: Int)] = [:]
    /// Why the next turn started: tasks whose `worker_report` woke the lead.
    private var reported: [Int] = []
    private var lastDay: Date?
    private var compactedTurns = 0
    /// What the agent recorded, oldest first, with each one's latest status.
    private(set) var decisions: [Decision] = []
    /// Your messages by log seq, so a decision can quote the message it came from.
    private var userTexts: [Int: String] = [:]

    mutating func apply(_ e: LogEvent) {
        let date = e.date
        switch e.type {
        case "user_message":
            let files = (e["attachments"]?.array ?? []).compactMap(\.string).map { AttachmentStash.attachment($0) }
            userTexts[e.seq] = e["text"]?.string ?? ""
            append(.user(e["text"]?.string ?? ""), date, attachments: files)
        case "assistant_text":
            append(.lead(e["text"]?.string ?? ""), date)
        case "turn_started":
            busy = true
            if !reported.isEmpty {
                let ids = reported.map(String.init).joined(separator: ", ")
                append(.status(reported.count == 1 ? "Update from task \(ids)" : "Updates from tasks \(ids)"), date)
                reported = []
            }
        case "worker_report":
            for t in e["tasks"]?.array?.compactMap(\.int) ?? [] where !reported.contains(t) { reported.append(t) }
        case "turn_ended", "turn_paused":
            busy = false
            flushThought(date)
        case "tool_call":
            toolCall(e, date)
        case "tool_result":
            toolResult(e)
        case "user_answer":
            if let ask = e["ask"]?.string, let m = memories[ask] {
                let saved = e["skipped"]?.bool != true
                let note = e["answers"]?.array?.first?["text"]?.string ?? e["text"]?.string ?? m.note
                append(.memory(saved: saved, note: saved ? note : m.note), date)
                break
            }
            let pairs = answers(e)
            if !pairs.isEmpty { append(.answers(pairs), date) }
        case "env_requested":
            let names = (e["names"]?.array ?? []).compactMap(\.string)
            if !names.isEmpty { append(.envRequest(names: names, note: e["note"]?.string ?? ""), date) }
        case "env_value_set", "env_value_removed":
            let names = (e["names"]?.array?.compactMap(\.string) ?? [e["name"]?.string].compactMap { $0 }).joined(separator: ", ")
            if !names.isEmpty { append(.status("\(e.type == "env_value_set" ? "Set" : "Removed") \(names)"), date) }
        case "user_action":
            append(.status(actionText(e)), date)
        case "error":
            if let at = e["resume_at"]?.string.flatMap(Wire.date) {
                append(.error(ErrorText.limit(resume: at, fallback: e["fallback_model"]?.string)), date)
            } else {
                append(.error(ErrorText.line(code: e["code"]?.string ?? "error", message: e["message"]?.string,
                                             resets: e["resets_at"]?.string.flatMap(Wire.date))), date)
            }
        case "thinking":
            // Held, like the CLIs: reads keep folding into one tools row, and the thinking shows as one "Thought process" row
            // just before the next thing the lead says or does (or at the end of the turn).
            let text = e["text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            thought = [thought ?? "", text].filter { !$0.isEmpty }.joined(separator: "\n\n")
        case "decision":
            guard let id = e["id"]?.string else { break }
            let title = e["title"]?.string ?? id
            let seq = e["source_seq"]?.int
            decisions.append(Decision(id: id, title: title, decision: e["decision"]?.string ?? "", why: e["why"]?.string ?? "",
                                      rejected: (e["rejected"]?.array ?? []).compactMap(\.string), date: date, sourceSeq: seq,
                                      source: seq.flatMap { userTexts[$0] }))
            append(.status("Decision recorded: \(title)"), date)
        case "decision_updated":
            guard let id = e["id"]?.string, let i = decisions.firstIndex(where: { $0.id == id }) else { break }
            decisions[i].retired = e["status"]?.string == "retired"
            decisions[i].note = e["note"]?.string
        case "compacted" where e["reason"]?.string == "prune":
            // Tier 1: old tool output was dropped. No summary, so a quiet row, not the summary card.
            let n = e["pruned_results"]?.int ?? 0
            let from = e["tokens_before"]?.int, to = e["tokens_after"]?.int
            let sizes = from.flatMap { f in to.map { " (\(Self.tokens(f)) to \(Self.tokens($0)))" } } ?? ""
            append(.status("Pruned old output of \(n) tool \(n == 1 ? "result" : "results")\(sizes)"), date)
        case "compacted":
            let turns = chat.filter { if case .user = $0.kind { return true }; return false }.count - compactedTurns
            compactedTurns += max(0, turns)
            append(.compacted(turns: max(0, turns), idleMinutes: e["idle_minutes"]?.int ?? 0, summary: e["summary"]?.string ?? ""), date)
        default:
            break // context and unknown types leave no row
        }
    }

    // MARK: Rows

    private var thought: String?

    private mutating func flushThought(_ date: Date?) {
        guard let t = thought else { return }
        thought = nil
        // Hidden thinking (a vendor that sends only a token count) has nothing to open: no row.
        guard !t.isEmpty else { return }
        append(.action(icon: "brain", title: "Thought process", detail: t), date)
    }

    private mutating func append(_ kind: ChatKind, _ date: Date?, attachments: [Attachment] = []) {
        if case .tools = kind {} else if thought != nil, case .action("brain", _, _) = kind {} else { flushThought(date) }
        if let date {
            let day = Calendar.current.startOfDay(for: date)
            if lastDay != day {
                chat.append(ChatItem(kind: .day(date)))
                lastDay = day
            }
        }
        chat.append(ChatItem(kind: kind, time: Mapper.clock(date), attachments: attachments))
        if chat.count > Self.maxItems { chat.removeFirst(chat.count - Self.maxItems) }
    }

    private mutating func toolCall(_ e: LogEvent, _ date: Date?) {
        let tool = e["tool"]?.string ?? "tool"
        let input = e["input"] ?? .null
        let call = e["call"]?.string
        func action(_ icon: String, _ title: String) {
            append(.action(icon: icon, title: title, detail: "\(tool) \(Self.compact(input))"), date)
            if let call, let last = chat.last { callItems[call] = last.id }
        }
        switch tool {
        case "oasis.ask_user":
            if let id = input["id"]?.string {
                var qs: [AskQuestion] = (input["questions"]?.array ?? []).map {
                    AskQuestion(text: $0["question"]?.string ?? "", options: ($0["options"]?.array ?? []).compactMap(\.string))
                }
                if qs.isEmpty, let q = input["question"]?.string {
                    qs = [AskQuestion(text: q, options: (input["options"]?.array ?? []).compactMap(\.string))]
                }
                asks[id] = Array(qs.prefix(3))
            }
        case "oasis.request_approval":
            if let id = input["id"]?.string {
                approvals[id] = (input["task"]?.int ?? 0, input["command"]?.string ?? "", input["reason"]?.string ?? "")
            }
        case "oasis.propose_memory":
            if let id = input["id"]?.string {
                memories[id] = MemoryProposal(id: id, note: input["note"]?.string ?? "", reason: input["reason"]?.string ?? "")
            }
        case "oasis.propose_plan":
            if let id = input["id"]?.string {
                append(.planned(id: id), date)
                if let call, let last = chat.last { callItems[call] = last.id }
            }
        case "oasis.start_worker":
            // `input.task` is the plan's task number; the global id comes back in the result ("Task 9 (plan task 1) queued…").
            append(.worker(0), date)
            if let call, let last = chat.last { callItems[call] = last.id }
        case "oasis.message_worker":
            // The detail is what the worker was told: the brief addition and any new criteria.
            let text = [input["brief_add"]?.string] + (input["criteria_add"]?.array ?? []).map { $0.string.map { "- " + $0 } }
            append(.action(icon: "message-text", title: "Messaged task \(input["task"]?.int ?? 0)", detail: text.compactMap { $0 }.joined(separator: "\n")), date)
            if let call, let last = chat.last { callItems[call] = last.id }
        case "oasis.merge_pr":
            action("git-merge", "Merged PR \(prLabel(input["pr"]?.int ?? 0))")
        case "oasis.handoff":
            let to = Provider(wire: input["to"]?.string)?.title ?? input["to"]?.string ?? "another agent"
            action("refresh-double", "Handed task \(input["task"]?.int ?? 0) to \(to)")
        case "oasis.stop_worker":
            action("xmark-circle", "Stopped task \(input["task"]?.int ?? 0)")
        case "oasis.set_check":
            let repo = (input["repo"]?.string ?? "a repo").split(separator: "/").last.map(String.init) ?? "a repo"
            append(.action(icon: "tools", title: "Set the check for \(repo)", detail: input["command"]?.string), date)
            if let call, let last = chat.last { callItems[call] = last.id }
        case "oasis.record_decision":
            break // the `decision` event draws the row
        case "oasis.run_check":
            action("check-circle", "Ran the check on task \(input["task"]?.int ?? 0)")
        default:
            // Reads and unknown tools collapse into one tools row until the agent says or changes something.
            let step = Self.toolStep(tool, input)
            if let last = chat.indices.last, case .tools(var steps) = chat[last].kind {
                steps.append(step)
                chat[last].kind = .tools(steps)
                if let call { toolCalls[call] = (chat[last].id, steps.count - 1) }
            } else {
                append(.tools([step]), date)
                if let call, let last = chat.last { toolCalls[call] = (last.id, 0) }
            }
        }
    }

    private mutating func toolResult(_ e: LogEvent) {
        guard let call = e["call"]?.string else { return }
        let ok = e["ok"]?.bool ?? true
        let preview = e["preview"]?.string ?? ""
        if let ref = toolCalls[call], let i = chat.lastIndex(where: { $0.id == ref.item }), case .tools(var steps) = chat[i].kind, ref.index < steps.count {
            // A command's preview echoes the command; the output head says what it returned.
            let out = e["output"]?.string ?? Self.summary(preview, target: steps[ref.index].target)
            steps[ref.index].result = out.map { Self.head($0, lines: 12) }
            steps[ref.index].failed = !ok
            chat[i].kind = .tools(steps)
            return
        }
        guard let id = callItems[call], let i = chat.firstIndex(where: { $0.id == id }) else { return }
        if case .planned = chat[i].kind {
            if !ok { chat[i].kind = .action(icon: "warning-triangle", title: "Plan proposal failed", detail: preview) }
            return
        }
        if case .worker = chat[i].kind {
            let preview = e["preview"]?.string ?? ""
            if e["ok"]?.bool != false, let m = preview.firstMatch(of: /^Task (\d+)/), let task = Int(m.1) { chat[i].kind = .worker(task) }
            else { chat[i].kind = .action(icon: "warning-triangle", title: "Could not start the worker", detail: preview) }
            return
        }
        guard case .action(let icon, var title, let detail) = chat[i].kind else { return }
        if title.hasPrefix("Ran the check on task") {
            // The verdict is the row: "Check passed on task 1".
            let task = title.split(separator: " ").last.map(String.init) ?? ""
            title = preview.hasPrefix("Passed") ? "Check passed on task \(task)" : preview.hasPrefix("Failed") ? "Check failed on task \(task)" : "No check run on task \(task)"
            chat[i].kind = .action(icon: preview.hasPrefix("Failed") ? "xmark-circle" : icon, title: title, detail: e["output"]?.string.map { Self.head($0, lines: 20) } ?? preview)
            return
        }
        let result = ok ? (e["output"]?.string ?? preview) : "Failed: " + (e["output"]?.string ?? preview)
        let parts = [detail, result.isEmpty ? nil : result].compactMap { $0 }.filter { !$0.isEmpty }
        chat[i].kind = .action(icon: ok ? icon : "warning-triangle", title: title, detail: parts.isEmpty ? nil : parts.joined(separator: "\n\n"))
    }

    private func answers(_ e: LogEvent) -> [QA] {
        let ask = e["ask"]?.string ?? ""
        if e["skipped"]?.bool == true { return [QA(question: asks[ask]?.first?.text ?? approvalQuestion(ask), answer: "Skipped")] }
        let qs = asks[ask] ?? []
        func answer(_ a: JSON, _ i: Int) -> QA {
            let options = i < qs.count ? qs[i].options : []
            let pick = a["pick"]?.int
            let text = a["text"]?.string ?? pick.flatMap { $0 < options.count ? options[$0] : nil } ?? ""
            return QA(question: a["question"]?.string ?? (i < qs.count ? qs[i].text : approvalQuestion(ask)), answer: text)
        }
        if let list = e["answers"]?.array, !list.isEmpty { return list.enumerated().map { answer($1, $0) } }
        if approvals[ask] != nil, e["text"]?.string == nil, let pick = e["pick"]?.int {
            return [QA(question: approvalQuestion(ask), answer: pick == 0 ? "Allowed once" : "Denied")]
        }
        return [answer(e.raw, 0)]
    }

    private func approvalQuestion(_ id: String) -> String {
        approvals[id].map { "Allow task \($0.task) to run \($0.command)?" } ?? "Question"
    }

    private func actionText(_ e: LogEvent) -> String {
        let pr = e["pr"]?.int.map(prLabel) ?? ""
        switch e["action"]?.string ?? "" {
        case "merge_pr": return "You merged PR \(pr)" + (e["method"]?.string.map { " with \($0)" } ?? "")
        case "close_pr": return "You closed PR \(pr)"
        case "add_repo": return "You added \(e["repo"]?.string ?? "a repo")"
        case "remove_repo": return "You removed \(e["repo"]?.string ?? "a repo")"
        case "start_plan": return "You started plan \(e["plan"]?.string ?? "")"
        case let other: return "You " + other.replacingOccurrences(of: "_", with: " ")
        }
    }

    // MARK: Text

    /// 41_200 -> "41K".
    static func tokens(_ n: Int) -> String { n >= 1000 ? "\(Int((Double(n) / 1000).rounded()))K" : "\(n)" }

    static func compact(_ j: JSON) -> String {
        guard let d = j.data, let s = String(data: d, encoding: .utf8) else { return "" }
        return s.count > 600 ? String(s.prefix(600)) + "…" : s
    }

    /// A read-only call as a verb and its target: "Ran gh pr view 8", "Read TodayPage.swift", "Read task 1".
    static func toolStep(_ tool: String, _ input: JSON) -> ToolStep {
        let file = (input["file_path"]?.string ?? input["path"]?.string).map { p in p.split(separator: "/").suffix(2).joined(separator: "/") }
        switch tool {
        case "Bash": return ToolStep(verb: "Ran", target: input["command"]?.string ?? "a command")
        case "Read": return ToolStep(verb: "Read", target: file ?? "a file")
        case "Grep", "Glob": return ToolStep(verb: "Searched", target: input["pattern"]?.string ?? "files")
        case "WebFetch", "web_fetch": return ToolStep(verb: "Fetched", target: input["url"]?.string ?? "a page")
        case "WebSearch", "web_search": return ToolStep(verb: "Searched the web", target: input["query"]?.string ?? "")
        case "oasis.read_task": return ToolStep(verb: "Read", target: "task \(input["task"]?.int ?? 0)")
        case "oasis.list_tasks": return ToolStep(verb: "Listed", target: "tasks")
        case "oasis.list_prs": return ToolStep(verb: "Listed", target: "PRs")
        case "oasis.read_evidence": return ToolStep(verb: "Read", target: "evidence for PR \(ChatText.prRef(input["pr"]?.int ?? 0))")
        default:
            let name = tool.hasPrefix("oasis.") ? String(tool.dropFirst(6)).replacingOccurrences(of: "_", with: " ") : tool
            let detail = ["command", "path", "file_path", "pattern", "url", "query"].lazy.compactMap { input[$0]?.string }.first
            return ToolStep(verb: name.prefix(1).uppercased() + name.dropFirst(), target: detail ?? "")
        }
    }

    /// A tool's own preview often restates the call ("Grep x: 5 matches", "Read a.swift (80 lines)"): keep only the outcome.
    static func summary(_ preview: String, target: String) -> String? {
        let p = preview.trimmingCharacters(in: .whitespaces)
        if p.isEmpty || p == target || p.hasSuffix(target) { return nil }
        if p.hasSuffix(")"), let open = p.lastIndex(of: "(") { return String(p[p.index(after: open)..<p.index(before: p.endIndex)]) }
        if let r = p.range(of: ": ", options: .backwards), ["Grep", "Glob", "Read"].contains(where: { p.hasPrefix($0) }) { return String(p[r.upperBound...]) }
        return p
    }

    static func head(_ s: String, lines: Int) -> String {
        let all = s.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", omittingEmptySubsequences: false)
        return all.prefix(lines).joined(separator: "\n") + (all.count > lines ? "\n…" : "")
    }
}

// MARK: - Worker session to steps

/// Builds one task's steps from its `worker:<task>` events. The same rules read a `transcript` reply.
/// Grouping follows the vendor CLIs (docs/session-projection.md): back-to-back commands fold into "Ran N commands",
/// back-to-back reads and searches into "Explored N files", back-to-back thinking into one "Thought process" step.
struct WorkerProjector {
    private(set) var activity: [Activity] = []
    private(set) var phase: Phase = .plan
    /// What the worker tried before it asked, from the latest `approval_needed`.
    private(set) var approvalTried: [String] = []
    /// The brief as the worker got it: the session's first user message.
    private(set) var brief: String?
    private var provider: String?
    /// Tool call id to (activity index, entry index in that step's group).
    private var calls: [String: (Int, Int)] = [:]
    private var groups: [Int: Group] = [:]
    /// The newest log line of any kind, and the current line's time (stamped on the steps it adds).
    private(set) var lastAt: Date?
    private var now: Date?
    /// "Worker started" lines seen, and when the latest one was written.
    private(set) var sessions = 0
    private(set) var sessionStart: Date?
    /// Checkpoints, one per finished run.
    private(set) var runs: [RunCheckpoint] = []

    private struct Group {
        var kind: String
        var entries: [(target: String, output: String?, error: Bool)]
    }

    mutating func apply(_ j: JSON) {
        now = j["ts"]?.string.flatMap(Wire.date)
        if let now, lastAt.map({ now > $0 }) ?? true { lastAt = now }
        switch j["type"]?.string ?? "" {
        case "phase":
            if let p = Phase(wire: j["phase"]?.string) { phase = p }
            if j["summary"]?.string == "Worker started" { sessions += 1; sessionStart = now }
            if let next = j["provider"]?.string {
                if let old = provider, old != next {
                    let name = { (id: String) in Provider(wire: id)?.title ?? id }
                    add(Activity(phase: phase, icon: "refresh-double", title: "Handoff: \(name(old)) to \(name(next))", output: j["summary"]?.string))
                }
                provider = next
            }
            add(Activity(phase: phase, icon: phase.icon, title: j["summary"]?.string ?? phase.title, divider: true))
        case "message":
            let text = j["text"]?.string ?? ""
            if j["role"]?.string == "user" {
                // The first instruction is the brief (with Oasis's worker rules); the transcript shows it as the brief card.
                if brief == nil && !activity.contains(where: { $0.title.hasPrefix("Your note: ") || $0.prose }) { brief = text; return }
                add(Activity(phase: phase, icon: "message-text", title: "Your note: \(text)", steered: j["steer"]?.bool == true))
            } else {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return }
                let first = trimmed.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? trimmed
                add(Activity(phase: phase, icon: "chat-bubble", title: first.count > 120 ? String(first.prefix(120)) + "…" : first,
                             output: trimmed, prose: true))
            }
        case "thinking":
            // Held until the next step: thinking between two commands stays inside their group, else it is a "Thought process" row.
            guard j["visibility"]?.string != "none" else { return }
            let text = j["text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            pending = (pending.map { [$0.text, text].filter { !$0.isEmpty }.joined(separator: "\n\n") } ?? text, (pending?.ms ?? 0) + (j["duration_ms"]?.int ?? 0))
            return
        case "tool_call":
            // Paths read relative to the worktree, as the worker sees them.
            let target = (j["target"]?.string ?? "").replacingOccurrences(of: #"/\S*?/\.worktrees/[^/\s]+/"#, with: "", options: .regularExpression)
            let kind = j["kind"]?.string ?? "other"
            let groupKind = kind == "search" ? "read" : kind
            if ["bash", "read"].contains(groupKind), let i = activity.indices.last, var g = groups[i], g.kind == groupKind {
                if let p = pending, !p.text.isEmpty, let k = g.entries.indices.last {
                    g.entries[k].output = [g.entries[k].output ?? "", "Thought: " + p.text].filter { !$0.isEmpty }.joined(separator: "\n")
                }
                pending = nil
                g.entries.append((target, nil, false))
                groups[i] = g
                if let call = j["call"]?.string { calls[call] = (i, g.entries.count - 1) }
                refresh(i)
            } else {
                let vendor = j["vendor_tool"]?.string ?? "tool"
                let (icon, verb) = Self.kind(kind)
                add(Activity(phase: phase, icon: icon, title: verb.map { "\($0) \(target)" } ?? "\(vendor) \(target)"))
                let i = activity.count - 1
                if ["bash", "read"].contains(groupKind) { groups[i] = Group(kind: groupKind, entries: [(target, nil, false)]) }
                if let call = j["call"]?.string { calls[call] = (i, 0) }
            }
        case "tool_result":
            let ref = j["call"]?.string.flatMap { calls[$0] } ?? activity.indices.last.map { ($0, max(0, (groups[$0]?.entries.count ?? 1) - 1)) }
            guard let (i, k) = ref, i < activity.count else { return }
            let failed = j["ok"]?.bool == false
            let out = Self.clean(j["output"]?.string ?? j["summary"]?.string)
            if var g = groups[i], k < g.entries.count {
                g.entries[k].output = out
                g.entries[k].error = failed
                groups[i] = g
                refresh(i)
            } else {
                if failed { activity[i].isError = true }
                activity[i].output = out
            }
        case "check":
            let ok = j["ok"]?.bool ?? false
            add(Activity(phase: .check, icon: ok ? "check-circle" : "xmark-circle",
                         title: "\(j["command"]?.string ?? "check") · \(j["summary"]?.string ?? (ok ? "passed" : "failed"))",
                         output: j["output"]?.string, isError: !ok))
        case "retry":
            add(Activity(phase: phase, icon: "refresh-double", title: "Retrying · attempt \(j["attempt"]?.int ?? 1)"))
        case "approval_needed":
            approvalTried = (j["tried"]?.array ?? []).compactMap(\.string)
            add(Activity(phase: phase, icon: "shield-question", title: "Asked you to allow \(j["command"]?.string ?? "a command")", output: j["reason"]?.string))
        case "pr_opened":
            add(Activity(phase: .pr, icon: "git-pull-request", title: "Opened the pull request"))
        case "checkpoint":
            if let r = j["run"]?.int { runs.removeAll { $0.run == r }; runs.append(RunCheckpoint(run: r, at: now)) }
        case "reverted":
            add(Activity(phase: phase, icon: "refresh-double", title: "Reverted to run \(j["run"]?.int ?? 0)", divider: true))
        case "approval_request":
            let title = j["title"]?.string ?? "an action"
            add(Activity(phase: phase, icon: "shield-question", title: "Asked: \(title)", output: j["reason"]?.string))
        case "approval_answer":
            let approved = j["decision"]?.string == "approve"
            let auto = j["source"]?.string == "policy" ? " (auto)" : ""
            add(Activity(phase: phase, icon: approved ? "shield-check" : "shield-xmark",
                         title: TaskRequest.answerTitle(approved: approved, scope: j["scope"]?.string) + auto, notice: true))
            if !approved, let note = j["note"]?.string, !note.isEmpty { add(Activity(phase: phase, icon: "message-text", title: "Your note: \(note)")) }
        case "interrupted":
            add(Activity(phase: phase, icon: "xmark-circle", title: "Stopped by you", notice: true))
        case "pr_updated":
            add(Activity(phase: .pr, icon: "arrow-up", title: "Updated the pull request"))
        case "provider_error":
            let name = Provider(wire: j["provider"]?.string)?.title ?? j["provider"]?.string ?? "Provider"
            add(Activity(phase: phase, icon: "warning-triangle", title: "\(name): \(j["code"]?.string ?? "error")" + (j["branch_saved"]?.bool == true ? " · branch kept" : ""), isError: true))
        case "error":
            add(Activity(phase: phase, icon: "warning-triangle", title: j["message"]?.string ?? j["code"]?.string ?? "Error", isError: true))
        case "evidence":
            add(Activity(phase: .pr, icon: "media-image", title: j["caption"]?.string ?? "Evidence"))
        default:
            break // usage and unknown types
        }
    }

    private var pending: (text: String, ms: Int)?

    private mutating func flushThought() {
        guard let p = pending else { return }
        pending = nil
        // Hidden thinking has nothing to open: no row.
        guard !p.text.isEmpty else { return }
        activity.append(Activity(phase: phase, icon: "brain", title: "Thought process", output: p.text, at: now))
    }

    /// Thinking that has not ended yet: the transcript's live line reads "Thinking".
    var thinking: Bool { pending != nil }

    /// A folded step's title and output: one line per call, each with its first output lines.
    private mutating func refresh(_ i: Int) {
        guard let g = groups[i] else { return }
        let n = g.entries.count
        if n == 1 {
            let (icon, verb) = Self.kind(g.kind)
            activity[i].icon = icon
            activity[i].title = "\(verb ?? "") \(g.entries[0].target)"
            activity[i].output = g.entries[0].output
            activity[i].isError = g.entries[0].error
            return
        }
        let failed = g.entries.filter(\.error).count
        activity[i].title = (g.kind == "bash" ? "Ran \(n) commands" : "Explored \(n) files") + (failed > 0 ? " · \(failed) failed" : "")
        activity[i].isError = failed > 0
        activity[i].output = g.entries.map { e in
            let head = (g.kind == "bash" ? "$ " : "") + e.target + (e.error ? "  (failed)" : "")
            let body = e.output.map { o in o.split(separator: "\n", omittingEmptySubsequences: false).prefix(6).joined(separator: "\n") } ?? ""
            return body.isEmpty ? head : head + "\n" + body
        }.joined(separator: "\n\n")
    }

    /// Antigravity wraps command output in "Created At / Completed At / Command exited with code N / Command output:".
    static func clean(_ s: String?) -> String? {
        guard let s else { return nil }
        let drop = ["Created At:", "Completed At:", "Command output:", "No output from the command."]
        let lines = s.split(separator: "\n", omittingEmptySubsequences: false).map(String.init).filter { l in
            let t = l.trimmingCharacters(in: .whitespaces)
            return !drop.contains(where: { t.hasPrefix($0) }) && !(t.hasPrefix("Command exited with code 0"))
        }
        let out = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return out.isEmpty ? nil : out
    }

    private mutating func add(_ a: Activity) { flushThought(); var a = a; a.at = a.at ?? now; activity.append(a) }

    private static func kind(_ k: String?) -> (icon: String, verb: String?) {
        switch k {
        case "read": ("page", "Read")
        case "edit": ("edit-pencil", "Edited")
        case "bash": ("terminal", "Ran")
        case "search": ("search", "Searched")
        case "web": ("globe", "Fetched")
        default: ("tools", nil)
        }
    }
}
