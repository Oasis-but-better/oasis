import SwiftUI

// The agents an inbox can tag (Claude Code and Antigravity), and the Agents section of the Workspace lane.

extension Provider {
    /// The agents an owner can @-tag in an inbox. Codex is not one in M1.
    static let taggable: [Provider] = [.claude, .antigravity]

    var agentRole: String {
        switch self {
        case .claude: "Planning, review, hard problems"
        case .antigravity: "Building, tests, routine work"
        case .codex: "Routine work"
        }
    }

    /// A muted identity colour for the avatar; the letter sits on it.
    var agentColor: Color {
        switch self {
        case .claude: Color(red: 0.79, green: 0.53, blue: 0.42)
        case .antigravity: Color(red: 0.49, green: 0.61, blue: 0.77)
        case .codex: T.ink2
        }
    }

    var letter: String { String(shortName.first ?? "A") }
}

struct AgentAvatar: View {
    let provider: Provider
    var size: CGFloat = 40
    var body: some View {
        // The brand mark, tinted in the agent colour on a soft circle of the same colour.
        Icon(provider.icon, size: size * 0.52, color: provider.agentColor)
            .frame(width: size, height: size)
            .background(provider.agentColor.opacity(0.16), in: Circle())
            .accessibilityHidden(true)
    }
}

extension AppStore {
    /// On when the workspace says so; with no setting, on when that CLI is installed on the workspace's Mac.
    func agentEnabled(_ p: Provider, in ws: Workspace) -> Bool {
        ws.agentFlags[p.wire] ?? (workerClis(for: ws.machine)[p]?.installed ?? false)
    }

    func enabledAgents(in ws: Workspace) -> [Provider] {
        Provider.taggable.filter { agentEnabled($0, in: ws) }
    }

    func setAgent(_ p: Provider, enabled: Bool, in ref: WorkspaceRef) {
        guard let i = workspaces.firstIndex(where: { $0.machine == ref.machine && $0.id == ref.id }) else { return }
        workspaces[i].agentFlags[p.wire] = enabled
        live?.command("workspace.update", .obj(["workspace": .string(ref.id), "agents": .obj([p.wire: .obj(["enabled": .bool(enabled)])])]),
                      machine: ref.machine, label: "Agents")
    }

    func setPreapproved(checks: Bool? = nil, pushPR: Bool? = nil, in ref: WorkspaceRef) {
        guard let i = workspaces.firstIndex(where: { $0.machine == ref.machine && $0.id == ref.id }) else { return }
        if let checks { workspaces[i].preapprovedChecks = checks }
        if let pushPR { workspaces[i].preapprovedPushPR = pushPR }
        live?.command("workspace.update", .obj(["workspace": .string(ref.id), "preapproved": .obj([
            "checks": checks.map { .bool($0) }, "push_pr": pushPR.map { .bool($0) },
        ])]), machine: ref.machine, label: "Pre-approved actions")
    }
}

/// The Agents section: who can be tagged in this inbox, and what they may do without asking.
/// Workspace settings: which agents can be tagged here and what they may do without asking.
struct WorkspaceAgentsSection: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 14) {
                SectionLabel(text: "Agents you can tag")
                Card {
                    ForEach(Array(Provider.taggable.enumerated()), id: \.element) { i, p in
                        if i > 0 { Hairline(inset: 66) }
                        let cli = store.workerClis(for: ws.machine)[p]
                        HStack(spacing: 14) {
                            AgentAvatar(provider: p, size: 36)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(p.title).font(.sans(16)).foregroundStyle(T.ink)
                                Text(cli?.installed == true ? p.agentRole : "Not installed on \(store.machineLabel(ws.machine))")
                                    .font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(2)
                            }
                            Spacer(minLength: 8)
                            Toggle("", isOn: Binding(get: { store.agentEnabled(p, in: ws) }, set: { store.setAgent(p, enabled: $0, in: ws.ref) }))
                                .labelsHidden().tint(T.toggle)
                                .accessibilityLabel("\(p.title) in \(ws.name)")
                        }
                        .padding(.horizontal, 16).padding(.vertical, 12)
                    }
                }
            }
            VStack(alignment: .leading, spacing: 14) {
                SectionLabel(text: "Pre-approved actions")
                Card {
                    Row(icon: "check-circle", title: "Run tests and builds", detail: "Ask by message for anything else") {
                        Toggle("", isOn: Binding(get: { ws.preapprovedChecks }, set: { store.setPreapproved(checks: $0, in: ws.ref) }))
                            .labelsHidden().tint(T.toggle).accessibilityLabel("Run tests and builds")
                    }
                    Hairline()
                    Row(icon: "git-pull-request", title: "Push branches, open PRs") {
                        Toggle("", isOn: Binding(get: { ws.preapprovedPushPR }, set: { store.setPreapproved(pushPR: $0, in: ws.ref) }))
                            .labelsHidden().tint(T.toggle).accessibilityLabel("Push branches and open PRs")
                    }
                }
                Text("These are instructions in the agent's brief. Each workspace's own agent settings still decide what is allowed.")
                    .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
            }
        }
    }
}
