import XCTest
@testable import Oasis

@MainActor
final class BlobLoadingTests: XCTestCase {
    private func makeTempCache() -> (DiskCache, URL) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("oasis-blob-test-\(UUID().uuidString)", isDirectory: true)
        return (DiskCache(root: root), root)
    }

    func testWebSocketTaskAllowsLargeBlobFrames() {
        let task = DaemonConnection.makeWebSocketTask(url: URL(string: "ws://127.0.0.1:7879")!)
        // A 1 MiB raw blob chunk base64-encoded in JSON is ~1.4 MB; Apple's default is 1 MiB.
        XCTAssertGreaterThan(task.maximumMessageSize, 2 * 1024 * 1024)
        task.cancel()
    }

    func testLinkDownAfterAckFailsPendingReadAndRetriesCleanly() async throws {
        let (cache, root) = makeTempCache()
        defer { try? FileManager.default.removeItem(at: root) }

        let hub = BlobHub(cache: cache)
        let sha = String(repeating: "a", count: 64)
        let part1 = Data("hello ".utf8)
        let part2 = Data("world".utf8)

        var attempts = 0
        hub.readChunk = { [weak hub] requestedSha, offset, _, _ in
            attempts += 1
            if attempts == 1 {
                // Simulate ack ok: true having already cleared LiveSync.readHandlers,
                // followed by a socket drop before the state frame arrives.
                Task { @MainActor in
                    hub?.linkDown("mac-1")
                }
                return
            }
            let chunkData = offset == 0 ? part1 : part2
            let eof = offset != 0
            Task { @MainActor in
                hub?.apply(
                    chunk: .obj([
                        "sha256": .string(requestedSha),
                        "mime": .string("text/plain"),
                        "bytes": .number(Double(part1.count + part2.count)),
                        "offset": .number(Double(offset)),
                        "data": .string(chunkData.base64EncodedString()),
                        "eof": .bool(eof),
                    ]),
                    id: "\(requestedSha)|\(offset)"
                )
            }
        }

        do {
            _ = try await hub.data(sha, machine: "mac-1")
            XCTFail("Expected linkDown to fail the pending read")
        } catch {
            // Expected: linkDown failed the pending chunk and cleared inflight.
        }

        let loaded = try await hub.data(sha, machine: "mac-1")
        XCTAssertEqual(loaded, part1 + part2)
        XCTAssertEqual(attempts, 3)
    }

    func testChunkTimeoutFailsHungReadAndAllowsRetry() async throws {
        let (cache, root) = makeTempCache()
        defer { try? FileManager.default.removeItem(at: root) }

        let hub = BlobHub(cache: cache)
        hub.chunkTimeoutSeconds = 0.05
        let sha = String(repeating: "b", count: 64)
        let payload = Data("recovered".utf8)

        var attempts = 0
        hub.readChunk = { [weak hub] requestedSha, offset, _, _ in
            attempts += 1
            if attempts == 1 { return } // Never responds or fails.
            Task { @MainActor in
                hub?.apply(
                    chunk: .obj([
                        "sha256": .string(requestedSha),
                        "mime": .string("text/plain"),
                        "bytes": .number(Double(payload.count)),
                        "offset": .number(Double(offset)),
                        "data": .string(payload.base64EncodedString()),
                        "eof": .bool(true),
                    ]),
                    id: "\(requestedSha)|\(offset)"
                )
            }
        }

        do {
            _ = try await hub.data(sha, machine: "mac-1")
            XCTFail("Expected chunk timeout to fail the hung read")
        } catch {
            // Expected timeout.
        }

        let loaded = try await hub.data(sha, machine: "mac-1")
        XCTAssertEqual(loaded, payload)
        XCTAssertEqual(attempts, 2)
    }
}
