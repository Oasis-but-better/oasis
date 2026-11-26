import SwiftUI

@main
struct OasisApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var store = AppStore()
    init() { Fonts.register()
        UIColor.useThemedSystemRed() }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .tint(T.accent)
                .task { PushCenter.shared.attach(store) }
                .font(.sans(16))
                // Text scales from xSmall to accessibility2 (about 0.8x to 1.6x), so layouts stay within the phone.
                .dynamicTypeSize(.xSmall ... .accessibility2)
                .preferredColorScheme(store.appearance == .system ? nil : (store.appearance == .dark ? .dark : .light))
        }
    }
}

/// The root screens the sidebar switches between.
enum Screen: Hashable {
    case home, inbox, settings, profile
    case workspace(String)
}

@MainActor
@Observable
final class Nav {
    var screen: Screen = .home
    var sidebarOpen = UserDefaults.standard.bool(forKey: "sidebar")

    init() {
        switch UserDefaults.standard.string(forKey: "start") ?? "" {
        case "inbox": screen = .inbox
        case "settings": screen = .settings
        case "profile": screen = .profile
        case let s where s.hasPrefix("workspace:"): screen = .workspace(String(s.dropFirst(10)))
        default: break
        }
    }

    func show(_ screen: Screen) {
        withAnimation(.snappy(duration: 0.28)) {
            self.screen = screen
            sidebarOpen = false
        }
    }
}

struct RootView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            if store.onboarded {
                Shell().transition(.opacity)
            } else {
                OnboardingView().transition(.opacity)
            }
        }
        // The saved copy shows at once; the Mac re-reads limits, CLI status and PR checks behind it.
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, store.mode == .live { Task { await store.refreshLive() } }
        }
        .overlay(alignment: .top) {
            if let toast = store.toast {
                HStack(spacing: 8) {
                    Icon(store.toastIsError ? "warning-triangle" : "check-circle", size: 18, color: store.toastIsError ? T.danger : T.success)
                    Text(toast).font(.sans(14, .semibold)).foregroundStyle(T.ink)
                }
                .padding(.horizontal, 16).padding(.vertical, 11)
                .glass(22)
                .padding(.top, 4)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
    }
}

/// One root screen at a time, with the sidebar sliding over it. No tab bar:
/// the bottom edge belongs to the composer.
struct Shell: View {
    @Environment(AppStore.self) private var store
    @State private var nav = Nav()

    var body: some View {
        @Bindable var store = store
        ZStack(alignment: .leading) {
            ScreenStack(screen: nav.screen)
                .id(nav.screen)
                .allowsHitTesting(!nav.sidebarOpen)
            if nav.sidebarOpen {
                Color.black.opacity(0.4)
                    .ignoresSafeArea()
                    .onTapGesture { withAnimation(.snappy(duration: 0.28)) { nav.sidebarOpen = false } }
                    .transition(.opacity)
                Sidebar()
                    .frame(width: 272)
                    .transition(.move(edge: .leading))
                    .gesture(DragGesture().onEnded { if $0.translation.width < -40 { withAnimation(.snappy(duration: 0.28)) { nav.sidebarOpen = false } } })
            }
        }
        .environment(nav)
        // A tapped notification opens its workspace, then pushes the task or PR on that stack.
        .onChange(of: store.deepLink) { _, _ in openDeepLink() }
        .onAppear { openDeepLink() }
        .sheet(isPresented: $store.openNewWorkspace) {
            NewWorkspaceSheet { id in nav.show(.workspace(id)) }
        }
    }
}

extension Shell {
    private func openDeepLink() {
        guard let raw = store.deepLink else { return }
        store.deepLink = nil
        guard let target = store.open(deepLink: raw) else { return }
        if let route = target.route { store.pendingPush = PendingPush(screen: target.screen, route: route) }
        nav.show(target.screen)
    }
}

/// A root screen inside its own navigation stack.
struct ScreenStack: View {
    @Environment(AppStore.self) private var store
    let screen: Screen
    @State private var path: [Route] = ScreenStack.initialPath()

    /// `-push task:<id>|pr:<n>|settings:<page>|files:…|file:…|graph:…` opens a pushed screen at launch.
    /// The `-push` launch argument applies to the first stack only; later screens start empty.
    @MainActor private static var pushConsumed = false

