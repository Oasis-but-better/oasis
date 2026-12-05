import XCTest
@testable import Oasis

@MainActor
final class BlobLoadingTests: XCTestCase {
    func testWebSocketTaskAllowsLargeBlobFrames() {
        let task = DaemonConnection.makeWebSocketTask(url: URL(string: "ws://127.0.0.1:7879")!)
        // A 1 MiB raw blob chunk base64-encoded in JSON is ~1.4 MB; Apple's default is 1 MiB.
        XCTAssertGreaterThan(task.maximumMessageSize, 2 * 1024 * 1024)
        task.cancel()
    }
}
