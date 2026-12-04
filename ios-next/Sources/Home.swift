import SwiftUI

/// The selected Mac's setup checks, at the top of Settings (hidden until a check is not green). Opens the Mac page.
struct MacSetupCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push

    var body: some View {
        let open = store.readiness.filter { $0.status != .ok }
        if !open.isEmpty {
            Button { push(.settings(.mac)) } label: {
                Card {
                    HStack(spacing: 12) {
                        StatusDot(color: open.contains { $0.status == .fail } ? T.danger : T.warning)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(open.count) \(open.count == 1 ? "item needs" : "items need") attention").font(.sans(16, .semibold)).foregroundStyle(T.ink)
                            Text(open.map(\.title).joined(separator: " · ")).font(.sans(13)).foregroundStyle(T.ink2).lineLimit(1)
                        }
                        Spacer()
                        Chevron()
                    }
                    .padding(.horizontal, 16).padding(.vertical, 14)
                }
            }
            .buttonStyle(.plain)
        }
    }
}
