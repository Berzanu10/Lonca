'use strict';
// WebRTC ICE (STUN/TURN) sunucuları.
// TURN, iki kişi doğrudan bağlanamadığında (CGNAT, mobil veri, katı NAT) sesi aktarır.
// Öncelik sırası:
//   1) Cloudflare Realtime TURN  -> CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN (ayda 1000 GB ücretsiz)
//   2) Metered TURN              -> METERED_DOMAIN (ör. lonca.metered.live) + METERED_API_KEY
//   3) Sabit TURN                -> TURN_URLS (virgülle) + TURN_USERNAME + TURN_CREDENTIAL
// Hiçbiri yoksa yalnızca STUN döner (aynı ağdaki / kolay NAT'lı kişiler yine bağlanır).

const STUN_SERVERS = [
   { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
];
const CACHE_MS = 6 * 60 * 60 * 1000;   // kimlik bilgileri 24 saat geçerli, 6 saatte bir yenilenir
let cached = null;
let cachedAt = 0;
let inflight = null;

function normalizeList(list) {
   const arr = Array.isArray(list) ? list : (list ? [list] : []);
   return arr
      .filter(s => s && s.urls)
      .map(s => {
         const urls = (Array.isArray(s.urls) ? s.urls : [s.urls])
            // Tarayıcılar 53 numaralı portu engeller; boşuna denenmesin
            .filter(u => !/:53(\?|$)/.test(u));
         const out = { urls };
         if (s.username) out.username = s.username;
         if (s.credential) out.credential = s.credential;
         return out;
      })
      .filter(s => s.urls.length);
}

async function fetchCloudflare() {
   const keyId = process.env.CLOUDFLARE_TURN_KEY_ID;
   const token = process.env.CLOUDFLARE_TURN_API_TOKEN;
   if (!keyId || !token) return null;
   const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 })
   });
   if (!r.ok) throw new Error('Cloudflare TURN HTTP ' + r.status);
   const data = await r.json();
   return normalizeList(data.iceServers);
}

async function fetchMetered() {
   const domain = process.env.METERED_DOMAIN;
   const key = process.env.METERED_API_KEY;
   if (!domain || !key) return null;
   const r = await fetch(`https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(key)}`);
   if (!r.ok) throw new Error('Metered TURN HTTP ' + r.status);
   return normalizeList(await r.json());
}

function staticTurn() {
   const urls = [];
   for (const raw of (process.env.TURN_URLS || '').split(',').map(s => s.trim()).filter(Boolean)) {
      if (/^(turns?|stun):/i.test(raw)) { urls.push(raw); continue; }
      // Panelde göründüğü gibi "sunucu:port" yazıldıysa hem UDP hem TCP adresini üret
      urls.push('turn:' + raw, 'turn:' + raw + '?transport=tcp');
   }
   if (!urls.length) return null;
   return normalizeList([{ urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL }]);
}

function turnProvider() {
   if (process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN) return 'cloudflare';
   if (process.env.METERED_DOMAIN && process.env.METERED_API_KEY) return 'metered';
   if (process.env.TURN_URLS) return 'static';
   return 'none';
}

async function getIceServers() {
   if (cached && Date.now() - cachedAt < CACHE_MS) return cached;
   if (inflight) return inflight;
   inflight = (async () => {
      let turn = null;
      try {
         turn = (await fetchCloudflare()) || (await fetchMetered()) || staticTurn();
      } catch (err) {
         console.error('[ICE] TURN bilgisi alınamadı:', err.message);
         turn = staticTurn();
      }
      const list = [...STUN_SERVERS, ...(turn || [])];
      // TURN başarısız olduysa kısa süre sonra tekrar denensin
      cached = list;
      cachedAt = turn && turn.length ? Date.now() : Date.now() - CACHE_MS + 60 * 1000;
      return list;
   })().finally(() => { inflight = null; });
   return inflight;
}

module.exports = { getIceServers, turnProvider };
