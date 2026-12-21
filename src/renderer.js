// Partitura de pulso y aliento · Petra (2026)
// Renderer: recibe las métricas de SmartSpectra (respiración y cardio) y las
// convierte en un dibujo en vivo. Sin almacenamiento: todo vive en memoria y
// se borra al detener o cerrar.

import {
    SmartSpectraSDK,
    ProcessingStatus,
    ValidationCode,
    breathingMetrics,
    cardioMetrics,
} from '@smartspectra/node-sdk/renderer';
import { decodeMetrics } from '@smartspectra/node-sdk/messages';

const WINDOW_S = 30;      // ventana visible de la partitura
const RETENTION_S = 45;   // datos que se conservan en memoria
const NORM_WINDOW_S = 8;  // ventana para normalizar la señal viva
const STALE_MS = 7000;    // sin eventos de metrics: lecturas en raya
const SEARCHING_MS = 14000;
const RING_COUNT = 4;
const SPEAKING_MS = 140;

const $ = (id) => document.getElementById(id);
const el = {
    canvas: $('score'),
    preview: $('preview'),
    vBreath: $('v-breath'),
    vPulse: $('v-pulse'),
    stateRow: $('state-row'),
    status: $('status-text'),
    hint: $('hint-text'),
    errorBanner: $('error-banner'),
    errorCode: $('error-code'),
    errorMessage: $('error-message'),
    consent: $('consent'),
    btnStart: $('btn-start'),
    btnLeave: $('btn-leave'),
    btnStop: $('btn-stop'),
    btnSound: $('btn-sound'),
};
const ctx = el.canvas.getContext('2d');

const s = {
    apiKey: '',
    sdk: null,
    running: false,
    statusKey: 'Uninitialized',
    validationHint: '',
    t0: null,
    lastT: 0,
    lastEventAt: 0,
    breathRate: null,
    pulseRate: null,
    breathPts: [],
    pulsePts: [],
    breathRange: { mn: 0, mx: 1 },
    pulseRange: { mn: 0, mx: 1 },
    breathSmooth: 0.45,
    pulseSmooth: 0.4,
    rings: new Array(RING_COUNT).fill(0.45),
    soundOn: false,
    audio: null,
    lastFrame: 0,
    lastDom: 0,
};

const STATUS_ES = {
    Uninitialized: 'En espera',
    Idle: 'En espera',
    Starting: 'Calibrando',
    Running: 'En escucha',
    Stopping: 'Deteniendo',
    Error: 'Error',
};

const VALIDATION_ES = {
    Ok: '',
    NoFaceFound: 'no se ve un rostro: colócate frente a la cámara',
    MultipleFacesFound: 'hay más de una persona en cuadro: quédate a solas',
    FaceNotCentered: 'centra el rostro en el cuadro',
    FaceSizeOutOfRange: 'ajusta la distancia a la cámara',
    TooDark: 'hace falta más luz',
    TooBright: 'baja la luz o evita la contraluz',
    ChestNotVisible: 'deja ver el pecho y los hombros: la respiración se lee ahí',
    CameraTuning: 'ajustando la cámara',
    FrameRateTooLow: 'la cámara va lenta: cierra otras apps',
    ExcessiveMotion: 'menos movimiento: la señal necesita calma',
    FaceTooClose: 'un poco más lejos de la cámara',
    FaceTooFar: 'un poco más cerca de la cámara',
    FaceTooHigh: 'baja un poco la cara',
    FaceTooLow: 'sube un poco la cara',
    FaceNotForward: 'mira de frente a la cámara',
};

// --- utilidades -------------------------------------------------------------

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

function tsToNumber(ts) {
    if (ts == null) return NaN;
    if (typeof ts === 'number') return ts;
    if (typeof ts === 'bigint') return Number(ts);
    if (typeof ts.toNumber === 'function') return ts.toNumber();
    return Number(ts);
}

function lastMeasurement(list) {
    return Array.isArray(list) && list.length ? list[list.length - 1] : null;
}

