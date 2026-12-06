import SwiftUI

// The Inbox lane: threads between the owner and agents running on the Mac (docs/protocol.md "Inbox").

// MARK: - Models

enum ThreadStatus: String { case queued, working, replied, question, failed, stopped }

/// A file or photo picked on the device, waiting to be uploaded and attached to a message.
struct PendingAttachment: Identifiable, Equatable {
    let id = UUID()
    let name: String
    let data: Data
    var thumbnail: UIImage?
    /// The Photos asset it came from, so the "Add context" pane can show it as added.
    var source: String? = nil
    var isImage: Bool { thumbnail != nil }
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
}

struct InboxAttachment: Identifiable, Hashable {
    let id: String
    let sha256: String
    var name: String
    var mime: String
    var bytes: Int
    var width: Int?
    var height: Int?
    var isImage: Bool { mime.hasPrefix("image/") }
    /// A standalone HTML page (a chart or small visual) the agent attached.
    var isPage: Bool { mime == "text/html" }
    /// Shown in the thread viewer's carousel: images and pages.
    var isVisual: Bool { isImage || isPage }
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
    /// The agent that wrote an agent message; nil for older daemons (then the thread's agent).
    var agent: Provider? = nil
}

struct InboxThread: Identifiable, Hashable {
    /// The daemon's thread id: unique per Mac only. Use `ref` as the app-wide identity.
    let id: String
    /// The Mac that holds the thread.
    var machine: String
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
    /// Set on a thread started by a handover: the thread on the source Mac.
    var handoffFrom: HandoffLink?
    /// Set on the source thread once it was handed over: the new thread on the other Mac.
    var handoffTo: HandoffLink?
    /// What the agent is doing now, while a run is active ("Editing src/app.ts"). Nil when idle or unknown.
    var activity: String? = nil

