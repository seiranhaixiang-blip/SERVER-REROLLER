'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// レンダラーに公開するのは用途を限定した関数のみ（ipcRenderer そのものは公開しない）
const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('reroller', {
  getInitial: () => invoke('app:get-initial'),
  start: () => invoke('reroll:start'),
  stop: () => invoke('reroll:stop'),
  rescan: () => invoke('reroll:rescan'),
  joinServer: (serverId) => invoke('reroll:join', String(serverId)),
  confirmJoin: (answer) => invoke('reroll:confirm', String(answer)),
  reportFailure: (serverId) => invoke('reroll:report-failure', String(serverId)),
  getSettings: () => invoke('settings:get'),
  saveSettings: (settings) => invoke('settings:save', settings),
  resetSettings: () => invoke('settings:reset'),
  getHistory: () => invoke('history:get'),
  clearHistory: () => invoke('history:clear'),
  removeExclusion: (serverId) => invoke('exclusion:remove', String(serverId)),
  openGamePage: () => invoke('app:open-game-page'),
  openDataFolder: () => invoke('app:open-data-folder'),
  onEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('reroller:event', listener);
    return () => ipcRenderer.removeListener('reroller:event', listener);
  },
});
