'use strict';

// Partitura de pulso y aliento · Petra (2026)
// Main process: ventana local, permiso de cámara (solo video) y puente IPC
// para el SDK SmartSpectra. La clave de API vive en config.local.json
// (ignorado por git) o en la variable SMARTSPECTRA_API_KEY, y se entrega al
// renderer por IPC; nunca se escribe en logs.

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, session, ipcMain } = require('electron');

// Build empaquetado: apuntar el resolvedor del binding nativo a la copia
// extraída de resources/smartspectra (ver README, sección Packaging).
if (app.isPackaged && !process.env.SMARTSPECTRA_CAPI_PATH) {
    const LIB = {
        darwin: 'libsmartspectra_capi.dylib',
        win32: 'smartspectra_capi.dll',
        linux: 'libsmartspectra_capi.so',
    }[process.platform];
    if (LIB) {
        process.env.SMARTSPECTRA_CAPI_PATH = path.join(process.resourcesPath, 'smartspectra', LIB);
    }
}

const { bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main');

const CONFIG_PATH = path.join(__dirname, 'config.local.json');

function readApiKey() {
    if (process.env.SMARTSPECTRA_API_KEY) return process.env.SMARTSPECTRA_API_KEY.trim();
    try {
        const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
        const cfg = JSON.parse(raw);
        if (typeof cfg.apiKey === 'string' && cfg.apiKey.trim()) return cfg.apiKey.trim();
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.error('[partitura] no se pudo leer config.local.json:', err.message);
        }
    }
    return '';
}

function createWindow() {
    const win = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 960,
        minHeight: 640,
        backgroundColor: '#ffffff',
        title: 'Partitura de pulso y aliento · Petra',
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            backgroundThrottling: false,
        },
    });

    bindSmartSpectraIpc(win);

    // La ventana solo muestra la página local: sin ventanas nuevas ni
    // navegación a contenido remoto que heredaría el permiso de cámara.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());

    win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
    ipcMain.handle('partitura:config', () => {
        const apiKey = readApiKey();
        return { hasKey: Boolean(apiKey), apiKey };
    });

    // Permiso de cámara: solo 'media', solo video, solo para la página local.
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
        const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
        const mediaTypes = (details && details.mediaTypes) || [];
        const cameraOnly = mediaTypes.length >= 1 && mediaTypes.every((t) => t === 'video');
        callback(permission === 'media' && cameraOnly && url.startsWith('file://'));
    });

    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return;
    // Al salir, el binding nativo de SmartSpectra puede lanzar una excepción N-API
    // durante el desmontaje de V8 (FATAL ERROR: ThrowAsJavaScriptException napi_throw),
    // que en Windows abre una ventana de error. Salir directo evita ese desmontaje.
    setTimeout(() => app.exit(0), 200);
});
