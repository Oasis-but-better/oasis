// oasis-vault: holds the vault master key in the macOS Keychain and gives it only to the running Oasis daemon.
// Protocol: one JSON object per stdin line, one JSON object per stdout line. A command may also be argv[1].
//   {"cmd":"init"}     create the Keychain item (idempotent). Its access list trusts only this program.
//   {"cmd":"release"}  {"ok":true,"key":"<base64>"} only when the caller checks pass; else {"ok":false,"error":...}
//   {"cmd":"status"}   {"ok":true,"item":bool,"signed":bool}   no secrets
// Release checks (daemon/environment.md, "Vault and oasis-vault"): the parent pid is the pid in ~/.oasis/daemon.pid,
// the parent's executable and argv are the ones recorded in ~/.oasis/vault.json at setup, and its env has no NODE_OPTIONS.
// The paths come from the passwd home, never from the environment, so a caller cannot point the checks elsewhere.
// Key material is never logged. Build: build.sh.

import Foundation
import Security

let service = "dev.oasis.vault"
let account = "master"

func home() -> String {
  if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir { return String(cString: dir) }
  return NSHomeDirectory()
}
let root = home() + "/.oasis"

func out(_ o: [String: Any]) {
  let d = try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])
  FileHandle.standardOutput.write(d + Data("\n".utf8))
}

func log(_ line: String) {
  let dir = root + "/logs"
  try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
  let file = dir + "/vault.log"
  let text = ISO8601DateFormatter().string(from: Date()) + " " + line + "\n"
  if let h = FileHandle(forWritingAtPath: file) {
    h.seekToEndOfFile()
    h.write(Data(text.utf8))
    h.closeFile()
  } else {
    FileManager.default.createFile(atPath: file, contents: Data(text.utf8), attributes: [.posixPermissions: 0o600])
  }
}

func pathOf(_ pid: pid_t) -> String? {
  var buf = [CChar](repeating: 0, count: 4096)
  let n = proc_pidpath(pid, &buf, UInt32(buf.count))
  return n > 0 ? String(cString: buf) : nil
}

func baseQuery() -> [String: Any] {
  [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
}

func itemExists() -> Bool {
  var q = baseQuery()
  q[kSecMatchLimit as String] = kSecMatchLimitOne
  q[kSecReturnAttributes as String] = true // attributes only: no secret, no prompt
  return SecItemCopyMatching(q as CFDictionary, nil) == errSecSuccess
}

func signed() -> Bool {
  var code: SecCode?
  guard SecCodeCopySelf([], &code) == errSecSuccess, let c = code else { return false }
  var staticCode: SecStaticCode?
  guard SecCodeCopyStaticCode(c, [], &staticCode) == errSecSuccess, let s = staticCode else { return false }
  var info: CFDictionary?
  guard SecCodeCopySigningInformation(s, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
        let d = info as? [String: Any] else { return false }
  // An ad-hoc signature has no certificate chain.
  return ((d[kSecCodeInfoCertificates as String] as? [Any])?.isEmpty == false)
}

func cmdInit() -> [String: Any] {
  if itemExists() { return ["ok": true, "existed": true] }
  var key = [UInt8](repeating: 0, count: 32)
  guard SecRandomCopyBytes(kSecRandomDefault, key.count, &key) == errSecSuccess else { return ["ok": false, "error": "no random bytes"] }
  var me: SecTrustedApplication?
  guard let own = pathOf(getpid()), SecTrustedApplicationCreateFromPath(own, &me) == errSecSuccess, let app = me else {
    return ["ok": false, "error": "cannot trust self"]
  }
  var access: SecAccess?
  guard SecAccessCreate("Oasis vault master key" as CFString, [app] as CFArray, &access) == errSecSuccess, let acl = access else {
    return ["ok": false, "error": "cannot create access list"]
  }
  var q = baseQuery()
  q[kSecValueData as String] = Data(key)
  q[kSecAttrAccess as String] = acl
  q[kSecAttrLabel as String] = "Oasis vault master key"
  let st = SecItemAdd(q as CFDictionary, nil)
  key = [UInt8](repeating: 0, count: 32)
  if st != errSecSuccess { return ["ok": false, "error": "keychain add failed (\(st))"] }
  log("init: created keychain item")
  return ["ok": true, "existed": false]
}

/// argv and env of a process, from KERN_PROCARGS2: argc, exec path, NUL padding, argv strings, env strings.
func procArgs(_ pid: pid_t) -> (argv: [String], env: [String])? {
  var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
  var size = 0
  guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 4 else { return nil }
  var buf = [UInt8](repeating: 0, count: size)
  guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0 else { return nil }
  let argc = Int(Int32(littleEndian: buf.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) }))
  var i = 4
  while i < size && buf[i] != 0 { i += 1 } // exec path
  while i < size && buf[i] == 0 { i += 1 } // padding
  var strings: [String] = []
  while i < size {
    var j = i
    while j < size && buf[j] != 0 { j += 1 }
    strings.append(String(decoding: buf[i..<j], as: UTF8.self))
    i = j + 1
  }
  guard argc >= 0, strings.count >= argc else { return nil }
  return (Array(strings[0..<argc]), Array(strings[argc...]).filter { !$0.isEmpty })
}

