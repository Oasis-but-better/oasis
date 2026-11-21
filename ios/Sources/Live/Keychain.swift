import Foundation
import Security

/// Paired tokens. One generic-password item per machine, readable only after first unlock,
/// never synced and never backed up.
enum Keychain {
    private static let service = "dev.oasis.stub.pairing"

    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    static func token(for machine: String) -> String? {
        var q = query(machine)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    static func setToken(_ token: String, for machine: String) -> Bool {
        SecItemDelete(query(machine) as CFDictionary)
        var q = query(machine)
        q[kSecValueData as String] = Data(token.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }

    static func removeToken(for machine: String) {
        SecItemDelete(query(machine) as CFDictionary)
    }
}
