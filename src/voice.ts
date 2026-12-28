import * as nostr from 'trystero';
import * as torrent from '@trystero-p2p/torrent';
import type { Room, RoomError, UserState } from 'trystero';
import { appliedProcessing, Meter, microphoneError, openMicrophone } from './audio';
import type { AppliedProcessing, MicProcessing } from './audio';
import { collectStats, emptyStats } from './stats';
import type { PeerStats } from './stats';
import type { PushToTalkKey, SavedRoom, Settings, Strategy } from './storage';
import { loadPeerVolume, savePeerVolume } from './storage';
import { gateInterval, gateOff, levelDb, VoiceGate } from './voiceGate';
import { isRelayedVoiceMetadata, RoomVoiceRelay } from './voiceRelay';
import type { DirectVoicePeer, RelayedVoice } from './voiceRelay';
import { version } from '../package.json';

// This namespace and the v1 room ID derivation are shared by all compatible clients.
const appId = 'voiceroom/desktop-p2p-2e993b0e-v1';
const strategies = { nostr, torrent };
const maxUsers = 10;
const boostAnchorVolume = 0.0001;
const boostSignalHoldMs = 900;

type Profile = { name: string; mic: boolean };
type LogEntry = { time: string; text: string };
export type RelayView = { label: string; state: string; open: boolean };
export type PeerView = {
  id: string; alias: string; name: string; mic: boolean; speaking: boolean;
  volume: number; audio: boolean; stats: PeerStats | null; via: string | null;
};
export type Snapshot = {
  phase: 'starting' | 'ready' | 'error';
  micOn: boolean; micArmed: boolean; micBusy: boolean; deafened: boolean; speaking: boolean;
  micProcessing: AppliedProcessing;
  pttArmed: boolean;
  monitoring: boolean;
  online: boolean;
  relays: RelayView[]; peers: PeerView[]; logs: LogEntry[];
  audioBlocked: boolean;
  forwarded: number;
};

type Peer = {
  id: string;
  userId: string;
  alias: string;
  pc: RTCPeerConnection | null;
  stats: PeerStats | null;
  counters: Map<string, { bytes: number; timestamp: number }>;
  volume: number;
  speaking: boolean;
  output?: GainNode;
  audio?: HTMLAudioElement;
  meter?: Meter;
  boosted: boolean;
  lastSamplesAt: number;
  stream?: MediaStream;
  sourceStream?: MediaStream;
  blocked?: boolean;
  cleanup?: () => void;
  relayed?: { via: string; name: string; mic: boolean };
};

const errorText: Record<RoomError['code'], string> = {
  'room-full': 'Комната достигла лимита участников.',
  'relay-failed': 'Не удалось подключиться ни к одному ретранслятору.',
  'identity-failed': 'Не удалось создать локальную идентичность.',
  'plugin-failed': 'Ошибка инициализации библиотеки.',
  'decrypt-failed': 'Не удалось расшифровать сигнал. Проверьте приглашение.',
  'peer-connect-failed': 'Сигнализация состоялась, но ICE не смог установить P2P. Возможно, провайдер блокирует прямое соединение. TURN не настроен.',
  'handshake-failed': 'Проверка участника или согласование соединения завершились ошибкой.',
  'peer-error': 'Ошибка P2P-соединения, участник отключён.',
  'banned': 'Доступ к комнате отклонён.'
};

export function relayUrls(settings: Settings): string[] {
  const override = settings.relayOverrides[settings.strategy];
  if (override.length) return override;
  const defaults = strategies[settings.strategy].defaultRelayUrls;
  // All clients use the same fixed set to ensure they share discovery endpoints.
  return defaults.slice(0, settings.strategy === 'nostr' ? 8 : 5);
}

async function deriveRoomId(secret: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('voiceroom/topic/v1\0' + secret));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function relayState(socket?: WebSocket): string {
  if (!socket) return 'Нет активного сокета';
  return ['Подключение', 'Открыт', 'Закрывается', 'Закрыт'][socket.readyState] ?? 'Неизвестно';
}

