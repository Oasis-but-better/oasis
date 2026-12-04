import SwiftUI

/// One thread: your messages as bubbles, each agent reply as a document card.
struct InboxThreadView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let id: ThreadRef
    @State private var viewer: ViewerItem?
    @State private var fresh = false
    @State private var forwarding = false
    @State private var showSession = false
    @State private var gaveUp = false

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
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if let from = t.handoffFrom { handoffLine("Handed over from \(store.machineLabel(from.machine))", to: from) }
                    ForEach(messages) { m in
                        MessageView(message: m, thread: t, machine: machine) { att in
                            let imgs = m.attachments.filter(\.isImage)
                            viewer = ViewerItem(images: imgs, index: imgs.firstIndex(of: att) ?? 0, machine: machine)
                        }
                        .id(m.id)
                    }
                    if t.isWorking {
                        WorkingLine(text: "\(t.agent.shortName) is on it. You get one reply when it is done.")
                            .padding(.top, 4).id("working")
                    }
                    if let to = t.handoffTo { handoffLine("Handed over to \(store.machineLabel(to.machine))", to: to) }
                    if messages.isEmpty && store.inbox.errors[id.key] == nil && !t.isWorking {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                    }
                    if let err = store.inbox.errors[id.key], messages.isEmpty {
                        Text(err).font(.sans(14)).foregroundStyle(T.ink2)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 16)
            }
            .background(T.canvas)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: messages.count) { withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) } }
            .onChange(of: t.isWorking) { withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) } }
            .onAppear { proxy.scrollTo("end", anchor: .bottom) }
        }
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
                ReplyBar(agent: t.agent, fresh: fresh) { text in
                    store.replyInbox(id, text: text, fresh: fresh)
                    fresh = false
                }
            }
        }
        .toolbarVisibility(.hidden, for: .tabBar)
        .task(id: id) {
            store.loadInboxThread(id)
            store.readInbox(id)
        }
        .floatingHeader {
            BackButton()
        } center: {
            HeaderTitle(title: t.agent.shortName, subtitle: place)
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
    var openImage: (InboxAttachment) -> Void
    @State private var blocks: [MdBlock]?

    var body: some View {
        switch message.sender {
        case .owner: bubble
        case .system:
            Text(message.body).font(.sans(13)).foregroundStyle(T.ink2).multilineTextAlignment(.center)
                .frame(maxWidth: .infinity).padding(.horizontal, 12).padding(.vertical, 4)
        case .agent: reply
        }
    }

    private var bubble: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 4) {
                Text(message.body).font(.sans(16)).foregroundStyle(T.ink)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .background(T.accentSoft, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                Text(message.createdAt.inboxStamp).font(.sans(11, relativeTo: .caption2)).foregroundStyle(T.ink3)
            }
        }
    }

    private var reply: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let w = InboxMath.worked(message.workedMs) ?? (message.synthesized ? nil : "under a minute") {
                HStack(spacing: 6) {
                    Icon("timer", size: 14, color: T.ink3)
                    Text("\(thread.agent.shortName) worked \(w)").font(.sans(13)).foregroundStyle(T.ink2)
                }
                .padding(.leading, 4)
            }
            Card(padding: 16) {
                HStack(spacing: 10) {
                    AgentAvatar(provider: thread.agent, size: 30)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("\(thread.agent.shortName) to you").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                        Text(message.createdAt.inboxStamp).font(.sans(12)).foregroundStyle(T.ink3).lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    if message.kind == .question { Tag(text: "Question", color: T.warning) }
                }
                .padding(.bottom, 12)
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
            let b = message.body
            blocks = await Task.detached(priority: .userInitiated) { Markdown.parse(b) }.value
        }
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
    }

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