    @MainActor static func initialPath() -> [Route] {
        guard !pushConsumed else { return [] }
        pushConsumed = true
        let parts = (UserDefaults.standard.string(forKey: "push") ?? "").split(separator: ":").map(String.init)
        guard parts.count == 2 else { return [] }
        switch parts[0] {
        case "task": return Int(parts[1]).map { [.task($0)] } ?? []
        case "pr": return Int(parts[1]).map { [.pr($0)] } ?? []
        case "transcript": return Int(parts[1]).map { [.task($0), .transcript($0)] } ?? []
        case "workspaceSettings": return [.workspaceSettings(parts[1])]
        case "decisions": return [.decisions(parts[1])]
        case "environment": return [.environment(parts[1], focus: [])]
        case "settings": return SettingsPage(rawValue: parts[1]).map { [.settings($0)] } ?? []
        // `files:<ws>/<path>`, `file:<ws>/<path>`, `graph:<ws>/<owner>/<repo>`: the workspace is the first path part.
        case "files", "file", "graph":
            let ws = String(parts[1].prefix { $0 != "/" })
            let rest = String(parts[1].dropFirst(ws.count + 1))
            switch parts[0] {
            case "files": return [.files(workspace: ws, path: rest)]
            case "file": return [.files(workspace: ws, path: (rest as NSString).deletingLastPathComponent), .file(workspace: ws, path: rest)]
            default: return [.commitGraph(workspace: ws, repo: rest)]
            }
        default: return []
        }
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                switch screen {
                case .home: HomeView()
                case .inbox: InboxView()
                case .settings: SettingsView()
                case .profile: ProfileView()
                case .workspace(let id): WorkspaceView(id: id)
                }
            }
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .task(let id): TaskDetailView(id: id)
                case .pr(let n): ReviewView(number: n)
                case .settings(let page): SettingsPageView(page: page)
                case .settingsHome: SettingsView(pushed: true)
                case .connection(let c): ConnectionView(connection: c)
                case .transcript(let id): TranscriptView(taskID: id)
                case .workspace(let id): WorkspaceView(id: id)
                case .workspaceSettings(let id): WorkspaceSettingsView(id: id)
                case .decisions(let id): DecisionsView(id: id)
                case .environment(let id, let focus): EnvironmentView(workspace: id, focus: focus)
                case .repoPRs(let ws, let repo): RepoPRsView(workspace: ws, repo: repo)
                case .ghPR(let ws, let repo, let n): GhPRDetailView(workspace: ws, repo: repo, number: n)
                case .files(let ws, let path): FileBrowserView(workspace: ws, path: path)
                case .file(let ws, let path): FilePreviewView(workspace: ws, path: path)
                case .commitGraph(let ws, let repo): CommitGraphView(workspace: ws, repo: repo)
                case .commit(let ws, let repo, let sha): CommitDetailView(workspace: ws, repo: repo, sha: sha)
                }
            }
        }
        .environment(\.push) { path.append($0) }
        .environment(\.machine, machine)
        .onAppear { takePendingPush() }
        .onChange(of: store.pendingPush) { _, _ in takePendingPush() }
    }

    private func takePendingPush() {
        guard let p = store.pendingPush, p.screen == screen else { return }
        store.pendingPush = nil
        path.append(p.route)
    }

    /// The machine of the workspace this stack shows; other screens act on the first machine.
    private var machine: String {
        if case .workspace(let id) = screen { return store.machine(of: id) }
        return store.primaryMachineName
    }
}

extension EnvironmentValues {
    /// Pushes a route onto the current screen's navigation stack.
    @Entry var push: (Route) -> Void = { _ in }
}

// MARK: - Sidebar

