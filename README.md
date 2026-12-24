# Lonca

Arkadaşlar için tarayıcıdan çalışan sesli sohbet, yazışma ve ekran yayını uygulaması.
Tamamen ücretsiz altyapıyla çalışır: **Render (ücretsiz)** + **MongoDB Atlas (ücretsiz)** + **ExpressTURN (ücretsiz, kartsız)**.

## Nasıl çalışır

| Parça | Görevi |
| --- | --- |
| `server.js` | Express + Socket.io sunucusu; açılışta veritabanını bekler |
| `lib/store.js` | Kullanıcılar, sunucular, arkadaşlıklar → MongoDB (yoksa `data/` klasörü) |
| `lib/messages.js` | Mesajlar → MongoDB `messages` koleksiyonu |
| `lib/realtime.js` | Çevrimiçi listesi, sohbet, ses odaları, WebRTC sinyalleşmesi |
| `lib/ice.js` | TURN sunucusu bilgileri (Cloudflare / Metered / sabit) |
| `public/voice-engine.js` | Sesli oda motoru: kişi başına tek WebRTC bağlantısı, kopunca kendini onarır |
| `public/voice-leveler.js` | Kısık gelen sesleri dinleyen tarafta yükseltir |
| `public/global-keys.js` | Tarayıcı arka plandayken kısayollar (yardımcı programla konuşur) |
| `helper/LoncaTus.cs` | Windows tuş yardımcısı; derlenmiş hali `public/downloads/LoncaTus.exe` |
| `public/script.js` | Arayüz |

Ses doğrudan tarayıcıdan tarayıcıya akar (sunucu sesi taşımaz). İki kişi doğrudan
bağlanamazsa (CGNAT, mobil veri, katı NAT) ses TURN sunucusu üzerinden aktarılır.

## Render ortam değişkenleri

Render → servis → **Environment** kısmına eklenir. `.env` dosyası repoya **konmaz**.

| Değişken | Zorunlu | Açıklama |
| --- | --- | --- |
| `MONGODB_URI` | **Evet** | Atlas bağlantı adresi. Yoksa hesaplar her yeniden başlatmada silinir. |
| `JWT_SECRET` | **Evet** | Uzun, rastgele bir metin. Yoksa her yeniden başlatmada herkes oturumdan düşer. |
| `GOOGLE_CLIENT_ID` | Evet | Google ile giriş için. |
| `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | Önerilir | Kartsız ücretsiz TURN (ExpressTURN). `TURN_URLS` = panelde yazan `sunucu:port`. |
| `CLOUDFLARE_TURN_KEY_ID` | Hayır | Cloudflare TURN anahtar kimliği (aşağıya bak). |
| `CLOUDFLARE_TURN_API_TOKEN` | Hayır | Cloudflare TURN API belirteci. |
| `ADMIN_EMAILS` | Hayır | Yönetici e-postaları, virgülle. Varsayılan: sahibin e-postası. |
| `SMTP_USER`, `SMTP_PASS`, `SMTP_HOST`, `SMTP_PORT` | Hayır | Şifre sıfırlama e-postası için (ör. Gmail uygulama şifresi). Yoksa sıfırlama kapalıdır. |
| `KEEPALIVE` | Hayır | `false` yapılırsa sunucu kendini uyanık tutmaz. |

`JWT_SECRET` üretmek için:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

## Ücretsiz TURN (ExpressTURN, kart gerekmez)

1. <https://www.expressturn.com> → **Sign Up** ile ücretsiz hesap aç (ayda 1 TB, kart istemez).
2. Panelde gösterilen bilgileri Render > Environment kısmına ekle:
   - `TURN_URLS` → sunucu adresi, panelde yazdığı gibi (ör. `relay1.expressturn.com:3478`)
   - `TURN_USERNAME` → kullanıcı adı
   - `TURN_CREDENTIAL` → şifre
3. Sunucu açılış kaydında `TURN: static` yazıyorsa çalışıyordur.

Alternatifler: Cloudflare Realtime TURN (`CLOUDFLARE_TURN_KEY_ID` + `CLOUDFLARE_TURN_API_TOKEN`,
ayda 1000 GB ücretsiz ama kart ister) veya Metered (`METERED_DOMAIN` + `METERED_API_KEY`).

## Render'ın uyuması

Render ücretsiz planı 15 dakika trafik olmazsa servisi uyutur; uyanması ~1 dakika sürer
ve ses odaları sıfırlanır. Sunucu, `RENDER_EXTERNAL_URL` tanımlıyken 10 dakikada bir
kendi `/healthz` adresine istek atarak uyanık kalır. Ek güvence için
<https://cron-job.org> gibi ücretsiz bir servisle `https://<senin-adresin>/healthz`
adresine 10 dakikada bir istek atılabilir.

## Oyundayken kısayollar (Windows)

Tarayıcılar odakta değilken tuşları sayfaya iletmez. Bunun için profil ayarlarında
**Tuşlar oyundayken de çalışsın** açılır, oradaki bağlantıdan `LoncaTus.exe` indirilip çalıştırılır,
tarayıcının ve yardımcının izin soruları onaylanır. Yardımcı saatin yanında durur; sağ tık
menüsünden "Windows ile başlat" seçilebilir.

- Yalnızca atanmış en fazla iki tuşa bakar, hiçbir şeyi kaydetmez, yalnızca `localhost:47821` dinler.
- İmzasız olduğu için Windows SmartScreen uyarabilir (Ek bilgi → Yine de çalıştır).
- Oyun yönetici olarak çalışıyorsa yardımcı da yönetici olarak çalıştırılmalıdır.

`helper/LoncaTus.cs` değişince yeniden derlemek için:

```powershell
powershell -ExecutionPolicy Bypass -File helper/build.ps1
```

## Yerelde çalıştırma

```powershell
npm install
```

```powershell
npm start
```

`MONGODB_URI` yoksa veriler `data/` klasörüne yazılır. Canlı veritabanına dokunmadan
denemek için `MONGODB_DB=lonca_devtest` ile ayrı bir veritabanı adı verilebilir.

Ses motorunun ayrıntılı kaydını görmek için tarayıcı konsolunda:

```js
localStorage.setItem('loncaVoiceDebug', '1'); location.reload();
```

## Eski hesapları taşıma

Eski sürümün yerel `users.json` dosyasındaki hesapları MongoDB'ye taşımak için
(önce ne yapılacağını gösterir, `--apply` ile uygular):

```powershell
node scripts/import-legacy-json.js
```
