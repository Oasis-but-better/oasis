import LocalAuthentication
import SwiftTerm
import SwiftUI
import UIKit

// A shell on the Mac, in a workspace's folder (docs/protocol.md, "Terminal"). The Mac decides who may open one: it is off
// there by default, and each iPhone needs approval there. Output lives only in the terminal view: nothing is cached,
// nothing is queued, and the app detaches when the screen or the app goes away.

// MARK: - State per Mac (in memory only)

struct TerminalAccess: Equatable {
    struct Session: Equatable, Identifiable {
        let id: String
        let workspace: String
        let startedAt: Date?
    }

    enum Grant: String { case unavailable, none, pending, approved, revoked }

    /// False on a Mac whose daemon has no terminal.
    var supported = true
    var enabled = false
    var grant: Grant = .none
    var sessions: [Session] = []

    /// `v` is the snapshot's `terminal` or a `terminal` state value; nil on an older daemon.
    init(_ v: JSON?) {
        guard let v, v != .null else { supported = false; return }
        enabled = v["enabled"]?.bool ?? false
        grant = v["access"]?.string.flatMap(Grant.init) ?? .unavailable
        sessions = (v["sessions"]?.array ?? []).compactMap { s in
            guard let id = s["terminal"]?.string, let ws = s["workspace"]?.string else { return nil }
            return Session(id: id, workspace: ws, startedAt: s["started_at"]?.string.flatMap(Wire.date))
        }
    }
}

@MainActor
@Observable
final class TerminalHub {
    /// By machine; only while its link is live.
    private(set) var access: [String: TerminalAccess] = [:]
    @ObservationIgnored var send: (JSON, String) -> Bool = { _, _ in false }
    @ObservationIgnored fileprivate weak var current: TerminalSessionModel?

    func apply(_ v: JSON?, machine: String) {
        let new = TerminalAccess(v)
        guard access[machine] != new else { return }
        access[machine] = new
        tell(machine)
    }

    func linkDown(_ machine: String) {
        guard access.removeValue(forKey: machine) != nil else { return }
        tell(machine)
    }

    /// Directly, not through `onChange`: a drop and a reconnect in one view update must not look like no change.
    private func tell(_ machine: String) {
        if let current, current.machine == machine { current.accessChanged() }
    }

    /// `terminal.*` frames, in socket order.
    func receive(_ f: JSON, machine: String) {
        if let current, current.machine == machine, current.receive(f) { return }
        // The screen left before the reply came: end a shell nobody saw, let go of one that ran before.
        guard f["type"]?.string == "terminal.opened", let id = f["terminal"]?.string else { return }
        _ = send(.obj(["type": .string(f["reattached"]?.bool == true ? "terminal.detach" : "terminal.close"), "terminal": .string(id)]), machine)
    }
}

/// Face ID, Touch ID or the device passcode. A gate on this iPhone only: the Mac cannot check it.
private enum DeviceUnlock {
    case ok, cancelled, noPasscode, failed

    @MainActor static func ask(_ reason: String) async -> DeviceUnlock {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return .noPasscode }
        do { return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) ? .ok : .failed } catch {
            switch (error as? LAError)?.code {
            case .userCancel, .systemCancel, .appCancel: return .cancelled
            default: return .failed
            }
        }
    }
}

// MARK: - One session on screen

@MainActor
@Observable
final class TerminalSessionModel {
    enum Phase: Equatable {
        /// Waiting for the link or for the Mac's answer about access.
        case idle
        case off, waiting, unsupported
        case denied(String)
        /// Allowed on the Mac; needs the owner's unlock here.
        case locked(String?)
        case connecting
        case live
        case ended(String)
    }

    let workspace: String
    let machine: String
    private let macName: String
    private let hub: TerminalHub

