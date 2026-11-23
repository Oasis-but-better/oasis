import SwiftUI

/// The PR evidence block: screenshots, recordings and check output the worker
/// attached, plus which done-when criterion each piece proves. Review starts here.
struct EvidenceSection: View {
    @Environment(AppStore.self) private var store
    let pr: PullRequest
    /// The description already shows the screenshots inline: list only what it does not (recordings, the check).
    var photosInline = false
    @State private var viewing: Evidence?

    private var shots: [Evidence] { pr.evidence.filter { if case .screenshot = $0.kind { true } else { false } } }
    private var photos: [Evidence] { photosInline ? [] : pr.evidence.filter { if case .photo = $0.kind { true } else { false } } }
    private var recordings: [Evidence] { pr.evidence.filter { if case .recording = $0.kind { true } else { false } } }
    private var logs: [Evidence] { pr.evidence.filter { if case .log = $0.kind { true } else { false } } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionLabel(text: pr.evidence.isEmpty ? "Evidence" : "Evidence · \(pr.evidence.count)")
                .padding(.bottom, 14) // SectionLabel pulls up by 14 to suit Page spacing; this stack spaces by 12.

            if pr.evidence.isEmpty {
                missing
            } else {
                if !shots.isEmpty {
                    HStack(alignment: .top, spacing: 12) {
                        ForEach(shots) { e in
                            Button { viewing = e } label: { ShotTile(evidence: e) }.buttonStyle(.plain)
                        }
                    }
                }
                if !photos.isEmpty {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], alignment: .leading, spacing: 14) {
                        ForEach(photos) { e in
                            Button { viewing = e } label: { PhotoTile(evidence: e) }.buttonStyle(.plain)
                        }
                    }
                }
                ForEach(recordings) { e in
                    Button { viewing = e } label: { RecordingCard(evidence: e) }.buttonStyle(.plain)
                }
                ForEach(logs) { e in LogCard(evidence: e) }
                if !pr.proofs.isEmpty { proofs }
            }
        }
        .sheet(item: $viewing) { EvidenceViewer(items: photos + shots + recordings, start: $0.id) }
    }

    private var missing: some View {
        Card(padding: 16) {
            HStack(alignment: .top, spacing: 12) {
                Icon("eye", size: 20, color: pr.touchesUI ? T.warning : T.ink3)
                VStack(alignment: .leading, spacing: 4) {
                    Text("No evidence attached").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                    Text(pr.touchesUI ? "This PR changes UI. Ask for screenshots or a recording before you merge." : "Only the checks below back this PR.")
                        .font(.sans(14)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
                    if pr.touchesUI && pr.state == .open {
                        Button("Ask for evidence") {
                            store.requestChanges(pr.id, note: "Add screenshots of the changed screens (light and dark) to .oasis-pr/ and embed them in .oasis-pr/body.md. Do not change code.")
                        }
                            .buttonStyle(.oasis(.secondary, compact: true))
                            .padding(.top, 6)
                    }
                }
            }
        }
    }

    private var proofs: some View {
        Card {
            ForEach(Array(pr.proofs.enumerated()), id: \.element.id) { i, p in
                if i > 0 { Hairline(inset: 50) }
                HStack(alignment: .top, spacing: 14) {
                    Icon(p.met ? "check-circle" : "circle", size: 20, color: p.met ? T.success : T.warning)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(p.criterion).font(.sans(15)).foregroundStyle(T.ink)
                        Text(p.proof).font(.mono(11.5)).foregroundStyle(p.met ? T.ink2 : T.warning)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 16).padding(.vertical, 13)
            }
        }
    }
}

// MARK: - Tiles

private struct ShotTile: View {
    let evidence: Evidence
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if case .screenshot(let screen) = evidence.kind {
                MockScreenView(screen: screen)
                    .aspectRatio(1.0, contentMode: .fit)
            }
            HStack(spacing: 6) {
                StatusDot(color: tone)
                Text(evidence.title).font(.sans(14, .semibold)).foregroundStyle(T.ink)
            }
            Text(evidence.caption).font(.sans(12.5)).foregroundStyle(T.ink2).lineLimit(2).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var tone: Color {
        if case .screenshot(let s) = evidence.kind { return s.good ? T.success : T.danger }
        return T.ink3
    }
}

