import SwiftUI
import UIKit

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
    var onSend: (WorkspaceRef, Provider, String) async -> Bool

    @State private var text = ""
    @State private var agent: Provider?
    @State private var picking = false
    @State private var picked: WorkspaceRef?
    /// Set when a workspace pick cleared the agent: "<Agent> is off in <workspace>".
    @State private var note: String?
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
    /// The workspace chip shows while you write a job: focused, an agent picked, or text typed.
    private var expanded: Bool { focused || agent != nil || !text.isEmpty || picking }
    private var canSend: Bool { target != nil && live && agent != nil && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !sending }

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
                HStack(spacing: 10) {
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
            .padding(.horizontal, 14).padding(.vertical, 10)
            .contentShape(Rectangle())
            .onTapGesture { focused = true }
            .glass(26)
        }
        .padding(.horizontal, 12).padding(.bottom, 6).padding(.top, 4)
        .animation(.snappy(duration: 0.2), value: mentionPrefix != nil)
        .animation(.snappy(duration: 0.2), value: expanded)
        .sheet(isPresented: $picking) { workspacePicker }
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
        let ask = text.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            if await onSend(ws.ref, agent, ask) { text = ""; self.agent = nil }
        }
    }
}

/// The reply bar of a thread.
struct ReplyBar: View {
    let agent: Provider
    /// The other agents on in this workspace: `@` hands the thread to one of them.
    var others: [Provider] = []
    var fresh = false
    /// The text, and the agent to hand over to (nil: reply to the current one).
    var onSend: (String, Provider?) -> Void
    @State private var text = ""
    @State private var handTo: Provider?
    @FocusState private var focused: Bool

    private var canSend: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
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
            HStack(spacing: 10) {
                TextField(placeholder, text: $text, axis: .vertical)
                    .font(.sans(16)).lineLimit(1...5).focused($focused).submitLabel(.send).onSubmit(send)
                Button(action: send) {
                    Icon("arrow-up", size: 21, color: canSend ? T.onAccent : T.ink3)
                        .frame(width: 36, height: 36)
                        .background(canSend ? T.accent : T.well, in: Circle())
                }
                .buttonStyle(.plain).disabled(!canSend).accessibilityLabel("Send reply")
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .contentShape(Rectangle())
            .onTapGesture { focused = true }
            .glass(26)
        }
        .padding(.horizontal, 12).padding(.bottom, 6).padding(.top, 4)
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
        onSend(text.trimmingCharacters(in: .whitespacesAndNewlines), handTo)
        text = ""
        handTo = nil
    }
}
