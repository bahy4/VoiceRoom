// Optional Windows integration test. Uses synthetic microphones and the real signaling network.
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomInt } from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { chunkBytes, installerName } = require('../electron/update-format.cjs');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const previousExe = process.argv.find(arg => arg.startsWith('--upgrade-from='))?.slice('--upgrade-from='.length);
const currentExe = process.argv.find(arg => arg.startsWith('--current-exe='))?.slice('--current-exe='.length);
const signedUpdate = process.argv.find(arg => arg.startsWith('--test-update='))?.slice('--test-update='.length);
const bootstrapExe = process.argv.find(arg => arg.startsWith('--bootstrap='))?.slice('--bootstrap='.length);
const portable = process.argv.includes('--portable');
const packaged = Boolean(currentExe) || portable || process.argv.includes('--packaged');
const electron = currentExe ? path.resolve(root, currentExe)
  : portable ? path.join(root, 'release', `VoiceRoom-${version}-Portable.exe`)
  : packaged ? path.join(root, 'release', 'win-unpacked', 'VoiceRoom.exe')
  : path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const runId = Date.now().toString(36);
const portBase = randomInt(20000, 40000);
const strategy = process.argv.includes('--torrent') ? 'torrent' : 'nostr';
const audioTools = process.argv.includes('--audio-tools');
const playback = process.argv.includes('--playback');
const voiceRelay = process.argv.includes('--voice-relay');
const clients = [];
let testReceiver;

async function until(fn, description, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await delay(350);
  }
  throw new Error('Timeout: ' + description);
}

async function launch(index, initialize = true, previous = false, testApp) {
  const port = portBase + index;
  const executable = testApp ? path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
    : previous ? path.resolve(root, previousExe) : electron;
  const child = spawn(executable, [
    ...(testApp ? [testApp] : packaged || previous ? [] : [root]),
    `--profile=smoke-${runId}-${index}`, `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1', '--use-fake-device-for-media-stream'
  ], { windowsHide: !audioTools, stdio: ['ignore', 'ignore', 'pipe'] });
  let startup = '';
  child.stderr.on('data', chunk => { startup = (startup + chunk).slice(-2000); });
  const client = { child, socket: undefined };
  clients.push(client);
  const target = await until(async () => {
    if (child.exitCode !== null) throw new Error(`Electron exited with ${child.exitCode}: ${startup}`);
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return tabs.find(tab => tab.url === 'voiceroom-app://local/');
    } catch { return false; }
  }, 'Electron renderer', portable || previous ? 90000 : 25000);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  client.socket = socket;
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  async function command(method, params = {}) {
    const id = ++nextId;
    const result = await new Promise(resolve => {
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    if (result.error || result.result?.exceptionDetails) throw new Error('Renderer evaluation failed');
    return result.result;
  }
  async function evaluate(expression) {
    const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    return result.result.value;
  }
  async function selectFile(selector, file) {
    const { root } = await command('DOM.getDocument');
    const { nodeId } = await command('DOM.querySelector', { nodeId: root.nodeId, selector });
    await command('DOM.setFileInputFiles', { nodeId, files: [file] });
  }
  async function input(selector, value) {
    await evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      const prototype = Object.getPrototypeOf(element);
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, ${JSON.stringify(value)});
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }
  async function click(text) {
    const success = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(text)});
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`);
    if (!success) throw new Error('Button unavailable: ' + text);
    await delay(200);
  }
  const body = () => evaluate('document.body.innerText');
  await until(() => evaluate('!!document.querySelector("#username") && !!window.voiceRoom && isSecureContext'), 'initial UI');
  if (initialize) {
    await input('#username', index === 1 ? 'Тест А' : 'Тест Б');
    await click('Сохранить имя');
    if (strategy === 'torrent') await input('#strategy', 'torrent');
  }
  async function close() {
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    await evaluate('setTimeout(() => window.close(), 100)').catch(() => {});
    try { await until(exited, 'application process closed', 20000); }
    catch {
      child.kill();
      await until(exited, 'test process stopped', 5000);
    } finally { socket.close(); }
  }
  return { command, evaluate, input, selectFile, click, body, close, pid: child.pid };
}

async function checkMicTest(client) {
  await client.evaluate(`(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      const stream = await capture(constraints);
      window.smokeMic = stream.getAudioTracks()[0];
      return stream;
    };
    const addTrack = RTCPeerConnection.prototype.addTrack;
    RTCPeerConnection.prototype.addTrack = function (track, ...streams) {
      if (track === window.smokeMic) window.smokeSender = track;
      return addTrack.call(this, track, ...streams);
    };
    const createSource = AudioContext.prototype.createMediaStreamSource;
    AudioContext.prototype.createMediaStreamSource = function (stream) {
      if (stream.getAudioTracks()[0] === window.smokeMic) window.smokeMonitor = stream.getAudioTracks()[0];
      return createSource.call(this, stream);
    };
  })()`);
  await client.click('Проверить микрофон');
  await until(() => client.evaluate('document.querySelector(".mic-test [aria-label=\\"Уровень микрофона\\"]")?.textContent.includes("дБFS")'), 'local microphone level');
  await client.click('Слушать себя');
  await until(() => client.evaluate('!!document.querySelector(".mic-test [aria-pressed=true]")'), 'local monitoring');
  await client.evaluate('window.smokePreviousMic = window.smokeMic; document.querySelector("#processing-noise").click()');
  await until(() => client.evaluate(`window.smokePreviousMic.readyState === 'ended' &&
    window.smokeMic.getSettings().noiseSuppression === false`), 'updated preview processing');
  await client.evaluate('document.querySelector("#processing-noise").click()');
  await until(() => client.evaluate('window.smokeMic.getSettings().noiseSuppression === true'), 'restored preview processing');
  await client.click('Остановить тест');
  await until(() => client.evaluate('window.smokeMic.readyState === "ended"'), 'local microphone released');
  console.log('PASS: local microphone level, opt-in monitor, processing changes and capture cleanup');
}

