import Foundation

// An ordered JSON parser for the file preview. `JSONSerialization` returns dictionaries, which lose key order; this
// keeps members in file order and numbers as written. Foundation only.

enum JValue: Sendable {
    case object([JMember])
    case array([JValue])
    case string(String)
    case number(String)
    case bool(Bool)
    case null
}

struct JMember: Sendable {
    let key: String
    let value: JValue
}

struct JSONIssue: Error, Equatable, Sendable {
    let message: String
    let line: Int
    let column: Int
    var text: String { "Line \(line), column \(column): \(message)" }
}

enum OrderedJSON {
    static let maxDepth = 100

    static func parse(_ text: String, maxDepth: Int = OrderedJSON.maxDepth) -> Result<JValue, JSONIssue> {
        var p = Parser(bytes: Array(text.utf8), maxDepth: maxDepth)
        do {
            let v = try p.document()
            return .success(v)
        } catch let f as Parser.Fail {
            return .failure(p.issue(f))
        } catch {
            return .failure(JSONIssue(message: "Unreadable", line: 1, column: 1))
        }
    }

    private struct Parser {
        struct Fail: Error { let offset: Int; let message: String }
        let b: [UInt8]
        let maxDepth: Int
        var i = 0

        init(bytes: [UInt8], maxDepth: Int) {
            b = bytes
            self.maxDepth = maxDepth
            if b.count >= 3, b[0] == 0xEF, b[1] == 0xBB, b[2] == 0xBF { i = 3 }
        }

        func issue(_ f: Fail) -> JSONIssue {
            let end = min(f.offset, b.count)
            var line = 1, col = 1
            for k in 0..<end {
                if b[k] == 0x0A { line += 1; col = 1 } else if b[k] & 0xC0 != 0x80 { col += 1 }
            }
            return JSONIssue(message: f.message, line: line, column: col)
        }

        mutating func document() throws -> JValue {
            let v = try value(depth: 0)
            skipSpace()
            if i < b.count { throw Fail(offset: i, message: "Unexpected content after the value") }
            return v
        }

        mutating func skipSpace() {
            while i < b.count, b[i] == 0x20 || b[i] == 0x0A || b[i] == 0x0D || b[i] == 0x09 { i += 1 }
        }

        func describe(_ at: Int) -> String {
            let c = b[at]
            if c >= 0x80 { return "Unexpected character" }
            if c < 0x20 { return "Unexpected control character" }
            return "Unexpected character '\(Character(Unicode.Scalar(c)))'"
        }

        mutating func value(depth: Int) throws -> JValue {
            skipSpace()
            guard i < b.count else { throw Fail(offset: i, message: "Unexpected end of file") }
            switch b[i] {
            case UInt8(ascii: "{"): return try object(depth: depth + 1)
            case UInt8(ascii: "["): return try array(depth: depth + 1)
            case UInt8(ascii: "\""): return .string(try string())
            case UInt8(ascii: "t"): try literal("true"); return .bool(true)
            case UInt8(ascii: "f"): try literal("false"); return .bool(false)
            case UInt8(ascii: "n"): try literal("null"); return .null
            case UInt8(ascii: "-"), UInt8(ascii: "0")...UInt8(ascii: "9"): return .number(try number())
            default: throw Fail(offset: i, message: describe(i))
            }
        }

        mutating func literal(_ word: String) throws {
            let w = Array(word.utf8)
            for (k, c) in w.enumerated() {
                guard i + k < b.count, b[i + k] == c else { throw Fail(offset: min(i + k, b.count), message: i + k < b.count ? describe(i + k) : "Unexpected end of file") }
            }
            i += w.count
        }

        mutating func number() throws -> String {
            let start = i
            func digits(_ p: inout Int) -> Int {
                let s = p
                while p < b.count, b[p] >= 0x30, b[p] <= 0x39 { p += 1 }
                return p - s
            }
            var p = i
            if b[p] == UInt8(ascii: "-") { p += 1 }
            guard p < b.count, b[p] >= 0x30, b[p] <= 0x39 else { throw Fail(offset: p, message: "Invalid number") }
            if b[p] == 0x30 { p += 1 } else { _ = digits(&p) }
            if p < b.count, b[p] == UInt8(ascii: ".") {
                p += 1
                if digits(&p) == 0 { throw Fail(offset: p, message: "Invalid number") }
            }
            if p < b.count, b[p] == UInt8(ascii: "e") || b[p] == UInt8(ascii: "E") {
                p += 1
                if p < b.count, b[p] == UInt8(ascii: "+") || b[p] == UInt8(ascii: "-") { p += 1 }
                if digits(&p) == 0 { throw Fail(offset: p, message: "Invalid number") }
            }
            i = p
            return String(decoding: b[start..<p], as: UTF8.self)
        }

