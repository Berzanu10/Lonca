/* Arka plan kısayolları: tarayıcı odakta değilken tuşları Lonca Tuş Yardımcısı'ndan (helper/LoncaTus.cs) alır */
(function () {
    'use strict';

    const HELPER_URL = 'ws://localhost:47821/';
    const RETRY_MS = 5000;

    // e.code -> Windows tarama kodu (fiziksel tuş; klavye düzeninden bağımsız)
    const SCAN = {
        Escape: 0x01, Minus: 0x0C, Equal: 0x0D, Backspace: 0x0E, Tab: 0x0F,
        BracketLeft: 0x1A, BracketRight: 0x1B, Enter: 0x1C, ControlLeft: 0x1D,
        Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2A, Backslash: 0x2B,
        Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36, AltLeft: 0x38, Space: 0x39,
        CapsLock: 0x3A, ScrollLock: 0x46, IntlBackslash: 0x56, F11: 0x57, F12: 0x58,
        ControlRight: 0xE01D, AltRight: 0xE038, Home: 0xE047, ArrowUp: 0xE048, PageUp: 0xE049,
        ArrowLeft: 0xE04B, ArrowRight: 0xE04D, End: 0xE04F, ArrowDown: 0xE050, PageDown: 0xE051,
        Insert: 0xE052, Delete: 0xE053, MetaLeft: 0xE05B, MetaRight: 0xE05C, ContextMenu: 0xE05D
    };
    [...'QWERTYUIOP'].forEach((c, i) => { SCAN['Key' + c] = 0x10 + i; });
    [...'ASDFGHJKL'].forEach((c, i) => { SCAN['Key' + c] = 0x1E + i; });
    [...'ZXCVBNM'].forEach((c, i) => { SCAN['Key' + c] = 0x2C + i; });
    [...'1234567890'].forEach((c, i) => { SCAN['Digit' + c] = 0x02 + i; });
    for (let i = 1; i <= 10; i++) SCAN['F' + i] = 0x3A + i;
    // Sayısal takım, tarama kodundan Num Lock kapalıymış gibi çözülür; sanal tuş kodu kullanılır
    const VK = { Pause: 0x13, PrintScreen: 0x2C, NumpadMultiply: 0x6A, NumpadAdd: 0x6B, NumpadSubtract: 0x6D, NumpadDecimal: 0x6E, NumpadDivide: 0x6F };
    for (let i = 0; i <= 9; i++) VK['Numpad' + i] = 0x60 + i;
    for (let i = 13; i <= 24; i++) VK['F' + i] = 0x6F + i;

    const toToken = (code) => SCAN[code] ? 's' + SCAN[code] : (VK[code] ? 'v' + VK[code] : null);

    /** onStatus: 'off' | 'connecting' | 'missing' | 'pending' | 'denied' | 'ready' */
    window.createGlobalKeys = function createGlobalKeys({ getKeys, onDown, onUp, onStatus }) {
        let enabled = false;
        let ws = null;
        let retryTimer = null;
        let codeByToken = new Map();
        const held = new Set();

        function releaseAll() {
            const codes = [...held];
            held.clear();
            codes.forEach(onUp);
        }

        function sendKeys() {
            codeByToken = new Map(getKeys().map(code => [toToken(code), code]).filter(([token]) => token));
            if (ws && ws.readyState === WebSocket.OPEN) ws.send(['watch', ...codeByToken.keys()].join(' '));
        }

        function connect() {
            clearTimeout(retryTimer);
            let lastStatus = null;
            const sock = ws = new WebSocket(HELPER_URL);
            sock.onmessage = (e) => {
                if (sock !== ws) return;
                const [type, token] = String(e.data).split(' ');
                if (type === 'down' || type === 'up') {
                    const code = codeByToken.get(token);
                    if (!code) return;
                    if (type === 'down') { held.add(code); onDown(code); }
                    else { held.delete(code); onUp(code); }
                    return;
                }
                lastStatus = type;
                onStatus(type);
                if (type === 'ready') sendKeys();
            };
            sock.onclose = () => {
                if (sock !== ws) return;
                ws = null;
                releaseAll();
                // Reddedildiyse ısrar etme; kullanıcı ayarı kapatıp açınca yeniden denenir
                if (!enabled || lastStatus === 'denied') return;
                onStatus('missing');
                retryTimer = setTimeout(connect, RETRY_MS);
            };
        }

        return {
            setEnabled(on) {
                if (on === enabled) return;
                enabled = on;
                clearTimeout(retryTimer);
                if (on) {
                    onStatus('connecting');
                    connect();
                } else {
                    const old = ws;
                    ws = null;
                    if (old) old.close();
                    releaseAll();
                    onStatus('off');
                }
            },
            refreshKeys() { releaseAll(); sendKeys(); },
            isHeld: (code) => held.has(code)
        };
    };
})();