    var isWorking: Bool { status == .working || status == .queued }
    var ref: ThreadRef { ThreadRef(machine: machine, id: id) }
    var workspaceRef: WorkspaceRef { WorkspaceRef(machine: machine, id: workspace) }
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
        /// How long the run took, for Session details. Nil while it runs.
        var workedMs: Int? {
            guard let s = startedAt, let e = endedAt, e >= s else { return nil }
            return Int(e.timeIntervalSince(s) * 1000)
        }
    }
    var thread: String
    var machine: String = ""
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
    /// Threads of every workspace on every Mac for a filter, newest first. All and Unread hide done threads; Done shows only them.
    static func list(_ threads: [InboxThread], filter: InboxFilter) -> [InboxThread] {
        threads
            .filter {
                switch filter {
                case .all: !$0.done
                case .unread: !$0.done && $0.unread
                case .done: $0.done
                }
            }
            .sorted { ($0.updatedAt, $0.machine, $0.id) > ($1.updatedAt, $1.machine, $1.id) }
    }

    /// Unread threads that are not done, per workspace. Two Macs with the same workspace id stay apart.
    static func unreadCounts(_ threads: [InboxThread]) -> [WorkspaceRef: Int] {
        threads.filter { !$0.done && $0.unread }.reduce(into: [:]) { $0[$1.workspaceRef, default: 0] += 1 }
    }

    /// "<workspace>", plus " · <Mac>" only when 2 or more Macs are paired.
    static func place(workspace: String, mac: String, multiMac: Bool) -> String {
        multiMac ? "\(workspace) · \(mac)" : workspace
    }

    /// A row's label: "<Agent> · <workspace>", plus " · <Mac>" only when 2 or more Macs are paired.
    static func rowLabel(agent: String, workspace: String, mac: String, multiMac: Bool) -> String {
        "\(agent) · \(place(workspace: workspace, mac: mac, multiMac: multiMac))"
    }

    /// "Worked 14 min": nil when unknown, "under a minute" below 60 s, minutes up to two hours, then hours.
    /// A message body without its first line when that line is the thread's subject (shown above it already).
    static func bodyUnderSubject(_ body: String, subject: String?) -> String {
        guard let subject, !subject.isEmpty else { return body }
        var lines = body.components(separatedBy: "\n")
        guard let first = lines.first, first.trimmingCharacters(in: .whitespaces) == subject.trimmingCharacters(in: .whitespaces) else { return body }
        lines.removeFirst()
        while let l = lines.first, l.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeFirst() }
        return lines.joined(separator: "\n")
    }

    /// One plain line of a Markdown body for a collapsed message: marks dropped, lines joined.
    static func snippet(_ body: String) -> String {
        body.split(separator: "\n")
            .map { $0.replacingOccurrences(of: #"^\s*(#{1,6}|[-*+]|\d+[.)]|>)\s+"#, with: "", options: .regularExpression)
                     .replacingOccurrences(of: #"[*_`~]+"#, with: "", options: .regularExpression)
                     .trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && !$0.hasPrefix("|") && !$0.hasPrefix("!") }
            .joined(separator: " ")
    }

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
    var threads: [ThreadRef: InboxThread] = [:]
    var messages: [ThreadRef: [InboxMessage]] = [:]
    var sessions: [ThreadRef: InboxSession] = [:]
    /// Read errors by `ThreadRef.key`; the session reads use "session-<key>".
    var errors: [String: String] = [:]
    /// Set by the DEBUG fixtures (`-inboxFixtures 1`): commands act on local data instead of a Mac.
    var fixtureMode = false
    private var snapshotIDs: Set<ThreadRef> = []

    var all: [InboxThread] { Array(threads.values) }
    func unreadCount(_ ws: WorkspaceRef) -> Int { InboxMath.unreadCounts(all)[ws] ?? 0 }
    /// Unread threads that are not done, across every Mac: the Inbox tab badge.
    var totalUnread: Int { all.filter { !$0.done && $0.unread }.count }
    func list(filter: InboxFilter) -> [InboxThread] { InboxMath.list(all, filter: filter) }

    /// Replaces the snapshot's threads. Threads that came only from a read stay.
    func setThreads(_ list: [InboxThread]) {
        let ids = Set(list.map(\.ref))
        for gone in snapshotIDs.subtracting(ids) { threads.removeValue(forKey: gone) }
        for t in list { threads[t.ref] = t }
        snapshotIDs = ids
    }

    func apply(detail v: JSON, machine: String) {
        guard let t = v["thread"].flatMap({ Mapper.thread($0, machine: machine) }) else { return }
        threads[t.ref] = t
        messages[t.ref] = (v["messages"]?.array ?? []).compactMap(Mapper.message).sorted { $0.seq < $1.seq }
        errors[t.ref.key] = nil
    }

    func apply(message v: JSON, machine: String) {
        guard let m = Mapper.message(v) else { return }
        let ref = ThreadRef(machine: machine, id: m.thread)
        var list = messages[ref] ?? []
        if let i = list.firstIndex(where: { $0.id == m.id }) { list[i] = m } else { list.append(m) }
        messages[ref] = list.sorted { $0.seq < $1.seq }
    }

    func apply(session v: JSON, machine: String) {
        if let s = Mapper.session(v, machine: machine) { sessions[ThreadRef(machine: machine, id: s.thread)] = s }
    }
}

// MARK: - Commands

extension AppStore {
    static let maxAttachments = 10
    static let maxAttachmentBytes = 10 * 1024 * 1024

    private func uploadAttachments(_ items: [PendingAttachment], machine: String) async throws -> [JSON] {
        guard !items.isEmpty else { return [] }
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        var refs: [JSON] = []
        for item in items {
            guard item.data.count <= Self.maxAttachmentBytes else {
                throw ConnectError.daemon("\(item.name) is over 10 MB")
            }
            let r = try await live.commandAsync("blob.put", .obj(["name": .string(item.name), "data": .string(item.data.base64EncodedString())]),
                                                machine: machine, timeoutSeconds: 60)
            guard let sha = r?["blob"]?["sha256"]?.string else { throw ConnectError.daemon("Could not upload \(item.name)") }
            refs.append(.obj(["sha256": .string(sha), "name": .string(item.name)]))
        }
        return refs
    }

    /// `inbox.send` on the workspace's own Mac: returns the new thread.
    func sendInbox(workspace: WorkspaceRef, agent: Provider, text: String, attachments: [PendingAttachment] = []) async throws -> ThreadRef {
        #if DEBUG
        if inbox.fixtureMode { return InboxFixtures.send(workspace: workspace, agent: agent, text: text, attachments: attachments, in: self) }
        #endif
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let uploaded = try await uploadAttachments(attachments, machine: workspace.machine)
        let r = try await live.commandAsync("inbox.send", .obj([
            "workspace": .string(workspace.id),
            "agent": .string(agent.wire),
            "text": .string(text),
            "attachments": uploaded.isEmpty ? nil : .array(uploaded),
        ]), machine: workspace.machine, timeoutSeconds: 30)
        guard let id = r?["thread"]?["id"]?.string ?? r?["thread"]?.string else { throw ConnectError.daemon("The Mac sent an unexpected reply") }
        let ref = ThreadRef(machine: workspace.machine, id: id)
        if let t = r?["thread"].flatMap({ Mapper.thread($0, machine: workspace.machine) }) { inbox.threads[t.ref] = t }
        return ref
    }

    /// `agent`: hand the thread over to another agent with this reply (it must be on in the workspace).
    func replyInbox(_ thread: ThreadRef, text: String, fresh: Bool = false, agent: Provider? = nil, attachments: [PendingAttachment] = []) async throws {
        #if DEBUG
        if inbox.fixtureMode { InboxFixtures.reply(thread: thread, text: text, handTo: agent, attachments: attachments, in: self); return }
        #endif
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let uploaded = try await uploadAttachments(attachments, machine: thread.machine)
        _ = try await live.commandAsync("inbox.reply", .obj([
            "thread": .string(thread.id),
            "text": .string(text),
            "fresh": fresh ? .bool(true) : nil,
            "agent": agent.map { .string($0.wire) },
            "attachments": uploaded.isEmpty ? nil : .array(uploaded),
        ]), machine: thread.machine, timeoutSeconds: 30)
    }

    func doneInbox(_ thread: ThreadRef) {
        inbox.threads[thread]?.done = true
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.command("inbox.done", .obj(["thread": .string(thread.id)]), machine: thread.machine, label: "Mark done")
    }

    func reopenInbox(_ thread: ThreadRef) {
        inbox.threads[thread]?.done = false
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.command("inbox.reopen", .obj(["thread": .string(thread.id)]), machine: thread.machine, label: "Reopen")
    }

    func forwardInbox(_ thread: ThreadRef, to agent: Provider, note: String?) async throws -> ThreadRef {
        #if DEBUG
        if inbox.fixtureMode { return InboxFixtures.forward(thread: thread, to: agent, note: note, in: self) }
        #endif
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let r = try await live.commandAsync("inbox.forward", .obj(["thread": .string(thread.id), "agent": .string(agent.wire),
                                                                  "note": note.flatMap { $0.isEmpty ? nil : JSON.string($0) }]),
                                            machine: thread.machine, timeoutSeconds: 30)
        guard let id = r?["thread"]?["id"]?.string ?? r?["thread"]?.string else { throw ConnectError.daemon("The Mac sent an unexpected reply") }
        return ThreadRef(machine: thread.machine, id: id)
    }

    /// Opening a thread: marks it read here and on the Mac.
    func readInbox(_ thread: ThreadRef) {
        inbox.threads[thread]?.unread = false
        if inbox.messages[thread] != nil {
            inbox.messages[thread] = inbox.messages[thread]?.map { var m = $0; m.readAt = m.readAt ?? .now; return m }
        }
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.command("inbox.read", .obj(["thread": .string(thread.id)]), machine: thread.machine, quiet: true)
    }

    /// `inbox.threads` without `workspace` on every live Mac: the pages merge into one list. Offline Macs keep their cache.
    func loadInboxThreads(filter: InboxFilter) {
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        for m in machines where link(of: m.id) == .live {
            live?.read("inbox.threads", .obj(["filter": .string(filter.rawValue)]), machine: m.id)
        }
    }

    func loadInboxThread(_ ref: ThreadRef) {
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.read("inbox.thread", .obj(["thread": .string(ref.id)]), machine: ref.machine) { [weak self] err in
            self?.inbox.errors[ref.key] = err
        }
    }

    func loadInboxSession(_ ref: ThreadRef) {
        #if DEBUG
        if inbox.fixtureMode { return }
        #endif
        live?.read("inbox.session", .obj(["thread": .string(ref.id)]), machine: ref.machine) { [weak self] err in
            self?.inbox.errors["session-\(ref.key)"] = err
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
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @State private var filter: InboxFilter = .all
    @State private var sending = false

    var body: some View {
        let rows = store.inbox.list(filter: filter)
        let unread = store.inbox.totalUnread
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
                        ForEach(Array(rows.enumerated()), id: \.element.ref) { i, t in
                            if i > 0 { Hairline(inset: 70) }
                            SwipeToDone(onTap: { push(.thread(t.ref)) }, onDone: { store.doneInbox(t.ref) }) {
                                InboxRow(thread: t)
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 140)
        }
        .background(T.canvas.ignoresSafeArea())
        .scrollDismissesKeyboard(.interactively)
        .task(id: filter) { if filter == .done { store.loadInboxThreads(filter: .done) } }
        .tabBarComposer {
            Composer(sending: sending) { ws, agent, text, attachments in
                sending = true
                defer { sending = false }
                do {
                    let ref = try await store.sendInbox(workspace: ws, agent: agent, text: text, attachments: attachments)
                    nav.composeWorkspace = ws
                    push(.thread(ref))
                    return true
                } catch {
                    store.flash(error.localizedDescription, error: true)
                    return false
                }
            }
        }
    }
}

/// Drag a row left to mark its thread done.
private struct SwipeToDone<Content: View>: View {
    var onTap: () -> Void
    var onDone: () -> Void
    @ViewBuilder var content: Content
    @State private var dx: CGFloat = 0
    @State private var dragging = false

    var body: some View {
        ZStack(alignment: .trailing) {
            HStack(spacing: 8) {
                Icon("check", size: 20, color: T.onAccent)
                Text("Done").font(.sans(16, .semibold)).foregroundStyle(T.onAccent)
            }
            .padding(.trailing, 28).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
            .background(T.success)
            .opacity(min(1, -dx / 70))
            content.background(T.card).offset(x: dx)
                .onTapGesture { if !dragging { onTap() } }
                .accessibilityAddTraits(.isButton)
        }
        .clipped()
        .simultaneousGesture(
            DragGesture(minimumDistance: 24)
                .onChanged { v in if abs(v.translation.width) > abs(v.translation.height) { dragging = true; dx = min(0, v.translation.width) } }
                .onEnded { v in
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { dragging = false }
                    if v.translation.width < -110 {
                        withAnimation(.snappy(duration: 0.25)) { dx = -480 }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { onDone() }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { dx = 0 }
                    } else {
                        withAnimation(.snappy) { dx = 0 }
                    }
                }
        )
    }
}

private struct InboxRow: View {
    @Environment(AppStore.self) private var store
    let thread: InboxThread

    private var label: String {
        let name = store.workspace(thread.workspaceRef)?.name ?? thread.workspace
        return InboxMath.rowLabel(agent: thread.agent.shortName, workspace: name, mac: store.machineLabel(thread.machine), multiMac: store.multiMac)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            AgentAvatar(provider: thread.agent, size: 42)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(label).font(.sans(15, thread.unread ? .semibold : .regular)).foregroundStyle(T.ink).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    Text(thread.lastAt.inboxStamp).font(.sans(12, relativeTo: .caption)).foregroundStyle(T.ink3)
                }
                Text(thread.title).font(.sans(15, thread.unread ? .semibold : .regular)).foregroundStyle(T.ink).fixedSize(horizontal: false, vertical: true)
                status.font(.sans(14, relativeTo: .subheadline)).fixedSize(horizontal: false, vertical: true)
            }
            if thread.unread {
                Circle().fill(T.accent).frame(width: 10, height: 10).padding(.top, 6).accessibilityLabel("Unread")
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