function enumKey(table, value) {
    const hit = Object.entries(table).find(([, v]) => v === value);
    return hit ? hit[0].replace(/^k/, '') : String(value);
}

function showError(code, message) {
    el.errorCode.textContent = String(code);
    el.errorMessage.textContent = String(message || '');
    el.errorBanner.hidden = false;
}

function hideError() {
    el.errorBanner.hidden = true;
}

// --- entrada de métricas ----------------------------------------------------

function appendMeasurements(target, list) {
    if (!Array.isArray(list) || list.length === 0) return;
    for (const m of list) {
        const tUs = tsToNumber(m.timestamp);
        if (!Number.isFinite(tUs)) continue;
        const t = tUs / 1e6;
        if (s.t0 === null) s.t0 = t;
        const rel = t - s.t0;
        target.push({ t: rel, v: Number(m.value) });
        if (rel > s.lastT) s.lastT = rel;
    }
}

function prune() {
    const cut = s.lastT - RETENTION_S;
    while (s.breathPts.length && s.breathPts[0].t < cut) s.breathPts.shift();
    while (s.pulsePts.length && s.pulsePts[0].t < cut) s.pulsePts.shift();
}

function rangeInWindow(pts, endT, spanS) {
    let mn = Infinity;
    let mx = -Infinity;
    let n = 0;
    for (let i = pts.length - 1; i >= 0; i--) {
        const p = pts[i];
        if (endT - p.t > spanS) break;
        if (p.t > endT) continue;
        n++;
        if (p.v < mn) mn = p.v;
        if (p.v > mx) mx = p.v;
    }
    if (!n) return null;
    return { mn, mx, span: (mx - mn) || 1 };
}

function onMetrics(buf) {
    let metrics;
    try {
        metrics = decodeMetrics(buf);
    } catch (err) {
        console.error('[partitura] no se pudo decodificar metrics:', err);
        return;
    }
    if (!metrics || typeof metrics !== 'object') return;

    const br = lastMeasurement(metrics.breathing?.rate);
    if (br && Number.isFinite(Number(br.value))) s.breathRate = Number(br.value);
    const pr = lastMeasurement(metrics.cardio?.pulseRate);
    if (pr && Number.isFinite(Number(pr.value))) s.pulseRate = Number(pr.value);

    // Solo los trazos que la pieza dibuja (sin métricas faciales).
    appendMeasurements(s.breathPts, metrics.breathing?.upperTrace);
    appendMeasurements(s.pulsePts, metrics.cardio?.arterialPressureTrace);

    s.lastEventAt = performance.now();
    prune();
}

// --- estado del SDK ---------------------------------------------------------

function onProcessingStatus(status) {
    const key = enumKey(ProcessingStatus, status);
    s.statusKey = key;
    el.status.textContent = STATUS_ES[key] || key;
    el.stateRow.classList.toggle('live', key === 'Running');
}

function onValidation(code, _timestampUs, hint) {
    const key = enumKey(ValidationCode, code);
    if (key === 'Ok') {
        s.validationHint = '';
        return;
    }
    s.validationHint = VALIDATION_ES[key] || (hint || key);
}

function resetData() {
    s.t0 = null;
    s.lastT = 0;
    s.lastEventAt = 0;
    s.breathRate = null;
    s.pulseRate = null;
    s.breathPts = [];
    s.pulsePts = [];
    s.breathRange = { mn: 0, mx: 1 };
    s.pulseRange = { mn: 0, mx: 1 };
    s.breathSmooth = 0.45;
    s.pulseSmooth = 0.4;
    s.rings = new Array(RING_COUNT).fill(0.45);
    s.validationHint = '';
    s.statusKey = 'Uninitialized';
    el.vBreath.textContent = '—';
    el.vPulse.textContent = '—';
    el.hint.textContent = '';
}

