import SwiftUI
import UIKit

@main
struct OasisApp: App {
    @State private var store = AppStore()

    init() {
        UIColor.useThemedSystemRed()
        Fonts.register()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .preferredColorScheme(store.appearance.colorScheme)
                .dynamicTypeSize(.xSmall ... .accessibility2)
        }
    }
}

// MARK: - Navigation

private struct PushKey: EnvironmentKey {
    static let defaultValue: (Route) -> Void = { _ in }
}

extension EnvironmentValues {
    var push: (Route) -> Void {
        get { self[PushKey.self] }
        set { self[PushKey.self] = newValue }
    }
}

/// Where `show` lands: the Workspace tab's list, or a workspace's page on it.
enum Screen: Equatable { case home, workspace(WorkspaceRef) }

/// Turns a bare id from an older build or a launch arg into a ref once the workspaces are known.
struct NavResolver {
    var workspace: (String) -> WorkspaceRef?
    static let none = NavResolver(workspace: { _ in nil })
}

@MainActor
@Observable
final class Nav {
    static let workspaceKey = "oasis.workspace"

    var lane: Lane = .workspace {
        didSet { if oldValue != lane { Haptics.play(.selection) } }
    }
    /// The workspace page last opened (the default Mac for new workspaces). Remembered between launches as `<mac>/<id>`.
    var currentWorkspace: WorkspaceRef? {
        didSet { defaults.set(currentWorkspace?.key, forKey: Self.workspaceKey) }
    }
    var initialRepos: [WorkspaceRef: String] = [:]
    var initialPRState: PRState = .open
    /// A bare workspace id stored by an older build, and a launch arg with a bare id, wait here until the workspaces load.
    private var pendingBare: String?
    private var pendingStart: String?
    private let defaults: UserDefaults
    /// One navigation stack per lane, as in a native tab bar.
    private var paths: [Lane: [Route]] = [:]

    init(defaults: UserDefaults = .standard, start: String? = nil) {
        self.defaults = defaults
        if let stored = defaults.string(forKey: Self.workspaceKey) {
            if let r = WorkspaceRef(key: stored) { currentWorkspace = r } else { pendingBare = stored }
        }
        guard let arg = start ?? defaults.string(forKey: "start") else { return }
        pendingStart = arg
        if apply(start: arg, resolve: .none) { pendingStart = nil }
    }

    /// Resolves what waited for the workspaces: a bare stored id (then rewritten as `<mac>/<id>`) and a bare launch arg.
    func resolvePending(_ resolve: NavResolver) {
        if let bare = pendingBare, let r = resolve.workspace(bare) {
            pendingBare = nil
            // A qualified launch arg already picked the workspace; the stored id only gets rewritten.
            if currentWorkspace == nil { currentWorkspace = r }
        }
        if let arg = pendingStart, apply(start: arg, resolve: resolve) { pendingStart = nil }
    }

