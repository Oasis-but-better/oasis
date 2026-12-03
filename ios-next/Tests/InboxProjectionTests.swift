import XCTest
@testable import OasisNext

final class InboxProjectionTests: XCTestCase {
    private func thread(_ id: String, ws: String = "pebble", done: Bool = false, unread: Bool = false, updated: String = "2026-12-03T10:00:00Z") -> JSON {
        JSON.parse("""
        {"id":"\(id)","workspace":"\(ws)","agent":"claude-code","title":"Review PR","status":"replied","done":\(done),"unread":\(unread),
         "last":{"sender":"agent","kind":"reply","preview":"Looks good","at":"\(updated)"},"worked_ms":840000,
         "pr_url":"https://github.com/o/r/pull/7","created_at":"2026-12-03T09:00:00Z","updated_at":"\(updated)"}
        """)!
    }

    func testThreadFromJSON() throws {
        let t = try XCTUnwrap(Mapper.thread(thread("t1", unread: true)))
        XCTAssertEqual(t.agent, .claude)
        XCTAssertEqual(t.status, .replied)
        XCTAssertTrue(t.unread)
        XCTAssertEqual(t.preview, "Looks good")
        XCTAssertEqual(t.workedMs, 840000)
        XCTAssertEqual(t.prURL, "https://github.com/o/r/pull/7")
    }

    func testThreadWithUnknownAgentIsSkipped() {
        let j = JSON.parse(#"{"id":"t","workspace":"w","agent":"codex-x","status":"replied"}"#)!
        XCTAssertNil(Mapper.thread(j))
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

    func testUnreadCountsPerWorkspaceSkipDone() {
        let all = [thread("a", ws: "pebble", unread: true), thread("b", ws: "pebble", unread: true), thread("c", ws: "pebble", done: true, unread: true),
                   thread("d", ws: "oasis", unread: true), thread("e", ws: "oasis")].compactMap(Mapper.thread)
        XCTAssertEqual(InboxMath.unreadCounts(all), ["pebble": 2, "oasis": 1])
    }

    func testFilters() {
        let all = [thread("a", unread: true, updated: "2026-12-03T10:00:00Z"), thread("b", updated: "2026-12-03T11:00:00Z"),
                   thread("c", done: true), thread("x", ws: "oasis")].compactMap(Mapper.thread)
        XCTAssertEqual(InboxMath.list(all, workspace: "pebble", filter: .all).map(\.id), ["b", "a"])
        XCTAssertEqual(InboxMath.list(all, workspace: "pebble", filter: .unread).map(\.id), ["a"])
        XCTAssertEqual(InboxMath.list(all, workspace: "pebble", filter: .done).map(\.id), ["c"])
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
        let s = try XCTUnwrap(Mapper.session(j))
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
}
