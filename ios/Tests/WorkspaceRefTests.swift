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

    func testSplitList() {
        XCTAssertEqual(AppStore.splitList("127.0.0.1:7879,127.0.0.1:7880"), ["127.0.0.1:7879", "127.0.0.1:7880"])
        XCTAssertEqual(AppStore.splitList("a"), ["a"])
        XCTAssertEqual(AppStore.splitList("a, ,b"), ["a", "b"])
    }
}

@MainActor
final class MacSectionTests: XCTestCase {
    private func ws(_ machine: String, _ id: String) -> Workspace {
        Workspace(id: id, name: id, repo: "local", folder: "/x", machine: machine, repos: [])
    }

    func testEveryPairedMacHasASectionEvenWithNoWorkspaces() {
        let s = macSections([ws("book", "a"), ws("book", "b")], macs: ["book", "mini"])
        XCTAssertEqual(s.map(\.mac), ["book", "mini"])
        XCTAssertEqual(s[0].workspaces.map(\.id), ["a", "b"])
        XCTAssertTrue(s[1].workspaces.isEmpty)
        XCTAssertTrue(s.allSatisfy(\.paired))
    }

    func testPairedOrderWinsAndUnpairedMacsComeLast() {
        let s = macSections([ws("ghost", "g"), ws("mini", "m"), ws("book", "b")], macs: ["mini", "book"])
        XCTAssertEqual(s.map(\.mac), ["mini", "book", "ghost"])
        XCTAssertEqual(s.map(\.paired), [true, true, false])
    }

    func testNoWorkspacesAnywhereStillListsEveryMac() {
        XCTAssertEqual(macSections([], macs: ["book", "mini"]).map(\.mac), ["book", "mini"])
    }
}

@MainActor
final class NewWorkspaceRequestTests: XCTestCase {
    func testPreselectHandsOverOnceThenResets() {
        let store = AppStore()
        store.requestNewWorkspace(on: "mini")
        XCTAssertTrue(store.openNewWorkspace)
        XCTAssertEqual(store.takeNewWorkspaceRequest(), "mini")
        XCTAssertFalse(store.openNewWorkspace)
        XCTAssertNil(store.newWorkspaceMachine)
        XCTAssertNil(store.takeNewWorkspaceRequest())
    }

    func testPlainRequestHasNoPreselect() {
        let store = AppStore()
        store.requestNewWorkspace()
        XCTAssertTrue(store.openNewWorkspace)
        XCTAssertNil(store.takeNewWorkspaceRequest())
    }
}