/// A worker's real screenshot: the image at its own aspect, the caption from the PR description under it.
struct PhotoTile: View {
    let evidence: Evidence
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if case .photo(let data) = evidence.kind, let img = UIImage(data: data) {
                Image(uiImage: img).resizable().scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
            }
            Text(evidence.title).font(.sans(13.5, .semibold)).foregroundStyle(T.ink).lineLimit(3).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Screenshot: \(evidence.title)")
    }
}

private struct RecordingCard: View {
    let evidence: Evidence
    var body: some View {
        Card(padding: 12) {
            HStack(spacing: 14) {
                if case .recording(let screen, _) = evidence.kind {
                    MockScreenView(screen: screen, compact: true)
                        .frame(width: 74, height: 96)
                        .overlay { PlayBadge(size: 32) }
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(evidence.title).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                    Text(evidence.caption).font(.sans(13)).foregroundStyle(T.ink2).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 6) {
                        Icon("play", size: 12, color: T.ink3)
                        Text("Recording · \(duration)").font(.mono(11.5)).foregroundStyle(T.ink3)
                    }
                    .padding(.top, 2)
                }
                Spacer(minLength: 0)
                Chevron()
            }
        }
    }

    private var duration: String {
        if case .recording(_, let s) = evidence.kind { return String(format: "0:%02d", s) }
        return ""
    }
}

private struct LogCard: View {
    let evidence: Evidence
    @State private var full = false
    /// Real check output runs to hundreds of lines: show the tail, where the verdict is, until asked.
    private static let tail = 12
    var body: some View {
        if case .log(let command, let output, let passed) = evidence.kind {
            Card(padding: 14) {
                HStack(spacing: 10) {
                    Icon("terminal", size: 18, color: T.ink2)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(evidence.title).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                        Text(evidence.caption).font(.sans(12.5)).foregroundStyle(T.ink2)
                    }
                    Spacer()
                    Tag(text: passed ? "Passed" : "Failed", color: passed ? T.success : T.danger)
                }
                let lines = output.split(separator: "\n", omittingEmptySubsequences: false)
                let long = lines.count > Self.tail
                let shown = full || !long ? output : "…\n" + lines.suffix(Self.tail).joined(separator: "\n")
                CodeBlock(text: "$ \(command)\n\(shown)", isError: !passed, copyable: true, copyText: "$ \(command)\n\(output)")
                    .padding(.top, 12)
                if long {
                    Button(full ? "Show less" : "Show full log (\(lines.count) lines)") { withAnimation(.snappy) { full.toggle() } }
                        .font(.sans(14, .semibold)).foregroundStyle(T.accent)
                        .padding(.top, 10)
                }
            }
        }
    }
}

private struct PlayBadge: View {
    var size: CGFloat
    var body: some View {
        Icon("play", size: size * 0.42, color: T.ink)
            .frame(width: size, height: size)
            .glass(size / 2)
    }
}

// MARK: - Mock capture

/// Draws a captured screen as a simplified phone layout; the marked row shows what the proof is about.
struct MockScreenView: View {
    let screen: MockScreen
    var compact = false

