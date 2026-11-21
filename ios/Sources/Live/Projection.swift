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
            activity: activity, provider: Provider(wire: j["provider"]?.string) ?? .claude, repo: j["repo"]?.string)
    }

    /// `diffs` holds the lines `pr.diff` returned, by path; files without them keep an empty diff.
    static func pr(_ j: JSON, diffs: [String: [String]]) -> PullRequest? {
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
            actions: "", files: files, state: state, touchesUI: j["touches_ui"]?.bool ?? false, repo: j["repo"]?.string)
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
            out.append(PlanLimits(provider: p, plan: p.vendor, windows: windows, updated: updated == .distantPast ? .now : updated))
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
    private var callItems: [String: UUID] = [:]
    private var lastDay: Date?
    private var compactedTurns = 0

    mutating func apply(_ e: LogEvent) {
        let date = e.date
        switch e.type {
        case "user_message":
            let files = (e["attachments"]?.array ?? []).compactMap(\.string).map { _ in Attachment(kind: .file, name: "Attachment", size: "") }
            append(.user(e["text"]?.string ?? ""), date, attachments: files)
        case "assistant_text":
            append(.lead(e["text"]?.string ?? ""), date)
        case "turn_started":
            busy = true
        case "turn_ended", "turn_paused":
            busy = false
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
        case "user_action":
            append(.status(Self.actionText(e)), date)
        case "error":
            append(.error(ErrorText.line(code: e["code"]?.string ?? "error", message: e["message"]?.string,
                                         resets: e["resets_at"]?.string.flatMap(Wire.date))), date)
        case "compacted":
            let turns = chat.filter { if case .user = $0.kind { return true }; return false }.count - compactedTurns
            compactedTurns += max(0, turns)
            append(.compacted(turns: max(0, turns), idleMinutes: e["idle_minutes"]?.int ?? 0, summary: e["summary"]?.string ?? ""), date)
        default:
            break // thinking, context, worker_report and unknown types leave no row
        }
    }

    // MARK: Rows

    private mutating func append(_ kind: ChatKind, _ date: Date?, attachments: [Attachment] = []) {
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
            if let id = input["id"]?.string { append(.planned(id: id), date) }
        case "oasis.start_worker":
            if let task = input["task"]?.int { append(.worker(task), date) }
        case "oasis.message_worker":
            action("message-text", "Messaged task \(input["task"]?.int ?? 0)")
        case "oasis.merge_pr":
            action("git-merge", "Merged PR #\(input["pr"]?.int ?? 0) into main")
        case "oasis.handoff":
            let to = Provider(wire: input["to"]?.string)?.title ?? input["to"]?.string ?? "another agent"
            action("refresh-double", "Handed task \(input["task"]?.int ?? 0) to \(to)")
        case "oasis.stop_worker":
            action("xmark-circle", "Stopped task \(input["task"]?.int ?? 0)")
        case "oasis.set_check":
            action("tools", "Set the check for \(input["repo"]?.string ?? "a repo")")
        case "oasis.run_check":
            action("check-circle", "Ran the check on task \(input["task"]?.int ?? 0)")
        default:
            // Reads and unknown tools collapse into the turn's tools row.
            let label = Self.toolLabel(tool, input)
            if let last = chat.indices.last, case .tools(let names) = chat[last].kind {
                chat[last].kind = .tools(names + [label])
            } else {
                append(.tools([label]), date)
            }
        }
    }

    private mutating func toolResult(_ e: LogEvent) {
        guard let call = e["call"]?.string, let id = callItems[call], let i = chat.firstIndex(where: { $0.id == id }),
              case .action(let icon, let title, let detail) = chat[i].kind else { return }
        let ok = e["ok"]?.bool ?? true
        let preview = e["preview"]?.string.map { ": \($0)" } ?? ""
        chat[i].kind = .action(icon: icon, title: title, detail: (detail ?? "") + "\n" + (ok ? "ok" : "failed") + preview)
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

    private static func actionText(_ e: LogEvent) -> String {
        let pr = e["pr"]?.int.map { "#\($0)" } ?? ""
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

    static func compact(_ j: JSON) -> String {
        guard let d = j.data, let s = String(data: d, encoding: .utf8) else { return "" }
        return s.count > 600 ? String(s.prefix(600)) + "…" : s
    }

    static func toolLabel(_ tool: String, _ input: JSON) -> String {
        let name = tool.hasPrefix("oasis.") ? String(tool.dropFirst(6)).replacingOccurrences(of: "_", with: " ") : tool
        let detail = ["command", "path", "file_path", "pattern", "url"].lazy.compactMap { input[$0]?.string }.first
        guard let detail else { return name }
        return "\(name) \(detail.count > 48 ? String(detail.prefix(48)) + "…" : detail)"
    }
}

// MARK: - Worker session to steps

/// Builds one task's steps from its `worker:<task>` events. The same rules read a `transcript` reply.
struct WorkerProjector {
    private(set) var activity: [Activity] = []
    private(set) var phase: Phase = .plan
    /// What the worker tried before it asked, from the latest `approval_needed`.
    private(set) var approvalTried: [String] = []
    private var provider: String?
    private var calls: [String: Int] = [:]

    mutating func apply(_ j: JSON) {
        switch j["type"]?.string ?? "" {
        case "phase":
            if let p = Phase(wire: j["phase"]?.string) { phase = p }
            if let next = j["provider"]?.string {
                if let old = provider, old != next {
                    let name = { (id: String) in Provider(wire: id)?.title ?? id }
                    add(Activity(phase: phase, icon: "refresh-double", title: "Handoff: \(name(old)) to \(name(next))", output: j["summary"]?.string))
                }
                provider = next
            }
            add(Activity(phase: phase, icon: phase.icon, title: j["summary"]?.string ?? phase.title))
        case "message":
            let text = j["text"]?.string ?? ""
            if j["role"]?.string == "user" {
                add(Activity(phase: phase, icon: "message-text", title: "Your note: \(text)"))
            } else {
                let first = text.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? text
                add(Activity(phase: phase, icon: "chat-bubble", title: first.count > 120 ? String(first.prefix(120)) + "…" : first,
                             output: text == first ? nil : text))
            }
        case "thinking":
            guard j["visibility"]?.string != "none" else { return }
            let secs = j["duration_ms"]?.int.map { max(1, $0 / 1000) }
            add(Activity(phase: phase, icon: "brain", title: secs.map { "Thought for \($0)s" } ?? "Thought", output: j["text"]?.string))
        case "tool_call":
            let target = j["target"]?.string ?? ""
            let vendor = j["vendor_tool"]?.string ?? "tool"
            let (icon, verb) = Self.kind(j["kind"]?.string)
            add(Activity(phase: phase, icon: icon, title: verb.map { "\($0) \(target)" } ?? "\(vendor) \(target)"))
            if let call = j["call"]?.string { calls[call] = activity.count - 1 }
        case "tool_result":
            let i = j["call"]?.string.flatMap { calls[$0] } ?? activity.indices.last
            guard let i else { return }
            if j["ok"]?.bool == false { activity[i].isError = true }
            activity[i].output = j["output"]?.string ?? j["summary"]?.string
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
            add(Activity(phase: .pr, icon: "git-pull-request", title: "Opened PR #\(j["pr"]?.int ?? 0)"))
        case "pr_updated":
            add(Activity(phase: .pr, icon: "arrow-up", title: "Pushed changes to PR #\(j["pr"]?.int ?? 0)"))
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

    private mutating func add(_ a: Activity) { activity.append(a) }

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
