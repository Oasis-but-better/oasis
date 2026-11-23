import SwiftUI
import UIKit
import ImageIO
import Photos
import PhotosUI
import UniformTypeIdentifiers

// MARK: - Model

/// A file attached to a message. It uploads to the Mac with `attachment.upload`; the message's `chat.send` and its
/// `user_message` event name it by id (docs/protocol.md). The id is a lowercase UUID, also the upload's id on the Mac.
struct Attachment: Identifiable {
    enum Kind: String { case photo, file }
    var id = UUID().uuidString.lowercased()
    var kind: Kind
    var name: String
    var size: String
    var mime = "application/octet-stream"
}

/// Where an upload stands. An id with no entry is done, or not started yet (waiting for the Mac).
enum UploadState: Equatable {
    case uploading(Double)
    case done
    case failed(String)
}

extension AppStore {
    func uploadState(_ id: String) -> UploadState { uploads[id] ?? .done }

    /// Starts uploading a picked file. Live with the Mac in reach: real chunks. Demo: a short pretend upload.
    /// Live with the Mac away: nothing now; the file uploads with the queued message.
    func beginUpload(_ a: Attachment, machine: String?) {
        if mode == .live {
            guard let machine else { return }
            live?.upload(a.id, machine: machine)
            return
        }
        uploads[a.id] = .uploading(0.3)
        Task {
            try? await Task.sleep(for: .seconds(1.2))
            uploads[a.id] = nil
        }
    }

    /// The user removed a chip before sending.
    func discardAttachment(_ id: String) {
        uploads[id] = nil
        AttachmentStash.discard(id)
    }
}

// MARK: - Local copies

/// What this iPhone keeps of an attachment: the bytes to upload (until the Mac has them), and the name and a small
/// thumbnail so a sent message can still show its chips. Another iPhone, or a cleared cache, shows a plain file chip.
enum AttachmentStash {
    private struct Meta: Codable { var name: String; var kind: String; var size: String; var mime: String }

    private static let thumbs = NSCache<NSString, UIImage>()

    private static func dir(_ base: FileManager.SearchPathDirectory, _ name: String) -> URL {
        let url = FileManager.default.urls(for: base, in: .userDomainMask)[0].appendingPathComponent(name, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private static var cacheDir: URL { dir(.cachesDirectory, "OasisAttachments") }
    private static var uploadDir: URL { dir(.applicationSupportDirectory, "OasisUploads") }

    /// The bytes to send. Present until the Mac has the file.
    static func uploadURL(_ id: String) -> URL { uploadDir.appendingPathComponent(id) }

    static func save(_ a: Attachment, payload: Data, thumbnail: Data?) throws {
        try payload.write(to: uploadURL(a.id), options: .atomic)
        if let data = try? JSONEncoder().encode(Meta(name: a.name, kind: a.kind.rawValue, size: a.size, mime: a.mime)) {
            try? data.write(to: cacheDir.appendingPathComponent("\(a.id).json"), options: .atomic)
        }
        if let thumbnail { try? thumbnail.write(to: cacheDir.appendingPathComponent("\(a.id).jpg"), options: .atomic) }
    }

    /// An attachment known by id: its saved name and kind, else a plain file chip.
    static func attachment(_ id: String) -> Attachment {
        if let data = try? Data(contentsOf: cacheDir.appendingPathComponent("\(id).json")), let m = try? JSONDecoder().decode(Meta.self, from: data) {
            return Attachment(id: id, kind: Attachment.Kind(rawValue: m.kind) ?? .file, name: m.name, size: m.size, mime: m.mime)
        }
        return Attachment(id: id, kind: .file, name: "Attachment", size: "")
    }

    static func thumbnail(_ id: String) -> UIImage? {
        if let hit = thumbs.object(forKey: id as NSString) { return hit }
        guard let data = try? Data(contentsOf: cacheDir.appendingPathComponent("\(id).jpg")), let image = UIImage(data: data) else { return nil }
        thumbs.setObject(image, forKey: id as NSString)
        return image
    }

    /// The Mac has the file: the upload copy goes, the chip stays.
    static func finishUpload(_ id: String) { try? FileManager.default.removeItem(at: uploadURL(id)) }

    static func discard(_ id: String) {
        finishUpload(id)
        try? FileManager.default.removeItem(at: cacheDir.appendingPathComponent("\(id).json"))
        try? FileManager.default.removeItem(at: cacheDir.appendingPathComponent("\(id).jpg"))
        thumbs.removeObject(forKey: id as NSString)
    }
}

// MARK: - Preparing a pick

struct AttachmentFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

enum AttachmentPrep {
    /// The Mac refuses more than this per file and more than `maxCount` per message.
    static let maxBytes = 20 * 1024 * 1024
    static let maxCount = 10
    /// Photos go up at most this many pixels on the long edge, as JPEG.
    static let maxEdge = 2000
    static let quality = 0.8

    static func sizeText(_ bytes: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file) }

    private static func jpeg(_ image: CGImage, quality: Double) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }

