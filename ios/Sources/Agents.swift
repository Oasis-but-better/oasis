import SwiftUI

/// One agent's remote-control host for a workspace, as the daemon reports it (`host_status`).
struct AgentHost: Equatable, Hashable {
    var on = false
    var running = false
    /// Claude: the `https://claude.ai/code?environment=...` link the host printed.
    var url: URL?
    /// Why an on host is down.
    var error: String?
    /// Antigravity: the instance name from `agy remote-control status`.
    var instance: String?

    enum Phase: Equatable { case off, starting, running, failed(String) }

    var phase: Phase {
        if !on { return .off }
        if running { return .running }
        if let error { return .failed(error) }
        return .starting
    }

    /// The line under an agent's switch: an error, or "Starting…" while it comes up. Nothing otherwise.
    /// `pending` is the value a switch is being set to; `failure` is the error that change returned.
    func detail(pending: Bool?, failure: String?) -> String? {
        if let failure { return failure }
        if let pending { return pending ? "Starting…" : nil }
        switch phase {
        case .failed(let e): return e
        case .starting: return "Starting…"
        case .off, .running: return nil
        }
    }
}

/// Machine-level serving toggles (`serve_claude`, `serve_agy` in daemon settings).
struct HostServing: Equatable {
    var claude = false
    var agy = false

    func isOn(_ a: Agent) -> Bool { a == .claude ? claude : agy }
}

/// Machine-level serving status from `snapshot.host_status` / `state` entity `host_status`.
struct MachineHostStatus: Equatable {
    struct Claude: Equatable {
        var on = false
        var running = 0
        var total = 0
    }
    struct Agy: Equatable {
        var on = false
        var running = false
        var instance: String?
    }
    var claude = Claude()
    var agy = Agy()
}

/// Result of `workspace.open_session`.
struct OpenSessionResult: Equatable, Identifiable {
    var id: String { "\(harness.rawValue)|\(url.absoluteString)|\(folder)" }
    let url: URL
    let harness: Agent
    let instance: String?
    let folder: String
    let note: String?
}

enum Agent: String, CaseIterable {
    case claude, agy

    var title: String { self == .claude ? "Claude Code" : "Antigravity" }
    var serveTitle: String { self == .claude ? "Serve Claude Code" : "Serve Antigravity" }
    var openTitle: String { self == .claude ? "Open in Claude" : "Open in Antigravity" }
    /// Brand glyph, drawn in ink like every other row icon.
    var icon: String { self == .claude ? "claudecode" : "antigravity" }
    static let claudeFallback = URL(string: "https://claude.ai/code")!
    static let antigravity = URL(string: "https://antigravity.google.com")!
}

extension Workspace {
    func host(_ a: Agent) -> AgentHost { a == .claude ? claude : agy }

    /// Where "Open in ..." goes.
    func openURL(_ a: Agent) -> URL {
        switch a {
        case .claude: claude.url ?? Agent.claudeFallback
        case .agy: Agent.antigravity
        }
    }
}

/// Machine-level serving switches in flight and their errors, by machine and agent.
@MainActor
@Observable
final class MachineServingSwitches {
    struct Key: Hashable { let machine: String; let agent: Agent }
    var pending: [Key: Bool] = [:]
    var errors: [Key: String] = [:]
}

extension AppStore {
    func setMachineServing(_ a: Agent, on: Bool, machine: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let key = a == .claude ? "serve_claude" : "serve_agy"
        _ = try await live.commandAsync("settings.update", .obj([key: .bool(on)]), machine: machine, timeoutSeconds: 90)
    }

    func machineServingIsOn(_ a: Agent, machine: String) -> Bool {
        machineServingSwitches.pending[.init(machine: machine, agent: a)] ?? hostServing(for: machine).isOn(a)
    }

    func machineServingBusy(_ a: Agent, machine: String) -> Bool {
        machineServingSwitches.pending[.init(machine: machine, agent: a)] != nil
    }

    func machineServingDetail(_ a: Agent, machine: String) -> String? {
        let k = MachineServingSwitches.Key(machine: machine, agent: a)
        if let err = machineServingSwitches.errors[k] { return err }
        if let p = machineServingSwitches.pending[k] { return p ? "Starting…" : "Stopping…" }
        let serving = hostServing(for: machine).isOn(a)
        let st = hostStatus(for: machine)
        if !serving {
            return a == .claude ? "One host per active workspace" : "One host for this Mac"
        }
        if a == .claude {
            return "\(st.claude.running)/\(st.claude.total) active workspaces running"
        }
        if st.agy.running {
            return st.agy.instance.map { "Running · \($0)" } ?? "Running"
        }
        return "Starting…"
    }

    func switchMachineServing(_ a: Agent, on: Bool, machine: String) {
        guard reachable("Switching an agent host", on: machine) else { return }
        let k = MachineServingSwitches.Key(machine: machine, agent: a)
        machineServingSwitches.errors[k] = nil
        machineServingSwitches.pending[k] = on
        Task { @MainActor in
            do { try await setMachineServing(a, on: on, machine: machine) } catch { machineServingSwitches.errors[k] = error.localizedDescription }
            machineServingSwitches.pending[k] = nil
        }
    }
}

