import SwiftUI

/// The Settings tab, in order of use: who you are, your Macs, agent quotas, GitHub,
/// signed-in devices, the app, then About and sign-out.
struct SettingsTab: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @State private var openQuotas = false
    @State private var pairing = false
    @State private var confirmSignOut = false

    var body: some View {
        @Bindable var store = store
        Page(onRefresh: { await store.refreshLive() }) {
            ProfileHeader()

            SectionLabel(text: "Machines")
            Card {
                ForEach(store.machines) { m in
                    Button {
                        store.selectedMachineRaw = m.id
                        push(.settings(.mac))
                    } label: {
                        Row(icon: m.icon, title: m.label, detail: store.detail(of: m)) {
                            HStack(spacing: 10) { StatusDot(color: store.link(of: m.id).color); Chevron() }
                        }
                    }
                    .buttonStyle(.plain)
                    Hairline()
                }
                Button { pairing = true } label: {
                    Row(icon: "plus", title: "Connect a Mac", detail: "Tailscale name or QR code",
                        iconColor: T.accent, titleColor: T.accent) { EmptyView() }
                }
                .buttonStyle(.plain)
            }

            SectionLabel(text: "Agent quotas")
            PlanLimitsSummary(externalOpen: $openQuotas)

            SectionLabel(text: "GitHub")
            Card {
                Row(icon: "github",
                    title: store.githubHandle.map { "@\($0)" } ?? "Not signed in",
                    detail: store.githubConnected
                        ? "Signed in with gh"
                        : "Run gh auth login on your Mac") {
                    StatusDot(color: store.githubConnected ? T.success : T.warning)
                }
                Hairline()
                Row(icon: "git-merge", title: "Merge with") { EmptyView() }
                Segmented(options: MergeMethod.allCases.map { ($0, $0 == .merge ? "Merge" : $0.rawValue) }, selection: $store.mergeMethod)
                    .padding(.horizontal, 16).padding(.bottom, 14).padding(.top, -4)
                Hairline()
                Row(icon: "git-branch", title: "Delete branch on merge") {
                    Toggle("", isOn: $store.deleteBranch).labelsHidden().tint(T.toggle)
                }
            }

            SectionLabel(text: "Signed-in devices")
            SignedInDevices()

            SectionLabel(text: "App")
            Card {
                Row(icon: "half-moon", title: "Appearance") { EmptyView() }
                Segmented(options: Appearance.allCases.map { ($0, $0.rawValue) }, selection: $store.appearance)
                    .padding(.horizontal, 16).padding(.bottom, 14).padding(.top, -4)
                Hairline()
                Row(icon: "flash", title: "Haptics", detail: "Taps, tab changes and alerts") {
                    Toggle("", isOn: $store.haptics).labelsHidden().tint(T.toggle)
                }
                Hairline()
                Button { push(.settings(.about)) } label: {
                    Row(icon: "help-circle", title: "About") { ValueChevron(value: store.appVersion) }
                }
                .buttonStyle(.plain)
            }

            DangerRow(icon: "log-out", title: "Sign out") { confirmSignOut = true }
                .padding(.top, 8)
        }
        .sheet(isPresented: $pairing) { LivePairSheet() }
        .confirmSheet("Sign out of Oasis?", isPresented: $confirmSignOut,
                      message: "This iPhone forgets every Mac and its cached workspaces. Nothing changes on the Macs.",
                      confirm: "Sign out") { store.signOut() }
        .onAppear {
            if nav.consumeQuotasLaunch() { openQuotas = true }
        }
    }
}

