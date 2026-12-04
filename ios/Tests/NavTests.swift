import XCTest
@testable import Oasis

/// The tab bar is Inbox, Workspace, Settings, and the app opens on Inbox.
@MainActor
final class NavTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let d = UserDefaults(suiteName: "oasis.navtests.\(UUID().uuidString)")!
        return d
    }

    private let mini = WorkspaceRef(machine: "mini", id: "demo")
    private let book = WorkspaceRef(machine: "book", id: "demo")

    /// Resolves a bare id to the first Mac (mini) that has it; threads by id on mini.
    private var resolver: NavResolver {
        NavResolver(workspace: { [mini] in $0 == "demo" ? mini : nil }, thread: { ThreadRef(machine: "mini", id: $0) })
    }

    func testTabsAreInboxWorkspaceSettings() {
        XCTAssertEqual(Lane.allCases, [.inbox, .workspace, .settings])
    }

    func testOpensOnInbox() {
        XCTAssertEqual(Nav(defaults: defaults()).lane, .inbox)
    }

    func testHomeLandsOnWorkspaceTab() {
        let nav = Nav(defaults: defaults())
        nav.currentWorkspace = WorkspaceRef(machine: "m", id: "gone")
        nav.show(.home)
        XCTAssertEqual(nav.lane, .workspace)
        XCTAssertNil(nav.currentWorkspace)
    }

    // MARK: Launch args

    func testQualifiedWorkspaceArgsNeedNoLookup() {
        let nav = Nav(defaults: defaults(), start: "workspace:book/demo")
        XCTAssertEqual(nav.lane, .workspace)
        XCTAssertEqual(nav.currentWorkspace, book)
    }

    func testBareWorkspaceArgWaitsThenResolvesToTheFirstMac() {
        let nav = Nav(defaults: defaults(), start: "workspace:demo")
        XCTAssertEqual(nav.lane, .workspace)
        XCTAssertNil(nav.currentWorkspace)
        nav.resolvePending(resolver)
        XCTAssertEqual(nav.currentWorkspace, mini)
    }

    func testEveryLaunchArgForm() {
        func nav(_ start: String) -> Nav {
            let n = Nav(defaults: defaults(), start: "x")
            n.apply(start: start, resolve: resolver)
            return n
        }
        for token in ["book/demo", "demo"] {
            let want = token == "demo" ? mini : book
            XCTAssertEqual(nav("inbox:\(token)").composeWorkspace, want)
            XCTAssertEqual(nav("inbox:\(token)").lane, .inbox)
            XCTAssertEqual(nav("repo:\(token)|o/r").initialRepos[want], "o/r")
            XCTAssertEqual(nav("repo:\(token)|o/r").currentWorkspace, want)
            var n = nav("workspaceSettings:\(token)")
            XCTAssertEqual(n.path(.workspace).wrappedValue, [.workspaceSettings(want)])
            n = nav("files:\(token)")
            XCTAssertEqual(n.path(.workspace).wrappedValue, [.files(workspace: want, path: "")])
            n = nav("commitGraph:\(token)|o/r")
            XCTAssertEqual(n.path(.workspace).wrappedValue, [.commitGraph(workspace: want, repo: "o/r")])
            n = nav("repoPRs:\(token)|o/r|merged")
            XCTAssertEqual(n.path(.workspace).wrappedValue, [.repoPRs(workspace: want, repo: "o/r")])
            XCTAssertEqual(n.initialPRState.title, "Merged")
        }
        XCTAssertEqual(nav("thread:book/abc").path(.inbox).wrappedValue, [.thread(ThreadRef(machine: "book", id: "abc"))])
        XCTAssertEqual(nav("thread:abc").path(.inbox).wrappedValue, [.thread(ThreadRef(machine: "mini", id: "abc"))])
        XCTAssertEqual(nav("lane:settings").lane, .settings)
        XCTAssertEqual(nav("tab:x").lane, .workspace)
    }

    // MARK: Persisted workspace

    func testStoredQualifiedRefLoads() {
        let d = defaults()
        d.set("book/demo", forKey: Nav.workspaceKey)
        XCTAssertEqual(Nav(defaults: d).currentWorkspace, book)
    }

    func testStoredBareIdResolvesOnceThenIsRewritten() {
        let d = defaults()
        d.set("demo", forKey: Nav.workspaceKey)
        let nav = Nav(defaults: d)
        XCTAssertNil(nav.currentWorkspace)
        nav.resolvePending(resolver)
        XCTAssertEqual(nav.currentWorkspace, mini)
        XCTAssertEqual(d.string(forKey: Nav.workspaceKey), "mini/demo")
    }

    func testQualifiedLaunchArgWinsOverAStoredBareId() {
        let d = defaults()
        d.set("demo", forKey: Nav.workspaceKey)
        let nav = Nav(defaults: d, start: "workspace:book/demo")
        nav.resolvePending(resolver)
        XCTAssertEqual(nav.currentWorkspace, book)
        XCTAssertEqual(d.string(forKey: Nav.workspaceKey), "book/demo")
    }

    func testComposeTargetOrder() {
        func ws(_ m: String, _ id: String) -> Workspace {
            Workspace(id: id, name: id, repo: "local", folder: "/x", machine: m, repos: [])
        }
        let active = [ws("mini", "a"), ws("book", "demo")]
        let a = active[0].ref, demo = active[1].ref
        XCTAssertEqual(Nav.composeTarget(stored: demo, current: a, active: active)?.ref, demo)
        XCTAssertEqual(Nav.composeTarget(stored: nil, current: demo, active: active)?.ref, demo)
        XCTAssertEqual(Nav.composeTarget(stored: WorkspaceRef(machine: "gone", id: "x"), current: nil, active: active)?.ref, a)
        XCTAssertNil(Nav.composeTarget(stored: nil, current: nil, active: []))
    }

    // MARK: Deep links

    func testWorkspaceAndThreadLinksParse() {
        XCTAssertEqual(DeepLink.parse(URL(string: "oasis://workspace?mac=mini&id=demo")!), .workspace(machine: "mini", id: "demo", repo: nil))
        XCTAssertEqual(DeepLink.parse(URL(string: "oasis://workspace?mac=mini&id=demo&repo=o%2Fr")!), .workspace(machine: "mini", id: "demo", repo: "o/r"))
        XCTAssertEqual(DeepLink.parse(URL(string: "oasis://thread?mac=mini&id=abc")!), .thread(machine: "mini", id: "abc"))
        XCTAssertNil(DeepLink.parse(URL(string: "oasis://thread?id=abc")!))
        XCTAssertNil(DeepLink.parse(URL(string: "oasis://workspace?mac=mini")!))
        XCTAssertEqual(DeepLink.parse(URL(string: "oasis://connect?host=mac.ts.net")!), .connect(host: "mac.ts.net"))
        XCTAssertNil(DeepLink.parse(URL(string: "https://workspace?mac=a&id=b")!))
        XCTAssertEqual(PairedMachine.host(fromLink: URL(string: "oasis://connect?host=mac.ts.net")!), "mac.ts.net")
    }
}
