import AVFoundation
import Capacitor
import UIKit
import WebKit

/// The staff app in a native shell, for the music (docs/IPAD-APP.md).
///
/// Capacitor's web view already lets media start with sound without a tap
/// (`mediaTypesRequiringUserActionForPlayback = []`). On top of that, this keeps YouTube playing
/// when the iPad switches apps or locks: iOS pauses video when an app goes to the background, so
/// the YouTube frame is told to start again, but only while the web app says music should be
/// playing (`window.webkit.messageHandlers.music`, sent by lib/client/native-shell.ts). A pause
/// staff asked for is never undone.
final class MainViewController: CAPBridgeViewController {
    private var musicActive = false
    private var shouldPlay = false
    private var inBackground = false
    /// The YouTube player's frame, which reports itself when it loads (see `YouTubeFrameScript`).
    private var youtubeFrame: WKFrameInfo?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        // Added here, not in webViewConfiguration(for:): Capacitor swaps in its own content
        // controller after that runs. By now the web view exists and nothing has loaded yet.
        if let content = webView?.configuration.userContentController {
            // Every frame, because the YouTube player is a cross-origin iframe; the script does
            // nothing anywhere but YouTube.
            content.addUserScript(WKUserScript(source: YouTubeFrameScript.source, injectionTime: .atDocumentStart, forMainFrameOnly: false))
            let proxy = WeakMessageHandler(self)
            content.add(proxy, name: "music")
            content.add(proxy, name: "ytFrame")
            if SmokeTest.isOn {
                content.add(proxy, name: "smoke")
            }
        }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(didEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(willEnterForeground), name: UIApplication.willEnterForegroundNotification, object: nil)
        center.addObserver(self, selector: #selector(audioInterruption(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        if SmokeTest.isOn {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
                self?.webView?.loadHTMLString(SmokeTest.page, baseURL: URL(string: "https://app.8balllounge.com.au/"))
            }
        }
    }

    // MARK: - Messages from the page

    fileprivate func receive(_ message: WKScriptMessage) {
        switch message.name {
        case "music":
            guard let body = message.body as? [String: Any] else { return }
            musicActive = (body["active"] as? Bool) ?? false
            shouldPlay = musicActive && ((body["shouldPlay"] as? Bool) ?? false)
            // The playing iPad stays awake while there's music; any other iPad locks as usual.
            UIApplication.shared.isIdleTimerDisabled = musicActive && shouldPlay
            pushStateToYouTube()
        case "ytFrame":
            youtubeFrame = message.frameInfo
            pushStateToYouTube()
        case "smoke":
            SmokeTest.log("\(message.body) bg=\(inBackground)")
        default:
            break
        }
    }

    // MARK: - Background

    @objc private func didEnterBackground() {
        inBackground = true
        guard shouldPlay else { return }
        // A little time to get the music going again before iOS suspends the app. Once audio is
        // playing, the audio background mode keeps it running.
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Keep the music playing") { [weak self] in
            self?.endBackgroundTask()
        }
        pushStateToYouTube()
        for delay in [0.3, 1.0, 2.5, 5.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.resume() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in self?.endBackgroundTask() }
    }

    @objc private func willEnterForeground() {
        inBackground = false
        endBackgroundTask()
        pushStateToYouTube()
        resume()
    }

    @objc private func audioInterruption(_ note: Notification) {
        // A call or another app took the audio; when it hands it back, carry on.
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              AVAudioSession.InterruptionType(rawValue: raw) == .ended else { return }
        try? AVAudioSession.sharedInstance().setActive(true)
        resume()
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    // MARK: - Talking to the YouTube frame

    private func pushStateToYouTube() {
        let state = "{\"shouldPlay\":\(shouldPlay),\"background\":\(inBackground)}"
        runInYouTube("window.__8bl && window.__8bl.set(\(state))")
    }

    private func resume() {
        guard shouldPlay else { return }
        runInYouTube("window.__8bl && window.__8bl.resume()")
    }

    private func runInYouTube(_ js: String) {
        guard let frame = youtubeFrame, let webView = webView else { return }
        webView.evaluateJavaScript(js, in: frame, in: .page) { _ in }
    }
}

/// `WKUserContentController` keeps its handlers strongly; this stops it keeping the view controller.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: MainViewController?
    init(_ target: MainViewController) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.receive(message)
    }
}

