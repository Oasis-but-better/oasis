import SwiftUI
import UIKit
import CoreText
import ObjectiveC

// MARK: - Colour tokens (desktop warm-paper theme)

private func dyn(_ light: UInt32, _ dark: UInt32, alpha: CGFloat = 1) -> Color {
    func ui(_ hex: UInt32) -> UIColor {
        UIColor(red: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
                blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
    }
    return Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? ui(dark) : ui(light) })
}

enum T {
    static let canvas = dyn(0xF9F5E8, 0x17140E)
    static let card = dyn(0xFFFDF6, 0x211D16)
    static let well = dyn(0xEFEADA, 0x2B261D)
    static let ink = dyn(0x1C1B16, 0xEFE7CF)
    static let ink2 = dyn(0x6E6A5E, 0xA39C88)
    static let ink3 = dyn(0xA29D8E, 0x6F6958)
    static let hairline = dyn(0xDDD5C3, 0x3A3428)
    /// Marine in light mode, butter in dark mode.
    static let accent = dyn(0x1565C0, 0xFFF09E)
    static let onAccent = dyn(0xFFFFFF, 0x1C1B16)
    /// Switch fill: marine in both modes; butter glares as a large dark-mode fill.
    static let toggle = dyn(0x1565C0, 0x1565C0)
    static let accentSoft = dyn(0x1565C0, 0xFFF09E, alpha: 0.12)
    /// Code and other mono text: a cool blue ink on a faint blue chip, apart from the warm prose.
    static let codeInk = dyn(0x1F5A9E, 0xA9C8EE)
    static let codeBg = dyn(0x1565C0, 0x7FA8DC, alpha: 0.10)
    static let butter = dyn(0xFFF09E, 0x4A4220)
    static let success = dyn(0x2E7D32, 0x8FD19E)
    static let warning = dyn(0xB26A00, 0xF0B35A)
    static let danger = dyn(0xC0574B, 0xE89A8F)
    static let merged = dyn(0x6A4BC4, 0xB9A3FF)
}

// MARK: - System red override

extension UIColor {
    @objc fileprivate class var oasisDanger: UIColor { UIColor(T.danger) }

    /// Points `UIColor.systemRed` at the pastel danger token, so native menu rows with
    /// `role: .destructive` (which the system always draws in system red) match the theme.
    /// Stub-only: it swaps a UIKit class getter at launch.
    static func useThemedSystemRed() {
        guard let red = class_getClassMethod(UIColor.self, #selector(getter: UIColor.systemRed)),
              let ours = class_getClassMethod(UIColor.self, #selector(getter: UIColor.oasisDanger)) else { return }
        method_exchangeImplementations(red, ours)
    }
}

// MARK: - Type

enum Fonts {
    /// Registers the bundled faces once at launch.
    static func register() {
        for ext in ["ttf", "otf"] {
            for url in Bundle.main.urls(forResourcesWithExtension: ext, subdirectory: nil) ?? [] {
                CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
            }
        }
    }
}

extension Font {
    /// Plus Jakarta Sans, scaled with Dynamic Type.
    static func sans(_ size: CGFloat, _ weight: Font.Weight = .regular, relativeTo style: Font.TextStyle = .body) -> Font {
        let name: String
        switch weight {
        case .medium: name = "PlusJakartaSans-Medium"
        case .semibold: name = "PlusJakartaSans-SemiBold"
        case .bold, .heavy, .black: name = "PlusJakartaSans-Bold"
        default: name = "PlusJakartaSans-Regular"
        }
        return .custom(name, size: size, relativeTo: style)
    }

    /// DM Mono, for paths, commands, ids and numbers. Its letters are optically smaller than Plus Jakarta Sans at the
    /// same size, so it draws 8% larger; it scales with `.body` like the sans, so the two stay matched at every text size.
    static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .custom(weight == .regular ? "DMMono-Regular" : "DMMono-Medium", size: (size * 1.08).rounded(), relativeTo: .body)
    }

    /// The display serif. Used only for greetings, empty states and the wordmark.
    static func serif(_ size: CGFloat) -> Font {
        .custom("AnthropicSerifDisplay-Medium", size: size, relativeTo: .largeTitle)
    }
}

// MARK: - Icons

/// An Iconoir glyph from `Icons.xcassets`, grey by default.
struct Icon: View {
    let name: String
    var size: CGFloat = 20
    var color: Color = T.ink2

    init(_ name: String, size: CGFloat = 20, color: Color = T.ink2) {
        self.name = name; self.size = size; self.color = color
    }

    /// Names starting with `sf.` draw an SF Symbol (Apple hardware glyphs); others draw `i-<name>` from the catalog.
    var body: some View {
        Group {
            if name.hasPrefix("sf.") {
                Image(systemName: String(name.dropFirst(3)))
                    .font(.system(size: size * 0.82, weight: .light))
            } else {
                Image("i-\(name)").resizable().renderingMode(.template).scaledToFit()
            }
        }
        .frame(width: size, height: size)
        .foregroundStyle(color)
        .accessibilityHidden(true)
    }
}