export class VoiceSession {
  readonly strategy: Strategy;
  private readonly urls: string[];
  private readonly secret: string;
  private name: string;
  private room?: Room;
  private profile?: UserState<Profile>;
  private readonly peers = new Map<string, Peer>();
  private readonly relayedPeers = new Map<string, Peer>();
  private voiceRelay?: RoomVoiceRelay;
  private forwarded = 0;
  private readonly context = new AudioContext();
  private readonly monitorOutput = this.context.createGain();
  private phase: Snapshot['phase'] = 'starting';
  private micStream?: MediaStream;
  private micMeter?: Meter;
  private gateInput?: { track: MediaStreamTrack; meter: Meter; timer: number };
  private readonly gate = new VoiceGate();
  private monitoring = false;
  private micOn = false;
  private micArmed = false;
  private pttArmed = false;
  private pttPressed = false;
  private removePttListener?: () => void;
  private pttTimeout?: number;
  private micBusy = false;
  private micProcessing: Snapshot['micProcessing'] = { echo: null, noise: null, gain: null };
  private deafened = false;
  private speaking = false;
  private closed = false;
  private statsBusy = false;
  private relayViews: RelayView[];
  private logs: LogEntry[] = [];
  private aliasCounter = 0;
  private timers: number[] = [];
  private unsubscribers: (() => void)[] = [];
  private closePromise?: Promise<void>;
  private lastRelayStates = new Map<number, string>();

  constructor(savedRoom: SavedRoom, settings: Settings, private requestedProcessing: MicProcessing,
              private pttKey: PushToTalkKey | null,
              private threshold: number,
              private allowRelay: boolean,
              private readonly update: (snapshot: Snapshot) => void) {
    this.secret = savedRoom.secret;
    this.name = settings.name;
    this.strategy = settings.strategy;
    this.urls = relayUrls(settings);
    this.relayViews = this.urls.map((_, index) => ({ label: `Ретранслятор ${index + 1}`, state: 'Ожидание', open: false }));
    this.monitorOutput.gain.value = 0;
    this.monitorOutput.connect(this.context.destination);
    this.context.onstatechange = () => {
      for (const peer of this.allPeers()) this.applyPeerVolume(peer);
      this.emit();
    };
    void this.context.resume().catch(() => this.log('Не удалось запустить анализатор звука.'));
  }

  snapshot(): Snapshot {
    const peers = this.allPeers().filter(peer => peer.relayed || !this.relayedPeers.has(peer.id));
    return {
      phase: this.phase, micOn: this.micOn, micArmed: this.micArmed, micBusy: this.micBusy, deafened: this.deafened,
      speaking: this.speaking, micProcessing: { ...this.micProcessing }, pttArmed: this.pttArmed,
      monitoring: this.monitoring, online: navigator.onLine,
      relays: this.relayViews, logs: [...this.logs],
      peers: peers.map(peer => {
        const profile = this.profile?.get(peer.userId);
        const intermediary = peer.relayed && this.peers.get(peer.relayed.via);
        const via = intermediary ? this.profile?.get(intermediary.userId)?.name || intermediary.alias : null;
        return {
          id: peer.id, alias: peer.alias, name: (peer.relayed?.name ?? profile?.name)?.slice(0, 40) || 'Имя уточняется',
          mic: peer.relayed?.mic ?? profile?.mic ?? false, speaking: peer.speaking, volume: peer.volume,
          audio: Boolean((peer.output || peer.audio) && peer.stream?.getAudioTracks()
            .some(track => track.readyState === 'live' && !track.muted)),
          stats: peer.stats, via
        };
      }),
      audioBlocked: peers.some(peer => peer.blocked), forwarded: this.forwarded
    };
  }

  private emit() {
    if (!this.closed) this.update(this.snapshot());
  }

  private log(text: string) {
    if (this.closed) return;
    this.logs = [...this.logs.slice(-99), { time: new Date().toISOString(), text }];
    this.emit();
  }