    /// Applies a `-start` value. Returns false when a bare id could not resolve yet (the lane is still set).
    @discardableResult
    func apply(start arg: String, resolve: NavResolver) -> Bool {
        var complete = true
        func ws(_ token: String) -> WorkspaceRef? {
            let r = WorkspaceRef(key: token) ?? resolve.workspace(token)
            if r == nil { complete = false }
            return r
        }
        switch arg {
        case "home": lane = .workspace
        case "settings", "profile": lane = .settings
        case let s where s.hasPrefix("lane:"):
            lane = Lane(rawValue: String(s.dropFirst(5))) ?? .workspace
        case let s where s.hasPrefix("tab:"):
            lane = .workspace
        case let s where s.hasPrefix("workspace:"):
            lane = .workspace
            if let r = ws(String(s.dropFirst(10))) { open(r) }
        case let s where s.hasPrefix("repo:"):
            let parts = String(s.dropFirst(5)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                lane = .workspace
                if let r = ws(parts[0]) { open(r); initialRepos[r] = parts[1] }
            }
        case let s where s.hasPrefix("workspaceSettings:"):
            lane = .workspace
            if let r = ws(String(s.dropFirst(18))) { open(r, then: .workspaceSettings(r)) }
        case let s where s.hasPrefix("files:"):
            lane = .workspace
            if let r = ws(String(s.dropFirst(6))) { open(r, then: .files(workspace: r, path: "")) }
        case let s where s.hasPrefix("commitGraph:"):
            let parts = String(s.dropFirst(12)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                lane = .workspace
                if let r = ws(parts[0]) { open(r, then: .commitGraph(workspace: r, repo: parts[1])) }
            }
        case let s where s.hasPrefix("env:"):
            let parts = String(s.dropFirst(4)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                lane = .workspace
                if let r = ws(parts[0]) { open(r, then: .env(workspace: r, repo: parts[1])) }
            }
        case let s where s.hasPrefix("repoPRs:"):
            let parts = String(s.dropFirst(8)).split(separator: "|", maxSplits: 2).map(String.init)
            if parts.count >= 2 {
                lane = .workspace
                if let r = ws(parts[0]) {
                    let st: PRState = parts.count > 2 && parts[2] == "merged" ? .merged : parts.count > 2 && parts[2] == "closed" ? .closed : .open
                    open(r, then: .repoPRs(workspace: r, repo: parts[1]))
                    if st != .open { initialPRState = st }
                }
            }
        default: break
        }
        return complete
    }

    /// The Workspace tab's stack becomes the workspace page, then `then` on top of it.
    private func open(_ r: WorkspaceRef, then route: Route? = nil) {
        currentWorkspace = r
        paths[.workspace] = [.workspace(r)] + (route.map { [$0] } ?? [])
    }

    func path(_ lane: Lane) -> Binding<[Route]> { Binding(get: { self.paths[lane] ?? [] }, set: { self.paths[lane] = $0 }) }

    func show(_ new: Screen) {
        withAnimation(.snappy(duration: 0.30, extraBounce: 0)) {
            lane = .workspace
            switch new {
            case .home: currentWorkspace = nil; paths[.workspace] = []
            case .workspace(let ref): open(ref)
            }
        }
    }

    /// Opens a workspace link. Toasts when the Mac is not paired or the target is not on it.
    func open(_ link: DeepLink, store: AppStore) {
        switch link {
        case .connect: break
        case .workspace(let mac, let id, let repo):
            guard store.machine(for: mac) != nil else { store.flash("That Mac is not paired", error: true); return }
            let ref = WorkspaceRef(machine: mac, id: id)
            guard store.workspace(ref) != nil else { store.flash("Not found on \(store.machineLabel(mac))", error: true); return }
            if let repo { initialRepos[ref] = repo }
            show(.workspace(ref))
        }
    }

    func push(_ route: Route) {
        paths[lane, default: []].append(route)
    }
}

struct RootView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var phase
    @State private var nav = Nav()

    var body: some View {
        Group {
            if store.onboarded {
                Shell().transition(.opacity)
            } else {
                OnboardingView().transition(.opacity)
            }
        }
        .animation(.smooth(duration: 0.35), value: store.onboarded)
        .environment(nav)
        .onOpenURL { url in
            if let link = DeepLink.parse(url), !link.isConnect { nav.open(link, store: store) } else { store.handleOpenURL(url) }
        }
        .onChange(of: phase) { _, now in
            if now == .active {
                Task { await store.refreshLive() }
            }
        }
    }
}

// MARK: - Shell

