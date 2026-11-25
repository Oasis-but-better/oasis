import Foundation

// MARK: - Loose JSON

/// Any JSON value. Wire frames, events and entities decode into this first, so an unknown event
/// type or an extra field never fails a frame. Typed reads go through the accessors below.
enum JSON: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSON])
    case object([String: JSON])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSON].self) { self = .array(a) }
        else if let o = try? c.decode([String: JSON].self) { self = .object(o) }
        else { self = .null }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    /// A field of an object; nil for a missing key, a JSON null or a non-object.
    subscript(key: String) -> JSON? {
        guard case .object(let o) = self, let v = o[key], v != .null else { return nil }
        return v
    }

    var string: String? { if case .string(let s) = self { return s }; return nil }
    var double: Double? { if case .number(let n) = self { return n }; return nil }
    var int: Int? { double.flatMap { $0.isFinite ? Int($0) : nil } }
    var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
    var array: [JSON]? { if case .array(let a) = self { return a }; return nil }
    var object: [String: JSON]? { if case .object(let o) = self { return o }; return nil }

    var data: Data? { try? JSONEncoder().encode(self) }
    static func parse(_ data: Data) -> JSON? { try? JSONDecoder().decode(JSON.self, from: data) }
    static func parse(_ text: String) -> JSON? { parse(Data(text.utf8)) }

    /// Builds an object, dropping nil values.
    static func obj(_ pairs: KeyValuePairs<String, JSON?>) -> JSON {
        var o: [String: JSON] = [:]
        for (k, v) in pairs { if let v { o[k] = v } }
        return .object(o)
    }
    static func str(_ s: String?) -> JSON? { s.map { .string($0) } }
    static func num(_ n: Int?) -> JSON? { n.map { .number(Double($0)) } }
}

// MARK: - Frames from the daemon

/// One session-log line, exactly as stored. `raw` keeps every field, so the cache and the
/// projectors can read fields this build does not know about yet.
struct LogEvent {
    let seq: Int
    let ts: String
    let session: String
    let type: String
    let raw: JSON

    init?(_ json: JSON) {
        guard let seq = json["seq"]?.int, let session = json["session"]?.string, let type = json["type"]?.string else { return nil }
        self.seq = seq; self.session = session; self.type = type
        ts = json["ts"]?.string ?? ""
        raw = json
    }

    subscript(key: String) -> JSON? { raw[key] }
    var isAgent: Bool { session.hasPrefix("agent:") }
    /// The workspace id of `agent:<workspace>`, or the task number of `worker:<task>`.
    var subject: String { String(session.drop { $0 != ":" }.dropFirst()) }
    var date: Date? { Wire.date(ts) }
}

enum ServerFrame {
    case snapshot(JSON)
    case event(LogEvent)
    case state(entity: String, id: String, value: JSON?)
    case ack(id: String, ok: Bool, error: String?, result: JSON?)
    case dictation(JSON)
    /// Streamed text of the lead's reply. Not stored or replayed; the `assistant_text` event replaces it.
    case delta(session: String, turn: Int, text: String)
    case paired(token: String, machine: JSON)
    case error(code: String, message: String?)
    /// A frame type this build does not know. Ignored, never an error.
    case unknown(String)

    init(_ json: JSON) {
        switch json["type"]?.string ?? "" {
        case "snapshot":
            self = .snapshot(json)
        case "event":
            if let e = json["event"], let ev = LogEvent(e) { self = .event(ev) } else { self = .unknown("event") }
        case "state":
            self = .state(entity: json["entity"]?.string ?? "",
                          id: json["id"]?.string ?? json["id"]?.int.map(String.init) ?? "",
                          value: json["value"])
        case "ack":
            self = .ack(id: json["id"]?.string ?? "", ok: json["ok"]?.bool ?? false, error: json["error"]?.string ?? json["error"]?["code"]?.string,
                          result: json["result"] ?? json["name_hint"].map { .obj(["name_hint": $0]) } ?? json["error"]?["name_hint"].map { .obj(["name_hint": $0]) })
        case "dictation":
            self = .dictation(json)
        case "delta":
            if let s = json["session"]?.string, let t = json["text"]?.string { self = .delta(session: s, turn: json["turn"]?.int ?? 0, text: t) } else { self = .unknown("delta") }
        case "paired":
            self = .paired(token: json["token"]?.string ?? "", machine: json["machine"] ?? .null)
        case "error":
            self = .error(code: json["code"]?.string ?? "error", message: json["message"]?.string)
        case let other:
            self = .unknown(other)
        }
    }
}

// MARK: - Frames and commands from the app

enum ClientFrame {
    /// `token` is nil on the tailnet: the daemon checks the connection's Tailscale identity instead.
    static func hello(token: String?, version: String, cursors: [String: Int]) -> JSON {
        .obj(["type": .string("hello"), "token": JSON.str(token), "app_version": .string(version),
              "cursors": .object(cursors.mapValues { .number(Double($0)) })])
    }
}

/// A command from the app: `{"type":"command","id","cmd","args"}`. It keeps its `id` for good,
/// so a repeat after a reconnect gets the daemon's first result.
struct OutCommand: Codable, Identifiable {
    let id: String
    let machine: String
    let cmd: String
    let args: JSON
    let created: Date

    init(machine: String, cmd: String, args: JSON) {
        id = UUID().uuidString.lowercased()
        self.machine = machine; self.cmd = cmd; self.args = args; created = .now
    }

    var frame: JSON { .object(["type": .string("command"), "id": .string(id), "cmd": .string(cmd), "args": args]) }
    var queueable: Bool { Wire.queueable.contains(cmd) }
}

enum Wire {
    /// docs/protocol.md "Queues while away" = Yes (`QUEUEABLE_COMMANDS` in daemon/src/contract/commands.ts).
    static let queueable: Set<String> = ["chat.send", "ask.answer", "approval.allow", "approval.deny", "task.note",
                                         "task.approve", "task.deny", "task.steer", "pr.request_changes", "attachment.upload"]

    private static func formatter(_ options: ISO8601DateFormatter.Options) -> ISO8601DateFormatter {
        let f = ISO8601DateFormatter(); f.formatOptions = options; return f
    }

    static func date(_ s: String) -> Date? {
        formatter([.withInternetDateTime]).date(from: s) ?? formatter([.withInternetDateTime, .withFractionalSeconds]).date(from: s)
    }
}
