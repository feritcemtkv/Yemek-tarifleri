import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Paylaş menüsü: Instagram'da "Paylaş → Tariflerim" denince gönderi bağlantısını
/// Surface'taki kuyruğa ekler. Claude videoyu izleyip tarifi çıkarır, tarif uygulamada belirir.
final class ShareViewController: UIViewController {
    private let model = PaylasModel()

    override func viewDidLoad() {
        super.viewDidLoad()
        model.kapat = { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        }
        let ekran = UIHostingController(rootView: PaylasEkrani(model: model))
        addChild(ekran)
        ekran.view.frame = view.bounds
        ekran.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(ekran.view)
        ekran.didMove(toParent: self)

        Task { await model.baglantiyiBul(extensionContext?.inputItems as? [NSExtensionItem] ?? []) }
    }
}

@MainActor
final class PaylasModel: ObservableObject {
    enum Durum: Equatable { case hazirlaniyor, girisGerekli, hazir, gonderiliyor, gonderildi, hata(String) }

    @Published var durum: Durum = .hazirlaniyor
    @Published var baglanti: String = ""
    @Published var eposta: String = Anahtarlik.oku("eposta") ?? ""
    @Published var sifre: String = ""
    var kapat: () -> Void = {}

    func baglantiyiBul(_ ogeler: [NSExtensionItem]) async {
        var bulunan: String?
        for oge in ogeler {
            for ek in oge.attachments ?? [] {
                if ek.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let url = try? await ek.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL {
                    bulunan = url.absoluteString
                } else if ek.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                          let metin = try? await ek.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
                    bulunan = Self.ilkBaglanti(metin) ?? bulunan
                }
                if bulunan != nil { break }
            }
            if bulunan == nil, let metin = oge.attributedContentText?.string { bulunan = Self.ilkBaglanti(metin) }
            if bulunan != nil { break }
        }
        guard let bulunan else {
            durum = .hata("Paylaşılan içerikte bir bağlantı bulunamadı.")
            return
        }
        baglanti = bulunan
        durum = (Anahtarlik.oku("eposta") != nil && Anahtarlik.oku("sifre") != nil) ? .hazir : .girisGerekli
    }

    static func ilkBaglanti(_ metin: String) -> String? {
        let bulucu = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
        let aralik = NSRange(metin.startIndex..., in: metin)
        return bulucu?.firstMatch(in: metin, range: aralik)?.url?.absoluteString
    }

    func gonder() async {
        let kayitliEposta = Anahtarlik.oku("eposta"), kayitliSifre = Anahtarlik.oku("sifre")
        let e = durum == .girisGerekli ? eposta.trimmingCharacters(in: .whitespaces) : (kayitliEposta ?? "")
        let s = durum == .girisGerekli ? sifre : (kayitliSifre ?? "")
        guard !e.isEmpty, !s.isEmpty else { durum = .girisGerekli; return }
        let oncekiDurum = durum
        durum = .gonderiliyor
        do {
            let belirtec = try await Sunucu.giris(eposta: e, sifre: s)
            Anahtarlik.yaz("eposta", e)
            Anahtarlik.yaz("sifre", s)
            try await Sunucu.istekEkle(url: baglanti, belirtec: belirtec)
            durum = .gonderildi
            try? await Task.sleep(for: .seconds(1.4))
            kapat()
        } catch Sunucu.Hata.girisReddedildi {
            Anahtarlik.sil("sifre")
            durum = oncekiDurum == .girisGerekli ? .hata("E-posta veya şifre yanlış.") : .girisGerekli
        } catch {
            durum = .hata((error as? LocalizedError)?.errorDescription ?? "Sunucuya ulaşılamadı. Biraz sonra tekrar dene.")
        }
    }
}

