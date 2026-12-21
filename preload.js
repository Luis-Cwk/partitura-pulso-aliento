'use strict';

// Preload de la ventana: monta el puente del SDK SmartSpectra y expone
// solo la configuración mínima (la clave de API) al renderer.

const { contextBridge, ipcRenderer } = require('electron');
require('@smartspectra/node-sdk/preload');

contextBridge.exposeInMainWorld('partitura', {
    getConfig: () => ipcRenderer.invoke('partitura:config'),
});
