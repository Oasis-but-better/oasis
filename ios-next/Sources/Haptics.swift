import UIKit

/// Taps and alerts, off when the owner turns Haptics off in Settings.
enum Haptics {
    static let key = "oasis.haptics"

    enum Kind { case selection, tap, success, warning, error }

    static var enabled: Bool { UserDefaults.standard.object(forKey: key) as? Bool ?? true }

    @MainActor static func play(_ kind: Kind) {
        guard enabled else { return }
        switch kind {
        case .selection: UISelectionFeedbackGenerator().selectionChanged()
        case .tap: UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case .success: UINotificationFeedbackGenerator().notificationOccurred(.success)
        case .warning: UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case .error: UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }
}
