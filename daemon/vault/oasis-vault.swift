// oasis-vault: holds the vault master key in the macOS Keychain and gives it only to the running Oasis daemon.
// Protocol: one JSON object per stdin line, one JSON object per stdout line. A command may also be argv[1].
//   {"cmd":"init"}     create the Keychain item (idempotent). Its access list trusts only this program.
//   {"cmd":"release"}  {"ok":true,"key":"<base64>"} only when the caller checks pass; else {"ok":false,"error":...}
//   {"cmd":"status"}   {"ok":true,"item":bool,"signed":bool}   no secrets
// Release checks (daemon/environment.md, "Vault and oasis-vault"): the parent pid is the pid in ~/.oasis/daemon.pid and
// holds that file's lock (has it open, and it is locked), the parent's executable and argv are the ones recorded in ~/.oasis/vault.json at setup, its
// env has HOME set to the passwd home and no OASIS_HOME, OASIS_USER_HOME, DYLD_*, NODE_OPTIONS or NODE_PATH, and no earlier release went to the same process
// (pid + start time, kept in a second Keychain item only this program can read). So each daemon gets the key once,
// at startup, before it starts any child; a later child that execs this program is refused.
// The paths come from the passwd home, never from the environment, so a caller cannot point the checks elsewhere.
// Key material is never logged. Build: build.sh.

import Foundation
import Security

let service = "dev.oasis.vault"
let account = "master"
/// The last process the key went to: "pid:start-seconds.start-microseconds".
let releasedAccount = "released"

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

func baseQuery(_ acct: String = account) -> [String: Any] {
  [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: acct]
}

/// An access list that trusts only this program.
func selfOnlyAccess(_ label: String) -> SecAccess? {
  var me: SecTrustedApplication?
  guard let own = pathOf(getpid()), SecTrustedApplicationCreateFromPath(own, &me) == errSecSuccess, let app = me else { return nil }
  var access: SecAccess?
  guard SecAccessCreate(label as CFString, [app] as CFArray, &access) == errSecSuccess else { return nil }
  return access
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
  guard let acl = selfOnlyAccess("Oasis vault master key") else { return ["ok": false, "error": "cannot create access list"] }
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

/// A process's start time from kinfo_proc, as "seconds.microseconds"; nil when it cannot be read.
func startTime(_ pid: pid_t) -> String? {
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
  var info = kinfo_proc()
  var size = MemoryLayout<kinfo_proc>.stride
  guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
  let t = info.kp_proc.p_un.__p_starttime
  return "\(t.tv_sec).\(t.tv_usec)"
}

/// True when some process holds a flock on the file (the daemon holds daemon.pid's for its whole life).
func lockHeld(_ path: String) -> Bool {
  let fd = open(path, O_RDONLY)
  if fd < 0 { return false }
  defer { close(fd) }
  if flock(fd, LOCK_EX | LOCK_NB) == 0 {
    flock(fd, LOCK_UN)
    return false
  }
  return errno == EWOULDBLOCK
}

/// True when the process has the file open (same device and inode): the daemon opens daemon.pid with O_EXLOCK and keeps
/// that descriptor, so the lock is the caller's own, not one another process holds on the same path.
func holdsOpen(_ pid: pid_t, _ path: String) -> Bool {
  var st = stat()
  guard stat(path, &st) == 0 else { return false }
  let size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
  guard size > 0 else { return false }
  let count = Int(size) / MemoryLayout<proc_fdinfo>.stride
  var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: count)
  let got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &fds, size)
  guard got > 0 else { return false }
  for fd in fds.prefix(Int(got) / MemoryLayout<proc_fdinfo>.stride) where fd.proc_fdtype == UInt32(PROX_FDTYPE_VNODE) {
    var info = vnode_fdinfowithpath()
    let n = proc_pidfdinfo(pid, fd.proc_fd, PROC_PIDFDVNODEPATHINFO, &info, Int32(MemoryLayout<vnode_fdinfowithpath>.stride))
    guard n == Int32(MemoryLayout<vnode_fdinfowithpath>.stride) else { continue }
    let vs = info.pvip.vip_vi.vi_stat
    if vs.vst_ino == st.st_ino && UInt64(bitPattern: Int64(vs.vst_dev)) == UInt64(bitPattern: Int64(st.st_dev)) { return true }
  }
  return false
}

