import SwiftUI

// MARK: - Model

/// One variable a workspace's repos need. The app never holds a value: only the name, what it is for, and whether the Mac has it.
struct EnvVar: Identifiable, Equatable {
    enum Status: String { case set, missing, `default` }
    var name: String
    /// `secret` or `config`.
    var kind: String
    var purpose: String
    var repo: String
    var required: Bool
    /// `dev`, `staging`, `production`.
    var tier: String
    var status: Status
    var setAt: Date?
    var id: String { "\(repo)/\(name)" }
    var isProduction: Bool { tier.lowercased().hasPrefix("prod") }

    init(name: String, kind: String, purpose: String, repo: String, required: Bool = true, tier: String = "dev", status: Status, setAt: Date? = nil) {
        self.name = name; self.kind = kind; self.purpose = purpose; self.repo = repo; self.required = required
        self.tier = tier; self.status = status; self.setAt = setAt
    }
    init?(wire j: JSON) {
        guard let name = j["name"]?.string else { return nil }
        self.init(name: name, kind: j["kind"]?.string ?? "secret", purpose: j["purpose"]?.string ?? "", repo: j["repo"]?.string ?? "",
                  required: j["required"]?.bool ?? true, tier: j["tier"]?.string ?? "dev",
                  status: Status(rawValue: j["status"]?.string ?? "") ?? .missing, setAt: j["set_at"]?.string.flatMap(Wire.date))
    }
}

/// A named command a repo runs (`test`, `dev`). The Mac runs it only after you approve this exact text.
struct EnvProfile: Identifiable, Equatable {
    var repo: String
    var name: String
    var run: String
    var hash: String
    var approved: Bool
    var last: (ok: Bool, at: Date?)?
    var id: String { "\(repo)/\(name)" }

    static func == (a: EnvProfile, b: EnvProfile) -> Bool {
        a.repo == b.repo && a.name == b.name && a.run == b.run && a.hash == b.hash && a.approved == b.approved
            && a.last?.ok == b.last?.ok && a.last?.at == b.last?.at
    }
    init(repo: String, name: String, run: String, hash: String, approved: Bool, last: (ok: Bool, at: Date?)? = nil) {
        self.repo = repo; self.name = name; self.run = run; self.hash = hash; self.approved = approved; self.last = last
    }
    init?(wire j: JSON) {
        guard let name = j["name"]?.string, let run = j["run"]?.string else { return nil }
        self.init(repo: j["repo"]?.string ?? "", name: name, run: run, hash: j["hash"]?.string ?? "", approved: j["approved"]?.bool ?? false,
                  last: j["last"].flatMap { l in l["ok"]?.bool.map { ($0, l["at"]?.string.flatMap(Wire.date)) } })
    }
}

/// The commands a repo runs once to get ready (install, generate).
struct EnvSetup: Identifiable, Equatable {
    var repo: String
    var commands: [String]
    var hash: String
    var approved: Bool
    var id: String { repo }

    init(repo: String, commands: [String], hash: String, approved: Bool) {
        self.repo = repo; self.commands = commands; self.hash = hash; self.approved = approved
    }
    init?(wire j: JSON) {
        self.init(repo: j["repo"]?.string ?? "", commands: (j["commands"]?.array ?? []).compactMap(\.string),
                  hash: j["hash"]?.string ?? "", approved: j["approved"]?.bool ?? false)
    }
}

/// The daemon's `env` entity for one workspace.
struct WorkspaceEnv: Equatable {
    var vars: [EnvVar] = []
    var profiles: [EnvProfile] = []
    var setup: [EnvSetup] = []
    var isEmpty: Bool { vars.isEmpty && profiles.isEmpty && setup.isEmpty }

    init(vars: [EnvVar] = [], profiles: [EnvProfile] = [], setup: [EnvSetup] = []) {
        self.vars = vars; self.profiles = profiles; self.setup = setup
    }
    init(wire j: JSON) {
        vars = (j["vars"]?.array ?? []).compactMap(EnvVar.init(wire:))
        profiles = (j["profiles"]?.array ?? []).compactMap(EnvProfile.init(wire:))
        setup = (j["setup"]?.array ?? []).compactMap(EnvSetup.init(wire:))
    }

