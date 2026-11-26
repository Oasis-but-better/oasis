import SwiftUI
import PhotosUI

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
    /// The Mac that receives attachments (its id). Nil: the picks stay on this iPhone, as in demo mode.
    var uploadTo: String? = nil
    /// Receives the attachments; the caller reads the text from its binding.
    var onSend: ([Attachment]) -> Void
    @ViewBuilder var leading: Leading
    @ViewBuilder var caption: Caption

    @FocusState private var focused: Bool
    /// The capsule and the card share one shape and their buttons, so focusing morphs one into the other.
    @Namespace private var morph
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var reduceMotionAnimation: Animation? { reduceMotion ? nil : .snappy(duration: 0.32) }
    @State private var wantsFocus = false
    @State private var showAdd = false
    @State private var showFiles = false
    @State private var showCamera = false
    /// What the Add sheet picked; it runs when the sheet has gone, because a second sheet cannot open over a closing one.
    @State private var pendingPick: AddSheet.Pick?
    @State private var attachments: [Attachment] = []
    @State private var voice = Dictation()
    /// Set when a menu inside the card opens; the menu takes focus, and the card must stay open under it.
    @State private var menuOpen = false

    private var expanded: Bool {
        focused || wantsFocus || !text.isEmpty || !attachments.isEmpty || voice.phase != .idle || voice.message != nil
    }

    var body: some View {
        Group {
            if expanded { card } else { capsule }
        }
        .smooth(expanded, .snappy(duration: 0.28))
        // Height follows the field: a new line, a pasted block, a send or a delete all resize on one curve.
        .smooth(text)
        .smooth(voice.phase == .idle)
        .smooth(voice.message)
        .smooth(attachments.count)
        .smooth(canSend)
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
        .background(alignment: .bottom) {
            LinearGradient(stops: [.init(color: T.canvas.opacity(0), location: 0), .init(color: T.canvas.opacity(expanded ? 0.55 : 1), location: expanded ? 0.7 : 0.3)],
                           startPoint: .top, endPoint: .bottom)
                .padding(.top, -28)
                .ignoresSafeArea(edges: .bottom)
                .allowsHitTesting(false)
        }
        .onAppear { if autoFocus { wantsFocus = true } }
        .onChange(of: focused) { _, now in
            guard !now else { menuOpen = false; return }
            if menuOpen { menuOpen = false; wantsFocus = true; return }
            withAnimation(reduceMotionAnimation) { wantsFocus = false }
            if text.isEmpty && attachments.isEmpty && voice.phase == .idle { onDismiss?() }
        }
        .sheet(isPresented: $showAdd, onDismiss: {
            guard let pick = pendingPick else { return }
            pendingPick = nil
            handle(pick)
        }) {
            AddSheet(remaining: AttachmentPrep.maxCount - attachments.count, onPick: { pick in
                pendingPick = pick
                showAdd = false
            }, onPhotos: { datas in
                showAdd = false
                addPhotos(datas)
            })
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): addFiles(urls)
            case .failure(let error): store.flash(error.localizedDescription, error: true)
            }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { image in
                guard let data = image.jpegData(compressionQuality: 0.95) else { return }
                addPhotos([data])
            }
            .ignoresSafeArea()
        }
    }

    // MARK: Shapes

    private var capsule: some View {
        HStack(spacing: 6) {
            addButton.matchedGeometryEffect(id: "add", in: morph)
            if pinLeading { leading }
            Button { withAnimation(reduceMotionAnimation) { wantsFocus = true } } label: {
                Text(placeholder)
                    .font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink3)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            micButton.matchedGeometryEffect(id: "mic", in: morph)
            sendButton.matchedGeometryEffect(id: "send", in: morph)
        }
        .padding(.horizontal, 9)
        .frame(height: 52)
        .glassEffect(.regular, in: Capsule())
        .matchedGeometryEffect(id: "shell", in: morph)
        .transition(.opacity)
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 6) {
            caption
                .simultaneousGesture(TapGesture().onEnded { menuOpen = true })
                .padding(.horizontal, 16).padding(.top, 12)
            if !attachments.isEmpty { attachmentStrip.transition(.opacity) }
            if voice.phase == .idle, let message = voice.message {
                Text(message)
                    .font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.danger)
                    .padding(.horizontal, 16).padding(.top, 10)
                    .accessibilityLabel(message)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
            ZStack(alignment: .topLeading) {
                if text.isEmpty && voice.phase != .idle {
                    Text(voice.interim.isEmpty ? voice.prompt : voice.interim)
                        .transition(.opacity)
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
                if voice.phase == .idle {
                    controlRow.transition(.opacity)
                } else {
                    recordingRow.transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .bottom)))
                }
            }
            .padding(.horizontal, 9)
            .padding(.bottom, 9)
        }
        // Same Liquid Glass as the capsule: the chat stays visible through the open card.
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 26, style: .continuous)
            .strokeBorder(voice.phase == .recording ? T.accent : T.hairline, lineWidth: voice.phase == .recording ? 1 : 0.5))
        .shadow(color: .black.opacity(0.06), radius: 12, y: 4)
        .matchedGeometryEffect(id: "shell", in: morph)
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
            addButton.matchedGeometryEffect(id: "add", in: morph)
            leading.simultaneousGesture(TapGesture().onEnded { menuOpen = true })
            Spacer()
            micButton.matchedGeometryEffect(id: "mic", in: morph)
            sendButton.matchedGeometryEffect(id: "send", in: morph)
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
                    AttachmentTile(attachment: a) {
                        attachments.removeAll { $0.id == a.id }
                        store.discardAttachment(a.id)
                    }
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
        Button { focused = false; voice.onLimit(deliver); voice.start(live: store.mode == .live ? store.live : nil) } label: {
            Icon("microphone", size: 19, color: T.ink2).frame(width: 34, height: 34)
        }
        .buttonStyle(.plain).accessibilityLabel("Dictate")
    }

    /// A message may be only attachments. Uploads must finish first, unless the Mac is out of
    /// reach, when attachments wait on this iPhone with the queued message.
    private var canSend: Bool {
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return (hasText || !attachments.isEmpty || sendsEmpty) && (store.macOffline || attachments.allSatisfy { store.uploadState($0.id) == .done })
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
        let transcript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !transcript.isEmpty else { return }
        text = text.isEmpty ? transcript : text + " " + transcript
        wantsFocus = true
        focused = true
    }

    private func handle(_ pick: AddSheet.Pick) {
        switch pick {
        case .camera:
            if CameraPicker.available { showCamera = true } else { store.flash("The camera is not available on this device", error: true) }
        case .files: showFiles = true
        case .mention: insert("@")
        case .command: insert("/")
        }
    }

    /// Photos from the library or the camera: resized and compressed off the main thread, then added.
    private func addPhotos(_ datas: [Data]) {
        for data in datas {
            Task {
                do { attach(try await Task.detached { try AttachmentPrep.photo(data) }.value) }
                catch { store.flash(error.localizedDescription, error: true) }
            }
        }
    }

    private func addFiles(_ urls: [URL]) {
        for url in urls {
            Task {
                do { attach(try await Task.detached { try AttachmentPrep.file(url) }.value) }
                catch { store.flash(error.localizedDescription, error: true) }
            }
        }
    }

    /// Uploads start as soon as a file is picked, so Send is quick. While the Mac is out of reach
    /// the file stays on this iPhone and uploads with the queued message.
    private func attach(_ a: Attachment) {
        guard attachments.count < AttachmentPrep.maxCount else {
            AttachmentStash.discard(a.id)
            store.flash("At most \(AttachmentPrep.maxCount) attachments per message")
            return
        }
        attachments.append(a)
        store.beginUpload(a, machine: uploadTo)
    }

    private func insert(_ token: String) {
        text += (text.isEmpty || text.hasSuffix(" ") ? "" : " ") + token
        wantsFocus = true
        focused = true
    }
}