struct PaylasEkrani: View {
    @ObservedObject var model: PaylasModel
    @FocusState private var odak: Alan?
    enum Alan { case eposta, sifre }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(model.baglanti.isEmpty ? "Bağlantı aranıyor…" : model.baglanti)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .textSelection(.enabled)
                } header: {
                    Text("Paylaşılan gönderi")
                } footer: {
                    Text("Surface videoyu indirir. Açıklamada tarif varsa Türkçeye çevrilir, yoksa Claude videoyu izleyip tarifi çıkarır. Birkaç dakika içinde Tariflerim'de görünür.")
                }

                if model.durum == .girisGerekli || isGirisHatasi {
                    Section("Tariflerim hesabı") {
                        TextField("E-posta", text: $model.eposta)
                            .textContentType(.username)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($odak, equals: .eposta)
                        SecureField("Şifre", text: $model.sifre)
                            .textContentType(.password)
                            .focused($odak, equals: .sifre)
                            .onSubmit { Task { await model.gonder() } }
                    }
                }

                if case .hata(let mesaj) = model.durum {
                    Section { Label(mesaj, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
                }

                if model.durum == .gonderildi {
                    Section { Label("Gönderildi. Tarif hazır olunca uygulamada görünecek.", systemImage: "checkmark.circle.fill").foregroundStyle(.green) }
                }
            }
            .navigationTitle("Tarif ekle")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Vazgeç") { model.kapat() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if model.durum == .gonderiliyor {
                        ProgressView()
                    } else {
                        Button("Gönder") { Task { await model.gonder() } }
                            .bold()
                            .disabled(!gonderilebilir)
                    }
                }
            }
            .onChange(of: model.durum) { _, yeni in
                if yeni == .girisGerekli { odak = model.eposta.isEmpty ? .eposta : .sifre }
            }
        }
    }

    private var isGirisHatasi: Bool {
        if case .hata(let m) = model.durum { return m.contains("şifre") }
        return false
    }

    private var gonderilebilir: Bool {
        switch model.durum {
        case .hazir: return !model.baglanti.isEmpty
        case .girisGerekli: return !model.baglanti.isEmpty && !model.eposta.isEmpty && !model.sifre.isEmpty
        case .hata: return !model.baglanti.isEmpty && (Anahtarlik.oku("sifre") != nil || !model.sifre.isEmpty)
        default: return false
        }
    }
}

// MARK: - Sunucu

enum Sunucu {
    static let adres = URL(string: "https://surface.tail719fe2.ts.net/")!

    enum Hata: LocalizedError {
        case girisReddedildi, sunucu(String)
        var errorDescription: String? {
            switch self {
            case .girisReddedildi: return "E-posta veya şifre yanlış."
            case .sunucu(let m): return m
            }
        }
    }

    static func giris(eposta: String, sifre: String) async throws -> String {
        let cevap = try await istek("api/collections/users/auth-with-password",
                                    govde: ["identity": eposta, "password": sifre], belirtec: nil)
        guard let belirtec = cevap["token"] as? String else { throw Hata.girisReddedildi }
        return belirtec
    }

    static func istekEkle(url: String, belirtec: String) async throws {
        _ = try await istek("api/collections/istekler/records",
                            govde: ["url": url, "metin": "", "durum": "bekliyor"], belirtec: belirtec)
    }

    private static func istek(_ yol: String, govde: [String: Any], belirtec: String?) async throws -> [String: Any] {
        var r = URLRequest(url: adres.appendingPathComponent(yol), timeoutInterval: 25)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let belirtec { r.setValue(belirtec, forHTTPHeaderField: "Authorization") }
        r.httpBody = try JSONSerialization.data(withJSONObject: govde)
        let (veri, yanit) = try await URLSession.shared.data(for: r)
        let kod = (yanit as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: veri)) as? [String: Any] ?? [:]
        switch kod {
        case 200..<300: return json
        case 400 where yol.contains("auth-with-password"): throw Hata.girisReddedildi
        case 429: throw Hata.sunucu("Çok fazla deneme yapıldı. Bir dakika sonra tekrar dene.")
        default: throw Hata.sunucu(json["message"] as? String ?? "Sunucu hatası (\(kod)).")
        }
    }
}

// MARK: - Anahtarlık (e-posta ve şifre yalnızca bu cihazın anahtarlığında saklanır)

enum Anahtarlik {
    private static let servis = "Tariflerim.Paylas"

    static func oku(_ ad: String) -> String? {
        let sorgu: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: servis,
                                    kSecAttrAccount as String: ad, kSecReturnData as String: true]
        var sonuc: AnyObject?
        guard SecItemCopyMatching(sorgu as CFDictionary, &sonuc) == errSecSuccess, let veri = sonuc as? Data else { return nil }
        return String(data: veri, encoding: .utf8)
    }

    static func yaz(_ ad: String, _ deger: String) {
        sil(ad)
        let oge: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: servis,
                                  kSecAttrAccount as String: ad, kSecValueData as String: Data(deger.utf8),
                                  kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock]
        SecItemAdd(oge as CFDictionary, nil)
    }

    static func sil(_ ad: String) {
        let sorgu: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: servis,
                                    kSecAttrAccount as String: ad]
        SecItemDelete(sorgu as CFDictionary)
    }
}
