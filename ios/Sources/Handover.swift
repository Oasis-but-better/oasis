import SwiftUI

// Handover between linked workspaces (docs/spec-m2-multi-mac.md section 4, docs/protocol.md "Handover").
// The app orchestrates: the source saves to a git branch, the target checks it out, a new thread starts there.
// Daemons never talk to each other.

/// A thread on another Mac that this thread was handed over from (`handoff_from`) or to (`handoff_to`).
struct HandoffLink: Hashable {
    var machine: String
    var thread: String
    var ref: ThreadRef { ThreadRef(machine: machine, id: thread) }
}

extension Mapper {
    static func handoffLink(_ j: JSON?) -> HandoffLink? {
        guard let m = j?["machine"]?.string, let t = j?["thread"]?.string, !m.isEmpty, !t.isEmpty else { return nil }
        return HandoffLink(machine: m, thread: t)
    }
}

// MARK: - Steps

enum HandoverStep: CaseIterable, Hashable {
    case note, save, checkout, newThread

    var title: String {
        switch self {
        case .note: "Note"
        case .save: "Save and push"
        case .checkout: "Check out"
        case .newThread: "New thread"
        }
    }
}

enum HandoverStepState: Equatable {
    case pending, running, done, skipped
    case failed(String)
}

enum HandoverOutcome: Equatable {
    case finished(ThreadRef)
    case failed(HandoverStep, String)
    case cancelled
}

struct DirtyRepo: Hashable {
    var repo: String
    var branch: String?
    var changed: Int
    var untracked: Int
}

/// A question the flow waits on.
enum HandoverPrompt: Equatable {
    /// The target has uncommitted work: "Save <Mac>'s uncommitted work as a branch first?"
    case dirty(mac: String, repos: [DirtyRepo])
    /// The note did not arrive: offer "Continue without note".
    case noteFailed(String)
}

struct HandoverRequest {
    var source: WorkspaceRef
    var target: WorkspaceRef
    var sourceLabel: String
    var targetLabel: String
    /// The repo ids of the target workspace. Source ids map to these by GitHub slug.
    var targetRepos: [String]
    /// The thread whose agent writes the note. Nil: "No agent note".
    var sourceThread: ThreadRef?
    var agent: Provider
}

/// The commands the flow needs. The app uses `LiveHandoverBackend`; tests use a fake.
@MainActor
protocol HandoverBackend: AnyObject {
    func isLive(_ machine: String) -> Bool
    func command(_ cmd: String, _ args: JSON, machine: String, timeout: Double) async throws -> JSON?
    /// Waits until the thread answered the note request and returns the agent's message. Throws on timeout or a failed run.
    func awaitNote(_ thread: ThreadRef, timeout: Double) async throws -> String
    /// After `inbox.handed_over` succeeded: lets the app update its copy of the source thread.
    func didHandOver(source: ThreadRef, to: ThreadRef)
}

extension HandoverBackend {
    func didHandOver(source: ThreadRef, to: ThreadRef) {}
}

enum HandoverError: LocalizedError {
    case noteTimeout, noteFailed
    var errorDescription: String? {
        switch self {
        case .noteTimeout: "The agent did not write the note within 10 minutes"
        case .noteFailed: "The agent stopped before it wrote the note"
        }
    }
}

// MARK: - Pure rules

enum HandoverMath {
    static let noteTimeoutSeconds = 600.0
    static let notePrefix = "Write a handoff note for"

    /// The daemon's error text without the "<command>: " prefix the app adds.
    static func cleanError(_ text: String, cmd: String) -> String {
        text.hasPrefix(cmd + ": ") ? String(text.dropFirst(cmd.count + 2)) : text
    }

    /// Source repo entries from `handoff.save`, passed straight to `handoff.receive` with `repo` mapped to the target's id
    /// for the same GitHub slug. Nil with the slug that has no match.
    static func mapRepos(_ entries: [JSON], targetRepos: [String]) -> (mapped: [JSON], missing: String?) {
        var out: [JSON] = []
        for e in entries {
            guard var o = e.object, let slug = e["repo"]?.string else { continue }
            guard let id = targetRepos.first(where: { $0.lowercased() == slug.lowercased() }) else { return ([], slug) }
            o["repo"] = .string(id)
            out.append(.object(o))
        }
        return (out, nil)
    }

