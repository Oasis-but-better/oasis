import SwiftUI

/// The Agents tab: per Mac, the agent apps and CLIs it signed in with, then every active workspace with its Claude and
/// Antigravity switches. A tap on a workspace opens it in the Workspace tab.
struct AgentsTab: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        Page {
            if store.machines.isEmpty {
                EmptyState(icon: "sparks", title: "No Mac yet", detail: "Pair a Mac to switch its agents.")
            }
            ForEach(store.machines) { m in
                if store.machines.count > 1 {
                    HStack(spacing: 8) {
                        Text(m.label).font(.sans(17, .semibold)).foregroundStyle(T.ink)
                        StatusDot(color: store.link(of: m.id).color)
                    }
                    .padding(.horizontal, 4)
                }
                MacAgents(mid: m.id)
            }
        }
    }
}

/// One Mac's sign-ins and workspace switches.
private struct MacAgents: View {
    @Environment(AppStore.self) private var store
    let mid: String

    var body: some View {
        SectionLabel(text: "Agent apps and CLIs")
        Card {
            ForEach(Array(store.listedProviders(for: mid).enumerated()), id: \.element) { i, p in
                if i > 0 { Hairline() }
                AgentSignInRow(provider: p, mid: mid)
            }
        }
        Text("Oasis finds the agent apps on this Mac, then verifies their CLIs.")
            .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)

        let list = store.activeWorkspaces.filter { $0.machine == mid }
        SectionLabel(text: "Workspaces")
        Card {
            if list.isEmpty {
                Row(icon: "folder", title: "No workspaces", detail: store.machine(for: mid).map { store.detail(of: $0) })
            }
            ForEach(Array(list.enumerated()), id: \.element.ref) { i, w in
                if i > 0 { Hairline(inset: 66) }
                WorkspaceAgentsRow(ws: w)
            }
        }
    }
}

/// A workspace with compact switches for both agents, and the open buttons while a host runs.
private struct WorkspaceAgentsRow: View {
    @Environment(Nav.self) private var nav
    let ws: Workspace

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Button { nav.show(.workspace(ws.ref)) } label: {
                    HStack(spacing: 14) {
                        WorkspaceAvatar(name: ws.name, size: 36)
                        Text(ws.name).font(.sans(16)).foregroundStyle(T.ink).lineLimit(2)
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open \(ws.name)")
                compact(.claude)
                compact(.agy)
            }
            OpenHostButtons(ws: ws)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    private func compact(_ a: Agent) -> some View {
        HStack(spacing: 4) {
            Icon(a.icon, size: 18, color: a.tint)
            HostToggle(agent: a, ws: ws)
        }
    }
}

/// One agent app or CLI on a Mac: version, account and plan when signed in, else what is missing.
struct AgentSignInRow: View {
    @Environment(AppStore.self) private var store
    let provider: Provider
    let mid: String

    var body: some View {
        let p = provider
        let w = store.workerClis(for: mid)[p]
        if let w, w.installed, w.signedIn {
            Row(icon: p.icon, title: p.title, detail: [w.version, w.email ?? w.account, w.plan].compactMap { $0 }.joined(separator: " · "), iconColor: p.tint) {
                StatusDot(color: T.success)
            }
        } else if let w, w.installed {
            Row(icon: p.icon, title: p.title, detail: w.hint ?? "Sign in on the Mac", iconColor: p.tint) {
                Tag(text: "Signed out", color: T.danger)
            }
        } else if let w, let app = w.appName {
            Row(icon: p.icon, title: p.title, detail: [w.hint ?? "\(app) app installed", w.appVersion].compactMap { $0 }.joined(separator: " · "), iconColor: p.tint) {
                Tag(text: "App only", color: T.warning)
            }
        } else if let w {
            Row(icon: p.icon, title: p.title, detail: w.hint ?? "Install it on the Mac", iconColor: p.tint) {
                Tag(text: "Not installed", color: T.ink2)
            }
        } else {
            Row(icon: p.icon, title: p.title, detail: "Checking", iconColor: p.tint) {
                Tag(text: "—", color: T.ink2)
            }
        }
    }
}
