import Photos
import SwiftUI
import UIKit

/// What the "Add context" sheet asks its host to open once the sheet is gone.
enum AddContextAction { case library, camera, files }

/// The pane behind a composer's `+`: recent photos along the top, then Camera and Add files.
/// A tap on a recent photo adds it to the message at once (tap again to take it out); the other
/// rows close the pane and open the system picker. New groups of options go below the first card.
struct AddContextSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Binding var attachments: [PendingAttachment]
    var onAction: (AddContextAction) -> Void

    @State private var recent = RecentPhotos()
    @State private var height: CGFloat = 380
    @Environment(\.openURL) private var openURL

    private var cameraAvailable: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ZStack {
                Text("Add context").font(.sans(17, .semibold)).foregroundStyle(T.ink)
                HStack {
                    CircleButton(icon: "xmark", label: "Close") { dismiss() }
                    Spacer()
                    Button { pick(.library) } label: {
                        Text("Photos").font(.sans(16, .semibold)).foregroundStyle(T.accent)
                            .padding(.horizontal, 4).frame(height: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("All photos")
                }
            }
            .frame(height: 44)

            photoStrip

            Card {
                Button { pick(.camera) } label: {
                    Row(icon: "camera", title: "Camera", detail: cameraAvailable ? nil : "Not available on this device",
                        iconColor: cameraAvailable ? T.ink2 : T.ink3, titleColor: cameraAvailable ? T.ink : T.ink3)
                }
                .buttonStyle(.plain).disabled(!cameraAvailable)
                Hairline(inset: 52)
                Button { pick(.files) } label: { Row(icon: "page", title: "Add files") }
                    .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 18).padding(.top, 16).padding(.bottom, 12)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .frame(maxHeight: .infinity, alignment: .top)
        .presentationDetents([.height(height)])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
        .task { await recent.load() }
    }

    // MARK: Recent photos

    private var photoStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                libraryTile
                ForEach(recent.assets, id: \.localIdentifier) { asset in
                    PhotoTile(asset: asset, recent: recent, selected: isAdded(asset)) { toggle(asset) }
                }
            }
            .padding(.horizontal, 18)
        }
        .padding(.horizontal, -18)
        .frame(height: PhotoTile.size.height)
    }

    /// The first tile: the full library, or a way to grant access when there is none.
    private var libraryTile: some View {
        Button {
            if recent.denied, let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } else { pick(.library) }
        } label: {
            VStack(spacing: 8) {
                Icon("media-image", size: 24, color: T.ink2)
                Text(recent.denied ? "Allow access" : "All photos")
                    .font(.sans(13, .semibold)).foregroundStyle(T.ink2).multilineTextAlignment(.center)
            }
            .padding(8)
            .frame(width: PhotoTile.size.width, height: PhotoTile.size.height)
            .background(T.well, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(recent.denied ? "Allow photo access in Settings" : "All photos")
    }

    private func isAdded(_ asset: PHAsset) -> Bool { attachments.contains { $0.source == asset.localIdentifier } }

    private func toggle(_ asset: PHAsset) {
        if isAdded(asset) {
            Haptics.play(.selection)
            attachments.removeAll { $0.source == asset.localIdentifier }
            return
        }
        guard attachments.count < AppStore.maxAttachments else {
            Haptics.play(.warning)
            store.flash("At most \(AppStore.maxAttachments) attachments per message", error: true)
            return
        }
        Haptics.play(.selection)
        Task {
            guard let raw = await recent.data(for: asset) else {
                store.flash("Could not load photo", error: true)
                return
            }
            let (data, ext, thumb) = AttachmentMath.normalizeImage(raw)
            guard data.count <= AppStore.maxAttachmentBytes else {
                store.flash("Image is over 10 MB", error: true)
                return
            }
            guard !isAdded(asset), attachments.count < AppStore.maxAttachments else { return }
            attachments.append(PendingAttachment(name: "photo-\(attachments.count + 1).\(ext)", data: data, thumbnail: thumb, source: asset.localIdentifier))
        }
    }

    private func pick(_ action: AddContextAction) {
        Haptics.play(.tap)
        onAction(action)
        dismiss()
    }
}

