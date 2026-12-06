import UIKit

/// Demo recordings: a soft dot under every finger. Off unless launched with `-showTouches 1`.
enum TouchDots {
    private static var dots: [ObjectIdentifier: CALayer] = [:]

    static func installIfNeeded() {
        guard UserDefaults.standard.bool(forKey: "showTouches") else { return }
        let original = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.sendEvent(_:)))!
        let replacement = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.oasis_sendEvent(_:)))!
        method_exchangeImplementations(original, replacement)
    }

    static func track(_ event: UIEvent, in window: UIWindow) {
        guard event.type == .touches, let touches = event.allTouches else { return }
        for t in touches {
            let id = ObjectIdentifier(t)
            let p = t.location(in: window)
            switch t.phase {
            case .began, .moved, .stationary:
                let layer = dots[id] ?? {
                    let l = CALayer()
                    l.bounds = CGRect(x: 0, y: 0, width: 44, height: 44)
                    l.cornerRadius = 22
                    l.backgroundColor = UIColor(white: 0.25, alpha: 0.28).cgColor
                    l.borderColor = UIColor(white: 1, alpha: 0.7).cgColor
                    l.borderWidth = 2
                    l.zPosition = 10_000
                    window.layer.addSublayer(l)
                    dots[id] = l
                    return l
                }()
                CATransaction.begin(); CATransaction.setDisableActions(true)
                layer.position = p
                CATransaction.commit()
            case .ended, .cancelled:
                if let l = dots.removeValue(forKey: id) {
                    CATransaction.begin()
                    CATransaction.setAnimationDuration(0.35)
                    l.opacity = 0
                    CATransaction.setCompletionBlock { l.removeFromSuperlayer() }
                    CATransaction.commit()
                }
            default: break
            }
        }
    }
}

extension UIWindow {
    @objc func oasis_sendEvent(_ event: UIEvent) {
        TouchDots.track(event, in: self)
        oasis_sendEvent(event) // swizzled: calls the original
    }
}