    /// Pebble: a backend with a database and a token secret, and an iOS app that only needs the simulator.
    static func demo() -> [String: WorkspaceEnv] {
        let now = Date.now
        return ["pebble": WorkspaceEnv(
            vars: [
                EnvVar(name: "DATABASE_URL", kind: "secret", purpose: "Postgres connection for the API and its tests", repo: "pebble-backend",
                       tier: "dev", status: .set, setAt: now.addingTimeInterval(-2 * 86_400)),
                EnvVar(name: "JWT_SECRET", kind: "secret", purpose: "Signs login tokens; the auth tests need it", repo: "pebble-backend",
                       tier: "dev", status: .missing),
                EnvVar(name: "API_BASE_URL", kind: "config", purpose: "Where the app reaches the API. Default http://localhost:8000", repo: "pebble-backend",
                       required: false, tier: "dev", status: .default),
                EnvVar(name: "STRIPE_SECRET_KEY", kind: "secret", purpose: "Charges for Pebble Plus. Only the release build reads it", repo: "pebble-backend",
                       required: false, tier: "production", status: .missing),
            ],
            profiles: [
                EnvProfile(repo: "pebble-backend", name: "test", run: "pytest", hash: "9f3a1c7e42b0", approved: true,
                           last: (true, now.addingTimeInterval(-3 * 3600))),
                EnvProfile(repo: "pebble-backend", name: "dev", run: "uvicorn app.main:app --reload", hash: "c41d08be7a15", approved: false),
                EnvProfile(repo: "pebble-swift", name: "ios-test", run: "xcodebuild test -scheme Pebble -destination 'platform=iOS Simulator,name=iPhone 17'",
                           hash: "5be2970d3c88", approved: true, last: (false, now.addingTimeInterval(-26 * 3600))),
            ],
            setup: [
                EnvSetup(repo: "pebble-backend", commands: ["python3 -m venv .venv", ".venv/bin/pip install -r requirements.txt"], hash: "a7706e1f93d4", approved: false),
                EnvSetup(repo: "pebble-swift", commands: ["xcodegen generate"], hash: "e18c4b52a09f", approved: true),
            ])]
    }
}

/// A message the Mac refused because it looks like a secret. The text waits here, in memory only.
struct SecretPaste: Identifiable {
    let id = UUID()
    var workspace: String
    var text: String
    var nameHint: String
}

// MARK: - Store

extension AppStore {
    /// Sends one value to the Mac, which keeps it in its encrypted vault. Never queued, never kept here.
    func envSet(_ ws: String, name: String, value: String, confirm: Bool = false) {
        let m = machine(of: ws)
        guard reachable("Saving a value", on: m) else { return }
        if mode == .live {
            // `confirm`: the user confirmed a production-looking value; the daemon refuses one without it.
            live?.command("env.set", .obj(["workspace": .string(ws), "name": .string(name), "value": .string(value), "confirm": confirm ? .bool(true) : nil]), machine: m, label: "Saving a value")
            return
        }
        updateEnv(ws) { e in
            for i in e.vars.indices where e.vars[i].name == name { e.vars[i].status = .set; e.vars[i].setAt = .now }
        }
        flash("\(name) saved on \(m)")
    }

    func envRemove(_ ws: String, name: String) {
        let m = machine(of: ws)
        guard reachable("Removing a value", on: m) else { return }
        if mode == .live {
            live?.command("env.remove", .obj(["workspace": .string(ws), "name": .string(name)]), machine: m, label: "Removing a value")
            return
        }
        updateEnv(ws) { e in
            for i in e.vars.indices where e.vars[i].name == name { e.vars[i].status = e.vars[i].kind == "config" ? .default : .missing; e.vars[i].setAt = nil }
        }
        flash("\(name) removed from \(m)")
    }

    /// Approves exactly the text shown, by its hash. A changed command has a new hash and needs a new approval.
    func envApprove(_ ws: String, repo: String, kind: String, name: String? = nil, hash: String) {
        let m = machine(of: ws)
        guard reachable("Approving", on: m) else { return }
        if mode == .live {
            var args: [String: JSON] = ["workspace": .string(ws), "repo": .string(repo), "kind": .string(kind), "hash": .string(hash)]
            if let name { args["name"] = .string(name) }
            live?.command("env.approve", .object(args), machine: m, label: "Approving")
            return
        }
        updateEnv(ws) { e in
            if kind == "profile" { for i in e.profiles.indices where e.profiles[i].repo == repo && e.profiles[i].name == name { e.profiles[i].approved = true } }
            else { for i in e.setup.indices where e.setup[i].repo == repo { e.setup[i].approved = true } }
        }
        flash("Approved")
    }

