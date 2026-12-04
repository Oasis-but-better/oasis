import SwiftUI

/// Connecting to a real daemon: the Mac's name on the tailnet. No code, no sign-in.
@MainActor
@Observable
final class LivePairModel {
    var host = UserDefaults.standard.string(forKey: "oasis.lastHost") ?? ""
    var busy = false
    var error: String?

    var canSubmit: Bool { !host.trimmingCharacters(in: .whitespaces).isEmpty && !busy }

    /// Connects, then switches the app to live data. True on success.
    func submit(_ store: AppStore, completeOnboarding: Bool = true) async -> Bool {
        busy = true
        error = nil
        defer { busy = false }
        do {
            _ = try await store.connect(name: host, completeOnboarding: completeOnboarding)
            UserDefaults.standard.set(PairedMachine.tailnetName(host), forKey: "oasis.lastHost")
            return true
        } catch {
            withAnimation { self.error = error.localizedDescription }
            return false
        }
    }
}

/// The Macs found nearby to pick from, the Mac-name field and the error line. The caller owns the Connect button.
struct LivePairForm: View {
    @Bindable var model: LivePairModel
    /// Connects to `model.host`; a scanned code calls it at once.
    var connect: () -> Void
    @Environment(AppStore.self) private var store
    @State private var browser = MacBrowser()
    @State private var scanning = false

    /// Found Macs this iPhone does not have yet.
    private var nearby: [NearbyMac] {
        let known = Set(store.machines.map(\.id))
        return browser.macs.filter { !known.contains($0.id) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Macs with Oasis nearby").font(.sans(13, .semibold)).foregroundStyle(T.ink3)
                Card {
                    if nearby.isEmpty {
                        switch browser.phase {
                        case .searching:
                            Row(icon: nil, title: "Looking on this network", detail: "A Mac on another network: scan its code or type its name") {
                                ProgressView().controlSize(.small)
                            }
                        case .searched:
                            Row(icon: nil, title: browser.macs.isEmpty ? "No Macs found on this network" : "No other Macs found",
                                detail: "Scan the Mac's code or type its name below") { EmptyView() }
                        case .denied:
                            Row(icon: nil, title: "Local network access is off",
                                detail: "Turn it on in Settings, Apps, Oasis, or scan the Mac's code") { EmptyView() }
                        }
                    }
                    ForEach(Array(nearby.enumerated()), id: \.element.id) { i, mac in
                        if i > 0 { Hairline(inset: 16) }
                        Button { model.host = mac.target } label: {
                            Row(icon: "sf.laptopcomputer", title: mac.name, detail: mac.label) {
                                if model.host == mac.target { Icon("check", size: 18, color: T.accent) }
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(model.host == mac.target ? .isSelected : [])
                    }
                }
            }
            Button { scanning = true } label: {
                HStack(spacing: 8) {
                    Icon("camera", size: 18)
                    Text("Scan QR code")
                }
            }
            .buttonStyle(.oasis(.secondary))
            .environment(\.fullWidthButtons, true)
            .disabled(model.busy)
            VStack(alignment: .leading, spacing: 8) {
                Text(nearby.isEmpty ? "Mac name" : "Or type a name").font(.sans(13, .semibold)).foregroundStyle(T.ink3)
                TextField("macbook-pro", text: $model.host)
                    .font(.mono(16)).foregroundStyle(T.ink)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .keyboardType(.asciiCapable) // has a space bar: "MacBook Pro" works too
                    .padding(.horizontal, 14).frame(minHeight: 50)
                    .background(T.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(model.error != nil ? T.danger : T.hairline, lineWidth: 0.5))
                    .onChange(of: model.host) { model.error = nil }
            }
            .onAppear { browser.start() }
            .onDisappear { browser.stop() }
            // One Mac found and nothing typed: pick it, so Connect is one tap.
            .onChange(of: nearby) { if model.host.isEmpty, nearby.count == 1, let m = nearby.first { model.host = m.target } }
            .sheet(isPresented: $scanning) {
                QRScanSheet { host in
                    scanning = false
                    model.host = host
                    connect()
                }
            }
            if let error = model.error {
                HStack(alignment: .top, spacing: 8) {
                    Icon("warning-triangle", size: 16, color: T.danger)
                    Text(error).font(.sans(13)).foregroundStyle(T.danger)
                }
            } else {
                Text("The Mac's name as Tailscale shows it, such as MacBook Pro or macbook-pro. `oasis pair` shows the QR code and the name. Tailscale must be on, with the same account, on both.")
                    .font(.sans(13)).foregroundStyle(T.ink3)
            }
        }
    }
}

/// Connects a real Mac from Profile.
struct LivePairSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var model = LivePairModel()

    var body: some View {
        NavigationStack {
            Page {
                LivePairForm(model: model, connect: connect)
                Button(action: connect) {
                    if model.busy { ProgressView().tint(T.onAccent) } else { Text("Connect") }
                }
                .buttonStyle(.oasis(.primary))
                .disabled(!model.canSubmit)
                .environment(\.fullWidthButtons, true)
            }
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Cancel") { dismiss() } } center: { HeaderTitle(title: "Connect a Mac") } trailing: { HeaderSpacer() }
        }
        .presentationDetents([.large])
        .presentationBackground(T.canvas)
    }

    private func connect() { Task { if await model.submit(store) { dismiss() } } }
}
