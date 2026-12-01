import SwiftUI
import WebKit

/// Web görünümünün durumunu SwiftUI'ye taşır (yükleniyor, hata).
@MainActor
final class WebDurumu: ObservableObject {
    @Published var yukleniyor = true
    @Published var ilkYuklemeBitti = false
    @Published var hata: String?
    weak var webView: WKWebView?

    func yenidenDene() {
        hata = nil
        if let webView, webView.url != nil {
            webView.reload()
        } else {
            webView?.load(URLRequest(url: Ayarlar.sunucu))
        }
    }
}

/// Tariflerim sitesini tam ekran gösteren web görünümü.
/// - Sitenin kendisi açılır; site güncellenince uygulama da güncellenmiş olur.
/// - Videolar sayfanın içinde oynar.
/// - Başka sitelere (Instagram vb.) giden bağlantılar Safari'de / ilgili uygulamada açılır.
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

        let web = WKWebView(frame: .zero, configuration: ayar)
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.allowsBackForwardNavigationGestures = true
        web.scrollView.contentInsetAdjustmentBehavior = .never   // güvenli alanları site (CSS) yönetir
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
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

    final class Koordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let durum: WebDurumu
        init(durum: WebDurumu) { self.durum = durum }

        @objc func cekYenile(_ kontrol: UIRefreshControl) {
            durum.webView?.reload()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { kontrol.endRefreshing() }
        }

        private func bizimSite(_ url: URL?) -> Bool {
            guard let host = url?.host else { return true }   // about:blank, data: vb.
            return host == Ayarlar.sunucu.host
        }

        func webView(_ webView: WKWebView, decidePolicyFor eylem: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = eylem.request.url else { return decisionHandler(.allow) }
            if bizimSite(url) || url.scheme == "blob" || url.scheme == "data" {
                decisionHandler(.allow)
            } else {
                // Instagram, kaynak bağlantıları vb. uygulamanın dışında açılsın.
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
            }
        }

        // target="_blank" bağlantılar (ör. "Kaynağı aç")
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for eylem: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = eylem.request.url {
                if bizimSite(url) { webView.load(eylem.request) } else { UIApplication.shared.open(url) }
            }
            return nil
        }

        // Sitedeki "silinsin mi?" gibi onay pencereleri dialog öğesiyle yapılıyor; alert/confirm yine de desteklensin.
        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage mesaj: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            sor(mesaj, iptal: false) { _ in completionHandler() }
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage mesaj: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            sor(mesaj, iptal: true, sonuc: completionHandler)
        }

        private func sor(_ mesaj: String, iptal: Bool, sonuc: @escaping (Bool) -> Void) {
            let uyari = UIAlertController(title: nil, message: mesaj, preferredStyle: .alert)
            if iptal { uyari.addAction(UIAlertAction(title: "Vazgeç", style: .cancel) { _ in sonuc(false) }) }
            uyari.addAction(UIAlertAction(title: "Tamam", style: .default) { _ in sonuc(true) })
            let sahne = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            var ust = sahne?.keyWindow?.rootViewController
            while let sunulan = ust?.presentedViewController { ust = sunulan }
            ust?.present(uyari, animated: true)
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            Task { @MainActor in durum.yukleniyor = true }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            Task { @MainActor in
                durum.yukleniyor = false
                durum.ilkYuklemeBitti = true
                durum.hata = nil
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            hataGoster(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            hataGoster(error)
        }

        private func hataGoster(_ error: Error) {
            let kod = (error as NSError).code
            if kod == NSURLErrorCancelled { return }
            Task { @MainActor in
                durum.yukleniyor = false
                durum.hata = kod == NSURLErrorNotConnectedToInternet
                    ? "İnternet bağlantısı yok. Bağlanınca tekrar dene."
                    : "Sunucu şu an cevap vermiyor. Surface açık mı?"
            }
        }

        // Web içeriği çökerse (bellek baskısı) sayfayı yeniden yükle.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            webView.reload()
        }
    }
}
