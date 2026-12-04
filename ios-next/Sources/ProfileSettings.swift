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
                    HStack(spacing: 14) {
                        BadgedIcon(icon: "sf.laptopcomputer").frame(width: 22)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Connect a Mac").font(.sans(16, relativeTo: .body)).foregroundStyle(T.accent)
                            Text("Tailscale name or QR code").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                        }
                        Spacer(minLength: 8)
                    }
                    .padding(.horizontal, 16).padding(.vertical, 13)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            SectionLabel(text: "Agent quotas")
            PlanLimitsSummary(externalOpen: $openQuotas)

            SectionLabel(text: "GitHub")
            GitHubSection()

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

/// The owner, from Tailscale: photo, name and login, centred like the system Settings account header.
private struct ProfileHeader: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let owner = store.tailnetOwner
        let name = owner?.name ?? (store.name.isEmpty ? "Oasis" : store.name)
        VStack(spacing: 10) {
            ZStack {
                Avatar(name: name, size: 76)
                if let url = owner?.avatarURL {
                    AsyncImage(url: url) { img in img.resizable().scaledToFill() } placeholder: { Color.clear }
                        .frame(width: 76, height: 76).clipShape(Circle())
                }
            }
            VStack(spacing: 2) {
                Text(name).font(.sans(22, .bold, relativeTo: .title2)).foregroundStyle(T.ink).lineLimit(1)
                Text(owner?.login ?? "Tailscale not read yet")
                    .font(.sans(14, relativeTo: .subheadline)).foregroundStyle(T.ink2).lineLimit(1).minimumScaleFactor(0.8)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 4).padding(.bottom, 6)
        .accessibilityElement(children: .combine)
    }
}