    private(set) var phase: Phase = .idle
    private(set) var terminal: String?
    @ObservationIgnored let host = TerminalHost()
    @ObservationIgnored private var requestID: String?
    @ObservationIgnored private var sentSize = (0, 0)
    @ObservationIgnored private var lastSeq = 0
    @ObservationIgnored private var muted = false
    @ObservationIgnored private var unlocking = false
    /// Goes up whenever the screen, the app or the link goes away: an unlock or a reply from before counts for nothing.
    @ObservationIgnored private var epoch = 0
    @ObservationIgnored private var visible = false

    /// Input per frame, below the Mac's 64 KB.
    private static let chunk = 16 * 1024

    init(workspace: String, machine: String, macName: String, hub: TerminalHub) {
        self.workspace = workspace; self.machine = machine; self.macName = macName; self.hub = hub
        host.onInput = { [weak self] in self?.input($0) }
        host.onResize = { [weak self] in self?.sendSize() }
    }

    var sessions: [TerminalAccess.Session] { hub.access[machine]?.sessions.filter { $0.workspace == workspace } ?? [] }
    var isLive: Bool { phase == .live }

    // MARK: Screen and link

    func appear() {
        visible = true
        hub.current = self
        // Only from a fresh start: the unlock prompt itself makes the app inactive and active again.
        if phase == .idle { accessChanged() }
    }

    /// The screen or the app goes away: the shell keeps running on the Mac for a while, the output leaves the phone.
    func leave() {
        visible = false
        epoch += 1
        if phase == .live, let terminal { send("terminal.detach", terminal) }
        requestID = nil
        unlocking = false
        host.clear()
        if case .ended = phase {} else { phase = .idle }
        if hub.current === self { hub.current = nil }
    }

    /// The Mac's answer about access came, changed, or went away with the link.
    fileprivate func accessChanged() {
        guard visible else { return }
        guard let a = hub.access[machine] else {
            if case .ended = phase { return }
            epoch += 1
            requestID = nil
            unlocking = false
            host.clear()
            phase = .idle
            return
        }
        switch phase {
        // A session here ends with its own exit frame.
        case .live, .connecting, .ended: return
        default: break
        }
        if let g = gate(a) { phase = g; return }
        switch phase {
        case .idle, .off, .unsupported: resume(a)
        case .waiting: if a.grant == .approved { resume(a) }
        case .denied: phase = .locked(nil)
        default: break
        }
    }

    /// Why the Mac would refuse, when that is already known. Nil: ask for the unlock.
    private func gate(_ a: TerminalAccess) -> Phase? {
        if !a.supported { return .unsupported }
        if !a.enabled { return .off }
        switch a.grant {
        case .unavailable: return .denied("\(macName) only opens a terminal for an iPhone connected over Tailscale.")
        case .revoked: return .denied("Access from this iPhone was turned off on \(macName).")
        case .pending: return .waiting
        case .none, .approved: return nil
        }
    }

    private func resume(_ a: TerminalAccess) {
        if let terminal, !a.sessions.contains(where: { $0.id == terminal }) {
            self.terminal = nil
            phase = .ended("The shell ended while this iPhone was away.")
            return
        }
        phase = .locked(nil)
        start(terminal ?? sessions.last?.id)
    }

    // MARK: Open and attach

    /// Attaches to `id`, or opens a new shell. Always after Face ID or the passcode.
    func start(_ id: String?) {
        guard visible, !unlocking, phase != .connecting else { return }
        unlocking = true
        let mine = epoch
        Task {
            let unlock = await DeviceUnlock.ask("Open a terminal on \(macName)")
            guard mine == epoch, visible else { return }
            unlocking = false
            switch unlock {
            case .ok: connect(id)
            case .cancelled: if !isLive { phase = .locked(nil) }
            case .noPasscode: if !isLive { phase = .locked("Set a passcode on this iPhone first.") }
            case .failed: if !isLive { phase = .locked("This iPhone could not confirm it is you.") }
            }
        }
    }

