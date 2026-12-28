const { app, BrowserWindow, protocol, net, session, ipcMain, clipboard } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { createUpdates } = require('./updates.cjs');
const { createGithubUpdates } = require('./github-updates.cjs');
const { repository } = require('../package.json');
const { launchInstaller } = require('./install-update.cjs');
const activationKeys = require('./activation-keys.json');

const scheme = 'voiceroom-app';
const origin = `${scheme}://local`;
protocol.registerSchemesAsPrivileged([
  { scheme, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const profileArg = process.argv.find(arg => arg.startsWith('--profile='));
const profile = profileArg?.slice('--profile='.length) ?? 'default';
if (!/^[a-zA-Z0-9_-]{1,32}$/.test(profile)) {
  throw new Error('Invalid profile name');
}
const profileDir = path.join(app.getPath('appData'), 'VoiceRoom', 'profiles', profile);
fs.mkdirSync(profileDir, { recursive: true });
app.setPath('userData', profileDir);
app.setPath('sessionData', profileDir);

function isAppUrl(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === `${scheme}:` && url.hostname === 'local' && !url.port &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}

let mainWindow;
let ptt;

function isAppSender(event) {
  return event.sender === mainWindow?.webContents &&
    event.senderFrame === event.sender.mainFrame && isAppUrl(event.senderFrame?.url);
}

function stopPtt() {
  const child = ptt;
  ptt = undefined;
  if (!child) return;
  child.stdin.end();
  child.kill();
}

function startPtt(contents, key) {
  if (!Object.hasOwn(activationKeys, key)) return false;
  stopPtt();
  const executable = app.isPackaged
    ? path.join(process.resourcesPath, 'PttKey.exe')
    : path.join(__dirname, 'PttKey.exe');
  const child = spawn(executable, [String(activationKeys[key])], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  ptt = child;
  child.stdin.on('error', () => {});

  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    if (ptt === child && !contents.isDestroyed() && (line === '0' || line === '1')) {
      contents.send('voiceroom:ptt-state', line === '1');
    }
  });
  const ended = () => {
    lines.close();
    if (ptt !== child) return;
    ptt = undefined;
    if (!contents.isDestroyed()) contents.send('voiceroom:ptt-state', null);
  };
  child.once('error', ended);
  child.once('exit', ended);
  return new Promise(resolve => {
    child.once('spawn', () => resolve(true));
    child.once('error', () => resolve(false));
  });
}

async function createWindow() {
  const installedCache = path.join(process.env.LOCALAPPDATA ?? app.getPath('appData'),
    'VoiceRoom', 'release-cache', app.getVersion());
  const updates = createUpdates(path.join(profileDir, 'updates'), app.getVersion(), async file => {
    await launchInstaller(file);
    app.quit();
  }, installedCache);
  Object.assign(updates, createGithubUpdates(updates, repository.url, app.getVersion(), progress => {
    if (mainWindow && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('voiceroom:github-progress', progress);
    }
  }));
  const stopRoomTasks = () => {
    stopPtt();
    updates.stopShare();
    updates.cancelGithub();
    void updates.cancel().catch(() => {});
  };
  protocol.handle(scheme, request => {
    const url = new URL(request.url);
    if (!isAppUrl(request.url)) return new Response('Forbidden', { status: 403 });
    const pathname = url.pathname;
    const file = pathname === '/' || pathname === '/index.html'
      ? 'index.html'
      : /^\/assets\/[a-zA-Z0-9_.-]+$/.test(pathname) ? pathname.slice(1) : null;
    if (!file) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(path.join(__dirname, '..', 'dist', file)).href);
  });

  const ses = session.defaultSession;
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (contents !== mainWindow?.webContents || !details.isMainFrame ||
        !isAppUrl(requestingOrigin) || !isAppUrl(contents.getURL())) return false;
    return permission === 'media' && (details.mediaType === 'audio' || details.mediaType === 'unknown');
  });
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const allowed = contents === mainWindow?.webContents &&
      details.isMainFrame && isAppUrl(details.requestingUrl) &&
      isAppUrl(contents.getURL()) && permission === 'media' &&
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio';
    callback(Boolean(allowed));
  });

  ipcMain.handle('voiceroom:copy', (event, text) => {
    if (!isAppSender(event) ||
        typeof text !== 'string' || text.length > 100000) throw new Error('Clipboard request denied');
    clipboard.writeText(text);
  });
  ipcMain.handle('voiceroom:ptt-start', (event, key) =>
    isAppSender(event) && typeof key === 'string' && startPtt(event.sender, key));
  ipcMain.handle('voiceroom:ptt-stop', event => { if (isAppSender(event)) stopPtt(); });
  ipcMain.handle('voiceroom:updates', (event, method, ...args) => {
    if (!isAppSender(event) || typeof method !== 'string' || !Object.hasOwn(updates, method)) {
      throw new Error('Update request denied');
    }
    return updates[method](...args);
  });

  mainWindow = new BrowserWindow({
    width: 1250,
    height: 850,
    minWidth: 850,
    minHeight: 620,
    backgroundColor: '#171a21',
    title: profile === 'default' ? 'VoiceRoom' : `VoiceRoom — ${profile}`,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required'
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());
  mainWindow.webContents.on('render-process-gone', stopRoomTasks);
  mainWindow.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) stopRoomTasks();
  });
  mainWindow.on('closed', () => { stopRoomTasks(); mainWindow = undefined; });
  await mainWindow.loadURL(`${origin}/`);
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => { mainWindow?.show(); mainWindow?.focus(); });
  app.whenReady().then(createWindow).catch(error => {
    console.error('VoiceRoom initialization failed:', error.name);
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
} else {
  app.quit();
}
