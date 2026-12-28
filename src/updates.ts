import type { Room } from 'trystero';

export type UpdateManifest = { version: string; bytes: number; sha256: string; signature: string };
export type UpdateShare = { id: string; manifest: UpdateManifest };
export type UpdateOffer = { peerId: string; manifest: UpdateManifest };
export type UpdatesApi = {
  verifyOffer(manifest: UpdateManifest): Promise<UpdateManifest>;
  cached(): Promise<UpdateManifest | null>;
  ready(): Promise<UpdateManifest | null>;
  stage(file: File): Promise<UpdateShare>;
  stageReady(): Promise<UpdateShare>;
  stageInstalled(): Promise<UpdateShare | null>;
  stopShare(): Promise<void>;
  read(id: string, offset: number): Promise<Uint8Array>;
  begin(manifest: UpdateManifest): Promise<{ id: string; offset: number }>;
  append(id: string, bytes: Uint8Array): Promise<void>;
  finish(id: string): Promise<UpdateManifest>;
  cancel(id: string): Promise<void>;
  checkGithub(): Promise<UpdateManifest | null>;
  downloadGithub(version: string): Promise<UpdateManifest | null>;
  cancelGithub(): Promise<void>;
  install(version: string): Promise<void>;
};

const chunkBytes = 48 * 1024;
const pause = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));
type Announcement = { kind: 'ask' } | { kind: 'offer'; manifest: UpdateManifest | null };
type ChunkRequest = { sha256: string; offset: number };

export class RoomUpdates {
  private readonly announcement;
  private readonly chunks;
  private readonly offers = new Map<string, UpdateManifest>();
  private readonly pendingOffers = new Map<string, symbol>();
  private readonly unsubscribers: (() => void)[];
  private shared?: UpdateShare;
  private readonly waiting = new Set<string>();
  private sendQueue: Promise<void> = Promise.resolve();
  private download?: AbortController;
  private closed = false;

  constructor(private readonly room: Room, private readonly onOffers: (offers: UpdateOffer[]) => void) {
    this.announcement = room.makeAction<Announcement>('vr-update-offer-v1');
    this.chunks = room.makeAction<ChunkRequest, Uint8Array>('vr-update-chunk-v1', { kind: 'request' });
    this.unsubscribers = [
      this.announcement.onMessage((data, { peerId }) => void this.onAnnouncement(data, peerId)),
      this.chunks.onRequest((data, { peerId, signal }) => this.onChunkRequest(data, peerId, signal)),
      room.onPeerJoin(({ peerId }) => this.ask(peerId)),
      room.onPeerLeave(({ peerId }) => {
        this.pendingOffers.delete(peerId);
        this.offers.delete(peerId);
        this.emitOffer();
      })
    ];
    this.ask();
  }

  private ask(target?: string) {
    if (!this.closed) void this.announcement.send({ kind: 'ask' }, { target }).catch(() => {});
  }

  private async onAnnouncement(data: Announcement, peerId: string) {
    if (this.closed || !data || typeof data !== 'object') return;
    if (data.kind === 'ask') {
      if (this.shared) void this.announcement.send({ kind: 'offer', manifest: this.shared.manifest },
        { target: peerId }).catch(() => {});
      return;
    }
    if (data.kind !== 'offer') return;
    const revision = Symbol();
    this.pendingOffers.set(peerId, revision);
    const manifest = data.manifest
      ? await window.voiceRoom.updates.verifyOffer(data.manifest).catch(() => null) : null;
    if (this.closed || this.pendingOffers.get(peerId) !== revision) return;
    if (manifest) this.offers.set(peerId, manifest);
    else this.offers.delete(peerId);
    this.emitOffer();
  }

  private emitOffer() {
    this.onOffers([...this.offers]
      .sort((a, b) => b[1].version.localeCompare(a[1].version, undefined, { numeric: true }))
      .map(([peerId, manifest]) => ({ peerId, manifest })));
  }

  private async onChunkRequest(data: ChunkRequest, peerId: string, signal: AbortSignal) {
    const share = this.shared;
    if (this.closed || this.waiting.has(peerId) || !share || data?.sha256 !== share.manifest.sha256 ||
        !Number.isSafeInteger(data.offset)) return new Uint8Array(0);
    this.waiting.add(peerId);
    const task = this.sendQueue.then(async () => {
      if (this.closed || this.shared !== share || signal.aborted) return new Uint8Array(0);
      // One slot per recipient prevents active downloads from starving each other.
      await pause(40);
      if (this.closed || this.shared !== share || signal.aborted) return new Uint8Array(0);
      return await window.voiceRoom.updates.read(share.id, data.offset);
    });
    this.sendQueue = task.then(() => {}, () => {});
    try { return await task; }
    finally { this.waiting.delete(peerId); }
  }

  async publish(selection: File | null) {
    const api = window.voiceRoom.updates;
    return this.announce(await (selection ? api.stage(selection) : api.stageReady()));
  }

  async publishInstalled() {
    return this.announce(await window.voiceRoom.updates.stageInstalled());
  }

  private announce(share: UpdateShare | null) {
    if (this.closed || !share) return null;
    this.shared = share;
    void this.announcement.send({ kind: 'offer', manifest: share.manifest }).catch(() => {});
    return share.manifest;
  }

  async stopSharing() {
    this.shared = undefined;
    void this.announcement.send({ kind: 'offer', manifest: null }).catch(() => {});
    await window.voiceRoom.updates.stopShare();
  }

  async fetch(offer: UpdateOffer, progress: (value: number) => void) {
    if (this.closed || this.download) throw new Error('Already downloading');
    const api = window.voiceRoom.updates;
    const controller = new AbortController();
    const { signal } = controller;
    this.download = controller;
    let id: string | undefined;
    try {
      const { manifest, peerId } = offer;
      const start = await api.begin(manifest);
      id = start.id;
      const report = (bytes: number) => progress(Math.min(99, Math.floor(100 * bytes / manifest.bytes)));
      report(start.offset);
      for (let offset = start.offset; offset < manifest.bytes; offset += chunkBytes) {
        let chunk: Uint8Array = new Uint8Array(0);
        for (let trial = 0; trial < 8; trial++) {
          signal.throwIfAborted();
          chunk = await this.chunks.request({ sha256: manifest.sha256, offset },
            { target: peerId, timeoutMs: 12000, signal });
          if (!(chunk instanceof Uint8Array)) throw new Error('Invalid update response');
          if (chunk.byteLength) break;
          await pause(150);
        }
        signal.throwIfAborted();
        await api.append(id, chunk);
        report(offset + chunk.byteLength);
      }
      signal.throwIfAborted();
      const ready = await api.finish(id);
      id = undefined;
      return ready;
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    } finally {
      if (id) await api.cancel(id).catch(() => {});
      this.download = undefined;
    }
  }

  cancel() { this.download?.abort(); }

  close() {
    this.closed = true;
    this.cancel();
    this.unsubscribers.forEach(unsubscribe => unsubscribe());
    void window.voiceRoom.updates.stopShare().catch(() => {});
    this.shared = undefined;
  }
}
