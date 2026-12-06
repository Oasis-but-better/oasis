import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Lifts a bottom bar above the keyboard from the keyboard's own frame. The system's keyboard avoidance
/// is not reliable for a bar in a pushed view that was revealed again (the bar stayed behind the keyboard),
/// so the host turns it off and the bar follows the keyboard itself.
@MainActor
@Observable
final class KeyboardLift {
    var height: CGFloat = 0
    @ObservationIgnored nonisolated(unsafe) private var token: NSObjectProtocol?

    init() {
        token = NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] n in
            let end = (n.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .zero
            let duration = (n.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
            MainActor.assumeIsolated {
                guard let self else { return }
                let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
                let screen = window?.bounds.height ?? UIScreen.main.bounds.height
                let h = max(0, screen - end.minY - (window?.safeAreaInsets.bottom ?? 0))
                withAnimation(.easeOut(duration: duration)) { self.height = h }
            }
        }
    }

    deinit { if let token { NotificationCenter.default.removeObserver(token) } }
}

private struct KeyboardBar<Bar: View>: ViewModifier {
    @State private var kb = KeyboardLift()
    let bar: Bar
    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .bottom, spacing: 0) { bar.padding(.bottom, kb.height) }
            .ignoresSafeArea(.keyboard, edges: .bottom)
    }
}

extension View {
    /// A bottom bar that always sits above the keyboard, in a pushed view with no tab bar.
    func keyboardBar<Bar: View>(@ViewBuilder _ bar: () -> Bar) -> some View { modifier(KeyboardBar(bar: bar())) }

    /// A bottom bar on a tab's root view: it rests on the tab bar, and the system's keyboard avoidance carries
    /// it above the keyboard, which covers the tab bar while it is up.
    func tabBarComposer<Bar: View>(@ViewBuilder _ bar: () -> Bar) -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) { bar() }
    }
}

