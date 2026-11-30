import AVFoundation
import SwiftUI
import VisionKit

/// Scans the `oasis://connect` code that `oasis setup` and `oasis pair` print on the Mac.
struct QRScanSheet: View {
    /// Called once, with the Mac's name from the code.
    let onHost: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var allowed: Bool?
    @State private var wrongCode = false

    var body: some View {
        NavigationStack {
            Group {
                if !DataScannerViewController.isSupported {
                    notice("This device cannot scan codes. Type the Mac's name instead.")
                } else if allowed == true {
                    QRScanner { text in
                        if let url = URL(string: text), let host = PairedMachine.host(fromLink: url) { onHost(host); return true }
                        wrongCode = true
                        return false
                    }
                    .ignoresSafeArea()
                    .overlay(alignment: .bottom) {
                        Text(wrongCode ? "That is not an Oasis code. Run oasis pair on the Mac." : "Run oasis pair on the Mac and point at the code.")
                            .font(.sans(15)).foregroundStyle(T.ink)
                            .multilineTextAlignment(.center)
                            .padding(16)
                            .background(T.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .padding(16)
                    }
                } else if allowed == false {
                    VStack(spacing: 16) {
                        notice("Oasis needs the camera to scan the code.")
                        Button("Open Settings") { if let u = URL(string: UIApplication.openSettingsURLString) { openURL(u) } }
                            .buttonStyle(.oasis(.secondary))
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(T.canvas)
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Cancel") { dismiss() } } center: { HeaderTitle(title: "Scan QR code") } trailing: { HeaderSpacer() }
        }
        .presentationDetents([.large])
        .presentationBackground(T.canvas)
        .task { if DataScannerViewController.isSupported { allowed = await AVCaptureDevice.requestAccess(for: .video) } }
    }

    private func notice(_ text: String) -> some View {
        Text(text).font(.sans(16)).foregroundStyle(T.ink2).multilineTextAlignment(.center).padding(24)
    }
}

/// The camera view. `onCode` returns true when the code was used; scanning then stops.
private struct QRScanner: UIViewControllerRepresentable {
    let onCode: (String) -> Bool

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let c = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], isHighlightingEnabled: true)
        c.delegate = context.coordinator
        try? c.startScanning()
        return c
    }

    func updateUIViewController(_ c: DataScannerViewController, context: Context) {
        context.coordinator.onCode = onCode
        if !context.coordinator.done, !c.isScanning { try? c.startScanning() }
    }

    static func dismantleUIViewController(_ c: DataScannerViewController, coordinator: Coordinator) { c.stopScanning() }

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        var onCode: (String) -> Bool
        var done = false

        init(onCode: @escaping (String) -> Bool) { self.onCode = onCode }

        func dataScanner(_ scanner: DataScannerViewController, didAdd added: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let code) in added {
                guard !done, let text = code.payloadStringValue else { continue }
                if onCode(text) { done = true; scanner.stopScanning(); return }
            }
        }
    }
}
