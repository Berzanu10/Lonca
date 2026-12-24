// Oturum belirteci el sıkışmada gönderilir (HttpOnly çerez de ayrıca gider)
const socket = io('/', {
    auth: (cb) => cb({ token: localStorage.getItem('sessionToken') || '' }),
    reconnectionDelayMax: 4000
});

// Eski tek-sunucu kanal adlarını yeni kanal kimliğine çevir
const LEGACY_TEXT_ROOMS = ['genel', 'oyun', 'muzik', 'koordinatlar'];
function canonicalTextRoom(room) {
    return LEGACY_TEXT_ROOMS.includes(room) ? 'serverChannel_server_default_' + room : room;
}

socket.on('connect', () => {
    if (isAuthenticated || myUsername) {
        socket.emit('register', myPeerId || null, myUsername, myUserId, myAvatar, myAdminToken, localStorage.getItem('sessionToken'));
    }
    const savedRoom = currentTextRoom || localStorage.getItem('lastActiveTextRoom');
    if (savedRoom && socket.connected) {
        socket.emit('join-text-room', savedRoom);
    }
    // Ses odasındayken socket koptuysa aynı oturumla sessizce geri bağlan
    if (window.voice && window.voice.roomId) window.voice.resync();
});

// Sunucu bu bağlantıyı tanımadıysa oturumu yeniden doğrula
socket.on('auth-required', () => {
    if (typeof verifySession === 'function') verifySession();
});

let peer, myPeerId, myUsername;

// ICE (STUN/TURN) sunucuları sunucudan alınır; TURN anahtarları kodda durmaz.
let RTC_ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
let iceServersFetchedAt = 0;
async function getIceServers() {
    if (Date.now() - iceServersFetchedAt < 30 * 60 * 1000) return RTC_ICE_SERVERS;
    try {
        const r = await fetch('/api/ice-servers', {
            credentials: 'same-origin',
            headers: { 'Authorization': `Bearer ${localStorage.getItem('sessionToken') || ''}` }
        });
        if (r.ok) {
            const data = await r.json();
            if (data && Array.isArray(data.iceServers) && data.iceServers.length) {
                RTC_ICE_SERVERS = data.iceServers;
                iceServersFetchedAt = Date.now();
            }
        }
    } catch (e) {
        console.warn('[ICE] Sunucu listesi alınamadı, yalnızca STUN kullanılacak.');
    }
    return RTC_ICE_SERVERS;
}

let myUserId = localStorage.getItem('userId') || '';
let myAvatar = localStorage.getItem('avatar') || '';
let myAdminToken = localStorage.getItem('adminToken') || '';
let amIAdmin = false;

let joinedServers = [];
let activeServerId = 'home';
let activeDMUserId = null;
let friendsData = { friends: [], pending_incoming: [], pending_outgoing: [], dms: [] };
let activeFriendsTab = 'all';

let currentTextRoom = 'genel';
let currentVoiceRoom = null;

let localAudioStream = null;
let localVideoStream = null;
let privateCall = null;
let allUsersList = {};

// Kullanıcı özel ses seviyesi hafızası (peerId -> 0.0 - 1.0)
const userVolumeLevels = {};

let activeRoomMessages = [];
let isSelectionMode = false;
let selectedMessageIds = new Set();
let channelUnread = {};

let localScreenStream = null;
let screenShareStreams = {};

let audioContext = null;
const analysers = {};

let isMicMuted = false;
let isDeafened = false;
let prevMicMuted = false;

// Sesli sohbet, müzik yerine insan konuşmasına göre ayarlanır.
// Değerler ideal tutulur; zorunlu sampleRate/latency bazı tarayıcılarda
// izin penceresini açmadan isteği reddeder.
const AUDIO_SETTINGS_KEY = 'loncaAudioSettings';
function loadAudioSettings() {
    // Otomatik kazanç kapalı başlar: Chrome'un AGC'si Windows'ta sistemin
    // mikrofon seviyesini kendisi düşürüp konuşanın sesini kısabiliyor.
    const defaults = { echoCancellation: true, noiseSuppression: true, autoGainControl: false, deviceId: '', v: 2 };
    try {
        const raw = localStorage.getItem(AUDIO_SETTINGS_KEY);
        if (raw) {
            const saved = JSON.parse(raw);
            // Eski kayıtlarda AGC varsayılan olarak açıktı; bir kez kapat.
            if (!saved.v) { saved.autoGainControl = false; saved.v = 2; }
            return Object.assign(defaults, saved);
        }
    } catch (e) {}
    return defaults;
}
let audioSettings = loadAudioSettings();

const VOICE_AUDIO_CONSTRAINTS = {};
function syncVoiceAudioConstraints() {
    Object.keys(VOICE_AUDIO_CONSTRAINTS).forEach(k => delete VOICE_AUDIO_CONSTRAINTS[k]);
    Object.assign(VOICE_AUDIO_CONSTRAINTS, {
        echoCancellation: { ideal: !!audioSettings.echoCancellation },
        noiseSuppression: { ideal: !!audioSettings.noiseSuppression },
        autoGainControl: { ideal: !!audioSettings.autoGainControl },
        channelCount: { ideal: 1 },
        sampleRate: { ideal: 48000 }
    });
}
syncVoiceAudioConstraints();

function saveAudioSettings() {
    try { localStorage.setItem(AUDIO_SETTINGS_KEY, JSON.stringify(audioSettings)); } catch (e) {}
    syncVoiceAudioConstraints();
}

const MIC_GRANT_COOKIE = 'lonca_mic';

function rememberMicGrant() {
    setCookie(MIC_GRANT_COOKIE, '1', 365);
}

function hasRememberedMicGrant() {
    return getCookie(MIC_GRANT_COOKIE) === '1';
}

function micErrorMessage(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        if (hasRememberedMicGrant()) {
            return 'Mikrofon izni bu tarayıcıda kayıtlı ama şu an açılamadı. Adres çubuğundaki kilit simgesinden mikrofonun izinli olduğunu kontrol edin.';
        }
        return 'Sesli kanala girmek için tarayıcının açtığı pencereden mikrofona izin verin. İzin bir kez verilince hatırlanır, tekrar sorulmaz.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        return 'Bu cihazda kullanılabilir bir mikrofon bulunamadı.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
        return 'Mikrofon başka bir uygulama tarafından kullanılıyor olabilir.';
    }
    if (name === 'NotSupportedError' || name === 'SecurityError') {
        return 'Bu sayfada mikrofon kullanılamıyor. Siteyi güvenli bağlantı ile açın.';
    }
    return 'Mikrofon açılamadı. Tarayıcının izin penceresinden mikrofona izin verin.';
}

// İlk istek sade olmalı ki tarayıcı izin penceresini tıklamanın içinde açsın.
// İzin verilince çereze yazılır; sonraki girişlerde tarayıcı yeniden sormaz.
async function getVoiceStream() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        const err = new Error('Mikrofon bu sayfada kullanılamıyor.');
        err.name = 'NotSupportedError';
        throw err;
    }

    // Ses işleme ayarları ilk istekte verilmeli; Chrome bunları sonradan
    // applyConstraints ile her zaman değiştirmiyor. "ideal" değerler izin
    // penceresini engellemez.
    const micRequest = {
        echoCancellation: { ideal: !!audioSettings.echoCancellation },
        noiseSuppression: { ideal: !!audioSettings.noiseSuppression },
        autoGainControl: { ideal: !!audioSettings.autoGainControl }
    };
    if (audioSettings.deviceId) micRequest.deviceId = { ideal: audioSettings.deviceId };
    const stream = await navigator.mediaDevices.getUserMedia({ audio: micRequest, video: false });
    rememberMicGrant();

    const track = stream.getAudioTracks()[0];
    if (track && typeof track.applyConstraints === 'function') {
        try {
            await track.applyConstraints(VOICE_AUDIO_CONSTRAINTS);
        } catch (err) {
            console.warn('[Audio] Gelişmiş ses ayarları uygulanamadı, temel mikrofon kullanılıyor:', err);
        }
    }

    attachTrackEndedRecovery(stream);
    return stream;
}

// Ses ayarı değişince (mikrofon, gürültü bastırma...) odadan çıkmadan yeni akışa geç
async function applyAudioSettingsLive() {
    if (!currentVoiceRoom || !localAudioStream) return;
    const oldStream = localAudioStream;
    oldStream.getAudioTracks().forEach(t => { t.onended = null; });
    try {
        const newStream = await getVoiceStream();
        const newTrack = newStream.getAudioTracks()[0];
        localAudioStream = newStream;
        if (newTrack) await voice.replaceLocalStream(newStream);
        stopMonitor(myUserId);
        monitorSpeech(localAudioStream, myUserId);
        oldStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
        applyHardwareStates();
    } catch (e) {
        console.warn('[Audio] Yeni ses ayarı uygulanamadı:', e);
        attachTrackEndedRecovery(oldStream);
        showCustomAlert('Mikrofon', micErrorMessage(e));
    }
}

async function populateMicDevices() {
    const select = document.getElementById('setting-mic-device');
    if (!select || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
        select.innerHTML = '';
        const def = document.createElement('option');
        def.value = '';
        def.textContent = 'Sistem varsayılanı';
        select.appendChild(def);
        devices.forEach((d, i) => {
            if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') return;
            const o = document.createElement('option');
            o.value = d.deviceId;
            o.textContent = d.label || ('Mikrofon ' + (i + 1));
            select.appendChild(o);
        });
        select.value = audioSettings.deviceId || '';
        if (select.value !== (audioSettings.deviceId || '')) select.value = '';
    } catch (e) {}
}

function bindAudioSettingsUI() {
    const map = {
        'setting-noise-suppression': 'noiseSuppression',
        'setting-echo-cancel': 'echoCancellation',
        'setting-auto-gain': 'autoGainControl'
    };
    Object.keys(map).forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.checked = !!audioSettings[map[id]];
        el.addEventListener('change', () => {
            audioSettings[map[id]] = el.checked;
            saveAudioSettings();
            applyAudioSettingsLive();
        });
    });
    const select = document.getElementById('setting-mic-device');
    if (select) {
        select.addEventListener('change', () => {
            audioSettings.deviceId = select.value;
            saveAudioSettings();
            applyAudioSettingsLive();
        });
        select.addEventListener('focus', populateMicDevices);
        populateMicDevices();
    }
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
        navigator.mediaDevices.addEventListener('devicechange', populateMicDevices);
    }
}
document.addEventListener('DOMContentLoaded', bindAudioSettingsUI);
if (document.readyState !== 'loading') bindAudioSettingsUI();

// Kulaklık/Mikrofon takıp çıkarma veya Bluetooth kopmasında otomatik toparlanma
function attachTrackEndedRecovery(stream) {
    if (!stream) return;
    stream.getAudioTracks().forEach(track => {
        track.onended = async () => {
            console.warn('[Audio] Mikrofon cihazı kapandı veya değişti. Otomatik yeni mikrofona bağlanılıyor...');
            if (!currentVoiceRoom) return;
            try {
                const newStream = await getVoiceStream();
                if (newStream && currentVoiceRoom) {
                    localAudioStream = newStream;
                    applyHardwareStates();
                    stopMonitor(myUserId);
                    monitorSpeech(localAudioStream, myUserId);
                    await voice.replaceLocalStream(newStream);
                } else if (newStream) {
                    newStream.getTracks().forEach(t => t.stop());
                }
            } catch(e) {
                console.error('[Audio] Yeni mikrofon akışı alınamadı:', e);
            }
        };
    });
}

// Tarayıcı otomatik ses engelleme (Autoplay policy) uyarı ve kilit açıcı mekanizması
function showAudioAutoplayBanner() {
    let banner = document.getElementById('audio-autoplay-banner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'audio-autoplay-banner';
        banner.style.cssText = `
            position: fixed;
            bottom: 60px;
            left: 50%;
            transform: translateX(-50%);
            background: linear-gradient(135deg, #5865F2, #4752C4);
            color: #fff;
            padding: 10px 20px;
            border-radius: 8px;
            box-shadow: 0 6px 18px rgba(0,0,0,0.45);
            z-index: 999999;
            font-size: 0.88rem;
            font-weight: 500;
            display: flex;
            align-items: center;
            gap: 10px;
            cursor: pointer;
            transition: all 0.25s ease;
        `;
        banner.innerHTML = `<span>🔊 Tarayıcınız sesleri duraklattı. Sesi duymak için sayfada herhangi bir yere tıklayın.</span>`;
        banner.onclick = unlockAllAudio;
        document.body.appendChild(banner);
    }
    banner.style.display = 'flex';
}

function hideAudioAutoplayBanner() {
    const banner = document.getElementById('audio-autoplay-banner');
    if (banner) banner.style.display = 'none';
}

function unlockAllAudio() {
    hideAudioAutoplayBanner();
    if (audioContext && audioContext.state === 'suspended') {
        audioContext.resume().catch(() => {});
    }
    const audios = audioContainer.querySelectorAll('audio');
    audios.forEach(a => {
        if (a.paused) {
            a.play().catch(() => {});
        }
    });
}
window.addEventListener('click', unlockAllAudio, { passive: true });
window.addEventListener('keydown', unlockAllAudio, { passive: true });
window.addEventListener('touchstart', unlockAllAudio, { passive: true });

async function optimizeVoiceCall(call) {
    try {
        const connection = call?.peerConnection;
        const sender = connection?.getSenders().find(item => item.track?.kind === 'audio');
        if (!sender) return;

        const parameters = sender.getParameters();
        parameters.encodings = parameters.encodings?.length ? parameters.encodings : [{}];
        parameters.encodings[0].maxBitrate = 64000;
        parameters.encodings[0].priority = 'high';
        await sender.setParameters(parameters);
    } catch (error) {
        console.debug('Ses kalitesi ayarı uygulanamadı:', error);
    }
}

const loginScreenWrapper = document.getElementById('login-screen-wrapper');
const appContainer = document.getElementById('app-container');
const loginView = document.getElementById('login-view');
const signupView = document.getElementById('signup-view');
const showSignupLink = document.getElementById('show-signup');
const showLoginLink = document.getElementById('show-login');

// Form elemanları ve Şifremi Unuttum
const loginFormEl = document.getElementById('login-form-el');
const signupFormEl = document.getElementById('signup-form-el');
const loginEmailInput = document.getElementById('login-email');
const loginPasswordInput = document.getElementById('login-password');
const signupUsernameInput = document.getElementById('signup-username');
const signupEmailInput = document.getElementById('signup-email');
const signupPasswordInput = document.getElementById('signup-password');
const customGoogleBtn = document.getElementById('custom-google-btn');

const forgotView = document.getElementById('forgot-view');
const forgotSendForm = document.getElementById('forgot-send-form');
const forgotResetForm = document.getElementById('forgot-reset-form');
const forgotEmailInput = document.getElementById('forgot-email');
const resetCodeInput = document.getElementById('reset-code');
const resetNewPasswordInput = document.getElementById('reset-new-password');
const forgotPasswordLink = document.getElementById('forgot-password-link');
const backToLoginLink = document.getElementById('back-to-login');

const usersList = document.getElementById('users-list');
const messages = document.getElementById('messages');
const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const textChannels = document.querySelectorAll('.text-channel');
const voiceChannels = document.querySelectorAll('.voice-channel');
const audioContainer = document.getElementById('audio-container');

// -----------------------------------------
// CUSTOM DIALOG & MODAL SYSTEM (Discord-like)
// -----------------------------------------
function showCustomConfirm(title, message, isDanger, onOk, onCancel) {
    const modal = document.getElementById('custom-dialog-modal');
    const titleEl = document.getElementById('custom-dialog-title');
    const messageEl = document.getElementById('custom-dialog-message');
    const okBtn = document.getElementById('custom-dialog-ok-btn');
    const cancelBtn = document.getElementById('custom-dialog-cancel-btn');
    
    titleEl.textContent = title;
    messageEl.textContent = message;
    
    cancelBtn.style.display = 'inline-block';
    
    if (isDanger) {
        okBtn.style.backgroundColor = '#ed4245';
        okBtn.textContent = 'Evet, Devam Et';
    } else {
        okBtn.style.backgroundColor = '#5865F2';
        okBtn.textContent = 'Evet';
    }
    
    modal.style.display = 'flex';
    
    const cleanUp = () => {
        modal.style.display = 'none';
        okBtn.onclick = null;
        cancelBtn.onclick = null;
    };
    
    okBtn.onclick = () => {
        cleanUp();
        if (onOk) onOk();
    };
    
    cancelBtn.onclick = () => {
        cleanUp();
        if (onCancel) onCancel();
    };
}

function showCustomAlert(title, message, onOk) {
    const modal = document.getElementById('custom-dialog-modal');
    const titleEl = document.getElementById('custom-dialog-title');
    const messageEl = document.getElementById('custom-dialog-message');
    const okBtn = document.getElementById('custom-dialog-ok-btn');
    const cancelBtn = document.getElementById('custom-dialog-cancel-btn');
    
    titleEl.textContent = title;
    messageEl.textContent = message;
    
    cancelBtn.style.display = 'none';
    okBtn.style.backgroundColor = '#5865F2';
    okBtn.textContent = 'Tamam';
    
    modal.style.display = 'flex';
    
    const cleanUp = () => {
        modal.style.display = 'none';
        okBtn.onclick = null;
        cancelBtn.onclick = null;
    };
    
    okBtn.onclick = () => {
        cleanUp();
        if (onOk) onOk();
    };
}

function showCustomPrompt(title, placeholder, onOk, onCancel) {
    const modal = document.getElementById('custom-prompt-modal');
    const titleEl = document.getElementById('custom-prompt-title');
    const inputEl = document.getElementById('custom-prompt-input');
    const okBtn = document.getElementById('custom-prompt-ok-btn');
    const cancelBtn = document.getElementById('custom-prompt-cancel-btn');
    
    titleEl.textContent = title;
    inputEl.placeholder = placeholder;
    inputEl.value = '';
    
    modal.style.display = 'flex';
    inputEl.focus();
    
    const cleanUp = () => {
        modal.style.display = 'none';
        okBtn.onclick = null;
        cancelBtn.onclick = null;
    };
    
    okBtn.onclick = () => {
        const val = inputEl.value.trim();
        cleanUp();
        if (onOk) onOk(val);
    };
    
    cancelBtn.onclick = () => {
        cleanUp();
        if (onCancel) onCancel();
    };
    
    inputEl.onkeydown = (e) => {
        if (e.key === 'Enter') {
            okBtn.click();
        }
    };
}

const toggleMicBtn = document.getElementById('toggle-mic-btn');
const toggleDeafBtn = document.getElementById('toggle-deaf-btn');
const bottomLeaveVoiceBtn = document.getElementById('bottom-leave-voice');
const voiceConnectionInfo = document.getElementById('voice-connection-info');
const activeVoiceRoomName = document.getElementById('active-voice-room-name');
const displayMyUsername = document.getElementById('display-my-username');
const settingsBtn = document.getElementById('settings-btn');

const currentUserInfo = document.getElementById('current-user-info');
const profileModal = document.getElementById('profile-modal');
const profileUsernameInput = document.getElementById('profile-username-input');
const modalAvatarPreview = document.getElementById('modal-avatar-preview');
const avatarFileInput = document.getElementById('avatar-file-input');
const profileSaveBtn = document.getElementById('profile-save-btn');
const profileLogoutBtn = document.getElementById('profile-logout-btn');
const openPasswordModalBtn = document.getElementById('open-password-modal-btn');
const passwordChangeModal = document.getElementById('password-change-modal');
const passwordCloseBtn = document.getElementById('password-close-btn');
const pwdCancelBtn = document.getElementById('pwd-cancel-btn');
const pwdSaveBtn = document.getElementById('pwd-save-btn');
const pwdOld = document.getElementById('pwd-old');
const pwdNew = document.getElementById('pwd-new');
const pwdNewConfirm = document.getElementById('pwd-new-confirm');
const profileCancelBtn = document.getElementById('profile-cancel-btn');

const micSVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z"/><path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/></svg>`;
const headSVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3c-4.97 0-9 4.03-9 9v7c0 1.1.9 2 2 2h4v-8H5v-1c0-3.87 3.13-7 7-7s7 3.13 7 7v1h-4v8h4c1.1 0 2-.9 2-2v-7c0-4.97-4.03-9-9-9z"/></svg>`;let isProfileModalForced = false;

// ONAYLANAN GİRİŞ İŞLEMİNİ YÖNETEN YARDIMCI FONKSİYON
let peerInitialized = false;
let serversLoadedOnce = false;
let isAuthenticated = false;
let authCheckFinished = false;
let googleAuthInitialized = false;

// Kendi adımızı/fotoğrafımızı hafızada, localStorage'da ve sol alttaki kartta güncelle
function applyMyProfile(user) {
    myUsername = user.username;
    myAvatar = user.avatar || '';
    localStorage.setItem('username', myUsername);
    localStorage.setItem('avatar', myAvatar);
    localStorage.setItem('bio', user.bio || '');

    if (displayMyUsername) displayMyUsername.textContent = myUsername;
    const myAv = document.getElementById('my-avatar');
    if (!myAv) return;
    if (myAvatar) {
        myAv.style.backgroundImage = `url(${myAvatar})`;
        myAv.style.backgroundSize = 'cover';
        myAv.style.color = 'transparent';
        myAv.textContent = '';
    } else {
        myAv.style.backgroundImage = '';
        myAv.style.color = '';
        myAv.textContent = myUsername.charAt(0).toUpperCase();
    }
}

