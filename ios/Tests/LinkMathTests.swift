import XCTest
@testable import Oasis

/// The link rule of spec 4.1 item 2, and the chip text of item 4.
final class LinkMathTests: XCTestCase {
    private func ws(_ machine: String, _ id: String = "oasis", repos: [String], archived: Bool = false) -> Workspace {
        Workspace(id: id, name: id, repo: repos.first ?? "local", folder: "/x/\(machine)/\(id)", machine: machine, repos: repos, archived: archived)
    }

    func testKeyIsSortedLowercasedSlugsWithoutLocal() {
        let w = ws("a", repos: ["Zed/Beta", "alpha/One", "local", "local/notes"])
        XCTAssertEqual(LinkMath.key(w), "alpha/one,zed/beta")
        XCTAssertEqual(LinkMath.key(ws("a", repos: ["local"])), "")
        XCTAssertEqual(LinkMath.key(ws("a", repos: [])), "")
    }

    func testTwoMacsWithTheSameRepoSetLink() {
        let list = [ws("mini", repos: ["o/r", "o/s"]), ws("book", repos: ["O/S", "o/R"])]
        let g = LinkMath.groups(list, macOrder: ["mini", "book"])
        XCTAssertEqual(g.count, 1)
        XCTAssertEqual(g[0].members, [WorkspaceRef(machine: "mini", id: "oasis"), WorkspaceRef(machine: "book", id: "oasis")])
    }

    func testMembersFollowPairedMacOrderAndNamesMayDiffer() {
        let list = [ws("mini", "a", repos: ["o/r"]), ws("book", "b", repos: ["o/r"])]
        XCTAssertEqual(LinkMath.groups(list, macOrder: ["book", "mini"])[0].members.map(\.machine), ["book", "mini"])
    }

    func testDifferentRepoSetsDoNotLink() {
        XCTAssertTrue(LinkMath.groups([ws("mini", repos: ["o/r"]), ws("book", repos: ["o/r", "o/s"])], macOrder: ["mini", "book"]).isEmpty)
    }

    func testAnEmptyKeyNeverLinks() {
        XCTAssertTrue(LinkMath.groups([ws("mini", repos: ["local"]), ws("book", repos: ["local"])], macOrder: ["mini", "book"]).isEmpty)
        XCTAssertTrue(LinkMath.groups([ws("mini", repos: []), ws("book", repos: [])], macOrder: ["mini", "book"]).isEmpty)
    }

    func testArchivedWorkspacesNeverLink() {
        XCTAssertTrue(LinkMath.groups([ws("mini", repos: ["o/r"]), ws("book", repos: ["o/r"], archived: true)], macOrder: ["mini", "book"]).isEmpty)
    }

    func testOneMacWithTwoWorkspacesOfTheKeyLinksNoneOfThem() {
        let list = [ws("mini", "a", repos: ["o/r"]), ws("mini", "b", repos: ["o/r"]), ws("book", "c", repos: ["o/r"])]
        XCTAssertTrue(LinkMath.groups(list, macOrder: ["mini", "book"]).isEmpty)
    }

    func testAThirdMacStillLinksWhenOneMacIsAmbiguous() {
        let list = [ws("mini", "a", repos: ["o/r"]), ws("mini", "b", repos: ["o/r"]), ws("book", "c", repos: ["o/r"]), ws("air", "d", repos: ["o/r"])]
        let g = LinkMath.groups(list, macOrder: ["mini", "book", "air"])
        XCTAssertEqual(g.count, 1)
        XCTAssertEqual(g[0].members.map(\.machine), ["book", "air"])
    }

    func testThreeMacsFormOneGroupAndTwoGroupsStayApart() {
        let list = [ws("a", "x", repos: ["o/r"]), ws("b", "x", repos: ["o/r"]), ws("c", "x", repos: ["o/r"]),
                    ws("a", "y", repos: ["o/q"]), ws("b", "y", repos: ["o/q"]), ws("a", "z", repos: ["o/solo"])]
        let g = LinkMath.groups(list, macOrder: ["a", "b", "c"])
        XCTAssertEqual(g.map { $0.members.count }, [3, 2])
    }

