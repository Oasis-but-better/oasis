import XCTest
@testable import Oasis

@MainActor
final class PrReviewTests: XCTestCase {
    private func json(_ s: String) -> JSON { JSON.parse(Data(s.utf8))! }

    func testPrReviewMapperDecodesSignal() {
        let j = json(#"{"id":"ws1|you/app|42|ic-1","workspace":"ws1","repo":"you/app","pr_number":42,"branch":"feat/x","path":"/tmp/wt","author":"alice","url":"https://github.com/you/app/pull/42#issuecomment-1","excerpt":"Please rename this","created_at":"2026-12-12T10:00:00Z"}"#)
        let sig = Mapper.prReview(j)
        XCTAssertNotNil(sig)
        XCTAssertEqual(sig?.id, "ws1|you/app|42|ic-1")
        XCTAssertEqual(sig?.workspace, "ws1")
        XCTAssertEqual(sig?.repo, "you/app")
        XCTAssertEqual(sig?.prNumber, 42)
        XCTAssertEqual(sig?.branch, "feat/x")
        XCTAssertEqual(sig?.path, "/tmp/wt")
        XCTAssertEqual(sig?.author, "alice")
        XCTAssertEqual(sig?.excerpt, "Please rename this")
        XCTAssertNotNil(sig?.url)
        XCTAssertNotNil(sig?.createdAt)
    }

    func testPrReviewMapperRejectsMissingRequiredFields() {
        XCTAssertNil(Mapper.prReview(json(#"{"id":"x","workspace":"ws1"}"#)))
    }

    func testMachineStateDecodesLegacyJSONWithoutPrReviews() throws {
        let legacy = Data(#"{"workspaces":[],"workerClis":{},"tools":{},"settings":null}"#.utf8)
        let decoded = try JSONDecoder().decode(MachineState.self, from: legacy)
        XCTAssertTrue(decoded.prReviews.isEmpty)
        XCTAssertTrue(decoded.workspaces.isEmpty)
    }
}