function buildSdk() {
    const sdk = new SmartSpectraSDK({
        apiKey: s.apiKey,
        requestedMetrics: [...breathingMetrics, ...cardioMetrics],
        enableAccumulatedOutput: false,
        enableTelemetry: false,
    });

    sdk.on('processingStatus', onProcessingStatus);
    sdk.on('validationStatus', onValidation);
    sdk.on('metrics', (buf) => onMetrics(buf));
    sdk.on('error', (code, message, retryable) => {
        showError(code, retryable ? `${message} (reintentable)` : message);
    });
    sdk.on('streamAvailable', (stream) => {
        el.preview.srcObject = stream;
        el.preview.play().catch(() => {});
    });

    s.sdk = sdk;
}

async function loadApiKey() {
    if (s.apiKey) return s.apiKey;
    try {
        const cfg = await window.partitura?.getConfig?.();
        s.apiKey = (cfg && cfg.apiKey) || '';
    } catch (err) {
        console.error('[partitura] no se pudo leer la configuración:', err);
    }
    return s.apiKey;
}

// --- sonido (opcional, apagado por defecto) ---------------------------------

function updateSoundButton() {
    el.btnSound.setAttribute('aria-pressed', String(s.soundOn));
    el.btnSound.innerHTML = `Sonido <span class="mid">·</span> ${s.soundOn ? 'encendido' : 'apagado'}`;
}

function ensureAudio() {
    if (s.audio) return s.audio;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const actx = new AC();
    const master = actx.createGain();
    master.gain.value = 0;
    master.connect(actx.destination);
    const o1 = actx.createOscillator();
    o1.type = 'sine';
    o1.frequency.value = 55;
    const o2 = actx.createOscillator();
    o2.type = 'triangle';
    o2.frequency.value = 82.41;
    const g1 = actx.createGain();
    g1.gain.value = 0.6;
    const g2 = actx.createGain();
    g2.gain.value = 0.28;
    o1.connect(g1).connect(master);
    o2.connect(g2).connect(master);
    o1.start();
    o2.start();
    s.audio = { ctx: actx, master, o1, o2 };
    return s.audio;
}

function closeAudio() {
    if (!s.audio) return;
    try {
        s.audio.o1.stop();
        s.audio.o2.stop();
        s.audio.ctx.close();
    } catch (_err) {
        /* ya cerrado */
    }
    s.audio = null;
}

function toggleSound() {
    if (el.btnSound.disabled) return;
    s.soundOn = !s.soundOn;
    if (s.soundOn) {
        const a = ensureAudio();
        if (a && a.ctx.state === 'suspended') a.ctx.resume().catch(() => {});
    }
    updateSoundButton();
}

// --- ciclo de vida ----------------------------------------------------------

async function start() {
    hideError();
    const key = await loadApiKey();
    if (!key) {
        showError(
            'SIN CLAVE',
            'Falta la clave de API de SmartSpectra. Escribe config.local.json con {"apiKey":"..."} y vuelve a abrir la pieza.'
        );
        return;
    }

    el.btnStart.disabled = true;
    resetData();
    el.consent.hidden = true;
    el.btnStop.hidden = false;
    el.btnStop.disabled = false;
    el.btnSound.disabled = false;
    el.status.textContent = 'Calibrando';
    el.stateRow.classList.add('live');

    buildSdk();
    try {
        await s.sdk.start();
        s.running = true;
    } catch (err) {
        showError(err?.code ?? 'ERROR', err?.message ?? String(err));
        resetToIdle(true);
    }
}

async function stop() {
    el.btnStop.disabled = true;
    if (s.sdk) {
        try {
            await s.sdk.stop();
        } catch (err) {
            console.error('[partitura] stop:', err);
        }
    }
    resetToIdle(true);
}

function resetToIdle(showConsent) {
    if (s.sdk) {
        try {
            s.sdk.destroy();
        } catch (_err) {
            /* ya destruido */
        }
        s.sdk = null;
    }
    s.running = false;
    el.preview.srcObject = null;
    closeAudio();
    s.soundOn = false;
    updateSoundButton();
    resetData();
    el.btnStop.hidden = true;
    el.btnStop.disabled = true;
    el.btnSound.disabled = true;
    el.btnStart.disabled = false;
    el.stateRow.classList.remove('live');
    el.status.textContent = 'En espera';
    if (showConsent) {
        el.consent.hidden = false;
        el.btnStart.focus();
    }
}