async function observePlayback(client) {
  await client.evaluate(`(() => {
    const outputs = new Map();
    const inputs = new Map();
    const tracks = new Map();
    const players = new Set();
    const peers = new Set();
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (target, ...args) {
      const result = connect.call(this, target, ...args);
      if (this instanceof MediaStreamAudioSourceNode && target instanceof AnalyserNode) {
        tracks.set(target, this.mediaStream.getAudioTracks()[0]);
      }
      if (this instanceof AnalyserNode && target instanceof GainNode) inputs.set(target, this);
      if (this instanceof GainNode && target === this.context.destination) {
        const analyser = this.context.createAnalyser();
        connect.call(this, analyser);
        outputs.set(this, analyser);
      }
      return result;
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.srcObject instanceof MediaStream) players.add(this);
      return play.call(this);
    };
    const getStats = RTCPeerConnection.prototype.getStats;
    RTCPeerConnection.prototype.getStats = function (...args) {
      peers.add(this);
      return getStats.apply(this, args);
    };
    const readSamples = AnalyserNode.prototype.getFloatTimeDomainData;
    AnalyserNode.prototype.getFloatTimeDomainData = function (samples) {
      if (window.smokeBlockWebAudio) samples.fill(0);
      else readSamples.call(this, samples);
    };
    const rms = analyser => {
      if (!analyser) return 0;
      const samples = new Float32Array(analyser.fftSize);
      readSamples.call(analyser, samples);
      return Math.sqrt(samples.reduce((total, sample) => total + sample * sample, 0) / samples.length);
    };
    window.readPlayback = () => {
      const remoteTracks = new Set([...players].flatMap(player => player.srcObject?.getAudioTracks() ?? []));
      const pcm = [...outputs].flatMap(([output, analyser]) => {
        const input = inputs.get(output);
        if (!remoteTracks.has(tracks.get(input))) return [];
        return [{ input: rms(input), output: rms(analyser), gain: output.gain.value }];
      });
      return {
        pcm,
        players: [...players].filter(player => player.srcObject && !player.paused && player.readyState >= 2 &&
          player.currentTime > 0).map(player => ({ muted: player.muted, volume: player.volume })),
      };
    };
    window.startPlaybackTone = async () => {
      const sender = [...peers].flatMap(peer => peer.getSenders()).find(sender => sender.track?.kind === 'audio');
      if (!sender) throw new Error('No sender to test playback');
      const original = sender.track;
      const context = new AudioContext();
      const signal = context.createOscillator();
      signal.frequency.value = 780;
      const level = context.createGain();
      level.gain.value = 0.08;
      const destination = context.createMediaStreamDestination();
      destination.channelCount = 1;
      signal.connect(level).connect(destination);
      const track = destination.stream.getAudioTracks()[0];
      await context.resume();
      signal.start();
      await sender.replaceTrack(track);
      window.stopPlaybackTone = async () => {
        await sender.replaceTrack(original);
        track.stop();
        await context.close();
      };
    };
  })()`);
}

async function checkPlayback(sender, client) {
  const status = () => client.evaluate('window.readPlayback()');
  await sender.evaluate('window.startPlaybackTone()');
  try {
    await until(async () => {
      const result = await status();
      return result.players.some(player => !player.muted && player.volume === 1) &&
        result.pcm.some(pcm => pcm.input > 0.02 && pcm.output < 0.001);
    }, 'incoming PCM and native playback at 100%', 12000);
    await client.input('.volume input', '200');
    await until(async () => {
      const result = await status();
      return result.players.some(player => !player.muted && player.volume < 0.001) &&
        result.pcm.some(pcm => pcm.input > 0.02 && pcm.gain > 1.99 && pcm.output > pcm.input * 1.8);
    }, 'boost doubles the rendered PCM amplitude', 12000);
    await client.click('Выключить звук');
    await until(async () => {
      const result = await status();
      return result.players.some(player => player.muted) && result.pcm.every(pcm => pcm.output < 0.001);
    }, 'global mute silences both playback paths');
    await client.click('Включить звук');
    await client.evaluate('window.smokeBlockWebAudio = true');
    await until(async () => {
      const result = await status();
      return result.players.some(player => !player.muted && player.volume === 1) &&
        result.pcm.every(pcm => pcm.output < 0.001);
    }, 'native playback recovers when the boost path loses its signal');
    console.log('PASS: incoming PCM, native playback, 2× gain, mute and native fallback');
  } catch (error) {
    console.log('Playback:', JSON.stringify(await status()));
    console.log(await client.evaluate('document.querySelector(".participants").innerText'));
    console.log(await client.evaluate('document.querySelector(".journal").innerText.split("\\n").slice(0, 30).join("\\n")'));
    throw error;
  } finally {
    await client.evaluate('window.smokeBlockWebAudio = false');
    await client.input('.volume input', '100');
    await sender.evaluate('window.stopPlaybackTone()');
  }
}

