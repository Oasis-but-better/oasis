import SwiftUI

// MARK: - Keep awake and readiness (Mac page)

/// Whether the Mac may idle-sleep (daemon `keep_awake`). The display may still sleep, and a closed lid still sleeps the Mac.
enum KeepAwakeMode: String {
    case off, always, timed

    /// `while_working` is an old setting the daemon reads as always.
    init(wire: String?) { self = wire.flatMap(KeepAwakeMode.init(rawValue:)) ?? .always }

    var title: String {
        switch self { case .off: "Off"; case .always: "Always"; case .timed: "Timed" }
    }
    var note: String {
        switch self {
        case .off: "The Mac sleeps when idle"
        case .always: "Awake the whole time Oasis runs"
        case .timed: "Awake until the timer ends"
        }
    }
}

/// One Mac's keep-awake settings.
struct KeepAwakeSetting: Equatable {
    var mode = KeepAwakeMode.always
    var onBattery = false

    init() {}
    init(wire j: JSON) {
        mode = KeepAwakeMode(wire: j["keep_awake"]?.string)
        onBattery = j["keep_awake_on_battery"]?.bool ?? false
    }
}

/// What the Mac says about its keep-awake assertion (`keep_awake` in the snapshot).
struct KeepAwakeState: Equatable {
    var held: Bool
    var reason: String
    var onBattery: Bool
    var until: Date?
}

/// The Mac's power, load, memory and disk (`machine_status`).
struct MacStatus: Equatable {
    var source: String
    var percent: Int?
    var charging = false
    var charged = false
    var minutesLeft: Int?
    var load: Double
    var cpus: Int
    var memoryTotal: Double
    var memoryFree: Int?
    var diskTotal: Double?
    var diskFree: Double?
    var uptime: Double
    var readAt: Date?

    init?(wire j: JSON) {
        guard let source = j["power_source"]?.string else { return nil }
        self.source = source
        let b = j["battery"]
        percent = b?["percent"]?.int
        charging = b?["charging"]?.bool ?? false
        charged = b?["charged"]?.bool ?? false
        minutesLeft = b?["minutes_left"]?.int
        load = j["cpu_load"]?.double ?? 0
        cpus = j["cpu_count"]?.int ?? 0
        memoryTotal = j["memory_total"]?.double ?? 0
        memoryFree = j["memory_free_percent"]?.int
        diskTotal = j["disk_total"]?.double
        diskFree = j["disk_free"]?.double
        uptime = j["uptime_s"]?.double ?? 0
        readAt = j["read_at"]?.string.flatMap(Wire.date)
    }

    private static func duration(_ seconds: Double) -> String {
        Duration.seconds(seconds).formatted(.units(allowed: [.days, .hours, .minutes], width: .abbreviated, maximumUnitCount: 2))
    }
    private static func bytes(_ n: Double) -> String { Int64(n).formatted(.byteCount(style: .file)) }

    var powerTitle: String {
        switch source { case "ac": "Plugged in"; case "battery": "On battery"; default: "Power not readable" }
    }
    var powerDetail: String? {
        guard percent != nil else { return source == "ac" ? "No battery" : nil }
        if charged { return "Charged" }
        if source == "battery" { return minutesLeft.map { "\(Self.duration(Double($0) * 60)) left" } ?? "Discharging" }
        guard charging else { return "Not charging" }
        return minutesLeft.map { "Charging, \(Self.duration(Double($0) * 60)) to full" } ?? "Charging"
    }
    var loadText: String { "\(load.formatted(.number.precision(.fractionLength(1)))) of \(cpus) cores" }
    var memoryText: String {
        let total = Int64(memoryTotal).formatted(.byteCount(style: .memory))
        return memoryFree.map { "\(100 - $0)% of \(total) used" } ?? total
    }
    var diskText: String? {
        guard let diskFree, let diskTotal else { return nil }
        return "\(Self.bytes(diskFree)) of \(Self.bytes(diskTotal)) free"
    }
    var uptimeText: String { Self.duration(uptime) }
}

/// One readiness check from the Mac (`readiness`): sleep, restart after power loss, Tailscale, Keychain, autostart.
struct ReadinessCheck: Equatable, Identifiable {
    enum Status: String { case ok, warn, fail }
    var id: String
    var title: String
    var status: Status
    var detail: String
    var hint: String?

    init(id: String, title: String, status: Status, detail: String, hint: String? = nil) {
        self.id = id; self.title = title; self.status = status; self.detail = detail; self.hint = hint
    }
    init?(wire j: JSON) {
        guard let id = j["id"]?.string, let title = j["title"]?.string, let s = Status(rawValue: j["status"]?.string ?? "") else { return nil }
        self.init(id: id, title: title, status: s, detail: j["detail"]?.string ?? "", hint: j["hint"]?.string)
    }

    /// A Mac that is nearly ready: it stays down after a power cut.
    static let demo: [ReadinessCheck] = [
        ReadinessCheck(id: "sleep", title: "Sleep", status: .ok, detail: "System sleep is off"),
        ReadinessCheck(id: "autorestart", title: "Restart after power loss", status: .warn, detail: "Off: stays down after a power cut", hint: "sudo pmset -a autorestart 1"),
        ReadinessCheck(id: "tailscale", title: "Tailscale", status: .ok, detail: "Signed in as mac-mini"),
        ReadinessCheck(id: "keychain", title: "Workspace agent", status: .ok, detail: "Claude Code signed in on this Mac"),
        ReadinessCheck(id: "autostart", title: "Autostart", status: .ok, detail: "LaunchAgent installed"),
    ]
}

