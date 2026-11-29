# Lonca

Arkadaşlar için tarayıcıdan çalışan sesli sohbet, yazışma ve ekran yayını uygulaması.
Tamamen ücretsiz altyapıyla çalışır: **Render (ücretsiz)** + **MongoDB Atlas (ücretsiz)** + **Cloudflare TURN (ücretsiz kota)**.

## Nasıl çalışır

| Parça | Görevi |
| --- | --- |
| `server.js` | Express + Socket.io sunucusu; açılışta veritabanını bekler |
| `lib/store.js` | Kullanıcılar, sunucular, arkadaşlıklar → MongoDB (yoksa `data/` klasörü) |
| `lib/messages.js` | Mesajlar → MongoDB `messages` koleksiyonu |
| `lib/realtime.js` | Çevrimiçi listesi, sohbet, ses odaları, WebRTC sinyalleşmesi |
| `lib/ice.js` | TURN sunucusu bilgileri (Cloudflare / Metered / sabit) |
| `public/voice-engine.js` | Sesli oda motoru: kişi başına tek WebRTC bağlantısı, kopunca kendini onarır |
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
| `CLOUDFLARE_TURN_KEY_ID` | Önerilir | Cloudflare TURN anahtar kimliği (aşağıya bak). |
| `CLOUDFLARE_TURN_API_TOKEN` | Önerilir | Cloudflare TURN API belirteci. |
| `ADMIN_EMAILS` | Hayır | Yönetici e-postaları, virgülle. Varsayılan: sahibin e-postası. |
| `SMTP_USER`, `SMTP_PASS`, `SMTP_HOST`, `SMTP_PORT` | Hayır | Şifre sıfırlama e-postası için (ör. Gmail uygulama şifresi). Yoksa sıfırlama kapalıdır. |
| `KEEPALIVE` | Hayır | `false` yapılırsa sunucu kendini uyanık tutmaz. |

`JWT_SECRET` üretmek için:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

## Ücretsiz TURN (Cloudflare)

1. <https://dash.cloudflare.com> → ücretsiz hesap aç.
2. **Realtime → TURN Server** → **Create** ile bir TURN anahtarı oluştur.
3. Verilen **Turn Token ID** → `CLOUDFLARE_TURN_KEY_ID`, **API Token** → `CLOUDFLARE_TURN_API_TOKEN` olarak Render'a ekle.

Aylık 1000 GB ücretsizdir; sesli sohbet bunun çok küçük bir kısmını kullanır.
Sunucu açılış kaydında `TURN: cloudflare` yazıyorsa çalışıyordur.

Alternatif: Metered (`METERED_DOMAIN` + `METERED_API_KEY`) veya kendi TURN sunucun
(`TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`).

## Render'ın uyuması

Render ücretsiz planı 15 dakika trafik olmazsa servisi uyutur; uyanması ~1 dakika sürer
ve ses odaları sıfırlanır. Sunucu, `RENDER_EXTERNAL_URL` tanımlıyken 10 dakikada bir
kendi `/healthz` adresine istek atarak uyanık kalır. Ek güvence için
<https://cron-job.org> gibi ücretsiz bir servisle `https://<senin-adresin>/healthz`
adresine 10 dakikada bir istek atılabilir.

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
