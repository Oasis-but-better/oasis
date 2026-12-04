import SwiftUI

// The Inbox lane: threads between the owner and agents running on the Mac (docs/protocol.md "Inbox").

// MARK: - Models

enum ThreadStatus: String { case queued, working, replied, question, failed, stopped }

struct InboxAttachment: Identifiable, Hashable {
    let id: String
    let sha256: String
    var name: String
    var mime: String
    var bytes: Int
    var width: Int?
    var height: Int?
    var isImage: Bool { mime.hasPrefix("image/") }
}

struct InboxMessage: Identifiable, Hashable {
    enum Sender: String { case owner, agent, system }
    enum Kind: String { case ask, reply, question, note }
    let id: String
    var thread: String
    var seq: Int
    var sender: Sender
    var kind: Kind
    var body: String
    var prURL: String?
    var workedMs: Int?
    var synthesized: Bool
    var attachments: [InboxAttachment]
    var createdAt: Date
    var readAt: Date?
}

struct InboxThread: Identifiable, Hashable {
    let id: String
    var workspace: String
    var agent: Provider
    var title: String
    var status: ThreadStatus
    var done: Bool
    var unread: Bool
    var lastSender: InboxMessage.Sender
    var lastKind: InboxMessage.Kind
    var preview: String
    var lastAt: Date
    var workedMs: Int?
    var prURL: String?
    var forwardedFrom: String?
    var createdAt: Date
    var updatedAt: Date

    var isWorking: Bool { status == .working || status == .queued }
}

struct InboxSession: Equatable {
    struct Run: Equatable, Identifiable {
        let id: String
        var state: String
        var outcome: String?
        var exitCode: Int?
        var denials: [String]
        var startedAt: Date?
        var endedAt: Date?
    }
    var thread: String
    var agent: Provider
    var vendorSession: String?
    var folder: String
    var resumeCommand: String?
    var runs: [Run]
}

enum InboxFilter: String, CaseIterable {
    case all, unread, done
    var title: String { rawValue.capitalized }
}

/// Pure list rules, so they can be tested without a view.
enum InboxMath {
    /// Threads of one workspace for a filter, newest first. All and Unread hide done threads; Done shows only them.
    static func list(_ threads: [InboxThread], workspace: String, filter: InboxFilter) -> [InboxThread] {
        threads
            .filter { $0.workspace == workspace }
            .filter {
                switch filter {
                case .all: !$0.done
                case .unread: !$0.done && $0.unread
                case .done: $0.done
                }
            }
            .sorted { ($0.updatedAt, $0.id) > ($1.updatedAt, $1.id) }
    }

    /// Unread threads that are not done, per workspace.
    static func unreadCounts(_ threads: [InboxThread]) -> [String: Int] {
        threads.filter { !$0.done && $0.unread }.reduce(into: [:]) { $0[$1.workspace, default: 0] += 1 }
    }

    /// "Worked 14 min": nil when unknown, "under a minute" below 60 s, minutes up to two hours, then hours.
    static func worked(_ ms: Int?) -> String? {
        guard let ms else { return nil }
        if ms < 60_000 { return "under a minute" }
        let min = Int((Double(ms) / 60_000).rounded())
        if min < 120 { return "\(min) min" }
        return "\(min / 60) h \(min % 60) min"
    }
}

// MARK: - Hub

/// What the Mac last sent for the Inbox, written by `LiveSync`. Threads come from the snapshot and `thread` frames;
/// messages from `inbox_thread` reads and `message` frames.
@MainActor
@Observable
final class InboxHub {
    var threads: [String: InboxThread] = [:]
    var messages: [String: [InboxMessage]] = [:]
    var sessions: [String: InboxSession] = [:]
    var errors: [String: String] = [:]
    /// Set by the DEBUG fixtures (`-inboxFixtures 1`): commands act on local data instead of a Mac.
    var fixtureMode = false
    private var snapshotIDs: Set<String> = []

    var all: [InboxThread] { Array(threads.values) }
    func unreadCount(workspace: String) -> Int { InboxMath.unreadCounts(all)[workspace] ?? 0 }
    func list(workspace: String, filter: InboxFilter) -> [InboxThread] { InboxMath.list(all, workspace: workspace, filter: filter) }

