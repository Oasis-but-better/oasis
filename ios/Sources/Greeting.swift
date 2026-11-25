import Foundation

/// The Home headline. It picks from a pool built for the hour band, the day of the week and
/// what the daemon reports, so the line changes through the day but stays put within a band.
/// Every state line is true: it reads the same counts the summary under it shows.
/// Lines stay one line on a phone: at most 22 characters with the name filled in.
/// Only some lines use the name, so it reads as a voice rather than a template.
enum Greeting {
    struct Context {
        var name: String
        var date: Date
        var needsYou: Int
        var running: Int
        var prsReady: Int
    }

    /// The headline for `c`. The same band on the same day always gives the same line.
    static func line(_ c: Context) -> String {
        let cal = Calendar.current
        let hour = cal.component(.hour, from: c.date)
        let weekday = cal.component(.weekday, from: c.date)
        let day = cal.ordinality(of: .day, in: .year, for: c.date) ?? 0
        let band = Band(hour: hour)
        var pool = band.lines + dayLines(weekday: weekday, band: band) + stateLines(c, band: band)
        // No name set yet: only lines that read well without one.
        if c.name.isEmpty { pool = pool.filter { !$0.contains("{name}") } }
        let pick = pool[(day * 31 + band.rawValue * 7) % pool.count]
        return pick.replacingOccurrences(of: "{name}", with: c.name)
    }

    enum Band: Int {
        case lateNight, early, morning, midday, afternoon, evening, night

        init(hour: Int) {
            switch hour {
            case 0..<5: self = .lateNight
            case 5..<8: self = .early
            case 8..<12: self = .morning
            case 12..<14: self = .midday
            case 14..<18: self = .afternoon
            case 18..<22: self = .evening
            default: self = .night
            }
        }

        var lines: [String] {
            switch self {
            case .lateNight: ["Still up, {name}?", "The quiet hours", "Midnight oil, again?", "Night shift, {name}"]
            case .early: ["Early start, {name}", "First light", "Up before the sun"]
            case .morning: ["Good morning, {name}", "Morning, {name}", "A fresh start", "Rise and ship"]
            case .midday: ["Midday, {name}", "Halfway there", "Lunch yet, {name}?"]
            case .afternoon: ["Good afternoon, {name}", "Afternoon, {name}", "Steady as she goes"]
            case .evening: ["Good evening, {name}", "Evening, {name}", "Winding down?"]
            case .night: ["Late one, {name}?", "Night owl hours", "Just one more thing?"]
            }
        }
    }

    /// Weekday colour: the start of the week, Friday afternoons and weekends.
    private static func dayLines(weekday: Int, band: Band) -> [String] {
        switch (weekday, band) {
        case (2, .early), (2, .morning): ["New week, {name}"]
        case (6, .afternoon), (6, .evening): ["Almost weekend, {name}"]
        case (1, _): ["Easy Sunday"]
        case (7, _): ["Slow Saturday, {name}"]
        default: []
        }
    }

    /// Lines that describe the real state. Workers keep running while you sleep, so the
    /// morning can open on what finished overnight.
    private static func stateLines(_ c: Context, band: Band) -> [String] {
        var out: [String] = []
        if c.needsYou == 0 && c.running == 0 { out.append("All quiet out there") }
        if c.prsReady > 0 && (band == .early || band == .morning) { out.append("A busy night, then") }
        if c.running > 0 && (band == .night || band == .lateNight) { out.append("The workers are up too") }
        return out
    }
}