    func testGroupNameIsTheCurrentOnesElseTheFirstMacs() {
        let list = [ws("mini", "alpha", repos: ["o/r"]), ws("book", "beta", repos: ["o/r"])]
        let g = LinkMath.groups(list, macOrder: ["mini", "book"])[0]
        XCTAssertEqual(LinkMath.name(of: g, current: WorkspaceRef(machine: "book", id: "beta"), in: list), "beta")
        XCTAssertEqual(LinkMath.name(of: g, current: nil, in: list), "alpha")
        XCTAssertEqual(LinkMath.name(of: g, current: WorkspaceRef(machine: "other", id: "x"), in: list), "alpha")
    }

    func testNameOnAnotherMac() {
        let list = [ws("mini", "demo", repos: ["o/a"]), ws("book", "Demo", repos: ["o/b"]), ws("book", "solo", repos: ["o/c"])]
        XCTAssertTrue(LinkMath.nameExistsElsewhere(list[0], in: list))
        XCTAssertFalse(LinkMath.nameExistsElsewhere(list[2], in: list))
    }

    // MARK: Chip text

    private func status(_ repos: [RepoGitStatus]) -> WorkspaceStatus { WorkspaceStatus(machine: "m", workspace: "w", repos: repos, readAt: nil) }

    func testChipTextForOneRepo() {
        let s = status([RepoGitStatus(repo: "o/r", branch: "feat/x", ahead: 2, behind: 1, changed: 3, untracked: 1)])
        XCTAssertEqual(WorkspaceStatus.chipText(mac: "Mac mini", status: s), "Mac mini · feat/x · 4 changed · ↑2 ↓1")
    }

    func testChipTextShowsTheBranchWhenReposAgreeElseTheCount() {
        let a = RepoGitStatus(repo: "o/a", branch: "main", ahead: 1, changed: 2)
        let b = RepoGitStatus(repo: "o/b", branch: "main", behind: 3, untracked: 5)
        XCTAssertEqual(WorkspaceStatus.chipText(mac: "M", status: status([a, b])), "M · main · 7 changed · ↑1 ↓3")
        var c = b; c.branch = "dev"
        XCTAssertEqual(WorkspaceStatus.chipText(mac: "M", status: status([a, c])), "M · 2 branches · 7 changed · ↑1 ↓3")
    }

    func testChipTextDetachedAndNoReading() {
        XCTAssertEqual(WorkspaceStatus.chipText(mac: "M", status: status([RepoGitStatus(repo: "o/a", branch: nil, detached: true)])), "M · detached · 0 changed · ↑0 ↓0")
        XCTAssertEqual(WorkspaceStatus.chipText(mac: "M", status: nil), "M")
        XCTAssertEqual(WorkspaceStatus.chipText(mac: "M", status: status([])), "M")
    }

    func testStatusMapping() {
        let j = JSON.parse(#"{"workspace":"oasis","repos":[{"repo":"o/r","branch":"main","detached":false,"upstream":"origin/main","ahead":1,"behind":2,"changed":3,"untracked":4,"head":"abc"}],"read_at":"2026-12-04T10:00:00Z"}"#)!
        let s = Mapper.workspaceStatus(j, machine: "mini")!
        XCTAssertEqual(s.ref, WorkspaceRef(machine: "mini", id: "oasis"))
        XCTAssertEqual(s.repos[0].changedTotal, 7)
        XCTAssertNotNil(s.readAt)
        XCTAssertNil(Mapper.workspaceStatus(.obj([:]), machine: "m"))
    }

    func testThreadMapsHandoffLinks() {
        let j = JSON.parse(#"{"id":"t","workspace":"w","agent":"claude-code","handoff_from":{"machine":"mini","thread":"s1"},"handoff_to":{"machine":"book","thread":"n1"}}"#)!
        let t = Mapper.thread(j, machine: "x")!
        XCTAssertEqual(t.handoffFrom?.ref, ThreadRef(machine: "mini", id: "s1"))
        XCTAssertEqual(t.handoffTo?.ref, ThreadRef(machine: "book", id: "n1"))
        XCTAssertNil(Mapper.thread(JSON.parse(#"{"id":"t","workspace":"w","agent":"claude-code"}"#)!, machine: "x")?.handoffFrom)
    }
}
