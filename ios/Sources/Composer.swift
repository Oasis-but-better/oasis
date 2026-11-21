import SwiftUI

/// The bottom composer, modelled on apps/ios ComposerView. Unfocused and empty, it is a
/// one-line Liquid Glass capsule; focus, a draft, an attachment or a dictation grows it into
/// a frosted card with a two-line field. `leading` holds pills such as the worker picker; it
/// shows only in the card unless `pinLeading` keeps it in the capsule too. `caption` sits
/// above the field in the card, for a line that says where the message goes.
struct Composer<Leading: View, Caption: View>: View {
    @Environment(AppStore.self) private var store
    let placeholder: String
    @Binding var text: String
    var pinLeading = false
    /// Opens focused, for a composer that replaces another control (Request changes).
    var autoFocus = false
    /// Called when the composer loses focus with nothing in it, so the caller can restore what it replaced.
    var onDismiss: (() -> Void)? = nil
    /// Words this returns true for render in the accent colour, such as an `@pebble` mention.
    var isMention: ((Substring) -> Bool)? = nil
    /// Allows Send with no text, when something else carries the message (line comments on a PR).
    var sendsEmpty = false
    /// Receives the attachments; the caller reads the text from its binding.
    var onSend: ([Attachment]) -> Void
    @ViewBuilder var leading: Leading
    @ViewBuilder var caption: Caption

    @FocusState private var focused: Bool
    @State private var wantsFocus = false
    @State private var showAdd = false
    @State private var attachments: [Attachment] = []
    @State private var voice = Dictation()
    /// Set when a menu inside the card opens; the menu takes focus, and the card must stay open under it.
    @State private var menuOpen = false

    private var expanded: Bool {
        focused || wantsFocus || !text.isEmpty || !attachments.isEmpty || voice.phase != .idle
    }

    var body: some View {
        Group {
            if expanded { card } else { capsule }
        }
        .animation(.snappy(duration: 0.28), value: expanded)
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
        .background(alignment: .bottom) {
            LinearGradient(stops: [.init(color: T.canvas.opacity(0), location: 0), .init(color: T.canvas, location: 0.3)],
                           startPoint: .top, endPoint: .bottom)
                .padding(.top, -28)
                .ignoresSafeArea(edges: .bottom)
                .allowsHitTesting(false)
        }
        .onAppear { if autoFocus { wantsFocus = true } }
        .onChange(of: focused) { _, now in
            guard !now else { menuOpen = false; return }
            if menuOpen { menuOpen = false; wantsFocus = true; return }
            wantsFocus = false
            if text.isEmpty && attachments.isEmpty && voice.phase == .idle { onDismiss?() }
        }
        .sheet(isPresented: $showAdd) {
            AddSheet { pick in
                showAdd = false
                handle(pick)
            }
        }
    }

    // MARK: Shapes