/// Power source, the keep-awake setting and its state, and what the Mac can do now. All for the selected Mac.
struct PowerSection: View {
    @Environment(AppStore.self) private var store

    private var mid: String { store.selectedMachineID }
    private var setting: KeepAwakeSetting { store.machineKeepAwake[mid] ?? KeepAwakeSetting() }
    private var state: String {
        guard let s = store.keepAwakeState else { return setting.mode.note }
        if s.held, let until = s.until { return "Holding the Mac awake until \(until.formatted(date: .omitted, time: .shortened))" }
        if s.held { return "Holding the Mac awake · \(s.reason.lowercasedFirst)" }
        return s.reason == "Off" ? setting.mode.note : "Not holding · \(s.reason.lowercasedFirst)"
    }

    var body: some View {
        SectionLabel(text: "Power")
        Card {
            if let s = store.machineStatus[mid] {
                Row(icon: "flash", title: s.powerTitle, detail: s.powerDetail) {
                    if let p = s.percent { Text("\(p)%").font(.mono(13)).foregroundStyle(T.ink2) }
                }
                Hairline(inset: 16)
            }
            Menu {
                Button("Always") { store.setKeepAwake(.always, on: mid) }
                ForEach([1, 4, 8], id: \.self) { h in
                    Button(h == 1 ? "For 1 hour" : "For \(h) hours") { store.setKeepAwake(.timed, minutes: h * 60, on: mid) }
                }
                Button("Off") { store.setKeepAwake(.off, on: mid) }
            } label: { Row(icon: "timer", title: "Keep awake", detail: state) { ValueChevron(value: setting.mode.title) } }
            .buttonStyle(.plain)
            Hairline(inset: 16)
            Row(icon: nil, title: "Also on battery", detail: setting.onBattery ? "On: stays awake when unplugged" : "Off: unplugged, the Mac may sleep") {
                Toggle("", isOn: Binding(get: { setting.onBattery }, set: { store.setKeepAwakeOnBattery($0, on: mid) })).labelsHidden().tint(T.toggle)
            }
            Hairline(inset: 16)
            Button { store.turnDisplayOff(on: mid) } label: {
                Row(icon: "mac-os-window", title: "Turn display off", detail: "The Mac stays awake if it is held") { EmptyView() }
            }
            .buttonStyle(.plain)
            .disabled(store.link(of: mid) != .live)
        }
        Text("Keep awake stops idle sleep. A MacBook with its lid closed still sleeps.")
            .font(.sans(13)).foregroundStyle(T.ink2).padding(.horizontal, 4).padding(.top, -14)
    }
}

/// Load, memory, disk and uptime of the selected Mac.
struct MacStatusSection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        if let s = store.machineStatus[store.selectedMachineID] {
            SectionLabel(text: "Status")
            Card {
                row("cpu", "Load", s.loadText)
                Hairline(inset: 16)
                row("stats-up-square", "Memory", s.memoryText)
                if let disk = s.diskText {
                    Hairline(inset: 16)
                    row("database-check", "Disk", disk)
                }
                Hairline(inset: 16)
                row("clock", "Up for", s.uptimeText)
            }
            if store.link(of: store.selectedMachineID) != .live, let at = s.readAt {
                Text("Read \(at.shortAgo)").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4).padding(.top, -14)
            }
        }
    }

    private func row(_ icon: String, _ title: String, _ value: String) -> some View {
        Row(icon: icon, title: title) { Text(value).font(.mono(13)).foregroundStyle(T.ink2).lineLimit(1).minimumScaleFactor(0.7) }
    }
}

/// The Mac's readiness checks: a dot per check, a hint for the ones to fix.
struct ReadinessSection: View {
    @Environment(AppStore.self) private var store

    private func color(_ s: ReadinessCheck.Status) -> Color {
        switch s { case .ok: T.success; case .warn: T.warning; case .fail: T.danger }
    }

    var body: some View {
        SectionLabel(text: "Setup")
        Card {
            if store.readiness.isEmpty {
                Row(icon: nil, title: "Not read yet", detail: "The Mac checks itself when it starts")
            }
            ForEach(Array(store.readiness.enumerated()), id: \.element.id) { i, c in
                if i > 0 { Hairline(inset: 16) }
                HStack(alignment: .top, spacing: 12) {
                    StatusDot(color: color(c.status)).padding(.top, 7)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(c.title).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                        Text(c.detail).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
                        if c.status != .ok, let h = c.hint {
                            Text(h).font(.mono(12)).foregroundStyle(color(c.status)).fixedSize(horizontal: false, vertical: true).textSelection(.enabled) // a command: never cut, so it can be copied whole
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 16).padding(.vertical, 13)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// The daemon's `ws://` address on the selected Mac's page.
struct DaemonAddressRow: View {
    @Environment(AppStore.self) private var store

    private var address: String {
        guard let host = store.selectedMachine?.address, !host.isEmpty else { return "—" }
        return PairedMachine.url(for: host)?.absoluteString ?? host
    }

    var body: some View {
        Row(icon: "network", title: "Daemon") {
            Text(address).font(.mono(13)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
        }
    }
}