// MARK: - Add sheet

/// Laid out like the Claude app's "Add context" sheet: a close button, the title and a Photos link; a strip of
/// recent photos; then Camera and Add files; then the composer tokens.
struct AddSheet: View {
    enum Pick { case camera, files, mention, command }
    /// How many more attachments this message takes.
    var remaining: Int
    var onPick: (Pick) -> Void
    /// Photos chosen from the library or the strip, as the original bytes.
    var onPhotos: ([Data]) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var chosen: [PhotosPickerItem] = []
    @State private var recents: [RecentPhoto] = []
    @State private var recentsAllowed = RecentPhotos.authorized

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ZStack {
                Text("Add context").font(.sans(17, .semibold)).foregroundStyle(T.ink)
                HStack {
                    CircleButton(icon: "xmark", label: "Close") { dismiss() }
                    Spacer()
                    PhotosPicker(selection: $chosen, maxSelectionCount: max(1, remaining), matching: .images) {
                        Text("Photos").font(.sans(16, .medium)).foregroundStyle(remaining > 0 ? T.accent : T.ink3)
                    }
                    .disabled(remaining <= 0)
                }
            }
            .frame(height: 44)
            recentStrip
            Card {
                row("Camera", icon: "camera", .camera)
                Hairline(inset: 52)
                row("Add files", icon: "page", .files)
            }
            Card {
                row("Mention a file or task", icon: "search", detail: "@", .mention)
                Hairline(inset: 52)
                row("Run a command", icon: "terminal", detail: "/", .command)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 18).padding(.top, 16)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
        .task { if recentsAllowed { recents = await RecentPhotos.load() } }
        .onChange(of: chosen) { _, items in
            guard !items.isEmpty else { return }
            Task {
                var out: [Data] = []
                for item in items { if let d = try? await item.loadTransferable(type: Data.self) { out.append(d) } }
                chosen = []
                onPhotos(out)
            }
        }
    }

    @ViewBuilder private var recentStrip: some View {
        if recentsAllowed {
            if !recents.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(recents) { photo in
                            Button {
                                guard remaining > 0 else { return }
                                Task { if let data = await RecentPhotos.data(photo.asset) { onPhotos([data]) } }
                            } label: {
                                Image(uiImage: photo.image).resizable().scaledToFill()
                                    .frame(width: 104, height: 104)
                                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Recent photo")
                        }
                    }
                }
                .scrollClipDisabled()
            }
        } else {
            Button {
                Task {
                    recentsAllowed = await RecentPhotos.requestAccess()
                    if recentsAllowed { recents = await RecentPhotos.load() }
                }
            } label: {
                HStack(spacing: 10) {
                    Icon("media-image", size: 20, color: T.ink2)
                    Text("Show recent photos").font(.sans(16)).foregroundStyle(T.ink)
                    Spacer()
                }
                .padding(.horizontal, 16).frame(height: 54)
                .background(T.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            .buttonStyle(.plain)
        }
    }

    private func row(_ title: String, icon: String, detail: String? = nil, _ pick: Pick) -> some View {
        Button { onPick(pick) } label: {
            HStack(spacing: 14) {
                Icon(icon, size: 20, color: T.ink2).frame(width: 22)
                Text(title).font(.sans(17)).foregroundStyle(T.ink)
                Spacer()
                if let detail { Text(detail).font(.mono(15)).foregroundStyle(T.ink3) }
            }
            .padding(.horizontal, 16).frame(minHeight: 54)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

extension Composer where Caption == EmptyView {
    /// A composer with no caption line.
    init(placeholder: String, text: Binding<String>, pinLeading: Bool = false, autoFocus: Bool = false,
         onDismiss: (() -> Void)? = nil, isMention: ((Substring) -> Bool)? = nil, uploadTo: String? = nil,
         onSend: @escaping ([Attachment]) -> Void, @ViewBuilder leading: () -> Leading) {
        self.init(placeholder: placeholder, text: text, pinLeading: pinLeading, autoFocus: autoFocus,
                  onDismiss: onDismiss, isMention: isMention, uploadTo: uploadTo, onSend: onSend, leading: leading, caption: { EmptyView() })
    }
}
