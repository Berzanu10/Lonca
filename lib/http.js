'use strict';
// REST API: kimlik doğrulama, profil, sunucular, arkadaşlar, ICE sunucuları
const crypto = require('crypto');
const {
   IS_PRODUCTION, hashPassword, verifyPassword, safeEqualStr, generateToken, verifyToken,
   tokenFromRequest, setSessionCookie, clearSessionCookie, rateLimit, isAdminEmail
} = require('./security');
const { DEFAULT_SERVER_ID } = require('./store');
const { getIceServers } = require('./ice');

const MAX_AVATAR_CHARS = 300 * 1024;

function newId(prefix) {
   return prefix + crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, 'x').toLowerCase() + '_' + Date.now();
}

function cleanUsername(name) {
   return String(name || '').replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
}

function cleanChannelName(name) {
   return String(name || '').replace(/[<>"'`\\/]/g, '').trim().slice(0, 32);
}

function validEmail(email) {
   return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validAvatar(avatar) {
   if (avatar === '' || avatar == null) return true;
   if (typeof avatar !== 'string') return false;
   if (avatar.length > MAX_AVATAR_CHARS) return false;
   return /^data:image\/(png|jpe?g|webp|gif);base64,/.test(avatar) || /^https:\/\//.test(avatar);
}

function publicUser(u, withPrivate = false) {
   const out = {
      id: u.id,
      username: u.username,
      avatar: u.avatar || '',
      bio: u.bio || '',
      isAdmin: !!u.isAdmin
   };
   if (withPrivate) {
      out.email = u.email;
      out.hasPassword = !!u.password;
      out.hasGoogle = !!u.googleId;
   }
   return out;
}

function mountRoutes(app, ctx) {
   const { store, realtime } = ctx;

   function syncAdmin(user) {
      if (isAdminEmail(user.email) && !user.isAdmin) {
         user.isAdmin = true;
         store.save('users', user.id);
      }
   }

   function joinDefaultServer(userId) {
      if (store.addMember(DEFAULT_SERVER_ID, userId) && realtime) {
         realtime.broadcastServer(DEFAULT_SERVER_ID);
      }
   }

   function issueSession(res, user, extra = {}) {
      const token = generateToken({ userId: user.id });
      setSessionCookie(res, token);
      res.json({ success: true, token, user: publicUser(user, true), ...extra });
   }

   function authenticate(req, res, next) {
      const payload = verifyToken(tokenFromRequest(req));
      const user = payload && store.users[payload.userId];
      if (!user) return res.status(401).json({ error: 'Oturum geçersiz. Lütfen tekrar giriş yapın.', code: 'UNAUTHORIZED' });
      req.user = user;
      next();
   }

   // ---------- Genel ----------
   app.get('/healthz', (req, res) => res.json({ ok: true, storage: store.mode, uptime: Math.round(process.uptime()) }));

   app.get('/api/config', (req, res) => {
      res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || '' });
   });

   app.get('/api/ice-servers', authenticate, async (req, res) => {
      try {
         res.json({ success: true, iceServers: await getIceServers() });
      } catch (err) {
         res.json({ success: true, iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });
      }
   });

   // ---------- Kimlik doğrulama ----------
   app.use(['/api/auth/login', '/api/auth/register', '/api/auth/forgot-password', '/api/auth/reset-password', '/api/auth/google'],
      rateLimit(20, 10 * 60 * 1000));

   app.get('/api/auth/me', (req, res) => {
      const payload = verifyToken(tokenFromRequest(req));
      if (!payload) return res.status(401).json({ error: 'Oturum geçersiz veya süresi dolmuş.', code: 'UNAUTHORIZED' });
      const user = store.users[payload.userId];
      if (!user) return res.status(401).json({ error: 'Hesap bulunamadı.', code: 'UNAUTHORIZED' });
      syncAdmin(user);
      joinDefaultServer(user.id);
      // Kullanıldıkça oturum süresini uzat
      issueSession(res, user);
   });

   app.post('/api/auth/register', (req, res) => {
      const username = cleanUsername(req.body.username);
      const email = String(req.body.email || '').toLowerCase().trim();
      const password = String(req.body.password || '');
      if (!username || !email || !password) return res.status(400).json({ error: 'Lütfen tüm alanları doldurun.' });
      if (username.length < 2) return res.status(400).json({ error: 'Kullanıcı adı en az 2 karakter olmalı.' });
      if (!validEmail(email)) return res.status(400).json({ error: 'Geçerli bir e-posta adresi girin.' });
      if (password.length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı.' });
      if (store.findUserByEmail(email)) return res.status(400).json({ error: 'Bu e-posta adresiyle zaten kayıtlı bir hesap var.' });

      const id = newId('user_');
      store.users[id] = {
         id, username, email,
         password: hashPassword(password),
         avatar: '', bio: '',
         isAdmin: isAdminEmail(email),
         createdAt: Date.now()
      };
      store.save('users', id);
      joinDefaultServer(id);
      if (realtime) realtime.broadcastPresence();
      issueSession(res, store.users[id]);
   });

   app.post('/api/auth/login', (req, res) => {
      const email = String(req.body.email || '').toLowerCase().trim();
      const password = String(req.body.password || '');
      if (!email || !password) return res.status(400).json({ error: 'Lütfen e-posta ve şifrenizi girin.' });
      const user = store.findUserByEmail(email);
      if (!user) return res.status(400).json({ error: 'Bu e-postayla kayıtlı hesap bulunamadı.' });
      if (!user.password) return res.status(400).json({ error: 'Bu hesap Google ile oluşturulmuş. "Google ile Giriş" butonunu kullanın.' });
      if (!verifyPassword(password, user.password)) return res.status(400).json({ error: 'E-posta veya şifre hatalı.' });
      // Eski formatlı şifreyi güçlü formata yükselt
      if (!user.password.startsWith('v2$')) { user.password = hashPassword(password); store.save('users', user.id); }
      syncAdmin(user);
      joinDefaultServer(user.id);
      issueSession(res, user);
   });

   async function verifyGoogleCredential(credential) {
      const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
      if (!r.ok) return null;
      const info = await r.json();
      if (!info || !info.email || !info.sub) return null;
      if (info.iss !== 'accounts.google.com' && info.iss !== 'https://accounts.google.com') return null;
      if (process.env.GOOGLE_CLIENT_ID && info.aud !== process.env.GOOGLE_CLIENT_ID) return null;
      if (info.email_verified !== true && info.email_verified !== 'true') return null;
      if (info.exp && Number(info.exp) * 1000 < Date.now()) return null;
      return info;
   }

   const ALLOW_MOCK_GOOGLE = process.env.ALLOW_MOCK_GOOGLE === 'true' || (!IS_PRODUCTION && !process.env.GOOGLE_CLIENT_ID);

   app.post('/api/auth/google', async (req, res) => {
      const { credential, mock } = req.body;
      let email, name, picture, sub;
      if (mock) {
         if (!ALLOW_MOCK_GOOGLE) return res.status(403).json({ error: 'Deneme girişi bu ortamda kapalı.' });
         email = String(req.body.email || '').toLowerCase().trim();
         if (!validEmail(email)) return res.status(400).json({ error: 'Geçerli bir e-posta girin.' });
         name = req.body.name || email.split('@')[0];
         picture = req.body.picture || '';
         sub = 'mock_google_' + email;
      } else {
         if (!credential) return res.status(400).json({ error: 'Google kimlik verisi eksik.' });
         let info = null;
         try { info = await verifyGoogleCredential(credential); } catch (e) { console.error('[Google] Doğrulama hatası:', e.message); }
         if (!info) return res.status(400).json({ error: 'Google doğrulaması başarısız. Tekrar deneyin.' });
         email = info.email.toLowerCase().trim();
         name = info.name || email.split('@')[0];
         picture = info.picture || '';
         sub = info.sub;
      }

      let user = store.findUserByGoogleId(sub) || store.findUserByEmail(email);
      let isNewUser = false;
      if (!user) {
         isNewUser = true;
         const id = newId('user_g_');
         user = store.users[id] = {
            id,
            username: cleanUsername(name) || 'Lonca Üyesi',
            email, googleId: sub,
            avatar: picture, bio: '',
            isAdmin: isAdminEmail(email),
            createdAt: Date.now()
         };
         store.save('users', id);
         if (realtime) realtime.broadcastPresence();
      } else {
         let changed = false;
         if (!user.googleId) { user.googleId = sub; changed = true; }
         if (picture && !user.avatar) { user.avatar = picture; changed = true; }
         if (changed) store.save('users', user.id);
      }
      syncAdmin(user);
      joinDefaultServer(user.id);
      issueSession(res, user, { isNewUser });
   });

   app.post('/api/auth/logout', (req, res) => {
      clearSessionCookie(res);
      res.json({ success: true });
   });

   // ---------- Şifre sıfırlama ----------
   const passwordResetCodes = new Map();
   let transporter = null;
   if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      const nodemailer = require('nodemailer');
      const port = Number(process.env.SMTP_PORT || 587);
      transporter = nodemailer.createTransport({
         host: process.env.SMTP_HOST || 'smtp.gmail.com',
         port,
         secure: port === 465,
         auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      });
   }

   app.post('/api/auth/forgot-password', (req, res) => {
      const email = String(req.body.email || '').toLowerCase().trim();
      if (!email) return res.status(400).json({ error: 'Lütfen e-posta adresinizi girin.' });
      const user = store.findUserByEmail(email);
      if (!user) return res.status(400).json({ error: 'Bu e-postayla kayıtlı hesap bulunamadı.' });
      if (!user.password) return res.status(400).json({ error: 'Bu hesap Google ile oluşturulmuş. Google ile giriş yapın.' });
      if (!transporter) {
         if (!IS_PRODUCTION) {
            const code = Math.floor(100000 + Math.random() * 900000).toString();
            passwordResetCodes.set(email, { code, expires: Date.now() + 15 * 60 * 1000, attempts: 0 });
            console.log(`[ŞİFRE SIFIRLAMA] ${email} kodu: ${code}`);
            return res.json({ success: true, message: 'Kod sunucu konsoluna yazıldı (geliştirme modu).' });
         }
         return res.status(503).json({ error: 'E-posta gönderimi ayarlanmamış. Yöneticiden şifreni sıfırlamasını iste ya da Google ile giriş yap.' });
      }
      const code = crypto.randomInt(100000, 1000000).toString();
      passwordResetCodes.set(email, { code, expires: Date.now() + 15 * 60 * 1000, attempts: 0 });
      transporter.sendMail({
         from: process.env.SMTP_FROM || `"Lonca" <${process.env.SMTP_USER}>`,
         to: email,
         subject: 'Lonca şifre sıfırlama kodu',
         text: `Lonca şifreni sıfırlamak için kodun: ${code} (15 dakika geçerli)`,
         html: `<div style="font-family:Segoe UI,sans-serif;background:#1e1f22;color:#dbdee1;padding:28px;border-radius:8px;max-width:480px;margin:auto">
            <h2 style="color:#5865F2;margin-top:0">Lonca şifre sıfırlama</h2>
            <p>Şifreni sıfırlamak için kodun:</p>
            <div style="background:#2b2d31;padding:14px;border-radius:4px;text-align:center;font-size:2rem;font-weight:bold;letter-spacing:4px;color:#fff">${code}</div>
            <p style="font-size:.85rem;color:#949ba4">Kod 15 dakika geçerli. Bu isteği sen yapmadıysan bu e-postayı yok say.</p></div>`
      }).catch(err => console.error('[SMTP] Gönderilemedi:', err.message));
      res.json({ success: true, message: 'Şifre sıfırlama kodu e-postana gönderildi.' });
   });

   app.post('/api/auth/reset-password', (req, res) => {
      const email = String(req.body.email || '').toLowerCase().trim();
      const code = String(req.body.code || '').trim();
      const newPassword = String(req.body.newPassword || '');
      if (!email || !code || !newPassword) return res.status(400).json({ error: 'Lütfen tüm alanları doldurun.' });
      const user = store.findUserByEmail(email);
      const entry = passwordResetCodes.get(email);
      if (!user || !entry || entry.expires < Date.now() || entry.attempts >= 5) {
         passwordResetCodes.delete(email);
         return res.status(400).json({ error: 'Geçersiz veya süresi dolmuş kod.' });
      }
      if (!safeEqualStr(entry.code, code)) {
         entry.attempts++;
         return res.status(400).json({ error: 'Geçersiz veya süresi dolmuş kod.' });
      }
      if (newPassword.length < 6) return res.status(400).json({ error: 'Yeni şifre en az 6 karakter olmalı.' });
      user.password = hashPassword(newPassword);
      passwordResetCodes.delete(email);
      store.save('users', user.id);
      res.json({ success: true, message: 'Şifren sıfırlandı. Yeni şifrenle giriş yapabilirsin.' });
   });

   // ---------- Profil ----------
   app.post('/api/users/profile', authenticate, (req, res) => {
      const user = req.user;
      const { username, avatar, oldPassword, newPassword, bio } = req.body;

      if (newPassword) {
         if (user.password) {
            if (!oldPassword) return res.status(400).json({ error: 'Şifreni değiştirmek için mevcut şifreni gir.' });
            if (!verifyPassword(oldPassword, user.password)) return res.status(400).json({ error: 'Mevcut şifre hatalı.' });
         }
         // Google hesabına ilk kez şifre ekleniyorsa eski şifre gerekmez
         if (String(newPassword).length < 6) return res.status(400).json({ error: 'Yeni şifre en az 6 karakter olmalı.' });
         user.password = hashPassword(String(newPassword));
      }
      if (username !== undefined) {
         const name = cleanUsername(username);
         if (name.length < 2) return res.status(400).json({ error: 'Kullanıcı adı en az 2 karakter olmalı.' });
         user.username = name;
      }
      if (avatar !== undefined) {
         if (!validAvatar(avatar)) return res.status(400).json({ error: 'Profil fotoğrafı geçersiz veya çok büyük.' });
         user.avatar = avatar || '';
      }
      if (bio !== undefined) user.bio = String(bio || '').slice(0, 190);

      store.save('users', user.id);
      if (realtime) realtime.onUserChanged(user.id);
      res.json({ success: true, user: publicUser(user, true) });
   });

   app.get('/api/users/:userId', authenticate, (req, res) => {
      const u = store.users[req.params.userId];
      if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
      res.json({ success: true, user: publicUser(u) });
   });

   // ---------- Sunucular ----------
   function canManage(server, user) {
      return !!server && (server.ownerId === user.id || user.isAdmin);
   }

   app.get('/api/servers', authenticate, (req, res) => {
      const servers = Object.values(store.servers).filter(s => store.isMember(s.id, req.user.id));
      res.json({ success: true, servers });
   });

   app.post('/api/servers/create', authenticate, (req, res) => {
      const name = cleanChannelName(req.body.name);
      if (!name) return res.status(400).json({ error: 'Sunucu adı boş olamaz.' });
      const id = newId('server_');
      store.servers[id] = {
         id, name,
         ownerId: req.user.id,
         inviteCode: crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase(),
         members: [req.user.id],
         channels: { text: ['genel'], voice: ['sohbet'] }
      };
      store.save('servers', id);
      res.json({ success: true, server: store.servers[id] });
   });

   app.post('/api/servers/join', authenticate, (req, res) => {
      const code = String(req.body.inviteCode || '').trim().toUpperCase();
      if (!code) return res.status(400).json({ error: 'Davet kodu boş olamaz.' });
      const server = Object.values(store.servers).find(s => s.inviteCode === code);
      if (!server) return res.status(404).json({ error: 'Geçersiz davet kodu.' });
      if (server.members.includes(req.user.id)) return res.status(400).json({ error: 'Bu sunucuya zaten katılmışsın.' });
      store.addMember(server.id, req.user.id);
      if (realtime) realtime.broadcastServer(server.id);
      res.json({ success: true, server });
   });

   app.post('/api/servers/:serverId/update', authenticate, (req, res) => {
      const server = store.servers[req.params.serverId];
      if (!server) return res.status(404).json({ error: 'Sunucu bulunamadı.' });
      if (!canManage(server, req.user)) return res.status(403).json({ error: 'Bu işlem için yetkin yok.' });
      const name = cleanChannelName(req.body.name);
      if (!name) return res.status(400).json({ error: 'Sunucu adı boş olamaz.' });
      server.name = name;
      store.save('servers', server.id);
      if (realtime) realtime.broadcastServer(server.id);
      res.json({ success: true, server });
   });

   app.post('/api/servers/:serverId/leave', authenticate, (req, res) => {
      const server = store.servers[req.params.serverId];
      if (!server) return res.status(404).json({ error: 'Sunucu bulunamadı.' });
      if (server.id === DEFAULT_SERVER_ID) return res.status(400).json({ error: 'Ana sunucudan ayrılamazsın.' });
      if (server.ownerId === req.user.id) return res.status(400).json({ error: 'Sunucu sahibi ayrılamaz; sunucuyu silmelisin.' });
      server.members = server.members.filter(m => m !== req.user.id);
      store.save('servers', server.id);
      if (realtime) realtime.broadcastServer(server.id);
      res.json({ success: true });
   });

   app.delete('/api/servers/:serverId', authenticate, (req, res) => {
      const server = store.servers[req.params.serverId];
      if (!server) return res.status(404).json({ error: 'Sunucu bulunamadı.' });
      if (!canManage(server, req.user)) return res.status(403).json({ error: 'Bu işlem için yetkin yok.' });
      if (server.id === DEFAULT_SERVER_ID) return res.status(400).json({ error: 'Ana sunucu silinemez.' });
      store.remove('servers', server.id);
      if (realtime) realtime.io.emit('server-deleted', server.id);
      res.json({ success: true });
   });

   // ---------- Arkadaşlar & DM ----------
   function friendCard(id) {
      const u = store.users[id];
      return { id, username: u ? u.username : 'Silinmiş kullanıcı', avatar: u ? (u.avatar || '') : '' };
   }

   function notifyFriends(...ids) {
      if (!realtime) return;
      for (const id of ids) realtime.emitToUser(id, 'friend-update');
   }

   app.get('/api/friends', authenticate, (req, res) => {
      const f = store.getFriends(req.user.id);
      res.json({
         success: true,
         friendsData: {
            friends: f.friends.filter(id => store.users[id]).map(friendCard),
            pending_incoming: f.pending_incoming.filter(id => store.users[id]).map(friendCard),
            pending_outgoing: f.pending_outgoing.filter(id => store.users[id]).map(friendCard),
            dms: f.dms.filter(id => store.users[id]).map(friendCard)
         }
      });
   });

   app.post('/api/friends/request', authenticate, (req, res) => {
      const target = String(req.body.target || '').trim().toLowerCase();
      if (!target) return res.status(400).json({ error: 'Kullanıcı adı veya e-posta gir.' });
      const targetUser = Object.values(store.users).find(u =>
         (u.email || '').toLowerCase() === target || (u.username || '').toLowerCase() === target);
      if (!targetUser) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
      if (targetUser.id === req.user.id) return res.status(400).json({ error: 'Kendine istek gönderemezsin.' });

      const mine = store.getFriends(req.user.id);
      const theirs = store.getFriends(targetUser.id);
      if (mine.friends.includes(targetUser.id)) return res.status(400).json({ error: 'Zaten arkadaşsınız.' });
      if (mine.pending_outgoing.includes(targetUser.id)) return res.status(400).json({ error: 'Zaten bekleyen bir istek var.' });
      // Karşı taraf zaten istek göndermişse doğrudan arkadaş ol
      if (mine.pending_incoming.includes(targetUser.id)) {
         mine.pending_incoming = mine.pending_incoming.filter(id => id !== targetUser.id);
         theirs.pending_outgoing = theirs.pending_outgoing.filter(id => id !== req.user.id);
         mine.friends.push(targetUser.id);
         theirs.friends.push(req.user.id);
      } else {
         mine.pending_outgoing.push(targetUser.id);
         theirs.pending_incoming.push(req.user.id);
      }
      store.save('friends', req.user.id);
      store.save('friends', targetUser.id);
      notifyFriends(req.user.id, targetUser.id);
      res.json({ success: true, message: 'Arkadaşlık isteği gönderildi.' });
   });

   app.post('/api/friends/accept', authenticate, (req, res) => {
      const friendId = String(req.body.friendId || '');
      const mine = store.getFriends(req.user.id);
      if (!mine.pending_incoming.includes(friendId)) return res.status(400).json({ error: 'Böyle bir istek bulunamadı.' });
      const theirs = store.getFriends(friendId);
      mine.pending_incoming = mine.pending_incoming.filter(id => id !== friendId);
      theirs.pending_outgoing = theirs.pending_outgoing.filter(id => id !== req.user.id);
      if (!mine.friends.includes(friendId)) mine.friends.push(friendId);
      if (!theirs.friends.includes(req.user.id)) theirs.friends.push(req.user.id);
      store.save('friends', req.user.id);
      store.save('friends', friendId);
      notifyFriends(req.user.id, friendId);
      res.json({ success: true });
   });

   app.post('/api/friends/reject', authenticate, (req, res) => {
      const friendId = String(req.body.friendId || '');
      const mine = store.getFriends(req.user.id);
      const theirs = store.getFriends(friendId);
      for (const k of ['pending_incoming', 'pending_outgoing', 'friends']) {
         mine[k] = mine[k].filter(id => id !== friendId);
         theirs[k] = theirs[k].filter(id => id !== req.user.id);
      }
      store.save('friends', req.user.id);
      store.save('friends', friendId);
      notifyFriends(req.user.id, friendId);
      res.json({ success: true });
   });

   app.post('/api/friends/dm', authenticate, (req, res) => {
      const friendId = String(req.body.friendId || '');
      if (!store.users[friendId]) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
      const mine = store.getFriends(req.user.id);
      const theirs = store.getFriends(friendId);
      if (!mine.dms.includes(friendId)) { mine.dms.push(friendId); store.save('friends', req.user.id); }
      if (!theirs.dms.includes(req.user.id)) { theirs.dms.push(req.user.id); store.save('friends', friendId); }
      notifyFriends(req.user.id, friendId);
      res.json({ success: true });
   });
}

module.exports = { mountRoutes, cleanChannelName, cleanUsername, publicUser };
