import SwiftUI

/// The Agents tab: one Workspaces list with each active workspace's Claude and Antigravity switches, then the agent
/// apps and CLIs per Mac. Macs with nothing to show are skipped. A tap on a workspace opens its page.
struct AgentsTab: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let groups = workspaceGroups(store.activeWorkspaces, macs: store.machines.map(\.id))
        let list = groups.flatMap(\.workspaces)
        let macs = store.machines.filter { m in !store.workerClis(for: m.id).isEmpty || groups.contains { $0.mac == m.id } }
        Page {
            if store.machines.isEmpty {
                EmptyState(icon: "brain", title: "No Mac yet", detail: "Pair a Mac to switch its agents.")
            }
            if !list.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    SectionLabel(text: "Workspaces")
                    Card {
                        ForEach(Array(list.enumerated()), id: \.element.ref) { i, w in
                            if i > 0 { Hairline(inset: 16) }
                            WorkspaceAgentsRow(ws: w, showMac: groups.count > 1)
                        }
                    }
                }
            }
            ForEach(macs) { m in
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        SectionLabel(text: macs.count > 1 ? "Agent apps and CLIs on \(m.label)" : "Agent apps and CLIs")
                        if macs.count > 1 { StatusDot(color: store.link(of: m.id).color) }
                    }
                    Card {
                        ForEach(Array(store.listedProviders(for: m.id).enumerated()), id: \.element) { i, p in
                            if i > 0 { Hairline() }
                            AgentSignInRow(provider: p, mid: m.id)
                        }
                    }
                }
            }
            if !macs.isEmpty {
                Text("Oasis finds the agent apps on each Mac, then verifies their CLIs.")
                    .font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).padding(.horizontal, 4)
            }
        }
    }
}

/// A workspace with compact switches for both agents, and the open buttons while a host runs.
private struct WorkspaceAgentsRow: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    let ws: Workspace
    let showMac: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Button { nav.show(.workspace(ws.ref)) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ws.name).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(2)
                        if showMac {
                            Text(store.machineLabel(ws.machine)).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open \(ws.name)")
                compact(.claude)
                compact(.agy)
            }
            OpenHostButtons(ws: ws)
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
    }

    private func compact(_ a: Agent) -> some View {
        HStack(spacing: 6) {
            Icon(a.icon, size: 18)
            HostToggle(agent: a, ws: ws)
        }
        .accessibilityElement(children: .contain)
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
            Row(icon: p.icon, title: p.title, detail: [w.version, w.email ?? w.account, w.plan].compactMap { $0 }.joined(separator: " · ")) {
                StatusDot(color: T.success)
            }
        } else if let w, w.installed {
            Row(icon: p.icon, title: p.title, detail: w.hint ?? "Sign in on the Mac") {
                Tag(text: "Signed out", color: T.danger)
            }
        } else if let w, let app = w.appName {
            Row(icon: p.icon, title: p.title, detail: [w.hint ?? "\(app) app installed", w.appVersion].compactMap { $0 }.joined(separator: " · ")) {
                Tag(text: "App only", color: T.warning)
            }
        } else if let w {
            Row(icon: p.icon, title: p.title, detail: w.hint ?? "Install it on the Mac") {
                Tag(text: "Not installed", color: T.ink2)
            }
        } else {
            Row(icon: p.icon, title: p.title, detail: "Checking") {
                Tag(text: "—", color: T.ink2)
            }
        }
    }
}
