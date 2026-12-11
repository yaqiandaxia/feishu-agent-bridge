import AppKit
import ApplicationServices

func finish(_ status: String) -> Never {
    print(status)
    exit(0)
}

func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &result) == .success else { return nil }
    return result
}

func text(_ element: AXUIElement, _ attribute: String) -> String? {
    value(element, attribute) as? String
}

func descendants(_ root: AXUIElement) -> [AXUIElement] {
    var nodes = [root]
    var index = 0
    while index < nodes.count && nodes.count < 4500 {
        let children = value(nodes[index], kAXChildrenAttribute) as? [AXUIElement] ?? []
        nodes.append(contentsOf: children)
        index += 1
    }
    return nodes
}

func session(_ element: AXUIElement) -> UUID? {
    let raw = value(element, kAXURLAttribute)
    guard let url = (raw as? URL) ?? (raw as? String).flatMap(URL.init(string:)),
          url.scheme == "qoder-app", url.host == "renderer",
          let fragment = url.fragment else { return nil }
    let path = fragment.split(separator: "?", maxSplits: 1).first ?? ""
    let segments = path.split(separator: "/")
    guard segments.count == 2, segments[0] == "chat" else { return nil }
    return UUID(uuidString: String(segments[1]))
}

func named(_ element: AXUIElement, _ labels: [String]) -> Bool {
    [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute].contains { attribute in
        guard let name = text(element, attribute) else { return false }
        return labels.contains { $0.caseInsensitiveCompare(name) == .orderedSame }
    }
}

func conversation(_ window: AXUIElement, _ expected: UUID) -> AXUIElement? {
    let matches = descendants(window).filter {
        text($0, kAXRoleAttribute) == "AXWebArea" && session($0) == expected
    }
    return matches.count == 1 ? matches.first : nil
}

func composer(_ page: AXUIElement) -> AXUIElement? {
    let matches = descendants(page).filter {
        text($0, kAXRoleAttribute) == "AXTextArea" &&
            named($0, ["发送任务消息", "Send task message"])
    }
    return matches.count == 1 ? matches.first : nil
}

func sendButton(_ page: AXUIElement) -> AXUIElement? {
    let matches = descendants(page).filter {
        text($0, kAXRoleAttribute) == "AXButton" && named($0, ["发送消息", "Send message"])
    }
    return matches.count == 1 ? matches.first : nil
}

func enabled(_ element: AXUIElement) -> Bool {
    value(element, kAXEnabledAttribute) as? Bool == true
}

func pressReturn(_ pid: pid_t, in editor: AXUIElement) -> Bool {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          value(editor, kAXFocusedAttribute) as? Bool == true,
          let down = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: false) else { return false }
    down.postToPid(pid)
    up.postToPid(pid)
    return true
}

func paste(_ prompt: String, _ pid: pid_t, into editor: AXUIElement) -> Bool {
    if value(editor, kAXFocusedAttribute) as? Bool != true {
        AXUIElementSetAttributeValue(editor, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    }
    guard value(editor, kAXFocusedAttribute) as? Bool == true,
          let down = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: false) else { return false }
    let clipboard = NSPasteboard.general
    let initial = clipboard.changeCount
    var saved: [NSPasteboardItem] = []
    for item in clipboard.pasteboardItems ?? [] {
        let copy = NSPasteboardItem()
        for kind in item.types {
            guard let data = item.data(forType: kind), copy.setData(data, forType: kind) else { return false }
        }
        saved.append(copy)
    }
    guard clipboard.changeCount == initial,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return false }
    clipboard.clearContents()
    var ownership = clipboard.changeCount
    defer {
        if clipboard.changeCount == ownership {
            clipboard.clearContents()
            if !saved.isEmpty { clipboard.writeObjects(saved) }
        }
    }
    guard clipboard.setString(prompt, forType: .string) else { return false }
    ownership = clipboard.changeCount
    guard clipboard.string(forType: .string) == prompt else { return false }
    down.flags = .maskCommand
    up.flags = .maskCommand
    down.postToPid(pid)
    up.postToPid(pid)
    for _ in 0..<36 {
        if text(editor, kAXValueAttribute) == prompt { return true }
        usleep(40_000)
    }
    return false
}

