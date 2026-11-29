'use strict';
// Kalıcı veri katmanı: kullanıcılar, sunucular, arkadaşlıklar.
// MONGODB_URI varsa MongoDB (Render yeniden başlasa da veri kalır),
// yoksa yerel data/ klasöründeki JSON dosyaları (geliştirme için).
// Tüm veri bellekte tutulur; değişiklikler kısa bir gecikmeyle kalıcı katmana yazılır.
const fs = require('fs');
const path = require('path');

const COLLECTIONS = ['users', 'servers', 'friends'];
const DEFAULT_SERVER_ID = 'server_default';
const FLUSH_DELAY_MS = 250;
const RETRY_DELAY_MS = 5000;

function readJson(file, fallback) {
   try {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
   } catch (err) {
      console.error('[Store] Okunamadı:', file, err.message);
   }
   return fallback;
}

function writeJsonAtomic(file, data) {
   const tmp = file + '.tmp';
   fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
   fs.renameSync(tmp, file);
}

function isJunkMemberId(id) {
   return typeof id !== 'string' || !id || id.startsWith('seen_') || id.startsWith('guest');
}

class Store {
   constructor() {
      this.users = {};
      this.servers = {};
      this.friends = {};
      this.mode = 'file';
      this.db = null;
      this.dataDir = null;
      this.dirty = new Map(); // "col|id" -> 'save' | 'delete'
      this.flushTimer = null;
      this.flushing = null;
   }

   async init({ db, dataDir, seedDir }) {
      this.dataDir = dataDir;
      if (db) {
         this.mode = 'mongo';
         this.db = db;
         for (const col of COLLECTIONS) {
            const docs = await db.collection(col).find({}).toArray();
            for (const doc of docs) {
               const id = doc._id;
               delete doc._id;
               this[col][id] = doc;
            }
         }
      } else {
         this.mode = 'file';
         fs.mkdirSync(dataDir, { recursive: true });
         for (const col of COLLECTIONS) {
            const file = path.join(dataDir, col + '.json');
            // İlk çalıştırmada eski kök dizindeki dosyalardan kopyala
            const data = readJson(file, null) || readJson(path.join(seedDir, col + '.json'), {});
            this[col] = data && typeof data === 'object' ? data : {};
         }
      }

      // Hiç sunucu yoksa depodaki servers.json'dan tohumla (ilk kurulum / Mongo'ya geçiş)
      if (!Object.keys(this.servers).length) {
         const seed = readJson(path.join(seedDir, 'servers.json'), {});
         for (const [id, s] of Object.entries(seed || {})) {
            this.servers[id] = s;
            this.markDirty('servers', id);
         }
      }

      if (!this.servers[DEFAULT_SERVER_ID]) {
         this.servers[DEFAULT_SERVER_ID] = {
            id: DEFAULT_SERVER_ID,
            name: 'Lonca Ana Sunucu',
            ownerId: null,
            inviteCode: 'LONCA1',
            members: [],
            channels: { text: ['genel'], voice: ['sohbet'] }
         };
         this.markDirty('servers', DEFAULT_SERVER_ID);
      }

      // Eski sürümlerden kalan hayalet üyeleri (seen_*, guest*) temizle
      for (const [id, s] of Object.entries(this.servers)) {
         if (!Array.isArray(s.members)) s.members = [];
         if (!s.channels) s.channels = { text: ['genel'], voice: ['sohbet'] };
         if (!Array.isArray(s.channels.text)) s.channels.text = ['genel'];
         if (!Array.isArray(s.channels.voice)) s.channels.voice = ['sohbet'];
         const clean = [...new Set(s.members.filter(m => !isJunkMemberId(m)))];
         if (clean.length !== s.members.length) {
            s.members = clean;
            this.markDirty('servers', id);
         }
      }

      await this.flush();
      console.log(`[Store] Hazır (${this.mode}): ${Object.keys(this.users).length} kullanıcı, ${Object.keys(this.servers).length} sunucu.`);
   }

   markDirty(col, id, op = 'save') {
      this.dirty.set(col + '|' + id, op);
      if (!this.flushTimer) {
         this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            this.flush();
         }, FLUSH_DELAY_MS);
      }
   }

   save(col, id) { this.markDirty(col, id, 'save'); }

   remove(col, id) {
      delete this[col][id];
      this.markDirty(col, id, 'delete');
   }

   async flush() {
      if (this.flushing) {
         await this.flushing;
         if (!this.dirty.size) return;
      }
      if (!this.dirty.size) return;
      const batch = this.dirty;
      this.dirty = new Map();
      this.flushing = (this.mode === 'mongo' ? this.flushMongo(batch) : this.flushFiles(batch))
         .catch(err => {
            console.error('[Store] Yazma hatası, tekrar denenecek:', err.message);
            for (const [k, op] of batch) if (!this.dirty.has(k)) this.dirty.set(k, op);
            setTimeout(() => this.flush(), RETRY_DELAY_MS);
         })
         .finally(() => { this.flushing = null; });
      await this.flushing;
   }

   async flushMongo(batch) {
      const ops = {};
      for (const [key, op] of batch) {
         const sep = key.indexOf('|');
         const col = key.slice(0, sep);
         const id = key.slice(sep + 1);
         if (!ops[col]) ops[col] = [];
         const doc = this[col][id];
         if (op === 'delete' || !doc) {
            ops[col].push({ deleteOne: { filter: { _id: id } } });
         } else {
            ops[col].push({ replaceOne: { filter: { _id: id }, replacement: { ...doc, _id: id }, upsert: true } });
         }
      }
      for (const col of Object.keys(ops)) {
         await this.db.collection(col).bulkWrite(ops[col], { ordered: false });
      }
   }

   async flushFiles(batch) {
      const cols = new Set([...batch.keys()].map(k => k.slice(0, k.indexOf('|'))));
      for (const col of cols) writeJsonAtomic(path.join(this.dataDir, col + '.json'), this[col]);
   }

   // ---- Yardımcılar ----
   findUserByEmail(email) {
      const e = String(email || '').toLowerCase().trim();
      return Object.values(this.users).find(u => u.email === e) || null;
   }

   findUserByGoogleId(sub) {
      return Object.values(this.users).find(u => u.googleId === sub) || null;
   }

   getFriends(userId) {
      if (!this.friends[userId]) {
         this.friends[userId] = { friends: [], pending_incoming: [], pending_outgoing: [], dms: [] };
         this.save('friends', userId);
      }
      const f = this.friends[userId];
      for (const k of ['friends', 'pending_incoming', 'pending_outgoing', 'dms']) if (!Array.isArray(f[k])) f[k] = [];
      return f;
   }

   addMember(serverId, userId) {
      const s = this.servers[serverId];
      if (!s || !userId) return false;
      if (s.members.includes(userId)) return false;
      s.members.push(userId);
      this.save('servers', serverId);
      return true;
   }

   isMember(serverId, userId) {
      const s = this.servers[serverId];
      return !!(s && userId && (serverId === DEFAULT_SERVER_ID || s.members.includes(userId)));
   }
}

module.exports = { Store, DEFAULT_SERVER_ID };
