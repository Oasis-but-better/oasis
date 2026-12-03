import XCTest
@testable import OasisNext

final class MarkdownTests: XCTestCase {
    func testImageLinesBecomeOneImagesBlock() {
        let blocks = Markdown.parse("### Evidence\n![Home](oasis-blob:aa11)\n![Repo view](oasis-blob:bb22)\n\nDone.")
        XCTAssertEqual(blocks.count, 3)
        XCTAssertEqual(blocks[1], .images([MdImage(alt: "Home", src: "oasis-blob:aa11"), MdImage(alt: "Repo view", src: "oasis-blob:bb22")]))
    }

    func testImageWithTitleAndEmptyAlt() {
        XCTAssertEqual(Markdown.imageLine("![](oasis-blob:x \"title\")"), MdImage(alt: "", src: "oasis-blob:x"))
        XCTAssertNil(Markdown.imageLine("see ![x](y) here"))
    }

    func testInlineImageStaysAltText() {
        // The file preview never loads images: an image inside prose is its alt text.
        XCTAssertEqual(String(Markdown.inline("a ![shot](x.png) b").characters), "a shot b")
        XCTAssertEqual(String(Markdown.inline("![](x.png)").characters), "image")
    }

    func testTaskItems() {
        let blocks = Markdown.parse("- [x] one\n- [ ] two\n- plain")
        guard case .list(_, _, let items) = blocks[0] else { return XCTFail("not a list") }
        XCTAssertEqual(items.map(\.checked), [true, false, nil])
    }

    func testTable() {
        let blocks = Markdown.parse("| A | B |\n|---|:-:|\n| 1 | 2 |\n| 3 | 4 |")
        XCTAssertEqual(blocks, [.table(header: ["A", "B"], aligns: [.left, .center], rows: [["1", "2"], ["3", "4"]])])
    }

    func testCodeAndQuote() {
        let blocks = Markdown.parse("```swift\nlet x = 1\n```\n\n> quoted")
        XCTAssertEqual(blocks[0], .code(lang: "swift", text: "let x = 1"))
        XCTAssertEqual(blocks[1], .quote([.paragraph("quoted")]))
    }

    func testLinksKeepOnlyAllowedSchemes() {
        let a = Markdown.inline("[ok](https://example.com) [bad](javascript:alert(1))")
        let links = a.runs.compactMap(\.link)
        XCTAssertEqual(links.map(\.absoluteString), ["https://example.com"])
    }

    func testPRLink() {
        let pr = PRLink(string: "https://github.com/pebble/pebble-swift/pull/42")
        XCTAssertEqual(pr?.number, 42)
        XCTAssertEqual(pr?.repo, "pebble-swift")
        XCTAssertNil(PRLink(string: "https://example.com/pebble/pebble-swift/pull/42"))
        XCTAssertEqual(PRLink(markdownLink: "[#42 Fix](https://github.com/o/r/pull/42)")?.number, 42)
        XCTAssertNil(PRLink(markdownLink: "plain text"))
    }
}
