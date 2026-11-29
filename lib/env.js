'use strict';
// Bağımlılıksız .env yükleyici. Render panelindeki değerler .env'den önceliklidir.
const fs = require('fs');
const path = require('path');

function loadEnv(file = path.join(__dirname, '..', '.env')) {
   if (!fs.existsSync(file)) return;
   try {
      const content = fs.readFileSync(file, 'utf8');
      for (const line of content.split(/\r?\n/)) {
         const trimmed = line.trim();
         if (!trimmed || trimmed.startsWith('#')) continue;
         const idx = trimmed.indexOf('=');
         if (idx <= 0) continue;
         const key = trimmed.slice(0, idx).trim();
         const value = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
         if (process.env[key] === undefined) process.env[key] = value;
      }
      console.log('[ENV] .env yüklendi.');
   } catch (err) {
      console.error('[ENV] .env okunamadı:', err.message);
   }
}

module.exports = { loadEnv };