async function configureRelayFixture(client, label, blocked = '', frequency = 0) {
  await client.input('#username', label);
  await client.click('Сохранить имя');
  await client.evaluate(`(() => {
    const own = ${JSON.stringify(label)};
    const blocked = ${JSON.stringify(blocked)};
    window.blockRelayTestPair = Boolean(blocked);
    window.relayTestRejections = 0;
    const tag = 'a=x-voiceroom-smoke:';
    const prototype = RTCPeerConnection.prototype;
    const originalLocal = Object.getOwnPropertyDescriptor(prototype, 'localDescription');
    Object.defineProperty(prototype, 'localDescription', { ...originalLocal, get() {
      const description = originalLocal.get.call(this);
      if (!description?.sdp) return description;
      return new RTCSessionDescription({ type: description.type,
        sdp: description.sdp.replace(/^m=/m, tag + own + '\\r\\nm=') });
    } });
    const originalRemote = prototype.setRemoteDescription;
    prototype.setRemoteDescription = function (description) {
      if (window.blockRelayTestPair && description?.sdp.includes(tag + blocked + '\\r\\n')) {
        window.relayTestRejections++;
        return Promise.reject(new DOMException('Simulated direct network failure', 'OperationError'));
      }
      return originalRemote.call(this, description);
    };
    if (${frequency}) navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      const level = context.createGain();
      const destination = context.createMediaStreamDestination();
      destination.channelCount = 1;
      oscillator.frequency.value = ${frequency};
      level.gain.value = 0.08;
      oscillator.connect(level).connect(destination);
      await context.resume();
      oscillator.start();
      return destination.stream;
    };
  })()`);
}

async function checkVoiceRelay(a) {
  const [b, first, second] = await Promise.all([launch(2), launch(3), launch(4)]);
  const endpoints = [a, b];
  const intermediaries = [first, second];
  const labels = ['EndpointA', 'EndpointB', 'RelayOne', 'RelayTwo'];
  const everyone = [...endpoints, ...intermediaries];
  const contacts = client => client.evaluate(`[...document.querySelectorAll('.participant')].map(row => ({
    name: row.querySelector('strong').textContent, route: row.querySelector('.route').textContent
  }))`);
  const find = (label, rows) => rows.find(row => row.name === label);
  const mutual = async pattern => {
    const [left, right] = await Promise.all(endpoints.map(contacts));
    const routes = [find(labels[1], left)?.route, find(labels[0], right)?.route];
    return routes.every(route => route && pattern.test(route)) ? routes : false;
  };
  const audible = async () => (await Promise.all(endpoints.map(client => client.evaluate('window.readPlayback()'))))
    .every(result => result.pcm.some(pcm => pcm.input > 0.02) &&
      result.players.filter(player => !player.muted && player.volume > 0.01).length === 1);
  try {
    assert.ok((await Promise.all(everyone.map(client => client.evaluate('document.querySelector("#voice-relay").checked'))))
      .every(Boolean), 'new profiles allow voice forwarding by default');
    await a.evaluate('document.querySelector("#voice-relay").click()');
    await a.evaluate('location.reload()');
    await until(() => a.evaluate('document.querySelector("#voice-relay")?.checked === false'),
      'explicit relay opt-out survives reload');
    await Promise.all([
      configureRelayFixture(a, labels[0], labels[1], 470),
      configureRelayFixture(b, labels[1], labels[0], 780),
      configureRelayFixture(first, labels[2]),
      configureRelayFixture(second, labels[3])
    ]);
    await Promise.all(endpoints.map(observePlayback));
    await first.input('#new-room', 'Проверка маршрута');
    await first.click('Создать комнату');
    const room = await first.evaluate('JSON.parse(localStorage.getItem("voiceroom.settings.v1")).rooms[0]');
    await first.click('Войти');
    for (const client of [second, ...endpoints]) {
      await client.input('#invitation', 'voiceroom://join/v1/' + room.secret);
      await client.click('Сохранить и войти');
    }
    await until(async () => (await Promise.all(intermediaries.map(contacts))).every(rows => rows.length === 3),
      'both relay candidates have direct connections to three peers', 90000);
    const routes = await until(() => mutual(/^Через участника/), 'two endpoints discover each other through a relay', 45000);
    assert.ok((await a.evaluate('window.relayTestRejections')) + (await b.evaluate('window.relayTestRejections')) > 0,
      'the direct connection was blocked in the fixture');
    await Promise.all(endpoints.map(client => client.click('Включить микрофон')));
    await until(audible, 'decoded voice reaches both endpoints through one hop', 45000);
    console.log('PASS: two endpoints receive decoded voice through connected participants while direct negotiation is blocked');
    await b.click('Выключить микрофон');
    await until(async () => {
      const receivedByA = await a.evaluate('window.readPlayback()');
      return receivedByA.pcm.length > 0 && receivedByA.pcm.every(pcm => pcm.input < 0.001);
    }, 'forwarded voice follows the sender microphone mute');
    await b.click('Включить микрофон');
    await until(audible, 'forwarded voice resumes with the sender microphone');

    const activeIndex = routes[0].includes(labels[2]) ? 0 : 1;
    const active = intermediaries[activeIndex];
    await active.click('Выключить звук');
    await delay(1500);
    assert.ok(await audible(), 'muting the relay speakers leaves forwarded audio intact');
    const remaining = labels[3 - activeIndex];
    await until(async () => (await Promise.all(endpoints.map(contacts)))
      .every(rows => find(remaining, rows)?.route === 'Прямое P2P'), 'alternate relay is directly reachable from both endpoints', 90000);
    await active.click('Выйти');
    await until(() => mutual(new RegExp(remaining)), 'the remaining relay takes over both directions', 45000);
    await until(audible, 'decoded voice reaches both endpoints after relay departure', 45000);
    console.log('PASS: the relay can mute its speakers, and another participant takes over after it leaves');

    await Promise.all(endpoints.map(client => client.evaluate('window.blockRelayTestPair = false')));
    await until(() => mutual(/^Прямое P2P$/), 'direct link recovers while relay is active', 120000);
    await until(audible, 'direct voice resumes with a single playback track', 45000);
    await until(async () => !(await intermediaries[1 - activeIndex].body()).includes('сейчас пересылает голос'),
      'the intermediary releases the forwarded tracks');
    console.log('PASS: direct P2P recovery takes priority, and duplicate forwarding is released');
  } catch (error) {
    for (const [index, client] of everyone.entries()) {
      console.log(labels[index] + ':', await contacts(client).catch(() => []));
      console.log(await client.evaluate('document.querySelector(".journal").innerText.split("\\n").slice(0, 36).join("\\n")').catch(() => ''));
    }
    throw error;
  }
}

