import type { Room } from 'trystero';

const relayAction = 'vr-voice-hop-v1';
const intervalMs = 1500;
const leaseMs = 8000;
const directGraceMs = 5000;
const streamWaitMs = 10000;
const retryMs = 12000;
const maxContacts = 10;

type Contact = { id: string; userId: string; name: string; mic: boolean };
export type DirectVoicePeer = Contact & { track?: MediaStreamTrack };
type Request = { origin: string; token: string };
type Signal = { kind: 'hello' } | { kind: 'state'; links: Contact[]; requests: Request[] };
type Remote = { links: Contact[]; requests: Request[]; seen: number };
type Route = { contact: Contact; via: string; token: string; waitingSince?: number; stream?: MediaStream };
export type RelayedVoice = { contact: Contact; via: string; track?: MediaStreamTrack };
type Forward = { target: string; source: MediaStreamTrack; track: MediaStreamTrack; stream: MediaStream };

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    /^[a-zA-Z0-9_+./=-]+$/.test(value);
}

function isContact(value: unknown): value is Contact {
  return isObject(value) && isId(value.id) && isId(value.userId) &&
    typeof value.name === 'string' && value.name.length <= 40 && typeof value.mic === 'boolean';
}

function isRequest(value: unknown): value is Request {
  return isObject(value) && isId(value.origin) && isId(value.token);
}

export function isRelayedVoiceMetadata(value: unknown) {
  return isObject(value) && value.kind === relayAction;
}

function liveTrack(stream?: MediaStream) {
  return stream?.getAudioTracks().find(track => track.readyState === 'live');
}

// Each recipient requests a single one-hop route per missing peer. The intermediary
// forwards original incoming tracks only, so relay streams cannot feed another hop.
export class RoomVoiceRelay {
  private readonly action;
  private readonly remote = new Map<string, Remote>();
  private readonly helloCount = new Map<string, number>();
  private readonly missing = new Map<string, number>();
  private readonly routes = new Map<string, Route>();
  private readonly retry = new Map<string, number>();
  private readonly forwards = new Map<string, Forward>();
  private readonly unsubscribe: () => void;
  private readonly timer: number;
  private closed = false;

  constructor(private readonly room: Room, private readonly self: string, private allowed: boolean,
              private readonly neighbors: () => Map<string, DirectVoicePeer>,
              private readonly update: (routes: RelayedVoice[], forwarded: number) => void) {
    this.action = room.makeAction<Signal>(relayAction);
    this.unsubscribe = this.action.onMessage((data, { peerId }) => this.receive(data, peerId));
    this.timer = window.setInterval(() => this.tick(), intervalMs);
    this.tick();
  }

  setAllowed(value: boolean) {
    this.allowed = value;
    this.tick();
  }

  directReady(id: string) {
    this.missing.delete(id);
    if (this.routes.delete(id)) this.notify();
  }

  acceptStream(via: string, stream: MediaStream, metadata: unknown) {
    if (this.closed || !isObject(metadata) || metadata.kind !== relayAction || !isRequest(metadata)) return;
    const route = this.routes.get(metadata.origin);
    if (!route || route.via !== via || route.token !== metadata.token || !liveTrack(stream)) return;
    const direct = this.neighbors();
    if (!direct.has(via) || direct.has(metadata.origin)) return;
    route.stream = stream;
    this.notify();
  }

  private receive(data: unknown, from: string) {
    if (this.closed || !isObject(data) || !this.neighbors().has(from)) return;
    if (data.kind === 'hello') {
      if (!this.remote.has(from)) this.remote.set(from, { links: [], requests: [], seen: performance.now() });
      this.sendState(from, this.neighbors());
      return;
    }
    if (data.kind !== 'state' || !Array.isArray(data.links) || !Array.isArray(data.requests) ||
        data.links.length > maxContacts || data.requests.length > maxContacts) return;
    const links = data.links.filter(isContact).filter(contact => contact.id !== from && contact.id !== this.self);
    const requests = data.requests.filter(isRequest);
    this.remote.set(from, { links, requests, seen: performance.now() });
  }

  private sendState(target: string, direct: Map<string, DirectVoicePeer>) {
    const links = this.allowed ? [...direct.values()].filter(peer => peer.id !== target && this.remote.has(peer.id))
      .map(({ id, userId, name, mic }) => ({ id, userId, name, mic })).slice(0, maxContacts) : [];
    const requests = [...this.routes.values()].filter(route => route.via === target)
      .map(route => ({ origin: route.contact.id, token: route.token })).slice(0, maxContacts);
    void this.action.send({ kind: 'state', links, requests }, { target }).catch(() => {});
  }

