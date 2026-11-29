'use strict';
// Lonca sunucusu: Express (REST) + Socket.io (sohbet, ses sinyalleşmesi) + PeerJS (özel görüntülü arama)
const path = require('path');
require('./lib/env').loadEnv();

const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { MongoClient } = require('mongodb');
const { ExpressPeerServer } = require('peer');
const { WebSocketServer } = require('ws');

const { IS_PRODUCTION, JWT_SECRET_IS_EPHEMERAL } = require('./lib/security');
const { Store } = require('./lib/store');
const { MessageStore } = require('./lib/messages');
const { mountRoutes } = require('./lib/http');
const { setupRealtime } = require('./lib/realtime');
const { turnProvider } = require('./lib/ice');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || process.env.MONGO_URL || process.env.MONGO_URI || process.env.MONGODB_URL || '';

// ---------- CORS ----------
const ALLOWED_ORIGINS = [
   ...(process.env.ALLOWED_ORIGINS || '').split(','),
   process.env.RENDER_EXTERNAL_URL || ''
].map(v => v.trim().replace(/\/+$/, '')).filter(Boolean);

function isOriginAllowed(origin, host) {
   if (!origin) return true;
   try {
      const o = new URL(origin);
      if (host && o.host === host) return true;
      if (ALLOWED_ORIGINS.includes(o.origin)) return true;
      if (!IS_PRODUCTION && (o.hostname === 'localhost' || o.hostname === '127.0.0.1')) return true;
   } catch (e) { /* geçersiz origin */ }
   return false;
}

async function connectMongo() {
   if (!MONGODB_URI) return null;
   // Veritabanına ulaşılamazsa boş veriyle açılmak yerine tekrar dene:
   // boş veriyle açılırsak herkes "hesap yok" görür ve oturumdan düşer.
   for (let attempt = 1; ; attempt++) {
      try {
         const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 15000, maxPoolSize: 10 });
         await client.connect();
         const db = process.env.MONGODB_DB ? client.db(process.env.MONGODB_DB) : client.db();
         console.log(`✅ [MongoDB] Bağlandı (veritabanı: ${db.databaseName}).`);
         return { client, db };
      } catch (err) {
         const wait = Math.min(30000, 2000 * attempt);
         console.error(`❌ [MongoDB] Bağlanılamadı (deneme ${attempt}): ${err.message}. ${wait / 1000} sn sonra tekrar denenecek.`);
         await new Promise(r => setTimeout(r, wait));
      }
   }
}

async function main() {
   const app = express();
   app.set('trust proxy', 1); // Render önünde proxy var; gerçek IP hız sınırlayıcı için
   const server = http.createServer(app);

   const mongo = await connectMongo();
   if (!mongo) console.log('ℹ️  [Depo] MONGODB_URI yok; veriler yerel data/ klasöründe tutulacak.');

   const store = new Store();
   await store.init({ db: mongo && mongo.db, dataDir: DATA_DIR, seedDir: ROOT });
   const messages = new MessageStore();
   await messages.init({ db: mongo && mongo.db, dataDir: DATA_DIR, seedDir: ROOT });

   const io = new Server(server, {
      allowRequest: (req, cb) => cb(null, isOriginAllowed(req.headers.origin, req.headers.host)),
      maxHttpBufferSize: 4e6,
      pingInterval: 20000,
      pingTimeout: 25000
   });
   const realtime = setupRealtime(io, { store, messages });

   // PeerJS'in WebSocket sunucusu varsayılan olarak HTTP sunucusunun TÜM upgrade
   // isteklerini dinler ve kendi yolu dışındakileri 400 ile keser; bu da Socket.io'nun
   // WebSocket bağlantısını bozar (istemci kırılgan polling moduna düşer). Bu yüzden
   // PeerJS'e yalnızca /peerjs yolundaki upgrade istekleri elle yönlendirilir.
   let peerWss = null;
   const peerServer = ExpressPeerServer(server, {
      debug: false,
      path: '/',
      alive_timeout: 60000,
      corsOptions: { origin: (origin, cb) => cb(null, isOriginAllowed(origin, null)) },
      createWebSocketServer: (options) => {
         peerWss = new WebSocketServer({ noServer: true, path: options.path });
         return peerWss;
      }
   });
   peerServer.on('error', err => console.warn('[PeerServer]', err && err.message));
   app.use('/peerjs', peerServer);
   server.on('upgrade', (req, socket, head) => {
      if (!peerWss || !req.url || !req.url.startsWith('/peerjs/')) return;
      peerWss.handleUpgrade(req, socket, head, ws => peerWss.emit('connection', ws, req));
   });

   app.use(express.json({ limit: '1mb' }));
   app.use(express.urlencoded({ extended: true, limit: '1mb' }));
   mountRoutes(app, { store, realtime });
   app.use(express.static(path.join(ROOT, 'public'), {
      setHeaders(res, filePath) {
         // JS/CSS her deploy'da güncel gelsin
         if (/\.(js|css|html)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
      }
   }));

   server.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 Lonca çalışıyor: port ${PORT} | depo: ${store.mode} | TURN: ${turnProvider()}`);
      if (JWT_SECRET_IS_EPHEMERAL) console.warn('⚠️  JWT_SECRET kalıcı değil; yeniden başlatmada oturumlar düşer.');
   });

   // Render ücretsiz planı 15 dk trafik olmazsa uyutur; uyuyunca ses odaları sıfırlanır.
   // Kendi adresimize düzenli istek atarak uyanık kalıyoruz (KEEPALIVE=false ile kapatılır).
   const selfUrl = process.env.RENDER_EXTERNAL_URL;
   if (selfUrl && process.env.KEEPALIVE !== 'false') {
      setInterval(() => {
         fetch(selfUrl.replace(/\/+$/, '') + '/healthz').catch(() => {});
      }, 10 * 60 * 1000).unref();
   }

   let shuttingDown = false;
   async function shutdown(signal) {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[${signal}] Veriler kaydedilip kapanılıyor...`);
      try { await store.flush(); await messages.flush(); } catch (e) {}
      try { if (mongo) await mongo.client.close(); } catch (e) {}
      process.exit(0);
   }
   process.on('SIGTERM', () => shutdown('SIGTERM'));
   process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch(err => {
   console.error('Sunucu başlatılamadı:', err);
   process.exit(1);
});
