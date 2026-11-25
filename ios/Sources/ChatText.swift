import SwiftUI

/// Renders the Markdown an LLM writes: headings, bullet and numbered lists, code blocks and
/// paragraphs, with inline bold, italics, links and `code` in DM Mono.
struct Markdown: View {
    let text: String
    var size: CGFloat = 16
    var color: Color = T.ink

    var body: some View {
        VStack(alignment: .leading, spacing: size * 0.6) {
            ForEach(Array(Self.blocks(text).enumerated()), id: \.offset) { _, block in
                view(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    enum Block {
        case heading(String)
        case bullet(String)
        case numbered(String, String)
        case code(String)
        case paragraph(String)
    }

    @ViewBuilder private func view(_ block: Block) -> some View {
        switch block {
        case .heading(let s):
            Text(inline(s)).font(.sans(size, .semibold)).foregroundStyle(color).padding(.top, size * 0.2)
        case .bullet(let s):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("•").font(.sans(size)).foregroundStyle(T.ink3)
                Text(inline(s)).font(.sans(size)).foregroundStyle(color).lineSpacing(3)
            }
        case .numbered(let n, let s):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(n).font(.sans(size)).foregroundStyle(T.ink3).monospacedDigit()
                Text(inline(s)).font(.sans(size)).foregroundStyle(color).lineSpacing(3)
            }
        case .code(let s):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(s).font(.mono(size - 2)).foregroundStyle(T.codeInk).padding(12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.codeBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        case .paragraph(let s):
            Text(inline(s)).font(.sans(size)).foregroundStyle(color).lineSpacing(3)
        }
    }

    private func inline(_ s: String) -> AttributedString {
        var out = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        for run in out.runs where run.inlinePresentationIntent?.contains(.code) == true {
            out[run.range].font = .mono(size - 1)
            out[run.range].foregroundColor = T.codeInk
            out[run.range].backgroundColor = T.codeBg
        }
        return out
    }

    /// Splits `text` into blocks. Consecutive plain lines join into one paragraph.
    static func blocks(_ text: String) -> [Block] {
        var out: [Block] = []
        var para: [String] = []
        var code: [String]?
        func flush() { if !para.isEmpty { out.append(.paragraph(para.joined(separator: " "))); para = [] } }
        for raw in text.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") {
                if let c = code { out.append(.code(c.joined(separator: "\n"))); code = nil } else { flush(); code = [] }
                continue
            }
            if code != nil { code?.append(raw); continue }
            if line.isEmpty { flush(); continue }
            let hashes = line.prefix { $0 == "#" }.count
            if (1...6).contains(hashes), line.dropFirst(hashes).hasPrefix(" ") { flush(); out.append(.heading(String(line.dropFirst(hashes + 1)))); continue }
            if line.hasPrefix("- ") || line.hasPrefix("* ") { flush(); out.append(.bullet(String(line.dropFirst(2)))); continue }
            let digits = line.prefix { $0.isNumber }
            if !digits.isEmpty, line.dropFirst(digits.count).hasPrefix(". ") { flush(); out.append(.numbered("\(digits).", String(line.dropFirst(digits.count + 2)))); continue }
            para.append(line)
        }
        if let c = code { out.append(.code(c.joined(separator: "\n"))) }
        flush()
        return out
    }
}

/// How the chat writes times. Dividers get shorter as they age: today is just the time,
/// this week adds the weekday, and older days show only the date.
enum ChatDate {
    private static let clockIn: DateFormatter = { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f }()

    /// `14:02` → `2:02 PM` in the user's locale.
    static func clock(_ hhmm: String) -> String {
        guard let d = clockIn.date(from: hhmm) else { return hhmm }
        return d.formatted(date: .omitted, time: .shortened)
    }

    /// The divider's day part (nil for today) and time part (nil once the date is enough).
    static func divider(_ date: Date, now: Date = .now) -> (day: String?, time: String?) {
        let cal = Calendar.current
        let time = date.formatted(date: .omitted, time: .shortened)
        if cal.isDateInToday(date) { return (nil, time) }
        if cal.isDateInYesterday(date) { return ("Yesterday", time) }
        let days = cal.dateComponents([.day], from: cal.startOfDay(for: date), to: cal.startOfDay(for: now)).day ?? 0
        if days < 7 { return (date.formatted(.dateTime.weekday(.wide)), time) }
        if cal.isDate(date, equalTo: now, toGranularity: .year) { return (date.formatted(.dateTime.day().month(.abbreviated)), nil) }
        return (date.formatted(.dateTime.day().month(.abbreviated).year()), nil)
    }
}

/// PR references the chat projector writes. Oasis ids become GitHub numbers ("#8") only when a row draws,
/// because the log can be read before the PRs arrive.
enum ChatText {
    /// An invisible separator marks a projector-made reference, so the lead's own "#7" is never rewritten.
    private static let mark = "\u{2063}"

    static func prRef(_ id: Int) -> String { "#\(mark)\(id)" }

    static func prRefs(_ text: String, _ label: (Int) -> String) -> String {
        guard text.contains(mark) else { return text }
        var out = text
        while let r = out.range(of: #"#\#(mark)(\d+)"#, options: .regularExpression) {
            let id = Int(out[r].dropFirst(1 + mark.count)) ?? 0
            out.replaceSubrange(r, with: label(id))
        }
        return out
    }
}

extension String {
    /// The text without a leading list marker ("- ", "* ", "• ", "1. ", "2) "): for rows the app already bullets or numbers.
    var withoutListMarker: String {
        replacingOccurrences(of: "^\\s*(?:[-*•]|\\d+[.)])\\s+", with: "", options: .regularExpression)
    }
}