/// Runs inside the YouTube player's frame (and does nothing in any other frame).
enum YouTubeFrameScript {
    static let source = #"""
    (function () {
      if (!/(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname) || window.__8bl) return;
      var state = { shouldPlay: false, background: false };

      // YouTube's player treats a hidden page as a background tab and may pause or slow down. The
      // app is what goes to the background here, so the player is always told it's on screen.
      try {
        var proto = Document.prototype;
        Object.defineProperty(proto, "hidden", { configurable: true, get: function () { return false; } });
        Object.defineProperty(proto, "webkitHidden", { configurable: true, get: function () { return false; } });
        Object.defineProperty(proto, "visibilityState", { configurable: true, get: function () { return "visible"; } });
        document.addEventListener("visibilitychange", function (e) { e.stopImmediatePropagation(); }, true);
        document.addEventListener("webkitvisibilitychange", function (e) { e.stopImmediatePropagation(); }, true);
      } catch (e) {}

      function video() { return document.querySelector("video"); }

      // Starts the video again if it should be playing and isn't. Never touches one that ended:
      // the page moves on to the next track itself.
      function resume() {
        var v = video();
        if (!v || !state.shouldPlay || !v.paused || v.ended) return;
        var p = v.play();
        if (p && p.catch) p.catch(function () {});
      }

      // iOS pauses video when the app goes to the background. Wait a moment before resuming, so a
      // pause staff asked for (which turns shouldPlay off) arrives first and wins.
      document.addEventListener("pause", function (e) {
        if (state.background && state.shouldPlay) setTimeout(resume, 800);
      }, true);
      // A new track loaded while in the background may not start by itself.
      document.addEventListener("loadeddata", function () {
        if (state.background && state.shouldPlay) setTimeout(resume, 300);
      }, true);
      setInterval(function () { if (state.background) resume(); }, 2000);

      window.__8bl = {
        set: function (s) {
          for (var k in s) state[k] = s[k];
          if (state.background && state.shouldPlay) resume();
        },
        resume: resume
      };

      function ready() {
        try { window.webkit.messageHandlers.ytFrame.postMessage("ready"); } catch (e) {}
      }
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready); else ready();
    })();
    """#
}

/// Launch with `-MusicSmokeTest` to load a bare YouTube player instead of the app and log its state
/// every two seconds (Xcode console, or `log stream`), to check autoplay and background playback.
enum SmokeTest {
    static var isOn: Bool { ProcessInfo.processInfo.arguments.contains("-MusicSmokeTest") }

    /// Appends to Library/Caches/smoke.log in the app's container (the unified log hides the text).
    static func log(_ line: String) {
        guard let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return }
        let file = dir.appendingPathComponent("smoke.log")
        let stamp = ISO8601DateFormatter().string(from: Date())
        let data = Data("\(stamp) \(line)\n".utf8)
        if let handle = try? FileHandle(forWritingTo: file) {
            handle.seekToEndOfFile()
            handle.write(data)
            try? handle.close()
        } else {
            try? data.write(to: file)
        }
    }

    static let page = #"""
    <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="referrer" content="strict-origin-when-cross-origin"></head>
    <body style="margin:0;background:#000"><div id="p"></div>
    <script>
      function log(m) { try { webkit.messageHandlers.smoke.postMessage(m); } catch (e) {} }
      var tag = document.createElement("script"); tag.src = "https://www.youtube.com/iframe_api"; document.head.appendChild(tag);
      var player;
      function onYouTubeIframeAPIReady() {
        player = new YT.Player("p", {
          width: 320, height: 180, videoId: "dQw4w9WgXcQ",
          playerVars: { playsinline: 1, autoplay: 1, controls: 0, origin: location.origin },
          events: {
            onReady: function () { log("ready"); player.playVideo(); webkit.messageHandlers.music.postMessage({ active: true, shouldPlay: true }); },
            onStateChange: function (e) { log("state " + e.data); },
            onError: function (e) { log("error " + e.data); }
          }
        });
      }
      setInterval(function () {
        if (!player || !player.getPlayerState) return;
        var d = player.getVideoData ? player.getVideoData() : {};
        log("tick state=" + player.getPlayerState() + " t=" + Math.round(player.getCurrentTime()) + " v=" + (d.video_id || "?") + " vis=" + document.visibilityState);
      }, 2000);
      // In the background: change track after 12 s (as the app does when a song ends), then at 30 s
      // do what a staff Pause does (shouldPlay off, then pause), which must stay paused.
      var phased = false;
      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState !== "hidden" || phased) return;
        phased = true;
        setTimeout(function () { log("next track"); player.loadVideoById("9bZkp7q19f0"); }, 12000);
        setTimeout(function () {
          log("staff pause");
          webkit.messageHandlers.music.postMessage({ active: true, shouldPlay: false });
          player.pauseVideo();
        }, 30000);
      });
    </script></body></html>
    """#
}
