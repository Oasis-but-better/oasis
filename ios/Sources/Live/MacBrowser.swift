import dnssd
import Foundation
import Network
import Observation

/// One Mac that announces Oasis on this network (`_oasis._tcp`, see daemon/src/server/bonjour.ts).
/// The record only names the Mac: the app still connects over the tailnet, to `dns`.
struct NearbyMac: Identifiable, Equatable {
    var id: String
    /// The Mac's name as Tailscale shows it ("MacBook Pro").
    var name: String
    /// Short and full MagicDNS names.
    var host: String
    var dns: String
    /// The daemon's port from the TXT record; nil from a daemon that does not send it.
    var port: Int? = nil

    /// The row subtitle: the host, with the port when it is not the default one.
    var label: String {
        guard let port, port != 7878 else { return host }
        return "\(host):\(port)"
    }

    /// What to connect to: the MagicDNS name, with the port when it is not the default one.
    var target: String {
        guard let port, port != 7878 else { return dns }
        return "\(dns):\(port)"
    }
}

/// Lists the Macs that run Oasis on the networks this iPhone is on. Bonjour does not cross the tailnet, so a Mac
/// shows up when both are on the same Wi-Fi; away from it, the user types the name.
@MainActor
@Observable
final class MacBrowser {
    enum Phase { case searching, searched, denied }

    private(set) var macs: [NearbyMac] = []
    private(set) var phase: Phase = .searching
    private var settle: Task<Void, Never>?
    private var browser: NWBrowser?

    func start() {
        guard browser == nil else { return }
        let b = NWBrowser(for: .bonjourWithTXTRecord(type: "_oasis._tcp", domain: nil), using: .tcp)
        b.browseResultsChangedHandler = { [weak self] results, _ in
            let found = results.compactMap(Self.mac(from:)).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
            Task { @MainActor in self?.macs = found }
        }
        b.stateUpdateHandler = { [weak self] state in
            let denied: Bool = switch state {
            case .waiting(.dns(let code)), .failed(.dns(let code)): code == DNSServiceErrorType(kDNSServiceErr_PolicyDenied)
            default: false
            }
            let ready = state == .ready
            Task { @MainActor in
                guard let self else { return }
                if denied { self.phase = .denied } else if ready, self.phase == .denied { self.phase = .searched }
            }
        }
        b.start(queue: .main)
        phase = .searching
        // Macs on the network answer within a second or two; later ones still appear.
        settle = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled, let self, self.phase == .searching else { return }
            self.phase = .searched
        }
        browser = b
    }

    func stop() {
        settle?.cancel()
        browser?.cancel()
        browser = nil
    }

    nonisolated private static func mac(from r: NWBrowser.Result) -> NearbyMac? {
        guard case let .service(name, _, _, _) = r.endpoint, case let .bonjour(txt) = r.metadata else { return nil }
        guard let dns = txt["dns"], !dns.isEmpty else { return nil }
        let host = txt["host"] ?? String(dns.split(separator: ".").first ?? "")
        return NearbyMac(id: txt["id"] ?? host, name: name, host: host, dns: dns, port: txt["port"].flatMap { Int($0) })
    }
}
