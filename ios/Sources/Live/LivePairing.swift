import SwiftUI

/// Pairing with a real daemon: the Mac's address and the 6-digit code `oasis pair` prints.
@MainActor
@Observable
final class LivePairModel {
    var host = UserDefaults.standard.string(forKey: "oasis.lastHost") ?? ""
    var code = ""
    var busy = false
    var error: String?

    var canSubmit: Bool { code.count == 6 && !host.trimmingCharacters(in: .whitespaces).isEmpty && !busy }

    /// Pairs, then switches the app to live data. True on success.
    func submit(_ store: AppStore) async -> Bool {
        busy = true
        error = nil
        defer { busy = false }
        do {
            _ = try await store.ensureLive().pair(host: host, code: code)
            UserDefaults.standard.set(host.trimmingCharacters(in: .whitespaces), forKey: "oasis.lastHost")
            store.enterLive()
            return true
        } catch {
            withAnimation { self.error = error.localizedDescription }
            return false
        }
    }
}

/// Six boxes over a hidden number field, in the onboarding pairing style.
struct CodeEntry: View {
    @Binding var code: String
    var hasError = false
    var onEdit: () -> Void = {}

    var body: some View {
        ZStack {
            HStack(spacing: 8) {
                ForEach(0..<6, id: \.self) { i in
                    let chars = Array(code)
                    Text(i < chars.count ? String(chars[i]) : "")
                        .font(.mono(26, .medium)).foregroundStyle(T.ink)
                        .frame(maxWidth: .infinity, minHeight: 58)
                        .background(T.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(hasError ? T.danger : (i == chars.count ? T.accent : T.hairline), lineWidth: i == chars.count || hasError ? 1.5 : 0.5))
                }
            }
            TextField("", text: $code)
                .keyboardType(.numberPad)
                .textContentType(.oneTimeCode)
                .foregroundStyle(.clear).tint(.clear)
                .onChange(of: code) { code = String(code.filter(\.isNumber).prefix(6)); onEdit() }
        }
    }
}

/// Address field, code entry and the error line. The caller owns the Pair button.
struct LivePairForm: View {
    @Bindable var model: LivePairModel

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Mac address").font(.sans(13, .semibold)).foregroundStyle(T.ink3)
                TextField("mac-mini.tailnet.ts.net", text: $model.host)
                    .font(.mono(16)).foregroundStyle(T.ink)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .keyboardType(.URL)
                    .padding(.horizontal, 14).frame(minHeight: 50)
                    .background(T.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
            }
            VStack(alignment: .leading, spacing: 8) {
                Text("Pairing code").font(.sans(13, .semibold)).foregroundStyle(T.ink3)
                CodeEntry(code: $model.code, hasError: model.error != nil) { model.error = nil }
            }
            if let error = model.error {
                HStack(alignment: .top, spacing: 8) {
                    Icon("warning-triangle", size: 16, color: T.danger)
                    Text(error).font(.sans(13)).foregroundStyle(T.danger)
                }
            } else {
                Text("Run oasis pair on the Mac. This iPhone reaches it over Tailscale; nothing goes through a server.")
                    .font(.sans(13)).foregroundStyle(T.ink3)
            }
        }
    }
}

/// Pairs a real Mac from Profile.
struct LivePairSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var model = LivePairModel()

    var body: some View {
        NavigationStack {
            Page {
                LivePairForm(model: model)
                Button { Task { if await model.submit(store) { dismiss() } } } label: {
                    if model.busy { ProgressView().tint(T.onAccent) } else { Text("Pair this iPhone") }
                }
                .buttonStyle(.oasis(.primary))
                .disabled(!model.canSubmit)
                .environment(\.fullWidthButtons, true)
            }
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Cancel") { dismiss() } } center: { HeaderTitle(title: "Pair a Mac") } trailing: { HeaderSpacer() }
        }
        .presentationDetents([.large])
        .presentationBackground(T.canvas)
    }
}

/// Demo or live, under Devices in Profile. Live needs a paired Mac; picking it without one opens pairing.
struct DataSourceCard: View {
    @Environment(AppStore.self) private var store
    @State private var pairing = false

    var body: some View {
        Card {
            Row(icon: "database-check", title: "Data",
                detail: store.mode == .demo ? "Scripted demo. Nothing is sent to a Mac." : "Live from your paired Mac.") { EmptyView() }
            Segmented(options: [(DataMode.demo, "Demo"), (DataMode.live, "Live Mac")],
                      selection: Binding(get: { store.mode }, set: { choose($0) }))
                .padding(.horizontal, 12).padding(.bottom, 12)
        }
        .sheet(isPresented: $pairing) { LivePairSheet() }
    }

    private func choose(_ mode: DataMode) {
        guard mode != store.mode else { return }
        switch mode {
        case .demo: store.enterDemo()
        case .live:
            if store.ensureLive().hasPairedMachines { store.enterLive() } else { pairing = true }
        }
    }
}