function handleLoginSuccess(data, skipPeerInit) {
    isAuthenticated = true;
    // One Tap bildirimi daha önce sıraya alınmış olsa bile oturum açılmışken
    // gösterilmesin. Bu, ekran görüntüsündeki sağ üst bildirimi kapatır.
    if (window.google?.accounts?.id) google.accounts.id.cancel();
    myUserId = data.user.id;
    amIAdmin = data.user.isAdmin;

    if (data.token) {
        localStorage.setItem('sessionToken', data.token);
    }
    localStorage.setItem('userId', myUserId);
    // Asıl oturum, sunucunun yazdığı HttpOnly çerezde tutulur. Bu sayede
    // tarayıcı kapatılıp açılsa veya localStorage temizlense bile devam eder.
    applyMyProfile(data.user);

    if (loginScreenWrapper) loginScreenWrapper.style.display = 'none';
    if (appContainer) appContainer.style.display = 'flex';

    // Sunucular/kanallar PeerJS'i beklemeden yüklensin
    if (!serversLoadedOnce) {
        serversLoadedOnce = true;
        loadServersAndInit(true);
    }
    if (socket.connected && !skipPeerInit) {
        socket.emit('register', myPeerId || null, myUsername, myUserId, myAvatar, myAdminToken, localStorage.getItem('sessionToken'));
    }

    if (data.isNewUser) {
        // İlk kez giriyorsa kullanıcı adı ve fotoğraf için modalı aç, sese/peere hemen bağlanma
        openProfileModal(true);
    } else if (!skipPeerInit && !peerInitialized) {
        peerInitialized = true;
        initializePeer();
    }
}

function finishAuthCheck() {
    authCheckFinished = true;
    if (!isAuthenticated) initGoogleAuth();
}

// Çerez yardımcı fonksiyonları
function setCookie(name, value, days) {
    let expires = "";
    if (days) {
        let date = new Date();
        date.setTime(date.getTime() + (days * 24 * 60 * 60 * 1000));
        expires = "; expires=" + date.toUTCString();
    }
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = name + "=" + (value || "") + expires + "; path=/; SameSite=Lax" + secure;
}

function getCookie(name) {
    let nameEQ = name + "=";
    let ca = document.cookie.split(';');
    for(let i=0;i < ca.length;i++) {
        let c = ca[i];
        while (c.charAt(0)==' ') c = c.substring(1,c.length);
        if (c.indexOf(nameEQ) == 0) return c.substring(nameEQ.length,c.length);
    }
    return null;
}

function eraseCookie(name) {   
    document.cookie = name+'=; Max-Age=-99999999; path=/';  
}

function clearSession() {
    fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true
    }).catch(() => {});
    localStorage.removeItem('sessionToken');
    localStorage.removeItem('username');
    localStorage.removeItem('userId');
    localStorage.removeItem('avatar');
    localStorage.removeItem('bio');
    eraseCookie('sessionToken');
}

function showLoginScreen() {
    if (loginScreenWrapper) loginScreenWrapper.style.display = 'flex';
    if (appContainer) appContainer.style.display = 'none';
}

// Sunucudan atılma uyarısını reload sonrası gösterme
const kickedFromServerAlert = localStorage.getItem('kickedFromServerAlert');
if (kickedFromServerAlert === 'true') {
    localStorage.removeItem('kickedFromServerAlert');
    window.addEventListener('load', () => {
        showCustomAlert("Sunucudan Atıldınız", "Yönetici tarafından sunucudan atıldınız!");
    });
}

// Oturum doğrulama kontrolü
const sessionToken = localStorage.getItem('sessionToken') || getCookie('sessionToken');
if (sessionToken && sessionToken !== 'null' && sessionToken !== 'undefined') {
    if (!localStorage.getItem('sessionToken')) {
        localStorage.setItem('sessionToken', sessionToken);
    }

    // Arayüzün boş görünmesini engellemek için yerel verileri hemen yükle
    myUsername = localStorage.getItem('username') || '';
    myUserId = localStorage.getItem('userId') || '';
    myAvatar = localStorage.getItem('avatar') || '';
    
    // Ekranı hemen göster (sunucu cevabı beklenmeden)
    if (loginScreenWrapper) loginScreenWrapper.style.display = 'none';
    if (appContainer) appContainer.style.display = 'flex';

    if (myUsername && displayMyUsername) {
        displayMyUsername.textContent = myUsername;
    }
    const myAv = document.getElementById('my-avatar');
    if (myAv && myUsername) {
        if (myAvatar) {
            myAv.style.backgroundImage = `url(${myAvatar})`;
            myAv.style.backgroundSize = 'cover';
            myAv.style.color = 'transparent';
            myAv.textContent = '';
        } else {
            myAv.style.backgroundImage = '';
            myAv.style.color = '';
            myAv.textContent = myUsername.charAt(0).toUpperCase();
        }
    }
    // Peer'i hemen başlat (sunucu doğrulaması beklemeden)
    if (myUserId && !peerInitialized) {
        peerInitialized = true;
        initializePeer();
    }
    verifySession();
} else {
    showLoginScreen();
    // HttpOnly çerez JavaScript tarafından okunamaz; oturumu sunucuya sorarak
    // geri alırız. Böylece localStorage yoksa da kullanıcı tekrar giriş yapmaz.
    verifySession({ silentIfMissing: true });
}

// Oturumu sunucuya sorar. YALNIZCA sunucu açıkça "geçersiz" (401) derse çıkış yapılır.
// Ağ hatası, sunucunun uyanıyor olması (Render) veya 5xx durumunda kullanıcı
// içeride kalır ve kısa aralıklarla tekrar denenir.
// var: fonksiyon yukarıda (tanımdan önce) çağrıldığı için hoisting gerekli
var sessionRetryTimer = null;
var sessionRetryDelay = 2000;
function verifySession(opts = {}) {
    clearTimeout(sessionRetryTimer);
    const token = localStorage.getItem('sessionToken');
    fetch('/api/auth/me', {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: token ? { 'Authorization': `Bearer ${token}` } : {}
    })
    .then(async r => {
        if (r.status === 401) {
            if (isAuthenticated || localStorage.getItem('sessionToken')) {
                clearSession();
                location.reload();
            }
            finishAuthCheck();
            return;
        }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const data = await r.json();
        if (data.success) {
            sessionRetryDelay = 2000;
            handleLoginSuccess(data, peerInitialized);
            // Socket önceden oturumsuz bağlandıysa yeni bilgilerle kaydol
            if (socket.connected) socket.emit('register', myPeerId || null, myUsername, myUserId, myAvatar, myAdminToken, localStorage.getItem('sessionToken'));
        }
        finishAuthCheck();
    })
    .catch(() => {
        finishAuthCheck();
        if (opts.silentIfMissing && !localStorage.getItem('sessionToken')) return;
        console.warn('[Oturum] Sunucuya ulaşılamadı, ' + Math.round(sessionRetryDelay / 1000) + ' sn sonra tekrar denenecek.');
        sessionRetryTimer = setTimeout(() => verifySession(opts), sessionRetryDelay);
        sessionRetryDelay = Math.min(sessionRetryDelay * 2, 30000);
    });
}

// Form ve Görünüm Geçişleri
if (showSignupLink) {
    showSignupLink.addEventListener('click', (e) => {
        e.preventDefault();
        loginView.style.display = 'none';
        signupView.style.display = 'block';
        forgotView.style.display = 'none';
    });
}

if (showLoginLink) {
    showLoginLink.addEventListener('click', (e) => {
        e.preventDefault();
        signupView.style.display = 'none';
        loginView.style.display = 'block';
        forgotView.style.display = 'none';
    });
}

if (forgotPasswordLink) {
    forgotPasswordLink.addEventListener('click', (e) => {
        e.preventDefault();
        loginView.style.display = 'none';
        signupView.style.display = 'none';
        forgotView.style.display = 'block';
        forgotSendForm.style.display = 'block';
        forgotResetForm.style.display = 'none';
    });
}

if (backToLoginLink) {
    backToLoginLink.addEventListener('click', (e) => {
        e.preventDefault();
        forgotView.style.display = 'none';
        loginView.style.display = 'block';
    });
}

// Giriş Formu Submit Dinleyicisi
if (loginFormEl) {
    loginFormEl.addEventListener('submit', (e) => {
        e.preventDefault();
        const email = loginEmailInput.value.trim();
        const password = loginPasswordInput.value;
        
        fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                handleLoginSuccess(data);
            } else {
                showCustomAlert("Hata", data.error || "Giriş yapılamadı.");
            }
        })
        .catch(() => {
            showCustomAlert("Hata", "Sunucu ile bağlantı kurulamadı.");
        });
    });
}

// Şifremi Unuttum - Kod İsteme Formu Dinleyicisi
if (forgotSendForm) {
    forgotSendForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const email = forgotEmailInput.value.trim();
        
        fetch('/api/auth/forgot-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                showCustomAlert("Kod Gönderildi", `Şifre sıfırlama kodu e-postanıza gönderildi! Lütfen e-postanızı kontrol edin.`, () => {
                    forgotSendForm.style.display = 'none';
                    forgotResetForm.style.display = 'block';
                    resetCodeInput.focus();
                });
            } else {
                showCustomAlert("Hata", data.error || "Sıfırlama kodu gönderilemedi.");
            }
        })
        .catch(() => {
            showCustomAlert("Hata", "Sunucu ile bağlantı kurulamadı.");
        });
    });
}

// Şifremi Unuttum - Şifre Sıfırlama Formu Dinleyicisi
if (forgotResetForm) {
    forgotResetForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const email = forgotEmailInput.value.trim();
        const code = resetCodeInput.value.trim();
        const newPassword = resetNewPasswordInput.value;
        
        if (newPassword.length < 6) {
            showCustomAlert("Hata", "Şifre en az 6 karakter olmalıdır.");
            return;
        }
        
        fetch('/api/auth/reset-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, code, newPassword })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                showCustomAlert("Başarılı", data.message, () => {
                    forgotView.style.display = 'none';
                    loginView.style.display = 'block';
                    // Alanları temizle
                    forgotEmailInput.value = '';
                    resetCodeInput.value = '';
                    resetNewPasswordInput.value = '';
                });
            } else {
                showCustomAlert("Hata", data.error || "Şifre sıfırlanamadı.");
            }
        })
        .catch(() => {
            showCustomAlert("Hata", "Sunucu ile bağlantı kurulamadı.");
        });
    });
}

// Kayıt Formu Submit Dinleyicisi
if (signupFormEl) {
    signupFormEl.addEventListener('submit', (e) => {
        e.preventDefault();
        const username = signupUsernameInput.value.trim();
        const email = signupEmailInput.value.trim();
        const password = signupPasswordInput.value;
        
        if (password.length < 6) {
            showCustomAlert("Hata", "Şifre en az 6 karakter olmalıdır.");
            return;
        }
        
        fetch('/api/auth/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, email, password })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                handleLoginSuccess(data);
            } else {
                showCustomAlert("Hata", data.error || "Kayıt işlemi başarısız.");
            }
        })
        .catch(() => {
            showCustomAlert("Hata", "Sunucu ile bağlantı kurulamadı.");
        });
    });
}

// Google ve Mock Google Giriş Entegrasyonları
function handleCredentialResponse(response) {
    fetch('/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential: response.credential })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            handleLoginSuccess(data);
        } else {
            showCustomAlert("Hata", data.error || "Google ile giriş yapılamadı.");
        }
    })
    .catch(() => {
        showCustomAlert("Hata", "Google kimlik doğrulama sunucusuna erişilemedi.");
    });
}

function showMockGoogleLogin() {
    showCustomPrompt("Google ile Giriş (Mock)", "Google E-posta adresinizi girin...", (email) => {
        if (!email) return;
        if (!email.includes('@')) {
            showCustomAlert("Hata", "Geçersiz e-posta adresi.");
            return;
        }
        const namePart = email.split('@')[0];
        const name = namePart.charAt(0).toUpperCase() + namePart.slice(1);
        const mockAvatar = `https://api.dicebear.com/7.x/identicon/svg?seed=${namePart}`;
        
        fetch('/api/auth/google', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mock: true,
                email: email,
                name: name,
                picture: mockAvatar
            })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                handleLoginSuccess(data);
            } else {
                showCustomAlert("Hata", data.error || "Giriş yapılamadı.");
            }
        })
        .catch(() => {
            showCustomAlert("Hata", "Giriş sırasında hata oluştu.");
        });
    });
}

function initGoogleAuth() {
    // Google One Tap yalnızca giriş ekranındaki, oturumu olmayan ziyaretçiye
    // hazırlanır. Açık oturumda Google'ın giriş istemi hiç tetiklenmez.
    if (!authCheckFinished || isAuthenticated || googleAuthInitialized) return;
    googleAuthInitialized = true;

    fetch('/api/config')
        .then(r => r.json())
        .then(config => {
            if (config.googleClientId) {
                function checkGoogle() {
                    if (isAuthenticated) return;
                    if (typeof google !== 'undefined') {
                        google.accounts.id.initialize({
                            client_id: config.googleClientId,
                            callback: handleCredentialResponse
                        });
                        google.accounts.id.renderButton(
                            document.getElementById("google-signin-container"),
                            { theme: "outline", size: "large", width: "100%" }
                        );
                    } else {
                        setTimeout(checkGoogle, 100);
                    }
                }
                checkGoogle();
            } else {
                if (customGoogleBtn) {
                    customGoogleBtn.style.display = "flex";
                    customGoogleBtn.onclick = (e) => {
                        e.preventDefault();
                        showMockGoogleLogin();
                    };
                }
            }
        })
        .catch(() => {
            if (customGoogleBtn) {
                customGoogleBtn.style.display = "flex";
                customGoogleBtn.onclick = (e) => {
                    e.preventDefault();
                    showMockGoogleLogin();
                };
            }
        });
}

function triggerForcedValidationErrors() {
    const modalContent = document.querySelector('.profile-modal-content');
    const usernameInput = document.getElementById('profile-username-input');
    const wrapper = usernameInput ? usernameInput.closest('.profile-input-wrapper') : null;
    
    if (modalContent) {
        modalContent.classList.remove('shake');
        void modalContent.offsetWidth; // Trigger reflow
        modalContent.classList.add('shake');
        modalContent.addEventListener('animationend', () => {
            modalContent.classList.remove('shake');
        }, { once: true });
    }
    
    if (wrapper && usernameInput) {
        wrapper.classList.add('input-error');
        const clearError = () => {
            wrapper.classList.remove('input-error');
            usernameInput.removeEventListener('input', clearError);
        };
        usernameInput.addEventListener('input', clearError);
    }
}

function handleCloseAttempt() {
    const newName = profileUsernameInput.value.trim();
    if (!newName) {
        triggerForcedValidationErrors();
    } else {
        profileSaveBtn.click();
    }
}

function openProfileModal(isForceEdit = false) {
    isProfileModalForced = isForceEdit;
    
    // Kapatma tuşu her zaman açık kalır
    const closeBtn = document.getElementById('profile-close-btn');
    if (closeBtn) {
        closeBtn.style.display = 'block';
    }

    profileUsernameInput.value = myUsername || '';
    const bioInput = document.getElementById('profile-bio-input');
    if (bioInput) {
        bioInput.value = localStorage.getItem('bio') || '';
    }

    // Badges & role updating
    const badgesDiv = document.getElementById('profile-modal-badges');
    const roleSpan = document.getElementById('profile-modal-role');
    
    if (amIAdmin) {
        if (roleSpan) roleSpan.textContent = 'Sunucu Sahibi / Yönetici';
        if (badgesDiv) {
            badgesDiv.innerHTML = `
                <div class="badge-icon" title="Sunucu Sahibi (Taç)">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="#FEE75C"><path d="M2 22h20V2L15 9l-3-6-3 6L2 2z"/></svg>
                </div>
                <div class="badge-icon" title="Geliştirici">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="#5865F2"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/></svg>
                </div>
            `;
            badgesDiv.style.display = 'flex';
        }
    } else {
        if (roleSpan) roleSpan.textContent = 'Üye';
        if (badgesDiv) {
            badgesDiv.innerHTML = '';
            badgesDiv.style.display = 'none';
        }
    }

    if (myAvatar) {
        modalAvatarPreview.style.backgroundImage = `url(${myAvatar})`;
        modalAvatarPreview.style.backgroundSize = 'cover';
    } else {
        modalAvatarPreview.style.backgroundImage = '';
    }

    if (typeof syncVoiceSettingsUI === 'function') syncVoiceSettingsUI();
    profileModal.style.display = 'flex';
}

if (currentUserInfo) {
    currentUserInfo.addEventListener('click', () => openProfileModal(false));
}
if (settingsBtn) {
    settingsBtn.addEventListener('click', () => openProfileModal(false));
}

if (modalAvatarPreview && avatarFileInput) {
    modalAvatarPreview.addEventListener('click', () => {
        avatarFileInput.click();
    });

    avatarFileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
            const reader = new FileReader();
            reader.onload = function(event) {
                const img = new Image();
                img.onload = function() {
                    const canvas = document.createElement('canvas');
                    const MAX_WIDTH = 128;
                    const MAX_HEIGHT = 128;
                    let width = img.width;
                    let height = img.height;

                    if (width > height) {
                        if (width > MAX_WIDTH) {
                            height *= MAX_WIDTH / width;
                            width = MAX_WIDTH;
                        }
                    } else {
                        if (height > MAX_HEIGHT) {
                            width *= MAX_HEIGHT / height;
                            height = MAX_HEIGHT;
                        }
                    }
                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, width, height);
                    const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
                    
                    modalAvatarPreview.style.backgroundImage = `url(${dataUrl})`;
                    modalAvatarPreview.style.backgroundSize = 'cover';
                    modalAvatarPreview.dataset.tempAvatar = dataUrl;
                };
                img.src = event.target.result;
            };
            reader.readAsDataURL(file);
        }
    });
}

const profileCloseBtn = document.getElementById('profile-close-btn');
if (profileCloseBtn) {
    profileCloseBtn.addEventListener('click', () => {
        if (isProfileModalForced) {
            handleCloseAttempt();
            return;
        }
        closeProfileModal();
    });
}

// Esc tuşu ile kapatmayı engelleme
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && profileModal.style.display === 'flex') {
        if (isProfileModalForced) {
            e.preventDefault();
            e.stopPropagation();
            handleCloseAttempt();
        }
    }
});

if (openPasswordModalBtn) {
    openPasswordModalBtn.addEventListener('click', () => {
        profileModal.style.display = 'none';
        if (pwdOld) pwdOld.value = '';
        if (pwdNew) pwdNew.value = '';
        if (pwdNewConfirm) pwdNewConfirm.value = '';
        passwordChangeModal.style.display = 'flex';
    });
}

function closePasswordModalAndReturn() {
    passwordChangeModal.style.display = 'none';
    profileModal.style.display = 'flex';
}

if (passwordCloseBtn) passwordCloseBtn.addEventListener('click', closePasswordModalAndReturn);
if (pwdCancelBtn) pwdCancelBtn.addEventListener('click', closePasswordModalAndReturn);