    private func connect(_ id: String?) {
        if phase == .live, let terminal, terminal != id { send("terminal.detach", terminal) }
        let (cols, rows) = host.fresh()
        let request = UUID().uuidString
        terminal = id
        requestID = request
        lastSeq = 0
        sentSize = (cols, rows)
        phase = .connecting
        let frame = JSON.obj([
            "type": .string(id == nil ? "terminal.open" : "terminal.attach"), "id": .string(request),
            "workspace": id == nil ? .string(workspace) : nil, "terminal": JSON.str(id),
            "cols": JSON.num(cols), "rows": JSON.num(rows),
        ])
        guard hub.send(frame, machine) else { fail("\(macName) is not answering right now."); return }
        Task {
            try? await Task.sleep(for: .seconds(20))
            if requestID == request, phase == .connecting { fail("\(macName) did not answer.") }
        }
    }

    private func fail(_ message: String) {
        requestID = nil
        host.clear()
        phase = .locked(message)
    }

    func close() {
        guard phase == .live, let terminal else { return }
        send("terminal.close", terminal)
    }

    // MARK: Frames

    /// False when the frame is not about this session.
    fileprivate func receive(_ f: JSON) -> Bool {
        switch f["type"]?.string {
        case "terminal.opened":
            guard let requestID, f["id"]?.string == requestID, let id = f["terminal"]?.string else { return false }
            self.requestID = nil
            terminal = id
            if let replay = f["replay"]?.string.flatMap({ Data(base64Encoded: $0) }) {
                // Queries in old output were answered when it was new.
                muted = true
                host.feed(replay)
                muted = false
            }
            phase = .live
            sendSize()
            host.focus()
        case "terminal.denied":
            guard let requestID, f["id"]?.string == requestID else { return false }
            self.requestID = nil
            host.clear()
            let message = f["message"]?.string ?? "\(macName) refused the terminal."
            switch f["reason"]?.string {
            case "off": terminal = nil; phase = .off
            case "pending": terminal = nil; phase = .waiting
            case "not_found": terminal = nil; phase = .ended("That shell has ended.")
            default: terminal = nil; phase = .denied(message)
            }
        case "terminal.output":
            guard f["terminal"]?.string == terminal, phase == .live else { return false }
            guard let seq = f["seq"]?.int, seq == lastSeq + 1, let data = f["data"]?.string.flatMap({ Data(base64Encoded: $0) }) else {
                if let terminal { send("terminal.detach", terminal) }
                fail("Some output was lost. Open the terminal again.")
                return true
            }
            lastSeq = seq
            host.feed(data)
        case "terminal.exit":
            guard f["terminal"]?.string == terminal else { return false }
            terminal = nil
            requestID = nil
            host.clear()
            phase = .ended(endText(f["reason"]?.string, code: f["code"]?.int))
        default:
            return false
        }
        return true
    }

    private func endText(_ reason: String?, code: Int?) -> String {
        switch reason {
        case "revoked": "Access from this iPhone was turned off on \(macName)."
        case "off": "Terminal was turned off on \(macName)."
        case "detached": "The shell was left for too long, or opened on another connection."
        case "shutdown": "Oasis stopped on \(macName)."
        case "closed": "The shell was closed."
        default: code.map { $0 == 0 ? "The shell exited." : "The shell exited with code \($0)." } ?? "The shell exited."
        }
    }

    // MARK: Input

    private func send(_ type: String, _ id: String) {
        _ = hub.send(.obj(["type": .string(type), "terminal": .string(id)]), machine)
    }

    private func input(_ bytes: ArraySlice<UInt8>) {
        guard phase == .live, !muted, let terminal else { return }
        var rest = bytes
        while !rest.isEmpty {
            let part = rest.prefix(Self.chunk)
            rest = rest.dropFirst(part.count)
            _ = hub.send(.obj(["type": .string("terminal.input"), "terminal": .string(terminal), "data": .string(Data(part).base64EncodedString())]), machine)
        }
    }