    func envCheck(_ ws: String) {
        let m = machine(of: ws)
        guard reachable("Checking the environment", on: m) else { return }
        if mode == .live {
            live?.command("env.check", .obj(["workspace": .string(ws)]), machine: m, label: "Checking the environment")
            return
        }
        let missing = envs[ws]?.vars.filter { $0.required && $0.status == .missing }.count ?? 0
        flash(missing == 0 ? "Environment is ready" : missing == 1 ? "1 required value is missing" : "\(missing) required values are missing")
    }

    /// Asks the lead to write the manifest. The lead owns it; the app only asks.
    func askForEnvironment(_ ws: String) {
        send("Set up the environment for this workspace: read the repos, write the manifest, and ask me for any value you need.", to: ws)
    }

    /// "Edit message": hands the refused text back to the composer.
    func restoreDraft(_ p: SecretPaste) {
        restoredDraft = (p.workspace, p.text)
        secretPaste = nil
    }

    /// "Save": stores the value under the name, then drops the message. The draft clears once the Mac took the value.
    func saveSecretPaste(_ p: SecretPaste, name: String, value: String) {
        envSet(p.workspace, name: name, value: value)
        secretPaste = nil
    }

    private func updateEnv(_ ws: String, _ change: (inout WorkspaceEnv) -> Void) {
        guard var e = envs[ws] else { return }
        change(&e)
        withAnimation(.snappy) { envs[ws] = e }
    }
}

// MARK: - Page

/// Workspace menu → Environment: what the repos need, what the Mac has, and the commands waiting for your approval.
struct EnvironmentView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let workspace: String
    var focus: [String] = []
    @State private var editing: EnvVar?

    var body: some View {
        let env = store.envs[workspace]
        ScrollViewReader { proxy in
            Page(spacing: 22) {
                if let env, !env.isEmpty {
                    content(env)
                } else {
                    EmptyState(icon: "key", title: "No environment yet",
                               detail: "The agent writes down what each repo needs to run, and asks you for the secrets.")
                    Button("Ask the agent to set one up") {
                        store.askForEnvironment(workspace)
                        dismiss()
                    }
                    .buttonStyle(.oasis(.primary))
                    .frame(maxWidth: .infinity)
                    .padding(.top, -24)
                }
            }
            .onAppear {
                guard let first = focus.first, let v = env?.vars.first(where: { $0.name == first }) else { return }
                Task { @MainActor in withAnimation { proxy.scrollTo(v.id, anchor: .center) } }
            }
        }
        .sheet(item: $editing) { v in VarSheet(workspace: workspace, variable: v) }
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: "Environment", subtitle: store.workspace(workspace)?.name ?? "")
        } trailing: { HeaderSpacer() }
    }

    @ViewBuilder private func content(_ env: WorkspaceEnv) -> some View {
        if !env.vars.isEmpty {
            SectionLabel(text: "Variables")
            Card {
                ForEach(Array(env.vars.enumerated()), id: \.element.id) { i, v in
                    if i > 0 { Hairline(inset: 16) }
                    Button { editing = v } label: { VarRow(variable: v, highlighted: focus.contains(v.name)) }
                        .buttonStyle(.plain)
                        .id(v.id)
                }
            }
            Text("A value goes once to the Mac and stays in its encrypted vault. This iPhone keeps none and cannot show it back.")
                .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)
        }
        if !env.profiles.isEmpty {
            SectionLabel(text: "Profiles")
            Card {
                ForEach(Array(env.profiles.enumerated()), id: \.element.id) { i, p in
                    if i > 0 { Hairline(inset: 16) }
                    ProfileRow(workspace: workspace, profile: p)
                }
            }
        }
        if !env.setup.isEmpty {
            SectionLabel(text: "Setup")
            Card {
                ForEach(Array(env.setup.enumerated()), id: \.element.id) { i, s in
                    if i > 0 { Hairline(inset: 16) }
                    SetupRow(workspace: workspace, setup: s)
                }
            }
        }
        Button { store.envCheck(workspace) } label: {
            Label { Text("Check environment") } icon: { Icon("check-circle", size: 18, color: T.ink) }
        }
        .buttonStyle(.oasis(.secondary))
        .frame(maxWidth: .infinity)
    }
}

