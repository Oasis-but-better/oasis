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
                .onOpenURL { store.handleOpenURL($0) }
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

enum Screen: Equatable { case home, workspace(String), settings, profile }

@MainActor
@Observable
final class Nav {
    var screen: Screen = .home
    var sidebarOpen = false
    var initialRepos: [String: String] = [:]
    var initialPRState: PRState = .open
    private var pendingQuotasLaunch = false
    private var paths: [String: [Route]] = [:]

    init() {
        guard let arg = UserDefaults.standard.string(forKey: "start") else { return }
        switch arg {
        case "home": screen = .home
        case "sidebar": screen = .home; sidebarOpen = true
        case "settings": screen = .settings
        case "profile": screen = .profile
        case "quotas": screen = .profile; pendingQuotasLaunch = true
        case let s where s.hasPrefix("workspace:"):
            screen = .workspace(String(s.dropFirst(10)))
        case let s where s.hasPrefix("repo:"):
            let parts = String(s.dropFirst(5)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                screen = .workspace(parts[0])
                initialRepos[parts[0]] = parts[1]
            }
        case let s where s.hasPrefix("workspaceSettings:"):
            let id = String(s.dropFirst(18))
            screen = .workspace(id)
            paths["ws-\(id)"] = [.workspaceSettings(id)]
        case let s where s.hasPrefix("files:"):
            let id = String(s.dropFirst(6))
            screen = .workspace(id)
            paths["ws-\(id)"] = [.files(workspace: id, path: "")]
        case let s where s.hasPrefix("commitGraph:"):
            let parts = String(s.dropFirst(12)).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                screen = .workspace(parts[0])
                paths["ws-\(parts[0])"] = [.commitGraph(workspace: parts[0], repo: parts[1])]
            }
        case let s where s.hasPrefix("repoPRs:"):
            let parts = String(s.dropFirst(8)).split(separator: "|", maxSplits: 2).map(String.init)
            if parts.count >= 2 {
                screen = .workspace(parts[0])
                let st: PRState = parts.count > 2 && parts[2] == "merged" ? .merged : parts.count > 2 && parts[2] == "closed" ? .closed : .open
                paths["ws-\(parts[0])"] = [.repoPRs(workspace: parts[0], repo: parts[1])]
                if st != .open { initialPRState = st }
            }
        default: break
        }
    }

    func path(for key: String) -> [Route] { paths[key] ?? [] }
    func binding(for key: String) -> Binding<[Route]> { Binding(get: { self.paths[key] ?? [] }, set: { self.paths[key] = $0 }) }

    func consumeQuotasLaunch() -> Bool {
        defer { pendingQuotasLaunch = false }
        return pendingQuotasLaunch
    }

    func show(_ new: Screen) {
        withAnimation(.snappy(duration: 0.30, extraBounce: 0)) {
            screen = new
            sidebarOpen = false
        }
    }

    func push(_ route: Route, in key: String) {
        paths[key, default: []].append(route)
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
        .onChange(of: phase) { _, now in
            if now == .active {
                Task { await store.refreshLive() }
            }
        }
    }
}

// MARK: - Shell with slide-out sidebar

