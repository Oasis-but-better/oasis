import SwiftUI

// Lead agent surfaces from daemon/agent-loop.md "App changes": the API-provider agent picker, usage card,
// context limit, memory card, error rows and the API keys screen.

// MARK: - Lead models

/// One model of an API (or sign-in) provider the lead can run on.
struct LeadModelInfo: Hashable {
    let id: String
    /// Full context window in tokens, from pi-ai's catalog.
    let window: Int
    /// The catalog's display name ("Claude Opus 5.5"); nil shows the id.
    var name: String? = nil
}

/// A provider the lead can run on. `api` providers bill by the token and need a key on the Mac;
/// `subscription` providers sign in by OAuth and report plan windows instead of money.
struct LeadProvider: Hashable, Identifiable {
    let id: String
    let title: String
    let billing: Billing
    /// True when the provider has a balance API the daemon can read.
    let hasBalance: Bool
    let models: [LeadModelInfo]
    /// From the daemon's catalog: a key or sign-in is stored on the Mac. Nil in demo mode.
    var ready: Bool? = nil
    /// A worker CLI (Claude Code, Codex, ...) runs the lead on its own sign-in (`runtime: "vendor"` in `lead_catalog`).
    var vendor = false

    /// The provider's own logo when the app has one, else a generic glyph for how it bills.
    var icon: String {
        switch id {
        case "anthropic", "claude-code": "claude"
        case "openai-codex", "codex": "codex"
        default: billing == .api ? "key" : "sparks"
        }
    }

    /// The catalog the app shows: the daemon's `lead_catalog` once it arrives (`AppStore.leadCatalog` sets it), else the demo list.
    nonisolated(unsafe) static var all: [LeadProvider] = demo

    static let demo: [LeadProvider] = [
        LeadProvider(id: "deepseek", title: "DeepSeek API", billing: .api, hasBalance: true,
                     models: [LeadModelInfo(id: "deepseek-flash", window: 1_000_000), LeadModelInfo(id: "deepseek-pro", window: 1_000_000)]),
        LeadProvider(id: "anthropic", title: "Anthropic API", billing: .api, hasBalance: false,
                     models: [LeadModelInfo(id: "claude-sonnet-4-5", window: 200_000), LeadModelInfo(id: "claude-haiku-4-5", window: 200_000)]),
        LeadProvider(id: "openai", title: "OpenAI API", billing: .api, hasBalance: false,
                     models: [LeadModelInfo(id: "gpt-5", window: 400_000), LeadModelInfo(id: "gpt-5-mini", window: 400_000)]),
        LeadProvider(id: "google", title: "Google AI API", billing: .api, hasBalance: false,
                     models: [LeadModelInfo(id: "gemini-2.5-pro", window: 1_000_000), LeadModelInfo(id: "gemini-2.5-flash", window: 1_000_000)]),
        LeadProvider(id: "openai-codex", title: "ChatGPT sign-in", billing: .subscription, hasBalance: false,
                     models: [LeadModelInfo(id: "gpt-5-codex", window: 400_000)]),
    ]

    /// Providers that need an API key on the Mac.
    static var keyed: [LeadProvider] { all.filter { $0.billing == .api } }

}

extension LeadProvider {
    /// One provider of the daemon's `lead_catalog`.
    init?(catalog j: JSON) {
        guard let id = j["id"]?.string else { return nil }
        let models = (j["models"]?.array ?? []).compactMap { m in m["id"]?.string.map { id in
            LeadModelInfo(id: id, window: m["window"]?.int ?? 200_000,
                          name: m["name"]?.string.map { $0.replacingOccurrences(of: " (latest)", with: "") }.flatMap { $0 == id ? nil : $0 })
        } }
        guard !models.isEmpty else { return nil }
        self.init(id: id, title: j["name"]?.string ?? id, billing: j["billing"]?.string == "subscription" ? .subscription : .api,
                  hasBalance: id == "deepseek", models: models, ready: j["ready"]?.bool, vendor: j["runtime"]?.string == "vendor")
    }
}

enum Billing: String { case api, subscription }

/// The lead's provider and model. On the wire they are two fields: `agent_provider` and `agent_model`.
struct LeadModel: Hashable, Identifiable {
    var provider: String
    var model: String

