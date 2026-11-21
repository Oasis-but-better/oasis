import SwiftUI

struct WorkspaceView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openURL) private var openURL
    @Environment(\.push) private var push
    @Environment(Nav.self) private var nav
    let id: String
    @State private var confirmArchive = false

    enum Pane: Hashable { case lead, tasks, repo }
    @State private var pane: Pane = .lead
    @State private var showUsage = false

    var body: some View {
        if let ws = store.workspace(id) {
            Group {
                switch pane {
                case .lead: LeadChatView(ws: ws)
                case .tasks: TasksListView(ws: ws)
                case .repo: RepoView(ws: ws)
                }
            }
            .background(T.canvas)
            .sheet(isPresented: $showUsage) { UsageSheet(fresh: ws.isNew, workspace: ws.id) }
            .onAppear { if ws.id == AppStore.demoWorkspace && UserDefaults.standard.bool(forKey: "demo") { startDemo() } }
            .safeAreaInset(edge: .top, spacing: 0) {
                Segmented(options: [(.lead, "Chat"), (.tasks, "Tasks"), (.repo, ws.isMultiRepo ? "Repos" : "Repo")], selection: $pane)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }
            .floatingHeader {
                MenuButton()
            } center: {
                HeaderTitle(title: ws.name, subtitle: ws.isMultiRepo ? "\(ws.allRepos.count) repos · \(ws.folder)" : "\(ws.repo) · main")
            } trailing: {
                ContextRingButton(fraction: ws.isNew ? 0.04 : store.leadContextFraction(ws)) { showUsage = true }
                CircleMenu(icon: "more-horiz", label: "Workspace actions", items: [
                    MenuItem(title: "Open on GitHub", icon: "open-new-window") { openURL(URL(string: "https://github.com")!) },
                    MenuItem(title: "Workspace settings", icon: "settings") { push(.workspaceSettings(ws.id)) },
                ] + (ws.id == AppStore.demoWorkspace ? [MenuItem(title: "Play the run-through", icon: "play") { startDemo() }] : []) + [
                    MenuItem(title: "Archive workspace", icon: "archive", destructive: true) { if store.reachable("Archive", on: ws.machine) { confirmArchive = true } },
                ])
            }
            .archiveDialog(id: ws.id, isPresented: $confirmArchive) { nav.show(.home) }
        } else {
            EmptyState(icon: "folder", title: "Not found", detail: "This workspace was removed.")
                .floatingHeader { MenuButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    private func startDemo() {
        guard !store.demoPlaying else { return }
        pane = .lead
        store.demoPlaying = true
        Task { await store.playDemo(); store.demoPlaying = false }
    }
}

// MARK: - Lead chat

struct LeadChatView: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace
    @State private var draft = ""
    /// How far the chat is dragged left to show the times, as in Messages.
    @State private var reveal: CGFloat = 0

    /// Changes when a row is added or the streaming reply grows, so the chat follows it.
    private var tail: String {
        if case .lead(let text) = ws.chat.last?.kind { return "\(ws.chat.count):\(text.count)" }
        return "\(ws.chat.count)"
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if store.claudeSignedOut && !store.macOffline { OutageBanner() }
                    ForEach(ws.chat) { item in
                        ChatRow(item: item, ws: ws)
                            .offset(x: -reveal)
                            .overlay(alignment: .trailing) {
                                if let time = item.time {
                                    Text(ChatDate.clock(time)).font(.mono(11)).foregroundStyle(T.ink3).fixedSize()
                                        .offset(x: 72 - reveal)
                                        .opacity(Double(reveal / 72))
                                }
                            }
                            .id(item.id)
                    }
                    if ws.isNew && ws.chat.count <= 2 {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(["Find and fix the top crash", "Add a widget for the next workout", "Write tests for the sync code"], id: \.self) { s in
                                Button { store.send(s, to: ws.id) } label: {
                                    HStack { Text(s).font(.sans(15)).foregroundStyle(T.ink); Spacer(); Icon("arrow-up", size: 15, color: T.ink3) }
                                        .padding(.horizontal, 16).padding(.vertical, 12)
                                        .background(T.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    if ws.leadBusy && !ws.streaming {
                        HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Thinking").font(.sans(14)).foregroundStyle(T.ink2) }
                            .id("busy")
                    }
                    Color.clear.frame(height: 4).id("end")
                }
                .padding(.horizontal, 18)
                .padding(.top, 6)
            }
            .scrollDismissesKeyboard(.interactively)
            .simultaneousGesture(
                DragGesture(minimumDistance: 14)
                    .onChanged { g in
                        guard abs(g.translation.width) > abs(g.translation.height) * 1.5 else { return }
                        reveal = min(72, max(0, -g.translation.width * 0.6))
                    }
                    .onEnded { _ in withAnimation(.spring(duration: 0.3)) { reveal = 0 } }
            )
            .defaultScrollAnchor(.bottom)
            .onChange(of: tail) { proxy.scrollTo("end", anchor: .bottom) }
            .onChange(of: ws.leadBusy) { withAnimation { proxy.scrollTo("end", anchor: .bottom) } }
            .onAppear { proxy.scrollTo("end", anchor: .bottom) }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 8) {
                LinkBanner()
                    .padding(.horizontal, 16)
                    .animation(.snappy, value: store.link)
                if let memory = ws.pendingMemory {
                    MemoryCard(ws: ws.id, proposal: memory)
                        .id(memory.id)
                        .padding(.horizontal, 12)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                if let ask = ws.pendingAsk, let approval = ask.approval {
                    ApprovalCard(ws: ws.id, approval: approval)
                        .id(ask.id)
                        .padding(.horizontal, 12)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                } else if let ask = ws.pendingAsk {
                    AskCard(ws: ws.id, ask: ask)
                        .id(ask.id)
                        .padding(.horizontal, 12)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                } else {
                    Composer(placeholder: "Message the agent", text: $draft, onSend: { files in store.send(draft, attachments: files, to: ws.id); draft = "" }) {
                    }
                }
            }
        }
    }
}

struct ChatRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let item: ChatItem
    let ws: Workspace

    var body: some View {
        switch item.kind {
        case .user(let text):
            VStack(alignment: .trailing, spacing: 6) {
                if !item.attachments.isEmpty {
                    HStack(spacing: 8) {
                        ForEach(item.attachments) { AttachmentTile(attachment: $0) }
                    }
                }
                if !text.isEmpty {
                    Text(text)
                        .font(.sans(16))
                        .foregroundStyle(T.ink)
                        .padding(.horizontal, 15).padding(.vertical, 11)
                        .background(T.well, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                        .frame(maxWidth: 300, alignment: .trailing)
                }
                if item.queued {
                    HStack(spacing: 5) {
                        Icon("clock", size: 15, color: T.ink3)
                        Text("Waiting for mac-mini").font(.sans(14)).foregroundStyle(T.ink3)
                    }
                    .transition(.opacity)
                }
            }
            .opacity(item.queued ? 0.75 : 1)
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .lead(let text):
            Markdown(text: text)
        case .status(let text):
            HStack(spacing: 6) { Icon("cpu", size: 16, color: T.ink3); Text(text).font(.sans(15)).foregroundStyle(T.ink3) }
                .frame(maxWidth: .infinity)
        case .answers(let pairs):
            VStack(alignment: .leading, spacing: 10) {
                ForEach(pairs, id: \.self) { qa in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(qa.question).font(.sans(13)).foregroundStyle(T.ink2)
                        Text(qa.answer).font(.sans(16)).foregroundStyle(qa.answer == "Skipped" ? T.ink3 : T.ink)
                    }
                }
            }
            .padding(.horizontal, 15).padding(.vertical, 12)
            .background(T.well, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .frame(maxWidth: 300, alignment: .trailing)
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .taskReady(let task, let pr):
            ChatCard {
                cardTitle("check-circle", "Task \(task) is ready", T.success)
                Text(store.pr(pr)?.title ?? "").font(.sans(16, .semibold)).foregroundStyle(T.ink)
                Text("PR #\(pr) · check \(store.pr(pr)?.oasisCheck ?? "") · \(store.pr(pr)?.files.count ?? 0) files").font(.mono(12)).foregroundStyle(T.ink2)
                let state = store.pr(pr)?.state ?? .open
                Button(state == .open ? "Review PR #\(pr)" : "\(state.title) · view PR") { push(.pr(pr)) }
                    .buttonStyle(.oasis(state == .open ? .primary : .secondary, compact: true))
                    .padding(.top, 4)
            }
        case .taskStuck(let id):
            if let t = store.task(id) {
                ChatCard(tint: T.danger) {
                    cardTitle("warning-triangle", "Task \(id) is stuck", T.danger)
                    Text(t.title).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                    if case .stuck(let reason) = t.status {
                        Text(reason).font(.sans(14)).foregroundStyle(T.ink2)
                        Text("I can retry with a hint, or you can look at the output first.").font(.sans(14)).foregroundStyle(T.ink)
                        HStack(spacing: 8) {
                            Button("Retry") { store.retry(id, note: "Start the timer from the set-logged signal, not the view") }.needsMac("Retry")
                                .buttonStyle(.oasis(.primary, compact: true))
                            Button("Open task") { push(.task(id)) }.buttonStyle(.oasis(.secondary, compact: true))
                            Button("Stop") { store.stop(id) }.buttonStyle(.oasis(.destructive, compact: true)).needsMac("Stop")
                        }
                        .padding(.top, 4)
                    } else {
                        Text(store.statusText(t)).font(.sans(14)).foregroundStyle(T.ink2)
                    }
                }
            }
        case .day(let date):
            let label = ChatDate.divider(date)
            HStack(spacing: 10) {
                Rectangle().fill(T.hairline).frame(height: 0.5)
                HStack(spacing: 5) {
                    if let day = label.day { Text(day).font(.sans(14)).foregroundStyle(T.ink3) }
                    if let time = label.time { Text(time).font(.sans(14, .semibold)).foregroundStyle(T.ink2) }
                }
                .fixedSize()
                Rectangle().fill(T.hairline).frame(height: 0.5)
            }
            .padding(.vertical, 6)
        case .compacted(let turns, let idle, let summary):
            CompactedRow(turns: turns, idleMinutes: idle, summary: summary)
        case .tools(let calls):
            ToolsRow(calls: calls)
        case .worker(let id):
            if let t = store.task(id) { WorkerCard(task: t) }
        case .action(let icon, let title, let detail):
            ActionRow(icon: icon, title: title, detail: detail)
        case .planned(let id):
            PlannedCard(id: id)
        case .memory(let saved, let note):
            MemoryRow(saved: saved, note: note)
        case .error(let text):
            HStack(alignment: .top, spacing: 10) {
                Icon("warning-triangle", size: 18, color: T.danger)
                Text(LocalizedStringKey(text)).font(.sans(14)).foregroundStyle(T.ink)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(T.danger.opacity(0.25), lineWidth: 0.5))
        }
    }

    private func cardTitle(_ icon: String, _ text: String, _ color: Color) -> some View {
        HStack(spacing: 6) { Icon(icon, size: 16, color: color); Text(text).font(.sans(13, .semibold)).foregroundStyle(color) }
    }
}

extension ChatItem {
    /// Messages you sent sit on the trailing side; their time label follows them.
    var isMine: Bool {
        switch kind {
        case .user, .answers: true
        default: false
        }
    }
}

/// Where the agent's context was compacted. Older turns are gone from the model's context;
/// the summary is what it kept. Expands to show that summary.
struct CompactedRow: View {
    let turns: Int
    let idleMinutes: Int
    let summary: String
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(spacing: 8) {
                    Icon("flash", size: 16, color: T.ink3)
                    Text("Compacted after \(idleMinutes) min idle").font(.sans(15)).foregroundStyle(T.ink3)
                    Icon("nav-arrow-down", size: 14, color: T.ink3).rotationEffect(.degrees(open ? 180 : 0))
                }
                .frame(maxWidth: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                VStack(alignment: .leading, spacing: 8) {
                    Text("What the agent kept from \(turns) turns").font(.sans(13, .semibold)).foregroundStyle(T.ink3)
                    ScrollView {
                        Markdown(text: summary, size: 15, color: T.ink2)
                    }
                    .frame(maxHeight: 240)
                    .scrollBounceBehavior(.basedOnSize)
                    Text("The full history stays in the session log on mac-mini.").font(.sans(13)).foregroundStyle(T.ink3).padding(.top, 2)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .transition(.opacity)
            }
        }
    }
}

/// An `oasis.ask_user` call in the composer's place: one to three questions, one page each.
/// Your picks go together after the last page; Skip leaves a question unanswered.
struct AskCard: View {
    @Environment(AppStore.self) private var store
    let ws: String
    let ask: PendingAsk
    @State private var page = 0

    var body: some View {
        let q = ask.questions[page]
        let key = ask.key(page)
        let last = page == ask.questions.count - 1
        ChatCard {
            HStack {
                HStack(spacing: 6) {
                    Icon("help-circle", size: 16, color: T.warning)
                    Text("Question from the agent").font(.sans(13, .semibold)).foregroundStyle(T.warning)
                }
                Spacer()
                if ask.questions.count > 1 {
                    Text("\(page + 1) of \(ask.questions.count)").font(.mono(12)).foregroundStyle(T.ink3)
                }
            }
            Text(q.text).font(.sans(16, .semibold)).foregroundStyle(T.ink).padding(.bottom, 2)
            ForEach(q.options.indices, id: \.self) { i in
                let on = store.picks[key] == i
                Button { withAnimation(.snappy) { store.picks[key] = i } } label: {
                    HStack(spacing: 10) {
                        Circle().strokeBorder(on ? T.accent : T.ink3, lineWidth: on ? 6 : 1.5).frame(width: 20, height: 20)
                        Text(q.options[i]).font(.sans(15)).foregroundStyle(T.ink).multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 11)
                    .background(on ? T.accentSoft : T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
            AdaptiveStack(spacing: 8) {
                if page > 0 {
                    Button("Back") { withAnimation(.snappy) { page -= 1 } }.buttonStyle(.oasis(.secondary, compact: true))
                }
                Spacer(minLength: 0)
                Button("Skip") { store.picks[key] = nil; advance(last) }.buttonStyle(.oasis(.quiet, compact: true))
                Button(last ? "Send" : "Next") { advance(last) }.buttonStyle(.oasis(.primary, compact: true))
                    .disabled(store.picks[key] == nil)
            }
            .padding(.top, 4)
        }
        .shadow(color: .black.opacity(0.08), radius: 16, y: 4)
    }

    private func advance(_ last: Bool) {
        if last { store.answerAsk(ws) } else { withAnimation(.snappy) { page += 1 } }
    }
}

/// One state-changing call by the agent: a merge, a message to a worker, a handoff.
/// Opens to show the call and its result as the session log has them.
struct ActionRow: View {
    let icon: String
    let title: String
    let detail: String?
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { if detail != nil { withAnimation(.snappy) { open.toggle() } } } label: {
                HStack(spacing: 8) {
                    Icon(icon, size: 17, color: T.ink2)
                    Text(title).font(.sans(16)).foregroundStyle(T.ink2)
                    if detail != nil { Icon("nav-arrow-down", size: 12, color: T.ink3).rotationEffect(.degrees(open ? 180 : 0)) }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open, let detail {
                Text(detail).font(.mono(14)).foregroundStyle(T.ink2).lineSpacing(2)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .transition(.opacity)
            }
        }
    }
}

/// The agent's own tool calls for one answer, collapsed to a single mono line.
struct ToolsRow: View {
    let calls: [String]
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(spacing: 8) {
                    Icon("tools", size: 16, color: T.ink3)
                    Text(open ? "\(calls.count) tool calls" : calls.prefix(2).joined(separator: " · ") + (calls.count > 2 ? " · +\(calls.count - 2)" : ""))
                        .font(.mono(15)).foregroundStyle(T.ink3).lineLimit(1)
                    Icon("nav-arrow-down", size: 12, color: T.ink3).rotationEffect(.degrees(open ? 180 : 0))
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(calls, id: \.self) { c in Text(c).font(.mono(15)).foregroundStyle(T.ink2) }
                }
                .padding(.leading, 24)
                .transition(.opacity)
            }
        }
    }
}

/// One worker, live: it reads the task on every change, so phase, latest step and provider update in place.
struct WorkerCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let task: WorkerTask

    var body: some View {
        Button { push(route) } label: {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Icon(task.provider.icon, size: 15, color: T.ink2)
                    Text("Task \(task.id) · \(task.provider.title)").font(.sans(12, .semibold)).foregroundStyle(T.ink2)
                    Spacer()
                    statusTag
                }
                Text(task.title).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                PhaseBar(status: task.status)
                if let last = task.activity.last, !done {
                    HStack(spacing: 8) {
                        if live { ProgressView().controlSize(.mini) } else { Icon(last.icon, size: 14, color: last.isError ? T.danger : T.ink3) }
                        Text(last.title).font(.mono(12)).foregroundStyle(last.isError ? T.danger : T.ink2).lineLimit(1)
                            .contentTransition(.opacity)
                    }
                }
                HStack(spacing: 6) {
                    Text((store.repoName(task).map { "\($0) · " } ?? "") + task.branch).font(.mono(11)).foregroundStyle(T.ink3).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Text("\(task.criteria.filter(\.done).count)/\(task.criteria.count) criteria").font(.mono(11)).foregroundStyle(T.ink3)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
            .animation(.snappy, value: task.activity.count)
        }
        .buttonStyle(.plain)
    }

    private var done: Bool { if case .merged = task.status { true } else { false } }
    private var live: Bool {
        switch task.status { case .running, .retrying, .changesRequested: true; default: false }
    }
    private var route: Route { if case .prReady(let n) = task.status { .pr(n) } else { .task(task.id) } }

    @ViewBuilder private var statusTag: some View {
        switch task.status {
        case .merged(let n): Tag(text: "Merged #\(n)", color: T.merged)
        case .prReady(let n): Tag(text: "PR #\(n)", color: T.success)
        case .retrying(let a): Tag(text: "Fixing · try \(a)", color: T.warning)
        case .stuck: Tag(text: "Stuck", color: T.danger)
        case .waiting: Tag(text: "Waiting for you", color: T.warning)
        case .changesRequested: Tag(text: "Changing", color: T.accent)
        case .queued: Tag(text: "Queued", color: T.warning)
        case .stopped: Tag(text: "Stopped", color: T.ink3)
        case .running(let p): Tag(text: p.title, color: T.accent)
        }
    }
}