/// Machine-level serving switches ("Serve Claude Code" / "Serve Antigravity") for one Mac.
struct MachineServingSection: View {
    @Environment(AppStore.self) private var store
    let mid: String
    var title: String = "Remote-control serving"

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionLabel(text: title)
            Card {
                row(.claude)
                Hairline()
                row(.agy)
            }
        }
    }

    private func row(_ a: Agent) -> some View {
        Row(icon: a.icon, title: a.serveTitle, detail: store.machineServingDetail(a, machine: mid), detailLines: 2) {
            Toggle(a.serveTitle, isOn: Binding(
                get: { store.machineServingIsOn(a, machine: mid) },
                set: { store.switchMachineServing(a, on: $0, machine: mid) }
            ))
            .labelsHidden().tint(T.toggle).disabled(store.machineServingBusy(a, machine: mid))
            .needsMac("Switching an agent host")
            .environment(\.machine, mid)
        }
    }
}

/// The "Open fresh session" section on a workspace page: harness picker (remembering last choice),
/// warm-up progress for Claude, and the Antigravity instance + folder hint sheet.
struct AgentsSection: View {
    let ws: Workspace
    @Environment(AppStore.self) private var store
    @Environment(\.openURL) private var openURL
    @State private var busy = false
    @State private var errorText: String?
    @State private var agyHint: OpenSessionResult?

    private var harnessBinding: Binding<Agent> {
        Binding(get: { store.lastOpenHarness }, set: { store.lastOpenHarness = $0 })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionLabel(text: "Session")
            Segmented(options: Agent.allCases.map { ($0, $0.title) }, selection: harnessBinding)
            Card {
                Button(action: openSession) {
                    Row(
                        icon: store.lastOpenHarness.icon,
                        title: busy ? (store.lastOpenHarness == .claude ? "Warming Claude host…" : "Preparing Antigravity…") : "Open fresh session",
                        detail: detailText,
                        detailLines: 2,
                        titleColor: errorText != nil ? T.danger : T.ink
                    ) {
                        if busy {
                            ProgressView()
                        } else {
                            Icon("open-new-window", size: 18, color: T.accent)
                        }
                    }
                }
                .buttonStyle(.plain)
                .disabled(busy)
                .needsMac("Opening a session")
                .environment(\.machine, ws.machine)
            }
        }
        .sheet(item: $agyHint) { res in
            AgySessionHintSheet(result: res)
        }
    }

    private var detailText: String? {
        if let errorText { return errorText }
        let serving = store.hostServing(for: ws.machine).isOn(store.lastOpenHarness)
        if !serving {
            return "\(store.lastOpenHarness.serveTitle) is off on \(store.machineLabel(ws.machine))"
        }
        if store.lastOpenHarness == .claude {
            if ws.claude.running, ws.claude.url != nil { return "Claude host ready" }
            return "Starts the host if needed and opens claude.ai"
        }
        return ws.agy.instance.map { "Instance: \($0)" } ?? "Opens antigravity.google.com"
    }

    private func openSession() {
        let harness = store.lastOpenHarness
        guard store.reachable("Opening a session", on: ws.machine) else { return }
        errorText = nil
        busy = true
        Task { @MainActor in
            defer { busy = false }
            do {
                let res = try await store.openSession(workspace: ws.id, machine: ws.machine, harness: harness)
                if harness == .agy {
                    agyHint = res
                } else {
                    openURL(res.url)
                }
            } catch {
                errorText = error.localizedDescription
            }
        }
    }
}

/// Shows the Antigravity instance name and workspace folder (with copy button) before opening the bare web URL.
struct AgySessionHintSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let result: OpenSessionResult
    @State private var copied = false

    var body: some View {
        NavigationStack {
            Page(spacing: 22) {
                SectionLabel(text: "Antigravity Remote Control")
                Card {
                    if let instance = result.instance, !instance.isEmpty {
                        Row(icon: "antigravity", title: "Instance", detail: instance) { EmptyView() }
                        Hairline()
                    }
                    Row(icon: "folder", title: "Workspace folder", detail: result.folder, detailLines: 3) {
                        Button {
                            UIPasteboard.general.string = result.folder
                            copied = true
                        } label: {
                            Tag(text: copied ? "Copied" : "Copy", color: copied ? T.success : T.accent)
                        }
                        .buttonStyle(.plain)
                    }
                }
                Text("Antigravity opens at antigravity.google.com without deep-linking. Pick the instance above, then choose this folder.")
                    .font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).padding(.horizontal, 4)

                Button {
                    let url = result.url
                    dismiss()
                    openURL(url)
                } label: {
                    HStack(spacing: 8) {
                        Icon("antigravity", size: 18)
                        Text("Open Antigravity").font(.sans(16, .semibold))
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity).frame(minHeight: 48)
                    .background(T.accent, in: Capsule())
                }
                .buttonStyle(.plain)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: "Open in Antigravity")
            } trailing: {
                HeaderSpacer()
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }
}
