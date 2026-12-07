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
}
