# Oyun Listem

Kişisel oyun kütüphanesi: sahip olduğun oyunlar, istek listesi, oynama sırası ve 10 üzerinden puanlı incelemeler.
Steam ile eşitlenir, telefona uygulama gibi kurulur (PWA). Tek kişilik, şifreyle korunan bir sitedir;
Netlify'ın ücretsiz planında çalışır, veritabanı gerektirmez.

![Kütüphane](docs/kutuphane.webp)

| Kanban | Oyun detayı | Ne oynasam? |
| --- | --- | --- |
| ![Kanban](docs/kanban.webp) | ![Oyun detayı](docs/oyun-detayi.webp) | ![Ne oynasam?](docs/ne-oynasam.webp) |

## Özellikler

- **Görünümler:** kapak ızgarası (raf), liste, sürükle-bırak kanban ve istatistik.
- **Steam eşitlemesi** (Ayarlar → Şimdi eşitle, ayrıca her gece): oynama süreleri, son oynama tarihi, aylık oynama
  geçmişi, başarımlar. Son 14 günde açtığın, sırada bekleyen oyunlar otomatik "Oynanıyor" olur (kapatılabilir).
  Steam'de satın aldığın istek listesi oyunları kütüphaneye taşınır.
- **Fiyat takibi:** istek listesindeki Steam oyunlarının güncel fiyatı, indirim oranı ve en düşük fiyatı.
  Bir oyuna hedef fiyat koyarsan fiyat ona düşünce telefona bildirim gelir.
- **Oyun bilgileri:** Steam etiketleri, çıkış yılı, geliştirici, açıklama, Steam kullanıcı puanı, Metacritic.
  Oyun eklerken "Steam'de ara" ile kapak ve bilgiler otomatik dolar.
- **Ne oynasam?** rastgele, kısa oyun, hiç açılmamış, uzun zamandır dokunulmamış, en beğenilen ve sıradaki ilk oyun.
- **Bitirme süreleri:** elle ya da IGDB anahtarı varsa otomatik.
- **Yıllık hedef ve yıl özeti**, **oynama günlüğü** (tarih, süre, not) ve **raflar** (kendi listelerin).
- **Paylaşım bağlantıları:** bir rafı ya da yıl özetini, giriş gerektirmeyen salt okunur bir bağlantıyla paylaş.
- **Yedek:** JSON olarak indir, geri yükle.

## Yapı

| Dosya | İş |
| --- | --- |
| `public/index.html` | Arayüz (tek sayfa, derleme adımı yok) |
| `netlify/functions/api.mjs` | `/api` adresindeki Netlify Function; asıl kod `src/app.mjs` |
| `netlify/functions/nightly-sync.mjs` | Her gece 04:00'te (TR) çalışan eşitleme |
| `src/external.mjs` | Steam ve IGDB istekleri |
| `src/push.mjs` | Web Push bildirimleri (anahtar çifti ilk kullanımda üretilir) |
| `public/manifest.webmanifest`, `public/sw.js` | Telefona kurulum (PWA) |

Veriler [Netlify Blobs](https://docs.netlify.com/build/data-and-storage/netlify-blobs/)'ta `oyunlistem` deposunda tutulur.

## Kurulum

1. Bu depoyu kendi GitHub hesabına kopyala (fork) ve Netlify'da **Add new project → Import an existing project**
   ile bağla. Derleme komutu gerekmez; yayın klasörü `public` (`netlify.toml` içinde tanımlı).
2. Netlify → **Project configuration → Environment variables** bölümüne `ADMIN_PASSWORD` ekle. Bu, siteye giriş
   şifren olur; kodda tutulmaz.
3. **Deploys → Trigger deploy** ile yeniden yayınla.

### Steam (isteğe bağlı; oynama süreleri ve başarımlar için)

Fiyatlar, türler ve oyun bilgileri anahtarsız çalışır. Oynama süreleri ve başarımlar için:

1. https://steamcommunity.com/dev/apikey adresinde bir **Web API anahtarı** oluştur ve Netlify'a `STEAM_API_KEY`
   olarak ekle.
2. Steam → Profil → **Profili Düzenle → Gizlilik Ayarları**: "Profilim" ve **"Oyun ayrıntıları"** herkese açık olmalı.
3. Yeniden yayınla, sitede **Ayarlar → Steam ID** alanına 17 haneli Steam ID'ni yaz ve **Şimdi eşitle**'ye bas.

### IGDB (isteğe bağlı; otomatik bitirme süreleri için)

1. https://dev.twitch.tv/console/apps adresinde bir uygulama kaydet (istemci türü **Confidential**, yönlendirme
   adresi `http://localhost`).
2. **Client ID** ve yeni bir **Client Secret** al; Netlify'a `IGDB_CLIENT_ID` ve `IGDB_CLIENT_SECRET` olarak ekle,
   yeniden yayınla.

HowLongToBeat otomatik okumayı engellediği için kullanılmıyor; oyun detayındaki bağlantıyla elle bakılabilir.

## Güvenlik ve gizlilik

- Ziyaretçi modu yok: şifre girmeyen kimse veriyi göremez, yalnızca kilit ekranı açılır.
- Aynı adresten 15 dakikada 5 hatalı denemeden sonra giriş geçici olarak kapanır. Oturumlar sunucuda tutulur;
  şifre değişince tüm cihazlardaki oturumlar kapanır.
- Arama motorlarına kapalı: sayfa ve API yanıtlarında `noindex, nofollow` (meta etiketi + `X-Robots-Tag` başlığı).
- Steam ve IGDB anahtarları yalnızca sunucuda (Netlify ortam değişkenlerinde) durur, tarayıcıya gitmez.
- Ücretsiz Netlify planında ortam değişkenleri "secret" olarak işaretlenemez; panelde ekip üyelerine açık görünür.

## Lisans

[MIT](LICENSE). Oyun kapakları ve bilgileri Steam'den gelir ve sahiplerine aittir; ekran görüntülerindeki
kütüphane örnektir.