    /// "Handed over from <Mac>. Branch <branch> is checked out in: <repos>." then the note.
    static func askText(from mac: String, repos: [(repo: String, branch: String)], note: String?) -> String {
        var order: [String] = []
        var by: [String: [String]] = [:]
        for r in repos {
            if by[r.branch] == nil { order.append(r.branch) }
            by[r.branch, default: []].append(r.repo)
        }
        let lines = order.map { "Branch \($0) is checked out in: \((by[$0] ?? []).joined(separator: ", "))." }
        var text = "Handed over from \(mac). " + lines.joined(separator: " ")
        if let note = note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty { text += "\n\n" + note }
        return text
    }

    /// The source thread's agent when the target workspace has it on, else the first enabled one.
    static func defaultAgent(sourceThreadAgent: Provider?, enabled: [Provider]) -> Provider? {
        if let a = sourceThreadAgent, enabled.contains(a) { return a }
        return enabled.first
    }

    /// The newest thread of the workspace that is not done.
    static func defaultNoteThread(_ threads: [InboxThread], workspace: WorkspaceRef) -> InboxThread? {
        threads.filter { $0.workspaceRef == workspace && !$0.done }.max { $0.updatedAt < $1.updatedAt }
    }

    enum NoteState: Equatable { case waiting, ready(String), failed }

    /// Has the agent answered the handoff request? The request is the last owner message that starts with the daemon's
    /// fixed text, sent since `since`. The answer is an agent message after it, once the thread stops working.
    static func noteState(thread: InboxThread?, messages: [InboxMessage], since: Date) -> NoteState {
        guard let thread else { return .waiting }
        guard let ask = messages.last(where: { $0.sender == .owner && $0.body.hasPrefix(notePrefix) && $0.createdAt >= since.addingTimeInterval(-300) }) else { return .waiting }
        if thread.isWorking { return .waiting }
        if let reply = messages.last(where: { $0.sender == .agent && $0.seq > ask.seq }) { return .ready(reply.body) }
        return thread.status == .failed || thread.status == .stopped ? .failed : .waiting
    }
}

// MARK: - The step machine

@MainActor
@Observable
final class HandoverFlow {
    let request: HandoverRequest
    private(set) var states: [HandoverStep: HandoverStepState] = [:]
    private(set) var running = false
    private(set) var outcome: HandoverOutcome?
    private(set) var prompt: HandoverPrompt?
    /// Set when the new thread started but the source thread could not be marked handed over.
    private(set) var warning: String?
    private(set) var carrierDeleted: Bool?
    /// Tests answer prompts here; the sheet leaves it nil and shows the prompt.
    var autoAnswer: ((HandoverPrompt) -> Bool)?
    private let backend: HandoverBackend
    private var answerContinuation: CheckedContinuation<Bool, Never>?

    init(request: HandoverRequest, backend: HandoverBackend) {
        self.request = request
        self.backend = backend
        reset()
    }

    /// The steps this run shows: Note only when a thread is picked.
    var steps: [HandoverStep] { request.sourceThread == nil ? [.save, .checkout, .newThread] : HandoverStep.allCases }

    func state(_ s: HandoverStep) -> HandoverStepState { states[s] ?? .pending }

    private func reset() {
        states = Dictionary(uniqueKeysWithValues: HandoverStep.allCases.map { ($0, HandoverStepState.pending) })
        outcome = nil
        warning = nil
        prompt = nil
    }

    func answer(_ yes: Bool) {
        prompt = nil
        answerContinuation?.resume(returning: yes)
        answerContinuation = nil
    }

    /// False at once when the run is cancelled; a cancel while it waits answers false.
    private func ask(_ p: HandoverPrompt) async -> Bool {
        if Task.isCancelled { return false }
        if let autoAnswer { return autoAnswer(p) }
        prompt = p
        return await withTaskCancellationHandler {
            await withCheckedContinuation { answerContinuation = $0 }
        } onCancel: {
            Task { @MainActor in self.answer(false) }
        }
    }

    /// The run was cancelled (the sheet closed): the running step stops, no next step starts.
    private func cancelled() -> HandoverOutcome {
        for (s, v) in states where v == .running { states[s] = .failed("Cancelled") }
        prompt = nil
        return .cancelled
    }

    private func fail(_ step: HandoverStep, _ text: String) -> HandoverOutcome {
        states[step] = .failed(text)
        return .failed(step, text)
    }