    /// Replaces the snapshot's threads. Threads that came only from a read stay.
    func setThreads(_ list: [InboxThread]) {
        let ids = Set(list.map(\.id))
        for gone in snapshotIDs.subtracting(ids) { threads.removeValue(forKey: gone) }
        for t in list { threads[t.id] = t }
        snapshotIDs = ids
    }

    func apply(detail v: JSON) {
        guard let t = v["thread"].flatMap(Mapper.thread) else { return }
        threads[t.id] = t
        messages[t.id] = (v["messages"]?.array ?? []).compactMap(Mapper.message).sorted { $0.seq < $1.seq }
        errors[t.id] = nil
    }

    func apply(message v: JSON) {
        guard let m = Mapper.message(v) else { return }
        var list = messages[m.thread] ?? []
        if let i = list.firstIndex(where: { $0.id == m.id }) { list[i] = m } else { list.append(m) }
        messages[m.thread] = list.sorted { $0.seq < $1.seq }
    }

    func apply(session v: JSON) {
        if let s = Mapper.session(v) { sessions[s.thread] = s }
    }
}

// MARK: - Commands

extension AppStore {
    func machine(ofThread id: String) -> String {
        inbox.threads[id].map { machine(of: $0.workspace) } ?? selectedMachineID
    }

    /// `inbox.send`: returns the new thread's id.
    func sendInbox(workspace: String, agent: Provider, text: String) async throws -> String {
        #if DEBUG
        if inbox.fixtureMode { return InboxFixtures.send(workspace: workspace, agent: agent, text: text, in: self) }
        #endif
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let r = try await live.commandAsync("inbox.send", .obj(["workspace": .string(workspace), "agent": .string(agent.wire), "text": .string(text)]),
                                            machine: machine(of: workspace), timeoutSeconds: 30)
        guard let id = r?["thread"]?["id"]?.string ?? r?["thread"]?.string else { throw ConnectError.daemon("The Mac sent an unexpected reply") }
        if let t = r?["thread"].flatMap(Mapper.thread) { inbox.threads[t.id] = t }
        return id
    }

    func replyInbox(_ thread: String, text: String, fresh: Bool = false) {
        #if DEBUG
        if inbox.fixtureMode { InboxFixtures.reply(thread: thread, text: text, in: self); return }
        #endif
        live?.command("inbox.reply", .obj(["thread": .string(thread), "text": .string(text), "fresh": fresh ? .bool(true) : nil]),
                      machine: machine(ofThread: thread), label: "Reply")
    }

    func doneInbox(_ thread: String) {
        inbox.threads[thread]?.done = true
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.command("inbox.done", .obj(["thread": .string(thread)]), machine: machine(ofThread: thread), label: "Mark done")
    }

    func reopenInbox(_ thread: String) {
        inbox.threads[thread]?.done = false
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.command("inbox.reopen", .obj(["thread": .string(thread)]), machine: machine(ofThread: thread), label: "Reopen")
    }

    func forwardInbox(_ thread: String, to agent: Provider, note: String?) async throws -> String {
        #if DEBUG
        if inbox.fixtureMode { return InboxFixtures.forward(thread: thread, to: agent, note: note, in: self) }
        #endif
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let r = try await live.commandAsync("inbox.forward", .obj(["thread": .string(thread), "agent": .string(agent.wire),
                                                                  "note": note.flatMap { $0.isEmpty ? nil : JSON.string($0) }]),
                                            machine: machine(ofThread: thread), timeoutSeconds: 30)
        guard let id = r?["thread"]?["id"]?.string ?? r?["thread"]?.string else { throw ConnectError.daemon("The Mac sent an unexpected reply") }
        return id
    }

    /// Opening a thread: marks it read here and on the Mac.
    func readInbox(_ thread: String) {
        inbox.threads[thread]?.unread = false
        if inbox.messages[thread] != nil {
            inbox.messages[thread] = inbox.messages[thread]?.map { var m = $0; m.readAt = m.readAt ?? .now; return m }
        }
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.command("inbox.read", .obj(["thread": .string(thread)]), machine: machine(ofThread: thread))
    }