    static let deepseekFlash = LeadModel(provider: "deepseek", model: "deepseek-flash")

    var id: String { "\(provider)/\(model)" }
    /// The two wire fields, for `workspace.create`, `workspace.update` and `settings.update`.
    var fields: [String: JSON] { ["agent_provider": .string(provider), "agent_model": .string(model)] }
    var info: LeadProvider { LeadProvider.all.first { $0.id == provider } ?? LeadProvider.all[0] }
    var window: Int { info.models.first { $0.id == model }?.window ?? info.models[0].window }
    var billing: Billing { info.billing }
    /// "DeepSeek API · deepseek-flash".
    var title: String { "\(info.title) · \(model)" }
    /// The catalog's name for the model ("Claude Opus 5.5"), else its id.
    var displayName: String { info.models.first { $0.id == model }?.name ?? model }

    init(provider: String, model: String) { self.provider = provider; self.model = model }

    /// From `agent_provider` and `agent_model`; no model means the provider's first one. A model this build's
    /// catalog lacks is kept as sent, so the app never shows a different model from the one the lead runs on.
    init?(provider: String?, model: String?) {
        guard let provider, let p = LeadProvider.all.first(where: { $0.id == provider }) else { return nil }
        self.init(provider: p.id, model: model.flatMap { $0.isEmpty ? nil : $0 } ?? p.models[0].id)
    }
}

/// The agent picker: API providers and their models, never CLI plans. A provider whose key is missing is off.
struct LeadPicker: View {
    @Environment(AppStore.self) private var store
    @Binding var selection: LeadModel
    @State private var open = false

    var body: some View {
        let _ = store.leadCatalog // redraws when the daemon's catalog arrives
        Button { open = true } label: { ValueChevron(value: selection.displayName) }
            .buttonStyle(.plain)
            .sheet(isPresented: $open) {
                ChoiceSheet(title: "Select model", sections: LeadProvider.all.map { p in
                    // The provider the lead runs on now has working credentials, by key or by sign-in.
                    let ready = p.ready ?? (p.billing == .subscription || store.apiKeys[p.id]?.isSet == true) || p.id == selection.provider
                    let how = p.vendor ? "Runs in \(p.title) on your plan" : p.billing == .api ? "Billed by the token" : "Uses your plan"
                    let missing = p.billing == .api ? "Add an API key" : "Sign in on the Mac"
                    let current = p.id == selection.provider && !p.models.contains { $0.id == selection.model }
                        ? [LeadModelInfo(id: selection.model, window: selection.window)] : []
                    return (p.title, (current + p.models).map { m in
                        Choice(id: LeadModel(provider: p.id, model: m.id).id, title: m.name ?? m.id,
                               detail: p.vendor ? how : "\(Tokens.short(m.window)) context · \(how)",
                               tag: ready ? nil : missing, disabled: !ready)
                    })
                }, selected: selection.id) { id in
                    let parts = id.split(separator: "/", maxSplits: 1).map(String.init)
                    if parts.count == 2 { selection = LeadModel(provider: parts[0], model: parts[1]) }
                }
            }
    }
}

enum Tokens {
    /// 1_000_000 → "1M", 300_000 → "300K", 36_400 → "36.4K".
    static func short(_ n: Int) -> String {
        if n >= 1_000_000 { return n % 1_000_000 == 0 ? "\(n / 1_000_000)M" : String(format: "%.1fM", Double(n) / 1_000_000) }
        if n >= 1000 { return n % 1000 == 0 ? "\(n / 1000)K" : String(format: "%.1fK", Double(n) / 1000) }
        return "\(n)"
    }
}

