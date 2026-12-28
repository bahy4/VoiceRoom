// Real per-user NSIS upgrade with a disposable app ID, signing key and profile.
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomInt, sign } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const release = path.join(root, 'release');
const pkg = require('../package.json');
const { fileHash, installerName, signatureInput } = require('../electron/update-format.cjs');
const builderPackage = require.resolve('electron-builder/package.json');
const builderRequire = createRequire(builderPackage);
const builder = path.join(path.dirname(builderPackage), 'cli.js');
const asar = createRequire(builderRequire.resolve('app-builder-lib/package.json'))('@electron/asar');
const electronDir = path.join(root, 'node_modules', 'electron', 'dist');
const electron = path.join(electronDir, 'electron.exe');
const baseline = process.argv.find(arg => arg.startsWith('--baseline='))?.slice('--baseline='.length) ?? '0.1.11';
if (!/^\d+\.\d+\.\d+$/.test(baseline) || baseline === pkg.version) throw new Error('Invalid baseline version');
const baselineApp = path.join(release, baseline, 'payload', 'win-unpacked');
const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' } });
const fixture = await fs.mkdtemp(path.join(release, 'nsis-smoke-'));
const suffix = path.basename(fixture).slice(-6).toLowerCase();
const productName = `VoiceRoomUpgradeTest-${suffix}`;
const installed = path.join(fixture, 'installed');
const installedExe = path.join(installed, productName + '.exe');
const uninstaller = path.join(installed, 'Uninstall ' + productName + '.exe');
const basePort = randomInt(20000, 39000);
const restartPort = basePort + 3;
const clients = [];
const processes = [];

function run(file, args, options = {}) {
  const child = spawn(file, args, { windowsHide: true, stdio: 'inherit', ...options });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${path.basename(file)} exited with ${code}`)));
  });
}

async function until(description, check, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(350);
  }
  throw new Error('Timeout: ' + description);
}

async function stage(version) {
  const dir = path.join(fixture, 'app-' + version);
  const installerDir = path.join(fixture, 'setup-' + version);
  await fs.mkdir(dir, { recursive: true });
  if (version === baseline) {
    asar.extractAll(path.join(baselineApp, 'resources', 'app.asar'), dir);
    await fs.copyFile(path.join(baselineApp, 'resources', 'PttKey.exe'), path.join(dir, 'electron', 'PttKey.exe'));
  } else {
    await fs.cp(path.join(root, 'dist'), path.join(dir, 'dist'), { recursive: true });
    await fs.cp(path.join(root, 'electron'), path.join(dir, 'electron'), { recursive: true });
  }

  const mainPath = path.join(dir, 'electron', 'main.cjs');
  const main = await fs.readFile(mainPath, 'utf8');
  const profileLine = "const profileDir = path.join(app.getPath('appData'), 'VoiceRoom', 'profiles', profile);";
  if (!main.includes(profileLine)) throw new Error('Could not isolate fixture profiles');
  const testMain = main.replace(profileLine, `
const profileDir = path.join(${JSON.stringify(fixture)}, 'profiles', profile);
if (profile === 'default') {
  app.commandLine.appendSwitch('remote-debugging-port', '${version === baseline ? basePort : restartPort}');
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('enable-logging', 'file');
  app.commandLine.appendSwitch('log-file', ${JSON.stringify(path.join(fixture, version + '.log'))});
  fs.appendFileSync(${JSON.stringify(path.join(fixture, 'startup.txt'))}, app.getVersion() + ' PID ' +
    process.pid + ' updated=' + process.argv.includes('--updated') + '\\n');
}`).replace(
    "path.join(process.env.LOCALAPPDATA ?? app.getPath('appData'),\n    'VoiceRoom', 'release-cache', app.getVersion())",
    `path.join(${JSON.stringify(fixture)}, 'release-cache', app.getVersion())`);
  if (testMain.includes("'VoiceRoom', 'release-cache', app.getVersion()")) {
    throw new Error('Could not isolate fixture release cache');
  }
  await fs.writeFile(mainPath, testMain);
  await fs.writeFile(path.join(dir, 'electron', 'update-public.cjs'),
    `module.exports = ${JSON.stringify(keys.publicKey)};\n`);

  const { build, devDependencies, scripts, packageManager, ...metadata } = pkg;
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    ...metadata, packageManager, name: productName.toLowerCase(), productName, version,
    build: {
      ...build, appId: 'local.voiceroom.upgrade-test.' + suffix, productName,
      electronVersion: devDependencies.electron, npmRebuild: false, electronDist: electronDir,
      directories: { output: installerDir },
      nsis: { ...build.nsis, createDesktopShortcut: false, createStartMenuShortcut: false }
    }
  }));
  await run(process.execPath, [builder, '--win', 'nsis', '--x64'], { cwd: dir });
  return { dir, setup: path.join(installerDir, installerName(version)) };
}

async function connect(port, expectedVersion) {
  const url = `http://127.0.0.1:${port}/json/list`;
  const tab = await until('test window at port ' + port, async () => {
    try { return (await (await fetch(url)).json()).find(page => page.url === 'voiceroom-app://local/'); }
    catch { return false; }
  }, 60000);
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  let nextId = 0;
  const waiting = new Map();
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', event => {
    const reply = JSON.parse(event.data);
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  socket.addEventListener('close', () => {
    for (const resolve of waiting.values()) resolve({ error: { message: 'Test window closed' } });
    waiting.clear();
  });

  async function send(method, params = {}) {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Test window closed');
    const id = ++nextId;
    const reply = await new Promise(resolve => {
      waiting.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    if (reply.error || reply.result?.exceptionDetails) throw new Error(reply.error?.message ?? 'Renderer evaluation failed');
    return reply.result;
  }

  async function evaluate(expression) {
    return (await send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true })).result.value;
  }

  const client = {
    evaluate,
    async input(selector, value) {
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
    },
    async click(label) {
      return until('button ' + label, () => evaluate(`(() => {
        const button = [...document.querySelectorAll('button')]
          .find(el => (el.textContent ?? '').trim() === ${JSON.stringify(label)} && !el.disabled);
        if (!button) return false;
        button.click();
        return true;
      })()`));
    },
    async selectFile(selector, file) {
      const { root } = await send('DOM.getDocument');
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
      await send('DOM.setFileInputFiles', { nodeId, files: [file] });
    },
    text: () => evaluate('document.body.innerText'),
    async close() {
      try { await evaluate('setTimeout(() => window.close(), 100)'); } catch {}
      socket.close();
    }
  };
  clients.push(client);
  await until('renderer version ' + expectedVersion,
    () => evaluate(`document.querySelector('.version')?.textContent === ${JSON.stringify(expectedVersion)}`), 60000);
  return client;
}