if (pwdSaveBtn) {
    pwdSaveBtn.addEventListener('click', () => {
        const oldPassword = pwdOld.value;
        const newPassword = pwdNew.value;
        const confirmPassword = pwdNewConfirm.value;
        
        if (!oldPassword || !newPassword || !confirmPassword) {
            showCustomAlert("Hata", "Lütfen tüm alanları doldurun.");
            return;
        }

        if (newPassword !== confirmPassword) {
            showCustomAlert("Hata", "Yeni şifreler uyuşmuyor.");
            return;
        }
        if (newPassword.length < 6) {
            showCustomAlert("Hata", "Yeni şifre en az 6 karakter olmalıdır.");
            return;
        }

        const sessionToken = localStorage.getItem('sessionToken');

        fetch('/api/users/profile', {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${sessionToken}`
            },
            body: JSON.stringify({
                oldPassword: oldPassword,
                newPassword: newPassword
            })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                showCustomAlert("Başarılı", "Şifreniz başarıyla değiştirildi.", () => {
                    closePasswordModalAndReturn();
                });
            } else {
                showCustomAlert("Hata", data.error || "Şifre güncellenemedi.");
            }
        })
        .catch(() => {
            showCustomAlert("Hata", "Sunucu ile bağlantı kurulamadı.");
        });
    });
}

if (profileLogoutBtn) {
    profileLogoutBtn.addEventListener('click', () => {
        showCustomConfirm("Çıkış Yap", "Hesabınızdan çıkış yapmak istediğinize emin misiniz?", true, () => {
            clearSession();
            location.reload();
        });
    });
}

function closeProfileModal() {
    profileModal.style.display = 'none';
    isProfileModalForced = false;
    if (modalAvatarPreview) delete modalAvatarPreview.dataset.tempAvatar;
    // İlk girişte profil tamamlanana kadar ertelenen bağlantı
    if (isAuthenticated && !peerInitialized) {
        peerInitialized = true;
        initializePeer();
    }
}

if (profileSaveBtn) {
    profileSaveBtn.addEventListener('click', () => {
        const newName = profileUsernameInput.value.trim();
        if (!newName) {
            if (isProfileModalForced) {
                triggerForcedValidationErrors();
            } else {
                showCustomAlert("Hata", "Kullanıcı adı boş olamaz.");
            }
            return;
        }
        
        const avatarData = (modalAvatarPreview && modalAvatarPreview.dataset.tempAvatar) ? modalAvatarPreview.dataset.tempAvatar : myAvatar;
        const bioInput = document.getElementById('profile-bio-input');
        const bioData = bioInput ? bioInput.value.trim() : '';

        // Ses ayarları değiştikleri anda uygulanır; profil aynıysa sunucuya gidecek bir şey yok
        if (newName === myUsername && avatarData === myAvatar && bioData === (localStorage.getItem('bio') || '')) {
            closeProfileModal();
            return;
        }

        const sessionToken = localStorage.getItem('sessionToken');

        fetch('/api/users/profile', {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${sessionToken}`
            },
            body: JSON.stringify({
                username: newName,
                avatar: avatarData,
                bio: bioData
            })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                localStorage.removeItem('adminToken');
                // Sayfa yenilenmez: sunucu yeni adı/fotoğrafı herkese kendisi duyurur
                applyMyProfile(data.user);
                closeProfileModal();
            } else {
                showCustomAlert("Hata", data.error || "Profil güncellenemedi.");
            }
        })
        .catch(() => {
            showCustomAlert("Hata", "Sunucu ile bağlantı kurulamadı.");
        });
    });
}

// PeerJS yalnızca birebir görüntülü aramalar için kullanılır.
// Sesli odalar ve yayınlar voice-engine.js (doğrudan WebRTC) ile çalışır.
async function initializePeer() {
    if (peer && !peer.destroyed) return;

    const isHttps = location.protocol === 'https:';
    const defaultPort = isHttps ? 443 : 80;
    const port = location.port ? parseInt(location.port, 10) : defaultPort;
    const iceServers = await getIceServers();
    if (peer && !peer.destroyed) return;

    peer = new Peer(undefined, {
        path: '/peerjs',
        host: location.hostname || '/',
        port: port,
        secure: isHttps,
        pingInterval: 5000,
        config: { iceServers, sdpSemantics: 'unified-plan' }
    });

    peer.on('open', id => {
        myPeerId = id;
        if (socket.connected) {
            socket.emit('register', myPeerId, myUsername, myUserId, myAvatar, myAdminToken, localStorage.getItem('sessionToken'));
        }
    });

    peer.on('disconnected', () => {
        if (peer && !peer.destroyed) {
            setTimeout(() => { try { if (peer && !peer.destroyed && peer.disconnected) peer.reconnect(); } catch (e) {} }, 1500);
        }
    });

    peer.on('close', () => {
        peer = null;
        setTimeout(() => initializePeer(), 2000);
    });

    peer.on('error', err => {
        console.warn('[PeerJS]', err ? err.type : err);
        if (err && err.type === 'unavailable-id') {
            peer = null;
            setTimeout(() => initializePeer(), 1000);
        }
    });

    peer.on('call', async call => {
        // Eski sürüm istemcilerden gelen ses odası / yayın çağrılarını yok say
        if (call.metadata && (call.metadata.type === 'voice-room' || call.metadata.type === 'screen-share')) {
            try { call.close(); } catch (e) {}
            return;
        }

        let callerName = "Biri";
        for (let ip in allUsersList) if (allUsersList[ip].peerId === call.peer) callerName = allUsersList[ip].username;

        const incomingModal = document.getElementById('incoming-call-modal');
        const incomingUsername = document.getElementById('incoming-call-username');
        const acceptBtn = document.getElementById('incoming-call-accept-btn');
        const rejectBtn = document.getElementById('incoming-call-reject-btn');

        incomingUsername.textContent = callerName;
        incomingModal.style.display = 'flex';

        acceptBtn.onclick = async () => {
            incomingModal.style.display = 'none';
            disconnectVoiceRoom();
            try {
                await obtainLocalStream();
                call.answer(localVideoStream);
                privateCall = call;
                openVideoModal();
                addVideoStream(localVideoStream, 'local', 'Sen');
                monitorSpeech(localVideoStream, 'local');

                call.on('stream', userStream => {
                    optimizeVoiceCall(call);
                    addVideoStream(userStream, call.peer, callerName);
                    monitorSpeech(userStream, call.peer);
                });
                call.on('close', () => endPrivateCall());
            } catch (err) {
                showCustomAlert("Hata", "Kameraya/Mikrofona erişim sağlanamadı: " + err.message);
            }
        };

        rejectBtn.onclick = () => {
            incomingModal.style.display = 'none';
            call.close();
        };
    });
}

// Sinyal sunucusundan kopulduysa (uzun süre arka planda kalma vb.) yeniden bağlan
setInterval(() => {
    if (peer && !peer.destroyed && peer.disconnected) {
        try { peer.reconnect(); } catch(e) {}
    }
}, 15000);


// -----------------------------------------
// Global Sağ Liste - KULLANICILAR
// -----------------------------------------
socket.on('global-users', (usersObj) => {
    allUsersList = usersObj || {};
    if (activeServerId && activeServerId !== 'home') {
        const server = joinedServers.find(s => s.id === activeServerId);
        if (server) {
            updateServerUsersList(server);
            return;
        }
    }
    usersList.innerHTML = '';

    const uniqueUsers = (typeof dedupeUsersMap === 'function' ? dedupeUsersMap(allUsersList) : Object.values(allUsersList)).sort((uA, uB) => {
        if (uA.isOnline && !uB.isOnline) return -1;
        if (!uA.isOnline && uB.isOnline) return 1;
        if (uA.isAdmin && !uB.isAdmin) return -1;
        if (!uA.isAdmin && uB.isAdmin) return 1;
        return (uA.username || '').localeCompare(uB.username || '');
    });

    // Online / Offline bölüm başlıkları
    let onlineHeaderAdded = false;
    let offlineHeaderAdded = false;

    for (const u of uniqueUsers) {
        const uid = u.userId;
        const isMe = (u.peerId && u.peerId === myPeerId) || (uid && uid === myUserId);

        // Bölüm başlığı
        if (u.isOnline && !onlineHeaderAdded) {
            const hdr = document.createElement('li');
            hdr.style.cssText = 'color:#72767d;font-size:0.68rem;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;padding:12px 8px 4px;list-style:none;';
            hdr.textContent = 'Çevrimiçi';
            usersList.appendChild(hdr);
            onlineHeaderAdded = true;
        }
        if (!u.isOnline && !offlineHeaderAdded) {
            const hdr = document.createElement('li');
            hdr.style.cssText = 'color:#72767d;font-size:0.68rem;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;padding:12px 8px 4px;list-style:none;';
            hdr.textContent = 'Çevrimdışı';
            usersList.appendChild(hdr);
            offlineHeaderAdded = true;
        }

        const li = document.createElement('li');
        li.style.cssText = `opacity:${u.isOnline ? '1' : '0.45'}; display:flex; align-items:center; justify-content:space-between; padding:3px 4px; border-radius:4px; gap:4px;`;
        li.style.transition = 'background 0.1s';
        if (u.legacy) li.title = 'Eski sürümden kalan üye — yeni sürüme henüz giriş yapmadı';
        li.addEventListener('mouseenter', () => { if (!u.isOnline) li.style.background = 'rgba(255,255,255,0.03)'; else li.style.background = 'rgba(255,255,255,0.05)'; });
        li.addEventListener('mouseleave', () => { li.style.background = 'transparent'; });

        // Sol: avatar + isim + online nokta
        const infoDiv = document.createElement('div');
        infoDiv.className = u.isOnline ? 'right-user-info online' : 'right-user-info';
        infoDiv.style.cssText = 'display:flex;align-items:center;gap:0;flex:1;min-width:0;';

        // Avatar wrapper (relative, for status dot)
        const avatarWrapper = document.createElement('div');
        avatarWrapper.style.cssText = 'position:relative;flex-shrink:0;margin-right:8px;';

        const avatar = document.createElement('div');
        avatar.className = 'right-panel-avatar';
        if (u.avatar) {
            avatar.style.backgroundImage = `url(${u.avatar})`;
            avatar.style.backgroundSize = 'cover';
            avatar.style.color = 'transparent';
            avatar.textContent = '';
        } else {
            avatar.style.backgroundImage = '';
            avatar.style.color = '';
            avatar.textContent = (u.username || '?').charAt(0).toUpperCase();
        }
        avatarWrapper.appendChild(avatar);

        // Status dot
        const statusDot = document.createElement('div');
        statusDot.style.cssText = `
            position:absolute; bottom:-1px; right:-1px;
            width:10px; height:10px; border-radius:50%;
            background:${u.isOnline ? '#43b581' : '#747f8d'};
            border:2px solid #2f3136;
        `;
        avatarWrapper.appendChild(statusDot);
        infoDiv.appendChild(avatarWrapper);

        // Name + badges
        const nameSpan = document.createElement('span');
        nameSpan.style.cssText = 'display:flex;align-items:center;gap:5px;min-width:0;flex:1;';

        const nameText = document.createElement('span');
        nameText.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:0.88rem;';
        nameText.textContent = isMe ? u.username + ' (Sen)' : u.username;
        if (isMe) { nameText.style.color = '#43b581'; nameText.style.fontWeight = 'bold'; }

        nameSpan.appendChild(nameText);

        if (u.isAdmin) {
            const crown = document.createElement('span');
            crown.title = 'Yönetici';
            crown.style.flexShrink = '0';
            crown.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="#FEE75C"><path d="M2 22h20V2L15 9l-3-6-3 6L2 2z"/></svg>`;
            nameSpan.appendChild(crown);
        }

        infoDiv.appendChild(nameSpan);
        li.appendChild(infoDiv);

        // Sağ: action butonları
        if (!isMe) {
            const actionsDiv = document.createElement('div');
            actionsDiv.style.cssText = 'display:flex;gap:3px;flex-shrink:0;';

            // Ara (sadece online)
            if (u.isOnline) {
                const callBtn = document.createElement('button');
                callBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1-9.4 0-17-7.6-17-17 0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1L6.6 10.8z"/></svg>`;
                callBtn.title = 'Özel Çağrı';
                callBtn.style.cssText = 'background:rgba(67,181,129,0.15);border:none;color:#43b581;width:26px;height:26px;border-radius:4px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background 0.1s;';
                callBtn.addEventListener('mouseenter', () => callBtn.style.background = 'rgba(67,181,129,0.3)');
                callBtn.addEventListener('mouseleave', () => callBtn.style.background = 'rgba(67,181,129,0.15)');
                callBtn.onclick = () => initiatePrivateCall(u.peerId, u.username);
                actionsDiv.appendChild(callBtn);
            }

            if (amIAdmin) {
                // Sunucudan At (geçici kick, sadece online)
                if (u.isOnline) {
                    const kickBtn = document.createElement('button');
                    kickBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M13 3h-2v10h2V3zm4.83 2.17l-1.42 1.42C17.99 7.86 19 9.81 19 12c0 3.87-3.13 7-7 7s-7-3.13-7-7c0-2.19 1.01-4.14 2.58-5.42L6.17 5.17C4.23 6.82 3 9.26 3 12c0 4.97 4.03 9 9 9s9-4.03 9-9c0-2.74-1.23-5.18-3.17-6.83z"/></svg>`;
                    kickBtn.title = 'Sunucudan At (Geçici)';
                    kickBtn.style.cssText = 'background:rgba(237,66,69,0.15);border:none;color:#ed4245;width:26px;height:26px;border-radius:4px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background 0.1s;';
                    kickBtn.addEventListener('mouseenter', () => kickBtn.style.background = 'rgba(237,66,69,0.3)');
                    kickBtn.addEventListener('mouseleave', () => kickBtn.style.background = 'rgba(237,66,69,0.15)');
                    kickBtn.onclick = (e) => {
                        e.stopPropagation();
                        showCustomConfirm("Sunucudan At", `${u.username} sunucudan atılsın mı? (Tekrar giriş yapabilir)`, true, () => {
                            socket.emit('kick-from-server', u.userId);
                        });
                    };
                    actionsDiv.appendChild(kickBtn);
                }

                // Kalıcı Kaldır (her zaman görünür, admin için)
                if (!u.isAdmin) {
                    const removeBtn = document.createElement('button');
                    removeBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>`;
                    removeBtn.title = 'Sunucudan Kalıcı Kaldır';
                    removeBtn.style.cssText = 'background:rgba(237,66,69,0.08);border:1px solid rgba(237,66,69,0.3);color:#c04040;width:26px;height:26px;border-radius:4px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all 0.1s;';
                    removeBtn.addEventListener('mouseenter', () => { removeBtn.style.background = 'rgba(237,66,69,0.25)'; removeBtn.style.color = '#ed4245'; });
                    removeBtn.addEventListener('mouseleave', () => { removeBtn.style.background = 'rgba(237,66,69,0.08)'; removeBtn.style.color = '#c04040'; });
                    removeBtn.onclick = (e) => {
                        e.stopPropagation();
                        showCustomConfirm(
                            "Kalıcı Kaldır",
                            `${u.username} kullanıcısı sunucudan kalıcı olarak kaldırılsın mı? Bu işlem geri alınamaz!`,
                            true,
                            () => { socket.emit('remove-user', u.userId); }
                        );
                    };
                    actionsDiv.appendChild(removeBtn);
                }
            }

            if (actionsDiv.children.length > 0) li.appendChild(actionsDiv);
        }

        usersList.appendChild(li);
    }
});


// -----------------------------------------
// Metin Kanalları ve Sohbet Geçmişi
// -----------------------------------------
function joinTextRoom(room) {
    if (!room) return;
    currentTextRoom = room;
    localStorage.setItem('lastActiveTextRoom', room);
    channelUnread[room] = 0;
    if (typeof window.persistUnread === 'function') window.persistUnread();
    if (typeof window.clearTyping === 'function') window.clearTyping();
    if (typeof updateChannelUnreadBadges === 'function') updateChannelUnreadBadges();
    messages.innerHTML = '';
    if (typeof clearPendingReply === 'function') clearPendingReply();
    if (socket) {
        socket.emit('join-text-room', room);
    }
}
let pendingImage = null; // { dataUrl, name }

function handleSelectedImageFile(file) {
    if (!file || !file.type.startsWith('image/')) {
        if (typeof showCustomAlert === 'function') {
            showCustomAlert("Geçersiz Dosya", "Lütfen geçerli bir görsel dosyası seçin (PNG, JPG, GIF, WEBP).");
        }
        return;
    }
    if (file.size > 15 * 1024 * 1024) {
        showCustomAlert("Dosya Çok Büyük", "Görsel en fazla 15 MB olabilir.");
        return;
    }
    const reader = new FileReader();
    reader.onload = function(e) {
        const dataUrl = e.target.result;
        if (file.type === 'image/gif') {
            if (file.size > 2 * 1024 * 1024) {
                showCustomAlert("GIF Çok Büyük", "Hareketli GIF en fazla 2 MB olabilir.");
                return;
            }
            setPendingImage(dataUrl, file.name);
        } else if (file.size < 150 * 1024) {
            setPendingImage(dataUrl, file.name);
        } else {
            const img = new Image();
            img.onload = function() {
                const maxDim = 1280;
                let w = img.width;
                let h = img.height;
                if (w > maxDim || h > maxDim) {
                    if (w > h) {
                        h = Math.round((h * maxDim) / w);
                        w = maxDim;
                    } else {
                        w = Math.round((w * maxDim) / h);
                        h = maxDim;
                    }
                }
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, w, h);
                const webp = canvas.toDataURL('image/webp', 0.82);
                const compressedUrl = webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.82);
                setPendingImage(compressedUrl, file.name);
            };
            img.onerror = function() {
                setPendingImage(dataUrl, file.name);
            };
            img.src = dataUrl;
        }
    };
    reader.readAsDataURL(file);
}

function setPendingImage(dataUrl, name) {
    pendingImage = { dataUrl, name };
    const bar = document.getElementById('image-preview-bar');
    const thumb = document.getElementById('image-preview-thumb');
    const nameEl = document.getElementById('image-preview-name');
    if (bar && thumb && nameEl) {
        thumb.src = dataUrl;
        nameEl.textContent = name || 'Görsel';
        bar.style.display = 'flex';
    }
}

function clearPendingImage() {
    pendingImage = null;
    const bar = document.getElementById('image-preview-bar');
    const thumb = document.getElementById('image-preview-thumb');
    const input = document.getElementById('image-file-input');
    if (bar) bar.style.display = 'none';
    if (thumb) thumb.src = '';
    if (input) input.value = '';
}

function openImageLightbox(src) {
    const modal = document.getElementById('image-lightbox-modal');
    const img = document.getElementById('lightbox-img');
    const dl = document.getElementById('lightbox-download-btn');
    if (modal && img) {
        img.src = src;
        if (dl) dl.href = src;
        modal.style.display = 'flex';
    }
}

function closeImageLightbox() {
    const modal = document.getElementById('image-lightbox-modal');
    if (modal) modal.style.display = 'none';
}

const messageSound = new Audio('/sounds/Discord-Mesaj-Sesi-Efekti.wav');
socket.on('create-message', (message, senderName, msgId, isSystem, image) => {
    if (message && typeof message === 'object' && message.roomId && message.roomId !== canonicalTextRoom(currentTextRoom)) return;
    const msg = (typeof normalizeIncomingMessage === 'function')
        ? normalizeIncomingMessage(message, senderName, msgId, isSystem, image)
        : { id: msgId, sender: senderName, text: message, isSystem: !!isSystem, image: image || null, pinned: false, replyTo: null, reactions: {}, mentions: [] };
    (window.appendMessage || appendMessage)(msg.sender, msg.text, msg.id, msg.isSystem, msg.pinned, msg.image, msg);
    activeRoomMessages.push(msg);
    if (!msg.isSystem && msg.sender !== myUsername) {
        messageSound.currentTime = 0;
        messageSound.play().catch(() => {});
    }
});

socket.on('chat-error', (msg) => {
    if (typeof showCustomAlert === 'function') showCustomAlert('Mesaj gönderilemedi', String(msg || ''));
});

socket.on('chat-history', (history, roomId) => {
    // Hızlı kanal değiştirmede eski kanalın geçmişi yeni kanalın üstüne yazılmasın
    if (roomId && canonicalTextRoom(roomId) !== canonicalTextRoom(currentTextRoom)) return;
    messages.innerHTML = '';
    activeRoomMessages = (history || []).map(m => ({
        id: m.id,
        sender: m.sender,
        text: m.text || '',
        isSystem: !!m.isSystem,
        image: m.image || null,
        pinned: !!m.pinned,
        replyTo: m.replyTo || null,
        reactions: m.reactions || {},
        mentions: m.mentions || [],
        senderId: m.senderId || null,
        editedAt: m.editedAt || null
    }));
    activeRoomMessages.forEach(msg => {
        (window.appendMessage || appendMessage)(msg.sender, msg.text, msg.id, msg.isSystem, msg.pinned, msg.image, msg);
    });
    messages.scrollTop = messages.scrollHeight;
    updatePinnedMessagesBanner();
});

chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const msg = chatInput.value.trim();
    if (pendingImage || msg) {
        socket.emit('chat-message', {
            text: msg,
            image: pendingImage ? pendingImage.dataUrl : null,
            replyTo: window.pendingReplyTo || null
        });
        clearPendingImage();
        if (typeof clearPendingReply === 'function') clearPendingReply();
        chatInput.value = '';
    }
});

function appendMessage(sender, msg, msgId, isSystem, isPinned, image) {
    const div = document.createElement('div');
    div.classList.add('message');
    div.setAttribute('data-id', msgId);
    
    if (isSystem) {
        div.classList.add('system');
    } else if (sender === myUsername) {
        div.classList.add('mine');
    }
    
    if (isPinned) {
        div.classList.add('pinned');
    }

    // Checkbox container for selection mode
    const selectContainer = document.createElement('div');
    selectContainer.className = 'message-select-container';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'message-checkbox';
    checkbox.checked = selectedMessageIds.has(msgId);
    selectContainer.appendChild(checkbox);
    div.appendChild(selectContainer);

    // Message text & media contents container
    const contentDiv = document.createElement('div');
    contentDiv.className = 'message-content-wrapper';
    
    const textWrapper = document.createElement('div');
    textWrapper.className = 'message-text-wrapper';
    if (isSystem) {
        const sysSpan = document.createElement('span');
        sysSpan.textContent = msg || '';
        textWrapper.appendChild(sysSpan);
    } else {
        const strong = document.createElement('strong');
        strong.textContent = sender + ':';
        strong.style.cursor = 'pointer';
        strong.addEventListener('click', () => {
            const user = Object.values(allUsersList).find(u => u.username === sender);
            if (user) {
                showUserProfileCard(user.userId);
            }
        });
        textWrapper.appendChild(strong);
        if (msg) {
            textWrapper.appendChild(document.createTextNode(' '));
            const span = document.createElement('span');
            span.textContent = msg;
            textWrapper.appendChild(span);
        }
    }
    contentDiv.appendChild(textWrapper);

    // Görsel varsa ekle
    if (image) {
        const imgContainer = document.createElement('div');
        imgContainer.className = 'message-image-container';
        const imgEl = document.createElement('img');
        imgEl.className = 'message-image-content';
        imgEl.src = image;
        imgEl.alt = 'Görsel';
        imgEl.loading = 'lazy';
        imgEl.title = 'Büyütmek için tıklayın';
        imgEl.addEventListener('click', (e) => {
            e.stopPropagation();
            openImageLightbox(image);
        });
        imgContainer.appendChild(imgEl);
        contentDiv.appendChild(imgContainer);
    }

    div.appendChild(contentDiv);

    // 3-dots actions button (always display so all messages can be select/delete managed)
    const actionsBtn = document.createElement('div');
    actionsBtn.className = 'message-actions-btn';
    actionsBtn.title = 'Aksiyonlar';
    actionsBtn.innerHTML = `
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style="display: block;">
            <path fill-rule="evenodd" clip-rule="evenodd" d="M7 12a2 2 0 11-4 0 2 2 0 014 0zm7 0a2 2 0 11-4 0 2 2 0 014 0zm7 0a2 2 0 11-4 0 2 2 0 014 0z"/>
        </svg>
    `;
    
    actionsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAllContextMenus();
        openContextMenu(div, msgId, sender, isSystem);
    });
    
    div.appendChild(actionsBtn);

    // Hover list message click for selection mode
    div.addEventListener('click', (e) => {
        if (isSelectionMode) {
            // If click was on checkbox, ignore (checkbox handler will fire change event)
            if (e.target.className === 'message-checkbox') {
                return;
            }
            e.preventDefault();
            toggleMessageSelection(msgId, div, checkbox);
        }
    });

    checkbox.addEventListener('click', (e) => {
        if (isSelectionMode) {
            e.stopPropagation();
        }
    });

    checkbox.addEventListener('change', (e) => {
        if (isSelectionMode) {
            e.stopPropagation();
            toggleMessageSelection(msgId, div, checkbox, checkbox.checked);
        }
    });

    messages.appendChild(div);
    messages.scrollTop = messages.scrollHeight;
}

function openContextMenu(messageDiv, msgId, sender, isSystem) {
    const menu = document.createElement('div');
    menu.className = 'message-context-menu';
    
    if (!isSystem) {
        const msgObj = activeRoomMessages.find(m => m.id === msgId);
        const isCurrentlyPinned = msgObj ? !!msgObj.pinned : false;

        // Pin option
        const pinBtn = document.createElement('button');
        pinBtn.className = 'context-menu-item';
        pinBtn.innerHTML = isCurrentlyPinned 
            ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="margin-right: 6px;"><path d="M16 12V4h1v-2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg> Sabitlemeyi Kaldır`
            : `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="margin-right: 6px;"><path d="M16 12V4h1v-2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg> Sabitle`;
        pinBtn.onclick = () => {
            socket.emit('pin-message', msgId);
            closeAllContextMenus();
        };
        menu.appendChild(pinBtn);

        if (sender === myUsername && typeof window.startEditMessage === 'function') {
            const editBtn = document.createElement('button');
            editBtn.className = 'context-menu-item';
            editBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="margin-right: 6px;"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg> Düzenle`;
            editBtn.onclick = () => {
                closeAllContextMenus();
                window.startEditMessage(msgId);
            };
            menu.appendChild(editBtn);
        }
    }

    // Select option
    const selectBtn = document.createElement('button');
    selectBtn.className = 'context-menu-item';
    selectBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px;"><polyline points="20 6 9 17 4 12"/></svg> Seç`;
    selectBtn.onclick = () => {
        enterSelectionMode();
        toggleMessageSelection(msgId, messageDiv, messageDiv.querySelector('.message-checkbox'), true);
        closeAllContextMenus();
    };
    menu.appendChild(selectBtn);

    // Delete option (Admins, Server Owners, or Message Authors)
    const currentServer = joinedServers.find(s => s.id === activeServerId);
    const isServerOwner = currentServer && (currentServer.ownerId === myUserId || amIAdmin);
    const isMyMessage = sender === myUsername;
    const canDelete = amIAdmin || isServerOwner || isMyMessage;

    if (canDelete) {
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'context-menu-item danger';
        deleteBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px;"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg> Sil`;
        deleteBtn.onclick = () => {
            showCustomConfirm("Mesajı Sil", "Bu mesajı silmek istediğinize emin misiniz?", true, () => {
                socket.emit('delete-message', msgId);
            });
            closeAllContextMenus();
        };
        menu.appendChild(deleteBtn);
    }

    messageDiv.appendChild(menu);
}

function closeAllContextMenus() {
    document.querySelectorAll('.message-context-menu').forEach(m => m.remove());
}

document.addEventListener('click', () => {
    closeAllContextMenus();
});

// Selection Mode Functions
function enterSelectionMode() {
    isSelectionMode = true;
    selectedMessageIds.clear();
    document.getElementById('messages').classList.add('selection-mode');
    document.getElementById('selection-action-bar').style.display = 'flex';
    document.getElementById('chat-form').style.display = 'none';
    
    const currentServer = joinedServers.find(s => s.id === activeServerId);
    const isServerOwner = currentServer && (currentServer.ownerId === myUserId || amIAdmin);
    const canBulkDelete = amIAdmin || isServerOwner;

    const bulkDeleteBtn = document.getElementById('bulk-delete-btn');
    if (bulkDeleteBtn) {
        bulkDeleteBtn.style.display = canBulkDelete ? 'block' : 'none';
    }
    
    updateSelectionBarUI();
}

function cancelSelectionMode() {
    isSelectionMode = false;
    selectedMessageIds.clear();
    document.getElementById('messages').classList.remove('selection-mode');
    document.getElementById('selection-action-bar').style.display = 'none';
    document.getElementById('chat-form').style.display = 'flex';
    
    document.querySelectorAll('.message').forEach(el => {
        el.classList.remove('selected');
        const cb = el.querySelector('.message-checkbox');
        if (cb) cb.checked = false;
    });
}

function toggleMessageSelection(msgId, messageDiv, checkbox, forceState) {
    const isSelected = (forceState !== undefined) ? forceState : !selectedMessageIds.has(msgId);
    
    if (isSelected) {
        selectedMessageIds.add(msgId);
        messageDiv.classList.add('selected');
        if (checkbox) checkbox.checked = true;
    } else {
        selectedMessageIds.delete(msgId);
        messageDiv.classList.remove('selected');
        if (checkbox) checkbox.checked = false;
    }
    
    updateSelectionBarUI();
}

function updateSelectionBarUI() {
    document.getElementById('selected-count-text').textContent = `${selectedMessageIds.size} mesaj seçildi`;
}

// Pinned Message Banner Management
function updatePinnedMessagesBanner() {
    const banner = document.getElementById('pinned-messages-banner');
    const textEl = document.getElementById('pinned-message-text');
    if (!banner || !textEl) return;
    
    const pinnedMsgs = activeRoomMessages.filter(m => !!m.pinned);
    
    if (pinnedMsgs.length > 0) {
        const latestPin = pinnedMsgs[pinnedMsgs.length - 1];
        const previewText = latestPin.text || (latestPin.image ? '📷 [Görsel Paylaşımı]' : '');
        textEl.textContent = `${latestPin.sender}: "${previewText}"`;
        banner.style.display = 'flex';
    } else {
        banner.style.display = 'none';
    }
}

// Görsel Ekleme & Yapıştırma Olay Dinleyicileri
const attachImgBtn = document.getElementById('attach-image-btn');
const imageFileInput = document.getElementById('image-file-input');
const removePreviewBtn = document.getElementById('image-preview-remove-btn');

if (attachImgBtn && imageFileInput) {
    attachImgBtn.addEventListener('click', () => {
        imageFileInput.click();
    });
    imageFileInput.addEventListener('change', (e) => {
        if (e.target.files && e.target.files[0]) {
            handleSelectedImageFile(e.target.files[0]);
        }
    });
}

if (removePreviewBtn) {
    removePreviewBtn.addEventListener('click', () => {
        clearPendingImage();
    });
}

// Panodan (Clipboard) Görsel Yapıştırma Desteği
if (chatInput) {
    chatInput.addEventListener('paste', (e) => {
        const items = (e.clipboardData || e.originalEvent.clipboardData)?.items;
        if (items) {
            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                    const blob = item.getAsFile();
                    handleSelectedImageFile(blob);
                    e.preventDefault();
                    break;
                }
            }
        }
    });
}

// Lightbox Modal Dinleyicileri
const lightboxModal = document.getElementById('image-lightbox-modal');
const lightboxCloseBtn = document.getElementById('lightbox-close-btn');

if (lightboxCloseBtn) {
    lightboxCloseBtn.addEventListener('click', closeImageLightbox);
}
if (lightboxModal) {
    lightboxModal.addEventListener('click', (e) => {
        if (e.target === lightboxModal) {
            closeImageLightbox();
        }
    });
}
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        closeImageLightbox();
    }
});

