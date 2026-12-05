import XCTest
@testable import Oasis

final class InboxProjectionTests: XCTestCase {
    private func thread(_ id: String, ws: String = "pebble", done: Bool = false, unread: Bool = false, updated: String = "2026-12-03T10:00:00Z") -> JSON {
        JSON.parse("""
        {"id":"\(id)","workspace":"\(ws)","agent":"claude-code","title":"Review PR","status":"replied","done":\(done),"unread":\(unread),
         "last":{"sender":"agent","kind":"reply","preview":"Looks good","at":"\(updated)"},"worked_ms":840000,
         "pr_url":"https://github.com/o/r/pull/7","created_at":"2026-12-03T09:00:00Z","updated_at":"\(updated)"}
        """)!
    }

    func testThreadFromJSON() throws {
        let t = try XCTUnwrap(Mapper.thread(thread("t1", unread: true), machine: "mini"))
        XCTAssertEqual(t.machine, "mini")
        XCTAssertEqual(t.ref, ThreadRef(machine: "mini", id: "t1"))
        XCTAssertEqual(t.agent, .claude)
        XCTAssertEqual(t.status, .replied)
        XCTAssertTrue(t.unread)
        XCTAssertEqual(t.preview, "Looks good")
        XCTAssertEqual(t.workedMs, 840000)
        XCTAssertEqual(t.prURL, "https://github.com/o/r/pull/7")
    }