    private static func scaled(_ source: CGImageSource, longEdge: Int) -> CGImage? {
        let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let w = (props?[kCGImagePropertyPixelWidth] as? Int) ?? longEdge
        let h = (props?[kCGImagePropertyPixelHeight] as? Int) ?? longEdge
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,   // apply the EXIF orientation
            kCGImageSourceThumbnailMaxPixelSize: min(longEdge, max(w, h)),
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    /// Any image ImageIO reads (HEIC, PNG, JPEG, ...) becomes a JPEG at most 2000 px on the long edge, quality 0.8.
    /// Saves the upload copy and a thumbnail. Call off the main thread.
    static func photo(_ data: Data, name: String? = nil) throws -> Attachment {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), let image = scaled(source, longEdge: maxEdge),
              let body = jpeg(image, quality: quality) else { throw AttachmentFailure(message: "That photo could not be read.") }
        guard body.count <= maxBytes else { throw AttachmentFailure(message: "That photo is larger than 20 MB.") }
        var a = Attachment(kind: .photo, name: "", size: sizeText(body.count), mime: "image/jpeg")
        a.name = name ?? "photo-\(a.id.prefix(6)).jpg"
        let thumb = CGImageSourceCreateWithData(body as CFData, nil).flatMap { scaled($0, longEdge: 240) }.flatMap { jpeg($0, quality: 0.7) }
        try AttachmentStash.save(a, payload: body, thumbnail: thumb)
        return a
    }

    /// A file from the Files picker. Images are handled as photos. Call off the main thread.
    static func file(_ url: URL) throws -> Attachment {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey, .isDirectoryKey])
        let name = url.lastPathComponent
        if values.isDirectory == true { throw AttachmentFailure(message: "A folder cannot be attached: \(name).") }
        let bytes = values.fileSize ?? 0
        if bytes > maxBytes { throw AttachmentFailure(message: "\(name) is larger than 20 MB.") }
        let data = try Data(contentsOf: url)
        if values.contentType?.conforms(to: .image) == true,
           let photo = try? photo(data, name: url.deletingPathExtension().lastPathComponent + ".jpg") { return photo }
        let a = Attachment(kind: .file, name: name, size: sizeText(data.count), mime: values.contentType?.preferredMIMEType ?? "application/octet-stream")
        try AttachmentStash.save(a, payload: data, thumbnail: nil)
        return a
    }
}

// MARK: - Tile

struct AttachmentTile: View {
    @Environment(AppStore.self) private var store
    let attachment: Attachment
    /// Nil in a sent message, where the tile has no remove button.
    var onRemove: (() -> Void)? = nil
    var side: CGFloat = 64