/// The context limit row: tokens before the lead compacts. Defaults to the model's full window.
struct ContextLimitRow: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace

    var body: some View {
        let window = ws.agentModel.window
        // With no limit of its own, the workspace uses the Mac's default (set in the `oasis` terminal), else the full window.
        let inherited = store.defaultContextLimit.map { min($0, window) }
        Menu {
            Button(inherited.map { "Mac default (\(Tokens.short($0)))" } ?? "Full window (\(Tokens.short(window)))") { set(nil) }
            ForEach([100_000, 200_000, 300_000, 500_000].filter { $0 < window }, id: \.self) { n in
                Button("\(Tokens.short(n)) tokens") { set(n) }
            }
        } label: {
            Row(icon: "stats-up-square", title: "Context limit",
                detail: ws.contextLimit == nil && inherited != nil ? "Set on the Mac" : "The agent compacts at 80% of this") {
                ValueChevron(value: ws.contextLimit.map { Tokens.short(min($0, window)) }
                             ?? inherited.map { Tokens.short($0) } ?? "Full (\(Tokens.short(window)))")
            }
        }
        .buttonStyle(.plain)
    }

    private func set(_ n: Int?) { store.updateWorkspace(ws.id) { $0.contextLimit = n } }
}

// MARK: - Usage

struct Balance: Equatable {
    var amount: Double
    var currency: String
    var readAt: Date

    var text: String { Money.text(amount, currency) }
}

enum Money {
    static func text(_ amount: Double, _ currency: String) -> String {
        let symbol = currency == "CNY" ? "¥" : currency == "USD" ? "$" : currency + " "
        return symbol + String(format: "%.2f", amount)
    }
}

/// The lead's spend and tokens. API billing shows money; subscription shows plan windows.
struct UsageSummary {
    var billing: Billing
    var balance: Balance?
    var costToday: Double
    var cost7dAvg: Double
    /// Today's tokens: input served from the cache, input not served from it (fresh input and cache writes), and output.
    var cachedIn: Int
    var uncachedIn: Int
    var out: Int
    /// Plan windows of a subscription lead.
    var windows: [LimitWindow] = []

    @MainActor static func demo(for m: LeadModel) -> UsageSummary {
        let now = Date.now
        switch m.billing {
        case .api:
            return UsageSummary(billing: .api,
                                balance: m.info.hasBalance ? Balance(amount: 14.62, currency: "USD", readAt: now.addingTimeInterval(-4 * 60)) : nil,
                                costToday: 0.37, cost7dAvg: 0.52, cachedIn: 1_680_000, uncachedIn: 96_000, out: 44_000)
        case .subscription:
            return UsageSummary(billing: .subscription, balance: nil, costToday: 0, cost7dAvg: 0, cachedIn: 508_000, uncachedIn: 112_000, out: 20_000, windows: [
                LimitWindow(label: "5-hour", used: 0.18, resets: now.addingTimeInterval(3 * 3600 + 25 * 60)),
                LimitWindow(label: "Weekly", used: 0.34, resets: AppStore.next(weekday: 5, hour: 14, minute: 20, after: now)),
            ])
        }
    }

    init(billing: Billing, balance: Balance?, costToday: Double, cost7dAvg: Double, cachedIn: Int, uncachedIn: Int, out: Int, windows: [LimitWindow] = []) {
        self.billing = billing; self.balance = balance; self.costToday = costToday; self.cost7dAvg = cost7dAvg
        self.cachedIn = cachedIn; self.uncachedIn = uncachedIn; self.out = out; self.windows = windows
    }

    /// From the snapshot's `usage`: cached = cache reads, uncached = fresh input plus cache writes, as the daemon counts them.
    init?(wire j: JSON?) {
        guard let j, let b = Billing(rawValue: j["billing"]?.string ?? "") else { return nil }
        var balance: Balance?
        if let x = j["balance"], let amount = x["amount"]?.double {
            balance = Balance(amount: amount, currency: x["currency"]?.string ?? "USD", readAt: x["read_at"]?.string.flatMap(Wire.date) ?? .now)
        }
        let input = j["tokens_in_today"]?.int ?? 0
        let cached = min(input, j["tokens_cache_read_today"]?.int ?? 0)
        self.init(billing: b, balance: balance, costToday: j["cost_today"]?.double ?? 0, cost7dAvg: j["cost_7d_avg"]?.double ?? 0,
                  cachedIn: cached, uncachedIn: input - cached, out: j["tokens_out_today"]?.int ?? 0)
    }
}