private struct VarRow: View {
    let variable: EnvVar
    var highlighted = false

    private var dot: Color {
        switch variable.status { case .set: T.success; case .missing: variable.required ? T.warning : T.ink3; case .default: T.ink3 }
    }
    private var statusText: String {
        switch variable.status {
        case .set: "Set"
        case .missing: variable.required ? "Missing" : "Not set"
        case .default: "Default"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(variable.name).font(.mono(14.5)).foregroundStyle(T.ink)
                Spacer(minLength: 8)
                StatusDot(color: dot)
                Text(statusText).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
            }
            if !variable.purpose.isEmpty {
                Text(variable.purpose).font(.sans(14, relativeTo: .subheadline)).foregroundStyle(T.ink2)
            }
            HStack(spacing: 6) {
                Text(variable.repo).font(.mono(12)).foregroundStyle(T.ink3)
                if variable.isProduction { Tag(text: "Production", color: T.danger) }
                if variable.kind == "config" { Tag(text: "Config") }
                if let at = variable.setAt { Text("· \(LimitText.ago(at))").font(.sans(12, relativeTo: .caption)).foregroundStyle(T.ink3) }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(highlighted ? T.accent.opacity(0.08) : .clear)
        .contentShape(Rectangle())
    }
}

private struct ProfileRow: View {
    @Environment(AppStore.self) private var store
    let workspace: String
    let profile: EnvProfile

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(profile.name).font(.sans(16, .semibold, relativeTo: .body)).foregroundStyle(T.ink)
                Text(profile.repo).font(.mono(12)).foregroundStyle(T.ink3)
                Spacer(minLength: 8)
                if profile.approved { Tag(text: "Approved", color: T.success) }
            }
            CodeBlock(text: profile.run)
            if !profile.approved {
                HStack {
                    Text("Hash \(profile.hash.prefix(8))").font(.mono(12)).foregroundStyle(T.ink3)
                    Spacer()
                    Button("Approve") { store.envApprove(workspace, repo: profile.repo, kind: "profile", name: profile.name, hash: profile.hash) }
                        .buttonStyle(.oasis(.primary, compact: true))
                }
            } else if let last = profile.last {
                HStack(spacing: 6) {
                    StatusDot(color: last.ok ? T.success : T.danger)
                    Text(last.ok ? "Passed" : "Failed").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                    if let at = last.at { Text("· \(LimitText.ago(at))").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink3) }
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct SetupRow: View {
    @Environment(AppStore.self) private var store
    let workspace: String
    let setup: EnvSetup

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(setup.repo).font(.mono(14)).foregroundStyle(T.ink)
                Spacer(minLength: 8)
                if setup.approved { Tag(text: "Approved", color: T.success) }
            }
            CodeBlock(text: setup.commands.joined(separator: "\n"))
            if !setup.approved {
                HStack {
                    Text("Hash \(setup.hash.prefix(8))").font(.mono(12)).foregroundStyle(T.ink3)
                    Spacer()
                    Button("Approve") { store.envApprove(workspace, repo: setup.repo, kind: "setup", hash: setup.hash) }
                        .buttonStyle(.oasis(.primary, compact: true))
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Value sheet

/// Set, replace or remove one value. The field never shows a stored value, and clears the moment it is sent.
struct VarSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let workspace: String
    let variable: EnvVar
    @State private var value = ""
    @State private var confirmSave = false
    @State private var confirmRemove = false

    private var trimmed: String { value.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var isSet: Bool { variable.status == .set }
    private var risky: Bool { variable.isProduction || trimmed.hasPrefix("sk_live_") || trimmed.hasPrefix("rk_live_") }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ZStack {
                Text(variable.name).font(.mono(15)).foregroundStyle(T.ink).lineLimit(1)
                HStack { CircleButton(icon: "xmark", label: "Close") { dismiss() }; Spacer() }
            }
            if !variable.purpose.isEmpty {
                Text(variable.purpose).font(.sans(14)).foregroundStyle(T.ink2).padding(.horizontal, 4)
            }
            Card {
                SecureField(isSet ? "Paste a new value to replace it" : "Paste the value", text: $value)
                    .textContentType(.password).autocorrectionDisabled().textInputAutocapitalization(.never)
                    .privacySensitive()
                    .font(.mono(15)).padding(16)
            }
            Text(variable.isProduction ? "This is a production value. It goes once to the Mac and stays in its encrypted vault."
                 : "Sent once to the Mac and kept in its encrypted vault. This iPhone keeps nothing.")
                .font(.sans(13)).foregroundStyle(variable.isProduction ? T.danger : T.ink2).padding(.horizontal, 4)
            Button(isSet ? "Replace value" : "Save value") {
                if risky { confirmSave = true } else { send() }
            }
            .buttonStyle(.oasis(.primary))
            .disabled(trimmed.isEmpty)
            .frame(maxWidth: .infinity)
            if isSet {
                DangerRow(icon: "trash", title: "Remove value") {
                    if variable.isProduction { confirmRemove = true } else { remove() }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 20).padding(.top, 20)
        .presentationDetents([.height(isSet ? 460 : 390)])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
        .onDisappear { value = "" }
        .confirmSheet("Save a live value?", isPresented: $confirmSave,
                      message: "\(variable.name) is a production or live value. Save it only if you mean it.", confirm: "Save") { send() }
        .confirmSheet("Remove a production value?", isPresented: $confirmRemove,
                      message: "\(variable.name) goes from the Mac's vault.", confirm: "Remove") { remove() }
    }

    private func send() {
        let v = trimmed
        value = ""
        store.envSet(workspace, name: variable.name, value: v, confirm: risky)
        dismiss()
    }

    private func remove() {
        store.envRemove(workspace, name: variable.name)
        dismiss()
    }
}

// MARK: - Chat card

/// The agent asks for values. Opens the Environment page at the first of them.
struct EnvRequestCard: View {
    @Environment(\.push) private var push
    let workspace: String
    let names: [String]
    let note: String

    var body: some View {
        Card(padding: 16) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    Icon("key", size: 18, color: T.ink2)
                    Text("Environment needed").font(.sans(16, .semibold, relativeTo: .body)).foregroundStyle(T.ink)
                }
                if !note.isEmpty { Text(note).font(.sans(15, relativeTo: .callout)).foregroundStyle(T.ink2) }
                Text(names.joined(separator: "\n")).font(.mono(13)).foregroundStyle(T.ink)
                Button("Open environment") { push(.environment(workspace, focus: names)) }
                    .buttonStyle(.oasis(.primary, compact: true))
            }
        }
    }
}

// MARK: - Secret paste sheet

/// The Mac refused your message because it looks like a secret. Store it as a value, or edit the message.
struct SecretPasteSheet: View {
    @Environment(AppStore.self) private var store
    let paste: SecretPaste
    @State private var name: String

    init(paste: SecretPaste) {
        self.paste = paste
        _name = State(initialValue: paste.nameHint)
    }

    private var cleanName: String { name.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("That looks like a secret").font(.sans(17, .semibold)).foregroundStyle(T.ink).frame(maxWidth: .infinity)
            Text("Store it in the environment instead? The agent never sees the value, only the name.")
                .font(.sans(15)).foregroundStyle(T.ink2)
            Card {
                TextField("NAME", text: $name)
                    .autocorrectionDisabled().textInputAutocapitalization(.characters)
                    .font(.mono(15)).padding(16)
            }
            Button("Save") {
                store.saveSecretPaste(paste, name: cleanName, value: paste.text.trimmingCharacters(in: .whitespacesAndNewlines))
            }
            .buttonStyle(.oasis(.primary))
            .disabled(cleanName.isEmpty)
            .frame(maxWidth: .infinity)
            Button("Edit message") { store.restoreDraft(paste) }
                .buttonStyle(.oasis(.secondary))
                .frame(maxWidth: .infinity)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 20).padding(.top, 24)
        .privacySensitive()
        .presentationDetents([.height(400)])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }
}
