import AppKit
import WebKit
import UniformTypeIdentifiers

final class CanvasWindow: NSWindow {
    weak var studio: WKWebView?
    // Keep the drawing finger separate from the pressure finger, even
    // when an internal WebKit view is the target of the trackpad event.
    private var primary: NSTouch?
    private var control: NSTouch?
    private var forceDown = false
    private var preciseScroll: Bool?

    private func setForce(_ value: Float?) {
        // Keep the latest value for a pointerdown still in transit to WebKit.
        // Stationary squeezes need their own events, independent of mouse drags.
        if let value {
            studio?.evaluateJavaScript("window.dripForce=\(value);window.dispatchEvent(new CustomEvent('drip-force',{detail:window.dripForce}))")
        } else {
            studio?.evaluateJavaScript("delete window.dripForce")
        }
    }

    private func sendOffset(_ value: CGFloat?) {
        let delta = value.map { String(Double($0)) } ?? "null"
        studio?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('drip-trackpad',{detail:\(delta)}))")
    }

    private func track(_ event: NSEvent) {
        let fingers = event.touches(matching: .touching, in: nil)
        if let first = primary, !fingers.contains(where: { first.identity.isEqual($0.identity) }) {
            primary = nil
        }
        if let second = control {
            if primary != nil, let t = fingers.first(where: { second.identity.isEqual($0.identity) }) {
                if t.phase == .moved { sendOffset(t.normalizedPosition.y - second.normalizedPosition.y) }
                return
            }
            control = nil
            sendOffset(nil)
        }
        if fingers.count == 1 { primary = fingers.first }
        guard fingers.count == 2, let first = primary,
              NSEvent.pressedMouseButtons & 1 != 0,
              let next = fingers.first(where: { !first.identity.isEqual($0.identity) }) else { return }
        control = next
        sendOffset(0)
    }

    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .magnify:
            // Keep the WebKit page at 100%. Zoom just the painting, using
            // the cursor location in the same coordinates as pointer input.
            if let web = studio {
                let point = web.convert(event.locationInWindow, from: nil)
                if web.bounds.contains(point) {
                    let y = web.isFlipped ? point.y : web.bounds.height - point.y
                    let scale = 1 + event.magnification
                    web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('drip-magnify',{detail:{x:\(point.x),y:\(y),scale:\(scale)}}))")
                    return
                }
            }
        case .scrollWheel:
            // WebKit discards this distinction. Tag changes of device
            // before forwarding the ordinary wheel event to its target.
            if preciseScroll != event.hasPreciseScrollingDeltas || event.phase == .began {
                preciseScroll = event.hasPreciseScrollingDeltas
                studio?.evaluateJavaScript("window.dripPreciseScroll=\(event.hasPreciseScrollingDeltas)")
            }
        case .gesture:
            track(event)
        case .pressure:
            if event.stage == 1 && event.pressure.isFinite && (forceDown || NSEvent.pressedMouseButtons & 1 != 0) {
                forceDown = true
                setForce(event.pressure)
            }
        case .leftMouseUp:
            if forceDown { setForce(nil) }
            forceDown = false
            if control != nil { sendOffset(nil) }
            control = nil
        // Relay native tablet samples before WebKit dispatches mouse input.
        case .leftMouseDown, .leftMouseDragged, .tabletPoint:
            if event.type == .leftMouseDown {
                let supportsForce = event.subtype != .tabletPoint && event.associatedEventsMask.contains(.pressure)
                // A capable device can still produce a drag with no pressure
                // samples. Start light, but wait for an actual stage 1 event.
                if supportsForce { studio?.evaluateJavaScript("window.dripForce=null") }
                else if forceDown { setForce(nil) }
                forceDown = supportsForce
            }
            if event.type == .tabletPoint || event.subtype == .tabletPoint {
                let tilt = event.tilt
                studio?.evaluateJavaScript("window.dripPressure=[\(event.pressure),performance.now(),\(tilt.x * 90),\(-tilt.y * 90)]")
            }
        default: break
        }
        super.sendEvent(event)
    }
}