    private func text(_ error: Error, _ cmd: String) -> String {
        HandoverMath.cleanError(error.localizedDescription, cmd: cmd)
    }

    @discardableResult
    func run() async -> HandoverOutcome {
        guard !running else { return outcome ?? .cancelled }
        reset()
        running = true
        let result = await execute()
        outcome = result
        running = false
        return result
    }

    private func execute() async -> HandoverOutcome {
        let r = request
        let first = steps[0]
        for (machine, label) in [(r.source.machine, r.sourceLabel), (r.target.machine, r.targetLabel)] where !backend.isLive(machine) {
            return fail(first, "\(label) is not connected")
        }

        // 1. The note, from the picked source thread.
        var note: String?
        if let thread = r.sourceThread {
            states[.note] = .running
            do {
                _ = try await backend.command("inbox.handoff_note", .obj(["thread": .string(thread.id), "to": .string(r.targetLabel)]),
                                              machine: thread.machine, timeout: 30)
                if Task.isCancelled { return cancelled() }
                note = try await backend.awaitNote(thread, timeout: HandoverMath.noteTimeoutSeconds)
                states[.note] = .done
            } catch {
                if Task.isCancelled { return cancelled() }
                let msg = text(error, "inbox.handoff_note")
                let go = await ask(.noteFailed(msg))
                if Task.isCancelled { return cancelled() }
                if go { states[.note] = .skipped } else { return fail(.note, msg) }
            }
        }

        // 2. Save and push on the source.
        if Task.isCancelled { return cancelled() }
        states[.save] = .running
        let saved: JSON?
        do {
            saved = try await backend.command("handoff.save", .obj(["workspace": .string(r.source.id)]), machine: r.source.machine, timeout: 600)
        } catch {
            if Task.isCancelled { return cancelled() }
            return fail(.save, text(error, "handoff.save"))
        }
        if Task.isCancelled { return cancelled() }
        guard let handoff = saved?["handoff"], let branch = handoff["branch"]?.string, let entries = handoff["repos"]?.array, !entries.isEmpty else {
            return fail(.save, "The Mac sent an unexpected reply")
        }
        states[.save] = .done

        // 3. Check out on the target. A dirty target asks first.
        states[.checkout] = .running
        let mapped = HandoverMath.mapRepos(entries, targetRepos: r.targetRepos)
        if let missing = mapped.missing { return fail(.checkout, "\(missing) is not in this workspace on \(r.targetLabel)") }
        var saveLocal = false
        var received: [(repo: String, branch: String)] = []
        while true {
            if Task.isCancelled { return cancelled() }
            let reply: JSON?
            do {
                reply = try await backend.command("handoff.receive", .obj(["workspace": .string(r.target.id), "branch": .string(branch),
                                                                           "repos": .array(mapped.mapped), "save_local": saveLocal ? .bool(true) : nil]),
                                                  machine: r.target.machine, timeout: 600)
            } catch {
                if Task.isCancelled { return cancelled() }
                return fail(.checkout, text(error, "handoff.receive"))
            }
            if Task.isCancelled { return cancelled() }
            if reply?["received"]?.bool == true {
                carrierDeleted = reply?["carrier_deleted"]?.bool
                received = (reply?["repos"]?.array ?? []).compactMap { e in
                    guard let repo = e["repo"]?.string, let b = e["branch"]?.string else { return nil }
                    return (repo, b)
                }
                break
            }
            guard reply?["received"]?.bool == false, !saveLocal else { return fail(.checkout, "The Mac sent an unexpected reply") }
            let dirty = (reply?["dirty"]?.array ?? []).compactMap { d -> DirtyRepo? in
                guard let repo = d["repo"]?.string else { return nil }
                return DirtyRepo(repo: repo, branch: d["branch"]?.string, changed: d["changed"]?.int ?? 0, untracked: d["untracked"]?.int ?? 0)
            }
            let go = await ask(.dirty(mac: r.targetLabel, repos: dirty))
            if Task.isCancelled { return cancelled() }
            if go { saveLocal = true; continue }
            states[.checkout] = .failed("Cancelled. Nothing changed on \(r.targetLabel).")
            return .cancelled
        }
        if received.isEmpty { received = mapped.mapped.compactMap { e in e["repo"]?.string.map { ($0, e["source_branch"]?.string ?? branch) } } }
        states[.checkout] = .done

        // 4. The new thread on the target, then mark the source thread handed over.
        if Task.isCancelled { return cancelled() }
        states[.newThread] = .running
        let askBody = HandoverMath.askText(from: r.sourceLabel, repos: received, note: note)
        let sent: JSON?
        do {
            sent = try await backend.command("inbox.send", .obj([
                "workspace": .string(r.target.id), "agent": .string(r.agent.wire), "text": .string(askBody),
                "handoff_from": r.sourceThread.map { .obj(["machine": .string($0.machine), "thread": .string($0.id)]) },
            ]), machine: r.target.machine, timeout: 30)
        } catch {
            return fail(.newThread, text(error, "inbox.send"))
        }
        guard let id = sent?["thread"]?["id"]?.string ?? sent?["thread"]?.string else { return fail(.newThread, "The Mac sent an unexpected reply") }
        let new = ThreadRef(machine: r.target.machine, id: id)
        if let source = r.sourceThread {
            do {
                _ = try await backend.command("inbox.handed_over", .obj(["thread": .string(source.id),
                                                                         "to": .obj(["machine": .string(new.machine), "thread": .string(new.id)])]),
                                              machine: source.machine, timeout: 30)
                backend.didHandOver(source: source, to: new)
            } catch {
                warning = "The new thread started, but the old one was not marked: \(text(error, "inbox.handed_over"))"
            }
        }
        states[.newThread] = .done
        return .finished(new)
    }
}