    private func sendSize() {
        guard phase == .live, let terminal else { return }
        let size = host.size
        guard size != sentSize else { return }
        sentSize = size
        _ = hub.send(.obj(["type": .string("terminal.resize"), "terminal": .string(terminal), "cols": JSON.num(size.0), "rows": JSON.num(size.1)]), machine)
    }
}

// MARK: - Terminal view

/// SwiftTerm, with everything that could leave the view taken out: no OSC 52 clipboard writes, no links, no bell, no titles.
@MainActor
final class TerminalHost: NSObject, @preconcurrency TerminalViewDelegate {
    let container = TerminalContainer()
    var onInput: (ArraySlice<UInt8>) -> Void = { _ in }
    var onResize: () -> Void = {}
    var onCtrl: (Bool) -> Void = { _ in }
    private var view: OasisTerminalView?

    override init() {
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(ctrlReset(_:)),
                                               name: Notification.Name("SwiftTerm.TerminalView.controlModifierReset"), object: nil)
    }

    /// An empty terminal. Returns its size.
    func fresh() -> (Int, Int) {
        clear()
        let usable = container.bounds.width > 80 && container.bounds.height > 80
        let v = OasisTerminalView(frame: usable ? container.bounds : CGRect(x: 0, y: 0, width: 360, height: 480))
        v.setUp()
        v.terminalDelegate = self
        view = v
        container.show(v)
        return size
    }

    /// Drops the output and its scrollback.
    func clear() {
        guard let v = view else { return }
        view = nil
        v.terminalDelegate = nil
        _ = v.resignFirstResponder()
        v.updateUiClosed()
        v.removeFromSuperview()
        onCtrl(false)
    }

    /// Within the Mac's bounds (docs/protocol.md).
    var size: (Int, Int) {
        guard let t = view?.getTerminal() else { return (80, 24) }
        return (min(500, max(2, t.cols)), min(300, max(1, t.rows)))
    }

    func feed(_ data: Data) { view?.feed(byteArray: [UInt8](data)[...]) }
    func focus() { _ = view?.becomeFirstResponder() }
    func hideKeyboard() { _ = view?.resignFirstResponder() }
    func type(_ bytes: [UInt8]) { view?.send(bytes) }

    func arrow(_ letter: String) {
        guard let v = view else { return }
        type([0x1b] + Array((v.getTerminal().applicationCursor ? "O" : "[").utf8) + Array(letter.utf8))
    }

    func toggleCtrl() {
        guard let v = view else { return }
        v.controlModifier.toggle()
        onCtrl(v.controlModifier)
    }

    @objc private func ctrlReset(_ n: Notification) {
        if n.object as? UIView === view { onCtrl(false) }
    }

    // TerminalViewDelegate
    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) { onResize() }
    func send(source: TerminalView, data: ArraySlice<UInt8>) { onInput(data) }
    func setTerminalTitle(source: TerminalView, title: String) {}
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    func scrolled(source: TerminalView, position: Double) {}
    func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {}
    func bell(source: TerminalView) {}
    func clipboardCopy(source: TerminalView, content: Data) {}
    func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
}

final class TerminalContainer: UIView {
    func show(_ v: UIView) {
        if bounds.width > 80, bounds.height > 80 { v.frame = bounds }
        addSubview(v)
        v.layoutIfNeeded()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        // Mid-transition sizes would reach the shell as a one-row screen.
        guard bounds.width > 80, bounds.height > 80 else { return }
        for v in subviews where v.frame != bounds { v.frame = bounds }
    }
}