async function startRoomMonitoring(client) {
  await client.click('Слушать себя');
  await until(() => client.evaluate(`window.smokeMic?.readyState === "ended" &&
    !!document.querySelector(".controls [aria-pressed=true]")`), 'monitoring does not arm a muted microphone');
}

async function checkMicThreshold(client) {
  await client.evaluate(`(() => {
    const read = AnalyserNode.prototype.getFloatTimeDomainData;
    window.restoreMicAnalyser = () => { AnalyserNode.prototype.getFloatTimeDomainData = read; };
    window.testGateRms = 0.05;
    AnalyserNode.prototype.getFloatTimeDomainData = function (samples) {
      if (this.fftSize === 1024) samples.fill(window.testGateRms);
      else read.call(this, samples);
    };
  })()`);
  try {
    await client.input('#mic-threshold', '0');
    await until(() => client.evaluate(`!window.smokeSender.enabled &&
      window.smokeMonitor === window.smokeSender && document.body.innerText.includes('Ожидание сигнала выше порога')`),
    'closed gate mutes the monitored outgoing track');
    await client.input('#mic-threshold', '-40');
    await until(() => client.evaluate('window.smokeSender.enabled'), 'signal above threshold opens transmission');
    await client.evaluate('window.testGateRms = 0');
    await until(() => client.evaluate('!window.smokeSender.enabled'), 'silence below threshold closes transmission');
    await client.click('Выключить микрофон');
    await client.evaluate('window.testGateRms = 0.5');
    await client.input('#mic-threshold', '-60');
    await until(() => client.evaluate('!window.smokeSender.enabled'), 'threshold cannot reopen manually muted microphone');
  } finally { await client.evaluate('window.restoreMicAnalyser()'); }
  await client.click('Включить микрофон');
  console.log('PASS: adjustable gate opens and closes actual sender and monitor; manual mute takes priority');
}

