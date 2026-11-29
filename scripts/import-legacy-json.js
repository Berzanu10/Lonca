'use strict';
// Eski sürümün yerel JSON dosyalarındaki hesapları (users.json, friends.json) MongoDB'ye aktarır.
// Var olan kayıtların üzerine YAZMAZ; yalnızca Mongo'da olmayanları ekler.
//
// Kullanım (proje klasöründe):
//   node scripts/import-legacy-json.js            -> sadece ne yapılacağını gösterir
//   node scripts/import-legacy-json.js --apply    -> gerçekten aktarır
const fs = require('fs');
const path = require('path');
require('../lib/env').loadEnv(path.join(__dirname, '..', '.env'));
const { MongoClient } = require('mongodb');

const ROOT = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');

function readJson(name) {
   for (const dir of [ROOT, path.join(ROOT, 'data')]) {
      const f = path.join(dir, name);
      if (fs.existsSync(f)) {
         try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { console.error('Okunamadı:', f, e.message); }
      }
   }
   return {};
}

function isFixture(u) {
   const email = String(u.email || '').toLowerCase();
   return email.endsWith('@example.com') || email.endsWith('@domain.com') || String(u.googleId || '').startsWith('mock_google_');
}

(async () => {
   const uri = process.env.MONGODB_URI || process.env.MONGO_URL || process.env.MONGO_URI || process.env.MONGODB_URL;
   if (!uri) { console.error('MONGODB_URI tanımlı değil (.env dosyasına ekleyin).'); process.exit(1); }
   const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
   await client.connect();
   const db = process.env.MONGODB_DB ? client.db(process.env.MONGODB_DB) : client.db();
   console.log(`Veritabanı: ${db.databaseName} | mod: ${APPLY ? 'AKTAR' : 'deneme (değişiklik yok)'}`);

   const users = readJson('users.json');
   const friends = readJson('friends.json');
   let added = 0;
   for (const [id, u] of Object.entries(users)) {
      if (!u || !u.email || isFixture(u)) { console.log('  atlandı (test hesabı):', u && u.username); continue; }
      const byId = await db.collection('users').findOne({ _id: id });
      const byEmail = await db.collection('users').findOne({ email: String(u.email).toLowerCase() });
      if (byId || byEmail) { console.log('  zaten var:', u.username); continue; }
      console.log('  eklenecek:', u.username);
      if (APPLY) await db.collection('users').insertOne({ ...u, id, email: String(u.email).toLowerCase(), _id: id });
      added++;
   }
   for (const [id, f] of Object.entries(friends)) {
      if (!users[id] || isFixture(users[id])) continue;
      const exists = await db.collection('friends').findOne({ _id: id });
      if (exists) continue;
      if (APPLY) await db.collection('friends').insertOne({ ...f, _id: id });
   }
   console.log(`${added} hesap ${APPLY ? 'aktarıldı' : 'aktarılabilir (--apply ile çalıştırın)'}.`);
   await client.close();
})().catch(err => { console.error(err); process.exit(1); });
