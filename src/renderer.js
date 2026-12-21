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

// Efecto ASCII de la cámara (tomado de Supervision/supervision/AGENT.py:
// 5 símbolos por intensidad . + x # @), dibujado en la tarjeta de preview.
const ASCII_COLS = 32;
const ASCII_ROWS = 24;
const asciiCanvas = $('preview-ascii');
const asciiCtx = asciiCanvas.getContext('2d');
const asciiWork = document.createElement('canvas');
asciiWork.width = ASCII_COLS;
asciiWork.height = ASCII_ROWS;
const asciiWorkCtx = asciiWork.getContext('2d', { willReadFrequently: true });

const s = {
    apiKey: '',
    sdk: null,
    running: false,
    statusKey: 'Uninitialized',
    validationKey: '',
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
    lastAscii: 0,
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
    s.validationKey = key;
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
    s.validationKey = '';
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

// --- sonido: stack tipo Hecker (como TRANSFORMER) ---------------------------
// Cuatro capas (sub-drone, cluster, ruido rosa, shimmer granular) con
// "signature" aleatoria nueva cada vez que se enciende: nunca suena igual.
// Cadena: capas -> master -> saturación tanh -> lowpass -> reverb 8 s.

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function makeSaturatorCurve(amount) {
    const n = 1024;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const x = (i * 2) / n - 1;
        curve[i] = Math.tanh(x * amount) / Math.tanh(amount);
    }
    return curve;
}

function makeReverbImpulse(actx, seconds, decay) {
    // Mono y corto para aligerar el convolver; el paneo de las capas da la anchura.
    const len = Math.floor(actx.sampleRate * seconds);
    const impulse = actx.createBuffer(1, len, actx.sampleRate);
    const data = impulse.getChannelData(0);
    for (let i = 0; i < len; i++) {
        const t = i / len;
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay) * (1 - t * 0.5);
    }
    return impulse;
}

function makePinkNoise(actx, seconds) {
    const len = Math.floor(actx.sampleRate * seconds);
    const buffer = actx.createBuffer(1, len, actx.sampleRate);
    const data = buffer.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
        b6 = white * 0.115926;
    }
    return buffer;
}

function makeHeckerSignature() {
    const subRoots = [35 + Math.random() * 20, 55 + Math.random() * 27.5];
    const clusterCount = 4 + Math.floor(Math.random() * 3);
    const clusterRatios = [];
    for (let i = 0; i < clusterCount; i++) {
        const r = Math.random();
        if (r < 0.35) clusterRatios.push(1.0 + (Math.random() - 0.5) * 0.008);
        else if (r < 0.6) clusterRatios.push(2.0 + (Math.random() - 0.5) * 0.012);
        else if (r < 0.8) clusterRatios.push(1.5 + (Math.random() - 0.5) * 0.02);
        else clusterRatios.push(1.78 + (Math.random() - 0.5) * 0.04);
    }
    return {
        tag: 'sig-' + Math.floor(Math.random() * 1e9).toString(36),
        subRoots,
        clusterRatios,
        clusterLfoFreq: 0.03 + Math.random() * 0.12,
        baseCutoff: 600 + Math.random() * 1200,
        density: 0.5 + Math.random() * 0.5,
    };
}

function buildAudioStack() {
    if (s.audio) return s.audio;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const actx = new AC();
    const sig = makeHeckerSignature();

    const master = actx.createGain();
    master.gain.value = 0;
    const saturator = actx.createWaveShaper();
    saturator.curve = makeSaturatorCurve(20);
    saturator.oversample = 'none';
    const lowpass = actx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 800;
    lowpass.Q.value = 0.7;
    const reverb = actx.createConvolver();
    reverb.buffer = makeReverbImpulse(actx, 4.0, 4.0);

    master.connect(saturator);
    saturator.connect(lowpass);
    lowpass.connect(reverb);
    reverb.connect(actx.destination);

    const subOscs = [];
    sig.subRoots.forEach((freq) => {
        const osc = actx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const lfo = actx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.value = 0.05 + Math.random() * 0.05;
        const lfoGain = actx.createGain();
        lfoGain.gain.value = 0.4 + Math.random() * 0.3;
        lfo.connect(lfoGain);
        lfoGain.connect(osc.frequency);
        const gain = actx.createGain();
        gain.gain.value = 0.18 + Math.random() * 0.06;
        osc.connect(gain);
        gain.connect(master);
        osc.start();
        lfo.start();
        subOscs.push(osc);
    });

    const cluster = [];
    const clusterBase = 110;
    sig.clusterRatios.forEach((ratio, i) => {
        const osc = actx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = clusterBase * ratio;
        const lfo = actx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.value = sig.clusterLfoFreq * (0.7 + Math.random() * 0.6);
        const lfoGain = actx.createGain();
        lfoGain.gain.value = 0.04 + Math.random() * 0.03;
        lfo.connect(lfoGain);
        const voiceGain = actx.createGain();
        voiceGain.gain.value = 0;
        lfoGain.connect(voiceGain.gain);
        const panner = actx.createStereoPanner();
        panner.pan.value = (i / sig.clusterRatios.length - 0.5) * 1.6;
        osc.connect(voiceGain);
        voiceGain.connect(panner);
        panner.connect(master);
        osc.start();
        lfo.start();
        cluster.push({ osc, voiceGain, lfo, panner });
    });

    const noiseSrc = actx.createBufferSource();
    noiseSrc.buffer = makePinkNoise(actx, 2);
    noiseSrc.loop = true;
    const noiseFilter = actx.createBiquadFilter();
    noiseFilter.type = 'bandpass';
    noiseFilter.frequency.value = 400;
    noiseFilter.Q.value = 1.5;
    const noiseGain = actx.createGain();
    noiseGain.gain.value = 0.03;
    noiseSrc.connect(noiseFilter);
    noiseFilter.connect(noiseGain);
    noiseGain.connect(master);
    noiseSrc.start();

    const delay = actx.createDelay(1.0);
    delay.delayTime.value = 0.08;
    const feedback = actx.createGain();
    feedback.gain.value = 0.55;
    const wet = actx.createGain();
    wet.gain.value = 0;
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(wet);
    wet.connect(master);

    s.audio = {
        ctx: actx, sig, master, saturator, lowpass, reverb,
        subOscs, cluster, noiseSrc, noiseFilter, noiseGain,
        delay, wet, lastShimmer: -10, prevBreath: 0.45,
    };
    return s.audio;
}