func readJSON(_ path: String) -> [String: Any]? {
  guard let d = FileManager.default.contents(atPath: path) else { return nil }
  return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
}

/// nil when the caller passes; else the reason (no secrets in it).
func refusal() -> String? {
  let ppid = getppid()
  guard let pidText = try? String(contentsOfFile: root + "/daemon.pid", encoding: .utf8),
        let recorded = Int32(pidText.trimmingCharacters(in: .whitespacesAndNewlines)) else { return "no daemon.pid" }
  if recorded != ppid { return "caller pid \(ppid) is not the daemon pid \(recorded)" }
  guard let cfg = readJSON(root + "/vault.json"), let node = cfg["node"] as? String, let argv = cfg["argv"] as? [String] else {
    return "no vault.json"
  }
  guard let exe = pathOf(ppid) else { return "caller executable unreadable" }
  if exe != node { return "caller executable \(exe) is not the recorded node" }
  guard let args = procArgs(ppid) else { return "caller arguments unreadable" }
  if args.argv != argv { return "caller arguments differ from the recorded start command" }
  if args.env.contains(where: { $0.hasPrefix("NODE_OPTIONS=") }) { return "caller has NODE_OPTIONS" }
  return nil
}

func cmdRelease() -> [String: Any] {
  if let why = refusal() {
    log("refused: \(why)")
    return ["ok": false, "error": "refused: \(why)"]
  }
  var q = baseQuery()
  q[kSecMatchLimit as String] = kSecMatchLimitOne
  q[kSecReturnData as String] = true
  var item: CFTypeRef?
  let st = SecItemCopyMatching(q as CFDictionary, &item)
  guard st == errSecSuccess, let data = item as? Data else {
    log("refused: keychain read failed (\(st))")
    return ["ok": false, "error": st == errSecItemNotFound ? "no master key: run init" : "keychain read failed (\(st))"]
  }
  log("released to pid \(getppid())")
  return ["ok": true, "key": data.base64EncodedString()]
}

func handle(_ cmd: String) -> [String: Any] {
  switch cmd {
  case "init": return cmdInit()
  case "release": return cmdRelease()
  case "status": return ["ok": true, "item": itemExists(), "signed": signed()]
  default: return ["ok": false, "error": "unknown command"]
  }
}

if CommandLine.arguments.count > 1 {
  out(handle(CommandLine.arguments[1]))
} else {
  while let line = readLine() {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any], let cmd = o["cmd"] as? String else {
      out(["ok": false, "error": "bad request"])
      continue
    }
    out(handle(cmd))
  }
}