extension AppStore {
    /// The daemon's summary in live mode; the scripted one for the current lead in demo.
    func usageSummary(for ws: Workspace?) -> UsageSummary {
        let lead = ws?.agentModel ?? leadModel
        guard mode == .live else { return UsageSummary.demo(for: lead) }
        var u = liveUsage ?? UsageSummary(billing: lead.billing, balance: nil, costToday: 0, cost7dAvg: 0, cachedIn: 0, uncachedIn: 0, out: 0)
        // A subscription lead's plan windows are its vendor's plan limits (the daemon reads them from the lead's own replies).
        if u.billing == .subscription, u.windows.isEmpty, lead.provider == "anthropic" {
            u.windows = planLimits.first { $0.provider == .claude }?.windows ?? []
        }
        return u
    }
}

/// The lead line: which API provider and model run the agent.
struct LeadLine: View {
    let model: LeadModel
    var body: some View {
        Card(padding: 16) {
            HStack(spacing: 10) {
                Icon(model.info.icon, size: 20, color: T.ink2)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Workspace agent").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                    Text(model.title).font(.mono(11.5)).foregroundStyle(T.ink3)
                }
                Spacer()
            }
        }
    }
}

/// Spend and tokens for the lead's billing. API: balance with its read time, today's cost, the 7-day average.
/// Subscription: each plan window's share used and reset time. Both: today's tokens as cached input, uncached input and output.
struct UsageCard: View {
    @Environment(AppStore.self) private var store
    let usage: UsageSummary

    var body: some View {
        Card(padding: 18) {
            VStack(alignment: .leading, spacing: 10) {
                if usage.billing == .api || !usage.windows.isEmpty {
                    Text(usage.billing == .api ? "Spend" : "Plan windows").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                }
                switch usage.billing {
                case .api:
                    if let b = usage.balance {
                        row("Balance", b.text, sub: "Read \(LimitText.ago(b.readAt))")
                    } else {
                        row("Balance", "Not available", sub: "This provider has no balance API")
                    }
                    row("Today", Money.text(usage.costToday, usage.balance?.currency ?? "USD"))
                    row("7-day average", Money.text(usage.cost7dAvg, usage.balance?.currency ?? "USD") + " a day")
                case .subscription:
                    ForEach(usage.windows) { w in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .firstTextBaseline) {
                                Text(w.label).font(.sans(14)).foregroundStyle(T.ink2)
                                Spacer()
                                if w.isStale() {
                                    Text("—").font(.sans(14)).foregroundStyle(T.ink3)
                                } else {
                                    Text("\(Int((w.used * 100).rounded()))% used").font(.sans(14)).monospacedDigit()
                                        .foregroundStyle(w.used >= 0.7 ? usageTint(w.used) : T.ink2)
                                }
                            }
                            Meter(value: w.used, color: w.isStale() ? T.ink3 : usageTint(w.used)).opacity(w.isStale() ? 0.35 : 1)
                            Text(LimitText.resets(w.resets)).font(.sans(13)).foregroundStyle(T.ink3)
                        }
                    }
                }
                if usage.billing == .api || !usage.windows.isEmpty { Hairline(inset: 0).padding(.vertical, 2) }
                Text("Tokens today").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                row("Cached input", Tokens.short(usage.cachedIn))
                row("Uncached input", Tokens.short(usage.uncachedIn))
                row("Output", Tokens.short(usage.out))
            }
        }
    }

    private func row(_ label: String, _ value: String, sub: String? = nil) -> some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 1) {
                Text(label)
                if let sub { Text(sub).font(.sans(12)).foregroundStyle(T.ink3) }
            }
            Spacer()
            Text(value).monospacedDigit()
        }
        .font(.sans(14)).foregroundStyle(T.ink2)
    }
}

// MARK: - Errors