final class OasisTerminalView: TerminalView {
    func setUp() {
        // The default 16 colours are made for a dark screen, so the terminal is dark in both appearances.
        let dark = UITraitCollection(userInterfaceStyle: .dark)
        let ink = UIColor(T.ink).resolvedColor(with: dark), canvas = UIColor(T.canvas).resolvedColor(with: dark)
        font = UIFont(name: "DMMono-Regular", size: 12) ?? .monospacedSystemFont(ofSize: 12, weight: .regular)
        nativeForegroundColor = ink
        nativeBackgroundColor = canvas
        backgroundColor = canvas
        caretColor = UIColor(T.accent).resolvedColor(with: dark)
        keyboardAppearance = .dark
        contentInsetAdjustmentBehavior = .never
        inputAccessoryView = nil
    }

    /// SwiftTerm 1.10.1 draws a partial rectangle from the wrong row after a scroll, so every redraw covers the view.
    override func setNeedsDisplay(_ rect: CGRect) { super.setNeedsDisplay(bounds) }

    /// The clipboard must not end a bracketed paste early and type the rest as commands.
    override func paste(_ sender: Any?) {
        guard let text = UIPasteboard.general.string else { return }
        let clean = text.replacingOccurrences(of: "\u{1b}", with: "").replacingOccurrences(of: "\u{9b}", with: "")
        if getTerminal().bracketedPasteMode {
            send(txt: "\u{1b}[200~" + clean + "\u{1b}[201~")
        } else {
            send(txt: clean)
        }
    }
}

private struct TerminalSurface: UIViewRepresentable {
    let host: TerminalHost
    func makeUIView(context: Context) -> TerminalContainer { host.container }
    func updateUIView(_ view: TerminalContainer, context: Context) {}
}

// MARK: - Screen

