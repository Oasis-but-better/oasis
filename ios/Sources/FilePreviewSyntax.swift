import Foundation

// Light syntax colouring for the source view: a hand-written tokenizer for comments, strings, numbers and keywords.
// It scans line by line and carries state (block comments, multiline strings, markup tags) to the next line.
// Pure and Foundation only; run it off the main thread.

enum SynKind: UInt8, Sendable { case comment, string, number, keyword }

/// A coloured stretch of one line, in Unicode scalar offsets (`end` exclusive). Plain text has no span.
struct SynSpan: Equatable, Sendable {
    var start: Int
    var end: Int
    var kind: SynKind
}

struct SynLanguage: Sendable {
    typealias S = [Unicode.Scalar]
    var lineComments: [S] = []
    /// `#` starts a comment only after whitespace (shell, YAML), so `$#` and `a#b` stay plain.
    var hashAfterSpace = false
    var blockComments: [(open: S, close: S)] = []
    /// Delimiters whose strings may span lines.
    var multiline: [S] = []
    var quotes: [Unicode.Scalar] = ["\"", "'"]
    /// A single quote is a string only when it holds one character or an escape (C-like `'a'`, not a Rust lifetime).
    var charLiterals = false
    var keywords: Set<String> = []
    var ignoreCase = false
    var markup = false
}

enum Syntax {
    /// Files above this size open without colouring.
    static let maxBytes = 500_000
    /// Lines above this length stay plain.
    static let maxLine = 10_000

    // MARK: Languages

    private static func u(_ s: String) -> SynLanguage.S { Array(s.unicodeScalars) }
    private static func words(_ s: String) -> Set<String> { Set(s.split(separator: " ").map(String.init)) }
    private static let cBlock = [(open: u("/*"), close: u("*/"))]

    private static func make(_ line: [String] = [], block: Bool = true, multi: [String] = [], char: Bool = false, kw: String, ignoreCase: Bool = false) -> SynLanguage {
        var l = SynLanguage()
        l.lineComments = line.map(u)
        l.blockComments = block ? cBlock : []
        l.multiline = multi.map(u)
        l.charLiterals = char
        l.keywords = words(kw)
        l.ignoreCase = ignoreCase
        return l
    }

