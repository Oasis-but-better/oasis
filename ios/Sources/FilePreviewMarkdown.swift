import Foundation

// A small Markdown block parser for the file preview (CommonMark and GitHub tables and task lists, the common
// subset). Inline styles go through `AttributedString(markdown:)`. Never throws; malformed input becomes paragraphs.
// Foundation only.

enum MdAlign: Equatable { case left, center, right }

struct MdItem: Equatable {
    /// nil for a plain item; true or false for a task item.
    var checked: Bool?
    var blocks: [MdBlock]
}

struct MdImage: Equatable {
    var alt: String
    var src: String
}

enum MdBlock: Equatable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case code(lang: String?, text: String)
    case quote([MdBlock])
    case list(ordered: Bool, start: Int, items: [MdItem])
    case table(header: [String], aligns: [MdAlign], rows: [[String]])
    case rule
    /// Consecutive lines that are each only `![alt](src)`.
    case images([MdImage])
}

enum Markdown {
    /// Nesting of quotes and lists past this depth is shown as plain text.
    static let maxDepth = 12
    /// Larger files open in Source.
    static let maxBytes = 300_000

    static func parse(_ text: String) -> [MdBlock] {
        blocks(normalize(prepareHTML(text)), depth: 0)
    }

    // MARK: HTML

    /// HTML as GitHub bodies use it: `<img src alt>` becomes `![alt](src)`, comments go, `<br>` becomes a space, and
    /// every other tag is dropped with its text kept. Fenced code and inline code spans are left alone.
    static func prepareHTML(_ text: String) -> String {
        guard text.contains("<") else { return text }
        var out: [String] = []
        var fence: String?
        var inComment = false
        for line in Lines.split(text) {
            let t = line.trimmingCharacters(in: .whitespaces)
            if let f = fence {
                if t.hasPrefix(f) { fence = nil }
                out.append(line)
                continue
            }
            if !inComment, t.hasPrefix("```") || t.hasPrefix("~~~") {
                fence = String(t.prefix(3))
                out.append(line)
                continue
            }
            var rest = Substring(line)
            var kept = ""
            while !rest.isEmpty {
                if inComment {
                    guard let end = rest.range(of: "-->") else { rest = ""; break }
                    rest = rest[end.upperBound...]
                    inComment = false
                    continue
                }
                guard let lt = rest.firstIndex(where: { $0 == "<" || $0 == "`" }) else { kept += rest; break }
                kept += rest[..<lt]
                rest = rest[lt...]
                if rest.first == "`" {
                    // An inline code span: copied as is, up to the matching run of backticks.
                    let ticks = rest.prefix(while: { $0 == "`" })
                    let after = rest[ticks.endIndex...]
                    if let close = after.range(of: String(ticks)) {
                        kept += rest[..<close.upperBound]
                        rest = rest[close.upperBound...]
                    } else {
                        kept += ticks
                        rest = after
                    }
                    continue
                }
                if rest.hasPrefix("<!--") { inComment = true; rest = rest.dropFirst(4); continue }
                if let tag = htmlTag(rest) {
                    let name = tag.name.lowercased()
                    if name == "img", let src = attribute("src", in: tag.text) {
                        kept += "![\(attribute("alt", in: tag.text) ?? "")](\(src.replacingOccurrences(of: " ", with: "%20")))"
                    } else if name == "br" {
                        kept += " "
                    }
                    rest = rest[tag.text.endIndex...]
                    continue
                }
                kept += "<"
                rest = rest.dropFirst()
            }
            out.append(kept)
        }
        return out.joined(separator: "\n")
    }

    /// A tag at the start of `s`: `<name ...>` or `</name>`. Autolinks such as `<https://...>` are not tags.
    private static func htmlTag(_ s: Substring) -> (name: String, text: Substring)? {
        var i = s.index(after: s.startIndex)
        if i < s.endIndex, s[i] == "/" { i = s.index(after: i) }
        let nameStart = i
        while i < s.endIndex, s[i].isASCII, s[i].isLetter || s[i].isNumber || s[i] == "-" { i = s.index(after: i) }
        guard i > nameStart, s[nameStart].isLetter, i < s.endIndex, s[i] == ">" || s[i] == "/" || s[i] == " " || s[i] == "\t" else { return nil }
        let name = String(s[nameStart..<i])
        var quote: Character?
        var steps = 0
        while i < s.endIndex, steps < 2000 {
            let c = s[i]
            if let q = quote { if c == q { quote = nil } } else if c == "\"" || c == "'" { quote = c } else if c == ">" { return (name, s[..<s.index(after: i)]) }
            i = s.index(after: i)
            steps += 1
        }
        return nil
    }