/// The inbox's new-job bar. A chip names the workspace the job goes to. Typing `@` lists the agents enabled in that
/// workspace; picking one shows a chip. Send starts a fresh session on that workspace's Mac.
struct Composer: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    var sending = false
    /// Returns true when the job was sent, so the bar clears.
    var onSend: (WorkspaceRef, Provider, String, [PendingAttachment]) async -> Bool

    @State private var text = ""
    @State private var agent: Provider?
    @State private var picking = false
    @State private var picked: WorkspaceRef?
    /// Set when a workspace pick cleared the agent: "<Agent> is off in <workspace>".
    @State private var note: String?
    @State private var attachments: [PendingAttachment] = []
    @State private var adding = false
    @FocusState private var focused: Bool

    /// A pick in this bar wins until the next send or launch arg; only a send is remembered (`nav.composeWorkspace`).
    private var target: Workspace? {
        picked.flatMap { store.workspace($0) }.flatMap { $0.archived ? nil : $0 } ?? nav.composeTarget(in: store)
    }
    private var enabled: [Provider] { target.map { store.enabledAgents(in: $0) } ?? [] }
    private var live: Bool { target.map { store.link(of: $0.machine) == .live } ?? false }
    private var offlineNote: String? {
        guard let t = target, !live else { return nil }
        return "\(store.machineLabel(t.machine)) is not connected"
    }
    private var mentionPrefix: String? {
        guard agent == nil, let at = text.lastIndex(of: "@") else { return nil }
        let tail = text[text.index(after: at)...]
        return tail.contains(" ") ? nil : String(tail).lowercased()
    }
    private var suggestions: [Provider] {
        guard let p = mentionPrefix else { return [] }
        return enabled.filter { p.isEmpty || $0.shortName.lowercased().hasPrefix(p) }
    }
    /// The workspace chip shows while you write a job: focused, an agent picked, attachments added, or text typed.
    private var expanded: Bool { focused || agent != nil || !text.isEmpty || !attachments.isEmpty || picking }
    private var hasContent: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty }
    private var canSend: Bool { target != nil && live && agent != nil && hasContent && !sending }

    var body: some View {
        VStack(spacing: 8) {
            if mentionPrefix != nil { picker }
            VStack(alignment: .leading, spacing: 8) {
                // At rest the bar is one line; the target shows once you start a job.
                if expanded {
                HStack(spacing: 8) {
                    workspaceChip
                    if let agent {
                        HStack(spacing: 6) {
                            AgentAvatar(provider: agent, size: 20)
                            Text(agent.shortName).font(.sans(14, .semibold)).foregroundStyle(T.ink)
                            Button { self.agent = nil } label: { Icon("xmark", size: 14, color: T.ink2) }
                                .buttonStyle(.plain).accessibilityLabel("Remove \(agent.shortName)")
                        }
                        .padding(.leading, 6).padding(.trailing, 10).frame(height: 30)
                        .background(T.well, in: Capsule())
                    }
                    Spacer(minLength: 0)
                }
                if let line = offlineNote ?? note {
                    Text(line).font(.sans(13)).foregroundStyle(offlineNote != nil ? T.danger : T.ink2).padding(.leading, 4)
                }
                }
                if !attachments.isEmpty {
                    AttachmentStrip(attachments: $attachments)
                }
                HStack(spacing: 10) {
                    AttachButton(disabled: attachments.count >= AppStore.maxAttachments || sending,
                                 action: { adding = true })
                    TextField(agent.map { "What should \($0.shortName) do?" } ?? "Type @ to pick an agent", text: $text, axis: .vertical)
                        .font(.sans(16)).lineLimit(1...5).focused($focused)
                        .submitLabel(.send).onSubmit { send() }
                    Button(action: send) {
                        Icon("arrow-up", size: 21, color: canSend ? T.onAccent : T.ink3)
                            .frame(width: 36, height: 36)
                            .background(canSend ? T.accent : T.well, in: Circle())
                    }
                    .buttonStyle(.plain).disabled(!canSend).accessibilityLabel("Send")
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 10)
            .contentShape(Rectangle())
            .onTapGesture { focused = true }
            .background(T.card.opacity(0.9), in: RoundedRectangle(cornerRadius: 26, style: .continuous))
            .glass(26)
        }
        .padding(.horizontal, 12).padding(.bottom, 6).padding(.top, 4)
        .animation(.snappy(duration: 0.2), value: mentionPrefix != nil)
        .animation(.snappy(duration: 0.2), value: expanded)
        .animation(.snappy(duration: 0.2), value: attachments.count)
        .sheet(isPresented: $picking) { workspacePicker }
        .attachmentPickers(attachments: $attachments, adding: $adding)
        .onChange(of: nav.composeWorkspace) { picked = nil }
    }

    /// The workspace the job goes to; the Mac label shows with 2 or more Macs paired.
    private var workspaceChip: some View {
        Button { picking = true } label: {
            HStack(spacing: 6) {
                Icon("folder", size: 14, color: T.ink2)
                Text(target.map { InboxMath.place(workspace: $0.name, mac: store.machineLabel($0.machine), multiMac: store.multiMac) } ?? "No workspace")
                    .font(.sans(14, .semibold)).foregroundStyle(T.ink).lineLimit(1)
                Icon("nav-arrow-down", size: 12, color: T.ink3)
            }
            .padding(.horizontal, 10).frame(height: 30)
            .background(T.well, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Workspace: \(target?.name ?? "none"). Change workspace")
    }

    /// Workspaces grouped by Mac.
    private var workspacePicker: some View {
        let sections = store.machines.compactMap { m -> (header: String?, choices: [Choice])? in
            let list = store.activeWorkspaces.filter { $0.machine == m.id }
            guard !list.isEmpty else { return nil }
            let off = store.link(of: m.id) != .live
            return (header: m.label + (off ? " · not connected" : ""), choices: list.map { Choice(id: $0.ref.key, title: $0.name, detail: $0.folder.abbreviatingHome) })
        }
        return ChoiceSheet(title: "Send to", sections: sections, selected: target?.ref.key ?? "") { key in
            guard let ref = WorkspaceRef(key: key), let ws = store.workspace(ref) else { return }
            picked = ref
            if let a = agent, !store.enabledAgents(in: ws).contains(a) {
                agent = nil
                note = "\(a.shortName) is off in \(ws.name)"
            } else {
                note = nil
            }
        }
    }

    private var picker: some View {
        VStack(spacing: 0) {
            if suggestions.isEmpty {
                Text(enabled.isEmpty ? "No agent is on in this workspace. Turn one on under Agents." : "No agent matches.")
                    .font(.sans(14)).foregroundStyle(T.ink2).padding(14).frame(maxWidth: .infinity, alignment: .leading)
            }
            ForEach(Array(suggestions.enumerated()), id: \.element) { i, p in
                if i > 0 { Hairline(inset: 56) }
                Button { pick(p) } label: {
                    HStack(spacing: 12) {
                        AgentAvatar(provider: p, size: 30)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("@\(p.shortName)").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                            Text(p.agentRole).font(.sans(13)).foregroundStyle(T.ink2).lineLimit(1)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 9).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
        .shadow(color: .black.opacity(0.1), radius: 12, y: 4)
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }

    private func pick(_ p: Provider) {
        agent = p
        note = nil
        if let at = text.lastIndex(of: "@") { text.removeSubrange(at...) }
        text = text.trimmingCharacters(in: CharacterSet(charactersIn: "@ "))
        focused = true
    }

    private func send() {
        Haptics.play(.tap)
        guard canSend, let agent, let ws = target else { return }
        let ask = text.trimmingCharacters(in: CharacterSet(charactersIn: "@").union(.whitespacesAndNewlines))
        let files = attachments
        // The bar clears at once; a failed send puts it back.
        let was = text
        text = ""
        self.agent = nil
        attachments = []
        Task {
            if await !onSend(ws.ref, agent, ask, files) {
                text = was
                self.agent = agent
                attachments = files
            }
        }
    }
}

/// The reply bar of a thread.
struct ReplyBar: View {
    let agent: Provider
    /// The other agents on in this workspace: `@` hands the thread to one of them.
    var others: [Provider] = []
    var fresh = false
    /// The text, the agent to hand over to (nil: reply to the current one), and any attached files. Returns true on send.
    var onSend: (String, Provider?, [PendingAttachment]) async -> Bool
    @State private var text = ""
    @State private var handTo: Provider?
    @State private var attachments: [PendingAttachment] = []
    @State private var adding = false
    @State private var sending = false
    @FocusState private var focused: Bool

    private var hasContent: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty }
    private var canSend: Bool { hasContent && !sending }
    private var placeholder: String {
        if let handTo { return "Brief \(handTo.shortName) on what to pick up" }
        return others.isEmpty ? "Reply to \(agent.shortName)" : "Reply to \(agent.shortName), or @ to hand over"
    }
    /// The partial name after a trailing `@`, while no hand-over is picked.
    private var mention: String? {
        guard handTo == nil, !others.isEmpty, let at = text.lastIndex(of: "@") else { return nil }
        let tail = text[text.index(after: at)...]
        return tail.contains(" ") ? nil : String(tail).lowercased()
    }
    private var matches: [Provider] {
        guard let m = mention else { return [] }
        return others.filter { m.isEmpty || $0.shortName.lowercased().hasPrefix(m) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if fresh {
                Text("Your next reply starts a new session").font(.sans(12)).foregroundStyle(T.ink2).padding(.horizontal, 16)
            }
            if mention != nil { handoverPicker }
            if let handTo {
                HStack(spacing: 6) {
                    AgentAvatar(provider: handTo, size: 20)
                    Text("Hand over to \(handTo.shortName)").font(.sans(14, .semibold)).foregroundStyle(T.ink)
                    Button { self.handTo = nil } label: { Icon("xmark", size: 14, color: T.ink2) }
                        .buttonStyle(.plain).accessibilityLabel("Keep \(agent.shortName)")
                }
                .padding(.leading, 6).padding(.trailing, 10).frame(height: 30)
                .background(T.well, in: Capsule())
                .padding(.horizontal, 14)
            }
            VStack(alignment: .leading, spacing: 8) {
                if !attachments.isEmpty {
                    AttachmentStrip(attachments: $attachments)
                }
                HStack(spacing: 10) {
                    AttachButton(disabled: attachments.count >= AppStore.maxAttachments || sending,
                                 action: { adding = true })
                    TextField(placeholder, text: $text, axis: .vertical)
                        .font(.sans(16)).lineLimit(1...5).focused($focused).submitLabel(.send).onSubmit(send)
                    Button(action: send) {
                        Icon("arrow-up", size: 21, color: canSend ? T.onAccent : T.ink3)
                            .frame(width: 36, height: 36)
                            .background(canSend ? T.accent : T.well, in: Circle())
                    }
                    .buttonStyle(.plain).disabled(!canSend).accessibilityLabel("Send reply")
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 10)
            .contentShape(Rectangle())
            .onTapGesture { focused = true }
            .background(T.card.opacity(0.9), in: RoundedRectangle(cornerRadius: 26, style: .continuous))
            .glass(26)
        }
        .padding(.horizontal, 12).padding(.bottom, 6).padding(.top, 4)
        .animation(.snappy(duration: 0.2), value: attachments.count)
        .attachmentPickers(attachments: $attachments, adding: $adding)
    }

    private var handoverPicker: some View {
        VStack(spacing: 0) {
            if matches.isEmpty {
                Text("No other agent matches.").font(.sans(14)).foregroundStyle(T.ink2).padding(14).frame(maxWidth: .infinity, alignment: .leading)
            }
            ForEach(Array(matches.enumerated()), id: \.element) { i, p in
                if i > 0 { Hairline(inset: 0) }
                Button { pick(p) } label: {
                    HStack(spacing: 10) {
                        AgentAvatar(provider: p, size: 26)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("Hand over to \(p.shortName)").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                            Text("\(p.shortName) picks up this thread with its history").font(.sans(12)).foregroundStyle(T.ink2)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 10).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .glass(20)
        .padding(.horizontal, 2)
    }

    /// Picking drops the typed `@name` and sets the hand-over chip.
    private func pick(_ p: Provider) {
        if let at = text.lastIndex(of: "@") { text = String(text[..<at]).trimmingCharacters(in: .whitespaces) }
        handTo = p
        Haptics.play(.tap)
    }

    private func send() {
        Haptics.play(.tap)
        guard canSend else { return }
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let to = handTo
        let files = attachments
        sending = true
        Task {
            defer { sending = false }
            if await onSend(body, to, files) {
                text = ""
                handTo = nil
                attachments = []
            }
        }
    }
}

// MARK: - Attachments

/// `+` button on the left edge of a composer bar: opens the "Add context" pane.
private struct AttachButton: View {
    var disabled = false
    var action: () -> Void

    var body: some View {
        Button { Haptics.play(.tap); action() } label: {
            Icon("plus", size: 20, color: disabled ? T.ink3 : T.ink2)
                .frame(width: 36, height: 36)
                .background(T.well, in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityLabel("Add photos or files")
    }
}

/// Horizontal strip of pending image thumbnails and file chips inside the composer pill.
private struct AttachmentStrip: View {
    @Binding var attachments: [PendingAttachment]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { item in
                    if let thumb = item.thumbnail {
                        ZStack(alignment: .topTrailing) {
                            Image(uiImage: thumb).resizable().scaledToFill()
                                .frame(width: 54, height: 54)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                            removeButton(for: item).offset(x: 4, y: -4)
                        }
                        .padding(.top, 4).padding(.trailing, 4)
                    } else {
                        HStack(spacing: 6) {
                            Icon("page", size: 15, color: T.ink2)
                            VStack(alignment: .leading, spacing: 0) {
                                Text(item.name).font(.sans(13, .medium)).foregroundStyle(T.ink).lineLimit(1)
                                Text(ByteCountFormatter.string(fromByteCount: Int64(item.data.count), countStyle: .file))
                                    .font(.sans(11)).foregroundStyle(T.ink3)
                            }
                            .frame(maxWidth: 130, alignment: .leading)
                            removeButton(for: item)
                        }
                        .padding(.leading, 10).padding(.trailing, 6).frame(height: 44)
                        .background(T.well, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                }
            }
            .padding(.horizontal, 4)
        }
    }

    private func removeButton(for item: PendingAttachment) -> some View {
        Button {
            Haptics.play(.tap)
            attachments.removeAll { $0.id == item.id }
        } label: {
            Icon("xmark", size: 11, color: T.ink2)
                .frame(width: 20, height: 20)
                .background(T.card, in: Circle())
                .overlay(Circle().strokeBorder(T.hairline, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Remove \(item.name)")
    }
}

private struct AttachmentPickersModifier: ViewModifier {
    @Environment(AppStore.self) private var store
    @Binding var attachments: [PendingAttachment]
    @Binding var adding: Bool
    @State private var next: AddContextAction?
    @State private var pickingPhotos = false
    @State private var pickingFiles = false
    @State private var shooting = false
    @State private var photoItems: [PhotosPickerItem] = []

    private var remaining: Int { max(1, AppStore.maxAttachments - attachments.count) }

    func body(content: Content) -> some View {
        content
            // The pane closes first; its pick opens once it is gone, so two sheets never fight.
            .sheet(isPresented: $adding, onDismiss: openNext) {
                AddContextSheet(attachments: $attachments) { next = $0 }
            }
            .fullScreenCover(isPresented: $shooting) {
                CameraPicker { image in
                    shooting = false
                    if let image { addCameraPhoto(image) }
                }
                .ignoresSafeArea()
            }
            .photosPicker(isPresented: $pickingPhotos, selection: $photoItems, maxSelectionCount: remaining, matching: .images)
            .fileImporter(isPresented: $pickingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                handleFiles(result)
            }
            .onChange(of: photoItems) { _, items in
                guard !items.isEmpty else { return }
                photoItems = []
                Task { await loadPhotos(items) }
            }
    }

    private func openNext() {
        switch next {
        case .library: pickingPhotos = true
        case .files: pickingFiles = true
        case .camera: shooting = true
        case nil: break
        }
        next = nil
    }

    private func addCameraPhoto(_ image: UIImage) {
        guard attachments.count < AppStore.maxAttachments else {
            store.flash("At most \(AppStore.maxAttachments) attachments per message", error: true)
            return
        }
        guard let data = image.jpegData(compressionQuality: 0.9), data.count <= AppStore.maxAttachmentBytes else {
            store.flash("Photo is over 10 MB", error: true)
            return
        }
        attachments.append(PendingAttachment(name: "photo-\(attachments.count + 1).jpg", data: data, thumbnail: image))
        Haptics.play(.tap)
    }

    @MainActor
    private func loadPhotos(_ items: [PhotosPickerItem]) async {
        var added = 0
        for item in items {
            guard attachments.count < AppStore.maxAttachments else {
                store.flash("At most \(AppStore.maxAttachments) attachments per message", error: true)
                break
            }
            do {
                guard let raw = try await item.loadTransferable(type: Data.self) else { continue }
                let (data, ext, thumb) = AttachmentMath.normalizeImage(raw)
                guard data.count <= AppStore.maxAttachmentBytes else {
                    store.flash("Image is over 10 MB", error: true)
                    continue
                }
                added += 1
                attachments.append(PendingAttachment(name: "photo-\(attachments.count + 1).\(ext)", data: data, thumbnail: thumb))
            } catch {
                store.flash("Could not load photo", error: true)
            }
        }
        if added > 0 { Haptics.play(.tap) }
    }

    private func handleFiles(_ result: Result<[URL], Error>) {
        switch result {
        case .failure(let err):
            store.flash(err.localizedDescription, error: true)
        case .success(let urls):
            for url in urls {
                guard attachments.count < AppStore.maxAttachments else {
                    store.flash("At most \(AppStore.maxAttachments) attachments per message", error: true)
                    break
                }
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                do {
                    if let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > AppStore.maxAttachmentBytes {
                        store.flash("\(url.lastPathComponent) is over 10 MB", error: true)
                        continue
                    }
                    let data = try Data(contentsOf: url)
                    guard data.count <= AppStore.maxAttachmentBytes else {
                        store.flash("\(url.lastPathComponent) is over 10 MB", error: true)
                        continue
                    }
                    let thumb = UIImage(data: data)
                    attachments.append(PendingAttachment(name: url.lastPathComponent, data: data, thumbnail: thumb))
                } catch {
                    store.flash("Could not read \(url.lastPathComponent)", error: true)
                }
            }
        }
    }
}

extension View {
    func attachmentPickers(attachments: Binding<[PendingAttachment]>, adding: Binding<Bool>) -> some View {
        modifier(AttachmentPickersModifier(attachments: attachments, adding: adding))
    }
}