// -----------------------------------------
// Ses Odaları
// -----------------------------------------
voiceChannels.forEach(channel => {
    const header = channel.querySelector('.voice-channel-header');
    header.addEventListener('click', () => {
        const newRoom = channel.getAttribute('data-room');
        if (newRoom !== currentVoiceRoom) connectVoiceRoom(newRoom);
    });
});

let latestVoiceRoomsState = {};

// -----------------------------------------
// Ses motoru bağlantısı (voice-engine.js)
// -----------------------------------------
const voice = new VoiceEngine({
    socket,
    getIceServers,
    myUserId: () => myUserId,
    debug: localStorage.getItem('loncaVoiceDebug') === '1',
    handlers: {
        onRemoteAudio: (userId, stream) => playRemoteAudio(stream, userId),
        onRemoteAudioGone: (userId) => { removeRemoteAudio(userId); stopMonitor(userId); },
        onRemoteScreen: (userId, stream) => {
            screenShareStreams[userId] = stream;
            if (typeof attachStreamToStage === 'function' && voice.watching.has(userId)) {
                const entry = (latestVoiceRoomsState[currentVoiceRoom] || {})[userId];
                attachStreamToStage(userId, entry ? entry.username : 'Kullanıcı', stream);
            }
        },
        onRemoteScreenGone: (userId) => {
            delete screenShareStreams[userId];
            if (typeof clearStreamStageIfPeer === 'function') clearStreamStageIfPeer(userId);
        },
        onSessionReplaced: () => {
            finishLocalVoiceTeardown();
            showCustomAlert('Ses', 'Başka bir sekmeden veya cihazdan sese bağlandın; bu sekmedeki ses bağlantısı kapatıldı.');
        }
    }
});
window.voice = voice;

function currentHardwareState() {
    const pttOn = !!(window.voiceKeySettings && window.voiceKeySettings.pttEnabled && currentVoiceRoom && !window.pttKeyHeld);
    // Not: "deaf: true" = kulaklık AÇIK (sunucu/arayüz bu kuralı kullanıyor)
    return { mic: !(isMicMuted || pttOn), deaf: !isDeafened };
}

// Socket yeniden bağlandığında motorun kullandığı yeniden katılma çağrısı
const _voiceResync = voice.resync.bind(voice);
voice.resync = (state) => _voiceResync(state || currentHardwareState());

// -----------------------------------------
// Mikrofon / kulaklık durumu
// -----------------------------------------
toggleDeafBtn.addEventListener('click', () => {
    isDeafened = !isDeafened;
    if (isDeafened) {
        prevMicMuted = isMicMuted;
        isMicMuted = true;
    } else {
        isMicMuted = prevMicMuted;
    }
    applyHardwareStates();
});

toggleMicBtn.addEventListener('click', () => {
    if (isDeafened) return;
    isMicMuted = !isMicMuted;
    applyHardwareStates();
});

let lastSentVoiceState = null;
socket.on('connect', () => { lastSentVoiceState = null; });

function applyHardwareStates() {
    const state = currentHardwareState();
    toggleMicBtn.classList.toggle('strikethrough-icon', !state.mic);
    toggleDeafBtn.classList.toggle('strikethrough-icon', isDeafened);
    document.body.classList.toggle('ptt-active', !!(window.voiceKeySettings && window.voiceKeySettings.pttEnabled && window.pttKeyHeld));

    if (localAudioStream) {
        localAudioStream.getAudioTracks().forEach(track => { track.enabled = state.mic; });
    }
    voiceMixer.syncAll();
    if (screenAudioMutedByDeafen()) { /* yayın sesi de sağırlıkta kısılır */ }

    if (!currentVoiceRoom) return;
    if (!lastSentVoiceState || lastSentVoiceState.mic !== state.mic || lastSentVoiceState.deaf !== state.deaf) {
        lastSentVoiceState = state;
        socket.emit('voice-state-update', state);
    }
}

function screenAudioMutedByDeafen() {
    const v = document.getElementById('stream-stage-video');
    if (v && v.srcObject && v.srcObject !== localScreenStream) v.muted = isDeafened;
    return isDeafened;
}

// -----------------------------------------
// Odaya giriş / çıkış
// -----------------------------------------
let voiceJoinInProgress = false;

async function connectVoiceRoom(room) {
    if (!room || voiceJoinInProgress) return;
    voiceJoinInProgress = true;
    try {
        // Ses çalabilmek için tarayıcı ses bağlamını kullanıcı tıklamasıyla aç
        initAudioContext();
        voiceSounds.preload();

        const switching = !!currentVoiceRoom;
        if (!localAudioStream || !localAudioStream.getAudioTracks().some(t => t.readyState === 'live')) {
            try {
                localAudioStream = await getVoiceStream();
            } catch (e) {
                console.warn('[Ses] Mikrofon alınamadı:', e);
                showCustomAlert("Mikrofon", micErrorMessage(e));
                return;
            }
        }
        if (switching) {
            stopScreenSharing();
            audioContainer.querySelectorAll('audio').forEach(a => removeRemoteAudio(a.id.replace('audio-', '')));
        }

        currentVoiceRoom = room;
        knownVoiceMembers = new Map();
        const existing = latestVoiceRoomsState[room] || {};
        Object.keys(existing).forEach(uid => { if (uid !== myUserId) knownVoiceMembers.set(uid, { lastSeen: Date.now() }); });

        stopMonitor(myUserId);
        monitorSpeech(localAudioStream, myUserId);
        lastSentVoiceState = null;
        applyHardwareStates();
        await voice.join(room, localAudioStream, currentHardwareState());
        lastSentVoiceState = currentHardwareState();
        voiceSounds.play('join');

        document.querySelectorAll('.voice-channel').forEach(c => c.classList.toggle('active', c.dataset.room === room));
        voiceConnectionInfo.style.display = 'flex';
        activeVoiceRoomName.textContent = describeVoiceRoom(room);
    } finally {
        voiceJoinInProgress = false;
    }
}

function describeVoiceRoom(room) {
    let roomName = room;
    let serverName = 'Lonca';
    if (room.startsWith('serverVoice_')) {
        const server = joinedServers.find(s => room.startsWith('serverVoice_' + s.id + '_'));
        if (server) {
            serverName = server.name;
            roomName = room.slice(('serverVoice_' + server.id + '_').length);
        }
    }
    return `"${roomName}" / ${serverName}`;
}

bottomLeaveVoiceBtn.addEventListener('click', () => disconnectVoiceRoom(true));

function disconnectVoiceRoom(playSound = true) {
    if (!currentVoiceRoom) return;
    if (playSound) voiceSounds.play('leave');
    stopScreenSharing();
    voice.leave();
    finishLocalVoiceTeardown();
}

// Sesten çıkışın yerel kısmı (sunucuya ayrıca bildirmeden)
function finishLocalVoiceTeardown() {
    if (localScreenStream) stopScreenSharing();
    screenShareStreams = {};
    if (localAudioStream) {
        try { localAudioStream.getTracks().forEach(t => t.stop()); } catch (e) {}
        localAudioStream = null;
    }
    stopMonitor(myUserId);
    lastSentVoiceState = null;
    document.querySelectorAll('.voice-channel').forEach(c => c.classList.remove('active'));
    voiceConnectionInfo.style.display = 'none';
    currentVoiceRoom = null;
    knownVoiceMembers = new Map();
    audioContainer.querySelectorAll('audio').forEach(ad => removeRemoteAudio(ad.id.replace('audio-', '')));
    const stageVideo = document.getElementById('stream-stage-video');
    if (stageVideo) stageVideo.srcObject = null;
    const stage = document.getElementById('stream-stage');
    if (stage) stage.style.display = 'none';
    applyHardwareStates();
}

socket.on('voice-join-denied', () => {
    finishLocalVoiceTeardown();
    voice.closeAll();
    voice.roomId = null;
    showCustomAlert('Ses', 'Bu ses kanalına giremezsin (kanal silinmiş veya sunucunun üyesi değilsin).');
});

// -----------------------------------------
// Giriş / çıkış sesleri — kimin girip çıktığı kullanıcı kimliğiyle takip edilir.
// Kısa kopmalar (yeniden bağlanma) ses çaldırmaz.
// -----------------------------------------
let knownVoiceMembers = new Map(); // userId -> { lastSeen }
const MEMBER_LEAVE_GRACE_MS = 12000;

function syncVoiceMembershipSounds(room) {
    if (!currentVoiceRoom) return;
    const now = Date.now();
    room = room || {};
    let joined = false;
    for (const uid of Object.keys(room)) {
        if (uid === myUserId) continue;
        if (!knownVoiceMembers.has(uid)) joined = true;
        knownVoiceMembers.set(uid, { lastSeen: now });
    }
    let left = false;
    for (const [uid, info] of knownVoiceMembers) {
        if (room[uid]) continue;
        if (now - info.lastSeen > MEMBER_LEAVE_GRACE_MS) {
            knownVoiceMembers.delete(uid);
            left = true;
        }
    }
    if (joined) voiceSounds.play('join');
    else if (left) voiceSounds.play('leave');
}

// Listeden düşenlerin bekleme süresi dolunca çıkış sesini çalabilmek için
setInterval(() => {
    if (currentVoiceRoom) syncVoiceMembershipSounds(latestVoiceRoomsState[currentVoiceRoom]);
}, 3000);

socket.on('voice-user-left', (data) => {
    // Sunucu kişinin gerçekten ayrıldığını bildirdi: sesi hemen çal, bağlantıyı kapat
    if (!currentVoiceRoom || !data || data.roomId !== currentVoiceRoom || data.userId === myUserId) return;
    if (knownVoiceMembers.has(data.userId)) {
        knownVoiceMembers.delete(data.userId);
        voiceSounds.play('leave');
    }
    voice.dropPeer(data.userId);
});

socket.on('kicked-from-voice', () => {
    if (!currentVoiceRoom) return;
    voiceSounds.play('leave');
    voice.closeAll();
    voice.roomId = null;
    finishLocalVoiceTeardown();
    showCustomAlert("Sesten Atıldın", "Bir yönetici seni ses kanalından çıkardı.");
});

// -----------------------------------------
// Ses kanalı listeleri
// -----------------------------------------
socket.on('voice-user-state', ({ room, userId, peerId, mic, deaf } = {}) => {
    const id = userId || peerId;
    if (!room || !id) return;
    const roomState = latestVoiceRoomsState[room];
    if (roomState && roomState[id]) {
        roomState[id].mic = mic;
        roomState[id].deaf = deaf;
    }
    const ul = document.getElementById('voice-users-' + room);
    const li = ul && ul.querySelector('li[data-peer-id="' + CSS.escape(id) + '"]');
    if (!li) return;
    const mi = li.querySelector('.mic-state');
    const di = li.querySelector('.deaf-state');
    if (mi) mi.classList.toggle('strikethrough-icon', mic === false);
    if (di) di.classList.toggle('strikethrough-icon', deaf === false);
});

socket.on('voice-rooms-state', (voiceRoomsData) => {
    latestVoiceRoomsState = voiceRoomsData || {};

    if (currentVoiceRoom) {
        const room = latestVoiceRoomsState[currentVoiceRoom] || {};
        voice.updateRoster(room, currentHardwareState);
        syncVoiceMembershipSounds(room);
    }

    // Verisi olmayan odaların listesini boşalt
    document.querySelectorAll('.voice-users').forEach(ul => {
        const roomId = ul.id.replace('voice-users-', '');
        if (!latestVoiceRoomsState[roomId]) { ul.innerHTML = ''; delete ul.dataset.sig; }
    });

    for (const r in latestVoiceRoomsState) {
        const ul = document.getElementById('voice-users-' + r);
        if (ul) renderVoiceRoomList(ul, r, latestVoiceRoomsState[r]);
    }

    // Açık yayın sahnesindeki kişi yayını kestiyse sahneyi kapat
    if (typeof clearStreamStageIfPeer === 'function' && currentVoiceRoom) {
        const roomPeers = latestVoiceRoomsState[currentVoiceRoom] || {};
        Object.keys(screenShareStreams).forEach(uid => {
            if (!roomPeers[uid] || !roomPeers[uid].isSharingScreen) clearStreamStageIfPeer(uid);
        });
    }
});

