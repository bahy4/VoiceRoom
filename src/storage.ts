import type { MicProcessing } from './audio';
import type { UpdatesApi } from './updates';
import keys from '../electron/activation-keys.json';
import { gateOff } from './voiceGate';

export type Strategy = 'nostr' | 'torrent';
export type SavedRoom = { secret: string; name: string };
export type Settings = {
  name: string;
  micId: string;
  strategy: Strategy;
  relayOverrides: Record<Strategy, string[]>;
  rooms: SavedRoom[];
};

const key = 'voiceroom.settings.v1';
// Keep preferences in a separate key so older versions can still write settings.v1.
const processingKey = 'voiceroom.audio-processing.v1';
const updateResumeKey = 'voiceroom.update-resume.v1';
const pttKey = 'voiceroom.push-to-talk.v1';
const walkieKey = 'voiceroom.walkie-key.v1';
const thresholdKey = 'voiceroom.mic-threshold.v1';
const peerVolumePrefix = 'voiceroom.peer-volume.v1.';
const roomMicPrefix = 'voiceroom.room-mic.v1.';
const voiceRelayKey = 'voiceroom.voice-relay.v1';
const secretPattern = /^[a-f0-9]{64}$/;
const defaultSettings: Settings = {
  name: '', micId: '', strategy: 'nostr',
  relayOverrides: { nostr: [], torrent: [] }, rooms: []
};

export function cleanName(value: string) {
  return value.trim().slice(0, 40);
}

export function createSecret() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte =>
    byte.toString(16).padStart(2, '0')).join('');
}

export function invitation(secret: string) {
  return `voiceroom://join/v1/${secret}`;
}

export function parseInvitation(value: string) {
  const match = /^voiceroom:\/\/join\/v1\/([a-f0-9]{64})$/.exec(value.trim());
  if (!match) throw new Error('Вставьте полное приглашение VoiceRoom.');
  return match[1];
}

export function parseRelayUrls(value: string): string[] {
  const urls = value.split(/\s+/).filter(Boolean).map(item => {
    let url: URL;
    try { url = new URL(item); } catch { throw new Error('Проверьте адреса ретрансляторов.'); }
    if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
      throw new Error('Допустимы только адреса wss:// без логина, пароля и параметров.');
    }
    return url.href;
  });
  const unique = [...new Set(urls)];
  if (unique.length > 8) throw new Error('Укажите не более восьми адресов.');
  return unique;
}

export function loadSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!saved || typeof saved !== 'object') return defaultSettings;
    const overrides = saved.relayOverrides ?? {};
    const relayOverrides = { nostr: [] as string[], torrent: [] as string[] };
    for (const strategy of ['nostr', 'torrent'] as const) {
      if (Array.isArray(overrides[strategy])) {
        try { relayOverrides[strategy] = parseRelayUrls(overrides[strategy].join('\n')); }
        catch { /* Invalid old settings are ignored. */ }
      }
    }
    const rooms: SavedRoom[] = Array.isArray(saved.rooms)
      ? saved.rooms.filter((room: unknown): room is SavedRoom =>
          typeof room === 'object' && room !== null && 'secret' in room && 'name' in room &&
          typeof room.secret === 'string' && secretPattern.test(room.secret) &&
          typeof room.name === 'string').map((room: SavedRoom) => ({
          secret: room.secret, name: cleanName(room.name) || 'Комната'
        }))
      : [];
    return {
      name: typeof saved.name === 'string' ? cleanName(saved.name) : '',
      micId: typeof saved.micId === 'string' ? saved.micId : '',
      strategy: saved.strategy === 'torrent' ? 'torrent' : 'nostr',
      relayOverrides, rooms: rooms.filter((room, index) =>
        rooms.findIndex(other => other.secret === room.secret) === index)
    };
  } catch { return defaultSettings; }
}

export function saveSettings(settings: Settings) {
  localStorage.setItem(key, JSON.stringify(settings));
}

export function loadRoomMic(secret: string) {
  try { return localStorage.getItem(roomMicPrefix + secret) === 'on'; }
  catch { return false; }
}

