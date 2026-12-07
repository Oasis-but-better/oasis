import XCTest
@testable import Oasis

/// The tab bar is Workspace, Agents and Settings, and the app opens on Workspace.
@MainActor
final class NavTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let d = UserDefaults(suiteName: "oasis.navtests.\(UUID().uuidString)")!
        return d
    }

    private let mini = WorkspaceRef(machine: "mini", id: "demo")
    private let book = WorkspaceRef(machine: "book", id: "demo")

    /// Resolves a bare id to the first Mac (mini) that has it.
    private var resolver: NavResolver {
        NavResolver(workspace: { [mini] in $0 == "demo" ? mini : nil })
    }

    func testTabsAreWorkspaceAgentsSettings() {
        XCTAssertEqual(Lane.allCases, [.workspace, .agents, .settings])
        XCTAssertEqual(Lane.agents.title, "Agents")
    }

    func testRepoPagePushesOnTheCurrentLane() {
        let nav = Nav(defaults: defaults())
        nav.push(.repo(workspace: mini, repo: "o/r"))
        XCTAssertEqual(nav.path(.workspace).wrappedValue, [.repo(workspace: mini, repo: "o/r")])
        XCTAssertEqual(nav.path(.agents).wrappedValue, [])
    }

    func testOpensOnWorkspace() {
        XCTAssertEqual(Nav(defaults: defaults()).lane, .workspace)
    }

    func testHomeLandsOnWorkspaceTab() {
        let nav = Nav(defaults: defaults())
        nav.currentWorkspace = WorkspaceRef(machine: "m", id: "gone")
        nav.show(.home)
        XCTAssertEqual(nav.lane, .workspace)
        XCTAssertNil(nav.currentWorkspace)
        XCTAssertEqual(nav.path(.workspace).wrappedValue, [])
    }

    func testShowWorkspacePushesItsPageOnTheList() {
        let nav = Nav(defaults: defaults())
        nav.lane = .agents
        nav.push(.settings(.about))
        nav.show(.workspace(book))
        XCTAssertEqual(nav.lane, .workspace)
        XCTAssertEqual(nav.path(.workspace).wrappedValue, [.workspace(book)])
        XCTAssertEqual(nav.currentWorkspace, book)
    }

    func testWorkspaceGroupsSkipMacsWithoutWorkspaces() {
        func w(_ m: String, _ id: String) -> Workspace { Workspace(id: id, name: id, repo: "o/\(id)", folder: "/w/\(id)", machine: m, repos: []) }
        let groups = workspaceGroups([w("book", "a"), w("gone", "b"), w("book", "c")], macs: ["mini", "book"])
        XCTAssertEqual(groups.map(\.mac), ["book", "gone"])
        XCTAssertEqual(groups[0].workspaces.map(\.id), ["a", "c"])
    }

    // MARK: Launch args

    func testQualifiedWorkspaceArgsNeedNoLookup() {
        let nav = Nav(defaults: defaults(), start: "workspace:book/demo")
        XCTAssertEqual(nav.lane, .workspace)
        XCTAssertEqual(nav.currentWorkspace, book)
        XCTAssertEqual(nav.path(.workspace).wrappedValue, [.workspace(book)])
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
            XCTAssertEqual(nav("repo:\(token)|o/r").initialRepos[want], "o/r")
            XCTAssertEqual(nav("repo:\(token)|o/r").currentWorkspace, want)
            XCTAssertEqual(nav("repo:\(token)|o/r").path(.workspace).wrappedValue, [.workspace(want)])
            var n = nav("workspaceSettings:\(token)")
            XCTAssertEqual(n.path(.workspace).wrappedValue, [.workspace(want), .workspaceSettings(want)])
            n = nav("files:\(token)")
            XCTAssertEqual(n.path(.workspace).wrappedValue, [.workspace(want), .files(workspace: want, path: "")])
            n = nav("commitGraph:\(token)|o/r")
            XCTAssertEqual(n.path(.workspace).wrappedValue, [.workspace(want), .commitGraph(workspace: want, repo: "o/r")])
            n = nav("repoPRs:\(token)|o/r|merged")
            XCTAssertEqual(n.path(.workspace).wrappedValue, [.workspace(want), .repoPRs(workspace: want, repo: "o/r")])
            XCTAssertEqual(n.initialPRState.title, "Merged")
        }
        XCTAssertEqual(nav("lane:settings").lane, .settings)
        XCTAssertEqual(nav("lane:agents").lane, .agents)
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

    // MARK: Deep links

    func testWorkspaceLinksParse() {
        XCTAssertEqual(DeepLink.parse(URL(string: "oasis://workspace?mac=mini&id=demo")!), .workspace(machine: "mini", id: "demo", repo: nil))
        XCTAssertEqual(DeepLink.parse(URL(string: "oasis://workspace?mac=mini&id=demo&repo=o%2Fr")!), .workspace(machine: "mini", id: "demo", repo: "o/r"))
        XCTAssertNil(DeepLink.parse(URL(string: "oasis://thread?mac=mini&id=abc")!))
        XCTAssertNil(DeepLink.parse(URL(string: "oasis://workspace?mac=mini")!))
        XCTAssertEqual(DeepLink.parse(URL(string: "oasis://connect?host=mac.ts.net")!), .connect(host: "mac.ts.net"))
        XCTAssertNil(DeepLink.parse(URL(string: "https://workspace?mac=a&id=b")!))
        XCTAssertEqual(PairedMachine.host(fromLink: URL(string: "oasis://connect?host=mac.ts.net")!), "mac.ts.net")
    }
}
