/* Lonca ses motoru — doğrudan WebRTC (tarayıcıdan tarayıcıya), sinyalleşme socket.io üzerinden.
 *
 * Neden böyle:
 *  - Her kişi çifti için TEK bir RTCPeerConnection vardır. İki taraf aynı anda bağlanmaya
 *    çalışsa bile "perfect negotiation" deseni çakışmayı çözer (eski sürümde çift arama
 *    yüzünden tek yönlü ses oluşuyordu).
 *  - Bağlantı koparsa önce ICE yenilenir (restartIce), olmazsa bağlantı baştan kurulur.
 *    "Sağlıksız görünüyor" diye kurulmakta olan bağlantı kesilmez.
 *  - Ekran yayını aynı bağlantıdan, yalnızca izlemek isteyene gönderilir (yükleme tasarrufu).
 *  - Kimlikler kullanıcı kimliğidir (userId); her ses oturumunun bir sessionId'si vardır.
 */
(function () {
    'use strict';

    const CONNECT_TIMEOUT_MS = 20000;   // bu sürede bağlanamazsa baştan kur
    const DISCONNECT_GRACE_MS = 4000;   // 'disconnected' durumunda ICE yenilemeden önce bekle
    const FAILED_RESET_MS = 12000;      // ICE yenilemeye rağmen düzelmezse baştan kur
    const ROSTER_GRACE_MS = 12000;      // listeden düşen kişinin bağlantısını hemen kapatma

    const SCREEN_PRESETS = {
        weak:    { maxBitrate: 900_000,   maxFramerate: 24, hint: 'detail' },
        meeting: { maxBitrate: 2_500_000, maxFramerate: 30, hint: 'detail' },
        game:    { maxBitrate: 6_000_000, maxFramerate: 60, hint: 'motion' }
    };

    function randomId() {
        if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
        return Date.now().toString(36) + Math.random().toString(36).slice(2);
    }

    class PeerLink {
        constructor(engine, userId, remoteSession, epoch = 0) {
            this.engine = engine;
            this.userId = userId;
            this.remoteSession = remoteSession;
            this.epoch = epoch;
            this.polite = engine.myUserId() > userId;
            this.makingOffer = false;
            this.ignoreOffer = false;
            this.queue = Promise.resolve();
            this.closed = false;
            this.timers = {};
            this.screenSenders = { video: null, audio: null };
            this.sendingScreenTo = false;   // karşı taraf yayınımızı izliyor mu
            this.remoteScreen = null;       // karşıdan gelen yayın akışı
            this.createdAt = Date.now();
            this.buildPc();
        }

        log(...a) { this.engine.log(`[${this.userId.slice(-6)}#${this.epoch}]`, ...a); }

        buildPc() {
            const pc = new RTCPeerConnection({
                iceServers: this.engine.iceServers,
                bundlePolicy: 'max-bundle',
                rtcpMuxPolicy: 'require'
            });
            this.pc = pc;

            // Mikrofon her zaman ilk iz olarak eklenir (karşının ses kanalıyla eşleşir)
            const track = this.engine.localTrack();
            if (track) {
                this.micSender = pc.addTrack(track, this.engine.localStream);
            } else {
                this.micSender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender;
            }
            this.micTransceiver = pc.getTransceivers().find(t => t.sender === this.micSender) || null;

            pc.onnegotiationneeded = async () => {
                if (this.closed) return;
                try {
                    this.makingOffer = true;
                    await pc.setLocalDescription();
                    this.send({ description: pc.localDescription });
                } catch (err) {
                    this.log('teklif oluşturulamadı', err && err.message);
                } finally {
                    this.makingOffer = false;
                }
            };

            pc.onicecandidate = ({ candidate }) => {
                if (candidate && !this.closed) this.send({ candidate });
            };

            pc.ontrack = (ev) => this.onTrack(ev);

            pc.onconnectionstatechange = () => this.onStateChange();
            pc.oniceconnectionstatechange = () => this.onStateChange();

            this.armTimer('connect', CONNECT_TIMEOUT_MS, () => {
                if (!this.isConnected()) {
                    this.log('zaman aşımı, bağlantı baştan kuruluyor');
                    this.reset();
                }
            });
        }

        isConnected() {
            const s = this.pc.connectionState || this.pc.iceConnectionState;
            return s === 'connected' || s === 'completed' || this.pc.iceConnectionState === 'connected' || this.pc.iceConnectionState === 'completed';
        }

        state() {
            if (this.closed) return 'closed';
            const cs = this.pc.connectionState;
            if (cs && cs !== 'new') return cs;
            return this.pc.iceConnectionState || 'new';
        }

        armTimer(name, ms, fn) {
            clearTimeout(this.timers[name]);
            this.timers[name] = setTimeout(() => { delete this.timers[name]; if (!this.closed) fn(); }, ms);
        }

        clearTimer(name) {
            clearTimeout(this.timers[name]);
            delete this.timers[name];
        }

        onStateChange() {
            if (this.closed) return;
            const st = this.state();
            this.engine.emitPeerState(this.userId, st);
            if (this.isConnected()) {
                this.clearTimer('connect');
                this.clearTimer('disconnected');
                this.clearTimer('failed');
                this.tuneAudio();
                return;
            }
            if (st === 'disconnected' && !this.timers.disconnected) {
                this.armTimer('disconnected', DISCONNECT_GRACE_MS, () => {
                    if (!this.isConnected()) {
                        this.log('bağlantı koptu, ICE yenileniyor');
                        try { this.pc.restartIce(); } catch (e) {}
                        this.armTimer('failed', FAILED_RESET_MS, () => { if (!this.isConnected()) this.reset(); });
                    }
                });
            }
            if (st === 'failed' && !this.timers.failed) {
                this.log('bağlantı başarısız, ICE yenileniyor');
                try { this.pc.restartIce(); } catch (e) {}
                this.armTimer('failed', FAILED_RESET_MS, () => { if (!this.isConnected()) this.reset(); });
            }
        }

        async tuneAudio() {
            try {
                const params = this.micSender.getParameters();
                if (!params.encodings || !params.encodings.length) params.encodings = [{}];
                params.encodings[0].maxBitrate = 64000;
                params.encodings[0].priority = 'high';
                params.encodings[0].networkPriority = 'high';
                await this.micSender.setParameters(params);
            } catch (e) { /* bazı tarayıcılar desteklemez */ }
        }

        onTrack(ev) {
            const track = ev.track;
            if (track.kind === 'audio' && (ev.transceiver === this.micTransceiver || !this.micTransceiver)) {
                const stream = new MediaStream([track]);
                this.remoteMic = stream;
                this.engine.handlers.onRemoteAudio(this.userId, stream);
                track.onunmute = () => this.engine.handlers.onRemoteAudio(this.userId, stream);
                return;
            }
            // Mikrofon dışındaki her iz ekran yayınına aittir
            if (!this.remoteScreen) this.remoteScreen = new MediaStream();
            this.remoteScreen.getTracks().filter(t => t.kind === track.kind).forEach(t => this.remoteScreen.removeTrack(t));
            this.remoteScreen.addTrack(track);
            if (track.kind === 'video') {
                const fire = () => this.engine.handlers.onRemoteScreen(this.userId, this.remoteScreen);
                track.onunmute = fire;
                if (!track.muted) fire();
            }
        }

        send(payload) {
            this.engine.socket.emit('rtc-signal', {
                to: this.userId,
                toSession: this.remoteSession,
                data: Object.assign({ epoch: this.epoch }, payload)
            });
        }

        handle(data) {
            // Sinyaller sırayla işlenmeli
            this.queue = this.queue.then(() => this.handleNow(data)).catch(err => this.log('sinyal hatası', err && err.message));
            return this.queue;
        }

        async handleNow(data) {
            if (this.closed) return;
            const pc = this.pc;
            if (data.type === 'watch') { this.sendingScreenTo = true; await this.engine.attachScreenTo(this); return; }
            if (data.type === 'unwatch') { this.sendingScreenTo = false; await this.engine.detachScreenFrom(this); return; }

            if (data.description) {
                const desc = data.description;
                const offerCollision = desc.type === 'offer' && (this.makingOffer || pc.signalingState !== 'stable');
                this.ignoreOffer = !this.polite && offerCollision;
                if (this.ignoreOffer) return;
                await pc.setRemoteDescription(desc); // gerekirse kendi teklifimizi geri alır (rollback)
                if (desc.type === 'offer') {
                    await pc.setLocalDescription();
                    this.send({ description: pc.localDescription });
                }
            } else if (data.candidate) {
                try {
                    await pc.addIceCandidate(data.candidate);
                } catch (err) {
                    if (!this.ignoreOffer) this.log('ICE adayı eklenemedi', err && err.message);
                }
            }
        }

        // Bağlantıyı tamamen baştan kur (iki taraf da yeni epoch ile)
        reset(newEpoch) {
            if (this.closed) return;
            this.epoch = newEpoch != null ? newEpoch : this.epoch + 1;
            this.log('bağlantı yeniden kuruluyor');
            this.teardownPc();
            this.screenSenders = { video: null, audio: null };
            if (this.remoteScreen) { this.remoteScreen = null; this.engine.handlers.onRemoteScreenGone(this.userId); }
            this.queue = Promise.resolve();
            this.makingOffer = false;
            this.ignoreOffer = false;
            this.buildPc();
            if (newEpoch == null) this.send({ type: 'reset' });
            // Yayın izleniyorduysa yeniden iste / yeniden gönder
            if (this.engine.watching.has(this.userId)) this.send({ type: 'watch' });
            if (this.sendingScreenTo) this.engine.attachScreenTo(this);
        }

        teardownPc() {
            Object.keys(this.timers).forEach(k => this.clearTimer(k));
            try {
                this.pc.onnegotiationneeded = null;
                this.pc.onicecandidate = null;
                this.pc.ontrack = null;
                this.pc.onconnectionstatechange = null;
                this.pc.oniceconnectionstatechange = null;
                this.pc.close();
            } catch (e) {}
        }

        close() {
            if (this.closed) return;
            this.closed = true;
            this.teardownPc();
            this.engine.handlers.onRemoteAudioGone(this.userId);
            if (this.remoteScreen) this.engine.handlers.onRemoteScreenGone(this.userId);
        }
    }

    class VoiceEngine {
        constructor({ socket, getIceServers, myUserId, handlers, debug }) {
            this.socket = socket;
            this.getIceServersFn = getIceServers;
            this.myUserId = myUserId;
            this.handlers = Object.assign({
                onRemoteAudio() {}, onRemoteAudioGone() {},
                onRemoteScreen() {}, onRemoteScreenGone() {},
                onPeerState() {}, onSessionReplaced() {}
            }, handlers || {});
            this.debug = !!debug;
            this.roomId = null;
            this.sessionId = null;
            this.localStream = null;
            this.screenStream = null;
            this.screenPreset = SCREEN_PRESETS.meeting;
            this.iceServers = [];
            this.peers = new Map();       // userId -> PeerLink
            this.missingSince = new Map(); // userId -> ms
            this.watching = new Set();    // izlediğimiz yayıncılar
            this.lastRoster = {};
            this.selfMissingSince = 0;

            // Listeden düşenlerin süresini düzenli kontrol et
            setInterval(() => { if (this.roomId) this.updateRoster(this.lastRoster, this.getStateFn); }, 3000);

            socket.on('rtc-signal', (msg) => this.onSignal(msg));
            socket.on('voice-session-replaced', () => {
                const room = this.roomId;
                this.closeAll();
                this.roomId = null;
                this.sessionId = null;
                this.handlers.onSessionReplaced(room);
            });
        }

        log(...a) { if (this.debug) console.log('[Ses]', ...a); }

        localTrack() {
            return this.localStream ? this.localStream.getAudioTracks()[0] || null : null;
        }

        async join(roomId, localStream, { mic = true, deaf = false } = {}) {
            this.iceServers = await this.getIceServersFn();
            this.closeAll();
            this.roomId = roomId;
            this.sessionId = randomId();
            this.localStream = localStream;
            this.lastRoster = {};
            this.selfMissingSince = 0;
            this.socket.emit('voice-join', { roomId, sessionId: this.sessionId, mic, deaf });
        }

        // Socket yeniden bağlandığında aynı oturumla sessizce geri dön
        resync(state = {}) {
            if (!this.roomId || !this.sessionId) return;
            this.socket.emit('voice-join', Object.assign({ roomId: this.roomId, sessionId: this.sessionId, rejoin: true }, state));
        }

        leave() {
            if (this.roomId) this.socket.emit('voice-leave');
            this.closeAll();
            this.roomId = null;
            this.sessionId = null;
            this.stopScreenTracks();
        }

        closeAll() {
            for (const p of this.peers.values()) p.close();
            this.peers.clear();
            this.missingSince.clear();
            this.watching.clear();
        }

        // Sunucudan gelen oda listesiyle bağlantıları eşitle
        updateRoster(room, getState) {
            if (!this.roomId) return;
            room = room || {};
            this.lastRoster = room;
            if (getState) this.getStateFn = getState;
            const me = this.myUserId();
            const now = Date.now();

            // Kendimiz listede yoksa (sunucu yeniden başladı vb.) sessizce geri katıl
            if (!room[me] || room[me].sessionId !== this.sessionId) {
                if (!this.selfMissingSince) this.selfMissingSince = now;
                if (now - this.selfMissingSince > 2500 && this.socket.connected) {
                    this.selfMissingSince = now;
                    this.resync(getState ? getState() : {});
                }
            } else {
                this.selfMissingSince = 0;
            }

            for (const [uid, entry] of Object.entries(room)) {
                if (uid === me) continue;
                this.missingSince.delete(uid);
                const existing = this.peers.get(uid);
                if (existing && existing.remoteSession === entry.sessionId) continue;
                if (existing) existing.close();
                this.peers.set(uid, new PeerLink(this, uid, entry.sessionId));
            }
            for (const [uid, link] of this.peers) {
                if (room[uid]) continue;
                if (!this.missingSince.has(uid)) this.missingSince.set(uid, now);
                // Kısa kopmalarda bağlantıyı koru; ses zaten doğrudan akıyor
                if (now - this.missingSince.get(uid) > ROSTER_GRACE_MS || !link.isConnected()) {
                    this.dropPeer(uid);
                }
            }
        }

        // Kişi gerçekten ayrıldı (sunucu bildirdi)
        dropPeer(uid) {
            const link = this.peers.get(uid);
            if (link) link.close();
            this.peers.delete(uid);
            this.missingSince.delete(uid);
            this.watching.delete(uid);
        }

        onSignal({ from, fromSession, toSession, data } = {}) {
            if (!this.roomId || !from || !data) return;
            if (toSession && toSession !== this.sessionId) return;
            let link = this.peers.get(from);
            if (!link || link.remoteSession !== fromSession) {
                if (link) link.close();
                link = new PeerLink(this, from, fromSession, data.epoch || 0);
                this.peers.set(from, link);
            }
            const epoch = data.epoch || 0;
            if (epoch < link.epoch) return;           // eski bağlantıya ait sinyal
            if (epoch > link.epoch || data.type === 'reset') {
                if (epoch > link.epoch) link.reset(epoch);
                if (data.type === 'reset') return;
            }
            link.handle(data);
        }

        emitPeerState(uid, st) { this.handlers.onPeerState(uid, st); }

        // Mikrofon değişti (cihaz, gürültü ayarı vb.)
        async replaceLocalStream(stream) {
            this.localStream = stream;
            const track = this.localTrack();
            for (const link of this.peers.values()) {
                try { await link.micSender.replaceTrack(track); } catch (e) { link.log('replaceTrack', e && e.message); }
            }
        }

        // ---- Ekran yayını ----
        async startScreen(stream, presetName) {
            this.screenStream = stream;
            this.screenPreset = (presetName && typeof presetName === 'object')
                ? Object.assign({}, SCREEN_PRESETS.meeting, presetName)
                : (SCREEN_PRESETS[presetName] || SCREEN_PRESETS.meeting);
            const v = stream.getVideoTracks()[0];
            if (v && 'contentHint' in v) v.contentHint = this.screenPreset.hint;
            for (const link of this.peers.values()) if (link.sendingScreenTo) await this.attachScreenTo(link);
        }

        stopScreenTracks() {
            if (this.screenStream) this.screenStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
            this.screenStream = null;
        }

        async stopScreen() {
            for (const link of this.peers.values()) await this.detachScreenFrom(link);
            for (const link of this.peers.values()) link.sendingScreenTo = false;
            this.stopScreenTracks();
        }

        async attachScreenTo(link) {
            if (!this.screenStream || link.closed) return;
            const pc = link.pc;
            for (const kind of ['video', 'audio']) {
                const track = kind === 'video' ? this.screenStream.getVideoTracks()[0] : this.screenStream.getAudioTracks()[0];
                if (!track) continue;
                const sender = link.screenSenders[kind];
                if (sender) {
                    try { await sender.replaceTrack(track); } catch (e) {}
                } else {
                    link.screenSenders[kind] = pc.addTrack(track, this.screenStream);
                }
            }
            this.tuneScreenSender(link);
        }

        async detachScreenFrom(link) {
            for (const kind of ['video', 'audio']) {
                const sender = link.screenSenders[kind];
                if (sender) { try { await sender.replaceTrack(null); } catch (e) {} }
            }
        }

        async tuneScreenSender(link) {
            const sender = link.screenSenders.video;
            if (!sender) return;
            // Görüşme oturduktan sonra uygula
            for (let i = 0; i < 20 && !link.closed; i++) {
                const params = sender.getParameters();
                if (params.encodings && params.encodings.length) {
                    params.encodings[0].maxBitrate = this.screenPreset.maxBitrate;
                    params.encodings[0].maxFramerate = this.screenPreset.maxFramerate;
                    params.degradationPreference = this.screenPreset.hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
                    try { await sender.setParameters(params); } catch (e) {}
                    return;
                }
                await new Promise(r => setTimeout(r, 500));
            }
        }

        watch(uid) {
            const link = this.peers.get(uid);
            this.watching.add(uid);
            if (link) link.send({ type: 'watch' });
            return link && link.remoteScreen && link.remoteScreen.getVideoTracks().some(t => !t.muted) ? link.remoteScreen : null;
        }

        unwatch(uid) {
            this.watching.delete(uid);
            const link = this.peers.get(uid);
            if (link) link.send({ type: 'unwatch' });
        }

        // ---- Bağlantı kalitesi ----
        async getStats() {
            const out = [];
            for (const [uid, link] of this.peers) {
                const item = { userId: uid, state: link.state(), rtt: null, loss: 0, relay: false };
                try {
                    const stats = await link.pc.getStats();
                    let pairId = null;
                    stats.forEach(r => { if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId; });
                    stats.forEach(r => {
                        const selected = pairId ? r.id === pairId : (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
                        if (r.type === 'candidate-pair' && selected) {
                            if (r.currentRoundTripTime != null) item.rtt = Math.round(r.currentRoundTripTime * 1000);
                            const local = stats.get(r.localCandidateId);
                            if (local && local.candidateType === 'relay') item.relay = true;
                        }
                        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
                            const lost = r.packetsLost || 0;
                            const recv = r.packetsReceived || 0;
                            if (recv + lost > 0) item.loss = Math.max(item.loss, lost / (recv + lost));
                        }
                    });
                } catch (e) {}
                out.push(item);
            }
            return out;
        }
    }

    window.VoiceEngine = VoiceEngine;
})();