function renderVoiceRoomList(ul, r, roomData) {
    const entries = Object.values(roomData || {}).sort((a, b) => (a.username || '').localeCompare(b.username || ''));
    // Yalnızca mic/deaf değiştiyse listeyi yeniden çizme, ikonları yerinde güncelle
    const sig = (amIAdmin ? 'A' : 'U') + '|' + (currentVoiceRoom === r ? 'in' : 'out') + '|' + myUserId + '|' +
        entries.map(e => [e.userId, e.username || '', e.avatar ? e.avatar.length : 0, e.isSharingScreen ? 1 : 0, e.reconnecting ? 1 : 0].join(':')).join(',');
    if (ul.dataset.sig === sig) {
        for (const e of entries) {
            const li = ul.querySelector('li[data-peer-id="' + CSS.escape(e.userId) + '"]');
            if (!li) continue;
            const mi = li.querySelector('.mic-state');
            const di = li.querySelector('.deaf-state');
            if (mi) mi.classList.toggle('strikethrough-icon', e.mic === false);
            if (di) di.classList.toggle('strikethrough-icon', e.deaf === false);
        }
        return;
    }
    const openVolumes = new Set();
    ul.querySelectorAll('li[data-peer-id]').forEach(old => {
        const v = old.querySelector('.voice-volume-control');
        if (v && v.style.display === 'block') openVolumes.add(old.dataset.peerId);
    });
    ul.innerHTML = '';
    ul.dataset.sig = sig;

    for (const e of entries) {
        const id = e.userId;
        const isMe = id === myUserId;
        const li = document.createElement('li');
        li.className = 'voice-user' + (e.reconnecting ? ' reconnecting' : '');
        li.dataset.peerId = id;
        if (e.reconnecting) li.title = 'Yeniden bağlanıyor…';

        const mainDiv = document.createElement('div');
        mainDiv.className = 'voice-user-info';

        const circle = document.createElement('div');
        circle.className = 'voice-avatar';
        circle.id = 'voice-user-avatar-' + id;
        if (e.avatar) {
            circle.style.backgroundImage = `url("${e.avatar.replace(/"/g, '%22')}")`;
            circle.style.backgroundSize = 'cover';
        } else {
            circle.textContent = (e.username || '?').charAt(0).toUpperCase();
        }

        const nameSpan = document.createElement('span');
        nameSpan.textContent = e.username || (isMe ? myUsername : 'Kullanıcı');
        nameSpan.style.flexGrow = '1';
        nameSpan.style.fontWeight = '500';
        if (isMe) nameSpan.style.color = '#fff';

        const statesContainer = document.createElement('div');
        statesContainer.className = 'voice-user-states';

        const mIcon = document.createElement('div');
        mIcon.className = (e.mic === false) ? 'state-icon mic-state strikethrough-icon' : 'state-icon mic-state';
        mIcon.innerHTML = micSVG;
        statesContainer.appendChild(mIcon);

        const dIcon = document.createElement('div');
        dIcon.className = (e.deaf === false) ? 'state-icon deaf-state strikethrough-icon' : 'state-icon deaf-state';
        dIcon.innerHTML = headSVG;
        statesContainer.appendChild(dIcon);

        if (amIAdmin && !isMe) {
            const kickVoiceBtn = document.createElement('button');
            kickVoiceBtn.className = 'kick-voice-btn';
            kickVoiceBtn.title = "Sesten At";
            kickVoiceBtn.textContent = '×';
            kickVoiceBtn.onclick = (ev) => {
                ev.stopPropagation();
                showCustomConfirm("Sesten At", `${e.username || "Kullanıcı"} adlı kişiyi sesten atmak istediğine emin misin?`, true, () => {
                    socket.emit('kick-from-voice', id);
                });
            };
            statesContainer.appendChild(kickVoiceBtn);
        }

        if (e.isSharingScreen) {
            const liveBtn = document.createElement('button');
            liveBtn.className = 'voice-live-badge';
            liveBtn.textContent = 'YAYIN';
            liveBtn.title = isMe ? 'Yayınını önizle' : 'Yayını izle';
            liveBtn.onclick = (ev) => {
                ev.stopPropagation();
                if (currentVoiceRoom !== r) {
                    showCustomAlert('Yayın', 'Yayını izlemek için önce bu ses kanalına katıl.');
                    return;
                }
                if (typeof openStreamStage === 'function') openStreamStage(id, e.username || 'Kullanıcı');
            };
            statesContainer.appendChild(liveBtn);
        }

        mainDiv.appendChild(circle); mainDiv.appendChild(nameSpan); mainDiv.appendChild(statesContainer);
        li.appendChild(mainDiv);

        if (!isMe && currentVoiceRoom === r) {
            const volDiv = document.createElement('div');
            volDiv.className = 'voice-volume-control';
            volDiv.style.display = openVolumes.has(id) ? 'block' : 'none';

            const head = document.createElement('div');
            head.className = 'voice-volume-head';
            const lbl = document.createElement('span');
            lbl.textContent = '🔉 Kullanıcı sesi';
            const num = document.createElement('input');
            num.type = 'number'; num.min = 0; num.max = 100; num.step = 1;
            num.className = 'voice-volume-number';
            num.setAttribute('aria-label', 'Kullanıcı sesi (0-100)');
            head.append(lbl, num);

            const range = document.createElement('input');
            range.type = 'range'; range.min = 0; range.max = 100; range.step = 1;
            range.title = '50 = normal. Çift tıkla: normale dön';
            range.setAttribute('aria-label', 'Kullanıcı sesi');

            const setLevel = (value) => {
                userVolumeLevels[id] = voiceVolume.clampLevel(value);
                saveUserVolumes();
                voiceMixer.sync(id);
                range.value = userVolumeLevels[id];
            };
            range.value = num.value = savedPeerLevel(id);
            range.oninput = () => { setLevel(range.value); num.value = range.value; };
            range.ondblclick = () => { setLevel(voiceVolume.NORMAL); num.value = range.value; };
            // Yazarken kutu boş kalabilsin; geçersiz değer kutudan çıkınca düzelir
            num.oninput = () => { if (num.value !== '') setLevel(num.value); };
            num.onchange = () => { num.value = savedPeerLevel(id); };
            num.onkeydown = (ev) => { if (ev.key === 'Enter') num.blur(); };
            volDiv.append(head, range); li.appendChild(volDiv);
            mainDiv.onclick = () => { volDiv.style.display = (volDiv.style.display === 'none') ? 'block' : 'none'; };
        }
        ul.appendChild(li);
    }
}

// -----------------------------------------
// Uzak sesler
// -----------------------------------------
const USER_LEVELS_KEY = 'loncaUserLevels';
try {
    const saved = localStorage.getItem(USER_LEVELS_KEY);
    if (saved) {
        Object.assign(userVolumeLevels, JSON.parse(saved));
    } else {
        // Eski 0-1 arası kayıtları yeni ölçeğe çevir
        for (const [id, gain] of Object.entries(JSON.parse(localStorage.getItem('loncaUserVolumes') || '{}'))) {
            userVolumeLevels[id] = voiceVolume.gainToLevel(gain);
        }
    }
} catch (e) {}
function saveUserVolumes() {
    try { localStorage.setItem(USER_LEVELS_KEY, JSON.stringify(userVolumeLevels)); } catch (e) {}
}
function savedPeerLevel(userId) {
    return userVolumeLevels[userId] !== undefined ? voiceVolume.clampLevel(userVolumeLevels[userId]) : voiceVolume.NORMAL;
}

const voiceMixer = voiceVolume.createMixer({
    getContext: () => { initAudioContext(); return audioContext; },
    getState: (userId) => ({ level: savedPeerLevel(userId), deafened: isDeafened })
});

function playRemoteAudio(stream, userId) {
    if (!stream) return;
    let ad = document.getElementById('audio-' + userId);
    if (!ad) {
        ad = document.createElement('audio');
        ad.id = 'audio-' + userId;
        ad.autoplay = true;
        ad.playsInline = true;
        audioContainer.appendChild(ad);
    }
    if (ad.srcObject !== stream) {
        ad.srcObject = stream;
        voiceMixer.attach(userId, stream, ad);
        stopMonitor(userId);
        monitorSpeech(stream, userId);
    }
    const p = ad.play();
    if (p !== undefined) {
        p.catch(err => {
            console.warn(`[Ses] Otomatik oynatma engellendi (${userId}):`, err && err.message);
            showAudioAutoplayBanner();
        });
    }
}

function removeRemoteAudio(userId) {
    voiceMixer.detach(userId);
    const ad = document.getElementById('audio-' + userId);
    if (ad) {
        try { ad.pause(); ad.srcObject = null; } catch (e) {}
        ad.remove();
    }
}

// Sekmeye dönünce duraklamış sesleri yeniden başlat
function resumeVoicePlayback() {
    if (audioContext && audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    audioContainer.querySelectorAll('audio').forEach(ad => { if (ad.paused) ad.play().catch(() => {}); });
}
window.addEventListener('focus', resumeVoicePlayback);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') resumeVoicePlayback(); });

// -----------------------------------------
// Giriş / çıkış ses efektleri (Web Audio ile önceden çözülmüş, sessiz başlangıcı kırpılmış)
// -----------------------------------------
const voiceSounds = (() => {
    const files = { join: '/sounds/voice-join.wav', leave: '/sounds/voice-leave.wav' };
    const volumes = { join: 0.55, leave: 0.5 };
    const buffers = {};
    const loading = {};
    const lastPlayed = {};

    function trimSilence(ctx, buf) {
        const threshold = 0.01;
        let start = buf.length;
        for (let c = 0; c < buf.numberOfChannels; c++) {
            const data = buf.getChannelData(c);
            for (let i = 0; i < data.length; i++) {
                if (Math.abs(data[i]) > threshold) { if (i < start) start = i; break; }
            }
        }
        if (start >= buf.length || start < buf.sampleRate * 0.02) return buf;
        start = Math.max(0, start - Math.floor(buf.sampleRate * 0.01));
        const out = ctx.createBuffer(buf.numberOfChannels, buf.length - start, buf.sampleRate);
        for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(start), c);
        return out;
    }

    function load(name) {
        if (buffers[name] || loading[name] || !audioContext) return loading[name];
        loading[name] = fetch(files[name])
            .then(r => r.arrayBuffer())
            .then(ab => audioContext.decodeAudioData(ab))
            .then(buf => { buffers[name] = trimSilence(audioContext, buf); })
            .catch(err => { console.warn('[Ses efekti] yüklenemedi:', name, err && err.message); })
            .finally(() => { delete loading[name]; });
        return loading[name];
    }

    function preload() {
        initAudioContext();
        load('join');
        load('leave');
    }

    async function play(name) {
        if (isDeafened) return;
        const now = Date.now();
        if (lastPlayed[name] && now - lastPlayed[name] < 250) return;
        lastPlayed[name] = now;
        initAudioContext();
        if (!audioContext) return;
        try { if (audioContext.state === 'suspended') await audioContext.resume(); } catch (e) {}
        if (!buffers[name]) await load(name);
        const buf = buffers[name];
        if (!buf) { synthesizeChime(name === 'join'); return; }
        const src = audioContext.createBufferSource();
        const gain = audioContext.createGain();
        gain.gain.value = volumes[name];
        src.buffer = buf;
        src.connect(gain).connect(audioContext.destination);
        src.start();
    }

    return { preload, play };
})();
window.voiceSounds = voiceSounds;

function synthesizeChime(isJoin) {
    try {
        initAudioContext();
        if (!audioContext) return;
        const t = audioContext.currentTime;
        const f1 = isJoin ? 493.88 : 659.25;
        const f2 = isJoin ? 659.25 : 493.88;
        playChimeTone(audioContext, f1, t, 0.12, 0.28, 0.35);
        playChimeTone(audioContext, f2, t + 0.105, 0.35, 0.40, 0.40);
    } catch (e) {}
}

function playChimeTone(ac, freq, startTime, duration, decayTime, gainVal) {
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, startTime);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(gainVal, startTime + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration + decayTime);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + decayTime + 0.05);
}

// İlk kullanıcı etkileşiminde efektleri önceden yükle
['pointerdown', 'keydown'].forEach(ev => window.addEventListener(ev, () => voiceSounds.preload(), { once: true, passive: true }));

// -----------------------------------------
// Konuşma algılama (konuşan kişinin halkası)
// -----------------------------------------
function initAudioContext() {
    if (!audioContext) {
        try {
            audioContext = new (window.AudioContext || window.webkitAudioContext)();
        } catch (e) { return; }
        checkSpeechLooped();
    }
    if (audioContext && audioContext.state === 'suspended') audioContext.resume().catch(() => {});
}

function monitorSpeech(stream, id) {
    if (!stream || !stream.getAudioTracks().length) return;
    initAudioContext();
    if (!audioContext) return;
    try {
        const source = audioContext.createMediaStreamSource(stream);
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        analysers[id] = { analyser, source, data: new Uint8Array(analyser.frequencyBinCount) };
    } catch (e) { }
}

function stopMonitor(id) {
    const a = analysers[id];
    if (!a) return;
    try { a.source.disconnect(); } catch (e) {}
    delete analysers[id];
}

let lastSpeechCheck = 0;
function checkSpeechLooped(ts) {
    requestAnimationFrame(checkSpeechLooped);
    if (!audioContext || (ts && ts - lastSpeechCheck < 66)) return; // ~15 fps yeterli
    lastSpeechCheck = ts || 0;
    const myMicOn = currentHardwareState().mic;
    for (const id in analysers) {
        const { analyser, data } = analysers[id];
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        let average = sum / data.length;
        if (id === myUserId && !myMicOn) average = 0;
        const speaking = average > 10;

        if (id === myUserId) {
            const myAv = document.getElementById('my-avatar');
            if (myAv) myAv.classList.toggle('speaking', speaking);
        }
        const circle = document.getElementById('voice-user-avatar-' + id);
        if (circle) circle.classList.toggle('speaking', speaking);
        const callCard = document.getElementById(id === 'local' ? 'wrapper-local' : 'wrapper-' + id);
        if (callCard) callCard.classList.toggle('speaking', speaking);
    }
}
// -----------------------------------------
// VİDEO MODAL
// -----------------------------------------
function openVideoModal() { 
    document.getElementById('video-modal').style.display = 'flex'; 
}

let isCallMicMuted = false;
let isCallCameraOn = false;
let isCallScreenSharing = false;
let callScreenStream = null;

async function obtainLocalStream() {
    if (!localVideoStream) {
        localVideoStream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
            audio: VOICE_AUDIO_CONSTRAINTS
        });
        localVideoStream.getVideoTracks().forEach(t => t.enabled = false);
        isCallCameraOn = false;
        isCallMicMuted = false;
        localVideoStream.getAudioTracks().forEach(t => t.enabled = true);
    }
    return localVideoStream;
}

function toggleCallMic() {
    if (!localVideoStream) return;
    const audioTrack = localVideoStream.getAudioTracks()[0];
    if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        isCallMicMuted = !audioTrack.enabled;
        const btn = document.getElementById('call-toggle-mic');
        if (btn) {
            btn.classList.toggle('active', isCallMicMuted);
            btn.title = isCallMicMuted ? "Mikrofonu Aç" : "Mikrofonu Kapat";
            btn.innerHTML = isCallMicMuted 
                ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="#ed4245"><path d="M19 10h-1.7c0 .72-.1 1.41-.27 2.07l1.24 1.24c.45-.98.73-2.07.73-3.31zM12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm-7-3h2c0 2.76 2.24 5 5 5 .51 0 1-.09 1.46-.24l1.49 1.49C13.97 17.74 13.01 18 12 18c-3.39 0-6-2.61-6-6H5v-1zm14.28 11.22l-1.42-1.42L5.22 8.16 3.8 6.74 2.38 8.16l2.36 2.36C4.27 11.13 4 11.83 4 12.58h2c0-.58.12-1.12.33-1.63L13 17.58V21h2v-3.08c1.32-.19 2.5-.8 3.48-1.66l2.38 2.38 1.42-1.42z"/></svg>`
                : `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z"/><path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/></svg>`;
        }
    }
}

function toggleCallCamera() {
    if (!localVideoStream) return;
    const videoTrack = localVideoStream.getVideoTracks()[0];
    if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        isCallCameraOn = videoTrack.enabled;
        
        const localAvatarView = document.getElementById('avatar-view-local');
        if (localAvatarView) {
            localAvatarView.style.display = isCallCameraOn ? 'none' : 'flex';
        }
        
        const btn = document.getElementById('call-toggle-camera');
        if (btn) {
            btn.classList.toggle('active', isCallCameraOn);
            btn.title = isCallCameraOn ? "Kamerayı Kapat" : "Kamerayı Aç";
        }
        
        if (privateCall) {
            socket.emit('call-signal', {
                targetPeerId: privateCall.peer,
                type: 'camera-state',
                enabled: isCallCameraOn
            });
        }
    }
}

async function toggleCallScreen() {
    const localVideo = document.getElementById('wrapper-local')?.querySelector('video');
    if (!privateCall || !localVideoStream) return;
    
    const rtcPeerConnection = privateCall.peerConnection;
    if (!rtcPeerConnection) return;
    const senders = rtcPeerConnection.getSenders();
    const sender = senders.find(s => s.track && s.track.kind === 'video');
    
    if (!isCallScreenSharing) {
        try {
            callScreenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
            isCallScreenSharing = true;
            
            document.getElementById('call-toggle-screen').classList.add('active');
            
            const screenTrack = callScreenStream.getVideoTracks()[0];
            if (sender && screenTrack) {
                sender.replaceTrack(screenTrack);
            }
            if (localVideo) {
                localVideo.srcObject = callScreenStream;
            }
            
            const localAvatarView = document.getElementById('avatar-view-local');
            if (localAvatarView) localAvatarView.style.display = 'none';
            
            socket.emit('call-signal', {
                targetPeerId: privateCall.peer,
                type: 'camera-state',
                enabled: true
            });
            
            screenTrack.onended = () => {
                stopCallScreenSharing();
            };
        } catch (err) {
            console.error("Screen share error in call:", err);
        }
    } else {
        stopCallScreenSharing();
    }
}

function stopCallScreenSharing() {
    if (!isCallScreenSharing) return;
    isCallScreenSharing = false;
    
    if (callScreenStream) {
        callScreenStream.getTracks().forEach(t => t.stop());
        callScreenStream = null;
    }
    
    document.getElementById('call-toggle-screen').classList.remove('active');
    
    const localVideo = document.getElementById('wrapper-local')?.querySelector('video');
    const rtcPeerConnection = privateCall?.peerConnection;
    if (rtcPeerConnection) {
        const senders = rtcPeerConnection.getSenders();
        const sender = senders.find(s => s.track && s.track.kind === 'video');
        const cameraTrack = localVideoStream.getVideoTracks()[0];
        if (sender && cameraTrack) {
            sender.replaceTrack(cameraTrack);
        }
    }
    
    if (localVideo) {
        localVideo.srcObject = localVideoStream;
    }
    
    const localAvatarView = document.getElementById('avatar-view-local');
    if (localAvatarView) {
        localAvatarView.style.display = isCallCameraOn ? 'none' : 'flex';
    }
    
    if (privateCall) {
        socket.emit('call-signal', {
            targetPeerId: privateCall.peer,
            type: 'camera-state',
            enabled: isCallCameraOn
        });
    }
}

function endPrivateCall() {
    stopCallScreenSharing();
    if (privateCall) { 
        stopMonitor(privateCall.peer);
        privateCall.close(); 
        privateCall = null; 
    }
    stopMonitor('local');
    if (localVideoStream) { 
        localVideoStream.getTracks().forEach(t => t.stop()); 
        localVideoStream = null; 
    }
    
    document.getElementById('video-grid').innerHTML = ''; 
    document.getElementById('video-modal').style.display = 'none';
    isCallMicMuted = false;
    isCallCameraOn = false;
    
    const cameraBtn = document.getElementById('call-toggle-camera');
    const micBtn = document.getElementById('call-toggle-mic');
    const screenBtn = document.getElementById('call-toggle-screen');
    if (cameraBtn) cameraBtn.classList.remove('active');
    if (micBtn) micBtn.classList.remove('active');
    if (screenBtn) screenBtn.classList.remove('active');
}

document.getElementById('hangup-btn').addEventListener('click', endPrivateCall);

const callToggleMicBtn = document.getElementById('call-toggle-mic');
if (callToggleMicBtn) callToggleMicBtn.addEventListener('click', toggleCallMic);

const callToggleCameraBtn = document.getElementById('call-toggle-camera');
if (callToggleCameraBtn) callToggleCameraBtn.addEventListener('click', toggleCallCamera);

