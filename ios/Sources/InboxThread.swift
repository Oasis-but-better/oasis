import SwiftUI

/// One thread, read like an email thread: the subject on top, then one entry per message (sender line, Markdown body).
struct InboxThreadView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let id: ThreadRef
    @State private var viewer: ViewerItem?
    @State private var fresh = false
    @State private var forwarding = false
    @State private var showSession = false
    @State private var gaveUp = false
    /// Messages you opened or closed by hand; the rest follow Gmail: only the newest is open.
    @State private var opened: [String: Bool] = [:]
    @Environment(Nav.self) private var nav

    var body: some View {
        if let t = store.inbox.threads[id] {
            content(t)
        } else if store.inbox.errors[id.key] == nil && !gaveUp {
            // A thread opened from search may still be on its way from the Mac.
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(T.canvas)
                .floatingHeader { BackButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
                .task { try? await Task.sleep(for: .seconds(8)); gaveUp = true }
        } else {
            EmptyState(icon: "mail", title: "Thread not found", detail: "It may have been removed on your Mac.")
                .floatingHeader { BackButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    private func content(_ t: InboxThread) -> some View {
        let messages = store.inbox.messages[id] ?? []
        let machine = t.machine
        let wsName = store.workspace(t.workspaceRef)?.name ?? t.workspace
        let place = InboxMath.place(workspace: wsName, mac: store.machineLabel(machine), multiMac: store.multiMac)
        return VStack(spacing: 0) {
            ScrollViewReader { proxy in
            ScrollView {
                // A plain stack: threads are short, and lazy layout lost its place when a page card changed height.
                VStack(alignment: .leading, spacing: 0) {
                    if let from = t.handoffFrom {
                        handoffLine("Handed over from \(store.machineLabel(from.machine))", to: from).padding(.bottom, 10)
                    }
                    ForEach(Array(messages.enumerated()), id: \.element.id) { i, m in
                        if i > 0 { Hairline(inset: 0) }
                        let open = opened[m.id] ?? (i == messages.count - 1)
                        // An owner message went to the agent that answered it (a hand-over can change it mid-thread).
                        let to = messages[(i + 1)...].first { $0.sender == .agent }?.agent ?? t.agent
                        MessageView(message: m, thread: t, machine: machine, subject: i == 0 ? t.title : nil, sentTo: to, collapsed: !open,
                                    toggle: { withAnimation(.snappy) { opened[m.id] = !open } }) { att in
                            // One carousel over every image and page in the thread, in message order.
                            let all = messages.flatMap { $0.attachments.filter(\.isVisual) }
                            viewer = ViewerItem(images: all, index: all.firstIndex(of: att) ?? 0, machine: machine)
                        }
                        .padding(.vertical, 16)
                        .id(m.id)
                    }
                    if t.isWorking {
                        if !messages.isEmpty { Hairline(inset: 0) }
                        WorkingEntry(agent: t.agent, activity: t.activity).padding(.vertical, 16).id("working")
                    }
                    if let to = t.handoffTo {
                        handoffLine("Handed over to \(store.machineLabel(to.machine))", to: to).padding(.top, 10)
                    }
                    if messages.isEmpty && store.inbox.errors[id.key] == nil && !t.isWorking {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                    }
                    if let err = store.inbox.errors[id.key], messages.isEmpty {
                        Text(err).font(.sans(14)).foregroundStyle(T.ink2)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 20).padding(.top, 4).padding(.bottom, 16)
            }
            // Opens at the newest entry; a thread shorter than the screen still starts at the top.
            .defaultScrollAnchor(.top, for: .alignment)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .background(T.canvas)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: messages.count) { withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) } }
            .onChange(of: t.isWorking) { withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) } }
            // Messages often arrive after the first layout: then open at the start of the newest one.
            .task(id: messages.first?.id) {
                guard let last = messages.last?.id, messages.count > 1 else { return }
                try? await Task.sleep(for: .milliseconds(120))
                proxy.scrollTo(last, anchor: .top)
            }
            }
        }
        .background(T.canvas.ignoresSafeArea())
        .containerBackground(T.canvas, for: .navigation)
        .keyboardBar {
            if t.done {
                HStack {
                    Icon("check-circle", size: 20, color: T.success)
                    Text("Done").font(.sans(16, .semibold)).foregroundStyle(T.ink)
                    Spacer()
                    Button("Reopen") { store.reopenInbox(id) }.buttonStyle(.oasis(.secondary, compact: true))
                }
                .padding(.horizontal, 18).padding(.vertical, 10)
                .glass(26)
                .padding(.horizontal, 12).padding(.bottom, 6)
            } else {
                ReplyBar(agent: t.agent, others: others(t), fresh: fresh) { text, handTo, attachments in
                    do {
                        try await store.replyInbox(id, text: text, fresh: fresh, agent: handTo, attachments: attachments)
                        fresh = false
                        return true
                    } catch {
                        store.flash(error.localizedDescription, error: true)
                        return false
                    }
                }
            }
        }
        .toolbarVisibility(.hidden, for: .tabBar)
        // Marked read while it is open, also when the Mac connects after the thread opened.
        .onChange(of: t.unread) { if t.unread { store.readInbox(id) } }
        .task(id: id) {
            store.loadInboxThread(id)
            store.readInbox(id)
            nav.composeWorkspace = t.workspaceRef
        }
        .floatingHeader {
            BackButton()
        } center: {
            // Sticky: the subject on one line (cut with an ellipsis when long), the place under it.
            VStack(spacing: 1) {
                Text(t.title).font(.sans(16, .semibold, relativeTo: .headline)).foregroundStyle(T.ink)
                    .lineLimit(1).truncationMode(.tail)
                    .accessibilityAddTraits(.isHeader)
                Text(place).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1)
            }
        } trailing: {
            CircleMenu(icon: "more-horiz", label: "Thread actions", items: menu(t))
        }
        .fullScreenCover(item: $viewer) { ImageViewer(item: $0) }
        .sheet(isPresented: $forwarding) { forwardSheet(t) }
        .sheet(isPresented: $showSession) { SessionSheet(thread: t) }
    }

    /// "Handed over from <Mac>" / "Handed over to <Mac>": opens the thread on the other Mac.
    private func handoffLine(_ title: String, to link: HandoffLink) -> some View {
        Button {
            store.loadInboxThread(link.ref)
            push(.thread(link.ref))
        } label: {
            HStack(spacing: 8) {
                Icon("laptop", size: 18, color: T.ink2)
                Text(title).font(.sans(14, .medium)).foregroundStyle(T.ink)
                Chevron()
            }
            .padding(.horizontal, 14).frame(height: 38)
            .background(T.card, in: Capsule())
            .overlay(Capsule().strokeBorder(T.hairline, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity)
        .accessibilityLabel("\(title). Opens the thread")
    }

    private func menu(_ t: InboxThread) -> [MenuItem] {
        var items: [MenuItem] = []
        if !t.done {
            items.append(MenuItem(title: "Mark done", icon: "check") {
                store.doneInbox(id)
                store.flash("Marked done")
            })
        }
        items.append(MenuItem(title: "New session", icon: "refresh-double") {
            fresh = true
            store.flash("Your next reply starts a new session")
        })
        items.append(MenuItem(title: "Forward", icon: "forward") {
            if others(t).isEmpty { store.flash("No other agent is on in this workspace", error: true) } else { forwarding = true }
        })
        items.append(MenuItem(title: "Session details", icon: "terminal") { showSession = true })
        return items
    }

    private func others(_ t: InboxThread) -> [Provider] {
        guard let ws = store.workspace(t.workspaceRef) else { return [] }
        return store.enabledAgents(in: ws).filter { $0 != t.agent }
    }

    private func forwardSheet(_ t: InboxThread) -> some View {
        ChoiceSheet(title: "Forward to", sections: [(header: "Starts a new thread with this one as the brief",
                                                       choices: others(t).map { Choice(id: $0.rawValue, title: $0.title, detail: $0.agentRole) })],
                    selected: "") { pick in
            guard let p = Provider(rawValue: pick) else { return }
            Task {
                do {
                    let new = try await store.forwardInbox(id, to: p, note: nil)
                    store.flash("Forwarded to \(p.shortName)")
                    push(.thread(new))
                } catch { store.flash(error.localizedDescription, error: true) }
            }
        }
    }
}

// MARK: - One message

private struct MessageView: View {
    @Environment(AppStore.self) private var store
    let message: InboxMessage
    let thread: InboxThread
    let machine: String
    /// The thread's subject, for the first message only: its first line is not repeated under the subject.
    var subject: String? = nil
    /// For an owner message: the agent it went to.
    var sentTo: Provider? = nil
    /// Collapsed: the sender line and one line of the body, as in Gmail. Tap the sender line to toggle.
    var collapsed = false
    var toggle: () -> Void = {}
    var openImage: (InboxAttachment) -> Void
    @State private var blocks: [MdBlock]?

    var body: some View {
        switch message.sender {
        case .system:
            Text(message.body).font(.sans(13)).foregroundStyle(T.ink2).multilineTextAlignment(.center)
                .frame(maxWidth: .infinity).padding(.horizontal, 12)
        case .owner, .agent: entry
        }
    }

    /// Sender line (avatar, name, time), then the body as Markdown. The same for you and the agent.
    private var entry: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                if message.sender == .owner { OwnerAvatar(size: 30) } else { AgentAvatar(provider: author, size: 30) }
                // Email-style sender and recipient: "You to Antigravity", "Antigravity to you".
                (Text(message.sender == .owner ? "You" : author.shortName).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                 + Text(message.sender == .owner ? " to \(recipient.shortName)" : " to you").font(.sans(15)).foregroundStyle(T.ink3))
                    .lineLimit(1)
                if message.kind == .question { Tag(text: "Question", color: T.warning) }
                Spacer(minLength: 6)
                Text(message.createdAt.inboxStamp).font(.sans(12, relativeTo: .caption)).foregroundStyle(T.ink3).lineLimit(1)
            }
            .contentShape(Rectangle())
            .onTapGesture(perform: toggle)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)
            .accessibilityHint(collapsed ? "Shows the message" : "Hides the message")
            if collapsed {
                // One line inside the margins; no ellipsis, it fades out at the right edge.
                // The text sits in an overlay so its natural width never widens the entry.
                Text("M").font(.sans(14)).hidden()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .leading) {
                        Text(collapsedLine)
                            .font(.sans(14)).foregroundStyle(T.ink2).lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .clipped()
                    .mask(LinearGradient(stops: [.init(color: .black, location: 0.92), .init(color: .clear, location: 1)], startPoint: .leading, endPoint: .trailing))
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(collapsedLine)
                    .padding(.top, -4)
                    .contentShape(Rectangle()).onTapGesture(perform: toggle)
            } else {
            VStack(alignment: .leading, spacing: 12) {
                ForEach((blocks ?? []).indices, id: \.self) { MdBlockView(block: blocks![$0]) }
                leftover
                if let url = message.prURL, let pr = PRLink(string: url), !message.body.contains(url) {
                    PRChip(pr: pr)
                }
            }
            .textSelection(.enabled)
            }
        }
        .environment(\.mdImageResolver, MdImageResolver { imgs in AnyView(gallery(imgs.map { attachment(for: $0) })) })
        .environment(\.openURL, OpenURLAction { Markdown.isAllowed($0) ? .systemAction : .discarded })
        .task(id: message.body) {
            let b = InboxMath.bodyUnderSubject(message.body, subject: subject)
            blocks = await Task.detached(priority: .userInitiated) { Markdown.parse(b) }.value
        }
    }

    /// The collapsed line: the body under the subject, or the whole body when the subject is all there is.
    private var collapsedLine: String {
        let under = InboxMath.snippet(InboxMath.bodyUnderSubject(message.body, subject: subject))
        let line = under.isEmpty ? InboxMath.snippet(message.body) : under
        // Task-list boxes read as ticks, not raw Markdown.
        return line.replacingOccurrences(of: "[x]", with: "\u{2713}").replacingOccurrences(of: "[ ]", with: "\u{25CB}")
    }

    private func attachment(for img: MdImage) -> (InboxAttachment, String)? {
        let sha = img.src.hasPrefix("oasis-blob:") ? String(img.src.dropFirst("oasis-blob:".count)) : img.src
        guard let a = message.attachments.first(where: { $0.sha256 == sha }) else { return nil }
        return (a, img.alt.isEmpty ? a.name : img.alt)
    }

    /// Image attachments the body does not place itself, shown after it.
    @ViewBuilder private var leftover: some View {
        let referenced = Set(message.body.components(separatedBy: "oasis-blob:").dropFirst().map { String($0.prefix { $0 != ")" && $0 != " " && $0 != ">" }) })
        let rest = message.attachments.filter { $0.isImage && !referenced.contains($0.sha256) }
        if !rest.isEmpty { gallery(rest.map { ($0, $0.name) }) }
        // Standalone pages (charts) show inline, at their own height; tap opens the thread carousel.
        ForEach(message.attachments.filter(\.isPage)) { a in
            HTMLAttachmentCard(attachment: a, machine: machine) { openImage(a) }
        }
        let files = message.attachments.filter { !$0.isImage && !$0.isPage }
        if !files.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(files) { a in
                        HStack(spacing: 8) {
                            Icon("page", size: 16, color: T.ink2)
                            VStack(alignment: .leading, spacing: 0) {
                                Text(a.name).font(.sans(13, .medium)).foregroundStyle(T.ink).lineLimit(1)
                                Text(ByteCountFormatter.string(fromByteCount: Int64(a.bytes), countStyle: .file))
                                    .font(.sans(11)).foregroundStyle(T.ink3)
                            }
                        }
                        .padding(.horizontal, 12).padding(.vertical, 8)
                        .background(T.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                    }
                }
            }
        }
    }

    /// Who wrote an agent message: its own agent, else the thread's (older daemons).
    private var author: Provider { message.agent ?? thread.agent }
    /// Who an owner message went to.
    private var recipient: Provider { sentTo ?? thread.agent }

    @ViewBuilder private func gallery(_ items: [(InboxAttachment, String)?]) -> some View {
        let shown = items.compactMap { $0 }
        if !shown.isEmpty {
            let cap: CGFloat = shown.count == 1 ? 300 : 170
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 10) {
                    ForEach(Array(shown.enumerated()), id: \.offset) { _, pair in
                        let w = BlobImage.fit(CGSize(width: pair.0.width ?? 120, height: pair.0.height ?? 90), maxWidth: cap, maxHeight: 360).width
                        VStack(alignment: .leading, spacing: 5) {
                            BlobImage(attachment: pair.0, machine: machine, maxWidth: cap) { openImage(pair.0) }
                            Text(pair.1).font(.sans(12)).foregroundStyle(T.ink2).lineLimit(2)
                                .frame(width: max(w, 60), alignment: .leading)
                        }
                    }
                }
            }
            .scrollClipDisabled()
        }
    }
}

