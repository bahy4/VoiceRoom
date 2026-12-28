import { useCallback, useEffect, useRef, useState } from 'react';
import type { Room } from 'trystero';
import { RoomUpdates } from './updates';
import type { UpdateManifest, UpdateOffer } from './updates';

type Props = { room: Room | null; install: (version: string) => Promise<void> };
type Candidate = UpdateOffer | { peerId: null; manifest: UpdateManifest };

const offerKey = ({ peerId, manifest }: Candidate) => `${peerId ?? 'github'}/${manifest.sha256}`;

export default function UpdatePanel({ room, install }: Props) {
  const [offers, setOffers] = useState<UpdateOffer[]>([]);
  const [github, setGithub] = useState<UpdateManifest | null>(null);
  const [checking, setChecking] = useState(false);
  const [source, setSource] = useState<'P2P' | 'GitHub'>('P2P');
  const [shared, setShared] = useState<UpdateManifest | null>(null);
  const [ready, setReady] = useState<UpdateManifest | null>();
  const [cached, setCached] = useState<UpdateManifest | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const serviceRef = useRef<RoomUpdates | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const transfer = useRef<'p2p' | 'github' | null>(null);
  const githubCheck = useRef(false);
  const retry = useRef(new Map<string, { failures: number; after: number }>());
  const checkGithub = useCallback(async (manual = false) => {
    if (githubCheck.current) return;
    githubCheck.current = true;
    if (manual) {
      setChecking(true);
      setMessage('');
    }
    try {
      const manifest = await window.voiceRoom.updates.checkGithub();
      setGithub(manifest);
      if (manual && !manifest) setMessage('На GitHub нет более новой версии.');
    } catch {
      if (manual) setMessage('Не удалось проверить обновления на GitHub.');
    } finally { githubCheck.current = false; setChecking(false); }
  }, []);

  useEffect(() => {
    void window.voiceRoom.updates.ready().then(setReady, () => setReady(null));
    void window.voiceRoom.updates.cached().then(setCached).catch(() => {});
    const unsubscribe = window.voiceRoom.onGithubProgress(value => {
      if (transfer.current === 'github') setProgress(value);
    });
    void checkGithub();
    const timer = window.setInterval(() => void checkGithub(), 30 * 60 * 1000);
    return () => {
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [checkGithub]);

  useEffect(() => {
    if (!room) return;
    const service = new RoomUpdates(room, setOffers);
    serviceRef.current = service;
    void service.publishInstalled().then(manifest => {
      if (serviceRef.current === service) setShared(manifest);
    }).catch(() => {});
    return () => {
      serviceRef.current = null;
      service.close();
      setOffers([]);
      setShared(null);
      if (transfer.current !== 'github') {
        setMessage('');
        setPaused(false);
        setRetrying(false);
      }
      setBusy(false);
    };
  }, [room]);

  async function publish(file: File | null) {
    const service = serviceRef.current;
    if (!service) return;
    setBusy(true);
    setMessage('');
    try {
      const manifest = await service.publish(file);
      if (serviceRef.current === service) setShared(manifest);
    } catch {
      if (serviceRef.current === service) setMessage('Проверьте подпись выпуска и наличие Setup рядом с файлом .update.json.');
    } finally { if (serviceRef.current === service) setBusy(false); }
  }

  const download = useCallback(async (candidate: Candidate) => {
    const service = serviceRef.current;
    if (transfer.current || (candidate.peerId !== null && !service)) return;
    transfer.current = candidate.peerId === null ? 'github' : 'p2p';
    setSource(candidate.peerId === null ? 'GitHub' : 'P2P');
    setProgress(0);
    setRetrying(false);
    setMessage('');
    try {
      const downloaded = candidate.peerId === null
        ? await window.voiceRoom.updates.downloadGithub(candidate.manifest.version)
        : await service?.fetch(candidate, value => {
          if (serviceRef.current === service) setProgress(value);
        });
      if (downloaded) {
        setReady(downloaded);
        setCached(downloaded);
        retry.current.clear();
      }
    } catch {
      if (candidate.peerId !== null && serviceRef.current !== service) return;
      const key = offerKey(candidate);
      const failures = (retry.current.get(key)?.failures ?? 0) + 1;
      const delay = Math.min(60_000, 5_000 * 2 ** (failures - 1));
      retry.current.set(key, { failures, after: performance.now() + delay });
      setRetrying(true);
      setMessage('Скачивание прервалось. VoiceRoom автоматически продолжит загрузку.');
    } finally { transfer.current = null; setProgress(null); }
  }, []);

  useEffect(() => {
    if (ready === undefined || busy || paused || progress !== null || transfer.current) return;
    const candidates: Candidate[] = room ? [...offers] : [];
    if (github) candidates.push({ peerId: null, manifest: github });
    candidates.sort((a, b) => b.manifest.version.localeCompare(a.manifest.version, undefined, { numeric: true }));
    const keys = new Set(candidates.map(offerKey));
    for (const key of retry.current.keys()) {
      if (!keys.has(key)) retry.current.delete(key);
    }
    const now = performance.now();
    let candidate: Candidate | undefined;
    let wait = Infinity;
    for (const offer of candidates) {
      if (ready && offer.manifest.version.localeCompare(ready.version, undefined, { numeric: true }) <= 0) continue;
      const after = retry.current.get(offerKey(offer))?.after ?? now;
      const delay = Math.max(0, after - now);
      if (delay >= wait) continue;
      candidate = offer;
      wait = delay;
      if (!wait) break;
    }
    if (!candidate) return;
    const selected = candidate;
    const timer = window.setTimeout(() => void download(selected), wait);
    return () => window.clearTimeout(timer);
  }, [room, offers, github, ready, progress, paused, busy, download]);

  async function installReady() {
    if (!ready) return;
    setBusy(true);
    setMessage('');
    try { await install(ready.version); }
    catch { setMessage('Не удалось проверить и запустить установщик. Скачайте его снова.'); }
    finally { setBusy(false); }
  }

  function retryDownload() {
    retry.current.clear();
    setMessage('');
    setPaused(false);
  }

  function cancelDownload() {
    setPaused(true);
    setRetrying(false);
    setMessage('Скачивание отменено.');
    if (transfer.current === 'github') void window.voiceRoom.updates.cancelGithub().catch(() => {});
    else serviceRef.current?.cancel();
  }

  return <section className="panel updates-panel">
    <h2>Обновления</h2>
    <div className="row">
      {room && shared && <button onClick={() => {
          void serviceRef.current?.stopSharing().catch(() => {});
          setShared(null);
        }}>Остановить раздачу {shared.version}</button>}
      {ready && <button className="primary" disabled={busy || progress !== null} onClick={() => void installReady()}>
        Обновить до {ready.version}
      </button>}
      {(github || (room && offers.length > 0)) && progress === null && paused &&
        <button onClick={retryDownload}>Повторить скачивание</button>}
      {retrying && progress === null &&
        <button onClick={cancelDownload}>Отменить скачивание</button>}
      <button disabled={checking || busy || progress !== null} onClick={() => void checkGithub(true)}>
        {checking ? 'Проверяем GitHub…' : 'Проверить на GitHub'}
      </button>
    </div>
    {progress !== null && <div className="row"><progress max="100" value={progress} aria-label="Скачивание обновления" />
      <span>{source} · {progress}%</span><button onClick={cancelDownload}>Отменить скачивание</button>
    </div>}
    {room && !shared && <details>
      <summary>Раздача вручную</summary>
      <div className="row">
        <button disabled={busy} onClick={() => fileRef.current?.click()}>Выбрать манифест выпуска</button>
        {cached && <button disabled={busy} onClick={() => void publish(null)}>Раздать скачанное</button>}
      </div>
      <input hidden ref={fileRef} id="update-manifest" type="file" accept=".json" onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) void publish(file);
      }} />
    </details>}
    {message && <p role="status">{message}</p>}
  </section>;
}
