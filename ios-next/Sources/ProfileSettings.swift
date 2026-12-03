import SwiftUI

struct ProfileView: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @State private var editingProfile = false
    @State private var openQuotas = false

    var body: some View {
        Page {
            HStack(spacing: 16) {
                Avatar(name: store.name.isEmpty ? "O" : store.name, size: 60)
                VStack(alignment: .leading, spacing: 4) {
                    Text(store.name.isEmpty ? "Your Mac" : store.name).font(.sans(22, .bold, relativeTo: .title2)).foregroundStyle(T.ink)
                    if let handle = store.githubHandle {
                        Text("@\(handle) on GitHub").font(.mono(13)).foregroundStyle(T.ink2)
                    }
                }
                Spacer()
                Button("Edit") { editingProfile = true }.buttonStyle(.oasis(.secondary, compact: true))
            }
            .padding(.vertical, 6)

            SectionLabel(text: "Agent quotas")
            PlanLimitsSummary(externalOpen: $openQuotas)

            SectionLabel(text: "Devices")
            MachinesCard()

            Card {
                Button { push(.settingsHome) } label: {
                    Row(icon: "settings", title: "Settings", detail: "Appearance, GitHub, Mac setup") { Chevron() }
                }
                .buttonStyle(.plain)
            }
        }
        .floatingHeader { MenuButton() } center: { HeaderTitle(title: "Profile") } trailing: {
            RefreshButton { await store.refreshLive() }
        }
        .sheet(isPresented: $editingProfile) { EditProfileSheet() }
        .onAppear {
            if nav.consumeQuotasLaunch() {
                openQuotas = true
            }
        }
    }
}

struct EditProfileSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""

    var body: some View {
        NavigationStack {
            Page {
                Avatar(name: name.isEmpty ? "?" : name, size: 64).frame(maxWidth: .infinity)
                SectionLabel(text: "Name")
                TextField("Your name", text: $name)
                    .font(.sans(17))
                    .padding(16)
                    .background(T.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                Text("Shown in your Home greeting. Saved on your Mac.")
                    .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Edit profile")
            } trailing: {
                CircleButton(icon: "check", label: "Save") { store.name = name; dismiss() }
            }
        }
        .onAppear { name = store.name }
        .presentationDetents([.medium])
        .presentationBackground(T.canvas)
    }
}

// MARK: - Settings

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    var pushed = false

    var body: some View {
        @Bindable var store = store
        Page {
            SectionLabel(text: "Appearance")
            Segmented(options: Appearance.allCases.map { ($0, $0.rawValue) }, selection: $store.appearance)
            Card {
                Row(icon: "flash", title: "Haptics", detail: "Taps and alerts") {
                    Toggle("", isOn: $store.haptics).labelsHidden().tint(T.toggle)
                }
            }

            SectionLabel(text: "Machine")
            Card {
                link(store.selectedMachine?.icon ?? "sf.laptopcomputer", "Mac",
                     store.macOffline ? store.link.short.capitalized : (store.selectedMachine?.label ?? store.primaryMachineLabel), .mac)
            }

            SectionLabel(text: "GitHub")
            Card {
                link("github", "GitHub", store.mergeMethod.rawValue, .github)
            }

            SectionLabel(text: "Account")
            Card {
                Button { store.signOut() } label: { Row(icon: "log-out", title: "Forget Macs and set up again") }
                    .buttonStyle(.plain)
            }
            Card {
                link("help-circle", "About", store.appVersion, .about)
            }
        }
        .floatingHeader {
            if pushed { BackButton() } else { MenuButton() }
        } center: {
            HeaderTitle(title: "Settings")
        } trailing: {
            RefreshButton { await store.refreshLive() }
        }
    }

    private func link(_ icon: String, _ title: String, _ value: String, _ page: SettingsPage) -> some View {
        Button { push(.settings(page)) } label: {
            Row(icon: icon, title: title) { ValueChevron(value: value) }
        }
        .buttonStyle(.plain)
    }
}

struct SettingsPageView: View {
    @Environment(AppStore.self) private var store
    let page: SettingsPage

    var body: some View {
        Page(onRefresh: page == .mac || page == .github ? { await store.refreshLive() } : nil) { content }
            .floatingHeader { BackButton() } center: { HeaderTitle(title: title) } trailing: { HeaderSpacer() }
    }

    private var title: String {
        switch page {
        case .github: "GitHub"
        case .mac: store.selectedMachine?.label ?? "Mac"
        case .about: "About"
        }
    }

    @ViewBuilder private var content: some View {
        @Bindable var store = store
        switch page {
        case .github:
            Card {
                Row(icon: "github",
                    title: store.githubHandle.map { "@\($0)" } ?? "GitHub",
                    detail: store.githubConnected
                        ? "Signed in with gh on \(store.selectedMachine?.label ?? store.primaryMachineLabel)"
                        : "Run gh auth login on your Mac") {
                    StatusDot(color: store.githubConnected ? T.success : T.warning)
                }
            }
            SectionLabel(text: "Merge with")
            Segmented(options: MergeMethod.allCases.map { ($0, $0 == .merge ? "Merge" : $0.rawValue) }, selection: $store.mergeMethod)
            Card {
                Row(icon: nil, title: "Delete the branch after merge") {
                    Toggle("", isOn: $store.deleteBranch).labelsHidden().tint(T.toggle)
                }
            }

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
