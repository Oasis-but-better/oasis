import SwiftUI
import UIKit

/// What the viewer shows: the images and pages of a thread, opened at one of them.
struct ViewerItem: Identifiable {
    let id = UUID()
    var images: [InboxAttachment]
    var index: Int
    var machine: String
}

/// Full-screen images: pinch and double-tap zoom, swipe sideways between a reply's images, swipe down to close.
struct ImageViewer: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: ViewerItem
    @State private var index: Int
    @State private var dragY: CGFloat = 0
    @State private var images: [String: UIImage] = [:]

    init(item: ViewerItem) {
        self.item = item
        _index = State(initialValue: min(max(0, item.index), max(0, item.images.count - 1)))
    }

    var body: some View {
        ZStack {
            Color.black.opacity(1 - min(0.7, Double(abs(dragY)) / 400)).ignoresSafeArea()
            TabView(selection: $index) {
                ForEach(Array(item.images.enumerated()), id: \.offset) { i, a in
                    page(a).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()
            .offset(y: dragY)
        }
        .overlay(alignment: .top) {
            HStack(spacing: 8) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
                Spacer(minLength: 0)
                if item.images.indices.contains(index) {
                    VStack(alignment: .trailing, spacing: 1) {
                        Text(item.images[index].name).font(.sans(14, .semibold)).foregroundStyle(.white).lineLimit(1).truncationMode(.middle)
                        if item.images.count > 1 { Text("\(index + 1) of \(item.images.count)").font(.mono(11)).foregroundStyle(.white.opacity(0.7)) }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 6)
            .opacity(1 - min(1, Double(abs(dragY)) / 120))
        }
        .preferredColorScheme(.dark)
        .presentationBackground(.clear)
        .accessibilityAction(.escape) { dismiss() }
    }

    @ViewBuilder private func page(_ a: InboxAttachment) -> some View {
        if a.isPage {
            PageSlide(attachment: a, machine: item.machine).padding(.top, 60).padding(.bottom, 20)
        } else {
            imagePage(a)
        }
    }

    @ViewBuilder private func imagePage(_ a: InboxAttachment) -> some View {
        Group {
            if let img = images[a.sha256] {
                ZoomableImage(image: img, onDrag: { dragY = $0 }, onEnd: { dy, vy in
                    if dy > 120 || vy > 900 { dismiss() } else { withAnimation(.snappy) { dragY = 0 } }
                })
                .accessibilityLabel(a.name)
            } else {
                ProgressView().tint(.white)
            }
        }
        .task(id: a.sha256) {
            if let img = await store.blobs.image(a.sha256, machine: item.machine) { images[a.sha256] = img }
        }
    }
}

/// A `UIScrollView` zoom surface. A vertical swipe at 1x reports its travel so the viewer can close.
struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    var onDrag: (CGFloat) -> Void
    var onEnd: (CGFloat, CGFloat) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> ZoomScroll {
        let s = ZoomScroll()
        s.delegate = context.coordinator
        s.maximumZoomScale = 4
        s.showsHorizontalScrollIndicator = false
        s.showsVerticalScrollIndicator = false
        s.alwaysBounceVertical = false
        s.alwaysBounceHorizontal = false
        s.contentInsetAdjustmentBehavior = .never
        let dbl = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTap(_:)))
        dbl.numberOfTapsRequired = 2
        s.addGestureRecognizer(dbl)
        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.pan(_:)))
        pan.delegate = context.coordinator
        s.addGestureRecognizer(pan)
        s.imageView.image = image
        return s
    }

    func updateUIView(_ s: ZoomScroll, context: Context) {
        context.coordinator.parent = self
        if s.imageView.image !== image { s.imageView.image = image; s.setNeedsLayout() }
    }

    final class ZoomScroll: UIScrollView {
        let imageView = UIImageView()
        private var laidOut: CGSize = .zero

        override init(frame: CGRect) {
            super.init(frame: frame)
            imageView.contentMode = .scaleAspectFit
            imageView.isUserInteractionEnabled = true
            addSubview(imageView)
        }
        required init?(coder: NSCoder) { fatalError() }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard bounds.size != laidOut, bounds.width > 0, zoomScale == 1 else { return }
            laidOut = bounds.size
            guard let img = imageView.image, img.size.width > 0, img.size.height > 0 else { return }
            let k = min(bounds.width / img.size.width, (bounds.height - Self.topClear) / img.size.height)
            imageView.frame = CGRect(origin: .zero, size: CGSize(width: img.size.width * k, height: img.size.height * k))
            contentSize = imageView.frame.size
            center()
        }

        /// Room kept at the top for the close button while the image is not zoomed.
        static let topClear: CGFloat = 96

        func center() {
            let ox = max(0, (bounds.width - contentSize.width) / 2)
            let spare = max(0, bounds.height - Self.topClear - contentSize.height) / 2
            let top = contentSize.height + Self.topClear >= bounds.height ? max(0, (bounds.height - contentSize.height) / 2) : Self.topClear + spare
            contentInset = UIEdgeInsets(top: top, left: ox, bottom: spare, right: ox)
        }
    }

    final class Coordinator: NSObject, UIScrollViewDelegate, UIGestureRecognizerDelegate {
        var parent: ZoomableImage
        init(_ p: ZoomableImage) { parent = p }

        func viewForZooming(in s: UIScrollView) -> UIView? { (s as? ZoomScroll)?.imageView }
        func scrollViewDidZoom(_ s: UIScrollView) { (s as? ZoomScroll)?.center() }

        @objc func doubleTap(_ g: UITapGestureRecognizer) {
            guard let s = g.view as? ZoomScroll else { return }
            if s.zoomScale > 1.01 { s.setZoomScale(1, animated: true); return }
            let p = g.location(in: s.imageView)
            let scale: CGFloat = 2.5
            let w = s.bounds.width / scale, h = s.bounds.height / scale
            s.zoom(to: CGRect(x: p.x - w / 2, y: p.y - h / 2, width: w, height: h), animated: true)
        }

        @objc func pan(_ g: UIPanGestureRecognizer) {
            let dy = g.translation(in: g.view).y
            switch g.state {
            case .changed: parent.onDrag(max(0, dy))
            case .ended, .cancelled: parent.onEnd(dy, g.velocity(in: g.view).y)
            default: break
            }
        }

        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard let pan = g as? UIPanGestureRecognizer, let s = pan.view as? UIScrollView else { return true }
            let v = pan.velocity(in: s)
            return s.zoomScale <= 1.01 && v.y > 0 && abs(v.y) > abs(v.x) * 1.2
        }

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { false }
    }
}

/// An HTML page in the viewer: scrolls and pinch-zooms like an image. Close with the button.
private struct PageSlide: View {
    @Environment(AppStore.self) private var store
    let attachment: InboxAttachment
    let machine: String
    @State private var html: String?

    var body: some View {
        Group {
            if let html {
                HTMLPageView(html: html, interactive: true)
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                    .padding(.horizontal, 8)
                    .accessibilityLabel(attachment.name)
            } else {
                ProgressView().tint(.white)
            }
        }
        .task(id: attachment.sha256) {
            if let d = try? await store.blobs.data(attachment.sha256, machine: machine) { html = String(decoding: d, as: UTF8.self) }
        }
    }
}
