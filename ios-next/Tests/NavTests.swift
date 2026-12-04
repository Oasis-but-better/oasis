import XCTest
@testable import OasisNext

/// The tab bar is Inbox, Workspace, Settings, and the app opens on Inbox.
@MainActor
final class NavTests: XCTestCase {
    func testTabsAreInboxWorkspaceSettings() {
        XCTAssertEqual(Lane.allCases, [.inbox, .workspace, .settings])
    }

    func testOpensOnInbox() {
        XCTAssertEqual(Nav().lane, .inbox)
    }

    func testHomeLandsOnWorkspaceTab() {
        let nav = Nav()
        nav.currentWorkspace = "gone"
        nav.show(.home)
        XCTAssertEqual(nav.lane, .workspace)
        XCTAssertNil(nav.currentWorkspace)
    }
}