enum ErrorText {
    /// "`rate_limit` · DeepSeek API rejected the request. Resets at **18:00**." For the chat's error row.
    static func line(code: String, message: String?, resets: Date?) -> String {
        var s = "`\(code)`"
        if let message, !message.isEmpty { s += " · \(message)" }
        if let resets {
            let cal = Calendar.current
            let time = resets.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits))
            let day = cal.isDateInToday(resets) ? "" : cal.isDateInTomorrow(resets) ? "tomorrow " : resets.formatted(.dateTime.day().month(.abbreviated)) + " "
            s += " Resets \(day.isEmpty ? "at" : "on") **\(day)\(time)**."
        }
        return s
    }

    /// A lead turn parked on a usage limit: "Waiting for the limit · resumes 3:00 PM", or with a fallback model
    /// "Limit reached · using deepseek/deepseek-chat until 3:00 PM".
    static func limit(resume: Date, fallback: String?) -> String {
        let time = resume.formatted(date: Calendar.current.isDateInToday(resume) ? .omitted : .abbreviated, time: .shortened)
        if let fallback, !fallback.isEmpty { return "Limit reached · using `\(fallback)` until **\(time)**" }
        return "Waiting for the limit · resumes **\(time)**"
    }
}

// MARK: - Memory

/// `oasis.propose_memory` as a card above the composer: the note as editable text, a one-line reason,
/// Discard and Save to memory. Saving stores the text as you left it.
struct MemoryCard: View {
    @Environment(AppStore.self) private var store
    let ws: String
    let proposal: MemoryProposal
    @State private var note: String

    init(ws: String, proposal: MemoryProposal) {
        self.ws = ws; self.proposal = proposal
        _note = State(initialValue: proposal.note)
    }

    private var empty: Bool { note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        ChatCard {
            HStack(spacing: 6) {
                Icon("brain", size: 16, color: T.accent)
                Text("Memory from the agent").font(.sans(13, .semibold)).foregroundStyle(T.accent)
            }
            TextField("Note", text: $note, axis: .vertical)
                .font(.sans(16)).foregroundStyle(T.ink).lineLimit(2...6)
                .padding(.horizontal, 12).padding(.vertical, 10)
                .background(T.well.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            Text(proposal.reason).font(.sans(13)).foregroundStyle(T.ink2)
            AdaptiveStack(spacing: 8) {
                Spacer(minLength: 0)
                Button("Discard") { store.answerMemory(ws, save: false, note: note) }.buttonStyle(.oasis(.quiet, compact: true))
                Button("Save to memory") { store.answerMemory(ws, save: true, note: note) }
                    .buttonStyle(.oasis(.primary, compact: true)).disabled(empty)
            }
            .padding(.top, 4)
        }
        .shadow(color: .black.opacity(0.08), radius: 16, y: 4)
    }
}

/// What the memory card leaves: "Saved to memory" opens to the note; a discard is a quiet row.
struct MemoryRow: View {
    let saved: Bool
    let note: String

    var body: some View {
        if saved {
            ActionRow(icon: "brain", title: "Saved to memory", detail: note)
        } else {
            HStack(spacing: 8) {
                Icon("brain", size: 17, color: T.ink3)
                Text("Memory not saved").font(.sans(16)).foregroundStyle(T.ink3)
                Spacer(minLength: 0)
            }
        }
    }
}

extension AppStore {
    /// Sends the card's answer: your edited note, or a discard. The agent gets either as the call's result.
    func answerMemory(_ ws: String, save: Bool, note: String) {
        guard let p = workspace(ws)?.pendingMemory else { return }
        let text = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if mode == .live, let live {
            let args: JSON = save
                ? .obj(["workspace": .string(ws), "call": .string(p.id), "answers": .array([.obj(["text": .string(text)])])])
                : .obj(["workspace": .string(ws), "call": .string(p.id), "skipped": .bool(true)])
            live.markAnswered(p.id, by: live.command("ask.answer", args, machine: machine(of: ws), label: "Your answer"))
            return
        }
        updateWorkspaceLocal(ws) { w in
            w.pendingMemory = nil
            if save { w.memory.append(text) }
        }
        appendChat(ws, .memory(saved: save, note: save ? text : p.note), time: Self.clock())
    }

    /// A change that stays on this iPhone: scripted data, no command.
    func updateWorkspaceLocal(_ id: String, _ change: (inout Workspace) -> Void) {
        guard let i = workspaces.firstIndex(where: { $0.id == id }) else { return }
        withAnimation(.snappy) { change(&workspaces[i]) }
    }
}

// MARK: - API keys

/// What the app knows about one provider's key: set or missing, and the latest balance. Never the key.
struct APIKeyStatus: Equatable {
    var isSet: Bool
    var balance: Balance?