// MARK: - The app's command layer

@MainActor
final class LiveHandoverBackend: HandoverBackend {
    unowned let store: AppStore
    init(store: AppStore) { self.store = store }

    func isLive(_ machine: String) -> Bool { store.link(of: machine) == .live }

    func command(_ cmd: String, _ args: JSON, machine: String, timeout: Double) async throws -> JSON? {
        guard let live = store.live else { throw ConnectError.daemon("Not connected to a Mac") }
        let r = try await live.commandAsync(cmd, args, machine: machine, timeoutSeconds: timeout)
        if cmd.hasPrefix("inbox."), let t = r?["thread"], t.object != nil, let thread = Mapper.thread(t, machine: machine) { store.inbox.threads[thread.ref] = thread }
        return r
    }

    func awaitNote(_ thread: ThreadRef, timeout: Double) async throws -> String {
        let since = Date.now
        let deadline = since.addingTimeInterval(timeout)
        while Date.now < deadline {
            store.loadInboxThread(thread)
            try await Task.sleep(for: .seconds(3))
            switch HandoverMath.noteState(thread: store.inbox.threads[thread], messages: store.inbox.messages[thread] ?? [], since: since) {
            case .ready(let body): return body
            case .failed: throw HandoverError.noteFailed
            case .waiting: continue
            }
        }
        throw HandoverError.noteTimeout
    }

    func didHandOver(source: ThreadRef, to: ThreadRef) {
        store.inbox.threads[source]?.done = true
        store.inbox.threads[source]?.handoffTo = HandoffLink(machine: to.machine, thread: to.id)
    }
}

// MARK: - Store helpers

extension AppStore {
    func makeHandoverBackend() -> HandoverBackend {
        #if DEBUG
        if inbox.fixtureMode { return FixtureHandoverBackend(store: self) }
        #endif
        return LiveHandoverBackend(store: self)
    }

    /// Linked groups across the paired Macs (see `LinkMath`).
    var linkGroups: [LinkGroup] { LinkMath.groups(workspaces, macOrder: machines.map(\.id)) }
    func linkGroup(of ref: WorkspaceRef) -> LinkGroup? { linkGroups.first { $0.contains(ref) } }

    /// `workspace.status` on its Mac. Offline Macs keep the cached reading.
    func loadWorkspaceStatus(_ ref: WorkspaceRef) {
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        guard link(of: ref.machine) == .live else { return }
        live?.read("workspace.status", .obj(["workspace": .string(ref.id)]), machine: ref.machine)
    }

    func loadWorkspaceStatuses(_ group: LinkGroup) { for r in group.members { loadWorkspaceStatus(r) } }

    func apply(workspaceStatus v: JSON, machine: String) {
        if let s = Mapper.workspaceStatus(v, machine: machine) { workspaceStatuses[s.ref] = s }
    }

    /// The Mac a handover from `a` to `b` is waiting for, if either is not live.
    func notConnected(_ a: String, _ b: String) -> String? {
        [a, b].first { link(of: $0) != .live }.map(machineLabel)
    }
}
