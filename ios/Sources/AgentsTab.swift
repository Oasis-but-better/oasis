import SwiftUI

/// The Agents tab: per-Mac remote-control serving switches ("Serve Claude Code", "Serve Antigravity"),
/// agent apps/CLIs sign-in status, and active workspaces.
struct AgentsTab: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let groups = workspaceGroups(store.activeWorkspaces, macs: store.machines.map(\.id))
        let list = groups.flatMap(\.workspaces)
        let withWorkspaces = store.machines.filter { m in groups.contains { $0.mac == m.id } }
        let macs = withWorkspaces.isEmpty ? store.machines.filter { !store.workerClis(for: $0.id).isEmpty } : withWorkspaces
        Page {
            if store.multiMac {
                ForEach(macSections(store.activeWorkspaces, macs: store.machines.map(\.id)), id: \.mac) { s in
                    VStack(alignment: .leading, spacing: 12) {
                        if s.paired {
                            MacSectionHeader(mid: s.mac)
                        } else {
                            HStack(spacing: 8) {
                                Text(s.mac).font(.sans(15, .semibold, relativeTo: .subheadline)).foregroundStyle(T.ink).lineLimit(1)
                                Spacer(minLength: 8)
                                StatusDot(color: store.link(of: s.mac).color)
                                Text("Not paired").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                            }
                            .padding(.horizontal, 4)
                        }
                        if s.paired {
                            MachineServingSection(mid: s.mac)
                        }
                        if s.paired, !store.listedProviders(for: s.mac).isEmpty {
                            VStack(alignment: .leading, spacing: 14) {
                                SectionLabel(text: "Agent apps and CLIs")
                                Card {
                                    ForEach(Array(store.listedProviders(for: s.mac).enumerated()), id: \.element) { i, p in
                                        if i > 0 { Hairline() }
                                        AgentSignInRow(provider: p, mid: s.mac)
                                    }
                                }
                            }
                        }
                        if !s.workspaces.isEmpty {
                            VStack(alignment: .leading, spacing: 14) {
                                SectionLabel(text: "Workspaces")
                                Card {
                                    ForEach(Array(s.workspaces.enumerated()), id: \.element.ref) { i, w in
                                        if i > 0 { Hairline(inset: 16) }
                                        WorkspaceAgentsRow(ws: w, showMac: false)
                                    }
                                }
                            }
                        }
                    }
                }
                Text("Oasis serves Claude Code (one host per active workspace) and Antigravity (one host per Mac).")
                    .font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).padding(.horizontal, 4)
            } else {
                if store.machines.isEmpty {
                    EmptyState(icon: "brain", title: "No Mac yet", detail: "Pair a Mac to configure its agents.")
                }
                ForEach(store.machines) { m in
                    MachineServingSection(mid: m.id, title: store.machines.count > 1 ? "Remote-control serving on \(m.label)" : "Remote-control serving")
                }
                ForEach(macs.filter { !store.listedProviders(for: $0.id).isEmpty }) { m in
                    VStack(alignment: .leading, spacing: 14) {
                        SectionLabel(text: macs.count > 1 ? "Agent apps and CLIs on \(m.label)" : "Agent apps and CLIs")
                        Card {
                            ForEach(Array(store.listedProviders(for: m.id).enumerated()), id: \.element) { i, p in
                                if i > 0 { Hairline() }
                                AgentSignInRow(provider: p, mid: m.id)
                            }
                        }
                    }
                }
                if !list.isEmpty {
                    VStack(alignment: .leading, spacing: 14) {
                        SectionLabel(text: "Workspaces")
                        Card {
                            ForEach(Array(list.enumerated()), id: \.element.ref) { i, w in
                                if i > 0 { Hairline(inset: 16) }
                                WorkspaceAgentsRow(ws: w, showMac: groups.count > 1)
                            }
                        }
                    }
                }
                if !store.machines.isEmpty {
                    Text("Oasis serves Claude Code (one host per active workspace) and Antigravity (one host per Mac).")
                        .font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).padding(.horizontal, 4)
                }
            }
        }
    }
}

/// One active workspace in the Agents tab: tap to open its page and start a session.
private struct WorkspaceAgentsRow: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    let ws: Workspace
    let showMac: Bool

    var body: some View {
        Button { nav.show(.workspace(ws.ref)) } label: {
            Row(icon: "folder", title: ws.name, detail: detailText) {
                HStack(spacing: 8) {
                    if let err = ws.claude.error, ws.claude.on {
                        Tag(text: err == "Workspace not trusted" ? "Not trusted" : "Down", color: T.warning)
                    } else if ws.claude.running {
                        StatusDot(color: T.success)
                    }
                    Chevron()
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open \(ws.name)")
    }

    private var detailText: String? {
        var parts: [String] = []
        if showMac { parts.append(store.machineLabel(ws.machine)) }
        if ws.claude.running { parts.append("Claude running") }
        else if ws.claude.on { parts.append(ws.claude.error ?? "Claude starting") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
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
