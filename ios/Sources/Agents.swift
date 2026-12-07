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

    var statusText: String {
        switch phase {
        case .off: "Off"
        case .starting: "Starting"
        case .running: "Running"
        case .failed(let e): "Error: \(e)"
        }
    }

    var statusColor: Color {
        switch phase {
        case .off: T.ink3
        case .starting: T.warning
        case .running: T.success
        case .failed: T.danger
        }
    }
}

enum Agent: String {
    case claude, agy

    var title: String { self == .claude ? "Claude Code" : "Antigravity" }
    var openTitle: String { self == .claude ? "Open in Claude" : "Open in Antigravity" }
    var icon: String { self == .claude ? "sf.terminal" : "sf.sparkles" }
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

/// The "Agents" section of the workspace page: a switch and a status per agent, and a button to open the session.
struct AgentsSection: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openURL) private var openURL
    let ws: Workspace
    @State private var pending: [Agent: Bool] = [:]
    @State private var errors: [Agent: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel(text: "Agents")
            Card {
                agentRow(.claude)
                Hairline()
                agentRow(.agy)
            }
            HStack(spacing: 10) {
                if ws.claude.running, ws.claude.url != nil { openButton(.claude) }
                if ws.agy.running { openButton(.agy) }
            }
        }
        .environment(\.machine, ws.machine)
    }

    private func isOn(_ a: Agent) -> Bool { pending[a] ?? ws.host(a).on }

    private func agentRow(_ a: Agent) -> some View {
        let h = ws.host(a)
        let busy = pending[a] != nil
        let status = busy ? (isOn(a) ? "Starting" : "Stopping") : h.statusText
        let color = busy ? T.warning : h.statusColor
        return Row(icon: a.icon, title: a.title, detail: errors[a] ?? (h.phase == .running && a == .agy ? h.instance : nil), detailLines: 2) {
            if busy { ProgressView().controlSize(.small) }
            Tag(text: errors[a] != nil ? "Error" : status, color: errors[a] != nil ? T.danger : color)
            Toggle("", isOn: Binding(get: { isOn(a) }, set: { set(a, $0) }))
                .labelsHidden().tint(T.toggle).disabled(busy)
        }
        .needsMac("Switching an agent")
    }

    private func openButton(_ a: Agent) -> some View {
        Button { openURL(ws.openURL(a)) } label: {
            Text(a.openTitle).font(.sans(14, .semibold)).foregroundStyle(T.accent)
                .frame(maxWidth: .infinity).frame(height: 42)
                .background(T.well, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func set(_ a: Agent, _ on: Bool) {
        guard store.reachable("Switching an agent", on: ws.machine) else { return }
        errors[a] = nil
        pending[a] = on
        Task { @MainActor in
            do { try await store.setHost(a, on: on, for: ws.ref) } catch { errors[a] = error.localizedDescription }
            pending[a] = nil
        }
    }
}