/// One recent photo: tap adds it to the message; an added photo shows a check and an accent ring.
private struct PhotoTile: View {
    static let size = CGSize(width: 104, height: 132)
    let asset: PHAsset
    let recent: RecentPhotos
    let selected: Bool
    var onTap: () -> Void
    @Environment(\.displayScale) private var scale
    @State private var image: UIImage?

    var body: some View {
        Button(action: onTap) {
            ZStack(alignment: .topTrailing) {
                Group {
                    if let image { Image(uiImage: image).resizable().scaledToFill() } else { T.well }
                }
                .frame(width: Self.size.width, height: Self.size.height)
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(selected ? T.accent : T.hairline, lineWidth: selected ? 3 : 0.5))
                ZStack {
                    Circle().fill(selected ? T.accent : .black.opacity(0.25))
                    Circle().strokeBorder(.white, lineWidth: selected ? 0 : 1.5)
                    if selected { Icon("check", size: 14, color: T.onAccent) }
                }
                .frame(width: 24, height: 24)
                .padding(8)
            }
        }
        .buttonStyle(.plain)
        .animation(.snappy(duration: 0.15), value: selected)
        .accessibilityLabel(selected ? "Photo, added" : "Photo")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .task(id: asset.localIdentifier) { image = await recent.thumbnail(for: asset, size: Self.size, scale: scale) }
    }
}

/// The newest photos in the library, read after the owner allows access.
@MainActor
@Observable
final class RecentPhotos {
    static let limit = 30
    var assets: [PHAsset] = []
    var denied = false
    @ObservationIgnored private let manager = PHCachingImageManager()

    func load() async {
        var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if status == .notDetermined { status = await PHPhotoLibrary.requestAuthorization(for: .readWrite) }
        guard status == .authorized || status == .limited else { denied = true; return }
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = Self.limit
        let result = PHAsset.fetchAssets(with: .image, options: options)
        var list: [PHAsset] = []
        result.enumerateObjects { asset, _, _ in list.append(asset) }
        assets = list
    }

    func thumbnail(for asset: PHAsset, size: CGSize, scale: CGFloat) async -> UIImage? {
        let target = CGSize(width: size.width * scale, height: size.height * scale)
        let options = PHImageRequestOptions()
        options.deliveryMode = .opportunistic
        options.isNetworkAccessAllowed = true
        return await withCheckedContinuation { cont in
            var done = false
            manager.requestImage(for: asset, targetSize: target, contentMode: .aspectFill, options: options) { image, info in
                // Opportunistic delivery calls back twice: a quick degraded image, then the final one.
                let degraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
                guard !done, !degraded || image == nil else { return }
                done = true
                cont.resume(returning: image)
            }
        }
    }

    /// The original image bytes, fetched from iCloud when needed.
    func data(for asset: PHAsset) async -> Data? {
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = true
        options.deliveryMode = .highQualityFormat
        return await withCheckedContinuation { cont in
            manager.requestImageDataAndOrientation(for: asset, options: options) { data, _, _, _ in cont.resume(returning: data) }
        }
    }
}

/// The system camera in a full-screen cover; returns the photo taken, or nil on cancel.
struct CameraPicker: UIViewControllerRepresentable {
    var onDone: (UIImage?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(onDone: onDone) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let onDone: (UIImage?) -> Void
        init(onDone: @escaping (UIImage?) -> Void) { self.onDone = onDone }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            onDone(info[.originalImage] as? UIImage)
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { onDone(nil) }
    }
}

enum AttachmentMath {
    /// Keeps PNG/JPEG/GIF as-is; converts HEIC/other images to JPEG so the Mac and agent can always view them.
    static func normalizeImage(_ raw: Data) -> (Data, String, UIImage?) {
        let thumb = UIImage(data: raw)
        if raw.starts(with: [0x89, 0x50, 0x4E, 0x47]) { return (raw, "png", thumb) }
        if raw.starts(with: [0xFF, 0xD8, 0xFF]) { return (raw, "jpg", thumb) }
        if raw.starts(with: [0x47, 0x49, 0x46]) { return (raw, "gif", thumb) }
        if let jpeg = thumb?.jpegData(compressionQuality: 0.9) { return (jpeg, "jpg", thumb) }
        return (raw, "jpg", thumb)
    }
}