struct TerminalScreen: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var phase
    let workspace: WorkspaceRef
    @State private var model: TerminalSessionModel?
    @State private var ctrl = false

    private var machine: String { workspace.machine }
    private var macName: String { store.machineLabel(workspace.machine) }

    var body: some View {
        ZStack {
            if let model {
                VStack(spacing: 0) {
                    TerminalSurface(host: model.host)
                        .padding(.horizontal, 8)
                        .background(T.canvas.environment(\.colorScheme, .dark))
                    KeyBar(host: model.host, ctrl: ctrl)
                }
                .opacity(model.isLive ? 1 : 0)
                .allowsHitTesting(model.isLive)
                .accessibilityHidden(!model.isLive)
                if !model.isLive { state(model) }
            }
            // The app switcher keeps a picture of the screen: it must not show the terminal.
            if phase != .active { T.canvas.ignoresSafeArea() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background { T.canvas.ignoresSafeArea() }
        .floatingHeader {
            BackButton()
        } center: {
            HeaderTitle(title: "Terminal", subtitle: macName)
        } trailing: {
            if let model, model.isLive { CircleMenu(icon: "more-horiz", label: "Terminal actions", items: menuItems(model)) } else { HeaderSpacer() }
        }
        .onAppear {
            let m = model ?? TerminalSessionModel(workspace: workspace.id, machine: machine, macName: macName, hub: store.terminalHub)
            m.host.onCtrl = { ctrl = $0 }
            model = m
            m.appear()
        }
        .onDisappear { model?.leave() }
        .onChange(of: phase) { _, now in
            if now == .background { model?.leave() }
            if now == .active { model?.appear() }
        }
    }

    private func menuItems(_ model: TerminalSessionModel) -> [MenuItem] {
        var items = [MenuItem(title: "New terminal", icon: "plus") { model.start(nil) }]
        for s in model.sessions where s.id != model.terminal {
            let time = s.startedAt?.formatted(date: .omitted, time: .shortened)
            items.append(MenuItem(title: time.map { "Switch to the one from \($0)" } ?? "Switch terminal", icon: "terminal") { model.start(s.id) })
        }
        items.append(MenuItem(title: "End terminal", icon: "xmark-circle", destructive: true) { model.close() })
        return items
    }

    @ViewBuilder private func state(_ model: TerminalSessionModel) -> some View {
        Page(spacing: 16) {
            if store.link(of: machine) != .live, !isEnded(model) {
                EmptyState(icon: "wifi-off", title: "\(macName) is offline",
                           detail: "The terminal needs a live connection. A shell you left keeps running on the Mac for 30 minutes.")
            } else {
                switch model.phase {
                case .idle, .live:
                    waiting("Asking \(macName)")
                case .connecting:
                    waiting("Opening a shell")
                case .off:
                    EmptyState(icon: "terminal", title: "Terminal is off", detail: "It can only be turned on from \(macName). Run this there, then approve this iPhone:")
                    CodeBlock(text: "oasis terminal on", copyable: true)
                case .waiting:
                    EmptyState(icon: "shield-question", title: "Waiting for approval", detail: "Approve this iPhone on \(macName) in oasis, Settings, iPhone terminal. Or run:")
                    CodeBlock(text: "oasis terminal list\noasis terminal approve <device>", copyable: false)
                case .denied(let why):
                    EmptyState(icon: "shield-xmark", title: "Not allowed", detail: why)
                    Button("Try again") { model.start(nil) }
                        .buttonStyle(.oasis(.quiet))
                        .environment(\.fullWidthButtons, true)
                case .unsupported:
                    EmptyState(icon: "terminal", title: "Update Oasis", detail: "The version on \(macName) has no terminal. Run this there:")
                    CodeBlock(text: "oasis update", copyable: true)
                case .locked(let why):
                    EmptyState(icon: "lock", title: "Confirm it is you", detail: why ?? "A terminal can run any command on \(macName), so it opens after Face ID or your passcode.")
                    open("Open terminal", model, model.terminal ?? model.sessions.last?.id)
                case .ended(let why):
                    EmptyState(icon: "terminal", title: "Terminal ended", detail: why)
                    open("New terminal", model, nil).needsMac("A terminal").environment(\.machine, machine)
                }
            }
        }
    }

    private func isEnded(_ model: TerminalSessionModel) -> Bool {
        if case .ended = model.phase { return true }
        return false
    }

    private func waiting(_ text: String) -> some View {
        VStack(spacing: 12) {
            ProgressView().tint(T.ink2)
            Text(text).font(.sans(15)).foregroundStyle(T.ink2)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 64)
    }

    private func open(_ title: String, _ model: TerminalSessionModel, _ id: String?) -> some View {
        Button(title) { model.start(id) }
            .buttonStyle(.oasis(.primary))
            .environment(\.fullWidthButtons, true)
    }
}

/// The keys a phone keyboard does not have.
private struct KeyBar: View {
    let host: TerminalHost
    let ctrl: Bool

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                key("esc", label: "Escape") { host.type([0x1b]) }
                key("tab", label: "Tab") { host.type([0x09]) }
                key("ctrl", label: "Control", on: ctrl) { host.toggleCtrl() }
                    .accessibilityAddTraits(ctrl ? .isSelected : [])
                key("ctrl-C", label: "Control C") { host.type([0x03]) }
                arrow("nav-arrow-left", "Left") { host.arrow("D") }
                arrow("nav-arrow-down", "Down") { host.arrow("B") }
                arrow("nav-arrow-down", "Up", turn: 180) { host.arrow("A") }
                arrow("nav-arrow-right", "Right") { host.arrow("C") }
                key("hide", label: "Hide keyboard") { host.hideKeyboard() }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(T.canvas)
        .overlay(alignment: .top) { Hairline(inset: 0) }
    }

    private func key(_ text: String, label: String, on: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(text).font(.mono(13)).foregroundStyle(on ? T.onAccent : T.ink)
                .padding(.horizontal, 12)
                .frame(minWidth: 44, minHeight: 44)
                .background(on ? T.accent : T.well, in: RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func arrow(_ icon: String, _ label: String, turn: Double = 0, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Icon(icon, size: 20, color: T.ink)
                .rotationEffect(.degrees(turn))
                .frame(width: 44, height: 44)
                .background(T.well, in: RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .buttonRepeatBehavior(.enabled)
        .accessibilityLabel(label)
    }
}
