import SwiftUI
import WebKit
import Network

/// Web görünümünün durumunu SwiftUI'ye taşır (yükleniyor, hata).
@MainActor
final class WebDurumu: ObservableObject {
    @Published var yukleniyor = true
    @Published var ilkYuklemeBitti = false
    @Published var hata: String?
    weak var webView: WKWebView?
    private let ag = NWPathMonitor()

    init() {
        // İnternet geri gelince hata ekranındaysak kendiliğinden yeniden dene.
        ag.pathUpdateHandler = { [weak self] yol in
            guard yol.status == .satisfied else { return }
            Task { @MainActor in if self?.hata != nil { self?.yenidenDene() } }
        }
        ag.start(queue: DispatchQueue(label: "tariflerim.ag"))
    }

    func yenidenDene() {
        hata = nil
        guard let webView else { return }
        if webView.url != nil { webView.reload() } else { webView.load(URLRequest(url: Ayarlar.sunucu)) }
    }
}

/// Tariflerim sitesini tam ekran gösteren web görünümü.
/// - Sitenin kendisi açılır; site güncellenince uygulama da güncellenmiş olur.
/// - Videolar sayfanın içinde oynar; dış bağlantılar (Instagram vb.) ilgili uygulamada açılır.
/// - "Tüm tarifleri indir" gibi indirmeler paylaş menüsüyle kaydedilir.
/// - Site, `window.webkit.messageHandlers.tariflerim` ile titreşim ve "ekran kapanmasın" isteyebilir.
struct TarifWebView: UIViewRepresentable {
    @ObservedObject var durum: WebDurumu

    func makeCoordinator() -> Koordinator { Koordinator(durum: durum) }