        func hex4(_ at: Int) -> UInt32? {
            guard at + 4 <= b.count else { return nil }
            var v: UInt32 = 0
            for k in 0..<4 {
                let c = b[at + k]
                let d: UInt32
                switch c {
                case 0x30...0x39: d = UInt32(c - 0x30)
                case 0x41...0x46: d = UInt32(c - 0x41 + 10)
                case 0x61...0x66: d = UInt32(c - 0x61 + 10)
                default: return nil
                }
                v = v << 4 | d
            }
            return v
        }

        mutating func string() throws -> String {
            let open = i
            i += 1
            var buf: [UInt8] = []
            while true {
                guard i < b.count else { throw Fail(offset: open, message: "Unterminated string") }
                let c = b[i]
                if c == UInt8(ascii: "\"") { i += 1; break }
                if c < 0x20 { throw Fail(offset: i, message: "Control character in string") }
                if c != UInt8(ascii: "\\") { buf.append(c); i += 1; continue }
                guard i + 1 < b.count else { throw Fail(offset: i, message: "Unterminated string") }
                let e = b[i + 1]
                switch e {
                case UInt8(ascii: "\""): buf.append(0x22)
                case UInt8(ascii: "\\"): buf.append(0x5C)
                case UInt8(ascii: "/"): buf.append(0x2F)
                case UInt8(ascii: "b"): buf.append(0x08)
                case UInt8(ascii: "f"): buf.append(0x0C)
                case UInt8(ascii: "n"): buf.append(0x0A)
                case UInt8(ascii: "r"): buf.append(0x0D)
                case UInt8(ascii: "t"): buf.append(0x09)
                case UInt8(ascii: "u"):
                    guard var u = hex4(i + 2) else { throw Fail(offset: i, message: "Invalid unicode escape") }
                    var used = 6
                    if (0xD800...0xDBFF).contains(u) {
                        if i + 7 < b.count, b[i + 6] == UInt8(ascii: "\\"), b[i + 7] == UInt8(ascii: "u"),
                           let lo = hex4(i + 8), (0xDC00...0xDFFF).contains(lo) {
                            u = 0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00)
                            used = 12
                        } else { u = 0xFFFD }
                    } else if (0xDC00...0xDFFF).contains(u) { u = 0xFFFD }
                    buf.append(contentsOf: Array(String(Character(Unicode.Scalar(u) ?? "\u{FFFD}")).utf8))
                    i += used
                    continue
                default: throw Fail(offset: i, message: "Invalid escape")
                }
                i += 2
            }
            return String(decoding: buf, as: UTF8.self)
        }

        mutating func object(depth: Int) throws -> JValue {
            if depth > maxDepth { throw Fail(offset: i, message: "Nested deeper than \(maxDepth) levels") }
            i += 1
            var members: [JMember] = []
            skipSpace()
            if i < b.count, b[i] == UInt8(ascii: "}") { i += 1; return .object(members) }
            while true {
                skipSpace()
                guard i < b.count else { throw Fail(offset: i, message: "Unexpected end of file") }
                guard b[i] == UInt8(ascii: "\"") else { throw Fail(offset: i, message: "Expected a string key") }
                let key = try string()
                skipSpace()
                guard i < b.count else { throw Fail(offset: i, message: "Unexpected end of file") }
                guard b[i] == UInt8(ascii: ":") else { throw Fail(offset: i, message: "Expected a colon") }
                i += 1
                members.append(JMember(key: key, value: try value(depth: depth)))
                skipSpace()
                guard i < b.count else { throw Fail(offset: i, message: "Unexpected end of file") }
                if b[i] == UInt8(ascii: ",") {
                    i += 1
                    skipSpace()
                    if i < b.count, b[i] == UInt8(ascii: "}") { throw Fail(offset: i, message: "Trailing comma is not allowed") }
                } else if b[i] == UInt8(ascii: "}") {
                    i += 1
                    return .object(members)
                } else { throw Fail(offset: i, message: "Expected a comma or a closing brace") }
            }
        }

        mutating func array(depth: Int) throws -> JValue {
            if depth > maxDepth { throw Fail(offset: i, message: "Nested deeper than \(maxDepth) levels") }
            i += 1
            var items: [JValue] = []
            skipSpace()
            if i < b.count, b[i] == UInt8(ascii: "]") { i += 1; return .array(items) }
            while true {
                items.append(try value(depth: depth))
                skipSpace()
                guard i < b.count else { throw Fail(offset: i, message: "Unexpected end of file") }
                if b[i] == UInt8(ascii: ",") {
                    i += 1
                    skipSpace()
                    if i < b.count, b[i] == UInt8(ascii: "]") { throw Fail(offset: i, message: "Trailing comma is not allowed") }
                } else if b[i] == UInt8(ascii: "]") {
                    i += 1
                    return .array(items)
                } else { throw Fail(offset: i, message: "Expected a comma or a closing bracket") }
            }
        }
    }
}