private let paintingType = UTType(exportedAs: "app.drip.painting.project", conformingTo: .json)

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKScriptMessageHandler, WKNavigationDelegate, NSOpenSavePanelDelegate {
    private var window: CanvasWindow!
    private var web: WKWebView!
    private let testing = CommandLine.arguments.contains("--smoke-test")
    private let checkingResume = CommandLine.arguments.contains("--check-resume")
    private let page = Bundle.main.url(forResource:"studio",withExtension:"html")!
    // Recent ends of the page's process, to tell one crash from a loop.
    private var recovery = Recovery()
    private var pageAlive = true
    private var quitting = false
    private var pendingProjects: [URL] = []
    private var readyForImports = false
    private var sourceName: String?

    // Finder can deliver documents before the window or editor exists.
    func application(_ sender: NSApplication, openFiles filenames: [String]) {
        let files = filenames.map { URL(fileURLWithPath: $0) }.filter { $0.pathExtension.lowercased() == "drip" }
        pendingProjects.append(contentsOf: files)
        sender.reply(toOpenOrPrint: files.isEmpty ? .failure : .success)
        window?.makeKeyAndOrderFront(nil)
        sendProjects()
    }

    private func sendProjects() {
        guard readyForImports else { return }
        for url in pendingProjects {
            do {
                let source = try String(contentsOf: url, encoding: .utf8)
                web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('drip-open',{detail:{source,name}}))",
                    arguments: ["source": source, "name": url.lastPathComponent], in: nil, in: .page)
            } catch { NSApp.presentError(error) }
        }
        pendingProjects.removeAll()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "save")
        config.userContentController.add(self, name: "share")
        config.userContentController.add(self, name: "importsReady")
        if !pendingProjects.isEmpty {
            config.userContentController.addUserScript(WKUserScript(
                source:"window.dripImporting=true", injectionTime:.atDocumentStart, forMainFrameOnly:true))
        }
        if testing { config.websiteDataStore = .nonPersistent() }
        if checkingResume {
            config.userContentController.addUserScript(WKUserScript(
                source:"window.dripCheckResume = true", injectionTime:.atDocumentStart, forMainFrameOnly:true))
        }
        web = WKWebView(frame:.zero, configuration:config)
        // WebKit's preview gesture can claim a stationary Force Click before
        // a drag starts. Leave the whole press to the drawing configuration.
        web.allowsLinkPreview = false
        web.pressureConfiguration = NSPressureConfiguration(pressureBehavior: .primaryGeneric)
        web.allowedTouchTypes = .indirect
        web.wantsRestingTouches = true
        web.uiDelegate = self
        web.navigationDelegate = self
        web.allowsMagnification = false
        let screen = NSScreen.main?.visibleFrame.size ?? NSSize(width:1440,height:900)
        let rect = NSRect(x:0,y:0,width:min(1460,screen.width*0.94),height:min(960,screen.height*0.89))
        window = CanvasWindow(contentRect:rect,styleMask:[.titled,.closable,.miniaturizable,.resizable],backing:.buffered,defer:false)
        window.title = "Drip"
        window.minSize = NSSize(width:760,height:595)
        window.isReleasedWhenClosed = false
        window.contentView = web
        window.studio = web
        window.center()
        makeMenu()
        if !testing && !checkingResume {
            window.setFrameAutosaveName("DripStudio")
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps:true)
        }
        web.loadFileURL(page, allowingReadAccessTo:page)
        if testing || checkingResume {
            DispatchQueue.main.asyncAfter(deadline:.now()+(checkingResume ? 300 : 18)) {
                print("Drip WebKit launch timed out")
                exit(1)
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender:NSApplication) -> NSApplication.TerminateReply {
        // A page whose process has ended has nothing left to write.
        guard pageAlive else { return .terminateNow }
        quitting = true
        // A rejected or stalled write must not look like a successful quit.
        var replied = false
        func finish(_ saved:Bool) {
            guard !replied else { return }
            replied = true
            if !saved {
                let alert = NSAlert()
                alert.messageText = "Drip couldn’t confirm your last save."
                alert.informativeText = "Keep painting to save a project copy, or quit and risk losing your latest changes."
                alert.addButton(withTitle:"Keep Painting")
                alert.addButton(withTitle:"Quit Anyway")
                if alert.runModal() == .alertFirstButtonReturn {
                    self.quitting = false
                    self.window.makeKeyAndOrderFront(nil)
                    sender.reply(toApplicationShouldTerminate:false)
                    // The page can end while quitting holds back its reload.
                    // A page that is still running keeps its unsaved work.
                    if !self.pageAlive { self.recoverPage() }
                    return
                }
            }
            sender.reply(toApplicationShouldTerminate:true)
        }
        DispatchQueue.main.asyncAfter(deadline:.now()+8) { finish(false) }
        web.callAsyncJavaScript("return window.dripFlush ? await window.dripFlush() : true",
            arguments:[:],in:nil,in:.page) { result in
            switch result {
            case .success(let value): finish(value as? Bool == true)
            case .failure: finish(false)
            }
        }
        return .terminateLater
    }

    private func makeMenu() {
        let bar = NSMenu()
        func menu(_ title:String) -> NSMenu {
            let submenu = NSMenu(title:title)
            let item = bar.addItem(withTitle:title,action:nil,keyEquivalent:"")
            item.submenu = submenu
            return submenu
        }
        func item(_ menu:NSMenu, _ title:String, _ key:String, _ command:String, shift:Bool = false) {
            let i = menu.addItem(withTitle:title,action:#selector(action(_:)),keyEquivalent:key)
            i.target = self
            i.representedObject = command
            if shift { i.keyEquivalentModifierMask = [.command,.shift] }
        }
        let app = menu("Drip")
        app.addItem(withTitle:"About Drip",action:#selector(NSApplication.orderFrontStandardAboutPanel(_:)),keyEquivalent:"")
        app.addItem(.separator())
        app.addItem(withTitle:"Hide Drip",action:#selector(NSApplication.hide(_:)),keyEquivalent:"h")
        app.addItem(withTitle:"Quit Drip",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        let file = menu("File")
        item(file,"New Painting…","n","new")
        item(file,"Open Project…","o","open")
        item(file,"Save Project Copy…","s","save")
        item(file,"Export Image…","e","png")
        file.addItem(.separator())
        file.addItem(withTitle:"Close",action:#selector(NSWindow.performClose(_:)),keyEquivalent:"w")
        let edit = menu("Edit")
        item(edit,"Undo","z","undo")
        item(edit,"Redo","z","redo",shift:true)
        edit.addItem(.separator())
        for (title,key,selector) in [("Cut","x","cut:"),("Copy","c","copy:"),("Paste","v","paste:"),("Select All","a","selectAll:")] {
            edit.addItem(withTitle:title,action:Selector(selector),keyEquivalent:key)
        }
        let view = menu("View")
        item(view,"Zoom In","=","in")
        item(view,"Zoom Out","-","out")
        item(view,"Fit Canvas","0","fit")
        item(view,"Timelapse","","replay")
        let help = menu("Help")
        item(help,"Studio Guide","?","help")
        NSApp.mainMenu = bar
    }

    @objc func action(_ sender:NSMenuItem) {
        guard let cmd = sender.representedObject as? String else { return }
        if cmd == "open" {
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [paintingType, .json]
            panel.beginSheetModal(for:window) { result in
                guard result == .OK, let url=panel.url else { return }
                self.pendingProjects.append(url)
                self.sendProjects()
            }
            return
        }
        web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('drip-command',{detail:'\(cmd)'}))")
    }

    func webView(_ webView:WKWebView, runOpenPanelWith parameters:WKOpenPanelParameters,
        initiatedByFrame frame:WKFrameInfo, completionHandler:@escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.beginSheetModal(for:window) { res in completionHandler(res == .OK ? panel.urls : nil) }
    }

    func panel(_ sender: Any, validate url: URL) throws {
        if let name = sourceName, url.lastPathComponent.caseInsensitiveCompare(name) == .orderedSame ||
            FileManager.default.fileExists(atPath: url.path) {
            throw NSError(domain: "Drip", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Choose a new filename for this copy.",
                NSLocalizedRecoverySuggestionErrorKey: "Drip keeps the original project unchanged."
            ])
        }
    }

    func userContentController(_ controller:WKUserContentController, didReceive message:WKScriptMessage) {
        guard message.frameInfo.isMainFrame, isPage(message.frameInfo.request.url) else { return }
        if message.name == "importsReady" {
            readyForImports = true
            controller.removeAllUserScripts()
            sendProjects()
            return
        }
        guard let body=message.body as? [String:String], let name=body["name"], let url=body["data"],
            let comma=url.firstIndex(of:","), let data=Data(base64Encoded:String(url[url.index(after:comma)...])) else {return}
        if message.name == "share" {
            guard let image = NSImage(data: data) else { return }
            let picker = NSSharingServicePicker(items: [image])
            let anchor = NSRect(x: web.bounds.maxX - 90, y: web.isFlipped ? 48 : web.bounds.maxY - 48,
                                width: 64, height: 1)
            picker.show(relativeTo: anchor, of: web, preferredEdge: .minY)
            return
        }
        let panel=NSSavePanel()
        panel.nameFieldStringValue=name.replacingOccurrences(of:"/",with:"-")
        let project = name.lowercased().hasSuffix(".drip")
        if project {
            sourceName = body["original"] ?? ""
            panel.allowedContentTypes = [paintingType]
            panel.delegate = self
            panel.prompt = "Save Copy"
            panel.message = "Choose a new filename for this editable copy. The original stays unchanged."
        }
        panel.beginSheetModal(for:window) { result in
            self.sourceName = nil
            guard result == .OK,let location=panel.url else {return}
            do { try data.write(to:location,options: project ? .withoutOverwriting : .atomic) }
            catch { NSApp.presentError(error) }
        }
    }

    // A dropped file would otherwise replace the studio and run with its
    // storage and save handler. Only the bundled page may be the main frame.
    private func isPage(_ url:URL?) -> Bool {
        url?.isFileURL == true && url?.standardizedFileURL.path == page.standardizedFileURL.path
    }

    func webView(_ webView:WKWebView, decidePolicyFor action:WKNavigationAction,
        decisionHandler:@escaping (WKNavigationActionPolicy)->Void) {
        let main = action.targetFrame?.isMainFrame != false
        decisionHandler(action.request.url?.isFileURL == true && (!main || isPage(action.request.url)) ? .allow : .cancel)
    }

    // WebKit ends the page's process after a crash or under memory
    // pressure, which leaves an empty window. The reloaded page restores
    // the painting from its autosave.
    func webViewWebContentProcessDidTerminate(_ webView:WKWebView) {
        pageAlive = false
        readyForImports = false
        guard !testing && !checkingResume && !quitting else { return }
        recoverPage()
    }

    private func recoverPage() {
        if recovery.shouldReload() {
            web.loadFileURL(page, allowingReadAccessTo:page)
            return
        }
        // Reloading a page that keeps crashing would never stop.
        let alert = NSAlert()
        alert.messageText = "Drip keeps stopping"
        alert.informativeText = "The studio stopped three times in a minute. Your painting is kept as of its last autosave."
        alert.addButton(withTitle:"Reload")
        alert.addButton(withTitle:"Quit")
        alert.beginSheetModal(for:window) { response in
            if response == .alertFirstButtonReturn {
                self.recovery.reset()
                self.web.loadFileURL(self.page, allowingReadAccessTo:self.page)
            } else {
                NSApp.terminate(nil)
            }
        }
    }

    func webView(_ webView:WKWebView, didFinish navigation:WKNavigation!) {
        pageAlive = true
        if checkingResume {
            webView.callAsyncJavaScript("return await window.dripResumeTest", arguments:[:],in:nil,in:.page) {result in
                switch result {
                case .success(let value): print("WebKit resume check:",value); exit(0)
                case .failure(let error): print(error); exit(1)
                }
            }
            return
        }
        guard testing else {return}
        webView.callAsyncJavaScript("""
          for (let i=0;i<80 && !document.querySelector('.art');i++) await new Promise(r=>setTimeout(r,100))
          const layer=document.querySelector('.stack canvas:last-child')
          if(!layer) throw Error(document.body.innerText || 'no canvas')
          const pixels=layer.getContext('2d').getImageData(620,400,600,400).data
          if(!pixels.some(c=>c)) throw Error('missing sample')
          const surface=document.querySelector('.surface')
          const r=layer.getBoundingClientRect()
          surface.setPointerCapture=()=>{}
          document.querySelector('.segments button:last-child').click()
          await Promise.resolve()
          for (const type of ['pointerdown','pointermove','pointerup']) {
            surface.dispatchEvent(new PointerEvent(type,{bubbles:true,clientX:r.x+50,clientY:r.y+50,pointerId:1,pointerType:'pen',pressure:0.8}))
          }
          await new Promise(r=>setTimeout(r,150))
          if(document.querySelector('[aria-label=Undo]').disabled)throw Error('pen stroke failed')
          return [document.title, layer.width, layer.height, document.querySelector('.color-name').textContent, document.querySelector('[aria-label=Undo]').disabled]
        """, arguments:[:],in:nil,in:.page) {result in
            switch result {
            case .success(let value): print("WebKit smoke test:",value); exit(0)
            case .failure(let error): print(error); exit(1)
            }
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
// The launch tests must never take focus from whoever is using this Mac.
let quiet = ["--smoke-test", "--check-resume"].contains { CommandLine.arguments.contains($0) }
app.setActivationPolicy(quiet ? .prohibited : .regular)
app.delegate = delegate
app.run()