function triggerGranularShimmer(intensity) {
    const a = s.audio;
    if (!a) return;
    const now = a.ctx.currentTime;
    const dur = 0.7 + Math.random() * 0.6;
    const bursts = 3 + Math.floor(Math.random() * 4);
    for (let i = 0; i < bursts; i++) {
        const osc = a.ctx.createOscillator();
        osc.frequency.value = 1500 + Math.random() * 4000;
        osc.type = Math.random() > 0.5 ? 'sine' : 'triangle';
        const g = a.ctx.createGain();
        g.gain.setValueAtTime(0, now);
        g.gain.linearRampToValueAtTime(intensity * 0.12 * a.sig.density, now + 0.04);
        g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
        const panner = a.ctx.createStereoPanner();
        panner.pan.value = (Math.random() - 0.5) * 2.0;
        osc.connect(g);
        g.connect(panner);
        panner.connect(a.delay);
        osc.start(now);
        osc.stop(now + dur + 0.05);
    }
    a.wet.gain.cancelScheduledValues(now);
    a.wet.gain.setValueAtTime(a.wet.gain.value, now);
    a.wet.gain.linearRampToValueAtTime(intensity * 0.35, now + 0.05);
    a.wet.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    a.lastShimmer = now;
}

function updateHeckerAudio() {
    const a = s.audio;
    if (!a) return;
    const now = a.ctx.currentTime;
    const breath = clamp01(s.breathSmooth);
    const pulse = clamp01(s.pulseSmooth);
    const sig = a.sig;

    const cutoff = clamp(sig.baseCutoff + breath * 2000 + pulse * 700, 200, 6000);
    a.lowpass.frequency.setTargetAtTime(cutoff, now, 0.25);

    const clusterFloor = 0.02 + breath * sig.density * 0.12 + pulse * 0.015;
    a.cluster.forEach((voice, i) => {
        voice.voiceGain.gain.setTargetAtTime(clusterFloor, now, 0.5);
        const detune = (pulse - 0.5) * 8 * (i % 2 === 0 ? 1 : -1);
        voice.osc.detune.setTargetAtTime(detune, now, 0.8);
        const panTarget = (breath - 0.5) * 0.5 + (i / a.cluster.length - 0.5) * 0.5;
        voice.panner.pan.setTargetAtTime(clamp(panTarget, -1, 1), now, 0.8);
    });

    const subBend = (breath - 0.5) * 0.04 + pulse * 0.008;
    a.subOscs.forEach((osc) => osc.detune.setTargetAtTime(subBend * 100, now, 1.0));

    a.noiseGain.gain.setTargetAtTime(0.02 + breath * 0.1 + pulse * 0.02, now, 0.2);
    a.noiseFilter.frequency.setTargetAtTime(250 + breath * 2200 + pulse * 600, now, 0.2);

    a.master.gain.setTargetAtTime(s.soundOn ? 0.36 + breath * 0.1 : 0, now, 0.4);

    // shimmer: cresta de la respiración (y a veces del pulso)
    if (s.soundOn && s.running) {
        const crest = s.breathSmooth > 0.68 && a.prevBreath <= 0.68;
        const pulseSpike = s.pulseSmooth > 0.9 && Math.random() < 0.12;
        if ((crest || pulseSpike) && now - a.lastShimmer > 2.2) {
            triggerGranularShimmer(0.45 + 0.45 * Math.max(s.breathSmooth, s.pulseSmooth));
        }
    }
    a.prevBreath = s.breathSmooth;
}

