import SwiftUI
import UIKit

/// Attachment bytes from the Mac. `blob.read` answers in chunks as `blob` state frames (`<sha256>|<offset>`);
/// whole blobs are kept on disk by sha256 (content-addressed, so a copy never goes stale) and in memory as images.
@MainActor
final class BlobHub {
    private let cache = DiskCache()
    private let memory = NSCache<NSString, UIImage>()
    private var pending: [String: CheckedContinuation<JSON, Error>] = [:]
    private var inflight: [String: Task<Data, Error>] = [:]
    weak var store: AppStore?

    func image(_ sha: String, machine: String) async -> UIImage? {
        if let hit = memory.object(forKey: sha as NSString) { return hit }
        guard let data = try? await data(sha, machine: machine), let img = UIImage(data: data) else { return nil }
        memory.setObject(img, forKey: sha as NSString)
        return img
    }

    func data(_ sha: String, machine: String) async throws -> Data {
        #if DEBUG
        if let d = InboxFixtures.blobData(sha) { return d }
        #endif
        if let d = cache.loadBlob(sha) { return d }
        if let t = inflight[sha] { return try await t.value }
        let t = Task { @MainActor [weak self] () throws -> Data in
            guard let self else { throw CancellationError() }
            var out = Data()
            while true {
                let chunk = try await self.chunk(sha, offset: out.count, machine: machine)
                guard let b64 = chunk["data"]?.string, let part = Data(base64Encoded: b64) else { throw ConnectError.daemon("The Mac sent a broken image") }
                out.append(part)
                if chunk["eof"]?.bool == true || part.isEmpty { break }
            }
            self.cache.saveBlob(out, sha: sha)
            return out
        }
        inflight[sha] = t
        defer { inflight[sha] = nil }
        return try await t.value
    }

    private func chunk(_ sha: String, offset: Int, machine: String) async throws -> JSON {
        guard let live = store?.live else { throw ConnectError.daemon("Not connected to a Mac") }
        let key = "\(sha)|\(offset)"
        return try await withCheckedThrowingContinuation { cont in
            pending[key] = cont
            live.read("blob.read", .obj(["sha256": .string(sha), "offset": .number(Double(offset))]), machine: machine) { [weak self] err in
                self?.pending.removeValue(forKey: key)?.resume(throwing: ConnectError.daemon(err))
            }
        }
    }

    /// A `blob` state frame.
    func apply(chunk v: JSON, id: String) {
        pending.removeValue(forKey: id)?.resume(returning: v)
    }
}

/// An attachment image that loads from the Mac (or the disk cache) and fills the width it is given.
struct BlobImage: View {
    @Environment(AppStore.self) private var store
    let attachment: InboxAttachment
    let machine: String
    /// The widest the image may show. It never shows larger than its own size in points, nor taller than `maxHeight`.
    var maxWidth: CGFloat = 300
    var maxHeight: CGFloat = 360
    var onTap: (() -> Void)?
    @State private var image: UIImage?
    @State private var failed = false
    @State private var retry = 0

    private struct LoadKey: Equatable {
        let sha: String
        let live: Bool
        let retry: Int
    }

    /// The image's own size, one pixel per point. A placeholder size until it is known.
    private var natural: CGSize {
        if let w = attachment.width, let h = attachment.height, w > 0, h > 0 { return CGSize(width: w, height: h) }
        if let image { return image.size }
        return CGSize(width: 120, height: 90)
    }

    /// What the image shows at.
    static func fit(_ natural: CGSize, maxWidth: CGFloat, maxHeight: CGFloat) -> CGSize {
        let k = min(1, maxWidth / max(1, natural.width), maxHeight / max(1, natural.height))
        return CGSize(width: max(1, natural.width * k), height: max(1, natural.height * k))
    }

    var shownSize: CGSize { Self.fit(natural, maxWidth: maxWidth, maxHeight: maxHeight) }

    var body: some View {
        Button {
            if image != nil {
                onTap?()
            } else if failed {
                failed = false
                retry += 1
            }
        } label: {
            ZStack {
                T.well
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else if failed {
                    VStack(spacing: 4) {
                        Icon("page", size: 22, color: T.ink3)
                        Text("Could not load").font(.sans(12)).foregroundStyle(T.ink3)
                        Text("Tap to retry").font(.sans(11)).foregroundStyle(T.ink3)
                    }
                    .multilineTextAlignment(.center)
                    .padding(8)
                } else {
                    ProgressView().controlSize(.small)
                }
            }
            .frame(width: shownSize.width, height: shownSize.height)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(attachment.name)
        .accessibilityHint(failed ? "Retries loading the image" : "Opens the image full screen")
        .task(id: LoadKey(sha: attachment.sha256, live: store.link(of: machine) == .live, retry: retry)) {
            guard image == nil else { return }
            failed = false
            image = await store.blobs.image(attachment.sha256, machine: machine)
            failed = image == nil
        }
    }
}