struct Shell: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var newWorkspace = false
    @GestureState private var dragX: CGFloat = 0

    private let sidebarWidth: CGFloat = 296

    var body: some View {
        @Bindable var nav = nav
        let open = nav.sidebarOpen
        let reveal = min(sidebarWidth, max(0, (open ? sidebarWidth : 0) + dragX))
        let progress = Double(reveal / sidebarWidth)
        let drawerAnim: Animation? = reduceMotion ? nil : .snappy(duration: 0.30, extraBounce: 0)

        ZStack(alignment: .leading) {
            ScreenStack()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(T.canvas.ignoresSafeArea())

            Color.black.opacity(0.28 * progress)
                .ignoresSafeArea()
                .allowsHitTesting(open)
                .onTapGesture { withAnimation(drawerAnim) { nav.sidebarOpen = false } }
                .accessibilityLabel("Close sidebar")
                .animation(drawerAnim, value: open)

            Sidebar(newWorkspace: $newWorkspace)
                .frame(width: sidebarWidth)
                .frame(maxHeight: .infinity)
                .background(T.card.ignoresSafeArea(edges: .vertical))
                .overlay(alignment: .trailing) {
                    Rectangle().fill(T.hairline).opacity(progress).frame(width: 0.5).ignoresSafeArea(edges: .vertical)
                }
                .shadow(color: .black.opacity(0.18 * progress), radius: 20, x: 4)
                .offset(x: reveal - sidebarWidth)
                .allowsHitTesting(open || reveal > 1)
                .accessibilityHidden(!open)
                .animation(drawerAnim, value: open)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(T.canvas.ignoresSafeArea())
        .simultaneousGesture(
            DragGesture(minimumDistance: 16)
                .updating($dragX) { value, state, _ in
                    let start = value.startLocation.x
                    let horiz = abs(value.translation.width) > abs(value.translation.height) * 1.4
                    guard horiz else { return }
                    if !open && start < 28 && value.translation.width > 0 { state = value.translation.width }
                    if open && value.translation.width < 0 { state = value.translation.width }
                }
                .onEnded { value in
                    let horiz = abs(value.translation.width) > abs(value.translation.height) * 1.2
                    guard horiz else { return }
                    if !open && value.startLocation.x < 28 && value.translation.width > 64 {
                        withAnimation(.snappy(duration: 0.28)) { nav.sidebarOpen = true }
                    } else if open && value.translation.width < -64 {
                        withAnimation(.snappy(duration: 0.28)) { nav.sidebarOpen = false }
                    }
                }
        )
        .overlay(alignment: .bottom) {
            if let text = store.toast {
                ToastBanner(text: text, isError: store.toastIsError)
                    .padding(.horizontal, 20).padding(.bottom, 22)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .sheet(isPresented: $newWorkspace) {
            NewWorkspaceSheet { id in nav.show(.workspace(id)) }
        }
        .onChange(of: store.openNewWorkspace) { _, open in
            if open { store.openNewWorkspace = false; newWorkspace = true }
        }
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var stackKey: String {
        switch nav.screen {
        case .home: return "home"
        case .workspace(let id): return "ws-\(id)"
        case .settings: return "settings"
        case .profile: return "profile"
        }
    }

    var body: some View {
        let machine = {
            if case .workspace(let id) = nav.screen { return store.machine(of: id) }
            return store.selectedMachineID
        }()
        NavigationStack(path: nav.binding(for: stackKey)) {
            Group {
                switch nav.screen {
                case .home: HomeView()
                case .workspace(let id): WorkspaceView(id: id, initialRepo: nav.initialRepos[id])
                case .settings: SettingsView()
                case .profile: ProfileView()
                }
            }
            .id(stackKey)
            .transition(.opacity)
            .animation(reduceMotion ? nil : .smooth(duration: 0.22), value: stackKey)
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .workspace(let id): WorkspaceView(id: id, initialRepo: nav.initialRepos[id])
                case .workspaceSettings(let id): WorkspaceSettingsView(id: id)
                case .repo(let ws, let repo): WorkspaceView(id: ws, initialRepo: repo)
                case .repoPRs(let ws, let repo): RepoPRsView(workspace: ws, repo: repo, initialState: nav.initialPRState)
                case .ghPR(let ws, let repo, let number): GhPRDetailView(workspace: ws, repo: repo, number: number)
                case .files(let ws, let path): FileBrowserView(workspace: ws, path: path)
                case .terminal(let ws): TerminalScreen(workspace: ws)
                case .file(let ws, let path): FilePreviewView(workspace: ws, path: path)
                case .commitGraph(let ws, let repo): CommitGraphView(workspace: ws, repo: repo)
                case .commit(let ws, let repo, let sha): CommitDetailView(workspace: ws, repo: repo, sha: sha)
                case .settings(let page): SettingsPageView(page: page)
                case .settingsHome: SettingsView(pushed: true)
                }
            }
        }
        .environment(\.push) { nav.push($0, in: stackKey) }
        .environment(\.machine, machine)
    }
}

// MARK: - Sidebar

struct Sidebar: View {
    @Environment(Nav.self) private var nav
    @Environment(AppStore.self) private var store
    @Binding var newWorkspace: Bool
    @State private var showArchived = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text("Oasis").font(.serif(26)).foregroundStyle(T.ink)
                Spacer()
            }
            .padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 12)

            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    destination(.home, "Home", icon: "home-simple")

                    HStack {
                        Text("Workspaces").font(.sans(12, .semibold)).foregroundStyle(T.ink3)
                        Spacer()
                        Button { newWorkspace = true } label: {
                            Icon("plus", size: 16, color: T.ink2).frame(width: 28, height: 28).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("New workspace")
                    }
                    .padding(.horizontal, 14).padding(.top, 18).padding(.bottom, 4)

                    let mine = store.activeWorkspaces.filter { $0.machine == store.selectedMachineID }
                    let others = store.activeWorkspaces.filter { $0.machine != store.selectedMachineID }
                    ForEach(mine) { ws in
                        workspaceRow(ws)
                    }
                    if !others.isEmpty {
                        Text("Other Macs").font(.sans(12, .semibold)).foregroundStyle(T.ink3)
                            .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 2)
                        ForEach(others) { ws in
                            workspaceRow(ws)
                        }
                    }

                    if !store.archivedWorkspaces.isEmpty {
                        Button { showArchived = true } label: {
                            HStack(spacing: 10) {
                                Icon("archive", size: 16, color: T.ink3)
                                Text("Archived (\(store.archivedWorkspaces.count))").font(.sans(14)).foregroundStyle(T.ink2)
                                Spacer()
                            }
                            .padding(.horizontal, 14).padding(.vertical, 10)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 8)
                    }
                }
                .padding(.horizontal, 10).padding(.bottom, 24)
            }

            Hairline(inset: 0)
            Button { nav.show(.profile) } label: {
                HStack(spacing: 12) {
                    Avatar(name: store.name.isEmpty ? "O" : store.name, size: 30)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(store.name.isEmpty ? "Profile" : store.name).font(.sans(15, .semibold)).foregroundStyle(T.ink).lineLimit(1)
                        Text(store.selectedMachine?.label ?? store.primaryMachineLabel).font(.sans(12)).foregroundStyle(T.ink2).lineLimit(1)
                    }
                    Spacer()
                    Chevron()
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(nav.screen == .profile ? T.accentSoft : .clear, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 10).padding(.vertical, 10)
        }
        .background(Color.clear)
        .sheet(isPresented: $showArchived) { ArchivedSheet() }
    }

    private func destination(_ target: Screen, _ title: String, icon: String) -> some View {
        let active = nav.screen == target
        return Button { nav.show(target) } label: {
            HStack(spacing: 12) {
                Icon(icon, size: 19, color: active ? T.accent : T.ink2)
                Text(title).font(.sans(15, active ? .semibold : .regular)).foregroundStyle(active ? T.accent : T.ink)
                Spacer()
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(active ? T.accentSoft : .clear, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func workspaceRow(_ ws: Workspace) -> some View {
        let active = nav.screen == .workspace(ws.id)
        return Button { nav.show(.workspace(ws.id)) } label: {
            HStack(spacing: 12) {
                Icon(ws.hasGithubRepo ? "github" : "folder", size: 17, color: active ? T.accent : T.ink2)
                VStack(alignment: .leading, spacing: 1) {
                    Text(ws.name).font(.sans(15, active ? .semibold : .regular)).foregroundStyle(active ? T.accent : T.ink).lineLimit(1)
                    Text(ws.isMultiRepo ? "\(ws.allRepos.count) repos" : (ws.repo == "local" ? "Local folder" : ws.repo.repoName))
                        .font(.mono(11)).foregroundStyle(T.ink3).lineLimit(1)
                }
                Spacer()
            }
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(active ? T.accentSoft : .clear, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
