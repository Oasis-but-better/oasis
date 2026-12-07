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

enum Agent: String {
    case claude, agy

    var title: String { self == .claude ? "Claude Code" : "Antigravity" }
    var openTitle: String { self == .claude ? "Open in Claude" : "Open in Antigravity" }
    /// Brand glyph and tint.
    var icon: String { self == .claude ? "claudecode" : "antigravity" }
    var tint: Color { self == .claude ? T.claude : T.antigravity }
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

extension AppStore {
    /// Switch one agent's host for a workspace. The Mac applies it first; a failure comes back as the error.
    func setHost(_ a: Agent, on: Bool, for ref: WorkspaceRef) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("workspace.update", .obj(["workspace": .string(ref.id), "hosts": .obj([a.rawValue: .bool(on)])]),
                                        machine: ref.machine, timeoutSeconds: 90)
    }
}

/// Switches in flight and the errors they returned, by workspace and agent. One copy, so the Workspace page and the
/// Agents tab show the same state.
@MainActor
@Observable
final class HostSwitches {
    struct Key: Hashable { let ref: WorkspaceRef; let agent: Agent }
    var pending: [Key: Bool] = [:]
    var errors: [Key: String] = [:]
}

extension AppStore {
    /// The switch value to show: the one being set, else what the Mac reports.
    func hostIsOn(_ a: Agent, _ ws: Workspace) -> Bool { hostSwitches.pending[.init(ref: ws.ref, agent: a)] ?? ws.host(a).on }

    func hostDetail(_ a: Agent, _ ws: Workspace) -> String? {
        let k = HostSwitches.Key(ref: ws.ref, agent: a)
        return ws.host(a).detail(pending: hostSwitches.pending[k], failure: hostSwitches.errors[k])
    }

    func hostBusy(_ a: Agent, _ ws: Workspace) -> Bool { hostSwitches.pending[.init(ref: ws.ref, agent: a)] != nil }

    /// Flips one host from a switch: the Mac must be reachable; the error stays until the next try.
    func switchHost(_ a: Agent, on: Bool, ws: Workspace) {
        guard reachable("Switching an agent", on: ws.machine) else { return }
        let k = HostSwitches.Key(ref: ws.ref, agent: a)
        hostSwitches.errors[k] = nil
        hostSwitches.pending[k] = on
        Task { @MainActor in
            do { try await setHost(a, on: on, for: ws.ref) } catch { hostSwitches.errors[k] = error.localizedDescription }
            hostSwitches.pending[k] = nil
        }
    }
}

/// One agent's switch for a workspace, bound to the shared state.
struct HostToggle: View {
    @Environment(AppStore.self) private var store
    let agent: Agent
    let ws: Workspace

    var body: some View {
        Toggle(agent.title, isOn: Binding(get: { store.hostIsOn(agent, ws) }, set: { store.switchHost(agent, on: $0, ws: ws) }))
            .labelsHidden().tint(T.toggle).disabled(store.hostBusy(agent, ws))
            .needsMac("Switching an agent")
            .environment(\.machine, ws.machine)
    }
}

/// "Open in Claude" / "Open in Antigravity", shown only while that host runs.
struct OpenHostButtons: View {
    @Environment(\.openURL) private var openURL
    let ws: Workspace

    var body: some View {
        if Self.shown(ws) {
            HStack(spacing: 10) {
                if ws.claude.running, ws.claude.url != nil { button(.claude) }
                if ws.agy.running { button(.agy) }
            }
        }
    }

    static func shown(_ ws: Workspace) -> Bool { (ws.claude.running && ws.claude.url != nil) || ws.agy.running }

    private func button(_ a: Agent) -> some View {
        Button { openURL(ws.openURL(a)) } label: {
            HStack(spacing: 7) {
                Icon(a.icon, size: 16, color: a.tint)
                Text(a.openTitle).font(.sans(14, .semibold)).foregroundStyle(T.ink)
            }
            .frame(maxWidth: .infinity).frame(minHeight: 44)
            .background(T.card, in: Capsule())
            .overlay(Capsule().strokeBorder(T.hairline, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
    }
}

/// The "Agents" section of the workspace page: a switch per agent, and a button to open the session while it runs.
struct AgentsSection: View {
    let ws: Workspace
    @Environment(AppStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            SectionLabel(text: "Agents")
            Card {
                agentRow(.claude)
                Hairline()
                agentRow(.agy)
            }
            OpenHostButtons(ws: ws)
        }
    }

    private func agentRow(_ a: Agent) -> some View {
        Row(icon: a.icon, title: a.title, detail: store.hostDetail(a, ws), detailLines: 2, iconColor: a.tint) {
            HostToggle(agent: a, ws: ws)
        }
    }
}
