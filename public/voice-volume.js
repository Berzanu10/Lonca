/* Kişi başı ses seviyesi: 0-100, 50 = sesin geldiği hali, 0 = sessiz.
   Kulak sesi logaritmik duyduğu için çubuk desibel üzerinden ilerler; her adım eşit hissedilir. */
(function () {
    'use strict';

    const NORMAL = 50;
    const DB_PER_STEP_DOWN = 0.6;  // 10 -> -24 dB
    const DB_PER_STEP_UP = 0.36;   // 90 -> +14 dB, 100 -> +18 dB
    const LIMIT_DB = -3;
    const LIMIT_RATIO = 20;
    // DynamicsCompressor kendiliğinden kazanç ekler (Web Audio tanımı); 50'den 51'e geçiş sıçramasın diye geri al
    const MAKEUP_DB = 0.6 * -LIMIT_DB * (1 - 1 / LIMIT_RATIO);

    const clampLevel = (v) => Math.min(100, Math.max(0, Math.round(Number(v)) || 0));
    const dbToGain = (db) => Math.pow(10, db / 20);

    function levelToGain(level) {
        if (level <= 0) return 0;
        return dbToGain((level - NORMAL) * (level < NORMAL ? DB_PER_STEP_DOWN : DB_PER_STEP_UP));
    }

    // Eski kayıtlar 0-1 arası doğrudan kazançtı (1 = normal)
    function gainToLevel(gain) {
        if (!(gain > 0)) return 0;
        return Math.max(1, clampLevel(NORMAL + 20 * Math.log10(Math.min(1, gain)) / DB_PER_STEP_DOWN));
    }

    /** getContext: ortak AudioContext; getState(userId) -> { level, deafened } */
    function createMixer({ getContext, getState }) {
        const peers = new Map();
        let watchedCtx = null;

        // <audio> sesi yalnızca kısabilir; 50'nin üstü için Web Audio zinciri kurulur.
        // Sınırlayıcı, yükseltilen sesin patlamasını önler.
        function buildBooster(p) {
            const ctx = getContext();
            if (!ctx) return;
            if (ctx !== watchedCtx) { watchedCtx = ctx; ctx.addEventListener('statechange', syncAll); }
            try {
                const source = ctx.createMediaStreamSource(p.stream);
                const boost = ctx.createGain();
                const limiter = ctx.createDynamicsCompressor();
                limiter.threshold.value = LIMIT_DB;
                limiter.knee.value = 0;
                limiter.ratio.value = LIMIT_RATIO;
                limiter.attack.value = 0.002;
                limiter.release.value = 0.15;
                const out = ctx.createGain();
                out.gain.value = 0;
                source.connect(boost).connect(limiter).connect(out).connect(ctx.destination);
                p.booster = { ctx, boost, out, nodes: [source, boost, limiter, out] };
            } catch (e) {
                console.warn('[Ses] Yükseltici kurulamadı, ses normal seviyede çalınacak:', e);
            }
        }

        function sync(userId) {
            const p = peers.get(userId);
            if (!p) return;
            const { level, deafened } = getState(userId);
            const gain = levelToGain(level);
            if (gain > 1 && !p.booster) buildBooster(p);
            // AudioContext çalışmıyorsa <audio> normal seviyede çalar; ses hiçbir durumda kesilmez
            const boosted = gain > 1 && !!p.booster && p.booster.ctx.state === 'running';
            p.audio.volume = Math.min(1, gain);
            p.audio.muted = deafened || boosted;
            if (p.booster) {
                p.booster.boost.gain.value = Math.max(1, gain);
                p.booster.out.gain.value = boosted && !deafened ? dbToGain(-MAKEUP_DB) : 0;
            }
        }
        function syncAll() { peers.forEach((_, id) => sync(id)); }

        function detach(userId) {
            const p = peers.get(userId);
            if (!p) return;
            peers.delete(userId);
            if (p.booster) p.booster.nodes.forEach(n => n.disconnect());
        }

        // audio öğesi akışa bağlı kalmalı: Chrome uzak WebRTC sesini ancak o zaman Web Audio'ya verir
        function attach(userId, stream, audio) {
            detach(userId);
            peers.set(userId, { stream, audio, booster: null });
            sync(userId);
        }

        return { attach, detach, sync, syncAll, peers };
    }

    window.voiceVolume = { NORMAL, clampLevel, levelToGain, gainToLevel, createMixer };
})();
