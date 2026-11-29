'use strict';
// Socket.io: çevrimiçi durumu, sohbet, ses odaları ve WebRTC sinyalleşmesi.
//
// Ses odaları kullanıcı kimliğiyle (userId) tutulur. Her ses bağlantısının bir
// sessionId'si vardır; istemci kısa bir kopmadan sonra aynı sessionId ile geri
// gelirse kimse "çıktı/girdi" görmez. Socket kopunca kişi VOICE_GRACE_MS boyunca
// odada "yeniden bağlanıyor" olarak kalır; ses zaten tarayıcılar arasında
// doğrudan aktığı için bu sürede konuşma kesilmez.
const crypto = require('crypto');
const { verifyToken, readCookie, SESSION_COOKIE_NAME } = require('./security');
const { DEFAULT_SERVER_ID } = require('./store');
const { canonicalRoomId } = require('./messages');
const { cleanChannelName } = require('./http');

const VOICE_GRACE_MS = 20000;
const REACTION_EMOJIS = ['👍', '❤️', '😂', '🔥', '😮', '👏'];
const MAX_IMAGE_CHARS = 3 * 1024 * 1024;
const LEGACY_VOICE_ROOMS = ['sohbet', 'oyun', 'sessiz'];

function newMsgId(prefix = 'msg_') {
   return prefix + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
}

function extractMentions(text) {
   if (!text) return [];
   const found = new Set();
   const re = /@([A-Za-z0-9_\.\-]{2,32})/g;
   let m;
   while ((m = re.exec(text)) !== null) found.add(m[1].toLowerCase());
   return [...found];
}

function messagePayload(m) {
   return {
      id: m.id,
      roomId: m.roomId,
      sender: m.sender,
      senderId: m.senderId || null,
      text: m.text || '',
      image: m.image || null,
      isSystem: !!m.isSystem,
      pinned: !!m.pinned,
      replyTo: m.replyTo || null,
      reactions: m.reactions || {},
      mentions: m.mentions || [],
      editedAt: m.editedAt || null,
      timestamp: m.timestamp || Date.now()
   };
}