struct Sidebar: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @State private var showArchived = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Oasis").font(.serif(30)).foregroundStyle(T.ink)
                .padding(.horizontal, 12)
                .padding(.bottom, 18)

            destination(.home, "Home", icon: "home-alt-slim-horiz")
            if store.agentsOn { destination(.inbox, "Inbox", icon: "mail", count: store.inbox.count) }

            Spacer().frame(height: 14)
            ScrollView {
                VStack(spacing: 2) {
                    ForEach(store.machines) { m in
                        machineHeader(m)
                        ForEach(store.activeWorkspaces.filter { $0.machine == m.id }) { ws in
                            let status = store.status(of: ws)
                            sideRow(selected: nav.screen == .workspace(ws.id)) {
                                nav.show(.workspace(ws.id))
                            } label: {
                                Icon("folder", size: 20)
                                    .overlay(alignment: .bottomTrailing) {
                                        StatusDot(color: status.1)
                                            .scaleEffect(0.85)
                                            .padding(2)
                                            .background(nav.screen == .workspace(ws.id) ? T.well : T.card, in: Circle())
                                            .offset(x: 4, y: 3)
                                    }
                                    .frame(width: 22)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(ws.name).font(.sans(15, .medium)).foregroundStyle(T.ink)
                                    HStack(spacing: 0) {
                                        Text(ws.repo).font(.mono(11))
                                        Text(" · \(status.0)").font(.sans(12))
                                    }
                                    .foregroundStyle(T.ink2).lineLimit(1)
                                }
                            }
                        }
                    }
                    sideRow(selected: false) {
                        nav.sidebarOpen = false
                        store.openNewWorkspace = true
                    } label: {
                        Icon("folder-plus", size: 20).frame(width: 22)
                        Text("New workspace").font(.sans(15)).foregroundStyle(T.ink2)
                    }
                    if !store.archivedWorkspaces.isEmpty {
                        sideRow(selected: false) { showArchived = true } label: {
                            Icon("archive", size: 20).frame(width: 22)
                            Text("Archived").font(.sans(15)).foregroundStyle(T.ink2)
                            Spacer()
                            Text("\(store.archivedWorkspaces.count)").font(.mono(12)).foregroundStyle(T.ink3)
                        }
                    }
                }
            }
            .scrollIndicators(.hidden)

            Spacer(minLength: 12)
            Button { nav.show(.profile) } label: {
                HStack(spacing: 12) {
                    Avatar(name: store.name.isEmpty ? "?" : store.name, size: 36)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(store.name.isEmpty ? "Your profile" : store.name).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                        HStack(spacing: 5) {
                            StatusDot(color: store.machines.allSatisfy { store.link(of: $0.id) == .live } ? T.success : store.link.color == T.success ? T.warning : store.link.color).scaleEffect(0.8)
                            Text(machineSummary).font(.sans(12)).foregroundStyle(T.ink2).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(nav.screen == .profile ? T.well : .clear, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Profile and settings")
        }
        .padding(.horizontal, 12)
        .padding(.top, 14)
        .padding(.bottom, 8)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(T.card.ignoresSafeArea())
        .overlay(alignment: .trailing) { Rectangle().fill(T.hairline).frame(width: 0.5).ignoresSafeArea() }
        .sheet(isPresented: $showArchived) { ArchivedSheet() }
    }

    /// One line for the profile row: the single machine's state, or how many machines answer.
    private var machineSummary: String {
        if store.machines.count == 1 { return "\(store.primaryMachineLabel) · \(store.link.short)" }
        let up = store.machines.filter { store.link(of: $0.id) == .live }.count
        return "\(up) of \(store.machines.count) machines online"
    }

    /// A machine's name and link above its workspaces.
    private func machineHeader(_ m: Machine) -> some View {
        let l = store.link(of: m.id)
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            StatusDot(color: l.color).scaleEffect(0.8)
            // One Text, so the state wraps under the name instead of squeezing it.
            Text("\(Text(m.label).font(.sans(13, .semibold)).foregroundStyle(T.ink2))\(Text(l == .live ? "" : " · \(l.short)").foregroundStyle(T.ink3))")
                .font(.sans(13)).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Text("\(store.activeWorkspaces.filter { $0.machine == m.id }.count)").font(.mono(12)).foregroundStyle(T.ink3)
        }
        .padding(.horizontal, 12).padding(.top, 14).padding(.bottom, 4)
        .accessibilityElement(children: .combine)
    }

    private func destination(_ screen: Screen, _ title: String, icon: String, count: Int = 0) -> some View {
        sideRow(selected: nav.screen == screen) { nav.show(screen) } label: {
            Icon(icon, size: 20, color: nav.screen == screen ? T.ink : T.ink2).frame(width: 22)
            Text(title).font(.sans(16, .medium)).foregroundStyle(T.ink)
            Spacer()
            if count > 0 {
                Text("\(count)").font(.mono(12, .medium)).foregroundStyle(T.onAccent)
                    .padding(.horizontal, 7).frame(minWidth: 22, minHeight: 20)
                    .background(T.accent, in: Capsule())
            }
        }
    }

    private func sideRow<L: View>(selected: Bool, action: @escaping () -> Void, @ViewBuilder label: () -> L) -> some View {
        Button(action: action) {
            HStack(spacing: 12) { label() }
                .padding(.horizontal, 12).padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(selected ? T.well : .clear, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
