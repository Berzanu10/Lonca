'use strict';
// Kimlik doğrulama yardımcıları: şifre hash, JWT, çerez, hız sınırlayıcı
const crypto = require('crypto');

const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 180; // 180 gün
const SESSION_COOKIE_NAME = 'lonca_session';
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || !!process.env.RENDER_EXTERNAL_URL;

// ---- Şifreler ----
const PBKDF2_ITERATIONS = 120000;

function hashPassword(password) {
   const salt = crypto.randomBytes(16).toString('hex');
   const hash = crypto.pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 64, 'sha512').toString('hex');
   return `v2$${PBKDF2_ITERATIONS}$${salt}$${hash}`;
}

function safeEqualStr(a, b) {
   const ba = Buffer.from(String(a));
   const bb = Buffer.from(String(b));
   return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function verifyPassword(password, storedPassword) {
   if (!storedPassword || typeof password !== 'string') return false;
   if (storedPassword.startsWith('v2$')) {
      const [, iter, salt, hash] = storedPassword.split('$');
      const verifyHash = crypto.pbkdf2Sync(password, salt, parseInt(iter, 10), 64, 'sha512').toString('hex');
      return safeEqualStr(hash, verifyHash);
   }
   // Eski format (salt:hash, 1000 iterasyon) — eski hesaplar giriş yapabilsin
   if (!storedPassword.includes(':')) return false;
   const [salt, hash] = storedPassword.split(':');
   const verifyHash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
   return safeEqualStr(hash, verifyHash);
}

// ---- JWT (bağımlılıksız HS256) ----
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
   JWT_SECRET = crypto.randomBytes(48).toString('hex');
   console.warn('================================================================');
   console.warn('[GÜVENLİK] JWT_SECRET tanımlı değil! Geçici anahtar kullanılıyor.');
   console.warn('Sunucu her yeniden başladığında herkes oturumdan düşer.');
   console.warn('Render > Environment kısmına kalıcı bir JWT_SECRET ekleyin.');
   console.warn('================================================================');
}
const JWT_SECRET_IS_EPHEMERAL = !process.env.JWT_SECRET;

function generateToken(payload) {
   payload = Object.assign({ exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS }, payload);
   const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
   const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
   const signature = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
   return `${header}.${body}.${signature}`;
}

function verifyToken(token) {
   try {
      if (typeof token !== 'string') return null;
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [header, body, signature] = parts;
      const validSignature = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
      if (!safeEqualStr(signature, validSignature)) return null;
      const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (data && data.exp && data.exp * 1000 < Date.now()) return null;
      return data;
   } catch (e) {
      return null;
   }
}

// ---- Çerezler ----
function readCookie(cookieHeader, name) {
   const cookies = String(cookieHeader || '').split(';').map(v => v.trim());
   const c = cookies.find(v => v.startsWith(name + '='));
   if (!c) return null;
   try { return decodeURIComponent(c.slice(name.length + 1)); } catch (e) { return null; }
}

function tokenFromRequest(req) {
   const authHeader = req.headers.authorization;
   if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      if (token && token !== 'null' && token !== 'undefined') return token;
   }
   return readCookie(req.headers.cookie, SESSION_COOKIE_NAME);
}

function sessionCookie(token, maxAge) {
   const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'Path=/',
      `Max-Age=${maxAge}`,
      'HttpOnly',
      'SameSite=Lax'
   ];
   if (IS_PRODUCTION) parts.push('Secure');
   return parts.join('; ');
}

function setSessionCookie(res, token) { res.setHeader('Set-Cookie', sessionCookie(token, SESSION_MAX_AGE_SECONDS)); }
function clearSessionCookie(res) { res.setHeader('Set-Cookie', sessionCookie('', 0)); }

// ---- Hız sınırlayıcı (kaba kuvvet denemelerine karşı) ----
const rateBuckets = new Map();
function rateLimit(maxHits, windowMs) {
   return (req, res, next) => {
      const key = req.path + '|' + (req.ip || '');
      const now = Date.now();
      const b = rateBuckets.get(key);
      if (!b || b.reset < now) { rateBuckets.set(key, { hits: 1, reset: now + windowMs }); return next(); }
      b.hits++;
      if (b.hits > maxHits) return res.status(429).json({ error: 'Çok fazla deneme. Lütfen biraz bekleyin.' });
      next();
   };
}
setInterval(() => { const n = Date.now(); for (const [k, b] of rateBuckets) if (b.reset < n) rateBuckets.delete(k); }, 10 * 60 * 1000).unref();

// ---- Yönetici e-postaları ----
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'berzanu10@gmail.com')
   .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
function isAdminEmail(email) {
   return !!email && ADMIN_EMAILS.includes(String(email).toLowerCase());
}

module.exports = {
   IS_PRODUCTION,
   SESSION_MAX_AGE_SECONDS,
   SESSION_COOKIE_NAME,
   JWT_SECRET_IS_EPHEMERAL,
   hashPassword,
   verifyPassword,
   safeEqualStr,
   generateToken,
   verifyToken,
   readCookie,
   tokenFromRequest,
   setSessionCookie,
   clearSessionCookie,
   rateLimit,
   isAdminEmail
};