async function checkPushToTalk(peer, client) {
  await client.input('#mic-threshold', '-20');
  await client.click('Войти');
  await until(() => client.evaluate(`[...document.querySelectorAll("button")]
    .some(button => button.textContent === "Включить микрофон" && !button.disabled)`), 'muted microphone stays off after rejoin');
  await startRoomMonitoring(client);
  await client.evaluate('document.querySelector("#ptt-enabled").click()');
  await client.evaluate('document.querySelector("#ptt-key").click()');
  await until(() => client.evaluate('document.querySelector("#ptt-key").getAttribute("aria-pressed") === "true"'), 'button binding starts');
  await client.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F9', code: 'F9', windowsVirtualKeyCode: 120 });
  await client.command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F9', code: 'F9', windowsVirtualKeyCode: 120 });
  await until(() => client.evaluate('document.querySelector("#ptt-key").textContent === "F9"'), 'keyboard binding selected');
  await client.click('Включить рацию');
  await until(() => client.evaluate(`window.smokeMic === window.smokeSender &&
    window.smokeMic.readyState === 'live' && !window.smokeMic.enabled`), 'armed but muted with local monitoring');
  await client.evaluate('document.querySelector("#ptt-key").click()');
  const point = await client.evaluate(`(() => {
    const button = document.querySelector('#ptt-key');
    button.scrollIntoView({ block: 'center' });
    const rect = button.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  await client.command('Input.dispatchMouseEvent', { ...point, type: 'mousePressed', button: 'back', buttons: 8, clickCount: 1 });
  await client.command('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', button: 'back', buttons: 0, clickCount: 1 });
  await until(() => client.evaluate('document.querySelector("#ptt-key").textContent === "Боковая кнопка мыши 1"'), 'side mouse button selected');
  await until(() => client.evaluate(`document.body.innerText.includes('Выключить рацию') && !window.smokeSender.enabled`),
    'rebind stays armed and silent');
  await client.click('Выйти');
  await until(() => client.evaluate('window.smokeMic.readyState === "ended"'), 'leaving releases capture');
  await client.click('Войти');
  await until(() => client.evaluate(`window.smokeMic?.readyState === 'live' && !window.smokeMic.enabled &&
    document.body.innerText.includes('Выключить рацию')`), 'walkie-talkie rearms silently on rejoin');
  await until(() => client.evaluate('window.smokeMic === window.smokeSender'),
    'rearmed radio track attached to the reconnected peer', 90000);
  await client.click('Слушать себя');
  await until(async () => (await peer.body()).includes('Тест Б'), 'push-to-talk peer rejoined');
  const keyTest = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(root, 'scripts', 'smoke-ptt-key.ps1'), '-FocusProcessId', String(peer.pid), '-Binding', 'Mouse4'
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  const keyFinished = new Promise((resolve, reject) => {
    keyTest.once('error', reject);
    keyTest.once('exit', code => code === 0 ? resolve() : reject(new Error(`Global key test exited with ${code}`)));
  });
  await Promise.all([keyFinished, until(async () =>
    await client.evaluate('window.smokeSender.enabled && !document.hasFocus()') &&
    await peer.evaluate('/Микрофон включён|Говорит/.test(document.querySelector(".person-text span")?.textContent ?? "")'),
  'held key transmits with another window focused')]);
  await until(async () => await client.evaluate('!window.smokeSender.enabled && !window.smokeMic.enabled') &&
    await peer.evaluate('document.querySelector(".person-text span")?.textContent.includes("Микрофон выключен")'),
  'key release mutes microphone');
  await client.evaluate('document.querySelector("#ptt-enabled").click()');
  await until(() => client.evaluate(`window.smokeMic.readyState === 'ended' &&
    document.body.innerText.includes('Включить микрофон')`), 'leaving walkie-talkie mode keeps microphone mute');
  await client.evaluate('document.querySelector("#ptt-enabled").click()');
  await client.click('Выйти');
  await until(() => client.evaluate('window.smokeMic.readyState === "ended"'), 'Push-to-talk capture released');
  console.log('PASS: live walkie mode and rebinding, silent rearm on rejoin, global Mouse4 hold and release');
}

async function checkResumeFiles(directory, source, manifest) {
  const { createUpdates } = require('../electron/updates.cjs');
  const open = () => createUpdates(directory, '0.0.0', () => {}, directory);
  const partial = path.join(directory, `${manifest.version}-${manifest.sha256}.part`);
  const first = open();
  const { id, offset } = await first.begin(manifest);
  assert.equal(offset, 0);
  const installer = await fs.open(source);
  const bytes = Buffer.alloc(chunkBytes);
  try { assert.equal((await installer.read(bytes, 0, bytes.length, 0)).bytesRead, bytes.length); }
  finally { await installer.close(); }
  await first.append(id, bytes);
  await first.cancel(id);
  await fs.appendFile(partial, Buffer.alloc(17));

  const restarted = open();
  const resumed = await restarted.begin(manifest);
  assert.equal(resumed.offset, chunkBytes);
  assert.equal((await fs.stat(partial)).size, chunkBytes);
  await restarted.cancel(resumed.id);

  await fs.copyFile(source, partial);
  const file = await fs.open(partial, 'r+');
  try { await file.write(Buffer.from([bytes[0] ^ 1]), 0, 1, 0); }
  finally { await file.close(); }
  const corrupted = await restarted.begin(manifest);
  assert.equal(corrupted.offset, manifest.bytes);
  await assert.rejects(restarted.finish(corrupted.id), /integrity check failed/);
  assert.equal(await restarted.ready(), null);
  const retry = await restarted.begin(manifest);
  assert.equal(retry.offset, 0);
  await restarted.cancel(retry.id);

  const destination = path.join(directory, installerName(manifest.version));
  await fs.rm(partial);
  await fs.copyFile(source, destination);
  await fs.writeFile(path.join(directory, 'ready.pending.json'), JSON.stringify(manifest));
  const recovered = await restarted.begin(manifest);
  assert.equal(recovered.offset, manifest.bytes);
  assert.deepEqual(await restarted.finish(recovered.id), manifest);
  assert.deepEqual(await restarted.ready(), manifest);
  console.log('PASS: incomplete block trimmed, damaged partial rejected, interrupted finalization recovered');
}

async function checkUpdateTransport(seeder, file) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const releaseDir = path.resolve(root, 'release');
  testReceiver = mkdtempSync(path.join(releaseDir, 'update-smoke-'));
  await checkResumeFiles(path.join(testReceiver, 'partial-check'), file.replace(/\.update\.json$/, '.exe'), manifest);
  cpSync(path.join(root, 'electron'), path.join(testReceiver, 'electron'), { recursive: true });
  cpSync(path.join(root, 'dist'), path.join(testReceiver, 'dist'), { recursive: true });
  const packageData = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  writeFileSync(path.join(testReceiver, 'package.json'), JSON.stringify({ ...packageData, version: '0.0.0' }));
  const launchRecord = path.join(testReceiver, 'installer-launch.json');
  // Keep the installed copy intact. The test receiver records the verified launch request.
  writeFileSync(path.join(testReceiver, 'electron', 'install-update.cjs'),
    `const fs = require('node:fs/promises');
     module.exports = { launchInstaller: file => fs.writeFile(${JSON.stringify(launchRecord)}, JSON.stringify({file})) };`);
  writeFileSync(path.join(testReceiver, 'electron', 'github-updates.cjs'),
    'module.exports.createGithubUpdates = () => ({ checkGithub: async () => null, cancelGithub() {} });\n');
  const updatesPath = path.join(testReceiver, 'electron', 'updates.cjs');
  const offsetLog = path.join(testReceiver, 'offsets.txt');
  const failureMarker = path.join(testReceiver, 'simulated-failure.txt');
  const failureBlocks = 128;
  const failureOffset = failureBlocks * chunkBytes;
  const offsets = () => readFileSync(offsetLog, 'utf8').trim().split('\n').map(Number);
  writeFileSync(updatesPath, `${readFileSync(updatesPath, 'utf8')}
    const smokeIo = require('node:fs');
    const createRealUpdates = module.exports.createUpdates;
    module.exports.createUpdates = (...args) => {
      const updates = createRealUpdates(...args);
      const begin = updates.begin;
      const append = updates.append;
      let written = 0;
      updates.begin = async value => {
        const started = await begin(value);
        smokeIo.appendFileSync(${JSON.stringify(offsetLog)}, started.offset + '\\n');
        return started;
      };
      updates.append = async (...chunk) => {
        await append(...chunk);
        if (++written === ${failureBlocks} && !smokeIo.existsSync(${JSON.stringify(failureMarker)})) {
          smokeIo.writeFileSync(${JSON.stringify(failureMarker)}, 'failure injected');
          throw new Error('Simulated one-time failure after saving multiple blocks');
        }
      };
      return updates;
    };`);
  let receiver = await launch(2, true, false, testReceiver);
  const invalid = { ...manifest, sha256: '0'.repeat(64) };
  if (!await receiver.evaluate(`window.voiceRoom.updates.verifyOffer(${JSON.stringify(invalid)})
    .then(() => false, () => true)`)) throw new Error('Tampered manifest was accepted');

  await seeder.input('#new-room', 'Обновление в комнате');
  await seeder.click('Создать комнату');
  const { secret } = await seeder.evaluate('JSON.parse(localStorage.getItem("voiceroom.settings.v1")).rooms[0]');
  await seeder.click('Войти');
  if (!bootstrapExe) {
    await until(() => seeder.evaluate('!!document.querySelector("#update-manifest")'), 'publisher ready');
    await seeder.selectFile('#update-manifest', file);
  }
  await until(async () => (await seeder.body()).includes('Остановить раздачу ' + manifest.version), 'seeding');
  await receiver.input('#invitation', 'voiceroom://join/v1/' + secret);
  await receiver.click('Сохранить и войти');
  await until(async () => (await receiver.body()).includes('VoiceRoom автоматически продолжит загрузку'),
    'first transfer fails and promises auto-retry', 45000);
  for (const client of [seeder, receiver]) {
    await until(() => client.evaluate(`[...document.querySelectorAll('button')]
      .some(b => b.textContent === 'Включить микрофон' && !b.disabled)`), 'microphone ready');
    await client.click('Включить микрофон');
  }
  await until(async () => (await seeder.body()).includes('audio/opus / audio/opus') &&
    (await receiver.body()).includes('audio/opus / audio/opus'), 'voice before update transfer');
  await until(() => receiver.evaluate(`document.querySelector(".updates-panel progress")?.value >
    ${Math.floor(100 * failureOffset / manifest.bytes)}`), 'transfer continues without clicking', 45000).catch(async error => {
    console.log(await receiver.evaluate('document.querySelector(".updates-panel")?.innerText'));
    throw error;
  });
  assert.deepEqual(offsets().slice(0, 2), [0, failureOffset]);
  console.log(`PASS: automatic retry resumes at byte ${failureOffset}`);
  await receiver.click('Отменить скачивание');
  await until(async () => (await receiver.body()).includes('Скачивание отменено.'), 'transfer cancelled cleanly');
  await receiver.close();
  receiver = await launch(2, false, false, testReceiver);
  await receiver.click('Войти');
  await until(() => offsets().length >= 3, 'transfer resumes after reopening the receiver', 45000);
  assert.ok(offsets()[2] > failureOffset, 'restarted process offered the saved offset');
  console.log(`PASS: full process restart resumes at byte ${offsets()[2]}`);
  await until(() => receiver.evaluate(`document.querySelector(".updates-panel progress")?.value >= 2 &&
    document.querySelector(".participants")?.innerText.includes("audio/opus / audio/opus")`),
  'voice reconnects while update transfer continues', 45000);
  const updateLabel = 'Обновить до ' + manifest.version;
  await until(async () => (await receiver.body()).includes(updateLabel),
    'complete signed installer transfer', 330000).catch(async error => {
    console.log(await receiver.evaluate('document.querySelector(".updates-panel")?.innerText'));
    throw error;
  });
  const downloaded = await receiver.evaluate('window.voiceRoom.updates.ready()');
  if (downloaded?.sha256 !== manifest.sha256) throw new Error('Verified installer is missing');
  await receiver.click(updateLabel);
  const launchInfo = JSON.parse(await until(() => {
    try { return readFileSync(launchRecord, 'utf8'); } catch { return false; }
  }, 'verified installer startup request'));
  if (path.basename(launchInfo.file) !== `VoiceRoom-${manifest.version}-Setup.exe`) {
    throw new Error('The launch request used the wrong installer');
  }
  await delay(800);
  const restarted = await launch(2, false);
  await until(async () => (await restarted.body()).includes('Тест А') &&
    (await restarted.body()).includes('Остановить раздачу ' + manifest.version), 'updated client rejoins and seeds');
  console.log(`PASS: automatic verified P2P download (${manifest.bytes} bytes), one-click handoff, rejoin and automatic seeding`);
  await restarted.close();
  await seeder.close();

}

try {
  if (bootstrapExe) {
    const seed = spawn(path.resolve(root, bootstrapExe), ['/S', '--cache-only'],
      { windowsHide: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      seed.once('error', reject);
      seed.once('exit', code => code === 0 ? resolve() : reject(new Error(`Setup staging failed with ${code}`)));
    });
  }
  const a = await launch(1, true, Boolean(previousExe));
  if (voiceRelay) {
    await checkVoiceRelay(a);
  } else if (signedUpdate) {
    await checkUpdateTransport(a, path.resolve(root, signedUpdate));
  } else if (portable) {
    await a.input('#new-room', 'Перезапуск');
    await a.click('Создать комнату');
    const saved = await a.evaluate('JSON.parse(localStorage.getItem("voiceroom.settings.v1")).rooms[0]');
    await a.close();
    const reopened = await launch(1, false);
    const data = await reopened.evaluate('JSON.parse(localStorage.getItem("voiceroom.settings.v1"))');
    if (data.name !== 'Тест А' || data.rooms[0]?.secret !== saved.secret) {
      throw new Error('Portable profile data was not restored');
    }
    console.log('PASS: portable EXE launched and restored name and room after full process restart');
    await reopened.close();
  } else if (process.argv.includes('--relay-failure')) {
    await a.input('#new-room', 'Проверка ретранслятора');
    await a.click('Создать комнату');
    await a.input('#relay-urls', 'wss://127.0.0.1:1');
    await a.click('Сохранить список');
    await a.click('Войти');
    await until(async () => {
      const diagnostics = await a.evaluate('document.querySelector(".diagnostics").innerText');
      return diagnostics.includes('Сокеты: 0/1') &&
        (diagnostics.includes('Закрыт') || diagnostics.includes('Нет активного сокета')) &&
        diagnostics.includes('relay-failed');
    }, 'unavailable relay diagnostic', 45000).catch(async error => {
      console.log(await a.evaluate('document.querySelector(".diagnostics").innerText'));
      throw error;
    });
    console.log('PASS: unavailable relay reported with zero connected sockets');
    await a.click('Выйти');
  } else {
    const b = await launch(2);
    if (playback) await Promise.all([observePlayback(a), observePlayback(b)]);
    console.log('PASS: two Electron renderers, secure application origin and isolated profiles');
    const appVersion = client => client.evaluate('document.querySelector(".version").textContent');
    if (previousExe) {
      const [oldVersion, newVersion] = await Promise.all([appVersion(a), appVersion(b)]);
      if (oldVersion === newVersion) throw new Error('The compatibility test requires two different versions');
      console.log(`Testing mixed versions: ${oldVersion} and ${newVersion}`);
      await a.input('#strategy', strategy === 'nostr' ? 'torrent' : 'nostr');
      await a.input('#relay-urls', 'wss://relay.example.invalid/');
      await a.click('Сохранить список');
      await a.input('#strategy', strategy);
      if (await a.evaluate('!!document.querySelector("#processing-gain")')) {
        await a.evaluate('document.querySelector("#processing-gain").click()');
        await until(() => a.evaluate('!document.querySelector("#processing-gain").checked'), 'previous microphone processing choice');
      }
    }
    if (audioTools) await checkMicTest(b);
    await a.input('#new-room', 'Проверка');
    await a.click('Создать комнату');
    const saved = await a.evaluate('JSON.parse(localStorage.getItem("voiceroom.settings.v1")).rooms[0]');
    if (!saved || saved.secret.length !== 64) throw new Error('Room was not stored');
    await a.click('Войти');
    await b.input('#invitation', 'voiceroom://join/v1/' + saved.secret);
    await b.click('Сохранить и войти');
    console.log('PASS: room generated, saved and imported through the UI');
    await until(async () => (await a.body()).includes('Выключить микрофон') ||
      (await a.evaluate('[...document.querySelectorAll("button")].some(b=>b.textContent==="Включить микрофон"&&!b.disabled)')), 'room ready');
    await until(() => b.evaluate('[...document.querySelectorAll("button")].some(b=>b.textContent==="Включить микрофон"&&!b.disabled)'), 'second room ready');
    await a.click('Включить микрофон');
    if (audioTools) {
      await startRoomMonitoring(b);
    }
    await b.click('Включить микрофон');
    await until(async () => (await a.body()).includes('Выключить микрофон') && (await b.body()).includes('Выключить микрофон'), 'synthetic microphones');
    console.log('PASS: microphone permission and WebRTC audio capture');
    if (audioTools) {
      await until(() => b.evaluate('window.smokeMic === window.smokeSender && window.smokeSender.enabled'),
        'outgoing track is the monitored microphone track');
      await checkMicThreshold(b);
    }
    if (previousExe) {
      const device = await a.evaluate('document.querySelector("#mic option:nth-child(2)")?.value');
      if (device) {
        await a.input('#mic', device);
        await until(() => a.evaluate(`JSON.parse(localStorage.getItem("voiceroom.settings.v1")).micId === ${JSON.stringify(device)}`), 'microphone choice saved');
      }
    }
    const connected = await until(async () => {
      const [left, right] = await Promise.all([a.body(), b.body()]);
      const bitrate = async client => client.evaluate(`(() => {
        const row = [...document.querySelectorAll('.stats dt')].find(el => el.textContent.includes('Битрейт'));
        return row?.nextElementSibling?.textContent?.split('/').map(Number) ?? [];
      })()`);
      const [aRate, bRate] = await Promise.all([bitrate(a), bitrate(b)]);
      return left.includes('Тест Б') && right.includes('Тест А') &&
        left.includes('Прямое P2P') && right.includes('Прямое P2P') &&
        left.includes('audio/opus / audio/opus') && right.includes('audio/opus / audio/opus') &&
        aRate.length === 2 && bRate.length === 2 && [...aRate, ...bRate].every(rate => rate > 0);
    }, 'two-way Opus audio and selected direct ICE pair', 90000).catch(async error => {
      for (const [label, client] of [['А', a], ['Б', b]]) {
        const diagnostic = await client.evaluate('document.querySelector(".diagnostics").innerText');
        console.log(label + ' diagnostics:\n' + diagnostic);
      }
      throw error;
    });
    if (connected) console.log('PASS: discovery, names, actual direct ICE pair and nonzero bidirectional Opus RTP bitrate');
    if (playback) {
      await checkPlayback(a, b);
      if (!previousExe) await checkPlayback(b, a);
    }
    if (previousExe) {
      for (const key of ['echo', 'noise', 'gain']) {
        await b.evaluate(`document.querySelector("#processing-${key}").click()`);
        await until(() => b.evaluate(`(() => {
          const option = document.querySelector("#processing-${key}");
          return !option.checked && option.closest("label").querySelector('[data-applied="false"]') !== null;
        })()`), `applied ${key} toggle`).catch(async error => {
          console.log(await b.evaluate(`[...document.querySelectorAll('.processing-option')]
            .map(el => ({ label: el.innerText, checked: el.querySelector('input').checked }))`));
          console.log(await b.evaluate('document.querySelector(".journal").innerText'));
          throw error;
        });
      }
      await until(() => a.evaluate(`[...document.querySelectorAll('.person-text span')]
        .some(el => el.textContent.includes('Аудиопоток'))`), 'remote audio after processing switches');
      console.log('PASS: all microphone processing switches applied during a mixed-version call');
    }
    if (audioTools) {
      await b.evaluate('window.micBeforeReconnect = window.smokeMic');
      await b.click('Переподключиться');
      await until(() => b.evaluate(`window.micBeforeReconnect.readyState === 'ended' &&
        window.smokeMic !== window.micBeforeReconnect && window.smokeMic.enabled &&
        window.smokeMic.readyState === 'live' && document.body.innerText.includes('Выключить микрофон')`),
      'microphone on state restored on reconnect');
      await b.click('Слушать себя');
      await b.click('Выключить микрофон');
      await until(() => b.evaluate('window.smokeMic === window.smokeMonitor && !window.smokeMic.enabled'),
        'local monitoring mutes with outgoing track');
      await b.click('Выключить прослушивание');
      console.log('PASS: in-room monitoring follows the actual outgoing track and mute');
    }
    await a.click('Выключить микрофон');
    await a.click('Выключить звук');
    await a.click('Выйти');
    await until(async () => (await b.body()).includes('Подключено: 0'), 'peer departure');
    await b.click('Выйти');
    await Promise.all([a.evaluate('location.reload()'), b.evaluate('location.reload()')]);
    await until(() => a.evaluate('document.querySelector("#username")?.value === "Тест А" && document.body.innerText.includes("Проверка")'), 'first profile persisted');
    await until(() => b.evaluate('document.querySelector("#username")?.value === "Тест Б" && document.body.innerText.includes("Комната друзей")'), 'second profile persisted');
    console.log('PASS: names and rooms persisted across renderer reload');
    await a.click('Войти');
    await b.click('Войти');
    await until(async () => (await a.body()).includes('Тест Б') && (await b.body()).includes('Тест А'), 'same room after all left', 90000);
    console.log('PASS: mute, deafen, leave, and reconnect with the saved room');
    if (audioTools) {
      await b.click('Выйти');
      await checkPushToTalk(a, b);
      await b.evaluate('location.reload()');
      await until(() => b.evaluate(`document.querySelector("#ptt-enabled")?.checked &&
        document.querySelector("#ptt-key")?.textContent === "Боковая кнопка мыши 1" &&
        document.querySelector("#mic-threshold")?.value === "-20"`), 'persisted walkie-talkie and threshold settings');
    } else await b.click('Выйти');
    await a.click('Выйти');
    if (previousExe) {
      const previousSettings = await a.evaluate('localStorage.getItem("voiceroom.settings.v1")');
      const previousProcessing = await a.evaluate('localStorage.getItem("voiceroom.audio-processing.v1")');
      await a.close();
      const upgraded = await launch(1, false);
      const persisted = await upgraded.evaluate('localStorage.getItem("voiceroom.settings.v1")');
      if (persisted !== previousSettings || await appVersion(upgraded) !== await appVersion(b)) {
        throw new Error('The new version did not retain the old settings');
      }
      if (previousProcessing && !await upgraded.evaluate(`(() => {
        const store = localStorage.getItem("voiceroom.audio-processing.v1");
        return store === ${JSON.stringify(previousProcessing)} && !document.querySelector("#processing-gain").checked;
      })()`)) throw new Error('The previous microphone processing setting was not retained');
      await until(() => upgraded.evaluate(`document.querySelector("#username").value === "Тест А" &&
        document.querySelector(".room strong")?.textContent === "Проверка" &&
        document.querySelector("#mic").value === JSON.parse(localStorage.getItem("voiceroom.settings.v1")).micId`),
        'legacy profile settings loaded into the updated UI');
      if (!await b.evaluate(`[...document.querySelectorAll('.mic-processing input')]
        .every(input => !input.checked)`)) throw new Error('Processing preferences were reset after reload');
      console.log('PASS: old settings retained across the update and new microphone options retained across reload');
      await upgraded.close();
    }
  }
} finally {
  for (const client of clients) {
    client.socket?.close();
    client.child.kill();
    client.child.stderr.destroy();
  }
  if (testReceiver && path.dirname(testReceiver) === path.resolve(root, 'release') &&
      path.basename(testReceiver).startsWith('update-smoke-')) {
    rmSync(testReceiver, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
