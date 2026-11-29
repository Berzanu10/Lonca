'use strict';
// Mesaj deposu. MongoDB'de 'messages' koleksiyonu (eski sürümle aynı alanlar),
// yoksa data/messages.json. Her oda için son mesajlar bellekte önbelleklenir.
const fs = require('fs');
const path = require('path');

const HISTORY_LIMIT = 100;     // kanala girince gönderilen mesaj sayısı
const CACHE_LIMIT = 300;       // oda başına bellekte tutulan
const FILE_ROOM_LIMIT = 1000;  // dosya modunda oda başına saklanan

const LEGACY_ROOMS = ['genel', 'oyun', 'muzik', 'koordinatlar'];
function canonicalRoomId(roomId) {
   if (LEGACY_ROOMS.includes(roomId)) return 'serverChannel_server_default_' + roomId;
   return roomId;
}

const FIELDS = ['id', 'roomId', 'sender', 'senderId', 'text', 'image', 'timestamp', 'pinned', 'isSystem', 'pinnedMsgId', 'replyTo', 'reactions', 'mentions', 'editedAt'];
function clean(doc) {
   const out = {};
   for (const f of FIELDS) out[f] = doc[f] === undefined ? null : doc[f];
   out.text = out.text || '';
   out.pinned = !!out.pinned;
   out.isSystem = !!out.isSystem;
   out.reactions = out.reactions && typeof out.reactions === 'object' && !Array.isArray(out.reactions) ? out.reactions : {};
   out.mentions = Array.isArray(out.mentions) ? out.mentions : [];
   return out;
}

class MessageStore {
   constructor() {
      this.mode = 'file';
      this.col = null;
      this.cache = new Map();   // roomId -> [msg] (artan zaman sırası)
      this.loading = new Map(); // roomId -> Promise
      this.fileData = {};
      this.file = null;
      this.fileTimer = null;
   }

   async init({ db, dataDir, seedDir }) {
      if (db) {
         this.mode = 'mongo';
         this.col = db.collection('messages');
         await this.col.createIndex({ id: 1 }, { unique: true }).catch(() => {});
         await this.col.createIndex({ roomId: 1, timestamp: -1 }).catch(() => {});
         // Eski "ayna" kanalları tek kanala taşı (genel -> serverChannel_server_default_genel)
         for (const legacy of LEGACY_ROOMS) {
            await this.col.updateMany({ roomId: legacy }, { $set: { roomId: canonicalRoomId(legacy) } });
         }
         // Eski sürümün silinmiş mesaj kayıtlarını uygula
         try {
            const tomb = await db.collection('deletedmessages').find({}, { projection: { id: 1 } }).toArray();
            const ids = tomb.map(t => t.id).filter(Boolean);
            if (ids.length) await this.col.deleteMany({ id: { $in: ids } });
         } catch (e) { /* koleksiyon yoksa sorun değil */ }
      } else {
         this.mode = 'file';
         this.file = path.join(dataDir, 'messages.json');
         let data = null;
         try { if (fs.existsSync(this.file)) data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) {}
         if (!data) {
            try {
               const legacy = path.join(seedDir, 'messages.json');
               if (fs.existsSync(legacy)) data = JSON.parse(fs.readFileSync(legacy, 'utf8'));
            } catch (e) {}
         }
         this.fileData = {};
         const seen = new Set();
         for (const [room, list] of Object.entries(data || {})) {
            const target = canonicalRoomId(room);
            if (!this.fileData[target]) this.fileData[target] = [];
            for (const m of list || []) {
               if (!m || !m.id || seen.has(m.id)) continue;
               seen.add(m.id);
               this.fileData[target].push(clean({ ...m, roomId: target }));
            }
         }
         for (const room of Object.keys(this.fileData)) this.fileData[room].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
         this.scheduleFileWrite();
      }
   }

   async history(roomId) {
      const list = await this.ensureRoom(roomId);
      return list.slice(-HISTORY_LIMIT);
   }