    var body: some View {
        let pad: CGFloat = compact ? 6 : 10
        VStack(alignment: .leading, spacing: compact ? 3 : 6) {
            Capsule().fill(T.ink.opacity(0.85)).frame(width: compact ? 18 : 30, height: compact ? 4 : 6)
                .frame(maxWidth: .infinity).padding(.bottom, compact ? 2 : 4)
            Text(screen.title).font(.sans(compact ? 7 : 11, .bold)).foregroundStyle(T.ink).lineLimit(1)
            ForEach(Array(screen.rows.enumerated()), id: \.offset) { i, row in
                let marked = screen.mark == i
                let tint = screen.good ? T.success : T.danger
                Text(row)
                    .font(.sans(compact ? 5.5 : 9, marked ? .semibold : .regular))
                    .foregroundStyle(marked ? tint : T.ink2)
                    .lineLimit(1).minimumScaleFactor(0.7)
                    .padding(.horizontal, compact ? 4 : 7).frame(maxWidth: .infinity, minHeight: compact ? 11 : 20, alignment: .leading)
                    .background(marked ? tint.opacity(0.14) : T.card, in: RoundedRectangle(cornerRadius: compact ? 3 : 6, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: compact ? 3 : 6, style: .continuous).strokeBorder(marked ? tint.opacity(0.5) : T.hairline, lineWidth: 0.5))
            }
            Spacer(minLength: 0)
        }
        .padding(pad)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(T.canvas, in: RoundedRectangle(cornerRadius: compact ? 10 : 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: compact ? 10 : 16, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
    }
}

// MARK: - Viewer

/// Full-screen pager over every visual evidence item on the PR; swipe to move between them.
private struct EvidenceViewer: View {
    let items: [Evidence]
    @State var start: UUID
    @Environment(\.dismiss) private var dismiss

    private var index: Int { items.firstIndex { $0.id == start } ?? 0 }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("\(index + 1) of \(items.count)").font(.mono(12)).foregroundStyle(T.ink3)
                Spacer()
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            }
            .padding(.horizontal, 22).padding(.top, 18)

            TabView(selection: $start) {
                ForEach(items) { e in
                    EvidencePage(evidence: e).tag(e.id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))

            if items.count > 1 {
                HStack(spacing: 6) {
                    ForEach(items) { e in
                        Capsule().fill(e.id == start ? T.ink : T.ink3.opacity(0.5))
                            .frame(width: e.id == start ? 18 : 6, height: 6)
                    }
                }
                .animation(.snappy, value: start)
                .padding(.bottom, 12)
            }
        }
        .background(T.canvas)
        .presentationBackground(T.canvas)
        .presentationDragIndicator(.visible)
    }
}

private struct EvidencePage: View {
    let evidence: Evidence
    private var isPhoto: Bool { if case .photo = evidence.kind { true } else { false } }
    @State private var playing = false
    @State private var progress: CGFloat = 0

    var body: some View {
        VStack(spacing: 18) {
            Spacer(minLength: 0)
            screen
                .aspectRatio(isPhoto ? nil : 0.95, contentMode: .fit)
                .frame(maxWidth: isPhoto ? .infinity : 300)
                .overlay {
                    if case .recording = evidence.kind, !playing {
                        Button { play() } label: { PlayBadge(size: 60) }.buttonStyle(.plain)
                    }
                }
            if case .recording(_, let seconds) = evidence.kind {
                VStack(spacing: 6) {
                    GeometryReader { g in
                        ZStack(alignment: .leading) {
                            Capsule().fill(T.well)
                            Capsule().fill(T.accent).frame(width: g.size.width * progress)
                        }
                    }
                    .frame(height: 4)
                    HStack {
                        Text(String(format: "0:%02d", Int(CGFloat(seconds) * progress))).font(.mono(11)).foregroundStyle(T.ink3)
                        Spacer()
                        Text(String(format: "0:%02d", seconds)).font(.mono(11)).foregroundStyle(T.ink3)
                    }
                }
                .frame(maxWidth: 300)
            }
            VStack(spacing: 6) {
                Text(evidence.title).font(.sans(18, .semibold)).foregroundStyle(T.ink)
                Text(evidence.caption).font(.sans(14)).foregroundStyle(T.ink2).multilineTextAlignment(.center)
                Text(isPhoto ? "From the PR description" : "Captured by the worker").font(.mono(11)).foregroundStyle(T.ink3).padding(.top, 2)
            }
            .padding(.horizontal, 24)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 22)
    }

    @ViewBuilder private var screen: some View {
        switch evidence.kind {
        case .screenshot(let s), .recording(let s, _): MockScreenView(screen: s)
        case .photo(let data): if let img = UIImage(data: data) { Image(uiImage: img).resizable().scaledToFit() }
        case .log: EmptyView()
        }
    }

    private func play() {
        guard case .recording(_, let seconds) = evidence.kind else { return }
        playing = true
        progress = 0
        withAnimation(.linear(duration: Double(seconds) / 3)) { progress = 1 } completion: { playing = false }
    }
}