    private var capsule: some View {
        HStack(spacing: 6) {
            addButton
            if pinLeading { leading }
            Button { wantsFocus = true } label: {
                Text(placeholder)
                    .font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink3)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            micButton
            sendButton
        }
        .padding(.horizontal, 9)
        .frame(height: 52)
        .glassEffect(.regular, in: Capsule())
        .transition(.opacity)
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 6) {
            caption
                .simultaneousGesture(TapGesture().onEnded { menuOpen = true })
                .padding(.horizontal, 16).padding(.top, 12)
            if !attachments.isEmpty { attachmentStrip }
            ZStack(alignment: .topLeading) {
                if text.isEmpty && voice.phase != .idle {
                    Text(voice.interim.isEmpty ? voice.prompt : voice.interim)
                        .font(.sans(16, relativeTo: .body))
                        .italic(!voice.interim.isEmpty)
                        .foregroundStyle(T.ink3)
                        .allowsHitTesting(false)
                }
                if isMention != nil {
                    Text(styled).font(.sans(16, relativeTo: .body)).allowsHitTesting(false)
                }
                TextField(text: $text, prompt: Text(voice.phase == .idle ? placeholder : "").foregroundStyle(T.ink3), axis: .vertical) { EmptyView() }
                    .font(.sans(16, relativeTo: .body))
                    // With mentions, the field's own text stays transparent from the start (UIKit keeps the colour
                    // it had when editing began) and `styled` draws the visible copy underneath.
                    .foregroundStyle(isMention != nil ? T.ink.opacity(0.01) : T.ink)
                    .lineLimit(2...6)
                    .focused($focused)
                    .disabled(voice.phase != .idle)
                    .onAppear { if wantsFocus { focused = true } }
            }
            .frame(minHeight: 44, alignment: .topLeading)
            .padding(.horizontal, 16)
            .padding(.top, attachments.isEmpty && Caption.self == EmptyView.self ? 14 : 4)

            Group {
                if voice.phase == .idle { controlRow } else { recordingRow }
            }
            .padding(.horizontal, 9)
            .padding(.bottom, 9)
        }
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 26, style: .continuous)
            .strokeBorder(voice.phase == .recording ? T.accent : T.hairline, lineWidth: voice.phase == .recording ? 1 : 0.5))
        .shadow(color: .black.opacity(0.06), radius: 12, y: 4)
        .transition(.opacity)
    }

    /// The draft with mention words in the accent colour, drawn under a clear-text field so the caret and editing stay native.
    private var styled: AttributedString {
        var out = AttributedString()
        for (i, word) in text.split(separator: " ", omittingEmptySubsequences: false).enumerated() {
            if i > 0 { out += AttributedString(" ") }
            var piece = AttributedString(String(word))
            piece.swiftUI.foregroundColor = (isMention?(word) ?? false) ? T.accent : T.ink
            out += piece
        }
        return out
    }

    private var controlRow: some View {
        HStack(spacing: 6) {
            addButton
            leading.simultaneousGesture(TapGesture().onEnded { menuOpen = true })
            Spacer()
            micButton
            sendButton
        }
    }

    /// From apps/ios: a full-width waveform and the clock, then cancel and the accent stop.
    private var recordingRow: some View {
        HStack(spacing: 10) {
            // The waveform takes all free width; it shows the newest levels that fit, newest on the right.
            GeometryReader { g in
                let fit = min(voice.levels.count, Int((g.size.width + 3) / 6))
                HStack(spacing: 3) {
                    ForEach(voice.levels.indices.suffix(fit), id: \.self) { i in
                        let level = voice.levels[i]
                        Capsule().fill(level > 0.02 ? T.accent : T.ink3.opacity(0.4))
                            .frame(width: 3, height: 6 + level * 22)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
            }
            .frame(height: 34)
            .padding(.leading, 8)
            Text(voice.phase == .transcribing ? "Transcribing" : voice.clock)
                .font(.sans(14).monospacedDigit()).foregroundStyle(T.ink2)
                .fixedSize()
            Button { voice.cancel() } label: {
                Icon("xmark", size: 18, color: T.ink).frame(width: 34, height: 34).background(T.well, in: Circle())
            }
            .buttonStyle(.plain).accessibilityLabel("Cancel recording")
            Button { stopDictation() } label: {
                RoundedRectangle(cornerRadius: 3, style: .continuous).fill(T.onAccent).frame(width: 12, height: 12)
                    .frame(width: 34, height: 34).background(T.accent, in: Circle())
            }
            .buttonStyle(.plain).accessibilityLabel("Stop recording and transcribe")
            .disabled(voice.phase == .transcribing)
        }
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { a in
                    AttachmentTile(attachment: a) { attachments.removeAll { $0.id == a.id } }
                }
            }
            .padding(.horizontal, 12).padding(.top, 12)
        }
    }

    // MARK: Controls

    private var addButton: some View {
        Button { showAdd = true } label: {
            Icon("plus", size: 20, color: T.ink2).frame(width: 34, height: 34).background(T.well, in: Circle())
        }
        .buttonStyle(.plain).accessibilityLabel("Add to message")
    }

    private var micButton: some View {
        Button { focused = false; voice.onLimit(deliver); voice.start(onDevice: store.macOffline) } label: {
            Icon("microphone", size: 19, color: T.ink2).frame(width: 34, height: 34)
        }
        .buttonStyle(.plain).accessibilityLabel("Dictate")
    }

    /// A message may be only attachments. Uploads must finish first, unless the Mac is out of
    /// reach, when attachments wait on this iPhone with the queued message.
    private var canSend: Bool {
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return (hasText || !attachments.isEmpty || sendsEmpty) && (store.macOffline || attachments.allSatisfy(\.uploaded))
    }

    private var sendButton: some View {
        Button {
            onSend(attachments)
            attachments = []
            focused = false
        } label: {
            Icon("arrow-up", size: 18, color: canSend ? T.onAccent : T.ink3)
                .frame(width: 34, height: 34)
                .background(canSend ? T.accent : T.well, in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .accessibilityLabel("Send")
    }

    // MARK: Actions

    /// Dictation never sends: the transcript lands in the field for the user to edit.
    private func stopDictation() {
        voice.stop(deliver)
    }

    private func deliver(_ transcript: String) {
        text = text.isEmpty ? transcript : text + " " + transcript
        wantsFocus = true
        focused = true
    }

    private func handle(_ pick: AddSheet.Pick) {
        switch pick {
        case .camera: attach(Attachment(kind: .photo, name: "Camera photo", size: "2.1 MB"))
        case .photos: attach(Attachment(kind: .photo, name: "IMG_\(4210 + attachments.count).heic", size: "1.8 MB"))
        case .files: attach(Attachment(kind: .file, name: "crash-log.txt", size: "14 KB"))
        case .mention: insert("@")
        case .command: insert("/")
        }
    }

    /// Uploads start as soon as a file is picked, so Send is quick. While the Mac is out of reach
    /// the file stays on this iPhone and uploads with the queued message.
    private func attach(_ a: Attachment) {
        var a = a
        a.uploaded = store.macOffline
        attachments.append(a)
        guard !a.uploaded else { return }
        let id = a.id
        Task {
            try? await Task.sleep(for: .seconds(1.2))
            if let i = attachments.firstIndex(where: { $0.id == id }) { attachments[i].uploaded = true }
        }
    }

    private func insert(_ token: String) {
        text += (text.isEmpty || text.hasSuffix(" ") ? "" : " ") + token
        wantsFocus = true
        focused = true
    }
}

// MARK: - Dictation

/// A scripted stand-in for dictation. The iPhone streams 16 kHz audio to mac-mini, which sends it
/// to Groq Whisper (`whisper-large-v3-turbo`) through the key pool in the Oasis credential store,
/// with the workspace's repo, file and task names as the prompt hint. A draft of the latest 10 s
/// arrives about every 1.5 s; Stop sends the whole recording once for the final text. Recordings
/// stop at 2 minutes. While mac-mini is out of reach, Apple's on-device recognizer is used instead.
@MainActor @Observable
final class Dictation {
    enum Phase: Equatable {
        case idle, recording, transcribing
    }

    /// The hint is why `EventChips.swift` comes back spelled right.
    private static let script = "Also make the chips in EventChips.swift scroll sideways when a day has more than four events."
    static let limitTenths = 1200

    var phase: Phase = .idle
    var levels = Array(repeating: CGFloat(0), count: 64)
    var interim = ""
    var onDevice = false
    private var tenths = 0
    private var loop: Task<Void, Never>?
    private var finish: ((String) -> Void)?

    var clock: String { String(format: "%d:%02d", tenths / 600, (tenths / 10) % 60) }
    var prompt: String {
        phase == .transcribing ? "Transcribing…" : onDevice ? "Listening on this iPhone…" : "Listening…"
    }

    func start(onDevice: Bool) {
        guard phase == .idle else { return }
        self.onDevice = onDevice
        phase = .recording
        tenths = 0
        interim = ""
        let words = Self.script.split(separator: " ")
        loop = Task {
            while !Task.isCancelled && phase == .recording {
                try? await Task.sleep(for: .milliseconds(100))
                tenths += 1
                levels.removeFirst()
                levels.append(CGFloat.random(in: 0.1...1))
                // On-device results stream word by word; Groq drafts land in steps of about 1.5 s.
                let step = onDevice ? 3 : 15
                if tenths % step == 0 { interim = words.prefix(min(words.count, tenths / 3)).joined(separator: " ") }
                if tenths >= Self.limitTenths, let finish { stop(finish) }
            }
        }
    }

    func stop(_ deliver: @escaping (String) -> Void) {
        loop?.cancel()
        phase = .transcribing
        Task {
            try? await Task.sleep(for: .milliseconds(onDevice ? 200 : 700))
            guard phase == .transcribing else { return }
            reset()
            deliver(Self.script)
        }
    }

    /// Where an automatic stop at the time limit delivers its text.
    func onLimit(_ deliver: @escaping (String) -> Void) { finish = deliver }

    func cancel() {
        loop?.cancel()
        reset()
    }

    private func reset() {
        phase = .idle
        interim = ""
        levels = Array(repeating: 0, count: 12)
    }
}

// MARK: - Attachments

/// A file attached to a message. It uploads to mac-mini, is stored with the session, and the
/// agent reads it from there; the message's session event references it by id.
struct Attachment: Identifiable {
    enum Kind { case photo, file }
    let id = UUID()
    var kind: Kind
    var name: String
    var size: String
    var uploaded = true
}

struct AttachmentTile: View {
    let attachment: Attachment
    /// Nil in a sent message, where the tile has no remove button.
    var onRemove: (() -> Void)? = nil

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Group {
                switch attachment.kind {
                case .photo:
                    LinearGradient(colors: [T.accentSoft, T.well], startPoint: .topLeading, endPoint: .bottomTrailing)
                        .overlay { Icon("media-image", size: 22, color: T.ink2) }
                case .file:
                    VStack(spacing: 4) {
                        Icon("page", size: 20, color: T.ink2)
                        Text(attachment.name).font(.mono(9)).foregroundStyle(T.ink2).lineLimit(1).padding(.horizontal, 4)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(T.well)
                }
            }
            .frame(width: 64, height: 64)
            .overlay {
                if !attachment.uploaded {
                    ZStack { T.canvas.opacity(0.55); ProgressView().controlSize(.small).tint(T.ink2) }
                        .accessibilityLabel("Uploading to mac-mini")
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
    }
}

// MARK: - Add sheet

/// From apps/ios ComposerAddSheet: Camera, Photos and Files tiles, then token rows.
struct AddSheet: View {
    enum Pick { case camera, photos, files, mention, command }
    var onPick: (Pick) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ZStack {
                Text("Add to message").font(.sans(17, .semibold)).foregroundStyle(T.ink)
                HStack { CircleButton(icon: "xmark", label: "Close") { dismiss() }; Spacer() }
            }
            .frame(height: 44)
            HStack(spacing: 10) {
                tile("Camera", "camera", .camera)
                tile("Photos", "media-image", .photos)
                tile("Files", "page", .files)
            }
            Card {
                row("Mention a file or task", detail: "@", .mention)
                Hairline(inset: 16)
                row("Run a command", detail: "/", .command)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 18).padding(.top, 16)
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }

    private func tile(_ label: String, _ icon: String, _ pick: Pick) -> some View {
        Button { onPick(pick) } label: {
            VStack(spacing: 8) {
                Icon(icon, size: 24, color: T.ink)
                Text(label).font(.sans(14)).foregroundStyle(T.ink)
            }
            .frame(maxWidth: .infinity).frame(height: 84)
            .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
    }

    private func row(_ title: String, detail: String? = nil, _ pick: Pick) -> some View {
        Button { onPick(pick) } label: {
            HStack {
                Text(title).font(.sans(16)).foregroundStyle(T.ink)
                Spacer()
                if let detail { Text(detail).font(.sans(15)).foregroundStyle(T.ink2) }
            }
            .padding(.horizontal, 16).padding(.vertical, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

extension Composer where Caption == EmptyView {
    /// A composer with no caption line.
    init(placeholder: String, text: Binding<String>, pinLeading: Bool = false, autoFocus: Bool = false,
         onDismiss: (() -> Void)? = nil, isMention: ((Substring) -> Bool)? = nil,
         onSend: @escaping ([Attachment]) -> Void, @ViewBuilder leading: () -> Leading) {
        self.init(placeholder: placeholder, text: text, pinLeading: pinLeading, autoFocus: autoFocus,
                  onDismiss: onDismiss, isMention: isMention, onSend: onSend, leading: leading, caption: { EmptyView() })
    }
}
