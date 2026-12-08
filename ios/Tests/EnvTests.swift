import XCTest
@testable import Oasis

@MainActor
final class EnvTests: XCTestCase {
    private func json(_ s: String) -> JSON { JSON.parse(Data(s.utf8))! }

    func testWorkspaceFrameCarriesEnvSummaryPerRepo() {
        let j = json(#"{"id":"w","repos":[{"id":"o/a","path":"/w/a","env":{"files":2,"set":3,"total":8}},{"id":"o/b"}]}"#)
        let ws = Mapper.workspace(j, machine: "m")!
        XCTAssertEqual(ws.repoEnv["o/a"], EnvSummary(files: 2, set: 3, total: 8))
        XCTAssertNil(ws.repoEnv["o/b"])
    }

    func testRepoEnvFrame() {
        let j = json(#"{"workspace":"w","repo":"o/a","read_at":"2026-12-08T10:00:00Z","files":[{"path":".env","template":".env.example","exists":true,"ignored":true,"tracked":false,"keys":[{"key":"A","set":true,"in_template":true,"in_env":true},{"key":"B","set":false,"in_template":true,"in_env":false}]}]}"#)
        let info = Mapper.repoEnv(j)!
        XCTAssertEqual(info.workspace, "w")
        XCTAssertEqual(info.files.count, 1)
        XCTAssertEqual(info.files[0].template, ".env.example")
        XCTAssertTrue(info.files[0].ignored)
        XCTAssertEqual(info.files[0].keys.map(\.key), ["A", "B"])
        XCTAssertEqual(info.files[0].keys.map(\.set), [true, false])
        XCTAssertNil(Mapper.repoEnv(json(#"{"files":[]}"#)))
    }

    func testLabel() {
        XCTAssertEqual(envLabel(EnvSummary(files: 1, set: 3, total: 8)), "3 of 8 set")
    }

    func testCopyPlanAddsChangesAndSkipsEmpty() {
        let plan = envCopyPlan(local: ["A": "1", "B": "old", "C": "x"], remote: ["A": "1", "B": "new", "D": "d", "E": "", "C": ""])
        XCTAssertEqual(plan, [EnvChange(key: "B", value: "new", kind: .changed), EnvChange(key: "D", value: "d", kind: .added)])
    }

    func testChangesWhileHiddenOnlyCountTypedValues() {
        XCTAssertEqual(envChanges(edits: ["A": "x", "B": ""], baseline: nil), ["A": "x"])
    }

    func testChangesAfterRevealCountDifferences() {
        XCTAssertEqual(envChanges(edits: ["A": "1", "B": "2", "C": ""], baseline: ["A": "1", "B": "old"]), ["B": "2"])
    }

    func testDriftListsKeysOnlyOnOneSide() {
        let f = Mapper.repoEnv(json(#"{"workspace":"w","repo":"o/a","files":[{"path":"api/.env","template":"api/.env.example","exists":true,"keys":[{"key":"A","set":true,"in_template":true,"in_env":true},{"key":"B","set":true,"in_template":false,"in_env":true},{"key":"C","set":false,"in_template":true,"in_env":false}]}]}"#))!.files[0]
        XCTAssertEqual(envDrift(f).onlyEnv, ["B"])
        XCTAssertEqual(envDrift(f).onlyTemplate, ["C"])
        XCTAssertEqual(envTemplateName(f), ".env.example")
        XCTAssertEqual(envTemplateName(EnvFileInfo(path: ".env")), ".env.example")
        XCTAssertEqual(envTemplateName(EnvFileInfo(path: ".env", template: ".env.sample")), ".env.sample")
        XCTAssertEqual(envDriftLabel(count: 2, template: ".env.example"), "2 keys not in .env.example")
        XCTAssertEqual(envDriftLabel(count: 1, template: ".env.example"), "1 key not in .env.example")
    }

    func testKeyNames() {
        XCTAssertTrue(isValidEnvKey("API_KEY_2"))
        XCTAssertFalse(isValidEnvKey("2KEY"))
        XCTAssertFalse(isValidEnvKey("a-b"))
        XCTAssertFalse(isValidEnvKey(""))
    }

    func testEnvFileBelongsToTheDeepestRepo() {
        let ws = Workspace(id: "w", name: "w", repo: "o/a", folder: "/w", machine: "m", repos: ["o/a", "o/b"], repoPaths: ["o/a": "/w/a", "o/b": "/w/b"])
        XCTAssertEqual(envRepo(for: "b/.env", in: ws), "o/b")
        XCTAssertEqual(envRepo(for: "a/api/.env", in: ws), "o/a")
        XCTAssertNil(envRepo(for: ".env", in: ws))
    }

    func testEnvRoute() {
        let nav = Nav(defaults: UserDefaults(suiteName: "oasis.envtests.\(UUID().uuidString)")!)
        let r = WorkspaceRef(machine: "mini", id: "demo")
        nav.push(.env(workspace: r, repo: "o/r"))
        XCTAssertEqual(nav.path(.workspace).wrappedValue, [.env(workspace: r, repo: "o/r")])
    }
}
