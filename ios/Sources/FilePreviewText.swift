import Foundation

// Pure helpers for the file preview: which preview a file gets, line splitting and find. Foundation only, so the
// parsers can be compiled and tested outside the app.

enum PreviewKind {
    case markdown, json, html, other

    static func of(_ name: String) -> PreviewKind {
        switch (name as NSString).pathExtension.lowercased() {
        case "md", "markdown": .markdown
        case "json": .json
        case "html", "htm": .html
        default: .other
        }
    }
}

enum Lines {
    /// Splits on LF and CRLF. (`String.split(separator: "\n")` keeps "\r\n" as one Character, so a CRLF file stays one line.)
    static func split(_ text: String) -> [String] {
        var out: [String] = []
        var cur = String.UnicodeScalarView()
        for s in text.unicodeScalars {
            if s == "\n" {
                if cur.last == "\r" { cur.removeLast() }
                out.append(String(cur))
                cur = String.UnicodeScalarView()
            } else {
                cur.append(s)
            }
        }
        if cur.last == "\r" { cur.removeLast() }
        out.append(String(cur))
        return out
    }
}

struct FindMatch: Equatable {
    let line: Int
    /// Offset and length in Characters of the line.
    let start: Int
    let length: Int
}

enum FileFind {
    static let limit = 5000

    /// Case-insensitive matches in file order, at most `limit`.
    static func matches(in lines: [String], query: String) -> [FindMatch] {
        guard !query.isEmpty else { return [] }
        var out: [FindMatch] = []
        for (n, line) in lines.enumerated() {
            var from = line.startIndex
            while from < line.endIndex, let r = line.range(of: query, options: [.caseInsensitive], range: from..<line.endIndex), !r.isEmpty {
                out.append(FindMatch(line: n, start: line.distance(from: line.startIndex, to: r.lowerBound), length: line.distance(from: r.lowerBound, to: r.upperBound)))
                if out.count >= limit { return out }
                from = r.upperBound
            }
        }
        return out
    }
}