    func loadInboxThreads(_ ws: String, filter: InboxFilter) {
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.read("inbox.threads", .obj(["workspace": .string(ws), "filter": .string(filter.rawValue)]), machine: machine(of: ws))
    }

    func loadInboxThread(_ id: String) {
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.read("inbox.thread", .obj(["thread": .string(id)]), machine: machine(ofThread: id)) { [weak self] err in
            self?.inbox.errors[id] = err
        }
    }

    func loadInboxSession(_ id: String) {
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.read("inbox.session", .obj(["thread": .string(id)]), machine: machine(ofThread: id)) { [weak self] err in
            self?.inbox.errors["session-\(id)"] = err
        }
    }
}

// MARK: - Time

extension Date {
    /// "10:34" today, "Tue" within a week, else "Nov 3".
    var inboxStamp: String {
        let cal = Calendar.current
        if cal.isDateInToday(self) { return formatted(date: .omitted, time: .shortened) }
        if let days = cal.dateComponents([.day], from: self, to: .now).day, days < 7 { return formatted(.dateTime.weekday(.abbreviated)) }
        return formatted(.dateTime.month(.abbreviated).day())
    }
}

// MARK: - List

struct InboxView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace
    @State private var filter: InboxFilter = .all
    @State private var draftAgent: Provider?
    @State private var sending = false

    var body: some View {
        let rows = store.inbox.list(workspace: ws.id, filter: filter)
        let unread = store.inbox.unreadCount(workspace: ws.id)
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    Chip(title: "All", count: nil, on: filter == .all) { filter = .all }
                    Chip(title: "Unread", count: unread, on: filter == .unread) { filter = .unread }
                    Chip(title: "Done", count: nil, on: filter == .done) { filter = .done }
                    Spacer(minLength: 0)
                }
                if rows.isEmpty {
                    EmptyState(icon: "mail", title: filter == .done ? "Nothing done yet" : "Nothing here",
                               detail: filter == .done ? "Threads you mark done land here." : "Type @ below to give an agent a job.")
                } else {
                    Card {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { i, t in
                            if i > 0 { Hairline(inset: 70) }
                            Button { push(.thread(t.id)) } label: { InboxRow(thread: t) }.buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 24)
        }
        .background(T.canvas)
        .scrollDismissesKeyboard(.interactively)
        .task(id: filter) { if filter == .done { store.loadInboxThreads(ws.id, filter: .done) } }
        .tabBarComposer {
            Composer(ws: ws, sending: sending) { agent, text in
                sending = true
                defer { sending = false }
                do {
                    let id = try await store.sendInbox(workspace: ws.id, agent: agent, text: text)
                    push(.thread(id))
                    return true
                } catch {
                    store.flash(error.localizedDescription, error: true)
                    return false
                }
            }
        }
    }
}

private struct InboxRow: View {
    let thread: InboxThread

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            AgentAvatar(provider: thread.agent, size: 42)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(thread.agent.shortName).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                    Spacer(minLength: 8)
                    Text(thread.lastAt.inboxStamp).font(.sans(12, relativeTo: .caption)).foregroundStyle(T.ink3)
                }
                Text(thread.title).font(.sans(15)).foregroundStyle(T.ink).fixedSize(horizontal: false, vertical: true)
                status.font(.sans(14, relativeTo: .subheadline)).fixedSize(horizontal: false, vertical: true)
            }
            if thread.unread {
                Circle().fill(T.accent).frame(width: 9, height: 9).padding(.top, 6).accessibilityLabel("Unread")
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var status: some View {
        if thread.isWorking {
            Text("\(thread.agent.shortName) is on it").foregroundStyle(T.accent)
        } else if thread.status == .failed {
            Text(thread.preview.isEmpty ? "Stopped. Reply to try again." : thread.preview).foregroundStyle(T.danger)
        } else if thread.lastSender == .owner {
            Text("Sent").foregroundStyle(T.ink2)
        } else {
            Text(thread.preview).foregroundStyle(T.ink2)
        }
    }
}
