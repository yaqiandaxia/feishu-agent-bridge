import AppKit
import ApplicationServices

let desktopBundle = "com.openai.codex"

func result(_ status: String) -> Never {
    print(status)
    exit(0)
}

func axValue(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
        return nil
    }
    return value
}

func axText(_ element: AXUIElement, _ attribute: String) -> String {
    axValue(element, attribute) as? String ?? ""
}

func focusedWindow(_ app: AXUIElement) -> AXUIElement? {
    let windows = axValue(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    guard let focused = axValue(app, kAXFocusedWindowAttribute) else { return nil }
    return windows.first { CFEqual($0, focused) }
}

func stopButtons(_ window: AXUIElement) -> [AXUIElement] {
    var stack: [(AXUIElement, Int)] = [(window, 0)]
    var matches: [AXUIElement] = []
    var remaining = 6000
    while let (element, depth) = stack.popLast(), remaining > 0 {
        remaining -= 1
        let role = axText(element, kAXRoleAttribute)
        if role == "AXButton",
           let title = [kAXTitleAttribute, kAXDescriptionAttribute].lazy
            .map({ axText(element, $0) }).first(where: { !$0.isEmpty }),
           ["停止", "Stop", "Stop response", "停止生成"].contains(title),
           axValue(element, kAXEnabledAttribute) as? Bool == true {
            matches.append(element)
        }
        if depth < 48 {
            let children = axValue(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
            stack.append(contentsOf: children.map { ($0, depth + 1) })
        }
    }
    return matches
}

func clickStop(_ button: AXUIElement, process: pid_t) -> Bool {
    guard let rawPosition = axValue(button, kAXPositionAttribute),
          let rawSize = axValue(button, kAXSizeAttribute),
          CFGetTypeID(rawPosition) == AXValueGetTypeID(),
          CFGetTypeID(rawSize) == AXValueGetTypeID() else { return false }
    var position = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(rawPosition as! AXValue, .cgPoint, &position),
          AXValueGetValue(rawSize as! AXValue, .cgSize, &size),
          size.width > 0, size.height > 0 else { return false }
    let point = CGPoint(x: position.x + size.width / 2, y: position.y + size.height / 2)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
          let hit else { return false }
    let parent = axValue(hit, kAXParentAttribute)
    guard CFEqual(hit, button) || parent.map({ CFEqual($0, button) }) == true else { return false }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == process,
          let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
                             mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp,
                           mouseCursorPosition: point, mouseButton: .left) else { return false }
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    return true
}

func visibleThread(_ running: NSRunningApplication) -> UUID? {
    let pasteboard = NSPasteboard.general
    let baseline = pasteboard.changeCount
    let savedItems = (pasteboard.pasteboardItems ?? []).map { item in
        let copy = NSPasteboardItem()
        for type in item.types {
            if let data = item.data(forType: type) {
                copy.setData(data, forType: type)
            }
        }
        return copy
    }
    guard pasteboard.changeCount == baseline,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier,
          let down = CGEvent(keyboardEventSource: nil, virtualKey: 37, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 37, keyDown: false) else { return nil }
    // ChatGPT Desktop's Copy chat deep link shortcut (Option-Command-L).
    down.flags = [.maskCommand, .maskAlternate]
    up.flags = down.flags
    down.postToPid(running.processIdentifier)
    up.postToPid(running.processIdentifier)

    for _ in 0..<8 {
        usleep(30_000)
        let changed = pasteboard.changeCount
        guard changed != baseline else { continue }
        guard let raw = pasteboard.string(forType: .string),
              let url = URL(string: raw), url.scheme == "codex", url.host == "threads",
              url.pathComponents.count == 2,
              let id = UUID(uuidString: url.lastPathComponent) else { return nil }
        if pasteboard.changeCount == changed {
            pasteboard.clearContents()
            if !savedItems.isEmpty { pasteboard.writeObjects(savedItems) }
        }
        return id
    }
    return nil
}

func activeTurn(_ path: String) -> UUID? {
    guard let handle = FileHandle(forReadingAtPath: path) else { return nil }
    defer { try? handle.close() }
    do {
        let end = try handle.seekToEnd()
        let start = end > 4_194_304 ? end - 4_194_304 : 0
        try handle.seek(toOffset: start)
        guard let data = try handle.read(upToCount: Int(end - start)) else { return nil }
        let records = data.split(separator: 10)
        for line in records.reversed() {
            if !line.contains(34) { continue }
            guard let entry = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any],
                  entry["type"] as? String == "event_msg",
                  let payload = entry["payload"] as? [String: Any],
                  let type = payload["type"] as? String else { continue }
            switch type {
            case "task_started":
                return (payload["turn_id"] as? String).flatMap(UUID.init(uuidString:))
            case "task_complete", "turn_aborted":
                return nil
            default:
                break
            }
        }
        return nil
    } catch {
        return nil
    }
}

let args = CommandLine.arguments
if args.count == 2 && args[1] == "--request-access" {
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    result(AXIsProcessTrustedWithOptions(options) ? "ready" : "accessibility_unavailable")
}
guard AXIsProcessTrusted() else { result("accessibility_unavailable") }
guard let running = NSRunningApplication.runningApplications(withBundleIdentifier: desktopBundle).first else {
    result("desktop_unavailable")
}
let app = AXUIElementCreateApplication(running.processIdentifier)
if args.count == 2 && args[1] == "--probe" {
    result(focusedWindow(app) == nil ? "window_unavailable" : "ready")
}
guard args.count >= 3, let expected = UUID(uuidString: args[2]),
      ["--verify", "--stop"].contains(args[1]) else { result("invalid_request") }
let verifyOnly = args[1] == "--verify"
let turn = args.count == 5 ? UUID(uuidString: args[3]) : nil
if !verifyOnly {
    guard let turn, activeTurn(args[4]) == turn else { result("turn_changed") }
}
guard let link = URL(string: "codex://threads/" + expected.uuidString.lowercased()),
      NSWorkspace.shared.open(link) else { result("window_unavailable") }
let deadline = Date().addingTimeInterval(4)
while Date() < deadline {
    usleep(180_000)
    guard let window = focusedWindow(app), visibleThread(running) == expected,
          focusedWindow(app).map({ CFEqual($0, window) }) == true else { continue }
    if verifyOnly { result(stopButtons(window).count == 1 ? "verified_running" : "verified_idle") }

    let buttons = stopButtons(window)
    guard buttons.count == 1,
          let turn, activeTurn(args[4]) == turn,
          visibleThread(running) == expected,
          focusedWindow(app).map({ CFEqual($0, window) }) == true,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier,
          stopButtons(window).contains(where: { CFEqual($0, buttons[0]) }) else {
        result("control_unavailable")
    }
    let title = axText(window, kAXTitleAttribute)
    for _ in 0..<16 {
        guard activeTurn(args[4]) == turn,
              focusedWindow(app).map({ CFEqual($0, window) }) == true,
              title == axText(window, kAXTitleAttribute),
              stopButtons(window).contains(where: { CFEqual($0, buttons[0]) }) else {
            result("control_unavailable")
        }
        if clickStop(buttons[0], process: running.processIdentifier) { result("stop_requested") }
        // The desktop briefly overlays the composer after copying a chat link.
        usleep(140_000)
    }
    result("control_unavailable")
}
result("conversation_unverified")