  async start(deviceId: string, enableMic: boolean) {
    this.log('Начато подключение. Микрофон выключен.');
    try {
      const roomId = await deriveRoomId(this.secret);
      if (this.closed) return;
      const room: Room = strategies[this.strategy].joinRoom({
        appId, password: this.secret, maxUsers, identity: 'local',
        maxReceiveBytes: 65536,
        rtcConfig: {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun.cloudflare.com:3478' }
          ],
          iceTransportPolicy: 'all'
        },
        relayConfig: { urls: this.urls, warnOnRelayFailure: false }
      }, roomId);
      this.room = room;
      this.unsubscribers.push(room.onError(error => {
        this.log(`[${error.code}] ${errorText[error.code] ?? 'Ошибка соединения.'}`);
      }));
      this.profile = room.makeUserState<Profile>('profile-v1', { name: '', mic: false }, {
        maxBytes: 512,
        validate: value => Boolean(value && typeof value.name === 'string' &&
          value.name.length <= 40 && typeof value.mic === 'boolean')
      });
      this.unsubscribers.push(
        this.profile.onChange(() => this.emit()),
        room.onPeerJoin(({ peerId, userId }) => this.addPeer(peerId, userId), { replay: true }),
        room.onPeerLeave(({ peerId }) => this.removePeer(peerId)),
        room.onPeerStream((stream, { peerId, metadata }) => {
          if (isRelayedVoiceMetadata(metadata)) this.voiceRelay?.acceptStream(peerId, stream, metadata);
          else this.receiveStream(peerId, stream);
        }, { replay: true })
      );
      window.addEventListener('online', this.onNetworkChange);
      window.addEventListener('offline', this.onNetworkChange);
      this.timers.push(window.setInterval(() => this.pollRelays(), 1000));
      this.timers.push(window.setInterval(() => void this.pollStats(), 2000));
      this.timers.push(window.setInterval(() => this.pollMeters(), 120));
      this.timers.push(window.setTimeout(() => {
        if (this.peers.size === 0) this.log('Пока нет подключённых участников. Проверьте приглашение, способ сигнализации и доступность сети.');
      }, 25000));
      const { peerId } = await room.getSelf();
      if (this.closed) return;
      this.voiceRelay = new RoomVoiceRelay(room, peerId, this.allowRelay,
        () => this.directVoicePeers(), (routes, forwarded) => this.syncRelayedPeers(routes, forwarded));
      this.phase = 'ready';
      this.log('Комната готова к обнаружению участников.');
      this.publishProfile();
      this.pollRelays();
      if (enableMic) await this.toggleMic(deviceId);
    } catch {
      if (this.closed) return;
      this.phase = 'error';
      this.log('Не удалось инициализировать комнату. Попробуйте переподключиться.');
    }
  }

  private onNetworkChange = () => {
    this.log(navigator.onLine ? 'Сеть снова доступна. Ожидается восстановление связи.' : 'Сеть стала недоступна.');
  };

  private publishProfile() {
    if (this.profile && !this.closed) {
      const mic = this.pttKey ? this.micOn : this.micArmed;
      void this.profile.set({ name: this.name, mic }).catch(() => this.log('Не удалось передать профиль участникам.'));
    }
  }

  setName(name: string) {
    this.name = name;
    this.publishProfile();
  }

  setAllowRelay(enabled: boolean) {
    this.allowRelay = enabled;
    this.voiceRelay?.setAllowed(enabled);
  }

  private allPeers() {
    return [...this.peers.values(), ...this.relayedPeers.values()];
  }

  private directVoicePeers() {
    const direct = new Map<string, DirectVoicePeer>();
    for (const peer of this.peers.values()) {
      if (peer.pc?.connectionState !== 'connected') continue;
      const profile = this.profile?.get(peer.userId);
      direct.set(peer.id, { id: peer.id, userId: peer.userId, name: profile?.name ?? '', mic: profile?.mic ?? false,
        track: peer.sourceStream?.getAudioTracks()[0] });
    }
    return direct;
  }

  private makePeer(id: string, userId: string, pc: RTCPeerConnection | null): Peer {
    return {
      id, userId, pc, alias: `Участник ${++this.aliasCounter}`,
      stats: pc ? emptyStats(pc) : null, counters: new Map(), volume: loadPeerVolume(userId), speaking: false,
      boosted: false, lastSamplesAt: -Infinity
    };
  }

  private syncRelayedPeers(routes: RelayedVoice[], forwarded: number) {
    if (this.closed) return;
    const desired = new Map(routes.map(route => [route.contact.id, route]));
    for (const [id, peer] of this.relayedPeers) {
      const next = desired.get(id);
      if (next && next.via === peer.relayed?.via && next.contact.userId === peer.userId) continue;
      this.clearPeerAudio(peer);
      this.relayedPeers.delete(id);
      const direct = this.peers.get(id);
      if (direct) this.applyPeerVolume(direct);
      if (!next) this.log(`${peer.alias}: маршрут через участника завершён.`);
    }
    for (const { contact, via, track } of routes) {
      let peer = this.relayedPeers.get(contact.id);
      if (!peer) {
        peer = this.makePeer(contact.id, contact.userId, null);
        this.relayedPeers.set(contact.id, peer);
        peer.relayed = { via, name: contact.name, mic: contact.mic };
        const direct = this.peers.get(contact.id);
        if (direct) this.applyPeerVolume(direct);
        this.log(`${peer.alias}: голос через участника комнаты.`);
      } else {
        peer.relayed = { via, name: contact.name, mic: contact.mic };
      }
      if (peer.stream?.getAudioTracks()[0] === track) continue;
      if (track) this.attachPlayback(peer, track);
      else this.clearPeerAudio(peer);
    }
    this.forwarded = forwarded;
    this.emit();
  }

  private addPeer(id: string, userId: string) {
    if (this.closed || this.peers.has(id)) return;
    const pc = this.room?.getPeers()[id]?.connection ?? null;
    const peer = this.makePeer(id, userId, pc);
    this.peers.set(id, peer);
    if (pc) {
      const reportState = () => {
        if (this.closed) return;
        if (pc.connectionState === 'connected') this.voiceRelay?.directReady(id);
        peer.stats = { ...(peer.stats ?? emptyStats(pc)), connection: pc.connectionState,
          ice: pc.iceConnectionState, gathering: pc.iceGatheringState };
        this.log(`${peer.alias}: WebRTC ${pc.connectionState}; ICE ${pc.iceConnectionState}.`);
      };
      pc.addEventListener('connectionstatechange', reportState);
      pc.addEventListener('iceconnectionstatechange', reportState);
      peer.cleanup = () => {
        pc.removeEventListener('connectionstatechange', reportState);
        pc.removeEventListener('iceconnectionstatechange', reportState);
      };
    }
    if (pc?.connectionState === 'connected') this.voiceRelay?.directReady(id);
    this.log(`${peer.alias} подключён.`);
    if (this.micStream) void this.syncMic(this.micStream, id);
    void this.pollStats();
  }

  private clearPeerAudio(peer: Peer) {
    peer.meter?.close();
    peer.meter = undefined;
    peer.output?.disconnect();
    peer.output = undefined;
    if (peer.audio) {
      peer.audio.pause();
      peer.audio.srcObject = null;
    }
    peer.audio = undefined;
    peer.stream = undefined;
    peer.blocked = false;
    peer.speaking = false;
    peer.boosted = false;
    peer.lastSamplesAt = -Infinity;
  }

  private removePeer(id: string) {
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.cleanup?.();
    this.clearPeerAudio(peer);
    this.peers.delete(id);
    this.log(`${peer.alias} отключён.`);
  }

  private receiveStream(id: string, stream: MediaStream) {
    if (this.closed || !stream.getAudioTracks().length) return;
    if (!this.peers.has(id)) {
      const info = this.room?.getPeers()[id];
      if (info) this.addPeer(id, info.userId);
    }
    const peer = this.peers.get(id);
    if (!peer) return;
    const track = stream.getAudioTracks()[0];
    peer.sourceStream = stream;
    if (peer.pc?.connectionState === 'connected') this.voiceRelay?.directReady(id);
    this.attachPlayback(peer, track);
  }

  private attachPlayback(peer: Peer, track: MediaStreamTrack) {
    if (peer.stream?.getAudioTracks()[0] === track) return;
    this.clearPeerAudio(peer);
    const audioStream = new MediaStream([track]);
    peer.stream = audioStream;
    const audio = new Audio();
    audio.srcObject = audioStream;
    peer.audio = audio;
    audio.addEventListener('error', () => {
      if (this.closed || peer.audio !== audio) return;
      peer.blocked = true;
      this.applyPeerVolume(peer);
      this.log(`${peer.alias}: устройство вывода недоступно. Нажмите «Возобновить звук».`);
    });
    let output: GainNode | undefined;
    try {
      output = this.context.createGain();
      output.gain.value = 0;
      peer.meter = new Meter(this.context, audioStream, output);
      output.connect(this.context.destination);
      peer.output = output;
    } catch {
      peer.meter?.close();
      peer.meter = undefined;
      output?.disconnect();
      this.log(`${peer.alias}: усиление недоступно, звук воспроизводится до 100%.`);
    }
    this.applyPeerVolume(peer);
    void this.playPeer(peer);
    this.log(`${peer.alias}: получен аудиопоток.`);
  }

  private async playPeer(peer: Peer) {
    const audio = peer.audio;
    if (!audio) return;
    try {
      await audio.play();
      if (peer.audio === audio) {
        peer.blocked = false;
        this.applyPeerVolume(peer);
      }
    } catch {
      if (peer.audio === audio && !this.closed) {
        peer.blocked = true;
        this.applyPeerVolume(peer);
        this.log(`${peer.alias}: не удалось начать воспроизведение. Нажмите «Возобновить звук».`);
      }
    }
    this.emit();
  }

  retryAudio() {
    void this.context.resume().catch(() => this.log('Анализатор звука недоступен.'));
    for (const peer of this.allPeers()) void this.playPeer(peer);
  }

  setVolume(id: string, volume: number) {
    const peer = this.relayedPeers.get(id) ?? this.peers.get(id);
    if (!peer || !Number.isFinite(volume)) return;
    const value = Math.max(0, Math.min(200, Math.round(volume)));
    if (peer.volume === value) return;
    for (const connection of this.allPeers()) {
      if (connection.userId !== peer.userId) continue;
      connection.volume = value;
      this.applyPeerVolume(connection);
    }
    try { savePeerVolume(peer.userId, value); }
    catch {
      this.log('Не удалось сохранить громкость собеседника.');
      return;
    }
    this.emit();
  }

  private canBoost(peer: Peer) {
    return !this.peerMuted(peer) && !peer.blocked && peer.volume > 100 && Boolean(peer.output) &&
      this.context.state === 'running' && performance.now() - peer.lastSamplesAt < boostSignalHoldMs;
  }

  private peerMuted(peer: Peer) {
    return this.deafened || peer.volume === 0 || (!peer.relayed && this.relayedPeers.has(peer.id));
  }

  private applyPeerVolume(peer: Peer) {
    const boost = this.canBoost(peer);
    const gain = peer.output?.gain;
    const now = this.context.currentTime;
    if (gain) {
      gain.cancelScheduledValues(now);
      if (!boost) gain.setValueAtTime(0, now);
    }
    if (peer.audio) {
      // Keep native playback pulling remote frames for Chromium's WebRTC audio renderer.
      peer.audio.volume = boost ? boostAnchorVolume : Math.min(1, peer.volume / 100);
      peer.audio.muted = this.peerMuted(peer);
    }
    if (boost) gain?.setTargetAtTime(peer.volume / 100, now, 0.015);
    peer.boosted = boost;
  }

  toggleDeafen() {
    this.deafened = !this.deafened;
    for (const peer of this.allPeers()) this.applyPeerVolume(peer);
    this.emit();
  }

  private async syncMic(stream: MediaStream, target?: string) {
    if (this.closed || this.micStream !== stream) return;
    try { await this.room?.addStream(stream, target ? { target } : undefined); }
    catch {
      if (this.micStream === stream) this.log('Не удалось передать аудиопоток одному или нескольким участникам.');
    }
  }

  getUpdateRoom() {
    return this.closed || this.phase !== 'ready' ? null : this.room ?? null;
  }

  toggleMonitoring() {
    if (this.closed || this.micBusy || this.phase !== 'ready') return;
    this.setMonitoring(!this.monitoring);
    this.emit();
  }

  private setMonitoring(enabled: boolean) {
    this.monitoring = enabled;
    this.monitorOutput.gain.value = enabled ? 1 : 0;
  }

  async toggleMic(deviceId: string) {
    if (this.closed || this.micBusy || this.phase !== 'ready') return;
    if (this.pttKey) {
      if (this.pttArmed) this.disarmPushToTalk();
      else await this.armPushToTalk(deviceId, this.pttKey);
      return;
    }
    if (!this.micStream) {
      await this.selectMic(deviceId, true);
      return;
    }
    this.micArmed = !this.micArmed;
    this.refreshTransmission();
    this.publishProfile();
    this.emit();
  }

  async setPushToTalkKey(key: PushToTalkKey | null, deviceId: string) {
    if (this.closed || this.micBusy || this.phase !== 'ready' || this.pttKey === key) return;
    const enabled = this.micArmed || this.pttArmed;
    this.stopPushToTalk();
    this.stopGate();
    this.micArmed = false;
    this.setTransmitting(false);
    this.pttKey = key;
    if (!key) this.releaseMicrophone();
    this.publishProfile();
    this.emit();
    if (key && enabled) await this.armPushToTalk(deviceId, key);
  }

  setMicThreshold(value: number) {
    if (this.threshold === value) return;
    this.threshold = value;
    this.gate.reset();
    this.refreshTransmission();
  }

  micLevel() {
    return levelDb((this.gateInput?.meter ?? this.micMeter)?.rms() ?? 0);
  }

  private refreshTransmission() {
    if (this.pttKey) {
      this.setTransmitting(this.pttArmed && this.pttPressed);
      return;
    }
    const track = this.micStream?.getAudioTracks()[0];
    if (!track || !this.micArmed || this.threshold === gateOff) {
      this.stopGate();
      this.setTransmitting(Boolean(track && this.micArmed));
      return;
    }
    if (!this.gateInput) {
      this.setTransmitting(false);
      // The clone samples the same processed input while the outgoing track is silent.
      const probe = track.clone();
      try {
        probe.enabled = true;
        const meter = new Meter(this.context, new MediaStream([probe]), undefined, 1024);
        const timer = window.setInterval(() => this.pollGate(), gateInterval);
        this.gateInput = { track: probe, meter, timer };
      } catch {
        probe.stop();
        this.log('Порог передачи недоступен. Выключите порог или заново включите микрофон.');
        return;
      }
    }
    this.pollGate();
  }

  private pollGate() {
    if (this.context.state !== 'running' || this.gateInput?.track.muted) {
      this.gate.reset();
      this.setTransmitting(false);
      return;
    }
    this.setTransmitting(this.gate.allows(this.micLevel(), this.threshold));
  }

  private stopGate() {
    if (this.gateInput) {
      window.clearInterval(this.gateInput.timer);
      this.gateInput.meter.close();
      this.gateInput.track.stop();
      this.gateInput = undefined;
    }
    this.gate.reset();
  }

  private setTransmitting(enabled: boolean) {
    const transmitting = enabled && Boolean(this.micStream);
    if (this.micOn === transmitting) return;
    this.micOn = transmitting;
    this.micStream?.getAudioTracks().forEach(track => { track.enabled = transmitting; });
    if (!transmitting) this.speaking = false;
    if (this.pttKey) this.publishProfile();
    this.emit();
  }

  private async armPushToTalk(deviceId: string, key: PushToTalkKey) {
    this.pttArmed = true;
    const captured = this.micStream || await this.selectMic(deviceId, false);
    if (!captured || this.closed || !this.pttArmed) {
      this.disarmPushToTalk();
      return;
    }

    let sawReleased = false;
    const failed = () => {
      if (this.removePttListener !== listener) return;
      this.disarmPushToTalk();
      this.log('Кнопка рации недоступна. Включите рацию снова.');
    };
    const listener = window.voiceRoom.onPttState(state => {
      if (this.closed || this.removePttListener !== listener) return;
      window.clearTimeout(this.pttTimeout);
      if (state === null) { failed(); return; }
      if (!state) sawReleased = true;
      this.pttPressed = state && sawReleased;
      if (this.pttPressed) this.pttTimeout = window.setTimeout(failed, 1200);
      this.setTransmitting(this.pttPressed);
    });
    this.removePttListener = listener;
    this.pttTimeout = window.setTimeout(failed, 3000);
    this.emit();
    try {
      if (!await window.voiceRoom.startPtt(key)) failed();
    } catch { failed(); }
  }

  private stopPushToTalk() {
    window.clearTimeout(this.pttTimeout);
    this.pttArmed = false;
    this.pttPressed = false;
    if (this.removePttListener) {
      this.removePttListener();
      this.removePttListener = undefined;
      void window.voiceRoom.stopPtt().catch(() => {});
    }
  }

  private disarmPushToTalk() {
    this.stopPushToTalk();
    this.setTransmitting(false);
    this.releaseMicrophone();
    this.emit();
  }

  async setMicProcessing(deviceId: string, processing: MicProcessing): Promise<boolean> {
    if (this.closed || this.micBusy) return false;
    if (this.micStream) return this.selectMic(deviceId, this.micArmed, processing);
    this.requestedProcessing = processing;
    return true;
  }

  async selectMic(deviceId: string, enable = this.micArmed,
                  processing = this.requestedProcessing): Promise<boolean> {
    if (this.closed || this.micBusy || this.phase !== 'ready') return false;
    if (!this.micStream && !enable && !this.pttArmed) return true;
    this.micBusy = true;
    this.emit();
    const previousProcessing = this.requestedProcessing;
    // Chromium can reuse an active capture source with its previous processing.
    const restartCapture = Boolean(this.micStream) && processing !== previousProcessing;
    if (restartCapture) this.releaseMicrophone();
    try {
      return await this.captureMicrophone(deviceId, enable, processing);
    } catch (error) {
      this.log(microphoneError(error));
      if (restartCapture && !this.closed) {
        try { await this.captureMicrophone(deviceId, enable, previousProcessing); }
        catch {
          this.micOn = false;
          this.setMonitoring(false);
          if (this.pttArmed) this.disarmPushToTalk();
          this.publishProfile();
          this.log('Не удалось восстановить микрофон. Включите его снова.');
        }
      }
      return false;
    } finally {
      this.micBusy = false;
      this.emit();
    }
  }

  private releaseMicrophone() {
    this.stopGate();
    const stream = this.micStream;
    if (!stream) return;
    this.micStream = undefined;
    this.micArmed = false;
    this.micOn = false;
    this.micMeter?.close();
    this.micMeter = undefined;
    this.speaking = false;
    this.micProcessing = { echo: null, noise: null, gain: null };
    stream.getTracks().forEach(track => track.stop());
    try { this.room?.removeStream(stream); }
    catch { this.log('Не удалось отозвать старый поток микрофона.'); }
  }

  private async captureMicrophone(deviceId: string, enable: boolean, processing: MicProcessing) {
    const stream = await openMicrophone(deviceId, processing);
    const track = stream.getAudioTracks()[0];
    const captureAllowed = !this.closed && (!this.pttKey || this.pttArmed);
    if (!captureAllowed || !track) {
      stream.getTracks().forEach(item => item.stop());
      if (!captureAllowed) return false;
      throw new Error('Empty microphone stream');
    }

    this.releaseMicrophone();
    this.micStream = stream;
    this.requestedProcessing = processing;
    this.micArmed = !this.pttKey && enable;
    track.enabled = false;
    this.micProcessing = appliedProcessing(track);
    try { this.micMeter = new Meter(this.context, stream, this.monitorOutput); }
    catch { this.log('Анализатор микрофона недоступен.'); }
    this.refreshTransmission();
    track.addEventListener('ended', () => {
      if (this.micStream !== stream || this.closed) return;
      this.releaseMicrophone();
      this.micOn = false;
      this.setMonitoring(false);
      if (this.pttArmed) this.disarmPushToTalk();
      this.publishProfile();
      this.log('Микрофон отключён системой. Выберите устройство и включите его снова.');
    }, { once: true });
    this.publishProfile();
    await this.syncMic(stream);
    if (this.closed || this.micStream !== stream) return false;
    this.log('Микрофон подключён.');
    return true;
  }

  private pollMeters() {
    if (this.closed) return;
    let changed = false;
    const localSpeaking = this.micOn && Boolean(this.micMeter?.speaking());
    if (localSpeaking !== this.speaking) { this.speaking = localSpeaking; changed = true; }
    for (const peer of this.allPeers()) {
      const level = peer.meter?.rms() ?? 0;
      if (level > 0.0001) peer.lastSamplesAt = performance.now();
      if (peer.boosted !== this.canBoost(peer)) this.applyPeerVolume(peer);
      const speaking = Boolean(peer.meter?.speaking(level));
      if (peer.speaking !== speaking) { peer.speaking = speaking; changed = true; }
    }
    if (changed) this.emit();
  }

  private pollRelays() {
    if (this.closed) return;
    const sockets = strategies[this.strategy].getRelaySockets();
    const byUrl = new Map(Object.entries(sockets).map(([url, socket]) => [new URL(url).href, socket]));
    this.relayViews = this.urls.map((url, index) => {
      const socket = byUrl.get(new URL(url).href);
      const label = `Ретранслятор ${index + 1}`;
      const state = relayState(socket);
      if (this.lastRelayStates.get(index) !== state) {
        this.lastRelayStates.set(index, state);
        this.log(`${label}: ${state}.`);
      }
      return { label, state, open: socket?.readyState === WebSocket.OPEN };
    });
    this.emit();
  }

  private async pollStats() {
    if (this.closed || this.statsBusy) return;
    this.statsBusy = true;
    try {
      await Promise.all([...this.peers.values()].map(async peer => {
        const pc = peer.pc;
        if (!pc) return;
        try {
          const { value, next } = await collectStats(pc, peer.counters);
          if (this.closed || this.peers.get(peer.id) !== peer) return;
          peer.stats = value;
          peer.counters = next;
        } catch {
          if (this.closed || this.peers.get(peer.id) !== peer) return;
          peer.stats = emptyStats(pc);
          this.log(`${peer.alias}: статистика WebRTC временно недоступна.`);
        }
      }));
    } finally {
      this.statsBusy = false;
      this.emit();
    }
  }

  report() {
    const snap = this.snapshot();
    const report = {
      application: `VoiceRoom ${version}`,
      timestamp: new Date().toISOString(),
      strategy: this.strategy,
      online: snap.online,
      phase: snap.phase,
      remoteParticipants: snap.peers.length,
      microphone: { enabled: snap.micOn, processing: snap.micProcessing, requested: this.requestedProcessing },
      relaySockets: snap.relays,
      participants: snap.peers.map(peer => ({ participant: peer.alias, audioReceived: peer.audio,
        viaParticipant: peer.via !== null, stats: peer.stats })),
      forwardedVoiceStreams: snap.forwarded,
      events: snap.logs
    };
    return JSON.stringify(report, null, 2);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.voiceRelay?.close();
    if (this.pttArmed || this.removePttListener) this.disarmPushToTalk();
    this.timers.forEach(timer => window.clearInterval(timer));
    this.unsubscribers.forEach(unsubscribe => unsubscribe());
    window.removeEventListener('online', this.onNetworkChange);
    window.removeEventListener('offline', this.onNetworkChange);
    this.setMonitoring(false);
    this.releaseMicrophone();
    this.allPeers().forEach(peer => {
      this.clearPeerAudio(peer);
      peer.cleanup?.();
    });
    this.peers.clear();
    this.relayedPeers.clear();
    this.monitorOutput.disconnect();
    void this.context.close().catch(() => {});
    this.closePromise = this.room?.leave() ?? Promise.resolve();
    return this.closePromise;
  }
}