function updateSoundButton() {
    el.btnSound.setAttribute('aria-pressed', String(s.soundOn));
    el.btnSound.innerHTML = `Sonido <span class="mid">·</span> ${s.soundOn ? 'encendido' : 'apagado'}`;
}

function closeAudio() {
    const a = s.audio;
    s.audio = null;
    if (!a) return;
    try {
        a.subOscs.forEach((o) => o.stop());
        a.cluster.forEach((v) => {
            v.osc.stop();
            v.lfo.stop();
        });
        a.noiseSrc.stop();
        a.ctx.close();
    } catch (_err) {
        /* ya cerrado */
    }
}

function toggleSound() {
    if (el.btnSound.disabled) return;
    s.soundOn = !s.soundOn;
    if (s.soundOn) {
        const a = buildAudioStack();
        if (a) {
            if (a.ctx.state === 'suspended') a.ctx.resume().catch(() => {});
            a.master.gain.setTargetAtTime(0.36, a.ctx.currentTime, 0.5);
        }
    } else {
        const a = s.audio;
        if (a) {
            a.master.gain.setTargetAtTime(0, a.ctx.currentTime, 0.12);
            setTimeout(() => {
                if (!s.soundOn && s.audio === a) closeAudio();
            }, 600);
        }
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
    clearAsciiPreview();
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

// Efecto ASCII de la cámara: 5 símbolos por intensidad (Supervision AGENT.py:
// . + x # @), contraste automático por frame, espejado como espejo.
function asciiGlyph(intensity) {
    if (intensity > 0.9) return '@';
    if (intensity > 0.7) return '#';
    if (intensity > 0.5) return 'x';
    if (intensity > 0.3) return '+';
    return '.';
}

function clearAsciiPreview() {
    const rect = asciiCanvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    asciiCanvas.width = Math.max(1, Math.round(rect.width * dpr));
    asciiCanvas.height = Math.max(1, Math.round(rect.height * dpr));
    asciiCtx.setTransform(1, 0, 0, 1, 0, 0);
    asciiCtx.clearRect(0, 0, asciiCanvas.width, asciiCanvas.height);
}

function drawAsciiPreview() {
    const v = el.preview;
    if (!v || v.readyState < 2 || !v.videoWidth) return;

    asciiWorkCtx.save();
    asciiWorkCtx.setTransform(-1, 0, 0, 1, ASCII_COLS, 0);
    asciiWorkCtx.drawImage(v, 0, 0, ASCII_COLS, ASCII_ROWS);
    asciiWorkCtx.restore();
    const px = asciiWorkCtx.getImageData(0, 0, ASCII_COLS, ASCII_ROWS).data;

    const lum = new Float32Array(ASCII_COLS * ASCII_ROWS);
    let mn = 255;
    let mx = 0;
    for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
        const l = 0.2126 * px[p] + 0.7152 * px[p + 1] + 0.0722 * px[p + 2];
        lum[i] = l;
        if (l < mn) mn = l;
        if (l > mx) mx = l;
    }
    const span = Math.max(1, mx - mn);

    const rect = asciiCanvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(rect.width * dpr));
    const ch = Math.max(1, Math.round(rect.height * dpr));
    if (asciiCanvas.width !== cw || asciiCanvas.height !== ch) {
        asciiCanvas.width = cw;
        asciiCanvas.height = ch;
    }
    asciiCtx.setTransform(1, 0, 0, 1, 0, 0);
    asciiCtx.clearRect(0, 0, cw, ch);
    asciiCtx.fillStyle = '#000';
    asciiCtx.font = `600 ${Math.max(7, Math.floor((ch / ASCII_ROWS) * 1.25))}px Consolas, 'Courier New', monospace`;
    asciiCtx.textAlign = 'center';
    asciiCtx.textBaseline = 'middle';

    const cellW = cw / ASCII_COLS;
    const cellH = ch / ASCII_ROWS;
    for (let r = 0; r < ASCII_ROWS; r++) {
        const y = (r + 0.55) * cellH;
        for (let c = 0; c < ASCII_COLS; c++) {
            const intensity = 1 - (lum[r * ASCII_COLS + c] - mn) / span;
            asciiCtx.fillText(asciiGlyph(intensity), (c + 0.5) * cellW, y);
        }
    }
}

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

    // efecto ASCII de la cámara (2 fps; en pausa al calibrar o con cámara lenta)
    if (now - s.lastAscii > 500) {
        s.lastAscii = now;
        if (s.running && s.statusKey === 'Running' && s.validationKey !== 'FrameRateTooLow') {
            drawAsciiPreview();
        }
    }

    // texto en pantalla y audio (4-7 veces por segundo, no cada frame)
    if (now - s.lastDom > SPEAKING_MS) {
        s.lastDom = now;
        updateHud();
        updateHeckerAudio();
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
