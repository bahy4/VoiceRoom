const { contextBridge, ipcRenderer, webUtils } = require('electron');
const update = (operation, ...args) => ipcRenderer.invoke('voiceroom:updates', operation, ...args);
contextBridge.exposeInMainWorld('voiceRoom', {
  copy: text => ipcRenderer.invoke('voiceroom:copy', text),
  startPtt: key => ipcRenderer.invoke('voiceroom:ptt-start', key),
  stopPtt: () => ipcRenderer.invoke('voiceroom:ptt-stop'),
  updates: {
    verifyOffer: manifest => update('verifyOffer', manifest),
    cached: () => update('cached'),
    ready: () => update('ready'),
    stage: file => update('stage', webUtils.getPathForFile(file)),
    stageReady: () => update('stageReady'),
    stageInstalled: () => update('stageInstalled'),
    stopShare: () => update('stopShare'),
    read: (id, offset) => update('read', id, offset),
    begin: manifest => update('begin', manifest),
    append: (id, bytes) => update('append', id, bytes),
    finish: id => update('finish', id),
    cancel: id => update('cancel', id),
    checkGithub: () => update('checkGithub'),
    downloadGithub: version => update('downloadGithub', version),
    cancelGithub: () => update('cancelGithub'),
    install: version => update('install', version)
  },
  onGithubProgress: callback => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('voiceroom:github-progress', listener);
    return () => ipcRenderer.removeListener('voiceroom:github-progress', listener);
  },
  onPttState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('voiceroom:ptt-state', listener);
    return () => ipcRenderer.removeListener('voiceroom:ptt-state', listener);
  }
});