// MARK: - Session details

private struct SessionSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let thread: InboxThread

    var body: some View {
        let s = store.inbox.sessions[thread.ref]
        NavigationStack {
            Page(spacing: 18) {
                Card {
                    info("Agent", thread.agent.title)
                    Hairline(inset: 16)
                    info("Session", s?.vendorSession ?? "Not started", mono: true)
                    Hairline(inset: 16)
                    info("Folder", s?.folder.abbreviatingHome ?? "", mono: true)
                }
                if let cmd = s?.resumeCommand {
                    SectionLabel(text: "Resume on the Mac")
                    CodeBlock(text: cmd, copyable: true)
                }
                SectionLabel(text: "Runs")
                if let runs = s?.runs, !runs.isEmpty {
                    Card {
                        ForEach(Array(runs.enumerated()), id: \.element.id) { i, r in
                            if i > 0 { Hairline(inset: 16) }
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(r.outcome ?? r.state).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                                    Spacer()
                                    if let a = r.startedAt { Text(a.inboxStamp).font(.sans(12)).foregroundStyle(T.ink3) }
                                }
                                if let w = InboxMath.worked(r.workedMs) { Text("Worked \(w)").font(.sans(13)).foregroundStyle(T.ink2) }
                                if let code = r.exitCode { Text("Exit code \(code)").font(.mono(12)).foregroundStyle(T.ink2) }
                                if !r.denials.isEmpty {
                                    Text("Denied: " + r.denials.joined(separator: ", ")).font(.sans(13)).foregroundStyle(T.warning)
                                }
                            }
                            .padding(.horizontal, 16).padding(.vertical, 12)
                        }
                    }
                } else {
                    Text(s == nil ? "Reading from your Mac" : "No runs yet").font(.sans(15)).foregroundStyle(T.ink2)
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: "Session details")
            } trailing: {
                HeaderSpacer()
            }
        }
        .task { store.loadInboxSession(thread.ref) }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }

    private func info(_ k: String, _ v: String, mono: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(k).font(.sans(16)).foregroundStyle(T.ink)
            Spacer(minLength: 12)
            Text(v).font(mono ? .mono(12) : .sans(16)).foregroundStyle(T.ink2).multilineTextAlignment(.trailing).lineLimit(2).truncationMode(.middle)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }
}