const callToggleScreenBtn = document.getElementById('call-toggle-screen');
if (callToggleScreenBtn) callToggleScreenBtn.addEventListener('click', toggleCallScreen);

function addVideoStream(stream, peerId, username) {
    if (document.getElementById(`wrapper-${peerId}`)) return;
    
    const card = document.createElement('div');
    card.id = `wrapper-${peerId}`;
    card.className = 'call-participant-card';
    
    const v = document.createElement('video');
    v.srcObject = stream;
    v.autoplay = true;
    v.playsInline = true;
    if (peerId === 'local') {
        v.muted = true;
        v.style.transform = 'scaleX(-1)';
    }
    
    const avatarView = document.createElement('div');
    avatarView.id = `avatar-view-${peerId}`;
    avatarView.className = 'call-participant-avatar-view';
    
    const avatarCircle = document.createElement('div');
    avatarCircle.className = 'call-participant-avatar-circle';
    
    let userAvatarUrl = '';
    if (peerId === 'local') {
        userAvatarUrl = myAvatar;
    } else {
        const userId = Object.keys(allUsersList).find(uid => allUsersList[uid].peerId === peerId);
        if (userId && allUsersList[userId]) {
            userAvatarUrl = allUsersList[userId].avatar || '';
        }
    }
    
    if (userAvatarUrl) {
        avatarCircle.style.backgroundImage = `url(${userAvatarUrl})`;
    } else {
        avatarCircle.textContent = username.charAt(0).toUpperCase();
    }
    
    const nameLabel = document.createElement('div');
    nameLabel.className = 'call-participant-name-tag';
    nameLabel.textContent = username;
    
    avatarView.appendChild(avatarCircle);
    avatarView.appendChild(nameLabel);
    
    const absLabel = document.createElement('div');
    absLabel.className = 'call-participant-name-tag-absolute';
    absLabel.textContent = username;
    
    // Zoom button
    const zoomBtn = document.createElement('button');
    zoomBtn.className = 'call-participant-zoom-btn';
    zoomBtn.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <path d="M19 12h-2v3h-3v2h5v-5zM7 10h2V7h3V5H5v5zm12-5h-5v2h3v3h2V5zM7 14H5v5h5v-2H7v-3z"/>
        </svg>
    `;
    zoomBtn.title = "Büyüt / Küçült";
    zoomBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        card.classList.toggle('focused');
        const isFocused = card.classList.contains('focused');
        zoomBtn.innerHTML = isFocused ? `
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/>
            </svg>
        ` : `
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M19 12h-2v3h-3v2h5v-5zM7 10h2V7h3V5H5v5zm12-5h-5v2h3v3h2V5zM7 14H5v5h5v-2H7v-3z"/>
            </svg>
        `;
    });
    
    card.appendChild(v);
    card.appendChild(avatarView);
    card.appendChild(absLabel);
    card.appendChild(zoomBtn);
    
    document.getElementById('video-grid').appendChild(card);
    
    const videoTrack = stream.getVideoTracks()[0];
    const isVideoEnabled = videoTrack && videoTrack.enabled;
    avatarView.style.display = isVideoEnabled ? 'none' : 'flex';
}

// -----------------------------------------
// ADMİN VE DİNAMİK KANAL OYATICILARI
// -----------------------------------------
const textChannelsList = document.getElementById('text-channels-list');
const voiceChannelsList = document.getElementById('voice-channels-list');
const addTextBtn = document.getElementById('add-text-channel-btn');
const addVoiceBtn = document.getElementById('add-voice-channel-btn');

socket.on('admin-status', (isAdmin) => {
    amIAdmin = isAdmin;
    if (addTextBtn) addTextBtn.style.display = isAdmin ? 'block' : 'none';
    if (addVoiceBtn) addVoiceBtn.style.display = isAdmin ? 'block' : 'none';
});

socket.on('channels-list', ({ text, voice }) => {
    // Eğer kullanıcı bir sunucu içindeyse sunucu kanallarının ezilmesini engelle
    if (activeServerId && activeServerId !== 'home') {
        const currentServer = joinedServers.find(s => s.id === activeServerId);
        if (currentServer) {
            renderServerChannels(currentServer);
            return;
        }
    }
    // Render text channels
    if (textChannelsList) {
        textChannelsList.innerHTML = '';
        text.forEach(ch => {
            const li = document.createElement('li');
            li.className = `channel text-channel ${ch === currentTextRoom ? 'active' : ''}`;
            li.setAttribute('data-room', ch);
            
            let deleteBtn = '';
            if (amIAdmin && ch !== 'genel') {
                deleteBtn = `<button class="delete-channel-btn" onclick="event.stopPropagation(); deleteChannel('${ch}', 'text')" title="Kanalı Sil">×</button>`;
            }
            
            const unread = channelUnread[roomName] || 0;
            if (unread > 0) li.classList.add('has-unread');
            li.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; width:100%;">
                    <div style="display:flex; align-items:center;">
                        <svg width="20" height="24" viewBox="0 0 24 24" fill="currentColor" style="margin-right: 6px;"><path d="M16 4h-2l-1 5h-5l1-5h-2l-1 5h-4v2h3.5l-1 5h-3.5v2h3.5l-1 5h2l1-5h5l-1 5h2l1-5h4v-2h-3.5l1-5h3.5v-2h-3.5l1-5zm-3 12h-5l1-5h5l-1 5z"/></svg>
                        <span class="channel-name">${ch}</span>
                        ${unread > 0 ? `<span class="channel-unread-badge">${unread > 99 ? '99+' : unread}</span>` : ''}
                    </div>
                    ${deleteBtn}
                </div>
            `;
            
            li.addEventListener('click', () => {
                if (ch !== currentTextRoom) {
                    document.querySelectorAll('.text-channel').forEach(c => c.classList.remove('active'));
                    li.classList.add('active');
                    currentTextRoom = ch;
                    document.getElementById('current-room-name').textContent = `# ${ch}`;
                    joinTextRoom(currentTextRoom);
                }
            });
            textChannelsList.appendChild(li);
        });
    }

    // Render voice channels
    if (voiceChannelsList) {
        voiceChannelsList.innerHTML = '';
        voice.forEach(ch => {
            const li = document.createElement('li');
            li.className = `channel voice-channel ${ch === currentVoiceRoom ? 'active' : ''}`;
            li.setAttribute('data-room', ch);
            
            let deleteBtn = '';
            if (amIAdmin) {
                deleteBtn = `<button class="delete-channel-btn" onclick="event.stopPropagation(); deleteChannel('${ch}', 'voice')" title="Kanalı Sil">×</button>`;
            }

            li.innerHTML = `
                 <div class="voice-channel-header" style="display:flex; justify-content:space-between; align-items:center; width:100%;">
                     <div style="display:flex; align-items:center;">
                         <svg width="20" height="24" viewBox="0 0 24 24" fill="currentColor" style="margin-right: 6px; flex-shrink: 0;"><path d="M14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/><path d="M3 9v6h4l5 5V4L7 9H3z"/></svg>
                         <span>${ch}</span>
                     </div>
                     ${deleteBtn}
                 </div>
                 <ul class="voice-users" id="voice-users-${ch}"></ul>
            `;
            
            const header = li.querySelector('.voice-channel-header');
            header.addEventListener('click', () => {
                if (ch !== currentVoiceRoom) connectVoiceRoom(ch);
            });
            
            voiceChannelsList.appendChild(li);
        });
    }
    
    socket.emit('get-voice-state');
});

window.deleteChannel = function(name, type) {
    showCustomConfirm("Kanalı Sil", `"${name}" kanalını silmek istediğinize emin misiniz?`, true, () => {
        socket.emit('delete-channel', { serverId: activeServerId, name, type });
    });
};

window.deleteMessage = function(msgId) {
    showCustomConfirm("Mesajı Sil", "Bu mesajı silmek istediğinize emin misiniz?", true, () => {
        socket.emit('delete-message', msgId);
    });
};

if (addTextBtn) {
    addTextBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showCustomPrompt("Yeni Metin Kanalı", "Kanal adını girin...", (name) => {
            if (name) {
                const formatted = name.trim().toLowerCase().replace(/\s+/g, '-');
                if (formatted) {
                    socket.emit('create-channel', { serverId: activeServerId, name: formatted, type: 'text' });
                }
            }
        });
    });
}

if (addVoiceBtn) {
    addVoiceBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showCustomPrompt("Yeni Ses Kanalı", "Kanal adını girin...", (name) => {
            if (name) {
                const formatted = name.trim();
                if (formatted) {
                    socket.emit('create-channel', { serverId: activeServerId, name: formatted, type: 'voice' });
                }
            }
        });
    });
}

socket.on('message-deleted', (msgId) => {
    const msgEl = document.querySelector(`.message[data-id="${msgId}"]`);
    if (msgEl) {
        msgEl.remove();
    }
    activeRoomMessages = activeRoomMessages.filter(m => m.id !== msgId);
    updatePinnedMessagesBanner();
});

socket.on('kicked-from-server', () => {
    localStorage.setItem('kickedFromServerAlert', 'true');
    clearSession();
    location.reload();
});

socket.on('call-signal', ({ fromPeerId, type, enabled }) => {
    if (type === 'camera-state') {
        const remoteAvatarView = document.getElementById(`avatar-view-${fromPeerId}`);
        if (remoteAvatarView) {
            remoteAvatarView.style.display = enabled ? 'none' : 'flex';
        }
    }
});

socket.on('message-pinned-status', (msgId, isPinned) => {
    const msg = activeRoomMessages.find(m => m.id === msgId);
    if (msg) {
        msg.pinned = isPinned;
    }
    const msgEl = document.querySelector(`.message[data-id="${msgId}"]`);
    if (msgEl) {
        msgEl.classList.toggle('pinned', isPinned);
    }
    updatePinnedMessagesBanner();
});

socket.on('messages-bulk-deleted', (msgIds) => {
    msgIds.forEach(id => {
        const msgEl = document.querySelector(`.message[data-id="${id}"]`);
        if (msgEl) msgEl.remove();
    });
    activeRoomMessages = activeRoomMessages.filter(m => !msgIds.includes(m.id));
    updatePinnedMessagesBanner();
    if (isSelectionMode) {
        cancelSelectionMode();
    }
});

// Selection Action Bar Event Listeners
document.getElementById('select-all-btn').addEventListener('click', () => {
    activeRoomMessages.forEach(msg => {
        if (msg.isSystem) return;
        selectedMessageIds.add(msg.id);
        const msgEl = document.querySelector(`.message[data-id="${msg.id}"]`);
        if (msgEl) {
            msgEl.classList.add('selected');
            const cb = msgEl.querySelector('.message-checkbox');
            if (cb) cb.checked = true;
        }
    });
    updateSelectionBarUI();
});

document.getElementById('bulk-delete-btn').addEventListener('click', () => {
    if (selectedMessageIds.size === 0) return;
    showCustomConfirm("Seçilenleri Sil", `Seçilen ${selectedMessageIds.size} mesajı silmek istediğinize emin misiniz?`, true, () => {
        const idsArray = Array.from(selectedMessageIds);
        socket.emit('bulk-delete-messages', idsArray);
    });
});

document.getElementById('cancel-selection-btn').addEventListener('click', () => {
    cancelSelectionMode();
});

// Pinned List Modal Event Listeners
document.getElementById('view-pins-btn').addEventListener('click', () => {
    const listEl = document.getElementById('pinned-messages-list');
    listEl.innerHTML = '';
    
    const pinnedMsgs = activeRoomMessages.filter(m => !!m.pinned);
    
    if (pinnedMsgs.length === 0) {
        listEl.innerHTML = '<div style="color: #949ba4; text-align: center; padding: 20px;">Sabitlenmiş mesaj bulunmuyor.</div>';
    } else {
        pinnedMsgs.forEach(msg => {
            const div = document.createElement('div');
            div.style.backgroundColor = '#2b2d31';
            div.style.padding = '10px 14px';
            div.style.borderRadius = '4px';
            div.style.display = 'flex';
            div.style.justifyContent = 'space-between';
            div.style.alignItems = 'center';
            div.style.border = '1px solid rgba(255, 255, 255, 0.05)';
            
            const infoDiv = document.createElement('div');
            const senderEl = document.createElement('strong');
            senderEl.style.color = '#fff';
            senderEl.textContent = (msg.sender || '') + ': ';
            const textEl = document.createElement('span');
            textEl.style.color = '#dbdee1';
            textEl.textContent = msg.text || '';
            infoDiv.appendChild(senderEl);
            infoDiv.appendChild(textEl);
            if (msg.image) {
                const img = document.createElement('img');
                img.src = msg.image;
                img.style.cssText = 'max-width:120px; max-height:80px; border-radius:4px; margin-top:4px; cursor:pointer; display:block;';
                img.onclick = () => openImageLightbox(msg.image);
                infoDiv.appendChild(img);
            }
            div.appendChild(infoDiv);
            
            const unpinBtn = document.createElement('button');
            unpinBtn.style.background = 'transparent';
            unpinBtn.style.border = 'none';
            unpinBtn.style.color = '#ed4245';
            unpinBtn.style.cursor = 'pointer';
            unpinBtn.style.fontWeight = 'bold';
            unpinBtn.textContent = 'İğneyi Kaldır';
            unpinBtn.onclick = () => {
                socket.emit('pin-message', msg.id);
                div.remove();
                if (listEl.children.length === 0) {
                    listEl.innerHTML = '<div style="color: #949ba4; text-align: center; padding: 20px;">Sabitlenmiş mesaj bulunmuyor.</div>';
                }
            };
            div.appendChild(unpinBtn);
            listEl.appendChild(div);
        });
    }
    
    document.getElementById('pinned-messages-modal').style.display = 'flex';
});

document.getElementById('close-pins-modal-btn').addEventListener('click', () => {
    document.getElementById('pinned-messages-modal').style.display = 'none';
});

// Ekran yayınını durdur (yalnızca biz yayın yapıyorsak)
function stopScreenSharing() {
    const wasSharing = !!localScreenStream;
    if (window.voice) voice.stopScreen();
    if (localScreenStream) {
        localScreenStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
        localScreenStream = null;
    }
    const modal = document.getElementById('screen-watch-modal');
    if (modal && modal.style.display === 'flex' && modal.dataset.watchingPeerId === myUserId) {
        closeScreenWatchModal();
    }
    if (typeof clearStreamStageIfPeer === 'function') clearStreamStageIfPeer(myUserId);
    if (wasSharing) socket.emit('stop-screen-share');
    const bBtn = document.getElementById('bottom-share-screen');
    if (bBtn) bBtn.classList.remove('strikethrough-icon');
}

function watchScreenShare(peerId, username) {
    if (typeof openStreamStage === 'function') {
        openStreamStage(peerId, username || 'Kullanıcı');
        return;
    }
}

function closeScreenWatchModal() {
    const modal = document.getElementById('screen-watch-modal');
    const video = document.getElementById('screen-watch-video');
    video.srcObject = null;
    modal.style.display = 'none';
    delete modal.dataset.watchingPeerId;
}

// Bind close & overlay controls buttons
const screenWatchCloseBtn = document.getElementById('screen-watch-close-btn');
if (screenWatchCloseBtn) {
    screenWatchCloseBtn.addEventListener('click', closeScreenWatchModal);
}

const screenWatchStopBtn = document.getElementById('screen-watch-stop-btn');
if (screenWatchStopBtn) {
    screenWatchStopBtn.addEventListener('click', closeScreenWatchModal);
}

const screenWatchFullscreenBtn = document.getElementById('screen-watch-fullscreen-btn');
if (screenWatchFullscreenBtn) {
    screenWatchFullscreenBtn.addEventListener('click', () => {
        const wrapper = document.getElementById('screen-watch-wrapper');
        if (wrapper) {
            if (!document.fullscreenElement && !document.webkitFullscreenElement) {
                if (wrapper.requestFullscreen) {
                    wrapper.requestFullscreen();
                } else if (wrapper.webkitRequestFullscreen) {
                    wrapper.webkitRequestFullscreen();
                } else if (wrapper.msRequestFullscreen) {
                    wrapper.msRequestFullscreen();
                }
            } else {
                if (document.exitFullscreen) {
                    document.exitFullscreen();
                } else if (document.webkitExitFullscreen) {
                    document.webkitExitFullscreen();
                }
            }
        }
    });
}

const screenWatchPipBtn = document.getElementById('screen-watch-pip-btn');
if (screenWatchPipBtn) {
    screenWatchPipBtn.addEventListener('click', async () => {
        const video = document.getElementById('screen-watch-video');
        if (video && document.pictureInPictureEnabled) {
            try {
                if (document.pictureInPictureElement) {
                    await document.exitPictureInPicture();
                } else {
                    await video.requestPictureInPicture();
                }
            } catch (err) {
                console.error("PiP hatası:", err);
            }
        }
    });
}

// Bind start/cancel settings buttons
const bottomShareScreenBtn = document.getElementById('bottom-share-screen');
const screenShareSettingsModal = document.getElementById('screen-share-settings-modal');
const screenShareCancelBtn = document.getElementById('screen-share-cancel-btn');
const screenShareStartBtn = document.getElementById('screen-share-start-btn');

if (bottomShareScreenBtn) {
    bottomShareScreenBtn.addEventListener('click', () => {
        if (!currentVoiceRoom) {
            showCustomAlert("Hata", "Ekran paylaşımı başlatmak için bir sesli kanala katılmalısınız.");
            return;
        }
        if (localScreenStream) {
            stopScreenSharing();
        } else {
            screenShareSettingsModal.style.display = 'flex';
        }
    });
}

if (screenShareCancelBtn) {
    screenShareCancelBtn.addEventListener('click', () => {
        screenShareSettingsModal.style.display = 'none';
    });
}

const sharePresetEl = document.getElementById('share-preset');
if (sharePresetEl) {
    sharePresetEl.addEventListener('change', () => {
        const preset = sharePresetEl.value;
        const resEl = document.getElementById('share-resolution');
        const fpsEl = document.getElementById('share-fps');
        if (preset === 'meeting') { resEl.value = '720'; fpsEl.value = '30'; }
        else if (preset === 'game') { resEl.value = '1080'; fpsEl.value = '60'; }
        else if (preset === 'weak') { resEl.value = '480'; fpsEl.value = '24'; }
    });
}

if (screenShareStartBtn) {
    screenShareStartBtn.addEventListener('click', async () => {
        screenShareSettingsModal.style.display = 'none';
        
        const resolution = document.getElementById('share-resolution').value;
        const fps = document.getElementById('share-fps').value;
        
        let width, height;
        if (resolution === "360") { width = 640; height = 360; }
        else if (resolution === "480") { width = 854; height = 480; }
        else if (resolution === "720") { width = 1280; height = 720; }
        else { width = 1920; height = 1080; }
        
        const fpsNum = parseInt(fps, 10) || 30;
        const constraints = {
            video: {
                width: { ideal: width, max: width },
                height: { ideal: height, max: height },
                frameRate: { ideal: fpsNum, max: fpsNum }
            },
            // Sekme / sistem sesi (tarayıcı destekliyorsa); kendi sesimiz yankı yapmasın
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
            systemAudio: 'include',
            selfBrowserSurface: 'exclude',
            surfaceSwitching: 'include'
        };

        // Çözünürlük ve kare hızına göre bit hızı (izleyen başına)
        const BITRATES = { 360: 600000, 480: 1000000, 720: 2500000, 1080: 4500000 };
        let maxBitrate = BITRATES[resolution] || 2500000;
        if (fpsNum >= 50) maxBitrate = Math.round(maxBitrate * 1.5);
        const preset = { maxBitrate, maxFramerate: fpsNum, hint: fpsNum >= 50 ? 'motion' : 'detail' };

        try {
            const stream = await navigator.mediaDevices.getDisplayMedia(constraints);
            if (!currentVoiceRoom) { stream.getTracks().forEach(t => t.stop()); return; }
            localScreenStream = stream;
            await voice.startScreen(stream, preset);
            if (bottomShareScreenBtn) bottomShareScreenBtn.classList.add('strikethrough-icon');
            socket.emit('start-screen-share');

            if (typeof openStreamStage === 'function') openStreamStage(myUserId, myUsername || 'Sen', localScreenStream);

            const vt = localScreenStream.getVideoTracks()[0];
            if (vt) vt.addEventListener('ended', () => stopScreenSharing());
        } catch (err) {
            if (err && err.name === 'NotAllowedError') return; // kullanıcı vazgeçti
            showCustomAlert("Hata", "Ekran paylaşımı başlatılamadı.");
        }
    });
}

// ==========================================
// MULTI-SERVER & FRIENDS LOBBY LOGIC
// ==========================================

const serverIconsList = document.getElementById('server-icons-list');
const activeServerTitle = document.getElementById('active-server-title');
const serverInviteBtn = document.getElementById('server-invite-btn');
const dmConversationsList = document.getElementById('dm-conversations-list');

const homeSidebarContent = document.getElementById('home-sidebar-content');
const serverSidebarContent = document.getElementById('server-sidebar-content');
const friendsLobbyView = document.getElementById('friends-lobby-view');
const chatContentView = document.getElementById('chat-content-view');
const rightSidebarEl = document.getElementById('right-sidebar');