    static func demo() -> [String: APIKeyStatus] {
        [
            "deepseek": APIKeyStatus(isSet: true, balance: Balance(amount: 14.62, currency: "USD", readAt: .now.addingTimeInterval(-4 * 60))),
            "anthropic": APIKeyStatus(isSet: true, balance: nil),
            "openai": APIKeyStatus(isSet: false, balance: nil),
            "google": APIKeyStatus(isSet: false, balance: nil),
        ]
    }
}

extension AppStore {
    /// Sends the key once to the Mac, which keeps it in its Keychain. The phone stores no key.
    func setAPIKey(_ provider: String, key: String) {
        let m = primaryMachineName
        guard reachable("Saving a key", on: m) else { return }
        if mode == .live {
            live?.command("apikey.set", .obj(["provider": .string(provider), "key": .string(key)]), machine: m, label: "Saving a key")
            return
        }
        apiKeys[provider] = APIKeyStatus(isSet: true, balance: provider == "deepseek" ? Balance(amount: 14.62, currency: "USD", readAt: .now) : nil)
        flash("Key saved on \(m)")
    }

    func removeAPIKey(_ provider: String) {
        let m = primaryMachineName
        guard reachable("Removing a key", on: m) else { return }
        if mode == .live {
            live?.command("apikey.remove", .obj(["provider": .string(provider)]), machine: m, label: "Removing a key")
            return
        }
        apiKeys[provider] = APIKeyStatus(isSet: false, balance: nil)
        flash("Key removed from \(m)")
    }
}

/// Settings → API keys and balances: each provider's key status and latest balance.
struct APIKeysView: View {
    @Environment(AppStore.self) private var store
    @State private var editing: LeadProvider?

    var body: some View {
        Card {
            ForEach(Array(LeadProvider.keyed.enumerated()), id: \.element.id) { i, p in
                if i > 0 { Hairline() }
                let status = store.apiKeys[p.id] ?? APIKeyStatus(isSet: false, balance: nil)
                Button { editing = p } label: {
                    Row(icon: "key", title: p.title, detail: detail(p, status)) {
                        HStack(spacing: 6) {
                            Tag(text: status.isSet ? "Set" : "Missing", color: status.isSet ? T.success : T.ink2)
                            Chevron()
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
        Text("A key is sent once to the Mac and kept in its Keychain. This iPhone keeps no key and cannot show it back.")
            .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)
        .sheet(item: $editing) { KeySheet(provider: $0) }
    }

    private func detail(_ p: LeadProvider, _ s: APIKeyStatus) -> String {
        guard s.isSet else { return "No key on the Mac" }
        if let b = s.balance { return "\(b.text) · read \(LimitText.ago(b.readAt))" }
        return p.hasBalance ? "Balance not read yet" : "No balance API · spend only"
    }
}

struct KeySheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let provider: LeadProvider
    @State private var key = ""

    private var isSet: Bool { store.apiKeys[provider.id]?.isSet == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ZStack {
                Text(provider.title).font(.sans(17, .semibold)).foregroundStyle(T.ink)
                HStack { CircleButton(icon: "xmark", label: "Close") { dismiss() }; Spacer() }
            }
            Card {
                SecureField(isSet ? "Paste a new key to replace it" : "Paste the API key", text: $key)
                    .textContentType(.password).autocorrectionDisabled().textInputAutocapitalization(.never)
                    .font(.mono(15)).padding(16)
            }
            Text("Sent once to the Mac and kept in its Keychain. This iPhone keeps nothing.")
                .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
            Button(isSet ? "Replace key" : "Save key") {
                let k = key.trimmingCharacters(in: .whitespacesAndNewlines)
                key = ""
                store.setAPIKey(provider.id, key: k)
                dismiss()
            }
            .buttonStyle(.oasis(.primary))
            .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .frame(maxWidth: .infinity)
            if isSet {
                DangerRow(icon: "trash", title: "Remove key") { store.removeAPIKey(provider.id); dismiss() }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 20).padding(.top, 20)
        .presentationDetents([.height(isSet ? 400 : 330)])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }
}