function start(file, args) {
  const child = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
  processes.push(child);
  child.on('error', error => console.error(error.message));
}

async function enter(client, name, secret) {
  await client.input('#username', name);
  await client.click('Сохранить имя');
  await client.input('#strategy', 'torrent');
  if (secret) {
    await client.input('#invitation', 'voiceroom://join/v1/' + secret);
    await client.click('Сохранить и войти');
    return secret;
  }
  await client.input('#new-room', 'Проверка обновления');
  await client.click('Создать комнату');
  const saved = await client.evaluate('JSON.parse(localStorage.getItem("voiceroom.settings.v1")).rooms[0].secret');
  await client.click('Войти');
  return saved;
}

try {
  const stages = await Promise.allSettled([stage(baseline), stage(pkg.version)]);
  for (const result of stages) if (result.status === 'rejected') throw result.reason;
  const [old, next] = stages.map(result => result.value);
  const { size } = await fs.stat(next.setup);
  const manifest = { version: pkg.version, bytes: size, sha256: await fileHash(next.setup) };
  manifest.signature = sign(null, signatureInput(manifest), keys.privateKey).toString('base64');
  const sidecar = next.setup.replace(/\.exe$/, '.update.json');
  await fs.writeFile(sidecar, JSON.stringify(manifest));

  await run(old.setup, ['/S', '/D=' + installed], {
    argv0: `"${old.setup}"`, windowsVerbatimArguments: true
  });
  await fs.access(installedExe);
  start(installedExe, []);
  const before = await connect(basePort, baseline);
  start(electron, [old.dir, '--profile=seeder', `--remote-debugging-port=${basePort + 1}`,
    '--remote-debugging-address=127.0.0.1', '--use-fake-device-for-media-stream']);
  const seeder = await connect(basePort + 1, baseline);
  const secret = await enter(seeder, 'Раздающий');
  await enter(before, 'Обновляемый', secret);
  await before.evaluate('document.querySelector("#processing-gain").click()');
  await until('test settings saved', () => before.evaluate('document.querySelector("#processing-gain").checked === false'));
  // These preferences can already be present in a profile that has opened a newer build.
  await before.evaluate(`localStorage.setItem('voiceroom.peer-volume.v1.smoke-existing-contact', '172');
    localStorage.setItem('voiceroom.mic-threshold.v1', '-38');
    localStorage.setItem(${JSON.stringify('voiceroom.room-mic.v1.' + secret)}, 'on');
    localStorage.setItem('voiceroom.push-to-talk.v1', '{"enabled":false,"key":"F9"}');`);
  const savedPrefs = `['voiceroom.settings.v1', 'voiceroom.audio-processing.v1', 'voiceroom.push-to-talk.v1',
    'voiceroom.peer-volume.v1.smoke-existing-contact', 'voiceroom.mic-threshold.v1'].map(key => localStorage.getItem(key))`;
  const previous = await before.evaluate(savedPrefs);
  await until('publisher ready', () => seeder.evaluate('!!document.querySelector("#update-manifest")'));
  await seeder.selectFile('#update-manifest', sidecar);
  await until('automatic P2P starts', () => before.evaluate('document.querySelector(".updates-panel progress")?.value >= 1'), 90000);
  console.log(`PASS: installed ${baseline} starts the signed P2P download automatically`);
  await until('automatic download completes', async () => (await before.text()).includes('Обновить до ' + pkg.version), 330000);
  await before.click('Обновить до ' + pkg.version);
  const { createHash } = require('node:crypto');
  const expectedAsar = await fileHash(path.join(path.dirname(next.setup), 'win-unpacked', 'resources', 'app.asar'));
  await until('NSIS replaced application on disk', async () => {
    try {
      const current = await fs.readFile(path.join(installed, 'resources', 'app.asar'));
      return createHash('sha256').update(current).digest('hex') === expectedAsar;
    } catch { return false; }
  }, 90000);
  const after = await connect(restartPort, pkg.version);
  await until('automatic room return and seeding', async () => {
    const ui = await after.text();
    return ui.includes('Раздающий') && ui.includes('Выключить микрофон') &&
      ui.includes('Остановить раздачу ' + pkg.version);
  }, 90000);
  const restored = await after.evaluate(savedPrefs);
  if (JSON.stringify(restored) !== JSON.stringify(previous)) throw new Error('Profile settings changed during installation');
  if (!await after.evaluate('document.querySelector("#mic-threshold")?.value === "-38"')) throw new Error('Threshold not restored in room');
  console.log('PASS: real NSIS install, restart, room return, restored microphone state and auto-seed');

  await after.evaluate(`(() => {
    const createGain = AudioContext.prototype.createGain;
    AudioContext.prototype.createGain = function () {
      const output = createGain.call(this);
      window.smokeOutput = output;
      return output;
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.srcObject instanceof MediaStream) window.smokePlayer = this;
      return play.call(this);
    };
  })()`);
  await seeder.click('Включить микрофон');
  await until('remote volume default and native playback', () => after.evaluate(`(() => {
    const range = document.querySelector('.volume input');
    return range?.min === '0' && range?.max === '200' && range?.value === '100' &&
      window.smokePlayer?.volume === 1 && !window.smokePlayer.muted &&
      !window.smokePlayer.paused && window.smokePlayer.currentTime > 0;
  })()`));
  await after.input('.volume input', '200');
  await until('gain reaches 2×', () => after.evaluate('window.smokeOutput.gain.value > 1.99'));
  await after.input('.volume input', '0');
  await until('gain and native playback reach silence',
    () => after.evaluate('window.smokeOutput.gain.value < 0.001 && window.smokePlayer.muted'));
  console.log('PASS: peer volume 100% by default, 200% = 2× gain, 0% = silence');

  await seeder.click('Остановить раздачу ' + pkg.version);
  // The initial seeder remains on the older version. Its new download can only
  // come from the upgraded peer, over the connection the test already verified.
  await until('updated client serves update to the original peer',
    () => seeder.evaluate('document.querySelector(".updates-panel progress")?.value >= 1'), 45000);
  await seeder.click('Отменить скачивание');
  console.log('PASS: upgraded client sends verified installer chunks to another peer');

  await after.click('Выйти');
  await after.click('Войти');
  await until('saved volume on room rejoin', () => after.evaluate('document.querySelector(".volume input")?.value === "0"'), 90000);
  await after.close();
  await until('upgraded process exit', async () => {
    try { await fetch(`http://127.0.0.1:${restartPort}/json/list`); return false; }
    catch { return true; }
  });
  start(installedExe, []);
  const reopened = await connect(restartPort, pkg.version);
  await reopened.click('Войти');
  await until('saved volume after application restart', () => reopened.evaluate('document.querySelector(".volume input")?.value === "0"'), 90000);
  console.log('PASS: peer volume retained after room rejoin and a full process restart');
} catch (error) {
  for (const log of ['startup.txt', baseline + '.log', pkg.version + '.log']) {
    try { console.log(log + ':\n' + (await fs.readFile(path.join(fixture, log), 'utf8')).slice(-1600)); }
    catch {}
  }
  throw error;
} finally {
  for (const client of clients.reverse()) await client.close().catch(() => {});
  await delay(1200);
  for (const child of processes) if (child.exitCode === null) child.kill();
  if (path.dirname(fixture) === release && path.basename(fixture).startsWith('nsis-smoke-')) {
    try {
      await fs.access(uninstaller);
      await run(uninstaller, ['/S', '_?=' + installed], {
        argv0: `"${uninstaller}"`, windowsVerbatimArguments: true
      });
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('Test uninstall:', error.message);
    }
    await fs.rm(fixture, { recursive: true, force: true, maxRetries: 6, retryDelay: 350 });
  }
}