/// The owner, from Tailscale: photo, name and login. Falls back to the name set on the Mac.
private struct ProfileHeader: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let owner = store.tailnetOwner
        let name = owner?.name ?? (store.name.isEmpty ? "Oasis" : store.name)
        HStack(spacing: 16) {
            ZStack {
                Avatar(name: name, size: 56)
                if let url = owner?.avatarURL {
                    AsyncImage(url: url) { img in img.resizable().scaledToFill() } placeholder: { Color.clear }
                        .frame(width: 56, height: 56).clipShape(Circle())
                }
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(name).font(.sans(20, .bold, relativeTo: .title3)).foregroundStyle(T.ink).lineLimit(1)
                Text(owner?.login ?? "Tailscale not read yet")
                    .font(.sans(14, relativeTo: .subheadline)).foregroundStyle(T.ink2).lineLimit(1).minimumScaleFactor(0.8)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

/// Every device signed in to the owner's tailnet, plus devices paired with a code.
private struct SignedInDevices: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let devices = store.tailnetDevices
        let paired = store.pairedDevices
        Card {
            if devices.isEmpty && paired.isEmpty {
                Row(icon: "network", title: "No devices yet", detail: "The Mac lists your tailnet once Tailscale runs") { EmptyView() }
            }
            ForEach(Array(devices.enumerated()), id: \.element.id) { i, d in
                if i > 0 { Hairline() }
                Row(icon: d.icon, title: d.name, detail: detail(d)) {
                    if d.connected { Tag(text: "Using Oasis", color: T.success) }
                    else if d.oasis { Tag(text: "Runs Oasis", color: T.accent) }
                    else { StatusDot(color: d.online ? T.success : T.ink3) }
                }
            }
            let groups = Dictionary(grouping: paired, by: \.device).sorted { $0.key.localizedCaseInsensitiveCompare($1.key) == .orderedAscending }
            ForEach(Array(groups.enumerated()), id: \.element.key) { i, g in
                if i > 0 || !devices.isEmpty { Hairline() }
                let latest = g.value.compactMap(\.createdAt).max()
                Row(icon: "key", title: g.key == "terminal" ? "Terminal on the Mac" : g.key,
                    detail: ["Paired with a code", g.value.count > 1 ? "\(g.value.count) sessions" : nil,
                             latest.map { $0.formatted(.dateTime.month(.abbreviated).day()) }].compactMap { $0 }.joined(separator: " · ")) { EmptyView() }
            }
        }
    }

    private func detail(_ d: TailnetDevice) -> String {
        let os = d.os.lowercased() == "macos" ? "macOS" : d.os.lowercased() == "ios" ? "iOS" : d.os
        let state: String
        if d.isSelf { state = "This Mac" }
        else if d.online { state = "Online" }
        else if let seen = d.lastSeen { state = "Last seen " + seen.formatted(.relative(presentation: .named)) }
        else { state = "Offline" }
        return [os, state].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

// MARK: - Settings pages

struct SettingsPageView: View {
    @Environment(AppStore.self) private var store
    let page: SettingsPage

    var body: some View {
        Page(onRefresh: page == .mac ? { await store.refreshLive() } : nil) { content }
            .floatingHeader { BackButton() } center: { HeaderTitle(title: title) } trailing: { HeaderSpacer() }
    }

    private var title: String {
        switch page {
        case .mac: store.selectedMachine?.label ?? "Mac"
        case .about: "About"
        }
    }

    @ViewBuilder private var content: some View {
        @Bindable var store = store
        switch page {
        case .mac:
            MacSettings()

        case .about:
            VStack(spacing: 8) {
                Text("Oasis").font(.serif(34)).foregroundStyle(T.ink)
                Text("App \(store.appVersionLong)").font(.mono(13)).foregroundStyle(T.ink2)
                if let v = store.macVersion { Text("Mac \(v)").font(.mono(13)).foregroundStyle(T.ink2) }
            }
            .frame(maxWidth: .infinity).padding(.vertical, 12)
            Card {
                Row(icon: "page", title: "Plus Jakarta Sans, DM Mono, Bitter", detail: "SIL Open Font License")
                Hairline()
                Row(icon: "box-iso", title: "Iconoir", detail: "MIT License")
            }
        }
    }
}

/// The selected Mac's connection, Workspace Home, keep-awake, CLIs and tools.
struct MacSettings: View {
    @Environment(AppStore.self) private var store
    @State private var confirmDisconnect = false

    var body: some View {
        let mid = store.selectedMachineID
        let label = store.selectedMachine?.label ?? store.primaryMachineLabel
        Card {
            Row(icon: store.selectedMachine?.icon ?? "sf.laptopcomputer", title: label, detail: store.macDetail) {
                StatusDot(color: store.link(of: mid).color)
            }
            Hairline()
            Row(icon: "tailscale", title: "Tailscale") {
                Text(store.selectedMachine?.address ?? "—").font(.mono(13)).foregroundStyle(T.ink2)
            }
            Hairline()
            DaemonAddressRow()
        }

        SectionLabel(text: "Workspace Home")
        Card {
            Row(icon: "folder", title: "Parent directory",
                detail: "Default location for cloned repos") {
                Text((store.workspaceRoot(for: mid) ?? "~/Workspaces").abbreviatingHome)
                    .font(.mono(13)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
            }
        }

        PowerSection()
        MacStatusSection()
        ReadinessSection()

        SectionLabel(text: "Agent apps and CLIs")
        Card {
            ForEach(Array(store.listedProviders(for: mid).enumerated()), id: \.element) { i, p in
                if i > 0 { Hairline() }
                agentRow(p, on: mid)
            }
        }
        Text("Oasis finds the agent apps on this Mac, then verifies their CLIs and reads their plan limits.")
            .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)

        SectionLabel(text: "Tools")
        Card {
            let tools = store.macTools(for: mid)
            if tools.isEmpty {
                Row(icon: nil, title: "Not read yet", detail: "The Mac checks its tools when it starts") { EmptyView() }
            }
            ForEach(Array(tools.enumerated()), id: \.element.id) { i, t in
                if i > 0 { Hairline() }
                toolRow(t)
            }
        }

        DangerRow(icon: "wifi-off", title: "Forget \(label)") { confirmDisconnect = true }
            .confirmSheet("Forget \(label)?", isPresented: $confirmDisconnect,
                          message: "Removes cached workspaces for this Mac from this iPhone. Your local folders on the Mac are untouched.",
                          confirm: "Forget") {
                if store.machines.count <= 1 { store.signOut() } else { store.revoke(mid) }
            }
    }

    @ViewBuilder private func agentRow(_ p: Provider, on mid: String) -> some View {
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

    private func toolRow(_ t: MacTool) -> some View {
        let v = t.version.map { $0 + (t.simulators.map { " · \($0) sims" } ?? "") }
        return Row(icon: t.name == "github" ? "github" : "terminal", title: t.name, detail: t.installed ? (v ?? "Installed") : "Not installed") {
            StatusDot(color: t.installed ? T.success : (t.name == "xcodebuild" ? T.ink3 : T.warning))
        }
    }
}