  private tick() {
    if (this.closed) return;
    const direct = this.neighbors();
    const now = performance.now();
    for (const [id, state] of this.remote) {
      if (!direct.has(id) || now - state.seen >= leaseMs) {
        this.remote.delete(id);
        this.helloCount.delete(id);
      }
    }
    for (const id of this.helloCount.keys()) {
      if (!direct.has(id)) this.helloCount.delete(id);
    }
    this.chooseRoutes(direct, now);
    this.syncForwards(direct);
    for (const id of direct.keys()) {
      if (this.remote.has(id)) {
        this.sendState(id, direct);
        continue;
      }
      const attempts = this.helloCount.get(id) ?? 0;
      if (attempts >= 3) continue;
      this.helloCount.set(id, attempts + 1);
      void this.action.send({ kind: 'hello' }, { target: id }).catch(() => {});
    }
    this.notify();
  }

  private chooseRoutes(direct: Map<string, DirectVoicePeer>, now: number) {
    const choices = new Map<string, { contact: Contact; via: string }[]>();
    for (const via of [...this.remote.keys()].sort()) {
      for (const contact of this.remote.get(via)?.links ?? []) {
        if (direct.has(contact.id)) continue;
        const candidates = choices.get(contact.id) ?? [];
        candidates.push({ contact, via });
        choices.set(contact.id, candidates);
      }
    }
    for (const id of this.missing.keys()) {
      if (!choices.has(id)) this.missing.delete(id);
    }
    for (const [key, until] of this.retry) {
      if (until <= now) this.retry.delete(key);
    }
    for (const id of this.routes.keys()) {
      if (!choices.has(id)) this.routes.delete(id);
    }

    for (const [id, candidates] of choices) {
      const since = this.missing.get(id) ?? now;
      this.missing.set(id, since);
      if (now - since < directGraceMs) continue;
      const route = this.routes.get(id);
      const existing = candidates.find(option => option.via === route?.via && option.contact.userId === route.contact.userId);
      if (route && existing) {
        route.contact = existing.contact;
        if (route.contact.mic && !liveTrack(route.stream)) route.waitingSince ??= now;
        else route.waitingSince = undefined;
        if (route.waitingSince === undefined || now - route.waitingSince < streamWaitMs) continue;
        this.retry.set(`${id}\0${route.via}`, now + retryMs);
      }
      this.routes.delete(id);
      const next = candidates.find(option => !this.retry.has(`${id}\0${option.via}`));
      if (next) this.routes.set(id, { ...next, token: crypto.randomUUID() });
    }
  }

  private syncForwards(direct: Map<string, DirectVoicePeer>) {
    const desired = new Map<string, { target: string; request: Request; source: MediaStreamTrack }>();
    if (this.allowed) {
      for (const [target, state] of this.remote) {
        const origins = new Set<string>();
        for (const request of state.requests) {
          if (request.origin === target || origins.has(request.origin) || !this.remote.has(request.origin)) continue;
          const source = direct.get(request.origin)?.track;
          if (!source || source.readyState !== 'live') continue;
          origins.add(request.origin);
          desired.set(`${target}\0${request.origin}\0${request.token}`, { target, request, source });
        }
      }
    }
    for (const [key, forward] of this.forwards) {
      if (desired.get(key)?.source !== forward.source) this.stopForward(key, forward);
    }
    for (const [key, { target, request, source }] of desired) {
      if (this.forwards.has(key)) continue;
      const track = source.clone();
      const stream = new MediaStream([track]);
      const forward = { target, source, track, stream };
      this.forwards.set(key, forward);
      void this.room.addStream(stream, { target, metadata: { kind: relayAction, ...request } }).then(() => {
        if (this.forwards.get(key) !== forward) this.removeStream(forward);
      }, () => {
        if (this.forwards.get(key) === forward) this.stopForward(key, forward);
      });
    }
  }

  private removeStream(forward: Forward) {
    try { this.room.removeStream(forward.stream, { target: forward.target }); }
    catch { /* The receiving peer may already have left. */ }
  }

  private stopForward(key: string, forward: Forward) {
    this.forwards.delete(key);
    forward.track.stop();
    this.removeStream(forward);
  }

  private notify() {
    this.update([...this.routes.values()].map(({ contact, via, stream }) =>
      ({ contact, via, track: liveTrack(stream) })), this.forwards.size);
  }

  close() {
    this.closed = true;
    window.clearInterval(this.timer);
    this.unsubscribe();
    for (const [key, forward] of this.forwards) this.stopForward(key, forward);
  }
}