    private static let jsWords = "break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new return super switch this throw try typeof var void while with yield async await of static get set null undefined true false"
    private static let tsWords = jsWords + " interface type enum implements namespace declare abstract readonly private protected public as is keyof infer never unknown any from"
    private static let js = make(["//"], multi: ["`"], kw: jsWords)
    private static let ts = make(["//"], multi: ["`"], kw: tsWords)
    private static let swift = make(["//"], multi: ["\"\"\""], char: false, kw: "actor any as associatedtype async await break case catch class continue default defer deinit do else enum extension fallthrough false fileprivate final for func guard if import in indirect init inout internal is let nil open operator override private protocol public repeat rethrows return self Self static struct subscript super switch throw throws true try typealias var weak where while some")
    private static let python: SynLanguage = {
        var l = make(block: false, multi: ["\"\"\"", "'''"], kw: "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield None True False self")
        l.lineComments = [u("#")]
        return l
    }()
    private static let ruby: SynLanguage = {
        var l = make(block: false, kw: "alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require puts")
        l.lineComments = [u("#")]
        return l
    }()
    private static let go = make(["//"], multi: ["`"], char: true, kw: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota")
    private static let rust = make(["//"], char: true, kw: "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while")
    private static let java = make(["//"], multi: ["\"\"\""], char: true, kw: "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new null package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false var record")
    private static let kotlin = make(["//"], multi: ["\"\"\""], char: true, kw: "as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while by catch constructor delegate dynamic field file finally get import init param property receiver set setparam value where abstract actual annotation companion const crossinline data enum expect external final infix inline inner internal lateinit noinline open operator out override private protected public reified sealed suspend tailrec vararg")
    private static let c = make(["//"], char: true, kw: "auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while NULL true false bool")
    private static let cpp = make(["//"], multi: [], char: true, kw: "alignas auto bool break case catch char class const constexpr continue decltype default delete do double else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept nullptr operator private protected public register return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void volatile while override final")
    private static let csharp = make(["//"], multi: ["\"\"\""], char: true, kw: "abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while record")
    private static let php = make(["//", "#"], kw: "abstract and array as break case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends final finally fn for foreach function global if implements include include_once instanceof interface isset list match namespace new null or print private protected public require require_once return static switch throw trait true false try unset use var while yield")
    private static let shell: SynLanguage = {
        var l = make(block: false, kw: "if then else elif fi for while until do done case esac in function select return exit export local readonly declare unset shift break continue source alias trap true false")
        l.lineComments = [u("#")]
        l.hashAfterSpace = true
        return l
    }()
    private static let css = make([], kw: "important inherit initial unset none auto")
    private static let scss = make(["//"], kw: "important inherit initial unset none auto")
    private static let sql = make(["--"], kw: "select from where and or not null insert into values update set delete create table alter drop index view join inner left right outer full cross on as group by order having limit offset union all distinct case when then else end is in like between exists primary key foreign references default unique constraint check begin commit rollback true false asc desc with returning", ignoreCase: true)
    private static let yaml: SynLanguage = {
        var l = make(block: false, kw: "true false null yes no on off")
        l.lineComments = [u("#")]
        l.hashAfterSpace = true
        return l
    }()
    private static let toml: SynLanguage = {
        var l = make(block: false, multi: ["\"\"\"", "'''"], kw: "true false")
        l.lineComments = [u("#")]
        l.hashAfterSpace = true
        return l
    }()
    private static let json: SynLanguage = {
        var l = make(block: false, kw: "true false null")
        l.quotes = ["\""]
        return l
    }()
    private static let markup: SynLanguage = {
        var l = SynLanguage()
        l.blockComments = [(open: u("<!--"), close: u("-->"))]
        l.markup = true
        return l
    }()

    static func language(forName name: String) -> SynLanguage? {
        switch (name as NSString).pathExtension.lowercased() {
        case "js", "jsx", "mjs", "cjs": js
        case "ts", "tsx": ts
        case "swift": swift
        case "py": python
        case "rb": ruby
        case "go": go
        case "rs": rust
        case "java": java
        case "kt": kotlin
        case "c", "h": c
        case "cpp", "cc", "hpp": cpp
        case "cs": csharp
        case "php": php
        case "sh", "zsh": shell
        case "css": css
        case "scss": scss
        case "sql": sql
        case "yml", "yaml": yaml
        case "toml": toml
        case "json": json
        case "xml", "html", "htm": markup
        default: nil
        }
    }

    // MARK: Tokenizer

    private enum State: Equatable {
        case normal
        case block(Int)
        case multi(Int)
        case tag
        case tagQuote(Unicode.Scalar)
    }

    /// One span list per line (same count as `lines`).
    static func tokenize(_ lines: [String], language: SynLanguage) -> [[SynSpan]] {
        var state = State.normal
        var out: [[SynSpan]] = []
        out.reserveCapacity(lines.count)
        for line in lines {
            if line.utf8.count > maxLine { out.append([]); continue }
            let (spans, next) = scan(Array(line.unicodeScalars), language, state)
            out.append(spans)
            state = next
        }
        return out
    }

    private static func has(_ s: [Unicode.Scalar], _ p: SynLanguage.S, _ i: Int) -> Bool {
        guard !p.isEmpty, i + p.count <= s.count else { return false }
        for k in 0..<p.count where s[i + k] != p[k] { return false }
        return true
    }

    private static func find(_ s: [Unicode.Scalar], _ p: SynLanguage.S, from: Int, escapes: Bool) -> Int? {
        var i = from
        while i < s.count {
            if escapes, s[i] == "\\" { i += 2; continue }
            if has(s, p, i) { return i }
            i += 1
        }
        return nil
    }

    private static func isIdentChar(_ c: Unicode.Scalar) -> Bool { c == "_" || c == "$" || c.properties.isAlphabetic || (c.value >= 0x30 && c.value <= 0x39) }
    private static func isDigit(_ c: Unicode.Scalar) -> Bool { c.value >= 0x30 && c.value <= 0x39 }

    private static func scan(_ s: [Unicode.Scalar], _ L: SynLanguage, _ start: State) -> ([SynSpan], State) {
        var spans: [SynSpan] = []
        var state = start
        var i = 0
        let n = s.count
        func add(_ a: Int, _ b: Int, _ k: SynKind) { if b > a { spans.append(SynSpan(start: a, end: min(b, n), kind: k)) } }

        /// Scans a quoted string from `i`; returns the offset past its closing quote, or nil when the line ends first.
        func closeQuote(_ q: Unicode.Scalar) -> Int? {
            var j = i + 1
            while j < n {
                if s[j] == "\\" { j += 2; continue }
                if s[j] == q { return j + 1 }
                j += 1
            }
            return nil
        }

        while i < n {
            switch state {
            case .block(let idx):
                let close = L.blockComments[idx].close
                if let p = find(s, close, from: i, escapes: false) { add(i, p + close.count, .comment); i = p + close.count; state = .normal }
                else { add(i, n, .comment); i = n }

            case .multi(let idx):
                let d = L.multiline[idx]
                if let p = find(s, d, from: i, escapes: true) { add(i, p + d.count, .string); i = p + d.count; state = .normal }
                else { add(i, n, .string); i = n }

            case .tagQuote(let q):
                if let p = s[i...].firstIndex(of: q) { add(i, p + 1, .string); i = p + 1; state = .tag }
                else { add(i, n, .string); i = n }

            case .tag:
                let c = s[i]
                if c == ">" { state = .normal; i += 1 }
                else if c == "\"" || c == "'" {
                    if let p = s[(i + 1)...].firstIndex(of: c) { add(i, p + 1, .string); i = p + 1 }
                    else { add(i, n, .string); i = n; state = .tagQuote(c) }
                } else { i += 1 }

            case .normal:
                if L.markup {
                    var matched = false
                    for (k, b) in L.blockComments.enumerated() where has(s, b.open, i) {
                        matched = true
                        if let p = find(s, b.close, from: i + b.open.count, escapes: false) { add(i, p + b.close.count, .comment); i = p + b.close.count }
                        else { add(i, n, .comment); i = n; state = .block(k) }
                        break
                    }
                    if matched { continue }
                    if s[i] == "<", i + 1 < n, s[i + 1].properties.isAlphabetic || s[i + 1] == "/" || s[i + 1] == "?" || s[i + 1] == "!" {
                        var j = i + 1
                        if s[j] == "/" || s[j] == "?" || s[j] == "!" { j += 1 }
                        while j < n, isIdentChar(s[j]) || s[j] == "-" || s[j] == ":" || s[j] == "." { j += 1 }
                        add(i, j, .keyword)
                        i = j
                        state = .tag
                    } else { i += 1 }
                    continue
                }

                for (k, b) in L.blockComments.enumerated() where has(s, b.open, i) {
                    if let p = find(s, b.close, from: i + b.open.count, escapes: false) { add(i, p + b.close.count, .comment); i = p + b.close.count }
                    else { add(i, n, .comment); i = n; state = .block(k) }
                    break
                }
                if i >= n || state != .normal { continue }
                if L.blockComments.contains(where: { has(s, $0.open, i) }) { continue }

                if L.lineComments.contains(where: { lc in
                    has(s, lc, i) && (!L.hashAfterSpace || lc != ["#"] || i == 0 || s[i - 1] == " " || s[i - 1] == "\t")
                }) { add(i, n, .comment); i = n; continue }

                if let k = L.multiline.firstIndex(where: { has(s, $0, i) }) {
                    let d = L.multiline[k]
                    if let p = find(s, d, from: i + d.count, escapes: true) { add(i, p + d.count, .string); i = p + d.count }
                    else { add(i, n, .string); i = n; state = .multi(k) }
                    continue
                }

                let c = s[i]
                if L.quotes.contains(c) {
                    if let e = closeQuote(c) {
                        if c == "'", L.charLiterals {
                            let len = e - i - 2
                            if len == 1 || (len >= 2 && s[i + 1] == "\\" && len <= 10) { add(i, e, .string); i = e } else { i += 1 }
                        } else { add(i, e, .string); i = e }
                    } else if c == "\"" { add(i, n, .string); i = n }
                    else { i += 1 }
                    continue
                }

                if isDigit(c) || (c == "." && i + 1 < n && isDigit(s[i + 1])) {
                    if i == 0 || !isIdentChar(s[i - 1]) {
                        var j = i
                        while j < n {
                            if isIdentChar(s[j]) { j += 1 }
                            else if s[j] == ".", j + 1 < n, isDigit(s[j + 1]) { j += 1 }
                            else { break }
                        }
                        add(i, j, .number)
                        i = j
                        continue
                    }
                }

                if c == "_" || c == "$" || c.properties.isAlphabetic {
                    var j = i + 1
                    while j < n, isIdentChar(s[j]) { j += 1 }
                    var word = String(String.UnicodeScalarView(s[i..<j]))
                    if L.ignoreCase { word = word.lowercased() }
                    if L.keywords.contains(word) { add(i, j, .keyword) }
                    i = j
                    continue
                }
                i += 1
            }
        }
        return (spans, state)
    }
}