function setupRealtime(io, ctx) {
   const { store, messages } = ctx;

   const userSockets = new Map();   // userId -> Set<socket>
   const peerIds = new Map();       // userId -> PeerJS id (özel görüntülü aramalar için)
   const voiceRooms = {};           // roomId -> { userId: entry }
   const voiceOf = new Map();       // userId -> roomId
   const graceTimers = new Map();   // userId -> timeout

   // ---------- Yardımcılar ----------
   function userOf(socket) {
      const id = socket.data.userId;
      return id ? store.users[id] || null : null;
   }

   function emitToUser(userId, ev, ...args) {
      const set = userSockets.get(userId);
      if (!set) return;
      for (const s of set) s.emit(ev, ...args);
   }

   function serverIdFromRoom(prefix, roomId) {
      if (!roomId.startsWith(prefix)) return null;
      const rest = roomId.slice(prefix.length);
      // Sunucu kimlikleri '_' içerebilir; en uzun eşleşen sunucuyu seç
      let best = null;
      for (const sid of Object.keys(store.servers)) {
         if (rest.startsWith(sid + '_') && (!best || sid.length > best.length)) best = sid;
      }
      return best ? { serverId: best, channel: rest.slice(best.length + 1) } : null;
   }

   function dmParticipants(roomId) {
      if (!roomId.startsWith('dm_')) return null;
      const rest = roomId.slice(3);
      for (const a of Object.keys(store.users)) {
         if (rest.startsWith(a + '_')) {
            const b = rest.slice(a.length + 1);
            if (store.users[b]) return [a, b];
         }
      }
      return null;
   }

   // Bir metin odasını kimlerin göreceği (null = erişim yok)
   function textRoomAudience(roomId, userId) {
      const dm = dmParticipants(roomId);
      if (dm) return dm.includes(userId) ? dm : null;
      const sr = serverIdFromRoom('serverChannel_', roomId);
      if (sr && store.isMember(sr.serverId, userId)) {
         const s = store.servers[sr.serverId];
         return sr.serverId === DEFAULT_SERVER_ID ? Object.keys(store.users) : s.members;
      }
      return null;
   }

   function canJoinVoice(roomId, userId) {
      if (LEGACY_VOICE_ROOMS.includes(roomId)) return true;
      const sr = serverIdFromRoom('serverVoice_', roomId);
      return !!(sr && store.isMember(sr.serverId, userId) && store.servers[sr.serverId].channels.voice.includes(sr.channel));
   }

   function canModerateRoom(user, roomId) {
      if (!user) return false;
      if (user.isAdmin) return true;
      const sr = serverIdFromRoom('serverChannel_', roomId) || serverIdFromRoom('serverVoice_', roomId);
      return !!(sr && store.servers[sr.serverId] && store.servers[sr.serverId].ownerId === user.id);
   }

   // ---------- Çevrimiçi listesi ----------
   function presence() {
      const out = {};
      for (const u of Object.values(store.users)) {
         out[u.id] = {
            userId: u.id,
            username: u.username,
            avatar: u.avatar || '',
            isAdmin: !!u.isAdmin,
            isOnline: userSockets.has(u.id),
            peerId: peerIds.get(u.id) || null
         };
      }
      // Eski sürümden kalan, henüz yeni sürüme giriş yapmamış üyeler
      for (const l of store.activeLegacy()) {
         out[l.userId] = {
            userId: l.userId,
            username: l.username,
            avatar: l.avatar || '',
            isAdmin: false,
            isOnline: false,
            peerId: null,
            legacy: true,
            legacyServers: l.servers
         };
      }
      return out;
   }

   let presenceTimer = null;
   function broadcastPresence() {
      if (presenceTimer) return;
      presenceTimer = setTimeout(() => {
         presenceTimer = null;
         io.emit('global-users', presence());
      }, 120);
   }

   function broadcastServer(serverId) {
      const s = store.servers[serverId];
      if (s) io.emit('server-update', serverId, s);
   }

   // ---------- Ses odası durumu ----------
   function publicVoiceState() {
      const out = {};
      for (const [roomId, room] of Object.entries(voiceRooms)) {
         const r = {};
         for (const [uid, e] of Object.entries(room)) {
            r[uid] = {
               userId: uid,
               username: e.username,
               avatar: e.avatar || '',
               mic: e.mic,
               deaf: e.deaf,
               isSharingScreen: !!e.isSharingScreen,
               sessionId: e.sessionId,
               reconnecting: !!e.disconnectedAt
            };
         }
         if (Object.keys(r).length) out[roomId] = r;
      }
      return out;
   }

   function broadcastVoice() {
      io.emit('voice-rooms-state', publicVoiceState());
   }

   function removeFromVoice(userId, reason, { silent = false } = {}) {
      const roomId = voiceOf.get(userId);
      if (!roomId) return;
      const room = voiceRooms[roomId];
      const entry = room && room[userId];
      voiceOf.delete(userId);
      const t = graceTimers.get(userId);
      if (t) { clearTimeout(t); graceTimers.delete(userId); }
      if (!entry) return;
      delete room[userId];
      if (!Object.keys(room).length) delete voiceRooms[roomId];
      const sock = io.sockets.sockets.get(entry.socketId);
      if (sock) {
         sock.leave('voice-' + roomId);
         if (sock.data.voiceRoom === roomId) { sock.data.voiceRoom = null; sock.data.voiceSession = null; }
      }
      if (!silent) {
         io.to('voice-' + roomId).emit('voice-user-left', {
            roomId, userId, peerId: userId, username: entry.username, reason
         });
         if (entry.isSharingScreen) io.to('voice-' + roomId).emit('stream-stopped', { roomId, userId, peerId: userId });
      }
      broadcastVoice();
   }

   function voiceEntryFor(socket) {
      const uid = socket.data.userId;
      const roomId = socket.data.voiceRoom;
      if (!uid || !roomId) return null;
      const e = voiceRooms[roomId] && voiceRooms[roomId][uid];
      return e && e.socketId === socket.id ? e : null;
   }

   function onUserChanged(userId) {
      const u = store.users[userId];
      const roomId = voiceOf.get(userId);
      if (u && roomId && voiceRooms[roomId] && voiceRooms[roomId][userId]) {
         voiceRooms[roomId][userId].username = u.username;
         voiceRooms[roomId][userId].avatar = u.avatar || '';
         broadcastVoice();
      }
      const set = userSockets.get(userId);
      if (set && u) for (const s of set) s.data.username = u.username;
      broadcastPresence();
   }

   function kickUserEverywhere(userId) {
      removeFromVoice(userId, 'kicked');
      const set = userSockets.get(userId);
      if (!set) return;
      for (const s of [...set]) {
         s.emit('kicked-from-server');
         s.disconnect(true);
      }
   }

   // ---------- Kimlik ----------
   io.use((socket, next) => {
      let token = socket.handshake.auth && socket.handshake.auth.token;
      let payload = token ? verifyToken(String(token)) : null;
      if (!payload) payload = verifyToken(readCookie(socket.handshake.headers.cookie, SESSION_COOKIE_NAME));
      socket.data.userId = payload && store.users[payload.userId] ? payload.userId : null;
      next();
   });

   function attach(socket) {
      const uid = socket.data.userId;
      if (!uid || socket.data.attached) return;
      socket.data.attached = true;
      if (!userSockets.has(uid)) userSockets.set(uid, new Set());
      userSockets.get(uid).add(socket);
      socket.join('user-' + uid);
      if (store.addMember(DEFAULT_SERVER_ID, uid)) broadcastServer(DEFAULT_SERVER_ID);
      broadcastPresence();
   }

   io.on('connection', (socket) => {
      attach(socket);

      // Rate limit: 10 mesaj / 5 sn
      const sendTimes = [];
      function allowSend() {
         const now = Date.now();
         while (sendTimes.length && now - sendTimes[0] > 5000) sendTimes.shift();
         if (sendTimes.length >= 10) return false;
         sendTimes.push(now);
         return true;
      }

      socket.on('register', (peerId, _username, _userId, _avatar, _adminToken, sessionToken) => {
         if (!socket.data.userId && sessionToken) {
            const p = verifyToken(String(sessionToken));
            if (p && store.users[p.userId]) socket.data.userId = p.userId;
         }
         const user = userOf(socket);
         if (!user) { socket.emit('auth-required'); return; }
         attach(socket);
         if (typeof peerId === 'string' && peerId.length < 100) peerIds.set(user.id, peerId);
         socket.data.peerId = peerId;
         const def = store.servers[DEFAULT_SERVER_ID];
         socket.emit('admin-status', !!user.isAdmin);
         socket.emit('channels-list', { text: def.channels.text, voice: def.channels.voice });
         socket.emit('global-users', presence());
         socket.emit('voice-rooms-state', publicVoiceState());
         broadcastPresence();
      });

      // ---------- Metin ----------
      socket.on('join-text-room', async (rawRoomId) => {
         const user = userOf(socket);
         if (!user || typeof rawRoomId !== 'string') return;
         const roomId = canonicalRoomId(rawRoomId);
         if (!textRoomAudience(roomId, user.id)) { socket.emit('chat-history', [], rawRoomId); return; }
         if (socket.data.textRoom && socket.data.textRoom !== roomId) socket.leave('text-' + socket.data.textRoom);
         socket.data.textRoom = roomId;
         socket.data.textRoomRequested = rawRoomId;
         socket.join('text-' + roomId);
         try {
            const list = await messages.history(roomId);
            if (socket.data.textRoom !== roomId) return; // bu arada başka kanala geçti
            socket.emit('chat-history', list.map(messagePayload), rawRoomId);
         } catch (err) {
            console.error('[Chat] Geçmiş yüklenemedi:', err.message);
            socket.emit('chat-history', [], rawRoomId);
         }
      });

      socket.on('chat-message', async (data) => {
         const user = userOf(socket);
         const roomId = socket.data.textRoom;
         if (!user || !roomId) return;
         const audience = textRoomAudience(roomId, user.id);
         if (!audience) return;
         if (!allowSend()) { socket.emit('chat-error', 'Çok hızlı mesaj gönderiyorsun, biraz yavaşla.'); return; }

         let text = '';
         let image = null;
         let replyTo = null;
         if (typeof data === 'string') {
            text = data;
         } else if (data && typeof data === 'object') {
            text = String(data.text || '');
            if (typeof data.image === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/.test(data.image)) {
               if (data.image.length > MAX_IMAGE_CHARS) { socket.emit('chat-error', 'Görsel çok büyük.'); return; }
               image = data.image;
            }
            if (data.replyTo && typeof data.replyTo.id === 'string') {
               replyTo = {
                  id: data.replyTo.id.slice(0, 80),
                  sender: String(data.replyTo.sender || '').slice(0, 40),
                  text: String(data.replyTo.text || '').slice(0, 180)
               };
            }
         }
         text = text.trim().slice(0, 4000);
         if (!text && !image) return;

         const msg = await messages.add({
            id: newMsgId(),
            roomId,
            sender: user.username,
            senderId: user.id,
            text, image, replyTo,
            reactions: {},
            mentions: extractMentions(text),
            timestamp: Date.now()
         });
         const payload = messagePayload(msg);
         io.to('text-' + roomId).emit('create-message', payload);

         const activity = { roomId, messageId: msg.id, mentions: msg.mentions, sender: user.username, senderId: user.id };
         for (const uid of audience) {
            if (uid === user.id) continue;
            emitToUser(uid, 'channel-activity', activity);
         }
         const dm = dmParticipants(roomId);
         if (dm) {
            const other = dm[0] === user.id ? dm[1] : dm[0];
            emitToUser(other, 'dm-received', {
               senderId: user.id, senderName: user.username,
               message: text.slice(0, 200), image: !!image, roomId
            });
         }
      });

      socket.on('typing', () => {
         const user = userOf(socket);
         const roomId = socket.data.textRoom;
         if (!user || !roomId) return;
         const now = Date.now();
         if (socket.data.lastTyping && now - socket.data.lastTyping < 1500) return;
         socket.data.lastTyping = now;
         socket.to('text-' + roomId).emit('user-typing', { room: socket.data.textRoomRequested || roomId, roomId, username: user.username });
      });

      socket.on('edit-message', async ({ msgId, text } = {}) => {
         const user = userOf(socket);
         if (!user || typeof msgId !== 'string' || typeof text !== 'string') return;
         const m = await messages.find(msgId);
         if (!m || m.isSystem) return;
         const isOwner = m.senderId ? m.senderId === user.id : m.sender === user.username;
         if (!isOwner) return;
         const newText = text.trim().slice(0, 4000);
         if ((!newText && !m.image) || newText === m.text) return;
         m.text = newText;
         m.mentions = extractMentions(newText);
         m.editedAt = Date.now();
         messages.update(m, ['text', 'mentions', 'editedAt']);
         io.to('text-' + m.roomId).emit('message-edited', { id: m.id, text: m.text, mentions: m.mentions, editedAt: m.editedAt });
      });

      socket.on('react-message', async ({ msgId, emoji } = {}) => {
         const user = userOf(socket);
         if (!user || typeof msgId !== 'string' || !REACTION_EMOJIS.includes(emoji)) return;
         const m = await messages.find(msgId);
         if (!m || !textRoomAudience(m.roomId, user.id)) return;
         const reactions = m.reactions && typeof m.reactions === 'object' ? m.reactions : {};
         const list = Array.isArray(reactions[emoji]) ? reactions[emoji] : [];
         const i = list.indexOf(user.username);
         if (i >= 0) list.splice(i, 1); else list.push(user.username);
         if (list.length) reactions[emoji] = list; else delete reactions[emoji];
         m.reactions = reactions;
         messages.update(m, ['reactions']);
         io.to('text-' + m.roomId).emit('message-reactions', { msgId, reactions });
      });

      async function canDelete(user, m) {
         if (!user || !m) return false;
         if (user.isAdmin) return true;
         if (m.senderId ? m.senderId === user.id : m.sender === user.username) return true;
         return canModerateRoom(user, m.roomId);
      }

      socket.on('delete-message', async (msgId) => {
         const user = userOf(socket);
         if (!user || typeof msgId !== 'string') return;
         const m = await messages.find(msgId);
         if (!m || !(await canDelete(user, m))) return;
         messages.remove([msgId]);
         io.to('text-' + m.roomId).emit('message-deleted', msgId);
      });

      socket.on('bulk-delete-messages', async (ids) => {
         const user = userOf(socket);
         if (!user || !Array.isArray(ids)) return;
         const byRoom = new Map();
         for (const id of ids.slice(0, 200)) {
            if (typeof id !== 'string') continue;
            const m = await messages.find(id);
            if (!m || !(await canDelete(user, m))) continue;
            if (!byRoom.has(m.roomId)) byRoom.set(m.roomId, []);
            byRoom.get(m.roomId).push(id);
         }
         const all = [...byRoom.values()].flat();
         if (!all.length) return;
         messages.remove(all);
         for (const [roomId, list] of byRoom) io.to('text-' + roomId).emit('messages-bulk-deleted', list);
      });

      socket.on('pin-message', async (msgId) => {
         const user = userOf(socket);
         if (!user || typeof msgId !== 'string') return;
         const m = await messages.find(msgId);
         if (!m || m.isSystem || !textRoomAudience(m.roomId, user.id)) return;
         m.pinned = !m.pinned;
         messages.update(m, ['pinned']);
         io.to('text-' + m.roomId).emit('message-pinned-status', m.id, m.pinned, messagePayload(m));
         if (m.pinned) {
            const sys = await messages.add({
               id: newMsgId('sys_'),
               roomId: m.roomId,
               sender: 'Sistem',
               text: `${user.username} bir mesajı bu kanala sabitledi.`,
               timestamp: Date.now(),
               isSystem: true,
               pinnedMsgId: m.id
            });
            io.to('text-' + m.roomId).emit('create-message', messagePayload(sys));
         } else {
            const list = await messages.history(m.roomId);
            const sys = list.find(x => x.isSystem && x.pinnedMsgId === m.id);
            if (sys) {
               messages.remove([sys.id]);
               io.to('text-' + m.roomId).emit('message-deleted', sys.id);
            }
         }
      });

      // ---------- Ses ----------
      socket.on('voice-join', ({ roomId, sessionId, mic, deaf, rejoin } = {}) => {
         const user = userOf(socket);
         if (!user || typeof roomId !== 'string' || typeof sessionId !== 'string' || sessionId.length > 64) return;
         if (!canJoinVoice(roomId, user.id)) { socket.emit('voice-join-denied', { roomId }); return; }

         const prevRoom = voiceOf.get(user.id);
         const prev = prevRoom && voiceRooms[prevRoom] && voiceRooms[prevRoom][user.id];

         // Aynı oturum geri geldi (socket kopup bağlandı): sessizce yeniden bağla
         if (prev && prevRoom === roomId && prev.sessionId === sessionId) {
            const t = graceTimers.get(user.id);
            if (t) { clearTimeout(t); graceTimers.delete(user.id); }
            prev.socketId = socket.id;
            prev.disconnectedAt = null;
            prev.mic = mic !== false;
            if (typeof deaf === 'boolean') prev.deaf = deaf;
            socket.data.voiceRoom = roomId;
            socket.data.voiceSession = sessionId;
            socket.join('voice-' + roomId);
            broadcastVoice();
            return;
         }

         if (prev) {
            // Başka sekmeden/cihazdan bağlanmışsa eskisini bilgilendir
            if (prev.socketId !== socket.id) {
               const old = io.sockets.sockets.get(prev.socketId);
               if (old) {
                  old.emit('voice-session-replaced', { roomId: prevRoom });
                  old.leave('voice-' + prevRoom);
                  old.data.voiceRoom = null;
                  old.data.voiceSession = null;
               }
            }
            // Oda değiştiyse eski odaya "ayrıldı" de; aynı odada yeni oturumsa sessizce değiştir
            removeFromVoice(user.id, 'moved', { silent: prevRoom === roomId });
         }

         if (!voiceRooms[roomId]) voiceRooms[roomId] = {};
         voiceRooms[roomId][user.id] = {
            userId: user.id,
            username: user.username,
            avatar: user.avatar || '',
            mic: mic !== false,
            deaf: deaf !== false, // dikkat: true = kulaklık açık (istemcinin eski kuralı)
            isSharingScreen: false,
            sessionId,
            socketId: socket.id,
            joinedAt: Date.now(),
            disconnectedAt: null
         };
         voiceOf.set(user.id, roomId);
         socket.data.voiceRoom = roomId;
         socket.data.voiceSession = sessionId;
         socket.join('voice-' + roomId);

         const announce = !(prev && prevRoom === roomId) && !rejoin;
         if (announce) {
            socket.to('voice-' + roomId).emit('voice-user-joined', { roomId, userId: user.id, peerId: user.id, username: user.username });
         }
         broadcastVoice();
      });

      socket.on('voice-leave', () => {
         const user = userOf(socket);
         if (!user || !voiceEntryFor(socket)) return;
         removeFromVoice(user.id, 'leave');
      });

      socket.on('voice-state-update', (state) => {
         const e = voiceEntryFor(socket);
         if (!e || !state || typeof state !== 'object') return;
         e.mic = !!state.mic;
         e.deaf = !!state.deaf;
         io.emit('voice-user-state', { room: socket.data.voiceRoom, userId: e.userId, peerId: e.userId, mic: e.mic, deaf: e.deaf });
      });

      // WebRTC sinyalleri (offer/answer/ICE adayları) yalnızca aynı odadaki kişiye iletilir
      socket.on('rtc-signal', (msg) => {
         const e = voiceEntryFor(socket);
         if (!e || !msg || typeof msg.to !== 'string') return;
         const room = voiceRooms[socket.data.voiceRoom];
         const target = room && room[msg.to];
         if (!target || target.disconnectedAt) return;
         if (msg.toSession && msg.toSession !== target.sessionId) return;
         io.to(target.socketId).emit('rtc-signal', {
            from: e.userId,
            fromSession: e.sessionId,
            toSession: target.sessionId,
            data: msg.data
         });
      });

      socket.on('start-screen-share', () => {
         const e = voiceEntryFor(socket);
         if (!e) return;
         e.isSharingScreen = true;
         broadcastVoice();
         io.to('voice-' + socket.data.voiceRoom).emit('stream-started', {
            roomId: socket.data.voiceRoom, userId: e.userId, peerId: e.userId, username: e.username
         });
      });

      socket.on('stop-screen-share', () => {
         const e = voiceEntryFor(socket);
         if (!e || !e.isSharingScreen) return;
         e.isSharingScreen = false;
         broadcastVoice();
         io.to('voice-' + socket.data.voiceRoom).emit('stream-stopped', {
            roomId: socket.data.voiceRoom, userId: e.userId, peerId: e.userId, username: e.username
         });
      });

      socket.on('get-voice-state', () => socket.emit('voice-rooms-state', publicVoiceState()));

      // ---------- Yönetim ----------
      socket.on('create-channel', ({ serverId, name, type } = {}) => {
         const user = userOf(socket);
         const server = store.servers[serverId];
         if (!user || !server || !(server.ownerId === user.id || user.isAdmin)) return;
         if (type === 'text') {
            const formatted = cleanChannelName(name).toLowerCase().replace(/\s+/g, '-');
            if (!formatted || server.channels.text.includes(formatted)) return;
            server.channels.text.push(formatted);
         } else if (type === 'voice') {
            const formatted = cleanChannelName(name);
            if (!formatted || server.channels.voice.includes(formatted)) return;
            server.channels.voice.push(formatted);
         } else return;
         store.save('servers', serverId);
         broadcastServer(serverId);
      });

      socket.on('delete-channel', ({ serverId, name, type } = {}) => {
         const user = userOf(socket);
         const server = store.servers[serverId];
         if (!user || !server || !(server.ownerId === user.id || user.isAdmin)) return;
         if (type === 'text' && name !== 'genel') {
            server.channels.text = server.channels.text.filter(ch => ch !== name);
         } else if (type === 'voice') {
            server.channels.voice = server.channels.voice.filter(ch => ch !== name);
            const roomId = `serverVoice_${serverId}_${name}`;
            for (const uid of Object.keys(voiceRooms[roomId] || {})) {
               emitToUser(uid, 'kicked-from-voice');
               removeFromVoice(uid, 'kicked');
            }
         } else return;
         store.save('servers', serverId);
         broadcastServer(serverId);
      });

      socket.on('kick-from-voice', (targetUserId) => {
         const user = userOf(socket);
         const roomId = voiceOf.get(targetUserId);
         if (!user || !roomId || !canModerateRoom(user, roomId)) return;
         const e = voiceRooms[roomId][targetUserId];
         const s = e && io.sockets.sockets.get(e.socketId);
         if (s) s.emit('kicked-from-voice');
         removeFromVoice(targetUserId, 'kicked');
      });

      socket.on('kick-from-server', (targetUserId) => {
         const user = userOf(socket);
         if (!user || !user.isAdmin || targetUserId === user.id) return;
         kickUserEverywhere(targetUserId);
      });

      socket.on('remove-user', async (targetUserId) => {
         const user = userOf(socket);
         if (!user || !user.isAdmin || targetUserId === user.id) return;
         // Eski sürümden kalan isim kaydıysa listeden kalıcı olarak kaldır
         if (!store.users[targetUserId] && store.legacy[targetUserId]) {
            await store.removeLegacy(targetUserId);
            broadcastPresence();
            return;
         }
         if (!store.users[targetUserId]) return;
         kickUserEverywhere(targetUserId);
         store.remove('users', targetUserId);
         store.remove('friends', targetUserId);
         for (const [fid, f] of Object.entries(store.friends)) {
            let changed = false;
            for (const k of ['friends', 'pending_incoming', 'pending_outgoing', 'dms']) {
               if (Array.isArray(f[k]) && f[k].includes(targetUserId)) { f[k] = f[k].filter(id => id !== targetUserId); changed = true; }
            }
            if (changed) store.save('friends', fid);
         }
         for (const s of Object.values(store.servers)) {
            if (s.members.includes(targetUserId)) {
               s.members = s.members.filter(id => id !== targetUserId);
               store.save('servers', s.id);
               broadcastServer(s.id);
            }
         }
         peerIds.delete(targetUserId);
         broadcastPresence();
      });

      // Özel görüntülü arama sinyalleri (kamera açık/kapalı vb.)
      socket.on('call-signal', ({ targetUserId, targetPeerId, type, enabled } = {}) => {
         const user = userOf(socket);
         if (!user) return;
         let uid = targetUserId;
         if (!uid && targetPeerId) {
            for (const [k, v] of peerIds) if (v === targetPeerId) { uid = k; break; }
         }
         if (!uid) return;
         emitToUser(uid, 'call-signal', { fromPeerId: socket.data.peerId, senderId: user.id, type, enabled: !!enabled });
      });

      // ---------- Kopma ----------
      socket.on('disconnect', () => {
         const uid = socket.data.userId;
         if (!uid) return;
         const set = userSockets.get(uid);
         if (set) {
            set.delete(socket);
            if (!set.size) {
               userSockets.delete(uid);
               peerIds.delete(uid);
            }
         }
         const e = voiceEntryFor(socket);
         if (e) {
            e.disconnectedAt = Date.now();
            broadcastVoice();
            const t = setTimeout(() => {
               graceTimers.delete(uid);
               const roomId = voiceOf.get(uid);
               const cur = roomId && voiceRooms[roomId] && voiceRooms[roomId][uid];
               if (cur && cur.disconnectedAt) removeFromVoice(uid, 'timeout');
            }, VOICE_GRACE_MS);
            graceTimers.set(uid, t);
         }
         broadcastPresence();
      });
   });

   return { io, broadcastPresence, broadcastServer, emitToUser, onUserChanged, voiceRooms };
}

module.exports = { setupRealtime };
