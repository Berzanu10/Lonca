/* Uzak ses dengeleyici: kısık gelen konuşmayı dinleyen tarafta yükseltir.
   Mikrofonlarda Chrome'un AGC'si kapalı (sistem mikrofon seviyesini düşürüyordu),
   bu yüzden seviye farkını burada kapatıyoruz. Zaten yeterli gelen sese dokunmaz. */
(function () {
    'use strict';

    const TARGET_DB = -20;     // hedef konuşma seviyesi (RMS, dBFS)
    const MAX_BOOST_DB = 15;
    const SILENCE_DB = -52;    // bunun altı konuşma sayılmaz; sessizlikte kazanç değişmez
    const TICK_MS = 100;

    /** getContext: ortak AudioContext; getState(userId) -> { volume, deafened, enabled } */
    window.createVoiceLeveler = function createVoiceLeveler({ getContext, getState }) {
        const peers = new Map();
        let watchedCtx = null;

        function sync(userId) {
            const p = peers.get(userId);
            if (!p) return;
            const { volume, deafened, enabled } = getState(userId);
            const ctx = p.out && p.out.context;
            // AudioContext çalışmıyorsa <audio> öğesi doğrudan çalar; ses hiçbir durumda kesilmez
            const useGraph = !!(enabled && ctx && ctx.state === 'running');
            p.audio.volume = volume;
            p.audio.muted = deafened || useGraph;
            if (p.out) p.out.gain.value = useGraph && !deafened ? volume : 0;
        }
        const syncAll = () => peers.forEach((_, id) => sync(id));

        function detach(userId) {
            const p = peers.get(userId);
            if (!p) return;
            peers.delete(userId);
            [p.source, p.boost, p.limiter, p.out].forEach(n => { try { if (n) n.disconnect(); } catch (e) {} });
        }

        // audio öğesi akışa bağlı kalmalı: Chrome uzak WebRTC sesini ancak o zaman Web Audio'ya verir
        function attach(userId, stream, audio) {
            detach(userId);
            const p = { audio, levelDb: null };
            const ctx = getContext();
            if (ctx) {
                if (ctx !== watchedCtx) { watchedCtx = ctx; ctx.addEventListener('statechange', syncAll); }
                try {
                    p.source = ctx.createMediaStreamSource(stream);
                    p.meter = ctx.createAnalyser();
                    p.meter.fftSize = 2048;
                    p.samples = new Float32Array(p.meter.fftSize);
                    p.boost = ctx.createGain();
                    p.limiter = ctx.createDynamicsCompressor();
                    p.limiter.threshold.value = -6;
                    p.limiter.knee.value = 0;
                    p.limiter.ratio.value = 20;
                    p.limiter.attack.value = 0.003;
                    p.limiter.release.value = 0.15;
                    const out = ctx.createGain();
                    out.gain.value = 0;
                    p.source.connect(p.meter);
                    p.source.connect(p.boost).connect(p.limiter).connect(out).connect(ctx.destination);
                    p.out = out;
                } catch (e) {
                    console.warn('[Ses] Dengeleyici kurulamadı, ses doğrudan çalınacak:', e);
                }
            }
            peers.set(userId, p);
            sync(userId);
        }

        setInterval(() => {
            for (const p of peers.values()) {
                if (!p.out || p.out.context.state !== 'running') continue;
                p.meter.getFloatTimeDomainData(p.samples);
                let sum = 0;
                for (const v of p.samples) sum += v * v;
                const db = 10 * Math.log10(sum / p.samples.length + 1e-12);
                if (db < SILENCE_DB) continue;
                if (p.levelDb === null) p.levelDb = db;
                // Yükselince çabuk, alçalınca yavaş izle; kelime araları kazancı oynatmasın
                const rate = db > p.levelDb ? 0.3 : (db > p.levelDb - 12 ? 0.03 : 0.004);
                p.levelDb += (db - p.levelDb) * rate;
                const boostDb = Math.min(MAX_BOOST_DB, Math.max(0, TARGET_DB - p.levelDb));
                p.boost.gain.setTargetAtTime(Math.pow(10, boostDb / 20), p.out.context.currentTime, 0.15);
            }
        }, TICK_MS);

        return { attach, detach, sync, syncAll, peers };
    };
})();
