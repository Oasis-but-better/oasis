import XCTest
@testable import Oasis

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

    // MARK: HTML and images

    func testHTMLImgBecomesAnImage() {
        let blocks = Markdown.parse(#"<img width="200" alt="Home screen" src="https://github.com/o/r/blob/main/a.png?raw=true">"#)
        XCTAssertEqual(blocks, [.images([MdImage(alt: "Home screen", src: "https://github.com/o/r/blob/main/a.png?raw=true")])])
        XCTAssertEqual(Markdown.parse("<img src='x.png'/>\n<IMG SRC=y.png>"), [.images([MdImage(alt: "", src: "x.png"), MdImage(alt: "", src: "y.png")])])
    }

    func testOtherTagsDropKeepingText() {
        let blocks = Markdown.parse("<details>\n<summary>Logs</summary>\n\nOne<br>two <!-- hidden --> <b>bold</b>\n</details>")
        XCTAssertEqual(blocks, [.paragraph("Logs"), .paragraph("One two  bold")])
        // Autolinks and comparisons are not tags; code is left alone.
        XCTAssertEqual(Markdown.prepareHTML("see <https://x.io> and a < b"), "see <https://x.io> and a < b")
        XCTAssertEqual(Markdown.prepareHTML("use `<img src=a>` here"), "use `<img src=a>` here")
        XCTAssertEqual(Markdown.prepareHTML("```\n<b>x</b>\n```"), "```\n<b>x</b>\n```")
        XCTAssertEqual(Markdown.prepareHTML("a <!-- one\ntwo --> b"), "a \n b")
    }

    func testImagesInATableCellAndParagraph() {
        let row = #"| <img src="https://e.com/1.png" width="200"> | Text ![b](2.png) |"#
        guard case .table(_, _, let rows) = Markdown.parse("| A | B |\n|---|---|\n" + row)[0] else { return XCTFail("not a table") }
        XCTAssertEqual(Markdown.splitImages(rows[0][0]).images, [MdImage(alt: "", src: "https://e.com/1.png")])
        XCTAssertEqual(Markdown.splitImages(rows[0][1]).text, "Text")
        XCTAssertEqual(Markdown.parse("Shot: ![s](s.png) done"), [.paragraph("Shot:  done"), .images([MdImage(alt: "s", src: "s.png")])])
        // A badge: the link left empty by its image goes.
        XCTAssertEqual(Markdown.parse("[![CI](ci.png)](https://ci) Build"), [.paragraph("Build"), .images([MdImage(alt: "CI", src: "ci.png")])])
    }

    func testRelativeImagePathsResolveFromTheFilesFolder() {
        XCTAssertEqual(MdImageSource.resolve("img/a.png", from: "docs/guide.md"), "docs/img/a.png")
        XCTAssertEqual(MdImageSource.resolve("./a.PNG?raw=1", from: "docs/guide.md"), "docs/a.PNG")
        XCTAssertEqual(MdImageSource.resolve("../shots/b%20c.jpg", from: "docs/guide.md"), "shots/b c.jpg")
        XCTAssertEqual(MdImageSource.resolve("/assets/x.gif", from: "docs/guide.md"), "assets/x.gif")
        XCTAssertEqual(MdImageSource.resolve("a.png", from: "README.md"), "a.png")
        XCTAssertNil(MdImageSource.resolve("../../x.png", from: "docs/guide.md"))
        XCTAssertNil(MdImageSource.resolve("notes.txt", from: "README.md"))
        XCTAssertNil(MdImageSource.resolve("https://e.com/a.png", from: "README.md"))
        XCTAssertTrue(MdImageSource.isGitHub(URL(string: "https://raw.githubusercontent.com/o/r/main/a.png")!))
        XCTAssertFalse(MdImageSource.isGitHub(URL(string: "https://example.com/a.png")!))
    }
}