// MARK: - Output

extension JValue {
    /// The value as JSON text in file order, indented by two spaces when `pretty`.
    func serialized(pretty: Bool = true) -> String {
        var out = ""
        write(&out, level: 0, pretty: pretty)
        return out
    }

    private func write(_ out: inout String, level: Int, pretty: Bool) {
        func pad(_ n: Int) { if pretty { out.append("\n"); out.append(String(repeating: "  ", count: n)) } }
        switch self {
        case .null: out.append("null")
        case .bool(let b): out.append(b ? "true" : "false")
        case .number(let n): out.append(n)
        case .string(let s): out.append(JValue.quote(s))
        case .array(let items):
            if items.isEmpty { out.append("[]"); return }
            out.append("[")
            for (k, v) in items.enumerated() {
                if k > 0 { out.append(",") }
                pad(level + 1)
                v.write(&out, level: level + 1, pretty: pretty)
            }
            pad(level)
            out.append("]")
        case .object(let members):
            if members.isEmpty { out.append("{}"); return }
            out.append("{")
            for (k, m) in members.enumerated() {
                if k > 0 { out.append(",") }
                pad(level + 1)
                out.append(JValue.quote(m.key))
                out.append(pretty ? ": " : ":")
                m.value.write(&out, level: level + 1, pretty: pretty)
            }
            pad(level)
            out.append("}")
        }
    }

    static func quote(_ s: String) -> String {
        var out = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out.append("\\\"")
            case "\\": out.append("\\\\")
            case "\n": out.append("\\n")
            case "\r": out.append("\\r")
            case "\t": out.append("\\t")
            case "\u{08}": out.append("\\b")
            case "\u{0C}": out.append("\\f")
            default:
                if u.value < 0x20 { out.append(String(format: "\\u%04x", u.value)) } else { out.unicodeScalars.append(u) }
            }
        }
        out.append("\"")
        return out
    }
}

// MARK: - Tree rows

/// One visible line of the tree.
struct JRow: Identifiable {
    enum Kind {
        case container(open: Bool, count: Int, isArray: Bool)
        case leaf
        /// A "show more" line for a container with children past the page.
        case more(remaining: Int, parent: String)
    }
    /// Child indexes from the root joined by "/"; the root is "".
    let id: String
    let depth: Int
    let key: String?
    /// True when `key` is an array index.
    let indexed: Bool
    let value: JValue?
    let kind: Kind
}

enum JSONTree {
    static let pageSize = 200

    /// The rows that show now: expanded containers list up to `pageSize` children (more with `shown`).
    static func rows(_ root: JValue, expanded: Set<String>, shown: [String: Int] = [:]) -> [JRow] {
        var out: [JRow] = []
        add(root, id: "", depth: 0, key: nil, indexed: false, expanded: expanded, shown: shown, into: &out)
        return out
    }

    private static func add(_ v: JValue, id: String, depth: Int, key: String?, indexed: Bool, expanded: Set<String>, shown: [String: Int], into out: inout [JRow]) {
        func childId(_ k: Int) -> String { id.isEmpty ? String(k) : id + "/" + String(k) }
        switch v {
        case .object(let members):
            let open = expanded.contains(id)
            out.append(JRow(id: id, depth: depth, key: key, indexed: indexed, value: v, kind: .container(open: open, count: members.count, isArray: false)))
            guard open else { return }
            let n = min(members.count, shown[id] ?? pageSize)
            for k in 0..<n { add(members[k].value, id: childId(k), depth: depth + 1, key: members[k].key, indexed: false, expanded: expanded, shown: shown, into: &out) }
            if members.count > n { out.append(JRow(id: id + "#more", depth: depth + 1, key: nil, indexed: false, value: nil, kind: .more(remaining: members.count - n, parent: id))) }
        case .array(let items):
            let open = expanded.contains(id)
            out.append(JRow(id: id, depth: depth, key: key, indexed: indexed, value: v, kind: .container(open: open, count: items.count, isArray: true)))
            guard open else { return }
            let n = min(items.count, shown[id] ?? pageSize)
            for k in 0..<n { add(items[k], id: childId(k), depth: depth + 1, key: String(k), indexed: true, expanded: expanded, shown: shown, into: &out) }
            if items.count > n { out.append(JRow(id: id + "#more", depth: depth + 1, key: nil, indexed: false, value: nil, kind: .more(remaining: items.count - n, parent: id))) }
        default:
            out.append(JRow(id: id, depth: depth, key: key, indexed: indexed, value: v, kind: .leaf))
        }
    }
}
