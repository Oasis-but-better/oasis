import XCTest
@testable import Oasis

final class AgentHostTests: XCTestCase {
    private func ws(_ text: String) -> Workspace? {
        JSON.parse(text).flatMap { Mapper.workspace($0, machine: "mac") }
    }

    func testHostStatusFromTheDaemon() throws {
        let w = try XCTUnwrap(ws(#"{"id":"a","name":"A","folder":"/a","repos":[],"hosts":{"claude":true},"host_status":{"claude":{"on":true,"running":true,"url":"https://claude.ai/code?environment=env_1"},"agy":{"on":true,"running":false}}}"#))
        XCTAssertEqual(w.claude.phase, .running)
        XCTAssertEqual(w.openURL(.claude).absoluteString, "https://claude.ai/code?environment=env_1")
        XCTAssertEqual(w.agy.phase, .starting)
        XCTAssertEqual(w.openURL(.agy).absoluteString, "https://antigravity.google.com")
    }

    func testFallbacks() throws {
        let w = try XCTUnwrap(ws(#"{"id":"a","name":"A","folder":"/a","repos":[],"hosts":{"claude":true},"host_status":{"claude":{"on":true,"running":false,"error":"Workspace not trusted"},"agy":{"on":false,"running":false}}}"#))
        XCTAssertEqual(w.claude.phase, .failed("Workspace not trusted"))
        XCTAssertEqual(w.openURL(.claude).absoluteString, "https://claude.ai/code")
        XCTAssertEqual(w.agy.phase, .off)
        let bare = try XCTUnwrap(ws(#"{"id":"b","name":"B","folder":"/b","repos":[]}"#))
        XCTAssertEqual(bare.claude.phase, .off)
    }

    /// The line under a switch: only an error, or "Starting…" while a host comes up.
    func testDetailLine() {
        XCTAssertNil(AgentHost().detail(pending: nil, failure: nil))
        XCTAssertNil(AgentHost(on: true, running: true, instance: "mini").detail(pending: nil, failure: nil))
        XCTAssertEqual(AgentHost(on: true).detail(pending: nil, failure: nil), "Starting…")
        XCTAssertEqual(AgentHost(on: true, error: "Workspace not trusted").detail(pending: nil, failure: nil), "Workspace not trusted")
        XCTAssertEqual(AgentHost().detail(pending: true, failure: nil), "Starting…")
        XCTAssertNil(AgentHost(on: true, running: true).detail(pending: false, failure: nil))
        XCTAssertEqual(AgentHost().detail(pending: nil, failure: "Not connected"), "Not connected")
    }

    func testBrandGlyphs() {
        XCTAssertEqual(Agent.claude.icon, "claudecode")
        XCTAssertEqual(Agent.agy.icon, "antigravity")
        XCTAssertEqual(Provider.claude.icon, "claudecode")
    }

    func testMachineHostServingAndStatusDecoding() throws {
        let settings = try XCTUnwrap(JSON.parse(#"{"serve_claude":true,"serve_agy":false}"#))
        XCTAssertEqual(Mapper.hostServing(settings), HostServing(claude: true, agy: false))

        let status = try XCTUnwrap(JSON.parse(#"{"claude":{"on":true,"running":2,"total":3},"agy":{"on":true,"running":true,"instance":"Mac-Studio"}}"#))
        let decoded = Mapper.machineHostStatus(status)
        XCTAssertEqual(decoded.claude, .init(on: true, running: 2, total: 3))
        XCTAssertEqual(decoded.agy, .init(on: true, running: true, instance: "Mac-Studio"))
    }

    func testOpenSessionResultDecoding() throws {
        let claude = try XCTUnwrap(JSON.parse(#"{"url":"https://claude.ai/code?environment=env_9","harness":"claude","folder":"/w/pebble"}"#))
        let cRes = try XCTUnwrap(Mapper.openSessionResult(claude))
        XCTAssertEqual(cRes.harness, .claude)
        XCTAssertEqual(cRes.url.absoluteString, "https://claude.ai/code?environment=env_9")
        XCTAssertEqual(cRes.folder, "/w/pebble")

        let agy = try XCTUnwrap(JSON.parse(#"{"url":"https://antigravity.google.com","harness":"agy","instance":"Mini","folder":"/w/pebble","note":"Pick instance Mini, folder /w/pebble"}"#))
        let aRes = try XCTUnwrap(Mapper.openSessionResult(agy))
        XCTAssertEqual(aRes.harness, .agy)
        XCTAssertEqual(aRes.instance, "Mini")
        XCTAssertEqual(aRes.note, "Pick instance Mini, folder /w/pebble")
    }
}