struct ChatCard<Content: View>: View {
    var tint: Color = T.hairline
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 8) { content }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(tint == T.hairline ? T.hairline : tint.opacity(0.35), lineWidth: tint == T.hairline ? 0.5 : 1))
    }
}

/// From apps/ios QuestionsCard: one question at a time with Previous, Skip, Next,
/// then a review step that lists every answer before anything is sent.
// MARK: - Tasks

struct TasksListView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace
    @State private var showDone = false

    var body: some View {
        let all = store.tasks(in: ws.id)
        let needs = all.filter { if case .prReady = $0.status { return true }; if case .stuck = $0.status { return true }; if case .waiting = $0.status { return true }; return false }
        let running = all.filter { switch $0.status { case .running, .retrying, .queued, .changesRequested: return true; default: return false } }
        let done = all.filter { switch $0.status { case .merged, .stopped: return true; default: return false } }
        Page {
            OutageBanner()
            if store.nearLimit {
                HStack(spacing: 10) {
                    Icon("hourglass", size: 18, color: T.warning)
                    Text("Plan at 92%. New workers wait until it resets on Monday.").font(.sans(14)).foregroundStyle(T.ink)
                }
                .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                .background(T.warning.opacity(0.1), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
            if !needs.isEmpty {
                SectionLabel(text: "Needs you")
                taskCard(needs)
            }
            SectionLabel(text: "Running")
            if running.isEmpty {
                Card(padding: 16) { Text("No workers running. Ask the agent for something.").font(.sans(15)).foregroundStyle(T.ink2) }
            } else {
                taskCard(running)
            }
            if !done.isEmpty {
                Button { withAnimation(.snappy) { showDone.toggle() } } label: {
                    HStack(spacing: 6) {
                        Text("Done this week · \(done.count)").font(.sans(13, .semibold, relativeTo: .footnote)).foregroundStyle(T.ink2)
                        Icon("nav-arrow-down", size: 14, color: T.ink3).rotationEffect(.degrees(showDone ? 180 : 0))
                        Spacer()
                    }
                    .padding(.horizontal, 4)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.bottom, showDone ? -14 : 0)
                // A small offset, not .move: .move slides the card by its own height, from above the header.
                if showDone { taskCard(done).transition(.opacity.combined(with: .offset(y: -8))) }
            }
        }
        .animation(.snappy, value: store.tasks.map(\.status.phase.rawValue))
    }

    private func taskCard(_ tasks: [WorkerTask]) -> some View {
        Card {
            ForEach(Array(tasks.enumerated()), id: \.element.id) { i, t in
                if i > 0 { Hairline(inset: 16) }
                Button { push(route(t)) } label: { TaskRow(task: t) }.buttonStyle(.plain)
            }
        }
    }

    private func route(_ t: WorkerTask) -> Route {
        if case .prReady(let n) = t.status { return .pr(n) }
        return .task(t.id)
    }
}

extension TaskStatus {
    /// A worker is running or about to run on the branch.
    var isLive: Bool {
        switch self {
        case .running, .retrying, .queued, .changesRequested: true
        default: false
        }
    }

    var isStuck: Bool { if case .stuck = self { return true }; return false }
}

struct TaskRow: View {
    @Environment(AppStore.self) private var store
    let task: WorkerTask

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(task.title).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                Spacer()
                Text(store.repoLabel(task) + "#\(task.id)").font(.mono(12)).foregroundStyle(T.ink3)
            }
            PhaseBar(status: task.status)
            HStack(spacing: 6) {
                statusIcon
                Text(store.statusText(task)).font(.sans(13)).foregroundStyle(T.ink2)
                Spacer()
                Chevron()
            }
        }
        .padding(16)
        .contentShape(Rectangle())
    }

    @ViewBuilder private var statusIcon: some View {
        switch task.status {
        case .running, .retrying, .changesRequested: ProgressView().controlSize(.mini)
        case .stuck: Icon("warning-triangle", size: 14, color: T.danger)
        case .waiting: Icon("shield-question", size: 14, color: T.warning)
        case .prReady: Icon("git-pull-request", size: 14, color: T.success)
        case .merged: Icon("git-merge", size: 14, color: T.merged)
        case .queued: Icon("hourglass", size: 14, color: T.warning)
        case .stopped: Icon("pause", size: 14, color: T.ink3)
        }
    }
}