    var body: some View {
        let state = store.uploadState(attachment.id)
        ZStack(alignment: .topTrailing) {
            Group {
                switch attachment.kind {
                case .photo:
                    if let image = AttachmentStash.thumbnail(attachment.id) {
                        Image(uiImage: image).resizable().scaledToFill()
                    } else {
                        LinearGradient(colors: [T.accentSoft, T.well], startPoint: .topLeading, endPoint: .bottomTrailing)
                            .overlay { Icon("media-image", size: 22, color: T.ink2) }
                    }
                case .file:
                    VStack(spacing: 4) {
                        Icon("page", size: 20, color: T.ink2)
                        Text(attachment.name).font(.mono(9)).foregroundStyle(T.ink2).lineLimit(1).padding(.horizontal, 4)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(T.well)
                }
            }
            .frame(width: side, height: side)
            .clipped()
            .overlay {
                switch state {
                case .uploading(let fraction):
                    ZStack {
                        T.canvas.opacity(0.55)
                        if fraction > 0 { ProgressView(value: fraction).progressViewStyle(.circular).controlSize(.small).tint(T.ink2) }
                        else { ProgressView().controlSize(.small).tint(T.ink2) }
                    }
                    .accessibilityLabel("Uploading")
                case .failed(let message):
                    ZStack { T.canvas.opacity(0.7); Icon("warning-triangle", size: 20, color: T.danger) }
                        .accessibilityLabel("Upload failed: \(message)")
                case .done:
                    EmptyView()
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))

            if let onRemove {
                Button(action: onRemove) {
                    Icon("xmark", size: 11, color: T.ink).frame(width: 20, height: 20).background(T.card, in: Circle())
                        .overlay(Circle().strokeBorder(T.hairline, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                .offset(x: 6, y: -6)
                .accessibilityLabel("Remove \(attachment.name)")
            }
        }
        .padding(.top, onRemove == nil ? 0 : 6).padding(.trailing, onRemove == nil ? 0 : 6)
        .accessibilityElement(children: .contain)
    }
}

// MARK: - Camera

struct CameraPicker: UIViewControllerRepresentable {
    var onImage: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let p = UIImagePickerController()
        p.sourceType = .camera
        p.delegate = context.coordinator
        return p
    }

    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.onImage(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }

    static var available: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }
}

// MARK: - Recent photos

struct RecentPhoto: Identifiable {
    let id: String
    let asset: PHAsset
    let image: UIImage
}

enum RecentPhotos {
    static var authorized: Bool {
        let s = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        return s == .authorized || s == .limited
    }

    static func requestAccess() async -> Bool {
        _ = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        return authorized
    }

    /// The newest `limit` photos with a small preview each.
    static func load(limit: Int = 12) async -> [RecentPhoto] {
        guard authorized else { return [] }
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = limit
        let result = PHAsset.fetchAssets(with: .image, options: options)
        var assets: [PHAsset] = []
        result.enumerateObjects { a, _, _ in assets.append(a) }
        var out: [RecentPhoto] = []
        for a in assets {
            if let image = await preview(a) { out.append(RecentPhoto(id: a.localIdentifier, asset: a, image: image)) }
        }
        return out
    }

    private static func preview(_ asset: PHAsset) async -> UIImage? {
        await withCheckedContinuation { k in
            let o = PHImageRequestOptions()
            o.deliveryMode = .highQualityFormat   // one callback
            o.resizeMode = .fast
            o.isNetworkAccessAllowed = true
            PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: 312, height: 312), contentMode: .aspectFill, options: o) { image, _ in
                k.resume(returning: image)
            }
        }
    }

    static func data(_ asset: PHAsset) async -> Data? {
        await withCheckedContinuation { k in
            let o = PHImageRequestOptions()
            o.isNetworkAccessAllowed = true
            o.deliveryMode = .highQualityFormat
            PHImageManager.default().requestImageDataAndOrientation(for: asset, options: o) { data, _, _, _ in k.resume(returning: data) }
        }
    }
}