struct Shell: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @State private var newWorkspace = false
    @State private var newWorkspaceMac: String?

    var body: some View {
        ScreenStack()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(T.canvas.ignoresSafeArea())
            .overlay(alignment: .bottom) {
                if let text = store.toast {
                    ToastBanner(text: text, isError: store.toastIsError)
                        .padding(.horizontal, 20).padding(.bottom, 22)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .sheet(isPresented: $newWorkspace) {
                NewWorkspaceSheet(preselect: newWorkspaceMac) { ref in nav.show(.workspace(ref)) }
            }
            .onChange(of: store.openNewWorkspace) { _, open in
                if open {
                    newWorkspaceMac = store.takeNewWorkspaceRequest()
                    newWorkspace = true
                }
            }
            .onAppear { nav.resolvePending(store.navResolver) }
            .onChange(of: store.workspaces) { nav.resolvePending(store.navResolver) }
    }
}

private struct ToastBanner: View {
    let text: String
    let isError: Bool

    var body: some View {
        HStack(spacing: 10) {
            Icon(isError ? "warning-triangle" : "check-circle", size: 18, color: isError ? T.danger : T.success)
            Text(text).font(.sans(14, .medium)).foregroundStyle(T.ink).lineLimit(3)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .background(T.card, in: Capsule())
        .overlay(Capsule().strokeBorder(isError ? T.danger.opacity(0.35) : T.hairline, lineWidth: 0.5))
        .shadow(color: .black.opacity(0.14), radius: 14, y: 6)
    }
}

struct ScreenStack: View {
    @Environment(Nav.self) private var nav
    @Environment(AppStore.self) private var store

    var body: some View {
        @Bindable var nav = nav
        let ws = nav.currentWorkspace.flatMap { store.workspace($0) } ?? store.activeWorkspaces.first
        // The Workspace tab's Mac. Settings names its own Mac where it needs one.
        let machine = nav.lane == .workspace ? (ws?.machine ?? "your Mac") : "your Mac"
        // Workspace, Agents and Settings are a native tab bar. Each lane keeps its own navigation stack.
        TabView(selection: $nav.lane) {
            ForEach(Lane.allCases, id: \.self) { lane in
                Tab(lane.title, image: lane.icon, value: lane) {
                    NavigationStack(path: nav.path(lane)) {
                        ZStack {
                            T.canvas.ignoresSafeArea()
                            LanesView(lane: lane)
                                .tabFadeIn(active: nav.lane == lane)
                        }
                        .containerBackground(T.canvas, for: .navigation)
                        .navigationDestination(for: Route.self) { route in
                                switch route {
                                case .workspace(let ref): WorkspacePageView(ref: ref)
                                case .workspaceSettings(let ref): WorkspaceSettingsView(ref: ref)
                                case .repo(let ws, let repo): RepoPageView(workspace: ws, repo: repo)
                                case .repoPRs(let ws, let repo):RepoPRsView(workspace: ws, repo: repo, initialState: nav.initialPRState)
                                case .ghPR(let ws, let repo, let number): GhPRDetailView(workspace: ws, repo: repo, number: number)
                                case .files(let ws, let path): FileBrowserView(workspace: ws, path: path)
                                case .file(let ws, let path): FilePreviewView(workspace: ws, path: path)
                                case .commitGraph(let ws, let repo): CommitGraphView(workspace: ws, repo: repo)
                                case .commit(let ws, let repo, let sha): CommitDetailView(workspace: ws, repo: repo, sha: sha)
                                case .env(let ws, let repo): EnvView(workspace: ws, repo: repo)
                                case .settings(let page): SettingsPageView(page: page)
                                }
                            }
                    }
                }
                .badge(lane == .settings ? store.macsNeedingAttention : 0)
            }
        }
        .tint(T.accent)
        .environment(\.push) { nav.push($0) }
        .environment(\.machine, machine)
    }
}

/// A tab's content fades in when the tab is selected, so switching tabs is not a hard cut.
private struct TabFadeIn: ViewModifier {
    let active: Bool
    @State private var shown = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0.2)
            .scaleEffect(shown || reduceMotion ? 1 : 0.985)
            .onChange(of: active) { _, now in
                guard now else { return }
                shown = false
                withAnimation(.easeOut(duration: reduceMotion ? 0.12 : 0.25)) { shown = true }
            }
    }
}

extension View {
    func tabFadeIn(active: Bool) -> some View { modifier(TabFadeIn(active: active)) }
}