struct PhaseBar: View {
    let status: TaskStatus

    var body: some View {
        HStack(spacing: 4) {
            ForEach(Phase.allCases, id: \.self) { p in Capsule().fill(color(p)).frame(height: 4) }
        }
    }

    private func color(_ p: Phase) -> Color {
        let current = status.phase.rawValue
        if case .merged = status { return T.merged }
        if p.rawValue < current { return T.success }
        if p.rawValue > current { return T.hairline }
        switch status {
        case .stuck: return T.danger
        case .retrying, .waiting: return T.warning
        case .prReady: return T.success
        case .stopped: return T.ink3
        default: return T.accent
        }
    }
}

// MARK: - Repo

/// One repo, or a workspace folder of several. With several repos, the chips pick one;
/// "All" lists every repo's state and every PR, each labelled with its repo.
struct RepoView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace
    @State private var picked: String?

    var body: some View {
        let shown = picked.map { [$0] } ?? ws.allRepos
        let prs = store.prs(in: ws.id).filter { shown.contains($0.repo ?? ws.allRepos[0]) }
        let branches = store.tasks(in: ws.id).filter {
            if case .merged = $0.status { return false }
            return shown.contains($0.repo ?? ws.allRepos[0])
        }
        Page {
            if ws.isMultiRepo {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        chip("All", on: picked == nil) { picked = nil }
                        ForEach(ws.allRepos, id: \.self) { r in chip(r.repoName, on: picked == r) { picked = r } }
                    }
                    .padding(.horizontal, 2)
                }
                .scrollClipDisabled()
            }
            Card {
                ForEach(Array(shown.enumerated()), id: \.element) { i, r in
                    if i > 0 { Hairline() }
                    let running = store.tasks(in: ws.id).filter { ($0.repo ?? ws.allRepos[0]) == r && $0.status.isLive }.count
                    Button { if ws.isMultiRepo { withAnimation(.snappy) { picked = r } } } label: {
                        Row(icon: "github", title: ws.isMultiRepo ? r.repoName : r) {
                            Text(running > 0 ? "main · \(running) worker\(running == 1 ? "" : "s")" : "main · clean").font(.mono(12)).foregroundStyle(T.ink2)
                        }
                    }
                    .buttonStyle(.plain)
                }
                Hairline()
                Link(destination: URL(string: "https://github.com")!) {
                    Row(icon: "open-new-window", title: picked == nil && ws.isMultiRepo ? "Open the repos on GitHub" : "Open on GitHub") { Chevron() }
                }
                .buttonStyle(.plain)
            }
            SectionLabel(text: "Pull requests")
            Card {
                if prs.isEmpty { Text("No pull requests yet").font(.sans(15)).foregroundStyle(T.ink2).padding(16) }
                ForEach(Array(prs.reversed().enumerated()), id: \.element.id) { i, pr in
                    if i > 0 { Hairline() }
                    Button { push(.pr(pr.id)) } label: {
                        Row(icon: pr.state.icon, title: pr.title,
                            detail: (ws.isMultiRepo && picked == nil ? "\((pr.repo ?? ws.allRepos[0]).repoName) · " : "") + "#\(pr.id) · \(pr.branch)",
                            iconColor: pr.state.color) {
                            Tag(text: pr.state.title, color: pr.state.color)
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
            SectionLabel(text: "Branches")
            Card {
                // Under "All" every repo has a main, so only worker branches are listed.
                if shown.count == 1 {
                    Row(icon: "git-branch", title: "main") { Text("default").font(.sans(13)).foregroundStyle(T.ink3) }
                } else if branches.isEmpty {
                    Text("Only main in each repo").font(.sans(15)).foregroundStyle(T.ink2).padding(16)
                }
                ForEach(Array(branches.enumerated()), id: \.element.id) { i, t in
                    if i > 0 || shown.count == 1 { Hairline() }
                    HStack(spacing: 14) {
                        Icon("git-branch", size: 20).frame(width: 22)
                        Text(t.branch).font(.mono(13)).foregroundStyle(T.ink).lineLimit(1)
                        Spacer()
                        Text(ws.isMultiRepo && picked == nil ? (t.repo ?? ws.allRepos[0]).repoName : "worker").font(.sans(13)).foregroundStyle(T.ink3).lineLimit(1)
                    }
                    .padding(.horizontal, 16).padding(.vertical, 13)
                }
            }
            SectionLabel(text: shown.count > 1 ? "Recent commits" : "Recent commits on main")
            Card {
                commit("feat(plates): plate math for kg and lb", (shown.count > 1 ? "\(shown[0].repoName) · " : "") + "a41c9e2 · 1 h")
                Hairline()
                commit("fix(review): handle an empty week", (shown.count > 1 ? "\(shown[shown.count - 1].repoName) · " : "") + "7be0f13 · 2 d")
            }
        }
        .animation(.snappy, value: picked)
    }

    private func chip(_ title: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button { withAnimation(.snappy) { action() } } label: {
            Text(title).font(.sans(14, on ? .semibold : .regular)).foregroundStyle(on ? T.onAccent : T.ink)
                .padding(.horizontal, 14).frame(height: 34)
                .background(on ? T.accent : T.well, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func commit(_ title: String, _ meta: String) -> some View {
        HStack(spacing: 14) {
            Icon("git-commit", size: 20).frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.sans(15)).foregroundStyle(T.ink)
                Text(meta).font(.mono(12)).foregroundStyle(T.ink2)
            }
            Spacer()
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }
}