// --- dibujo ---------------------------------------------------------------

function drawTrace(pts, opts) {
    const { t0v, xOf, padX, W, stripMid, stripH, alpha, width, dash, endDot } = opts;
    const vis = [];
    for (const p of pts) {
        if (p.t >= t0v) vis.push(p);
    }
    if (vis.length < 2) return;

    let mn = Infinity;
    let mx = -Infinity;
    for (const p of vis) {
        if (p.v < mn) mn = p.v;
        if (p.v > mx) mx = p.v;
    }
    const span = (mx - mn) || 1;

    ctx.save();
    ctx.strokeStyle = `rgba(0,0,0,${alpha})`;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.setLineDash(dash || []);
    ctx.beginPath();
    let started = false;
    let lastX = padX;
    let lastY = stripMid;
    for (const p of vis) {
        const x = xOf(p.t);
        if (x < padX - 12 || x > W - padX + 12) continue;
        const n = (p.v - mn) / span;
        const y = stripMid - (n - 0.5) * stripH * 0.78;
        if (!started) {
            ctx.moveTo(x, y);
            started = true;
        } else {
            ctx.lineTo(x, y);
        }
        lastX = x;
        lastY = y;
    }
    if (started) ctx.stroke();
    ctx.restore();

    if (endDot && started) {
        ctx.beginPath();
        ctx.arc(lastX, lastY, 2.6, 0, Math.PI * 2);
        ctx.fillStyle = '#000';
        ctx.fill();
    }
}