    func makeUIView(context: Context) -> WKWebView {
        let ayar = WKWebViewConfiguration()
        ayar.allowsInlineMediaPlayback = true
        ayar.mediaTypesRequiringUserActionForPlayback = .all
        // Info.plist'teki WKAppBoundDomains ile birlikte: service worker (çevrimdışı açılış) çalışsın.
        ayar.limitsNavigationsToAppBoundDomains = true
        ayar.websiteDataStore = .default()
        ayar.applicationNameForUserAgent = "TariflerimiOS"
        ayar.userContentController.add(context.coordinator, name: "tariflerim")

        let web = WKWebView(frame: .zero, configuration: ayar)
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.allowsBackForwardNavigationGestures = true
        web.allowsLinkPreview = false
        web.scrollView.contentInsetAdjustmentBehavior = .never   // güvenli alanları site (CSS) yönetir
        web.backgroundColor = UIColor(named: "Arkaplan")
        web.scrollView.backgroundColor = UIColor(named: "Arkaplan")
        web.isOpaque = true
        #if DEBUG
        if #available(iOS 16.4, *) { web.isInspectable = true }
        #endif

        let yenile = UIRefreshControl()
        yenile.addTarget(context.coordinator, action: #selector(Koordinator.cekYenile(_:)), for: .valueChanged)
        web.scrollView.refreshControl = yenile

        durum.webView = web
        web.load(URLRequest(url: Ayarlar.sunucu))
        return web
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Koordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
        let durum: WebDurumu
        private var indirilenler: [WKDownload: URL] = [:]
        init(durum: WebDurumu) { self.durum = durum }

        // MARK: Çekip yenileme

        @objc func cekYenile(_ kontrol: UIRefreshControl) {
            guard let web = durum.webView else { kontrol.endRefreshing(); return }
            if web.url == nil { web.load(URLRequest(url: Ayarlar.sunucu)) } else { web.reload() }
        }

        private func yenilemeyiBitir(_ web: WKWebView) {
            web.scrollView.refreshControl?.endRefreshing()
        }

        // MARK: Gezinme

        private func bizimSite(_ url: URL?) -> Bool {
            guard let host = url?.host else { return true }   // about:blank, data: vb.
            return host == Ayarlar.sunucu.host
        }

        func webView(_ webView: WKWebView, decidePolicyFor eylem: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            if eylem.shouldPerformDownload { return decisionHandler(.download) }
            guard let url = eylem.request.url else { return decisionHandler(.allow) }
            if bizimSite(url) || url.scheme == "blob" || url.scheme == "data" {
                return decisionHandler(.allow)
            }
            // Dış siteler yalnızca kullanıcı bir bağlantıya dokununca, ilgili uygulamada açılsın.
            if eylem.navigationType == .linkActivated, eylem.targetFrame?.isMainFrame ?? true {
                UIApplication.shared.open(url)
            }
            decisionHandler(.cancel)
        }

        func webView(_ webView: WKWebView, decidePolicyFor yanit: WKNavigationResponse,
                     decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            decisionHandler(yanit.canShowMIMEType ? .allow : .download)
        }

        // target="_blank" bağlantılar (ör. "Kaynağı aç")
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for eylem: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = eylem.request.url {
                if bizimSite(url) { webView.load(eylem.request) } else { UIApplication.shared.open(url) }
            }
            return nil
        }

        // MARK: İndirme ("Tüm tarifleri indir")

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.delegate = self
        }

        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            download.delegate = self
        }

        func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                      suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
            let klasor = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try? FileManager.default.createDirectory(at: klasor, withIntermediateDirectories: true)
            let hedef = klasor.appendingPathComponent(suggestedFilename.isEmpty ? "tarifler.json" : suggestedFilename)
            indirilenler[download] = hedef
            completionHandler(hedef)
        }

        func downloadDidFinish(_ download: WKDownload) {
            guard let dosya = indirilenler.removeValue(forKey: download) else { return }
            let paylas = UIActivityViewController(activityItems: [dosya], applicationActivities: nil)
            sun(paylas, kaynak: durum.webView)
        }

        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            indirilenler.removeValue(forKey: download)
        }

        // MARK: Uyarı pencereleri

        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage mesaj: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            sor(mesaj, iptal: false, web: webView) { _ in completionHandler() }
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage mesaj: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            sor(mesaj, iptal: true, web: webView, sonuc: completionHandler)
        }

        private func sor(_ mesaj: String, iptal: Bool, web: WKWebView, sonuc: @escaping (Bool) -> Void) {
            let uyari = UIAlertController(title: nil, message: mesaj, preferredStyle: .alert)
            if iptal { uyari.addAction(UIAlertAction(title: "Vazgeç", style: .cancel) { _ in sonuc(false) }) }
            uyari.addAction(UIAlertAction(title: "Tamam", style: .default) { _ in sonuc(true) })
            if !sun(uyari, kaynak: web) { sonuc(false) }   // gösterilemezse sayfa beklemede kalmasın
        }

        /// Pencereyi web görünümünün kendi penceresinde gösterir (iPad'de birden çok pencere olabilir).
        @discardableResult
        private func sun(_ vc: UIViewController, kaynak: UIView?) -> Bool {
            var ust = kaynak?.window?.rootViewController
            while let sunulan = ust?.presentedViewController { ust = sunulan }
            guard let ust else { return false }
            if let pop = vc.popoverPresentationController, let kaynak {
                pop.sourceView = kaynak
                pop.sourceRect = CGRect(x: kaynak.bounds.midX, y: kaynak.bounds.midY, width: 1, height: 1)
                pop.permittedArrowDirections = []
            }
            ust.present(vc, animated: true)
            return true
        }

        // MARK: Siteden gelen istekler (titreşim, ekran kapanmasın)

        func userContentController(_ userContentController: WKUserContentController, didReceive mesaj: WKScriptMessage) {
            guard let veri = mesaj.body as? [String: Any], let tur = veri["tur"] as? String else { return }
            switch tur {
            case "titresim":
                switch veri["stil"] as? String {
                case "basari": UINotificationFeedbackGenerator().notificationOccurred(.success)
                case "uyari": UINotificationFeedbackGenerator().notificationOccurred(.warning)
                default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
                }
            case "ekran":
                UIApplication.shared.isIdleTimerDisabled = (veri["acik"] as? Bool) ?? false
            default:
                break
            }
        }

        // MARK: Yükleme durumu

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            Task { @MainActor in durum.yukleniyor = true }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            yenilemeyiBitir(webView)
            Task { @MainActor in
                durum.yukleniyor = false
                durum.ilkYuklemeBitti = true
                durum.hata = nil
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            hataGoster(error, web: webView)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            hataGoster(error, web: webView)
        }

        private func hataGoster(_ error: Error, web: WKWebView) {
            yenilemeyiBitir(web)
            let hata = error as NSError
            Task { @MainActor in durum.yukleniyor = false }
            // Yalnızca gerçek ağ hataları; WebKit'in kendi iptal/indirme bildirimleri (ör. 102) hata sayılmaz.
            guard hata.domain == NSURLErrorDomain, hata.code != NSURLErrorCancelled else { return }
            // Sayfa (önbellekten) zaten açıksa ekranı kapatma; tarifler okunmaya devam etsin.
            if web.url != nil, durum.ilkYuklemeBitti { return }
            Task { @MainActor in
                durum.hata = hata.code == NSURLErrorNotConnectedToInternet
                    ? "İnternet bağlantısı yok. Bağlanınca kendiliğinden yeniden denenecek."
                    : "Sunucu şu an cevap vermiyor. Surface açık mı?"
            }
        }

        // Web içeriği çökerse (bellek baskısı) sayfayı yeniden yükle.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            if webView.url != nil { webView.reload() } else { webView.load(URLRequest(url: Ayarlar.sunucu)) }
        }
    }
}
