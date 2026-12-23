import Foundation

// Feed in seconds from a monotonic clock. A manual retry starts a fresh window.
struct Recovery {
  private var failures: [TimeInterval] = []

  mutating func shouldReload(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
    failures.removeAll { now - $0 >= 60 }
    failures.append(now)
    return failures.count < 3
  }

  mutating func reset() {
    failures.removeAll()
  }
}