// Tab Buttons
const friendsTabOnline = document.getElementById('friends-tab-online');
const friendsTabAll = document.getElementById('friends-tab-all');
const friendsTabPending = document.getElementById('friends-tab-pending');
const friendsTabAdd = document.getElementById('friends-tab-add');

const friendsListView = document.getElementById('friends-list-view');
const friendsAddView = document.getElementById('friends-add-view');
const friendAddInput = document.getElementById('friend-add-input');
const friendAddBtn = document.getElementById('friend-add-btn');
const friendAddStatusMsg = document.getElementById('friend-add-status-msg');
const pendingCountBadge = document.getElementById('pending-count-badge');

// Modals
const serverActionModal = document.getElementById('server-action-modal');
const serverCreateModal = document.getElementById('server-create-modal');
const serverJoinModal = document.getElementById('server-join-modal');
const serverCreateInput = document.getElementById('server-create-input');
const serverJoinInput = document.getElementById('server-join-input');

async function loadServersAndInit(defaultSelect = true) {
    const sessionToken = localStorage.getItem('sessionToken');

    try {
        // Load servers
        const sRes = await fetch('/api/servers', {
            credentials: 'same-origin',
            headers: sessionToken ? { 'Authorization': `Bearer ${sessionToken}` } : {}
        });
        const sData = await sRes.json();
        if (sData.success) {
            joinedServers = sData.servers;
            renderServersList();
        }

        // Load friends
        await loadFriends();

        if (defaultSelect) {
            const savedServerId = localStorage.getItem('lastActiveServerId');
            if (savedServerId && joinedServers.some(s => s.id === savedServerId)) {
                selectServer(savedServerId);
            } else if (joinedServers.length > 0) {
                // Otomatik olarak Lonca Ana Sunucusunu aç
                const defaultServer = joinedServers.find(s => s.id === 'server_default') || joinedServers[0];
                selectServer(defaultServer.id);
            } else {
                selectServer('home');
            }
        }
    } catch (err) {
        console.error("Yükleme hatası:", err);
    }
}

function renderServersList() {
    if (!serverIconsList) return;
    serverIconsList.innerHTML = '';

    joinedServers.forEach(server => {
        const div = document.createElement('div');
        div.className = `server-icon ${activeServerId === server.id ? 'active' : ''}`;
        div.title = server.name;
        div.dataset.id = server.id;

        // Display server initial
        const initial = document.createElement('span');
        initial.textContent = server.name.charAt(0).toUpperCase();
        div.appendChild(initial);

        div.addEventListener('click', () => {
            selectServer(server.id);
        });

        serverIconsList.appendChild(div);
    });
}

function selectServer(serverId) {
    activeServerId = serverId;
    localStorage.setItem('lastActiveServerId', serverId);

    // Remove active class from all icons
    document.getElementById('home-sidebar-btn').classList.remove('active');
    document.querySelectorAll('.server-icon').forEach(icon => {
        if (icon.dataset.id === serverId) icon.classList.add('active');
        else icon.classList.remove('active');
    });

    if (serverId === 'home') {
        document.getElementById('home-sidebar-btn').classList.add('active');
        homeSidebarContent.style.display = 'flex';
        serverSidebarContent.style.display = 'none';
        rightSidebarEl.style.display = 'none';

        if (activeDMUserId) {
            friendsLobbyView.style.display = 'none';
            chatContentView.style.display = 'flex';
            document.querySelectorAll('.dm-conversations-item').forEach(item => {
               item.classList.toggle('active', item.dataset.id === activeDMUserId);
            });
            document.getElementById('friends-tab-btn').classList.remove('active');
        } else {
            friendsLobbyView.style.display = 'flex';
            chatContentView.style.display = 'none';
            document.getElementById('friends-tab-btn').classList.add('active');
            document.querySelectorAll('.dm-conversations-item').forEach(item => item.classList.remove('active'));
            switchFriendsTab('all');
        }
    } else {
        homeSidebarContent.style.display = 'none';
        serverSidebarContent.style.display = 'flex';
        rightSidebarEl.style.display = 'block';
        friendsLobbyView.style.display = 'none';
        chatContentView.style.display = 'flex';

        const server = joinedServers.find(s => s.id === serverId);
        if (server) {
            activeServerTitle.textContent = server.name;
            renderServerChannels(server);

            // Channel create permissions check
            const isOwner = server.ownerId === myUserId || amIAdmin;
            document.getElementById('add-text-channel-btn').style.display = isOwner ? 'block' : 'none';
            document.getElementById('add-voice-channel-btn').style.display = isOwner ? 'block' : 'none';

            // Auto-join genel or first channel
            if (server.channels.text.length > 0) {
                const targetChannel = server.channels.text.includes('genel') ? 'genel' : server.channels.text[0];
                const room = `serverChannel_${serverId}_${targetChannel}`;
                
                document.getElementById('current-room-name').textContent = `# ${targetChannel}`;
                joinTextRoom(room);
            }
            
            // Filter global users to show only server members in right sidebar
            updateServerUsersList(server);
        }
    }
    renderServersList();
}

function renderServerChannels(server) {
    const textChannelsList = document.getElementById('text-channels-list');
    const voiceChannelsList = document.getElementById('voice-channels-list');

    if (textChannelsList) {
        textChannelsList.innerHTML = '';
        server.channels.text.forEach(ch => {
            const li = document.createElement('li');
            const roomName = `serverChannel_${server.id}_${ch}`;
            li.className = `channel text-channel ${roomName === canonicalTextRoom(currentTextRoom) ? 'active' : ''}`;
            li.dataset.room = roomName;

            let deleteBtn = '';
            if ((server.ownerId === myUserId || amIAdmin) && ch !== 'genel') {
                deleteBtn = `<button class="delete-channel-btn" onclick="event.stopPropagation(); deleteChannel('${ch}', 'text')" title="Kanalı Sil">×</button>`;
            }

            li.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; width:100%;">
                    <div style="display:flex; align-items:center;">
                        <svg width="20" height="24" viewBox="0 0 24 24" fill="currentColor" style="margin-right: 6px;"><path d="M16 4h-2l-1 5h-5l1-5h-2l-1 5h-4v2h3.5l-1 5h-3.5v2h3.5l-1 5h2l1-5h5l-1 5h2l1-5h4v-2h-3.5l1-5h3.5v-2h-3.5l1-5zm-3 12h-5l1-5h5l-1 5z"/></svg>
                        <span>${ch}</span>
                    </div>
                    ${deleteBtn}
                </div>
            `;

            li.addEventListener('click', () => {
                document.querySelectorAll('.text-channel').forEach(c => c.classList.remove('active'));
                li.classList.add('active');
                document.getElementById('current-room-name').textContent = `# ${ch}`;
                joinTextRoom(roomName);
            });

            textChannelsList.appendChild(li);
        });
    }

    if (voiceChannelsList) {
        voiceChannelsList.innerHTML = '';
        server.channels.voice.forEach(ch => {
            const li = document.createElement('li');
            const roomName = `serverVoice_${server.id}_${ch}`;
            li.className = `channel voice-channel ${roomName === currentVoiceRoom ? 'active' : ''}`;
            li.dataset.room = roomName;

            let deleteBtn = '';
            if (server.ownerId === myUserId || amIAdmin) {
                deleteBtn = `<button class="delete-channel-btn" onclick="event.stopPropagation(); deleteChannel('${ch}', 'voice')" title="Kanalı Sil">×</button>`;
            }

            li.innerHTML = `
                 <div class="voice-channel-header" style="display:flex; justify-content:space-between; align-items:center; width:100%;">
                     <div style="display:flex; align-items:center;">
                         <svg width="20" height="24" viewBox="0 0 24 24" fill="currentColor" style="margin-right: 6px; flex-shrink: 0;"><path d="M14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/><path d="M3 9v6h4l5 5V4L7 9H3z"/></svg>
                         <span>${ch}</span>
                     </div>
                     ${deleteBtn}
                 </div>
                 <ul class="voice-users" id="voice-users-${roomName}"></ul>
            `;

            const header = li.querySelector('.voice-channel-header');
            header.addEventListener('click', () => {
                if (roomName !== currentVoiceRoom) connectVoiceRoom(roomName);
            });

            voiceChannelsList.appendChild(li);
        });
    }

    socket.emit('get-voice-state');
}

function updateServerUsersList(server) {
    const listEl = document.getElementById('users-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    // Eski sürümden kalan (henüz giriş yapmamış) üyeler de bu sunucuya aitse listelensin
    const memberIds = [
        ...(server.members || []),
        ...Object.values(allUsersList).filter(u => u.legacy && (u.legacyServers || []).includes(server.id)).map(u => u.userId)
    ];
    const uniqueUsers = (typeof dedupeUsersMap === 'function'
        ? dedupeUsersMap(allUsersList, memberIds)
        : Object.values(allUsersList).filter(u => memberIds.includes(u.userId))
    ).sort((uA, uB) => {
        if (uA.isOnline && !uB.isOnline) return -1;
        if (!uA.isOnline && uB.isOnline) return 1;
        if (uA.isAdmin && !uB.isAdmin) return -1;
        if (!uA.isAdmin && uB.isAdmin) return 1;
        return (uA.username || '').localeCompare(uB.username || '');
    });

    document.getElementById('right-panel-header-title').textContent = `KULLANICILAR — ${uniqueUsers.length}`;

    let onlineHeaderAdded = false;
    let offlineHeaderAdded = false;

    uniqueUsers.forEach(u => {
        const uid = u.userId;
        const isMe = (u.peerId && u.peerId === myPeerId) || (uid && uid === myUserId);

        if (u.isOnline && !onlineHeaderAdded) {
            const hdr = document.createElement('li');
            hdr.style.cssText = 'color:#72767d;font-size:0.68rem;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;padding:12px 8px 4px;list-style:none;';
            hdr.textContent = 'Çevrimiçi';
            listEl.appendChild(hdr);
            onlineHeaderAdded = true;
        }
        if (!u.isOnline && !offlineHeaderAdded) {
            const hdr = document.createElement('li');
            hdr.style.cssText = 'color:#72767d;font-size:0.68rem;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;padding:12px 8px 4px;list-style:none;';
            hdr.textContent = 'Çevrimdışı';
            listEl.appendChild(hdr);
            offlineHeaderAdded = true;
        }

        const li = document.createElement('li');
        li.style.cssText = `opacity:${u.isOnline ? '1' : '0.45'}; display:flex; align-items:center; justify-content:space-between; padding:3px 4px; border-radius:4px; gap:4px;`;
        li.style.transition = 'background 0.1s';
        if (u.legacy) li.title = 'Eski sürümden kalan üye — yeni sürüme henüz giriş yapmadı';
        li.addEventListener('mouseenter', () => { if (!u.isOnline) li.style.background = 'rgba(255,255,255,0.03)'; else li.style.background = 'rgba(255,255,255,0.05)'; });
        li.addEventListener('mouseleave', () => { li.style.background = 'transparent'; });

        const infoDiv = document.createElement('div');
        infoDiv.style.cssText = 'display:flex;align-items:center;gap:0;flex:1;min-width:0;';

        const avatarWrapper = document.createElement('div');
        avatarWrapper.style.cssText = 'position:relative;flex-shrink:0;margin-right:8px;';

        const avatar = document.createElement('div');
        avatar.className = 'right-panel-avatar';
        if (u.avatar) {
            avatar.style.backgroundImage = `url(${u.avatar})`;
            avatar.style.backgroundSize = 'cover';
            avatar.style.color = 'transparent';
            avatar.textContent = '';
        } else {
            avatar.style.backgroundImage = '';
            avatar.style.color = '';
            avatar.textContent = (u.username || '?').charAt(0).toUpperCase();
        }
        avatarWrapper.appendChild(avatar);

        const statusDot = document.createElement('div');
        statusDot.style.cssText = `
            position:absolute; bottom:-1px; right:-1px;
            width:10px; height:10px; border-radius:50%;
            background:${u.isOnline ? '#43b581' : '#747f8d'};
            border:2px solid #2f3136;
        `;
        avatarWrapper.appendChild(statusDot);
        infoDiv.appendChild(avatarWrapper);

        const nameSpan = document.createElement('span');
        nameSpan.style.cssText = 'display:flex;align-items:center;gap:5px;min-width:0;flex:1;';

        const nameText = document.createElement('span');
        nameText.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:0.88rem;';
        nameText.textContent = isMe ? u.username + ' (Sen)' : u.username;
        if (isMe) { nameText.style.color = '#43b581'; nameText.style.fontWeight = 'bold'; }
        nameSpan.appendChild(nameText);

        if (server.ownerId === uid) {
            const crown = document.createElement('span');
            crown.title = 'Sunucu Sahibi';
            crown.style.flexShrink = '0';
            crown.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="#FEE75C"><path d="M2 22h20V2L15 9l-3-6-3 6L2 2z"/></svg>`;
            nameSpan.appendChild(crown);
        }

        infoDiv.appendChild(nameSpan);
        li.appendChild(infoDiv);

        if (!isMe) {
            const actionsDiv = document.createElement('div');
            actionsDiv.style.cssText = 'display:flex;gap:3px;flex-shrink:0;';

            if (u.isOnline) {
                const callBtn = document.createElement('button');
                callBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1-9.4 0-17-7.6-17-17 0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1L6.6 10.8z"/></svg>`;
                callBtn.title = 'Özel Çağrı';
                callBtn.style.cssText = 'background:rgba(67,181,129,0.15);border:none;color:#43b581;width:26px;height:26px;border-radius:4px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background 0.1s;';
                callBtn.onclick = () => initiatePrivateCall(u.peerId, u.username);
                actionsDiv.appendChild(callBtn);
            }
            li.appendChild(actionsDiv);
        }

        // Clicking server user list item opens profile card
        infoDiv.style.cursor = 'pointer';
        infoDiv.addEventListener('click', (e) => {
            e.stopPropagation();
            showUserProfileCard(uid);
        });

        listEl.appendChild(li);
    });
}

// ==========================================
// PROFİL KARTI & ÖZEL ARAMA SİSTEMİ
// ==========================================
async function showUserProfileCard(userId) {
    const sessionToken = localStorage.getItem('sessionToken');

    try {
        const res = await fetch(`/api/users/${userId}`, {
            credentials: 'same-origin',
            headers: sessionToken ? { 'Authorization': `Bearer ${sessionToken}` } : {}
        });
        const data = await res.json();
        if (data.success) {
            const user = data.user;
            
            document.getElementById('user-profile-card-username').textContent = user.username;
            document.getElementById('user-profile-card-username').nextElementSibling.textContent = `@${user.username.toLowerCase().replace(/\s+/g, '')}`;
            document.getElementById('user-profile-card-bio').textContent = user.bio || 'Biyografi yok.';
            
            const avatarDiv = document.getElementById('user-profile-card-avatar');
            if (user.avatar) {
                avatarDiv.style.backgroundImage = `url(${user.avatar})`;
                avatarDiv.style.color = 'transparent';
                avatarDiv.textContent = '';
            } else {
                avatarDiv.style.backgroundImage = '';
                avatarDiv.style.color = '#fff';
                avatarDiv.textContent = user.username.charAt(0).toUpperCase();
            }

            const actionsDiv = document.getElementById('user-profile-card-actions');
            actionsDiv.innerHTML = '';

            if (userId === myUserId) {
                const editBtn = document.createElement('button');
                editBtn.className = 'save-btn';
                editBtn.style.width = '100%';
                editBtn.style.marginTop = '0';
                editBtn.textContent = 'Profili Düzenle';
                editBtn.onclick = () => {
                    document.getElementById('user-profile-card').style.display = 'none';
                    openProfileModal(false);
                };
                actionsDiv.appendChild(editBtn);
            } else {
                const isFriend = friendsData.friends.some(f => f.id === userId);
                const isIncoming = friendsData.pending_incoming.some(f => f.id === userId);
                const isOutgoing = friendsData.pending_outgoing.some(f => f.id === userId);

                if (isFriend) {
                    const callBtn = document.createElement('button');
                    callBtn.className = 'save-btn';
                    callBtn.style.cssText = 'width: 100%; margin-top: 0; background-color: var(--success-color);';
                    callBtn.textContent = 'Ara';
                    callBtn.onclick = () => {
                        document.getElementById('user-profile-card').style.display = 'none';
                        const u = allUsersList[userId];
                        if (u && u.peerId) {
                            initiatePrivateCall(u.peerId, u.username);
                        } else {
                            showCustomAlert("Hata", "Kullanıcı çevrimdışı veya aranamıyor.");
                        }
                    };
                    actionsDiv.appendChild(callBtn);

                    const dmBtn = document.createElement('button');
                    dmBtn.className = 'save-btn';
                    dmBtn.style.cssText = 'width: 100%; margin-top: 0; background-color: var(--highlight-color);';
                    dmBtn.textContent = 'Mesaj Gönder';
                    dmBtn.onclick = () => {
                        document.getElementById('user-profile-card').style.display = 'none';
                        selectServer('home');
                        startDM(user.id, user.username);
                    };
                    actionsDiv.appendChild(dmBtn);
                } else if (isIncoming) {
                    const acceptBtn = document.createElement('button');
                    acceptBtn.className = 'save-btn';
                    acceptBtn.style.cssText = 'width: 100%; margin-top: 0; background-color: var(--success-color);';
                    acceptBtn.textContent = 'Arkadaşlık İsteğini Kabul Et';
                    acceptBtn.onclick = async () => {
                        document.getElementById('user-profile-card').style.display = 'none';
                        await handleFriendAction(userId, 'accept');
                    };
                    actionsDiv.appendChild(acceptBtn);

                    const rejectBtn = document.createElement('button');
                    rejectBtn.className = 'danger-btn';
                    rejectBtn.style.cssText = 'width: 100%; margin-top: 0;';
                    rejectBtn.textContent = 'Reddet';
                    rejectBtn.onclick = async () => {
                        document.getElementById('user-profile-card').style.display = 'none';
                        await handleFriendAction(userId, 'reject');
                    };
                    actionsDiv.appendChild(rejectBtn);
                } else if (isOutgoing) {
                    const outgoingBtn = document.createElement('button');
                    outgoingBtn.className = 'save-btn';
                    outgoingBtn.disabled = true;
                    outgoingBtn.style.cssText = 'width: 100%; margin-top: 0; opacity: 0.6; cursor: not-allowed;';
                    outgoingBtn.textContent = 'Arkadaşlık İsteği Gönderildi';
                    actionsDiv.appendChild(outgoingBtn);
                } else {
                    const addBtn = document.createElement('button');
                    addBtn.className = 'save-btn';
                    addBtn.style.cssText = 'width: 100%; margin-top: 0; background-color: var(--highlight-color);';
                    addBtn.textContent = 'Arkadaş Ekle';
                    addBtn.onclick = () => {
                        document.getElementById('user-profile-card').style.display = 'none';
                        sendFriendRequest(user.username);
                    };
                    actionsDiv.appendChild(addBtn);
                }
            }
            
            document.getElementById('user-profile-card').style.display = 'flex';
        }
    } catch (err) {
        console.error("Kullanıcı profili alınamadı:", err);
    }
}

async function initiatePrivateCall(targetPeerId, targetUsername) {
    if (!targetPeerId) {
        showCustomAlert("Hata", "Kullanıcıya ulaşılamıyor (Peer ID bulunamadı).");
        return;
    }
    
    disconnectVoiceRoom();

    try {
        await obtainLocalStream();
        
        const call = peer.call(targetPeerId, localVideoStream, {
            metadata: { type: 'private-call' }
        });
        
        privateCall = call;
        openVideoModal();
        addVideoStream(localVideoStream, 'local', 'Sen');
        monitorSpeech(localVideoStream, 'local');
        
        call.on('stream', userStream => {
            optimizeVoiceCall(call);
            addVideoStream(userStream, call.peer, targetUsername);
            monitorSpeech(userStream, call.peer);
        });
        
        call.on('close', () => {
            endPrivateCall();
        });
    } catch (err) {
        showCustomAlert("Hata", "Kameraya/Mikrofona erişim sağlanamadı: " + err.message);
    }
}

// Close profile card listener
const userProfileCardCloseBtn = document.getElementById('user-profile-card-close-btn');
if (userProfileCardCloseBtn) {
    userProfileCardCloseBtn.addEventListener('click', () => {
        document.getElementById('user-profile-card').style.display = 'none';
    });
}

async function loadFriends() {
    const sessionToken = localStorage.getItem('sessionToken');

    try {
        const res = await fetch('/api/friends', {
            credentials: 'same-origin',
            headers: sessionToken ? { 'Authorization': `Bearer ${sessionToken}` } : {}
        });
        const data = await res.json();
        if (data.success) {
            friendsData = data.friendsData;
            renderDMConversations();
            
            // Update pending count badge
            const pendingCount = friendsData.pending_incoming.length;
            if (pendingCount > 0) {
                pendingCountBadge.textContent = pendingCount;
                pendingCountBadge.style.display = 'inline-block';
            } else {
                pendingCountBadge.style.display = 'none';
            }
        }
    } catch (e) {
        console.error("Arkadaş bilgileri yüklenemedi:", e);
    }
}