let args = CommandLine.arguments
if args.dropFirst() == ["--request-access"] {
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    finish(AXIsProcessTrustedWithOptions(options) ? "ready" : "accessibility_unavailable")
}
guard AXIsProcessTrusted() else { finish("accessibility_unavailable") }
guard args.count == 3, let expected = UUID(uuidString: args[2]),
      ["--verify", "--submit"].contains(args[1]) else { finish("invalid_request") }
let instances = NSRunningApplication.runningApplications(withBundleIdentifier: "com.qoder.app")
guard instances.count == 1, let running = instances.first else { finish("desktop_unavailable") }
let application = AXUIElementCreateApplication(running.processIdentifier)
AXUIElementSetMessagingTimeout(application, 0.5)
let verifyOnly = args[1] == "--verify"
let prompt: String
if verifyOnly {
    prompt = ""
} else {
    let blob = FileHandle.standardInput.readDataToEndOfFile()
    guard !blob.isEmpty, blob.count <= 128 * 1024, let input = String(data: blob, encoding: .utf8) else {
        finish("invalid_request")
    }
    prompt = input
    // Activate the running app without opening a file, URL, or new conversation.
    running.activate()
    AXUIElementSetAttributeValue(application, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
}

func selectWindow() -> AXUIElement? {
    let windows = value(application, kAXWindowsAttribute) as? [AXUIElement] ?? []
    let open = windows.filter { conversation($0, expected) != nil }
    if open.count == 1 { return open.first }
    guard open.isEmpty else { return nil }
    let links = windows.flatMap { window in
        descendants(window).filter {
            text($0, kAXRoleAttribute) == "AXLink" && session($0) == expected
        }.map { (window, $0) }
    }
    guard links.count == 1, let (window, link) = links.first else { return nil }
    if verifyOnly { finish("session_link_available") }
    guard AXUIElementPerformAction(link, kAXPressAction as CFString) == .success else { return nil }
    return window
}

var selected: AXUIElement?
let selectionDeadline = Date().addingTimeInterval(3)
repeat {
    selected = selectWindow()
    if selected != nil || verifyOnly { break }
    usleep(140_000)
} while Date() < selectionDeadline
guard let window = selected else {
    let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier
    finish(!verifyOnly && !foreground ? "focus_unavailable" : "session_unavailable")
}
if verifyOnly { finish("ready") }
AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
AXUIElementPerformAction(window, kAXRaiseAction as CFString)
let deadline = Date().addingTimeInterval(4)
var blocked = "focus_unavailable"
while Date() < deadline {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier,
          let focused = value(application, kAXFocusedWindowAttribute), CFEqual(focused, window) else {
        blocked = "focus_unavailable"
        usleep(100_000)
        continue
    }
    guard let page = conversation(window, expected) else {
        blocked = "session_unavailable"
        usleep(100_000)
        continue
    }
    guard let editor = composer(page), let button = sendButton(page) else {
        blocked = "composer_unavailable"
        usleep(100_000)
        continue
    }
    guard (text(editor, kAXValueAttribute) ?? "") == "", !enabled(button) else { finish("draft_exists") }
    guard paste(prompt, running.processIdentifier, into: editor) else { finish("draft_unconfirmed") }
    for _ in 0..<12 {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier,
              let focused = value(application, kAXFocusedWindowAttribute), CFEqual(focused, window),
              let verified = conversation(window, expected), let current = composer(verified), CFEqual(current, editor),
              text(current, kAXValueAttribute) == prompt else { finish("draft_unconfirmed") }
        if let send = sendButton(verified), enabled(send) {
            guard pressReturn(running.processIdentifier, in: current) else { finish("draft_unconfirmed") }
            for _ in 0..<25 {
                if let page = conversation(window, expected), let editor = composer(page),
                   (text(editor, kAXValueAttribute) ?? "").isEmpty {
                    finish("submitted")
                }
                usleep(60_000)
            }
            finish("send_unconfirmed")
        }
        usleep(40_000)
    }
    finish("draft_unconfirmed")
}
finish(blocked)
