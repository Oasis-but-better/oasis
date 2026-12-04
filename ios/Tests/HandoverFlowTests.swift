import XCTest
@testable import Oasis

/// The step machine of spec 4.5 with a fake command layer.
@MainActor
final class HandoverFlowTests: XCTestCase {
    @MainActor
    final class Fake: HandoverBackend {
        var live: Set<String> = ["mini", "book"]
        var calls: [(cmd: String, args: JSON, machine: String)] = []
        var failing: [String: String] = [:]
        var receives: [JSON] = []
        var noteResult: Result<String, Error> = .success("Done: all. Open: none. Next steps: test.")
        var handedOver: [(ThreadRef, ThreadRef)] = []
        /// Seconds `awaitNote` sleeps first, like the app's polling (a cancel makes the sleep throw).
        var noteDelay: Double = 0
        var onCommand: ((String) -> Void)?

        var names: [String] { calls.map(\.cmd) }
        func isLive(_ machine: String) -> Bool { live.contains(machine) }
        func command(_ cmd: String, _ args: JSON, machine: String, timeout: Double) async throws -> JSON? {
            calls.append((cmd, args, machine))
            onCommand?(cmd)
            if let msg = failing[cmd] { throw ConnectError.daemon("\(cmd): \(msg)") }
            switch cmd {
            case "handoff.save":
                return JSON.parse(#"{"handoff":{"workspace":"oasis","branch":"oasis/handoff/oasis-20261204-101500Z","created_at":"2026-12-04T10:15:00Z","repos":[{"repo":"Org/Repo-A","commit":"c1","base":"b1","source_branch":"feat/x","kind":"snapshot"},{"repo":"org/repo-b","commit":"c2","kind":"head"}],"skipped":[]}}"#)
            case "handoff.receive":
                return receives.isEmpty ? JSON.parse(#"{"received":true,"carrier_deleted":true,"repos":[{"repo":"org/repo-a","branch":"feat/x","commit":"b1"},{"repo":"org/repo-b","branch":"feat/x","commit":"c2"}]}"#) : receives.removeFirst()
            case "inbox.send":
                return JSON.parse(#"{"thread":{"id":"new1"}}"#)
            default:
                return .obj([:])
            }
        }
        func awaitNote(_ thread: ThreadRef, timeout: Double) async throws -> String {
            if noteDelay > 0 { try await Task.sleep(for: .seconds(noteDelay)) }
            return try noteResult.get()
        }
        func didHandOver(source: ThreadRef, to: ThreadRef) { handedOver.append((source, to)) }
    }

    private struct Boom: LocalizedError { var errorDescription: String? { "inbox.handoff_note: stopped" } }

    private let src = WorkspaceRef(machine: "mini", id: "oasis")
    private let dst = WorkspaceRef(machine: "book", id: "oasis-book")
    private let thread = ThreadRef(machine: "mini", id: "t1")

    private func flow(_ fake: Fake, thread: ThreadRef? = ThreadRef(machine: "mini", id: "t1")) -> HandoverFlow {
        HandoverFlow(request: HandoverRequest(source: src, target: dst, sourceLabel: "Mac mini", targetLabel: "MacBook", targetRepos: ["org/repo-a", "org/repo-b"],
                                              sourceThread: thread, agent: .claude), backend: fake)
    }

    func testStepOrderWithANote() async {
        let fake = Fake()
        let f = flow(fake)
        XCTAssertEqual(f.steps, [.note, .save, .checkout, .newThread])
        let out = await f.run()
        XCTAssertEqual(out, .finished(ThreadRef(machine: "book", id: "new1")))
        XCTAssertEqual(fake.names, ["inbox.handoff_note", "handoff.save", "handoff.receive", "inbox.send", "inbox.handed_over"])
        XCTAssertEqual(fake.calls.map(\.machine), ["mini", "mini", "book", "book", "mini"])
        for s in f.steps { XCTAssertEqual(f.state(s), .done, "\(s)") }
        XCTAssertEqual(fake.calls[0].args["to"]?.string, "MacBook")
        XCTAssertEqual(fake.handedOver.first?.1, ThreadRef(machine: "book", id: "new1"))
    }

    func testReceiveGetsTheSaveEntriesMappedBySlug() async {
        let fake = Fake()
        _ = await flow(fake).run()
        let args = fake.calls[2].args
        XCTAssertEqual(args["workspace"]?.string, "oasis-book")
        XCTAssertEqual(args["branch"]?.string, "oasis/handoff/oasis-20261204-101500Z")
        XCTAssertNil(args["save_local"])
        let repos = args["repos"]?.array ?? []
        XCTAssertEqual(repos.map { $0["repo"]?.string }, ["org/repo-a", "org/repo-b"])
        XCTAssertEqual(repos[0]["commit"]?.string, "c1")
        XCTAssertEqual(repos[0]["base"]?.string, "b1")
        XCTAssertEqual(repos[0]["source_branch"]?.string, "feat/x")
        XCTAssertEqual(repos[0]["kind"]?.string, "snapshot")
        XCTAssertEqual(repos[1]["kind"]?.string, "head")
    }

    func testNewThreadAskAndLinks() async {
        let fake = Fake()
        _ = await flow(fake).run()
        let send = fake.calls[3]
        XCTAssertEqual(send.args["workspace"]?.string, "oasis-book")
        XCTAssertEqual(send.args["agent"]?.string, "claude-code")
        XCTAssertEqual(send.args["text"]?.string, "Handed over from Mac mini. Branch feat/x is checked out in: org/repo-a, org/repo-b.\n\nDone: all. Open: none. Next steps: test.")
        XCTAssertEqual(send.args["handoff_from"]?["machine"]?.string, "mini")
        XCTAssertEqual(send.args["handoff_from"]?["thread"]?.string, "t1")
        let done = fake.calls[4].args
        XCTAssertEqual(done["thread"]?.string, "t1")
        XCTAssertEqual(done["to"]?["machine"]?.string, "book")
        XCTAssertEqual(done["to"]?["thread"]?.string, "new1")
    }

    func testNoAgentNoteSkipsTheNoteAndTheLinks() async {
        let fake = Fake()
        let f = flow(fake, thread: nil)
        XCTAssertEqual(f.steps, [.save, .checkout, .newThread])
        let out = await f.run()
        XCTAssertEqual(out, .finished(ThreadRef(machine: "book", id: "new1")))
        XCTAssertEqual(fake.names, ["handoff.save", "handoff.receive", "inbox.send"])
        XCTAssertNil(fake.calls[2].args["handoff_from"])
        XCTAssertEqual(fake.calls[2].args["text"]?.string, "Handed over from Mac mini. Branch feat/x is checked out in: org/repo-a, org/repo-b.")
    }

    func testAFailedStepStopsTheFlowAndShowsTheDaemonText() async {
        for (cmd, step) in [("handoff.save", HandoverStep.save), ("handoff.receive", .checkout), ("inbox.send", .newThread)] {
            let fake = Fake()
            fake.failing[cmd] = "handoff_push_rejected: refs/heads/x"
            let f = flow(fake)
            let out = await f.run()
            XCTAssertEqual(out, .failed(step, "handoff_push_rejected: refs/heads/x"), cmd)
            XCTAssertEqual(f.state(step), .failed("handoff_push_rejected: refs/heads/x"))
            XCTAssertEqual(fake.names.last, cmd, "no later step runs after \(cmd)")
            XCTAssertFalse(fake.names.contains("inbox.handed_over"))
        }
    }

    func testStepsAfterTheFailureStayPending() async {
        let fake = Fake()
        fake.failing["handoff.save"] = "handoff_no_origin"
        let f = flow(fake)
        _ = await f.run()
        XCTAssertEqual(f.state(.note), .done)
        XCTAssertEqual(f.state(.checkout), .pending)
        XCTAssertEqual(f.state(.newThread), .pending)
    }

    func testBothMacsMustBeLive() async {
        let fake = Fake()
        fake.live = ["mini"]
        let out = await flow(fake).run()
        XCTAssertEqual(out, .failed(.note, "MacBook is not connected"))
        XCTAssertTrue(fake.calls.isEmpty)
    }

    func testDirtyTargetYesRetriesWithSaveLocal() async {
        let fake = Fake()
        fake.receives = [JSON.parse(#"{"received":false,"dirty":[{"repo":"org/repo-a","branch":"main","changed":2,"untracked":1}]}"#)!]
        let f = flow(fake)
        var seen: HandoverPrompt?
        f.autoAnswer = { seen = $0; return true }
        let out = await f.run()
        XCTAssertEqual(seen, .dirty(mac: "MacBook", repos: [DirtyRepo(repo: "org/repo-a", branch: "main", changed: 2, untracked: 1)]))
        XCTAssertEqual(out, .finished(ThreadRef(machine: "book", id: "new1")))
        let receives = fake.calls.filter { $0.cmd == "handoff.receive" }
        XCTAssertEqual(receives.count, 2)
        XCTAssertNil(receives[0].args["save_local"])
        XCTAssertEqual(receives[1].args["save_local"]?.bool, true)
        XCTAssertEqual(receives[0].args["repos"], receives[1].args["repos"])
    }

    func testDirtyTargetNoCancelsBeforeTheNewThread() async {
        let fake = Fake()
        fake.receives = [JSON.parse(#"{"received":false,"dirty":[{"repo":"org/repo-a","changed":1,"untracked":0}]}"#)!]
        let f = flow(fake)
        f.autoAnswer = { _ in false }
        let out = await f.run()
        XCTAssertEqual(out, .cancelled)
        XCTAssertEqual(fake.calls.filter { $0.cmd == "handoff.receive" }.count, 1)
        XCTAssertFalse(fake.names.contains("inbox.send"))
        XCTAssertEqual(f.state(.newThread), .pending)
    }

    func testStillDirtyAfterSaveLocalIsAnError() async {
        let fake = Fake()
        let dirty = JSON.parse(#"{"received":false,"dirty":[{"repo":"org/repo-a","changed":1,"untracked":0}]}"#)!
        fake.receives = [dirty, dirty]
        let f = flow(fake)
        f.autoAnswer = { _ in true }
        let out = await f.run()
        guard case .failed(.checkout, _) = out else { return XCTFail("\(out)") }
    }

    func testNoteTimeoutOffersContinueWithoutNote() async {
        let fake = Fake()
        fake.noteResult = .failure(HandoverError.noteTimeout)
        let f = flow(fake)
        var seen: HandoverPrompt?
        f.autoAnswer = { seen = $0; return true }
        let out = await f.run()
        XCTAssertEqual(seen, .noteFailed("The agent did not write the note within 10 minutes"))
        XCTAssertEqual(f.state(.note), .skipped)
        XCTAssertEqual(out, .finished(ThreadRef(machine: "book", id: "new1")))
        // The thread was picked, so the links stay; the note text does not.
        let send = fake.calls.first { $0.cmd == "inbox.send" }!
        XCTAssertEqual(send.args["handoff_from"]?["thread"]?.string, "t1")
        XCTAssertEqual(send.args["text"]?.string, "Handed over from Mac mini. Branch feat/x is checked out in: org/repo-a, org/repo-b.")
        XCTAssertTrue(fake.names.contains("inbox.handed_over"))
    }

    func testNoteFailureThenStopRunsNothingElse() async {
        let fake = Fake()
        fake.noteResult = .failure(Boom())
        let f = flow(fake)
        f.autoAnswer = { _ in false }
        let out = await f.run()
        XCTAssertEqual(out, .failed(.note, "stopped"))
        XCTAssertEqual(fake.names, ["inbox.handoff_note"])
    }

    /// Waits (on the main actor) until `cond` holds.
    private func until(_ cond: () -> Bool) async {
        for _ in 0..<500 where !cond() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(cond(), "timed out")
    }

    func testCancelDuringTheNoteWaitReturnsCancelledAndSavesNothing() async {
        // The sheet's Close: cancel the task, then answer false.
        let fake = Fake()
        fake.noteDelay = 30
        let f = flow(fake)
        let task = Task { await f.run() }
        await until { fake.names == ["inbox.handoff_note"] }
        task.cancel()
        f.answer(false)
        let out = await task.value
        XCTAssertEqual(out, .cancelled)
        XCTAssertFalse(fake.names.contains("handoff.save"))
        XCTAssertNil(f.prompt)
    }

    func testCancelWhileAPromptWaitsResumesIt() async {
        let fake = Fake()
        fake.noteResult = .failure(Boom())
        let f = flow(fake)
        let task = Task { await f.run() }
        await until { f.prompt != nil }
        task.cancel() // no answer: the cancel alone ends the wait
        let out = await task.value
        XCTAssertEqual(out, .cancelled)
        XCTAssertEqual(fake.names, ["inbox.handoff_note"])
    }

    func testCancelAfterTheSaveSendsNoReceive() async {
        let fake = Fake()
        let f = flow(fake)
        var task: Task<HandoverOutcome, Never>?
        fake.onCommand = { if $0 == "handoff.save" { task?.cancel() } }
        task = Task { await f.run() }
        let out = await task!.value
        XCTAssertEqual(out, .cancelled)
        XCTAssertEqual(fake.names, ["inbox.handoff_note", "handoff.save"])
        XCTAssertEqual(f.state(.checkout), .pending)
    }

    func testMarkingTheSourceFailingIsAWarningNotAFailure() async {
        let fake = Fake()
        fake.failing["inbox.handed_over"] = "unknown_thread"
        let f = flow(fake)
        let out = await f.run()
        XCTAssertEqual(out, .finished(ThreadRef(machine: "book", id: "new1")))
        XCTAssertNotNil(f.warning)
        XCTAssertTrue(fake.handedOver.isEmpty)
    }

    func testARepoWithoutAMatchFailsTheCheckOutBeforeAnyCommand() async {
        let fake = Fake()
        let f = HandoverFlow(request: HandoverRequest(source: src, target: dst, sourceLabel: "Mac mini", targetLabel: "MacBook", targetRepos: ["org/other"],
                                                      sourceThread: nil, agent: .claude), backend: fake)
        let out = await f.run()
        XCTAssertEqual(out, .failed(.checkout, "Org/Repo-A is not in this workspace on MacBook"))
        XCTAssertEqual(fake.names, ["handoff.save"])
    }

    // MARK: Pure rules

    func testCleanErrorDropsTheCommandPrefix() {
        XCTAssertEqual(HandoverMath.cleanError("handoff.save: handoff_nothing", cmd: "handoff.save"), "handoff_nothing")
        XCTAssertEqual(HandoverMath.cleanError("Timed out waiting for mini", cmd: "handoff.save"), "Timed out waiting for mini")
    }

    func testAskTextGroupsReposByBranch() {
        let t = HandoverMath.askText(from: "Mac mini", repos: [("a/x", "main"), ("a/y", "dev"), ("a/z", "main")], note: nil)
        XCTAssertEqual(t, "Handed over from Mac mini. Branch main is checked out in: a/x, a/z. Branch dev is checked out in: a/y.")
    }

    func testDefaultAgent() {
        XCTAssertEqual(HandoverMath.defaultAgent(sourceThreadAgent: .antigravity, enabled: [.claude, .antigravity]), .antigravity)
        XCTAssertEqual(HandoverMath.defaultAgent(sourceThreadAgent: .antigravity, enabled: [.claude]), .claude)
        XCTAssertEqual(HandoverMath.defaultAgent(sourceThreadAgent: nil, enabled: [.claude]), .claude)
        XCTAssertNil(HandoverMath.defaultAgent(sourceThreadAgent: .claude, enabled: []))
    }

    private func msg(_ seq: Int, _ sender: InboxMessage.Sender, _ body: String, at: Date = .now) -> InboxMessage {
        InboxMessage(id: "m\(seq)", thread: "t", seq: seq, sender: sender, kind: sender == .owner ? .ask : .reply, body: body, prURL: nil, workedMs: nil,
                     synthesized: false, attachments: [], createdAt: at, readAt: nil)
    }

    private func thread(_ status: ThreadStatus) -> InboxThread {
        Mapper.thread(JSON.parse(#"{"id":"t","workspace":"w","agent":"claude-code","status":"\#(status.rawValue)"}"#)!, machine: "mini")!
    }

    func testNoteStateWaitsForTheRequestThenTheAnswer() {
        let ask = msg(2, .owner, "Write a handoff note for MacBook. The work moves to that Mac on a git branch.")
        let since = Date.now.addingTimeInterval(-5)
        XCTAssertEqual(HandoverMath.noteState(thread: nil, messages: [], since: since), .waiting)
        XCTAssertEqual(HandoverMath.noteState(thread: thread(.queued), messages: [msg(1, .agent, "old reply")], since: since), .waiting)
        XCTAssertEqual(HandoverMath.noteState(thread: thread(.working), messages: [ask], since: since), .waiting)
        XCTAssertEqual(HandoverMath.noteState(thread: thread(.working), messages: [ask, msg(3, .agent, "Done")], since: since), .waiting)
        XCTAssertEqual(HandoverMath.noteState(thread: thread(.replied), messages: [msg(1, .agent, "old reply"), ask], since: since), .waiting)
        XCTAssertEqual(HandoverMath.noteState(thread: thread(.replied), messages: [msg(1, .agent, "old reply"), ask, msg(3, .agent, "Done: x")], since: since), .ready("Done: x"))
        XCTAssertEqual(HandoverMath.noteState(thread: thread(.failed), messages: [ask], since: since), .failed)
    }

    func testNoteStateIgnoresAnOldRequest() {
        let old = msg(2, .owner, "Write a handoff note for MacBook.", at: .now.addingTimeInterval(-3600))
        XCTAssertEqual(HandoverMath.noteState(thread: thread(.replied), messages: [old, msg(3, .agent, "Old note")], since: .now), .waiting)
    }
}