export function saveRoomMic(secret: string, enabled: boolean) {
  if (enabled) localStorage.setItem(roomMicPrefix + secret, 'on');
  else localStorage.removeItem(roomMicPrefix + secret);
}

export function loadVoiceRelay() {
  try { return localStorage.getItem(voiceRelayKey) !== 'off'; }
  catch { return true; }
}

export function saveVoiceRelay(enabled: boolean) {
  localStorage.setItem(voiceRelayKey, enabled ? 'on' : 'off');
}

export function rememberUpdateRoom(room: SavedRoom, version: string) {
  localStorage.setItem(updateResumeKey, JSON.stringify({ secret: room.secret, version, time: Date.now() }));
}

export function forgetUpdateRoom() {
  localStorage.removeItem(updateResumeKey);
}

export function takeUpdateRoom(rooms: SavedRoom[], version: string) {
  try {
    const entry = JSON.parse(localStorage.getItem(updateResumeKey) ?? 'null');
    if (!entry || typeof entry.time !== 'number' || Math.abs(Date.now() - entry.time) > 30 * 60 * 1000) {
      forgetUpdateRoom();
      return;
    }
    if (entry.version !== version) return;
    forgetUpdateRoom();
    return rooms.find(room => room.secret === entry.secret);
  } catch { return; }
}

export function loadMicProcessing(): MicProcessing {
  const defaults = { echo: true, noise: true, gain: true };
  try {
    const saved = JSON.parse(localStorage.getItem(processingKey) ?? 'null');
    return {
      echo: typeof saved?.echo === 'boolean' ? saved.echo : defaults.echo,
      noise: typeof saved?.noise === 'boolean' ? saved.noise : defaults.noise,
      gain: typeof saved?.gain === 'boolean' ? saved.gain : defaults.gain
    };
  } catch { return defaults; }
}

export function saveMicProcessing(processing: MicProcessing) {
  localStorage.setItem(processingKey, JSON.stringify(processing));
}

export function loadPeerVolume(userId: string): number {
  try {
    const saved = localStorage.getItem(peerVolumePrefix + userId);
    return saved !== null && /^\d{1,3}$/.test(saved) && Number(saved) <= 200 ? Number(saved) : 100;
  } catch { return 100; }
}

export function savePeerVolume(userId: string, value: number) {
  localStorage.setItem(peerVolumePrefix + userId, String(value));
}

export function loadMicThreshold() {
  try {
    const value = Number(localStorage.getItem(thresholdKey) ?? gateOff);
    return Number.isInteger(value) && value >= gateOff && value <= 0 ? value : gateOff;
  } catch { return gateOff; }
}

export function saveMicThreshold(value: number) {
  localStorage.setItem(thresholdKey, String(value));
}

const legacyKey = /^F(?:[6-9]|1[0-2])$/;
export type PushToTalkKey = keyof typeof keys;
export type PushToTalk = { enabled: boolean; key: PushToTalkKey };

export function isPushToTalkKey(key: unknown): key is PushToTalkKey {
  return typeof key === 'string' && Object.hasOwn(keys, key);
}

export function loadPushToTalk(): PushToTalk {
  const defaults: PushToTalk = { enabled: false, key: 'F8' };
  try {
    const saved = JSON.parse(localStorage.getItem(pttKey) ?? 'null');
    const key = localStorage.getItem(walkieKey) ?? saved?.key;
    return { enabled: saved?.enabled === true, key: isPushToTalkKey(key) ? key : defaults.key };
  } catch { return defaults; }
}

export function savePushToTalk(settings: PushToTalk) {
  const legacy = legacyKey.test(settings.key);
  localStorage.setItem(pttKey, JSON.stringify({ enabled: settings.enabled, key: legacy ? settings.key : 'F8' }));
  if (legacy) localStorage.removeItem(walkieKey);
  else localStorage.setItem(walkieKey, settings.key);
}

declare global {
  interface Window {
    voiceRoom: {
      onGithubProgress(callback: (progress: number) => void): () => void;
      copy(text: string): Promise<void>;
      startPtt(key: PushToTalkKey): Promise<boolean>;
      stopPtt(): Promise<void>;
      onPttState(callback: (state: boolean | null) => void): () => void;
      updates: UpdatesApi;
    };
  }
}