function draw(now) {
    requestAnimationFrame(draw);
    const dt = Math.min(0.1, (now - s.lastFrame) / 1000 || 0.016);
    s.lastFrame = now;

    const rect = el.canvas.getBoundingClientRect();
    const W = Math.max(1, rect.width);
    const H = Math.max(1, rect.height);
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(W * dpr);
    const ch = Math.round(H * dpr);
    if (el.canvas.width !== cw || el.canvas.height !== ch) {
        el.canvas.width = cw;
        el.canvas.height = ch;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const padX = 28;
    const stripBottom = H - 58;
    const stripTop = Math.max(120, stripBottom - 132);
    const stripMid = (stripTop + stripBottom) / 2;
    const stripH = stripBottom - stripTop;

    // normalización de las señales vivas (ventana corta)
    const brRange = rangeInWindow(s.breathPts, s.lastT, NORM_WINDOW_S);
    const puRange = rangeInWindow(s.pulsePts, s.lastT, NORM_WINDOW_S);
    if (brRange) s.breathRange = brRange;
    if (puRange) s.pulseRange = puRange;

    const brLast = s.breathPts.length ? s.breathPts[s.breathPts.length - 1].v : null;
    const puLast = s.pulsePts.length ? s.pulsePts[s.pulsePts.length - 1].v : null;
    const brTarget = brLast === null ? 0.45 : clamp01((brLast - s.breathRange.mn) / s.breathRange.span);
    const puTarget = puLast === null ? 0.4 : clamp01((puLast - s.pulseRange.mn) / s.pulseRange.span);

    const kBreath = 1 - Math.exp(-dt * (s.running ? 5.5 : 1.5));
    const kPulse = 1 - Math.exp(-dt * (s.running ? 12 : 2));
    s.breathSmooth += (brTarget - s.breathSmooth) * kBreath;
    s.pulseSmooth += (puTarget - s.pulseSmooth) * kPulse;

    // anillos: la respiración expande, con eco retardado
    const kRing0 = 1 - Math.exp(-dt * 7);
    s.rings[0] += (s.breathSmooth - s.rings[0]) * kRing0;
    for (let i = 1; i < RING_COUNT; i++) {
        s.rings[i] += (s.rings[i - 1] - s.rings[i]) * (1 - Math.exp(-dt * 2.2));
    }

    const idleFactor = s.running ? 1 : 0.32;

    // anillos concéntricos
    const cx = W * (W < 1100 ? 0.6 : 0.67);
    const cy = Math.max(150, stripTop * 0.48);
    const baseR = Math.max(60, Math.min(W * 0.16, stripTop * 0.3));
    const ringAlpha = [0.92, 0.5, 0.3, 0.16];
    for (let i = RING_COUNT - 1; i >= 0; i--) {
        const rr = baseR * (0.78 + 0.34 * s.rings[i]);
        ctx.beginPath();
        ctx.arc(cx, cy, rr, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(0,0,0,${ringAlpha[i] * idleFactor})`;
        ctx.lineWidth = i === 0 ? 1.6 : 1;
        ctx.stroke();
    }

    // punto central: pulso
    const dotR = 2.5 + 13 * s.pulseSmooth * (s.breathPts.length ? 1 : 0.45);
    ctx.beginPath();
    ctx.arc(cx, cy, dotR, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(0,0,0,${0.95 * idleFactor})`;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, dotR + 7, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(0,0,0,${0.18 * idleFactor})`;
    ctx.lineWidth = 1;
    ctx.stroke();

    // partitura: línea base y trazos de los últimos 30 s
    ctx.beginPath();
    ctx.moveTo(padX, stripMid + 0.5);
    ctx.lineTo(W - padX, stripMid + 0.5);
    ctx.strokeStyle = 'rgba(0,0,0,0.1)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const t1 = s.lastT;
    const t0v = t1 - WINDOW_S;
    const xOf = (t) => padX + ((t - t0v) / WINDOW_S) * (W - padX * 2);

    if (s.running) {
        drawTrace(s.pulsePts, {
            t0v, xOf, padX, W, stripMid, stripH,
            alpha: 0.4, width: 1.1, dash: [3, 5], endDot: false,
        });
        drawTrace(s.breathPts, {
            t0v, xOf, padX, W, stripMid, stripH,
            alpha: 0.92, width: 1.8, dash: null, endDot: true,
        });
    }

    // sonido: el aliento muda el drone despacio
    if (s.audio) {
        const t = s.audio.ctx.currentTime;
        const audible = s.soundOn && s.running && s.statusKey === 'Running';
        const g = audible ? 0.018 + 0.05 * s.breathSmooth : 0;
        s.audio.master.gain.setTargetAtTime(g, t, 0.18);
        const f = 55 * (0.92 + 0.16 * s.breathSmooth);
        s.audio.o1.frequency.setTargetAtTime(f, t, 0.25);
        s.audio.o2.frequency.setTargetAtTime(f * 1.5, t, 0.25);
    }

    // texto en pantalla (4-7 veces por segundo, no cada frame)
    if (now - s.lastDom > SPEAKING_MS) {
        s.lastDom = now;
        updateHud();
    }
}

function updateHud() {
    const sinceEvent = performance.now() - s.lastEventAt;
    const fresh = s.running && afterEventRecent(sinceEvent);
    el.vBreath.textContent = fresh && s.breathRate != null ? String(Math.round(s.breathRate)) : '—';
    el.vPulse.textContent = fresh && s.pulseRate != null ? String(Math.round(s.pulseRate)) : '—';

    let hint = s.validationHint || '';
    if (s.running && s.statusKey === 'Running' && !hint && sinceEvent > SEARCHING_MS) {
        hint = 'buscando señal: respira normal y quédate quieto';
    }
    el.hint.textContent = hint;
}

function afterEventRecent(ms) {
    return ms >= 0 && ms < STALE_MS;
}

// --- arranque -------------------------------------------------------------

el.btnStart.addEventListener('click', start);
el.btnStop.addEventListener('click', stop);
el.btnSound.addEventListener('click', toggleSound);
el.btnLeave.addEventListener('click', () => window.close());

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.consent.hidden) window.close();
});

window.addEventListener('beforeunload', () => {
    if (s.sdk) {
        try {
            s.sdk.destroy();
        } catch (_err) {
            /* ya destruido */
        }
    }
});

updateSoundButton();
el.stateRow.classList.remove('live');
requestAnimationFrame(draw);
