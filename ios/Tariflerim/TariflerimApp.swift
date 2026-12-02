import SwiftUI
import AVFoundation

/// Tarif sunucusunun adresi. Uygulama bu siteyi açar; paylaş menüsü de istekleri buraya gönderir.
enum Ayarlar {
    static let sunucu = URL(string: "https://surface.tail719fe2.ts.net/")!
}

@main
struct TariflerimApp: App {
    init() {
        // Telefon sessizdeyken de tarif videolarının sesi çıksın.
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
    }

    var body: some Scene {
        WindowGroup {
            AnaEkran()
        }
    }
}

struct AnaEkran: View {
    @StateObject private var durum = WebDurumu()
    @Environment(\.scenePhase) private var sahne

    var body: some View {
        ZStack {
            TarifWebView(durum: durum)
                .ignoresSafeArea()

            if durum.yukleniyor && !durum.ilkYuklemeBitti {
                ProgressView()
                    .controlSize(.large)
                    .tint(.accentColor)
            }

            if let hata = durum.hata {
                BaglantiHatasi(mesaj: hata) { durum.yenidenDene() }
            }
        }
        .background(Color("Arkaplan").ignoresSafeArea())
        .preferredColorScheme(.light)
        .onChange(of: sahne) { _, yeni in
            // Uygulamaya dönünce hata ekranındaysak yeniden dene.
            if yeni == .active, durum.hata != nil { durum.yenidenDene() }
        }
    }
}

struct BaglantiHatasi: View {
    let mesaj: String
    let tekrar: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: "wifi.exclamationmark")
                .font(.system(size: 44))
                .foregroundStyle(.secondary)
            Text("Tariflere ulaşılamadı")
                .font(.title3.bold())
            Text(mesaj)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Tekrar dene", action: tekrar)
                .buttonStyle(.borderedProminent)
                .padding(.top, 4)
        }
        .padding(28)
        .frame(maxWidth: 420)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20))
        .padding()
    }
}