// MARK: - Thread pieces

/// The last entry while a run is active: the agent's mark, "<Agent> is working" and what it is doing now.
private struct WorkingEntry: View {
    let agent: Provider
    let activity: String?
    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            AgentAvatar(provider: agent, size: 30)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text("\(agent.shortName) is working").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                    TypingDots()
                }
                if let activity {
                    Text(activity).font(.mono(12)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
                        .contentTransition(.opacity).animation(.snappy, value: activity)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// You: your Tailscale picture over your initial.
private struct OwnerAvatar: View {
    @Environment(AppStore.self) private var store
    var size: CGFloat = 30
    var body: some View {
        let owner = store.tailnetOwner
        ZStack {
            // Soft, like the agents' marks: the initial in the accent on a light accent circle.
            Text(String((owner?.name ?? (store.name.isEmpty ? "You" : store.name)).first ?? "Y").uppercased())
                .font(.sans(size * 0.42, .semibold)).foregroundStyle(T.accent)
                .frame(width: size, height: size)
                .background(T.accent.opacity(0.14), in: Circle())
            if let url = owner?.avatarURL {
                AsyncImage(url: url) { img in img.resizable().scaledToFill() } placeholder: { Color.clear }
                    .frame(width: size, height: size).clipShape(Circle())
            }
        }
        .accessibilityHidden(true)
    }
}