/// Every device signed in to the owner's tailnet.
private struct SignedInDevices: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let devices = store.tailnetDevices
        Card {
            if devices.isEmpty {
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

/// An icon with a small plus badge: "add one".
private struct BadgedIcon: View {
    let icon: String
    var body: some View {
        Icon(icon, size: 20, color: T.accent)
            .overlay(alignment: .topTrailing) {
                Image(systemName: "plus.circle.fill")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(T.accent)
                    .background(Circle().fill(T.card).padding(-1.5))
                    .offset(x: 5, y: -5)
            }
            .accessibilityHidden(true)
    }
}

/// The Mac's GitHub accounts (gh), each switchable and removable, a way to add one, and the merge defaults.
private struct GitHubSection: View {
    @Environment(AppStore.self) private var store
    @State private var signingIn = false
    @State private var signingOut: String?

    var body: some View {
        @Bindable var store = store
        let accounts = store.githubAccounts
        Card {
            if accounts.isEmpty {
                Row(icon: "github", title: store.githubHandle.map { "@\($0)" } ?? "Not signed in",
                    detail: store.githubConnected ? "Signed in with gh" : "Add an account to clone, push and merge") {
                    StatusDot(color: store.githubConnected ? T.success : T.warning)
                }
            }
            ForEach(Array(accounts.enumerated()), id: \.element.id) { i, a in
                if i > 0 { Hairline() }
                accountRow(a)
            }
            Hairline()
            Button { signingIn = true } label: {
                HStack(spacing: 14) {
                    BadgedIcon(icon: "github").frame(width: 22)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Add account").font(.sans(16, relativeTo: .body)).foregroundStyle(T.accent)
                        Text("Sign in with a one-time code").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                    }
                    Spacer(minLength: 8)
                }
                .padding(.horizontal, 16).padding(.vertical, 13)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Hairline()
            Row(icon: "git-merge", title: "Merge with") { EmptyView() }
            Segmented(options: MergeMethod.allCases.map { ($0, $0 == .merge ? "Merge" : $0.rawValue) }, selection: $store.mergeMethod)
                .padding(.horizontal, 16).padding(.bottom, 14).padding(.top, -4)
            Hairline()
            Row(icon: "git-branch", title: "Delete branch on merge") {
                Toggle("", isOn: $store.deleteBranch).labelsHidden().tint(T.toggle)
            }
        }
        .sheet(isPresented: $signingIn) { GitHubSignInSheet() }
        .confirmSheet("Sign out of @\(signingOut ?? "")?", isPresented: Binding(get: { signingOut != nil }, set: { if !$0 { signingOut = nil } }),
                      message: "gh on \(store.selectedMachine?.label ?? "the Mac") forgets this account. Agents on the Mac can no longer push as it.",
                      confirm: "Sign out") {
            if let login = signingOut { store.githubSignOut(login) }
        }
    }

    private func accountRow(_ a: GithubAccount) -> some View {
        HStack(spacing: 0) {
            Button { if !a.active { store.githubSwitch(to: a.login) } } label: {
                Row(icon: "github", title: "@\(a.login)", detail: a.active ? "Active on \(store.selectedMachine?.label ?? "the Mac")" : "Tap to use this account") {
                    if a.active { Icon("check", size: 20, color: T.accent) }
                }
            }
            .buttonStyle(.plain)
            Menu {
                if !a.active { Button("Use this account") { store.githubSwitch(to: a.login) } }
                Button("Sign out of @\(a.login)") { signingOut = a.login }
            } label: {
                Icon("more-horiz", size: 20, color: T.ink2).frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .padding(.trailing, 6)
            .accessibilityLabel("Actions for @\(a.login)")
        }
    }
}

/// Device-flow sign-in: the Mac runs gh, the phone shows the code and opens github.com to enter it.
private struct GitHubSignInSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var code: String?
    @State private var url: URL?
    @State private var error: String?
    @State private var copied = false

    var body: some View {
        NavigationStack {
            Page {
                VStack(spacing: 14) {
                    Icon("github", size: 34, color: T.ink)
                    Text("Add a GitHub account").font(.sans(20, .bold, relativeTo: .title3)).foregroundStyle(T.ink)
                    Text("Copy the code, open GitHub, paste it and approve. gh on \(store.selectedMachine?.label ?? "the Mac") then signs in.")
                        .font(.sans(15)).foregroundStyle(T.ink2).multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity).padding(.top, 8)

                Card(padding: 18) {
                    VStack(spacing: 8) {
                        if let code {
                            Text(code).font(.mono(30, .semibold)).foregroundStyle(T.ink).textSelection(.enabled)
                        } else if let error {
                            Text(error).font(.sans(15)).foregroundStyle(T.danger).multilineTextAlignment(.center)
                        } else {
                            ProgressView().frame(height: 36)
                        }
                        Text(status).font(.sans(13)).foregroundStyle(T.ink2)
                    }
                    .frame(maxWidth: .infinity)
                }

                if let code, let url {
                    Button(copied ? "Copied. Open GitHub" : "Copy code and open GitHub") {
                        UIPasteboard.general.string = code
                        copied = true
                        openURL(url)
                    }
                    .buttonStyle(.oasis(.primary))
                    .environment(\.fullWidthButtons, true)
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { cancel() }
            } center: {
                HeaderTitle(title: "GitHub")
            } trailing: {
                HeaderSpacer()
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
        .interactiveDismissDisabled(code != nil && !finished)
        .task {
            do {
                let r = try await store.githubAddAccount()
                code = r.code; url = r.url
            } catch { self.error = error.localizedDescription }
        }
        .onChange(of: store.githubLoginFlow) { _, flow in
            switch flow {
            case .done(let login):
                store.flash(login.map { "Signed in as @\($0)" } ?? "Signed in to GitHub")
                dismiss()
            case .failed(let msg):
                code = nil; error = msg
            default: break
            }
        }
    }

    private var finished: Bool {
        if case .pending = store.githubLoginFlow { return false }
        return error != nil
    }

    private var status: String {
        if error != nil { return "Close and try again" }
        if code == nil { return "Asking GitHub for a code" }
        return "Waiting for you to approve on GitHub"
    }

    private func cancel() {
        if code != nil, !finished { store.githubCancelLogin() }
        dismiss()
    }
}