    func testThreadWithUnknownAgentIsSkipped() {
        let j = JSON.parse(#"{"id":"t","workspace":"w","agent":"codex-x","status":"replied"}"#)!
        XCTAssertNil(Mapper.thread(j, machine: "m"))
    }

    func testMessageFromJSONWithAttachments() throws {
        let j = JSON.parse("""
        {"id":"m1","thread":"t1","seq":2,"sender":"agent","kind":"question","body":"Which?","synthesized":0,"worked_ms":120000,
         "attachments":[{"id":"a1","sha256":"abc","name":"shot.png","mime":"image/png","bytes":1234,"width":600,"height":1300}],
         "created_at":"2026-12-03T10:00:00Z"}
        """)!
        let m = try XCTUnwrap(Mapper.message(j))
        XCTAssertEqual(m.kind, .question)
        XCTAssertEqual(m.sender, .agent)
        XCTAssertFalse(m.synthesized)
        XCTAssertNil(m.readAt)
        XCTAssertEqual(m.attachments.first?.sha256, "abc")
        XCTAssertTrue(m.attachments[0].isImage)
    }

    private func threads(_ list: [JSON], machine: String = "mini") -> [InboxThread] {
        list.compactMap { Mapper.thread($0, machine: machine) }
    }

    func testUnreadCountsPerWorkspaceSkipDone() {
        let all = threads([thread("a", ws: "pebble", unread: true), thread("b", ws: "pebble", unread: true), thread("c", ws: "pebble", done: true, unread: true),
                           thread("d", ws: "oasis", unread: true), thread("e", ws: "oasis")])
        XCTAssertEqual(InboxMath.unreadCounts(all), [WorkspaceRef(machine: "mini", id: "pebble"): 2, WorkspaceRef(machine: "mini", id: "oasis"): 1])
    }

    func testFiltersSpanEveryWorkspace() {
        let all = threads([thread("a", unread: true, updated: "2026-12-03T10:00:00Z"), thread("b", updated: "2026-12-03T11:00:00Z"),
                           thread("c", done: true), thread("x", ws: "oasis", updated: "2026-12-03T12:00:00Z")])
        XCTAssertEqual(InboxMath.list(all, filter: .all).map(\.id), ["x", "b", "a"])
        XCTAssertEqual(InboxMath.list(all, filter: .unread).map(\.id), ["a"])
        XCTAssertEqual(InboxMath.list(all, filter: .done).map(\.id), ["c"])
    }

    func testTheSameThreadJSONFromTwoMachinesGivesTwoRows() {
        let j = thread("t1", unread: true)
        let all = threads([j], machine: "mini") + threads([j], machine: "book")
        XCTAssertEqual(all.map(\.ref).count, 2)
        XCTAssertEqual(Set(all.map(\.ref)).count, 2)
        XCTAssertEqual(InboxMath.list(all, filter: .all).count, 2)
        let counts = InboxMath.unreadCounts(all)
        XCTAssertEqual(counts[WorkspaceRef(machine: "mini", id: "pebble")], 1)
        XCTAssertEqual(counts[WorkspaceRef(machine: "book", id: "pebble")], 1)
    }

    @MainActor func testHubKeepsTwoMachinesApart() throws {
        let hub = InboxHub()
        let all = threads([thread("t1", unread: true)], machine: "mini") + threads([thread("t1")], machine: "book")
        hub.setThreads(all)
        XCTAssertEqual(hub.threads.count, 2)
        XCTAssertEqual(hub.totalUnread, 1)
        hub.apply(message: JSON.parse(#"{"id":"m1","thread":"t1","seq":1,"sender":"agent","kind":"reply","body":"hi","created_at":"2026-12-03T10:00:00Z"}"#)!, machine: "book")
        XCTAssertEqual(hub.messages[ThreadRef(machine: "book", id: "t1")]?.count, 1)
        XCTAssertNil(hub.messages[ThreadRef(machine: "mini", id: "t1")])
    }

    func testMacLabelShowsOnlyWithTwoOrMoreMacs() {
        XCTAssertEqual(InboxMath.rowLabel(agent: "Claude", workspace: "pebble", mac: "Mac mini", multiMac: false), "Claude · pebble")
        XCTAssertEqual(InboxMath.rowLabel(agent: "Claude", workspace: "pebble", mac: "Mac mini", multiMac: true), "Claude · pebble · Mac mini")
        XCTAssertEqual(InboxMath.place(workspace: "pebble", mac: "Mac mini", multiMac: false), "pebble")
        XCTAssertEqual(InboxMath.place(workspace: "pebble", mac: "Mac mini", multiMac: true), "pebble · Mac mini")
    }

    func testWorkspaceAgentFlagsAndPreapproved() throws {
        let j = JSON.parse("""
        {"id":"w","name":"w","folder":"/x","repos":[],"agents":{"claude-code":{"enabled":true},"antigravity":{"enabled":false}},"preapproved":{"checks":true,"push_pr":false}}
        """)!
        let ws = try XCTUnwrap(Mapper.workspace(j, machine: "m"))
        XCTAssertEqual(ws.agentFlags, ["claude-code": true, "antigravity": false])
        XCTAssertTrue(ws.preapprovedChecks)
        XCTAssertFalse(ws.preapprovedPushPR)
        let bare = try XCTUnwrap(Mapper.workspace(JSON.parse(#"{"id":"w2"}"#)!, machine: "m"))
        XCTAssertTrue(bare.agentFlags.isEmpty)
        XCTAssertTrue(bare.preapprovedChecks && bare.preapprovedPushPR)
    }

    func testSessionFromJSON() throws {
        let j = JSON.parse("""
        {"thread":{"id":"t1"},"agent":"antigravity","vendor_session":"abc","folder":"/w","resume_command":"agy --resume abc",
         "runs":[{"id":"r1","state":"ended","outcome":"replied","exit_code":0,"denials":["Bash"],"started_at":"2026-12-03T10:00:00Z"}]}
        """)!
        let s = try XCTUnwrap(Mapper.session(j, machine: "mini"))
        XCTAssertEqual(s.machine, "mini")
        XCTAssertEqual(s.agent, .antigravity)
        XCTAssertEqual(s.runs.first?.denials, ["Bash"])
        XCTAssertEqual(s.resumeCommand, "agy --resume abc")
    }

    func testWorkedLabel() {
        XCTAssertEqual(InboxMath.worked(840_000), "14 min")
        XCTAssertNil(InboxMath.worked(nil))
        XCTAssertEqual(InboxMath.worked(400), "under a minute")
        XCTAssertEqual(InboxMath.worked(45_000), "under a minute")
        XCTAssertEqual(InboxMath.worked(60 * 60_000 * 3), "3 h 0 min")
    }

    func testThreadActivityMapsAndEmptyIsNil() throws {
        let j = JSON.parse(#"{"id":"t","workspace":"w","agent":"antigravity","status":"running","activity":{"text":"Editing src/a.ts","at":"2026-12-05T10:00:00Z"}}"#)!
        XCTAssertEqual(try XCTUnwrap(Mapper.thread(j, machine: "m")).activity, "Editing src/a.ts")
        let e = JSON.parse(#"{"id":"t","workspace":"w","agent":"antigravity","status":"replied","activity":{"text":"","at":"2026-12-05T10:00:00Z"}}"#)!
        XCTAssertNil(try XCTUnwrap(Mapper.thread(e, machine: "m")).activity)
        XCTAssertNil(try XCTUnwrap(Mapper.thread(thread("x"), machine: "m")).activity)
    }

    func testRunWorkedMsNeedsBothEnds() {
        let s = Date(timeIntervalSince1970: 1000)
        var r = InboxSession.Run(id: "r", state: "done", outcome: "replied", exitCode: 0, denials: [], startedAt: s, endedAt: nil)
        XCTAssertNil(r.workedMs)
        r.endedAt = s.addingTimeInterval(90)
        XCTAssertEqual(r.workedMs, 90000)
        XCTAssertEqual(InboxMath.worked(r.workedMs), InboxMath.worked(90000))
    }

    func testBodyUnderSubjectDropsOnlyARepeatedFirstLine() {
        XCTAssertEqual(InboxMath.bodyUnderSubject("Fix it.\n\n## Check\n- a", subject: "Fix it."), "## Check\n- a")
        XCTAssertEqual(InboxMath.bodyUnderSubject("Fix it.", subject: "Fix it."), "")
        XCTAssertEqual(InboxMath.bodyUnderSubject("Other\nFix it.", subject: "Fix it."), "Other\nFix it.")
        XCTAssertEqual(InboxMath.bodyUnderSubject("Fix it.\nmore", subject: nil), "Fix it.\nmore")
    }

    func testSnippetIsOnePlainLine() {
        XCTAssertEqual(InboxMath.snippet("## Where\n- Work **only** in `wt`\n\n| a |\n![x](y)\nDone."), "Where Work only in wt Done.")
    }

    func testMessageAgentAndPages() throws {
        let j = JSON.parse(#"{"id":"m","thread":"t","sender":"agent","kind":"reply","body":"Done","agent":"claude-code","attachments":[{"id":"a","sha256":"s","name":"chart.html","mime":"text/html","bytes":10}]}"#)!
        let m = try XCTUnwrap(Mapper.message(j))
        XCTAssertEqual(m.agent, .claude)
        XCTAssertTrue(m.attachments[0].isPage)
        XCTAssertTrue(m.attachments[0].isVisual)
        XCTAssertFalse(m.attachments[0].isImage)
        let old = try XCTUnwrap(Mapper.message(JSON.parse(#"{"id":"m","thread":"t","sender":"agent","body":"x"}"#)!))
        XCTAssertNil(old.agent)
    }

    func testPagesAreLockedDown() {
        let s = HTMLPageView.lockedDown("<html><head><title>x</title></head><body>hi</body></html>")
        XCTAssertTrue(s.contains("Content-Security-Policy"))
        XCTAssertTrue(s.contains("default-src 'none'"))
        XCTAssertLessThan(s.range(of: "Content-Security-Policy")!.lowerBound, s.range(of: "<title>")!.lowerBound)
        XCTAssertTrue(HTMLPageView.lockedDown("<svg></svg>").hasPrefix("<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\""))
    }
}
