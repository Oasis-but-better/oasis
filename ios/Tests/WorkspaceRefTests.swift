import XCTest
@testable import Oasis

/// A workspace in the app is (machine id, workspace id). Two Macs can hold the same id.
@MainActor
final class WorkspaceRefTests: XCTestCase {
    private func ws(_ machine: String, _ id: String = "demo", archived: Bool = false) -> Workspace {
        Workspace(id: id, name: id, repo: "local", folder: "/x/\(machine)", machine: machine, repos: [], archived: archived)
    }

    func testKeyRoundTrip() throws {
        let r = WorkspaceRef(machine: "mac-mini-dev", id: "demo")
        XCTAssertEqual(r.key, "mac-mini-dev/demo")
        XCTAssertEqual(WorkspaceRef(key: r.key), r)
        let t = ThreadRef(machine: "m", id: "3f2a-uuid")
        XCTAssertEqual(ThreadRef(key: t.key), t)
        let data = try JSONEncoder().encode(r)
        XCTAssertEqual(try JSONDecoder().decode(WorkspaceRef.self, from: data), r)
    }

    func testBareOrBrokenKeysDoNotParse() {
        for bad in ["demo", "", "/demo", "mac/", "a/b/c"] { XCTAssertNil(WorkspaceRef(key: bad), bad) }
    }

    func testBareIdResolvesToTheFirstActiveWorkspaceInPairedMacOrder() {
        let list = [ws("book"), ws("mini"), ws("mini", "other"), ws("zeta", "solo", archived: true)]
        let active = list.filter { !$0.archived }
        XCTAssertEqual(AppStore.resolveBare("demo", in: active, machines: ["mini", "book"]), WorkspaceRef(machine: "mini", id: "demo"))
        XCTAssertEqual(AppStore.resolveBare("demo", in: active, machines: ["book", "mini"]), WorkspaceRef(machine: "book", id: "demo"))
        XCTAssertEqual(AppStore.resolveBare("other", in: active, machines: ["book", "mini"]), WorkspaceRef(machine: "mini", id: "other"))
        XCTAssertNil(AppStore.resolveBare("solo", in: active, machines: ["zeta"]))
        XCTAssertNil(AppStore.resolveBare("nope", in: active, machines: ["mini"]))
    }

    func testStoreKeepsTwoMacsWithTheSameIdApart() {
        let store = AppStore()
        store.workspaces = [ws("mini"), ws("book")]
        XCTAssertEqual(store.workspace(WorkspaceRef(machine: "mini", id: "demo"))?.folder, "/x/mini")
        XCTAssertEqual(store.workspace(WorkspaceRef(machine: "book", id: "demo"))?.folder, "/x/book")
        XCTAssertNil(store.workspace(WorkspaceRef(machine: "gone", id: "demo")))
    }

    func testUnreadCountsKeepTwoMacsApart() {
        func t(_ m: String, _ id: String, unread: Bool) -> InboxThread {
            Mapper.thread(JSON.parse(#"{"id":"\#(id)","workspace":"demo","agent":"claude-code","status":"replied","unread":\#(unread)}"#)!, machine: m)!
        }
        let counts = InboxMath.unreadCounts([t("mini", "a", unread: true), t("mini", "b", unread: true), t("book", "c", unread: true), t("book", "d", unread: false)])
        XCTAssertEqual(counts[WorkspaceRef(machine: "mini", id: "demo")], 2)
        XCTAssertEqual(counts[WorkspaceRef(machine: "book", id: "demo")], 1)
        XCTAssertEqual(counts.count, 2)
    }

    func testSplitList() {
        XCTAssertEqual(AppStore.splitList("127.0.0.1:7879,127.0.0.1:7880"), ["127.0.0.1:7879", "127.0.0.1:7880"])
        XCTAssertEqual(AppStore.splitList("a"), ["a"])
        XCTAssertEqual(AppStore.splitList("a, ,b"), ["a", "b"])
    }
}