function renderDMConversations() {
    if (!dmConversationsList) return;
    dmConversationsList.innerHTML = '';

    friendsData.dms.forEach(user => {
        const li = document.createElement('li');
        li.className = `channel text-channel dm-conversations-item ${activeDMUserId === user.id ? 'active' : ''}`;
        li.dataset.id = user.id;

        // Get status
        const isOnline = allUsersList[user.id]?.isOnline || false;

        li.innerHTML = `
            <div style="display:flex; align-items:center; width:100%; position:relative;">
                <div class="voice-avatar" style="width:24px; height:24px; margin-right:8px; background-image:url(${user.avatar || 'data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22%23dcddde%22><path d=%22M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z%22/></svg>'}); background-size:cover; border-color:${isOnline ? '#43b581' : 'transparent'};"></div>
                <span style="font-weight: 500; font-size: 0.88rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 140px;">${user.username}</span>
                <span style="position:absolute; right:0; width:8px; height:8px; border-radius:50%; background:${isOnline ? '#43b581' : '#747f8d'};"></span>
            </div>
        `;

        li.addEventListener('click', () => {
            startDM(user.id, user.username);
        });

        dmConversationsList.appendChild(li);
    });
}

function startDM(friendId, username) {
    activeDMUserId = friendId;
    
    // Switch to DM room
    const smaller = myUserId < friendId ? myUserId : friendId;
    const larger = myUserId > friendId ? myUserId : friendId;
    const roomName = `dm_${smaller}_${larger}`;

    friendsLobbyView.style.display = 'none';
    chatContentView.style.display = 'flex';

    document.querySelectorAll('.dm-conversations-item').forEach(item => {
        item.classList.toggle('active', item.dataset.id === friendId);
    });
    document.getElementById('friends-tab-btn').classList.remove('active');

    document.getElementById('current-room-name').textContent = `@ ${username}`;
    joinTextRoom(roomName);
}

function switchFriendsTab(tab) {
    activeFriendsTab = tab;
    
    friendsTabOnline.classList.toggle('active', tab === 'online');
    friendsTabAll.classList.toggle('active', tab === 'all');
    friendsTabPending.classList.toggle('active', tab === 'pending');
    friendsTabAdd.classList.toggle('active', tab === 'add');

    if (tab === 'add') {
        friendsListView.style.display = 'none';
        friendsAddView.style.display = 'block';
        friendAddStatusMsg.textContent = '';
    } else {
        friendsListView.style.display = 'block';
        friendsAddView.style.display = 'none';
        renderFriendsList();
    }
}

function renderFriendsList() {
    friendsListView.innerHTML = '';

    let list = [];
    if (activeFriendsTab === 'online') {
        list = friendsData.friends.filter(f => allUsersList[f.id]?.isOnline === true);
        list.sort((a, b) => a.username.localeCompare(b.username));
    } else if (activeFriendsTab === 'all') {
        list = [...friendsData.friends];
        // Aktifler üstte olacak şekilde, sonrasında alfabetik sıralayalım
        list.sort((a, b) => {
            const aOnline = allUsersList[a.id]?.isOnline === true ? 1 : 0;
            const bOnline = allUsersList[b.id]?.isOnline === true ? 1 : 0;
            if (aOnline !== bOnline) {
                return bOnline - aOnline;
            }
            return a.username.localeCompare(b.username);
        });
    } else if (activeFriendsTab === 'pending') {
        list = [
            ...friendsData.pending_incoming.map(f => ({ ...f, type: 'incoming' })),
            ...friendsData.pending_outgoing.map(f => ({ ...f, type: 'outgoing' }))
        ];
        list.sort((a, b) => a.username.localeCompare(b.username));
    }

    if (list.length === 0) {
        friendsListView.innerHTML = `<div style="color:var(--text-muted); text-align:center; padding:40px; font-size:0.95rem;">Gösterilecek arkadaş bulunamadı.</div>`;
        return;
    }

    const container = document.createElement('div');
    container.className = 'friends-list-container';

    list.forEach(friend => {
        const row = document.createElement('div');
        row.className = 'friend-row';

        const info = document.createElement('div');
        info.className = 'friend-info';
        info.style.cursor = 'pointer';
        info.addEventListener('click', () => {
            showUserProfileCard(friend.id);
        });

        const isOnline = allUsersList[friend.id]?.isOnline || false;

        const avatar = document.createElement('div');
        avatar.className = 'friend-avatar';
        if (friend.avatar) {
            avatar.style.backgroundImage = `url(${friend.avatar})`;
        } else {
            avatar.textContent = friend.username.charAt(0).toUpperCase();
        }

        const details = document.createElement('div');
        details.className = 'friend-details';

        const name = document.createElement('div');
        name.className = 'friend-name';
        name.textContent = friend.username;

        const status = document.createElement('div');
        status.className = 'friend-status';
        
        if (friend.type === 'incoming') {
            status.textContent = 'Gelen arkadaşlık isteği';
        } else if (friend.type === 'outgoing') {
            status.textContent = 'Giden arkadaşlık isteği';
        } else {
            status.innerHTML = `<span style="width:8px; height:8px; border-radius:50%; background:${isOnline ? '#43b581' : '#747f8d'}; display:inline-block;"></span> ${isOnline ? 'Çevrimiçi' : 'Çevrimdışı'}`;
        }

        details.appendChild(name);
        details.appendChild(status);
        info.appendChild(avatar);
        info.appendChild(details);
        row.appendChild(info);

        // Action Buttons
        const actions = document.createElement('div');
        actions.className = 'friend-actions';

        if (friend.type === 'incoming') {
            const acceptBtn = document.createElement('button');
            acceptBtn.className = 'friend-action-btn accept';
            acceptBtn.title = 'Kabul Et';
            acceptBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>`;
            acceptBtn.onclick = () => respondFriendRequest(friend.id, 'accept');
            
            const rejectBtn = document.createElement('button');
            rejectBtn.className = 'friend-action-btn reject';
            rejectBtn.title = 'Reddet';
            rejectBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>`;
            rejectBtn.onclick = () => respondFriendRequest(friend.id, 'reject');

            actions.appendChild(acceptBtn);
            actions.appendChild(rejectBtn);
        } else if (friend.type === 'outgoing') {
            const cancelBtn = document.createElement('button');
            cancelBtn.className = 'friend-action-btn reject';
            cancelBtn.title = 'İptal Et';
            cancelBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>`;
            cancelBtn.onclick = () => respondFriendRequest(friend.id, 'reject');
            actions.appendChild(cancelBtn);
        } else {
            // Send DM button
            const msgBtn = document.createElement('button');
            msgBtn.className = 'friend-action-btn';
            msgBtn.title = 'Mesaj Gönder';
            msgBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM6 9h12v2H6V9zm8 5H6v-2h8v2zm4-6H6V6h12v2z"/></svg>`;
            msgBtn.onclick = () => {
                fetch('/api/friends/dm', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${localStorage.getItem('sessionToken')}`
                    },
                    body: JSON.stringify({ friendId: friend.id })
                })
                .then(r => r.json())
                .then(data => {
                    if (data.success) {
                        loadFriends().then(() => {
                            startDM(friend.id, friend.username);
                        });
                    }
                });
            };

            // Call button
            const callBtn = document.createElement('button');
            callBtn.className = 'friend-action-btn';
            callBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M20.01 15.38c-1.23 0-2.42-.2-3.53-.56a.977.977 0 00-1.01.24l-2.2 2.2a15.045 15.045 0 01-6.59-6.59l2.2-2.2c.28-.28.36-.67.25-1.02C8.79 6.33 8.6 5.14 8.6 3.91c0-.53-.43-.96-.96-.96H4.12c-.53 0-.96.43-.96.96 0 9.77 7.93 17.7 17.7 17.7.53 0 .96-.43.96-.96v-3.52c0-.53-.43-.96-.96-.96z"/></svg>`;
            
            const targetPeerId = allUsersList[friend.id]?.peerId;
            if (isOnline && targetPeerId) {
                callBtn.title = 'Sesli Arama Başlat';
                callBtn.onclick = () => initiatePrivateCall(targetPeerId, friend.username);
            } else {
                callBtn.disabled = true;
                callBtn.style.opacity = '0.35';
                callBtn.style.cursor = 'not-allowed';
                callBtn.title = 'Kullanıcı çevrimdışı veya aranamıyor';
            }

            // Remove friend button
            const removeBtn = document.createElement('button');
            removeBtn.className = 'friend-action-btn reject';
            removeBtn.title = 'Arkadaşı Sil';
            removeBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>`;
            removeBtn.onclick = () => {
                showCustomConfirm("Arkadaşı Sil", `"${friend.username}" arkadaş listenizden silinsin mi?`, true, () => {
                    respondFriendRequest(friend.id, 'reject');
                });
            };

            actions.appendChild(msgBtn);
            actions.appendChild(callBtn);
            actions.appendChild(removeBtn);
        }

        row.appendChild(actions);
        container.appendChild(row);
    });

    friendsListView.appendChild(container);
}

async function respondFriendRequest(friendId, action) {
    const sessionToken = localStorage.getItem('sessionToken');
    const endpoint = action === 'accept' ? '/api/friends/accept' : '/api/friends/reject';
    
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${sessionToken}`
            },
            body: JSON.stringify({ friendId })
        });
        const data = await res.json();
        if (data.success) {
            loadFriends().then(() => {
                renderFriendsList();
            });
        } else {
            showCustomAlert("Hata", data.error || "İşlem başarısız.");
        }
    } catch (e) {
        showCustomAlert("Hata", "Sunucu ile bağlantı kurulamadı.");
    }
}

// BIND MODAL ACTIONS & LISTENERS
const addServerBtn = document.getElementById('add-server-sidebar-btn');
if (addServerBtn) {
    addServerBtn.addEventListener('click', () => {
        serverActionModal.style.display = 'flex';
    });
}

document.getElementById('server-action-close-btn').addEventListener('click', () => {
    serverActionModal.style.display = 'none';
});

document.getElementById('server-action-create-tab-btn').addEventListener('click', () => {
    serverActionModal.style.display = 'none';
    serverCreateInput.value = '';
    serverCreateModal.style.display = 'flex';
    serverCreateInput.focus();
});

document.getElementById('server-action-join-tab-btn').addEventListener('click', () => {
    serverActionModal.style.display = 'none';
    serverJoinInput.value = '';
    serverJoinModal.style.display = 'flex';
    serverJoinInput.focus();
});

// Create Server
document.getElementById('server-create-close-btn').addEventListener('click', () => serverCreateModal.style.display = 'none');
document.getElementById('server-create-cancel-btn').addEventListener('click', () => {
    serverCreateModal.style.display = 'none';
    serverActionModal.style.display = 'flex';
});
document.getElementById('server-create-ok-btn').addEventListener('click', () => {
    const name = serverCreateInput.value.trim();
    if (!name) {
        showCustomAlert("Hata", "Sunucu adı boş bırakılamaz.");
        return;
    }
    
    fetch('/api/servers/create', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${localStorage.getItem('sessionToken')}`
        },
        body: JSON.stringify({ name })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            serverCreateModal.style.display = 'none';
            loadServersAndInit(false).then(() => {
                selectServer(data.server.id);
            });
        } else {
            showCustomAlert("Hata", data.error || "Sunucu oluşturulamadı.");
        }
    });
});

// Join Server
document.getElementById('server-join-close-btn').addEventListener('click', () => serverJoinModal.style.display = 'none');
document.getElementById('server-join-cancel-btn').addEventListener('click', () => {
    serverJoinModal.style.display = 'none';
    serverActionModal.style.display = 'flex';
});
document.getElementById('server-join-ok-btn').addEventListener('click', () => {
    const inviteCode = serverJoinInput.value.trim();
    if (!inviteCode) {
        showCustomAlert("Hata", "Davet kodu girmelisiniz.");
        return;
    }
    
    fetch('/api/servers/join', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${localStorage.getItem('sessionToken')}`
        },
        body: JSON.stringify({ inviteCode })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            serverJoinModal.style.display = 'none';
            loadServersAndInit(false).then(() => {
                selectServer(data.server.id);
            });
        } else {
            showCustomAlert("Hata", data.error || "Sunucuya katılamadı.");
        }
    });
});

// Invite Code Click
if (serverInviteBtn) {
    serverInviteBtn.addEventListener('click', () => {
        const server = joinedServers.find(s => s.id === activeServerId);
        if (server) {
            showCustomConfirm(
                "Sunucu Davet Kodu",
                `Bu sunucunun davet kodu: ${server.inviteCode}\n\nKodu panoya kopyalamak ister misiniz?`,
                false,
                () => {
                    navigator.clipboard.writeText(server.inviteCode).then(() => {
                        showCustomAlert("Başarılı", "Davet kodu kopyalandı!");
                    });
                }
            );
        }
    });
}

// Bind Home Logo & Friends Tab buttons
document.getElementById('home-sidebar-btn').addEventListener('click', () => {
    activeDMUserId = null;
    selectServer('home');
});
document.getElementById('friends-tab-btn').addEventListener('click', () => {
    activeDMUserId = null;
    selectServer('home');
});

// Friend Lobby Tabs
friendsTabOnline.addEventListener('click', () => switchFriendsTab('online'));
friendsTabAll.addEventListener('click', () => switchFriendsTab('all'));
friendsTabPending.addEventListener('click', () => switchFriendsTab('pending'));
friendsTabAdd.addEventListener('click', () => switchFriendsTab('add'));

function sendFriendRequest(target) {
    if (!target) return;
    fetch('/api/friends/request', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${localStorage.getItem('sessionToken')}`
        },
        body: JSON.stringify({ target })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            friendAddInput.value = '';
            friendAddStatusMsg.style.color = '#23a55a';
            friendAddStatusMsg.textContent = 'Arkadaşlık isteği gönderildi!';
            showCustomAlert("Başarılı", "Arkadaşlık isteği gönderildi.");
            loadFriends();
        } else {
            friendAddStatusMsg.style.color = '#f23f43';
            friendAddStatusMsg.textContent = data.error || 'İstek gönderilemedi.';
            showCustomAlert("Hata", data.error || "İstek gönderilemedi.");
        }
    });
}

// Friend Add request
if (friendAddBtn) {
    friendAddBtn.addEventListener('click', () => {
        const target = friendAddInput.value.trim();
        if (!target) return;
        sendFriendRequest(target);
    });
}

// Sunucu Ayarları Modal Tetikleyici ve Arayüz Bitişleri
const serverSettingsTriggerBtn = document.getElementById('server-settings-trigger-btn');
if (serverSettingsTriggerBtn) {
    serverSettingsTriggerBtn.addEventListener('click', () => {
        const server = joinedServers.find(s => s.id === activeServerId);
        if (server) {
            const modal = document.getElementById('server-settings-modal');
            const nameInput = document.getElementById('server-settings-name-input');
            const codeInput = document.getElementById('server-settings-code-input');
            const deleteBtn = document.getElementById('server-settings-delete-btn');
            const leaveBtn = document.getElementById('server-settings-leave-btn');
            const saveBtn = document.getElementById('server-settings-save-btn');
            
            nameInput.value = server.name;
            codeInput.value = server.inviteCode;
            
            const isOwner = server.ownerId === myUserId || amIAdmin;
            
            if (activeServerId === 'server_default') {
                deleteBtn.style.display = 'none';
                leaveBtn.style.display = 'none';
                nameInput.disabled = true;
                saveBtn.style.display = 'none';
            } else if (isOwner) {
                deleteBtn.style.display = 'block';
                leaveBtn.style.display = 'none';
                nameInput.disabled = false;
                saveBtn.style.display = 'block';
            } else {
                deleteBtn.style.display = 'none';
                leaveBtn.style.display = 'block';
                nameInput.disabled = true;
                saveBtn.style.display = 'none';
            }
            
            modal.style.display = 'flex';
        }
    });
}

const serverSettingsCloseBtn = document.getElementById('server-settings-close-btn');
const serverSettingsCancelBtn = document.getElementById('server-settings-cancel-btn');
const closeServerSettingsModal = () => {
    document.getElementById('server-settings-modal').style.display = 'none';
};
if (serverSettingsCloseBtn) serverSettingsCloseBtn.addEventListener('click', closeServerSettingsModal);
if (serverSettingsCancelBtn) serverSettingsCancelBtn.addEventListener('click', closeServerSettingsModal);

const serverSettingsCopyCodeBtn = document.getElementById('server-settings-copy-code-btn');
if (serverSettingsCopyCodeBtn) {
    serverSettingsCopyCodeBtn.addEventListener('click', () => {
        const codeInput = document.getElementById('server-settings-code-input');
        navigator.clipboard.writeText(codeInput.value).then(() => {
            showCustomAlert("Başarılı", "Davet kodu kopyalandı!");
        });
    });
}

const serverSettingsSaveBtn = document.getElementById('server-settings-save-btn');
if (serverSettingsSaveBtn) {
    serverSettingsSaveBtn.addEventListener('click', () => {
        const newName = document.getElementById('server-settings-name-input').value.trim();
        if (!newName) {
            showCustomAlert("Hata", "Sunucu adı boş olamaz.");
            return;
        }
        fetch(`/api/servers/${activeServerId}/update`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${localStorage.getItem('sessionToken')}`
            },
            body: JSON.stringify({ name: newName })
        })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                closeServerSettingsModal();
                loadServersAndInit(false);
            } else {
                showCustomAlert("Hata", data.error || "Sunucu güncellenemedi.");
            }
        });
    });
}

const serverSettingsDeleteBtn = document.getElementById('server-settings-delete-btn');
if (serverSettingsDeleteBtn) {
    serverSettingsDeleteBtn.addEventListener('click', () => {
        showCustomConfirm("Sunucuyu Sil", "Sunucuyu tamamen silmek istediğinize emin misiniz? Bu işlem geri alınamaz.", true, () => {
            fetch(`/api/servers/${activeServerId}`, {
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${localStorage.getItem('sessionToken')}`
                }
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    closeServerSettingsModal();
                    selectServer('home');
                    loadServersAndInit(false);
                } else {
                    showCustomAlert("Hata", data.error || "Sunucu silinemedi.");
                }
            });
        });
    });
}

const serverSettingsLeaveBtn = document.getElementById('server-settings-leave-btn');
if (serverSettingsLeaveBtn) {
    serverSettingsLeaveBtn.addEventListener('click', () => {
        showCustomConfirm("Sunucudan Ayrıl", "Sunucudan ayrılmak istediğinize emin misiniz?", true, () => {
            fetch(`/api/servers/${activeServerId}/leave`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${localStorage.getItem('sessionToken')}`
                }
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    closeServerSettingsModal();
                    selectServer('home');
                    loadServersAndInit(false);
                } else {
                    showCustomAlert("Hata", data.error || "Sunucudan ayrılamadı.");
                }
            });
        });
    });
}

// Listen to server updates over socket
socket.on('server-update', (serverId, updatedServer) => {
    const idx = joinedServers.findIndex(s => s.id === serverId);
    if (idx !== -1) {
        joinedServers[idx] = updatedServer;
    } else {
        joinedServers.push(updatedServer);
    }
    
    renderServersList();
    
    if (activeServerId === serverId) {
        activeServerTitle.textContent = updatedServer.name;
        renderServerChannels(updatedServer);
        updateServerUsersList(updatedServer);
    }
});

socket.on('server-deleted', (serverId) => {
    joinedServers = joinedServers.filter(s => s.id !== serverId);
    renderServersList();
    if (activeServerId === serverId) {
        selectServer('home');
        showCustomAlert("Bilgi", "Bulunduğunuz sunucu sahibi tarafından silindi.");
    }
});

socket.on('friend-update', () => {
    loadFriends();
    if (activeServerId === 'home') {
        renderFriendsList();
    }
});

socket.on('dm-received', (data) => {
    if (canonicalTextRoom(currentTextRoom) !== data.roomId) {
        const dmItem = document.querySelector(`.dm-conversations-item[data-id="${data.senderId}"]`);
        if (dmItem) {
            dmItem.classList.add('unread');
            let badge = dmItem.querySelector('.unread-badge');
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'unread-badge';
                badge.style.cssText = 'background: var(--danger-color); width: 8px; height: 8px; border-radius: 50%; display: inline-block; margin-left: auto;';
                dmItem.querySelector('div').appendChild(badge);
            }
        } else {
            loadFriends().then(() => {
                const newDmItem = document.querySelector(`.dm-conversations-item[data-id="${data.senderId}"]`);
                if (newDmItem) {
                    newDmItem.classList.add('unread');
                    let badge = newDmItem.querySelector('.unread-badge');
                    if (!badge) {
                        badge = document.createElement('span');
                        badge.className = 'unread-badge';
                        badge.style.cssText = 'background: var(--danger-color); width: 8px; height: 8px; border-radius: 50%; display: inline-block; margin-left: auto;';
                        newDmItem.querySelector('div').appendChild(badge);
                    }
                }
            });
        }
    }
});