   async ensureRoom(roomId) {
      if (this.cache.has(roomId)) return this.cache.get(roomId);
      if (this.loading.has(roomId)) return this.loading.get(roomId);
      const p = (async () => {
         let list;
         if (this.mode === 'mongo') {
            const docs = await this.col.find({ roomId }).sort({ timestamp: -1 }).limit(CACHE_LIMIT).toArray();
            list = docs.reverse().map(clean);
         } else {
            list = (this.fileData[roomId] || []).slice(-CACHE_LIMIT);
         }
         this.cache.set(roomId, list);
         this.loading.delete(roomId);
         return list;
      })();
      this.loading.set(roomId, p);
      try { return await p; } catch (err) { this.loading.delete(roomId); throw err; }
   }

   async add(msg) {
      const m = clean(msg);
      const list = await this.ensureRoom(m.roomId);
      list.push(m);
      if (list.length > CACHE_LIMIT) list.splice(0, list.length - CACHE_LIMIT);
      if (this.mode === 'mongo') {
         this.col.insertOne({ ...m }).catch(err => console.error('[Messages] Kaydedilemedi:', err.message));
      } else {
         if (!this.fileData[m.roomId]) this.fileData[m.roomId] = [];
         this.fileData[m.roomId].push(m);
         if (this.fileData[m.roomId].length > FILE_ROOM_LIMIT) this.fileData[m.roomId].shift();
         this.scheduleFileWrite();
      }
      return m;
   }

   // Mesajı önbellekte (yoksa veritabanında) bul
   async find(msgId) {
      for (const list of this.cache.values()) {
         const m = list.find(x => x.id === msgId);
         if (m) return m;
      }
      if (this.mode === 'mongo') {
         const doc = await this.col.findOne({ id: msgId });
         return doc ? clean(doc) : null;
      }
      for (const list of Object.values(this.fileData)) {
         const m = list.find(x => x.id === msgId);
         if (m) return m;
      }
      return null;
   }

   // Değişen alanları kalıcı yaz (m, önbellekteki nesnenin kendisi olmalı)
   update(m, fields) {
      const list = this.cache.get(m.roomId);
      if (list) {
         const cached = list.find(x => x.id === m.id);
         if (cached && cached !== m) for (const f of fields) cached[f] = m[f];
      }
      if (this.mode === 'mongo') {
         const $set = {};
         for (const f of fields) $set[f] = m[f];
         this.col.updateOne({ id: m.id }, { $set }).catch(err => console.error('[Messages] Güncellenemedi:', err.message));
      } else {
         const fl = this.fileData[m.roomId] || [];
         const stored = fl.find(x => x.id === m.id);
         if (stored && stored !== m) for (const f of fields) stored[f] = m[f];
         this.scheduleFileWrite();
      }
   }

   remove(ids) {
      const set = new Set(ids);
      for (const [room, list] of this.cache) {
         const next = list.filter(m => !set.has(m.id));
         if (next.length !== list.length) this.cache.set(room, next);
      }
      if (this.mode === 'mongo') {
         this.col.deleteMany({ id: { $in: [...set] } }).catch(err => console.error('[Messages] Silinemedi:', err.message));
      } else {
         for (const room of Object.keys(this.fileData)) this.fileData[room] = this.fileData[room].filter(m => !set.has(m.id));
         this.scheduleFileWrite();
      }
   }

   scheduleFileWrite() {
      if (this.mode !== 'file' || this.fileTimer) return;
      this.fileTimer = setTimeout(() => {
         this.fileTimer = null;
         try {
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this.fileData), 'utf8');
            fs.renameSync(tmp, this.file);
         } catch (err) {
            console.error('[Messages] Dosyaya yazılamadı:', err.message);
         }
      }, 500);
   }

   async flush() {
      if (this.fileTimer) {
         clearTimeout(this.fileTimer);
         this.fileTimer = null;
         try { fs.writeFileSync(this.file, JSON.stringify(this.fileData), 'utf8'); } catch (e) {}
      }
   }
}

module.exports = { MessageStore, canonicalRoomId, LEGACY_ROOMS };
