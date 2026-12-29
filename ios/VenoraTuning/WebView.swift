import SwiftUI
import WebKit

/// WKWebView, die die gebündelte Web-App (index.html + js/) lädt.
/// Die Web-App bleibt unverändert; Bluetooth läuft über die native Brücke `BluetoothBridge`
/// (window.__VENORA_BLUETOOTH__), die per UserScript vor dem Laden injiziert wird.
final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private let bridge = BluetoothBridge()
    private var webView: WKWebView!

    private static let background = UIColor(red: 0.027, green: 0.035, blue: 0.051, alpha: 1)

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.background

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.add(bridge, contentWorld: .page, name: "venoraBLE")
        config.userContentController.addUserScript(
            WKUserScript(
                source: BridgeScript.source,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true,
                in: .page
            )
        )

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = Self.background
        webView.scrollView.backgroundColor = Self.background
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsBackForwardNavigationGestures = false
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        bridge.attach(webView: webView)
        loadStartPage()
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    // MARK: - Startseite

    private static var bundledIndex: URL? {
        Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "web")
    }

    private func loadStartPage() {
        // Offline-fähig: die komplette Web-App liegt in der App (web/). Kein Server, kein HTTPS nötig.
        if let url = Self.bundledIndex {
            webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
            return
        }
        // Notfall-Fallback (falls das Bundle unvollständig ist): Online-Version laden.
        if let url = URL(string: "https://venoratuning.duckdns.org/?app=1") {
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
        }
    }

    // MARK: - Navigation

    private func isAllowedLocal(_ url: URL) -> Bool {
        guard url.isFileURL, let index = Self.bundledIndex else { return false }
        let dir = index.deletingLastPathComponent().standardizedFileURL.path
        let path = url.standardizedFileURL.path
        return path == dir || path.hasPrefix(dir + "/")
    }

    private func isAllowedRemote(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https", let host = url.host?.lowercased() else { return false }
        return host == "venoratuning.duckdns.org" || host == "www.venoratuning.duckdns.org"
    }

    private func openExternally(_ url: URL) {
        let scheme = url.scheme?.lowercased() ?? ""
        guard ["http", "https", "mailto", "tel"].contains(scheme) else { return }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" || scheme == "data" || scheme == "blob" {
            decisionHandler(.allow)
            return
        }
        if isAllowedLocal(url) || isAllowedRemote(url) {
            decisionHandler(.allow)
            return
        }
        if navigationAction.targetFrame?.isMainFrame ?? true {
            openExternally(url)
        }
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Links mit target="_blank": im gleichen WebView laden (interne Ziele) bzw. extern öffnen.
        if let url = navigationAction.request.url {
            if isAllowedRemote(url) || isAllowedLocal(url) {
                webView.load(URLRequest(url: url))
            } else {
                openExternally(url)
            }
        }
        return nil
    }
}

/// SwiftUI-Hülle für den WebViewController (füllt den gesamten Bildschirm;
/// Safe-Area berücksichtigt die Seite selbst per CSS `env(safe-area-inset-*)`).
struct WebView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> WebViewController {
        WebViewController()
    }

    func updateUIViewController(_ uiViewController: WebViewController, context: Context) {}
}