/// Environment variables that point Oasis at other files or change what the node binary loads. HOME must be the
/// passwd home: the daemon finds its files from HOME, so another HOME is another daemon's files.
func forbiddenEnv(_ env: [String]) -> String? {
  var sawHome = false
  for e in env {
    let parts = e.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
    let name = String(parts.first ?? "")
    if name == "OASIS_HOME" || name == "OASIS_USER_HOME" || name == "NODE_OPTIONS" || name == "NODE_PATH" || name.hasPrefix("DYLD_") { return name }
    if name == "HOME" {
      sawHome = true
      let value = parts.count > 1 ? String(parts[1]) : ""
      if (value as NSString).standardizingPath != (home() as NSString).standardizingPath { return "HOME (not the passwd home)" }
    }
  }
  return sawHome ? nil : "no HOME"
}

func readReleased() -> String? {
  var q = baseQuery(releasedAccount)
  q[kSecMatchLimit as String] = kSecMatchLimitOne
  q[kSecReturnData as String] = true
  var item: CFTypeRef?
  guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let d = item as? Data else { return nil }
  return String(decoding: d, as: UTF8.self)
}

/// Record the process the key goes to. False when it cannot be recorded: then nothing is released.
func writeReleased(_ who: String) -> Bool {
  let data = Data(who.utf8)
  let st = SecItemUpdate(baseQuery(releasedAccount) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
  if st == errSecSuccess { return true }
  if st != errSecItemNotFound { return false }
  guard let acl = selfOnlyAccess("Oasis vault release record") else { return false }
  var q = baseQuery(releasedAccount)
  q[kSecValueData as String] = data
  q[kSecAttrAccess as String] = acl
  q[kSecAttrLabel as String] = "Oasis vault release record"
  return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
}

/// nil when the caller passes; else the reason (no secrets in it).
func refusal() -> String? {
  let ppid = getppid()
  let pidFile = root + "/daemon.pid"
  guard let pidText = try? String(contentsOfFile: pidFile, encoding: .utf8),
        let recorded = Int32(pidText.trimmingCharacters(in: .whitespacesAndNewlines)) else { return "no daemon.pid" }
  if recorded != ppid { return "caller pid \(ppid) is not the daemon pid \(recorded)" }
  if !lockHeld(pidFile) { return "daemon.pid is not locked by a running daemon" }
  if !holdsOpen(ppid, pidFile) { return "caller does not hold daemon.pid" }
  guard let cfg = readJSON(root + "/vault.json"), let node = cfg["node"] as? String, let argv = cfg["argv"] as? [String] else {
    return "no vault.json"
  }
  guard let exe = pathOf(ppid) else { return "caller executable unreadable" }
  if exe != node { return "caller executable \(exe) is not the recorded node" }
  guard let args = procArgs(ppid) else { return "caller arguments unreadable" }
  if args.argv != argv { return "caller arguments differ from the recorded start command" }
  if let name = forbiddenEnv(args.env) { return "caller has \(name) set" }
  return nil
}

func cmdRelease() -> [String: Any] {
  if let why = refusal() {
    log("refused: \(why)")
    return ["ok": false, "error": "refused: \(why)"]
  }
  // Once per daemon process: the same pid and start time never get the key twice.
  let ppid = getppid()
  guard let started = startTime(ppid) else {
    log("refused: caller start time unreadable")
    return ["ok": false, "error": "refused: caller start time unreadable"]
  }
  let who = "\(ppid):\(started)"
  if readReleased() == who {
    log("refused: already released to pid \(ppid) (same process)")
    return ["ok": false, "error": "refused: this daemon process already has the key"]
  }
  guard writeReleased(who) else {
    log("refused: cannot record the release")
    return ["ok": false, "error": "refused: cannot record the release"]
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