    /// An attribute's value in a tag: `name="v"`, `name='v'` or `name=v`.
    static func attribute(_ name: String, in tag: Substring) -> String? {
        let pattern = "(?i)(?:^|\\s)" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))"
        guard let re = try? NSRegularExpression(pattern: pattern) else { return nil }
        let str = String(tag)
        guard let m = re.firstMatch(in: str, range: NSRange(str.startIndex..., in: str)) else { return nil }
        for g in 1...3 {
            if let r = Range(m.range(at: g), in: str) { return String(str[r]) }
        }
        return nil
    }

    // MARK: Inline

    static func isAllowed(_ url: URL) -> Bool {
        guard let s = url.scheme?.lowercased() else { return false }
        return s == "http" || s == "https" || s == "mailto"
    }

    /// Inline Markdown to styled text. Images become their alt text; links the system may not open lose the link.
    static func inline(_ s: String) -> AttributedString {
        let prepared = stripImages(s)
        var a = (try? AttributedString(markdown: prepared, options: .init(allowsExtendedAttributes: false, interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible))) ?? AttributedString(prepared)
        var bad: [Range<AttributedString.Index>] = []
        for run in a.runs { if let u = run.link, !isAllowed(u) { bad.append(run.range) } }
        for r in bad { a[r].link = nil }
        return a
    }

    /// `![alt](url)` becomes `alt` (or "image" when the alt is empty). Bounded, so unclosed input stays linear enough.
    static func stripImages(_ s: String) -> String { scanImages(s, keepAlt: true).text }

    /// The images in inline text, and the text without them. A link left empty by its image (a badge) goes too.
    static func splitImages(_ s: String) -> (text: String, images: [MdImage]) {
        let r = scanImages(s, keepAlt: false)
        guard !r.images.isEmpty else { return r }
        let text = r.text.replacingOccurrences(of: #"\[\s*\]\([^)]*\)"#, with: "", options: .regularExpression)
        return (text.trimmingCharacters(in: .whitespaces), r.images)
    }

    private static func scanImages(_ s: String, keepAlt: Bool) -> (text: String, images: [MdImage]) {
        guard s.contains("![") else { return (s, []) }
        var images: [MdImage] = []
        let c = Array(s)
        var out = ""
        var i = 0
        while i < c.count {
            if c[i] == "!", i + 1 < c.count, c[i + 1] == "[" {
                var j = i + 2
                var depth = 1
                while j < c.count, j < i + 502, depth > 0 {
                    if c[j] == "\\" { j += 2; continue }
                    if c[j] == "[" { depth += 1 } else if c[j] == "]" { depth -= 1 }
                    j += 1
                }
                if depth == 0, j <= c.count, j < c.count, c[j] == "(" {
                    let alt = String(c[(i + 2)..<(j - 1)])
                    var k = j + 1
                    var pd = 1
                    while k < c.count, k < j + 2002, pd > 0 {
                        if c[k] == "\\" { k += 2; continue }
                        if c[k] == "(" { pd += 1 } else if c[k] == ")" { pd -= 1 }
                        k += 1
                    }
                    if pd == 0, k <= c.count {
                        if keepAlt { out += alt.isEmpty ? "image" : alt }
                        let inner = String(c[(j + 1)..<(k - 1)]).trimmingCharacters(in: .whitespaces)
                        let src = (inner.split(separator: " ", maxSplits: 1).first.map(String.init) ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "<>"))
                        if !src.isEmpty { images.append(MdImage(alt: alt, src: src)) }
                        i = k
                        continue
                    }
                }
            }
            out.append(c[i])
            i += 1
        }
        return (out, images)
    }

    /// A line that is only `![alt](src)` (an optional title after the source is dropped).
    static func imageLine(_ l: String) -> MdImage? {
        let t = l.trimmingCharacters(in: .whitespaces)
        guard t.hasPrefix("![") , t.hasSuffix(")"), let close = t.range(of: "](") else { return nil }
        let alt = String(t[t.index(t.startIndex, offsetBy: 2)..<close.lowerBound])
        guard !alt.contains("]") else { return nil }
        let inner = String(t[close.upperBound..<t.index(before: t.endIndex)])
        let src = inner.split(separator: " ", maxSplits: 1).first.map(String.init) ?? ""
        let clean = src.trimmingCharacters(in: CharacterSet(charactersIn: "<>"))
        guard !clean.isEmpty, !clean.contains(")") else { return nil }
        return MdImage(alt: alt, src: clean)
    }

    /// A line that is only images, each `![alt](src)`, with spaces between.
    static func imagesLine(_ l: String) -> [MdImage]? {
        let t = l.trimmingCharacters(in: .whitespaces)
        guard t.hasPrefix("![") else { return nil }
        if let one = imageLine(t) { return [one] }
        let r = splitImages(t)
        return !r.images.isEmpty && r.text.allSatisfy(\.isWhitespace) ? r.images : nil
    }

    // MARK: Lines

    static func normalize(_ text: String) -> [String] {
        Lines.split(text).map { line in
            guard line.first == "\t" || line.first == " " else { return line }
            var lead = 0
            var rest = Substring(line)
            while let f = rest.first, f == " " || f == "\t" {
                lead += f == "\t" ? 4 - lead % 4 : 1
                rest = rest.dropFirst()
            }
            return String(repeating: " ", count: lead) + rest
        }
    }

    private static func indent(_ l: String) -> Int {
        var n = 0
        for c in l { if c == " " { n += 1 } else { break } }
        return n
    }

    private static func isBlank(_ l: String) -> Bool { l.allSatisfy { $0 == " " || $0 == "\t" } }

    private static func drop(_ l: String, _ n: Int) -> String {
        var k = 0
        var idx = l.startIndex
        while k < n, idx < l.endIndex, l[idx] == " " { idx = l.index(after: idx); k += 1 }
        return String(l[idx...])
    }

    // MARK: Block starts

    private static func fenceOpen(_ l: String) -> (ch: Character, len: Int, info: String, indent: Int)? {
        let ind = indent(l)
        guard ind <= 3 else { return nil }
        let rest = l.dropFirst(ind)
        guard let ch = rest.first, ch == "`" || ch == "~" else { return nil }
        let len = rest.prefix { $0 == ch }.count
        guard len >= 3 else { return nil }
        let info = rest.dropFirst(len).trimmingCharacters(in: .whitespaces)
        if ch == "`", info.contains("`") { return nil }
        return (ch, len, info, ind)
    }

    private static func heading(_ l: String) -> (Int, String)? {
        let ind = indent(l)
        guard ind <= 3 else { return nil }
        let rest = l.dropFirst(ind)
        let level = rest.prefix { $0 == "#" }.count
        guard (1...6).contains(level) else { return nil }
        let after = rest.dropFirst(level)
        guard after.isEmpty || after.first == " " else { return nil }
        var t = after.trimmingCharacters(in: .whitespaces)
        if t.last == "#" {
            let stripped = t.reversed().drop { $0 == "#" }
            if stripped.isEmpty { t = "" } else if stripped.first == " " { t = String(stripped.reversed()).trimmingCharacters(in: .whitespaces) }
        }
        return (level, t)
    }

    private static func isRule(_ l: String) -> Bool {
        guard indent(l) <= 3 else { return false }
        let t = l.filter { $0 != " " }
        guard t.count >= 3, let f = t.first, f == "-" || f == "*" || f == "_" else { return false }
        return t.allSatisfy { $0 == f }
    }

    private static func quoteStrip(_ l: String) -> String? {
        let ind = indent(l)
        guard ind <= 3 else { return nil }
        let rest = l.dropFirst(ind)
        guard rest.first == ">" else { return nil }
        var r = rest.dropFirst()
        if r.first == " " { r = r.dropFirst() }
        return String(r)
    }

    private struct Marker { let ordered: Bool; let number: Int; let bullet: Character; let contentCol: Int; let rest: String }

    private static func listMarker(_ l: String) -> Marker? {
        let ind = indent(l)
        guard ind <= 3 else { return nil }
        let chars = Array(l.dropFirst(ind))
        guard let f = chars.first else { return nil }
        var len = 0
        var ordered = false
        var number = 0
        var bullet: Character = f
        if f == "-" || f == "+" || f == "*" {
            len = 1
        } else if f.isASCII, f.isNumber {
            var d = 0
            while d < chars.count, d < 9, chars[d].isASCII, chars[d].isNumber { number = number * 10 + Int(String(chars[d]))!; d += 1 }
            guard d > 0, d < chars.count, chars[d] == "." || chars[d] == ")" else { return nil }
            ordered = true
            bullet = chars[d]
            len = d + 1
        } else { return nil }
        guard len == chars.count || chars[len] == " " else { return nil }
        var spaces = 0
        while len + spaces < chars.count, chars[len + spaces] == " " { spaces += 1 }
        let restChars = chars[(len + spaces)...]
        let blank = restChars.isEmpty
        if blank { return Marker(ordered: ordered, number: number, bullet: bullet, contentCol: ind + len + 1, rest: "") }
        if spaces >= 5 { return Marker(ordered: ordered, number: number, bullet: bullet, contentCol: ind + len + 1, rest: String(chars[(len + 1)...])) }
        return Marker(ordered: ordered, number: number, bullet: bullet, contentCol: ind + len + spaces, rest: String(restChars))
    }

    /// Whether a line starts a block. A paragraph is interrupted only by a bullet or by "1."; a list item or quote
    /// is continued lazily unless any marker starts a block (`anyList`).
    private static func startsBlock(_ l: String, depth: Int, anyList: Bool = false) -> Bool {
        if fenceOpen(l) != nil || heading(l) != nil || isRule(l) { return true }
        guard depth < maxDepth else { return false }
        if quoteStrip(l) != nil { return true }
        if let m = listMarker(l), !m.rest.isEmpty || anyList {
            return anyList || !m.ordered || m.number == 1
        }
        return false
    }

    // MARK: Tables

    private static func splitRow(_ l: String) -> [String] {
        var s = l.trimmingCharacters(in: .whitespaces)
        if s.first == "|" { s.removeFirst() }
        var cells: [String] = []
        var cur = ""
        var esc = false
        for c in s {
            if esc { if c != "|" { cur.append("\\") }; cur.append(c); esc = false; continue }
            if c == "\\" { esc = true; continue }
            if c == "|" { cells.append(cur); cur = ""; continue }
            cur.append(c)
        }
        if esc { cur.append("\\") }
        let trailingPipe = s.last == "|" && !s.hasSuffix("\\|")
        if !(trailingPipe && cur.isEmpty) { cells.append(cur) }
        return cells.map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func delimiter(_ l: String) -> [MdAlign]? {
        guard l.contains("-") else { return nil }
        let cells = splitRow(l)
        guard !cells.isEmpty else { return nil }
        var out: [MdAlign] = []
        for c in cells {
            let t = c.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard !t.isEmpty, t.allSatisfy({ $0 == "-" }) else { return nil }
            let l = c.hasPrefix(":"), r = c.hasSuffix(":")
            out.append(l && r ? .center : r ? .right : .left)
        }
        return out
    }

    private static func tableStart(_ lines: [String], _ i: Int) -> [MdAlign]? {
        guard i + 1 < lines.count, lines[i].contains("|"), let al = delimiter(lines[i + 1]) else { return nil }
        return splitRow(lines[i]).count == al.count ? al : nil
    }

    // MARK: Blocks

    private static func blocks(_ lines: [String], depth: Int) -> [MdBlock] {
        var out: [MdBlock] = []
        var i = 0
        let n = lines.count
        while i < n {
            let l = lines[i]
            if isBlank(l) { i += 1; continue }

            if let f = fenceOpen(l) {
                var body: [String] = []
                i += 1
                while i < n {
                    let t = lines[i]
                    if indent(t) <= 3 {
                        let r = t.dropFirst(indent(t))
                        if r.first == f.ch, r.prefix(while: { $0 == f.ch }).count >= f.len, r.drop(while: { $0 == f.ch }).allSatisfy({ $0 == " " }) { i += 1; break }
                    }
                    body.append(drop(t, f.indent))
                    i += 1
                }
                out.append(.code(lang: f.info.split(separator: " ").first.map(String.init), text: body.joined(separator: "\n")))
                continue
            }

            if indent(l) >= 4 {
                var body: [String] = []
                while i < n, indent(lines[i]) >= 4 || isBlank(lines[i]) { body.append(drop(lines[i], 4)); i += 1 }
                while let last = body.last, isBlank(last) { body.removeLast() }
                out.append(.code(lang: nil, text: body.joined(separator: "\n")))
                continue
            }

            if l.trimmingCharacters(in: .whitespaces).hasPrefix("<!--") {
                while i < n, !lines[i].contains("-->") { i += 1 }
                i += 1
                continue
            }

            if indent(l) <= 3, imagesLine(l) != nil {
                var imgs: [MdImage] = []
                while i < n, indent(lines[i]) <= 3, let im = imagesLine(lines[i]) { imgs += im; i += 1 }
                out.append(.images(imgs))
                continue
            }

            if let (level, t) = heading(l) { out.append(.heading(level: level, text: t)); i += 1; continue }
            if isRule(l) { out.append(.rule); i += 1; continue }

            if depth < maxDepth, quoteStrip(l) != nil {
                var inner: [String] = []
                while i < n {
                    if let s = quoteStrip(lines[i]) { inner.append(s); i += 1; continue }
                    if !isBlank(lines[i]), let last = inner.last, !isBlank(last), !startsBlock(lines[i], depth: depth, anyList: true) { inner.append(lines[i]); i += 1; continue }
                    break
                }
                out.append(.quote(blocks(inner, depth: depth + 1)))
                continue
            }

            if depth < maxDepth, let first = listMarker(l) {
                var items: [MdItem] = []
                var j = i
                while j < n, let m = listMarker(lines[j]), m.ordered == first.ordered, m.bullet == first.bullet, !isRule(lines[j]) {
                    var content = [m.rest]
                    var k = j + 1
                    while k < n {
                        let t = lines[k]
                        if isBlank(t) { content.append(""); k += 1; continue }
                        if indent(t) >= m.contentCol { content.append(drop(t, m.contentCol)); k += 1; continue }
                        if let last = content.last, !isBlank(last), !startsBlock(t, depth: depth, anyList: true) { content.append(drop(t, indent(t))); k += 1; continue }
                        break
                    }
                    while let last = content.last, isBlank(last) { content.removeLast() }
                    var checked: Bool?
                    if let f = content.first {
                        for (mark, v) in [("[ ]", false), ("[x]", true), ("[X]", true)] where f == mark || f.hasPrefix(mark + " ") {
                            checked = v
                            content[0] = String(f.dropFirst(mark.count)).trimmingCharacters(in: .whitespaces)
                            break
                        }
                    }
                    items.append(MdItem(checked: checked, blocks: blocks(content, depth: depth + 1)))
                    j = k
                }
                out.append(.list(ordered: first.ordered, start: first.number, items: items))
                i = max(j, i + 1)
                continue
            }

            if let al = tableStart(lines, i) {
                let header = splitRow(l)
                var rows: [[String]] = []
                var j = i + 2
                while j < n, !isBlank(lines[j]), lines[j].contains("|"), !startsBlock(lines[j], depth: depth) {
                    var r = splitRow(lines[j])
                    if r.count > header.count { r = Array(r[0..<header.count]) }
                    while r.count < header.count { r.append("") }
                    rows.append(r)
                    j += 1
                }
                out.append(.table(header: header, aligns: al, rows: rows))
                i = j
                continue
            }

            // Paragraph: always takes its first line, so every pass makes progress.
            var para = [l]
            i += 1
            var setext: Int?
            while i < n {
                let t = lines[i]
                if isBlank(t) { break }
                if indent(t) <= 3 {
                    let s = t.trimmingCharacters(in: .whitespaces)
                    if !s.isEmpty, s.allSatisfy({ $0 == "=" }) { setext = 1; i += 1; break }
                    if !s.isEmpty, s.allSatisfy({ $0 == "-" }) { setext = 2; i += 1; break }
                }
                if startsBlock(t, depth: depth) || tableStart(lines, i) != nil { break }
                para.append(t)
                i += 1
            }
            let text = joinParagraph(para)
            if let level = setext {
                out.append(.heading(level: level, text: text))
            } else {
                // Images inside a paragraph show under its text.
                let (rest, imgs) = splitImages(text)
                if !rest.trimmingCharacters(in: .whitespaces).isEmpty { out.append(.paragraph(imgs.isEmpty ? text : rest)) }
                if !imgs.isEmpty { out.append(.images(imgs)) }
            }
        }
        return out
    }

    /// Soft breaks become spaces; a trailing backslash or two spaces is a hard break.
    private static func joinParagraph(_ lines: [String]) -> String {
        var out = ""
        for (k, raw) in lines.enumerated() {
            var line = Substring(raw.drop { $0 == " " })
            var hard = false
            if line.hasSuffix("\\") { hard = true; line = line.dropLast() } else if line.hasSuffix("  ") { hard = true }
            out += line.trimmingCharacters(in: .whitespaces)
            if k < lines.count - 1 { out += hard ? "\n" : " " }
        }
        return out
    }
}
