import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { cleanName, createSecret, forgetUpdateRoom, invitation, loadMicProcessing, loadMicThreshold, loadPushToTalk, loadRoomMic, loadSettings,
  parseInvitation, parseRelayUrls, rememberUpdateRoom, saveMicProcessing, saveMicThreshold, savePushToTalk, saveRoomMic,
  loadVoiceRelay, saveVoiceRelay, saveSettings, takeUpdateRoom } from './storage';
import type { PushToTalk, PushToTalkKey, SavedRoom, Settings, Strategy } from './storage';
import type { AppliedProcessing, MicProcessing } from './audio';
import MicTest from './MicTest';
import { RoomMicLevel } from './MicLevel';
import WalkieBinding, { bindingLabel } from './WalkieBinding';
import UpdatePanel from './UpdatePanel';
import { VoiceSession, relayUrls } from './voice';
import type { PeerView, Snapshot } from './voice';
import { fmt } from './stats';
import { version } from '../package.json';
import { gateOff } from './voiceGate';

function routeLabel(peer: PeerView) {
  if (peer.via !== null) return `Через участника «${peer.via}»`;
  if (peer.stats?.connection !== 'connected') return 'Маршрут не подтверждён';
  if (peer.stats?.route === 'direct') return 'Прямое P2P';
  if (peer.stats?.route === 'relay') return 'Через TURN';
  return 'Маршрут неизвестен';
}

function PeerRow({ peer, volume }: { peer: PeerView; volume: (value: number) => void }) {
  const stats = peer.stats;
  return <article className={`participant ${peer.speaking ? 'speaking' : ''}`}>
    <div className="person">
      <span className="avatar">{peer.name.charAt(0).toUpperCase()}</span>
      <div className="person-text">
        <strong>{peer.name}</strong>
        <span>{peer.speaking ? 'Говорит' : peer.mic ? 'Микрофон включён' : 'Микрофон выключен'} · {peer.audio ? 'Аудиопоток' : 'Ожидание аудио'}</span>
      </div>
    </div>
    <label className="volume">Громкость <input type="range" min="0" max="200" value={peer.volume}
      onChange={event => volume(Number(event.target.value))} aria-label={`Громкость: ${peer.name}`} />
      <span>{peer.volume}%</span></label>
    <div className={`route ${stats?.connection === 'connected' && stats.route === 'direct' ? 'positive' : ''}`}>{routeLabel(peer)}</div>
    <dl className="stats">
      <div><dt>WebRTC / ICE</dt><dd>{stats?.connection ?? '—'} / {stats?.ice ?? '—'}</dd></div>
      <div><dt>Сбор ICE</dt><dd>{stats?.gathering ?? '—'}</dd></div>
      <div><dt>RTT, мс</dt><dd>{fmt(stats?.rttMs)}</dd></div>
      <div><dt>Jitter, мс</dt><dd>{fmt(stats?.jitterMs)}</dd></div>
      <div><dt>Потери вход, пакетов / %</dt><dd>{fmt(stats?.lossPackets, 0)} / {fmt(stats?.lossPercent, 2)}</dd></div>
      <div><dt>Потери выход, % RTCP</dt><dd>{fmt(stats?.remoteLossPercent, 2)}</dd></div>
      <div><dt>Битрейт вход / выход, кбит/с</dt><dd>{fmt(stats?.inKbps)} / {fmt(stats?.outKbps)}</dd></div>
      <div><dt>ICE лок. / удал.</dt><dd>{stats?.localCandidate ?? '—'} / {stats?.remoteCandidate ?? '—'}</dd></div>
      <div><dt>Протокол</dt><dd>{stats?.protocol ?? '—'}</dd></div>
      <div><dt>Кодек вход / выход</dt><dd>{stats?.codecIn ?? '—'} / {stats?.codecOut ?? '—'}</dd></div>
    </dl>
  </article>;
}

const processingControls = [
  ['echo', 'Подавление эха'],
  ['noise', 'Шумоподавление'],
  ['gain', 'Автоусиление']
] as const;

export default function App() {
  const [settings, setSettings] = useState(loadSettings);
  const [processing, setProcessing] = useState(loadMicProcessing);
  const [ptt, setPtt] = useState(loadPushToTalk);
  const [threshold, setThreshold] = useState(loadMicThreshold);
  const [allowRelay, setAllowRelay] = useState(loadVoiceRelay);
  const [previewProcessing, setPreviewProcessing] = useState<AppliedProcessing | null>(null);
  const [nameInput, setNameInput] = useState(settings.name);
  const [roomName, setRoomName] = useState('');
  const [inviteInput, setInviteInput] = useState('');
  const [joinName, setJoinName] = useState('');
  const [active, setActive] = useState<SavedRoom | null>(null);
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [lastReport, setLastReport] = useState('');
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [changing, setChanging] = useState(false);
  const [relayInput, setRelayInput] = useState(settings.relayOverrides[settings.strategy].join('\n'));
  const sessionRef = useRef<VoiceSession | null>(null);
  const transition = useRef(false);
  const settingsRef = useRef(settings);
  const readMicLevel = useCallback(() => sessionRef.current?.micLevel() ?? gateOff, []);

  function persist(next: Settings) {
    try { saveSettings(next); }
    catch {
      setError('Не удалось сохранить данные локально. Проверьте свободное место и права доступа.');
      return false;
    }
    settingsRef.current = next;
    setSettings(next);
    return true;
  }

  const refreshDevices = useCallback(async () => {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      setDevices(list.filter(device => device.kind === 'audioinput'));
    } catch { setError('Не удалось получить список микрофонов.'); }
  }, []);

  const updatePreviewProcessing = useCallback((applied: AppliedProcessing | null) => {
    setPreviewProcessing(applied);
    if (applied) void refreshDevices();
  }, [refreshDevices]);

  useEffect(() => {
    void refreshDevices();
    const change = () => void refreshDevices();
    const unload = () => { void sessionRef.current?.close().catch(() => {}); };
    navigator.mediaDevices?.addEventListener('devicechange', change);
    window.addEventListener('pagehide', unload);
    return () => {
      navigator.mediaDevices?.removeEventListener('devicechange', change);
      window.removeEventListener('pagehide', unload);
      unload();
    };
  }, [refreshDevices]);

  useEffect(() => {
    const room = takeUpdateRoom(settingsRef.current.rooms, version);
    if (room) void connect(room);
  }, []);

  function saveName(event: FormEvent) {
    event.preventDefault();
    const name = cleanName(nameInput);
    if (!name) { setError('Введите имя.'); return; }
    setError('');
    setNameInput(name);
    if (!persist({ ...settingsRef.current, name })) return;
    sessionRef.current?.setName(name);
    setNotice('Имя сохранено.');
  }

  async function copy(value: string, success: string) {
    try { await window.voiceRoom.copy(value); setNotice(success); setError(''); }
    catch { setError('Не удалось скопировать в буфер обмена.'); }
  }

  function createRoom(event: FormEvent) {
    event.preventDefault();
    const name = cleanName(roomName);
    if (!name) { setError('Введите название комнаты.'); return; }
    const room = { name, secret: createSecret() };
    if (!persist({ ...settingsRef.current, rooms: [...settingsRef.current.rooms, room] })) return;
    setRoomName('');
    setNotice('Комната сохранена. Можно скопировать приглашение и войти.');
    setError('');
  }

  async function leaveCurrent() {
    const current = sessionRef.current;
    if (!current) return;
    setLastReport(current.report());
    sessionRef.current = null;
    try { await current.close(); }
    catch { setError('Завершение сетевого сеанса вернуло ошибку.'); }
    setActive(null);
  }

  async function connect(room: SavedRoom) {
    if (transition.current) return;
    if (!settingsRef.current.name) { setError('Сначала сохраните имя пользователя.'); return; }
    transition.current = true;
    setChanging(true);
    setError('');
    setNotice('');
    try {
      await leaveCurrent();
      const session = new VoiceSession(room, settingsRef.current, processing, ptt.enabled ? ptt.key : null, threshold, allowRelay, snapshot => {
        if (sessionRef.current === session) setSnap(snapshot);
      });
      sessionRef.current = session;
      setActive(room);
      setSnap(session.snapshot());
      void session.start(settingsRef.current.micId, loadRoomMic(room.secret));
    } catch {
      setError('Не удалось начать сеанс VoiceRoom.');
    } finally { transition.current = false; setChanging(false); }
  }

  function joinInvitation(event: FormEvent) {
    event.preventDefault();
    try {
      const secret = parseInvitation(inviteInput);
      const existing = settingsRef.current.rooms.find(room => room.secret === secret);
      const room = existing ?? { name: cleanName(joinName) || 'Комната друзей', secret };
      if (!existing && !persist({ ...settingsRef.current, rooms: [...settingsRef.current.rooms, room] })) return;
      setInviteInput('');
      setJoinName('');
      void connect(room);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Некорректное приглашение.'); }
  }

  async function leave() {
    if (transition.current) return;
    transition.current = true;
    setChanging(true);
    try { await leaveCurrent(); setNotice('Вы вышли из комнаты. Приглашение сохранено.'); }
    finally { transition.current = false; setChanging(false); }
  }

  async function installUpdate(targetVersion: string) {
    if (active) {
      try { rememberUpdateRoom(active, targetVersion); } catch { /* Rejoining is optional. */ }
    }
    try { await window.voiceRoom.updates.install(targetVersion); }
    catch (error) {
      try { forgetUpdateRoom(); } catch { /* The installer error still reaches the UI. */ }
      throw error;
    }
  }

  async function toggleMic() {
    const session = sessionRef.current;
    if (!session || !active) return;
    await session.toggleMic(settingsRef.current.micId);
    if (sessionRef.current === session) rememberMic(active, session);
    void refreshDevices();
  }

  function rememberMic(room: SavedRoom, session: VoiceSession) {
    const { micArmed, pttArmed } = session.snapshot();
    try { saveRoomMic(room.secret, micArmed || pttArmed); }
    catch { setError('Не удалось запомнить состояние микрофона для этой комнаты.'); }
  }

  async function changeDevice(deviceId: string) {
    const session = sessionRef.current;
    if (session && !await session.selectMic(deviceId)) return;
    persist({ ...settingsRef.current, micId: deviceId });
    void refreshDevices();
  }

  async function changeProcessing(key: keyof MicProcessing, enabled: boolean) {
    const next = { ...processing, [key]: enabled };
    const session = sessionRef.current;
    setError('');
    if (session && !await session.setMicProcessing(settingsRef.current.micId, next)) {
      if (sessionRef.current === session) setError('Не удалось изменить обработку микрофона. Подробности в журнале.');
      return;
    }
    setProcessing(next);
    try { saveMicProcessing(next); }
    catch { setError('Не удалось сохранить настройки обработки микрофона.'); }
  }

  async function changePushToTalk(next: PushToTalk) {
    try { savePushToTalk(next); }
    catch { setError('Не удалось сохранить настройки режима рации.'); return; }
    setPtt(next);
    setError('');
    const session = sessionRef.current;
    if (!session || !active) return;
    await session.setPushToTalkKey(next.enabled ? next.key : null, settingsRef.current.micId);
    if (sessionRef.current === session) rememberMic(active, session);
  }

  function changeThreshold(value: number) {
    try { saveMicThreshold(value); }
    catch { setError('Не удалось сохранить порог передачи.'); return; }
    setThreshold(value);
    sessionRef.current?.setMicThreshold(value);
  }

  function changeVoiceRelay(enabled: boolean) {
    try { saveVoiceRelay(enabled); }
    catch { setError('Не удалось сохранить настройку передачи голоса.'); return; }
    setAllowRelay(enabled);
    sessionRef.current?.setAllowRelay(enabled);
  }

  function changeStrategy(strategy: Strategy) {
    if (!persist({ ...settingsRef.current, strategy })) return;
    setRelayInput(settingsRef.current.relayOverrides[strategy].join('\n'));
    setError('');
  }

  function saveRelays(event: FormEvent) {
    event.preventDefault();
    try {
      const current = settingsRef.current;
      const urls = parseRelayUrls(relayInput);
      if (!persist({ ...current, relayOverrides: { ...current.relayOverrides, [current.strategy]: urls } })) return;
      setNotice('Настройки сигнализации сохранены.');
      setError('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Некорректный адрес.'); }
  }

  const relays = relayUrls(settings);
  const count = active ? (snap?.peers.length ?? 0) + 1 : 0;
  const openCount = snap?.relays.filter(relay => relay.open).length ?? 0;
  const selectedMissing = settings.micId && !devices.some(device => device.deviceId === settings.micId);
  const walkieDisabled = changing || Boolean(active && (snap?.phase !== 'ready' || snap.micBusy));
  const micLabel = active && snap?.micBusy ? 'Подключение микрофона…' : ptt.enabled
    ? (snap?.pttArmed && active ? 'Выключить рацию' : 'Включить рацию')
    : (snap?.micArmed && active ? 'Выключить микрофон' : 'Включить микрофон');

  return <div className="app">
    <header className="topbar">
      <div className="brand"><div className="brand-mark" aria-hidden="true">VR</div>
        <div><h1>VoiceRoom</h1><p>Голосовая связь P2P</p></div></div>
      <span className="version">{version}</span>
    </header>
    <div className="layout">
      <aside className="sidebar">
        <section>
          <h2>Профиль</h2>
          <form onSubmit={saveName} className="stack">
            <label htmlFor="username">Ваше имя</label>
            <input id="username" value={nameInput} maxLength={40} onChange={event => setNameInput(event.target.value)} placeholder="Имя для друзей" />
            <button type="submit">Сохранить имя</button>
          </form>
        </section>
        <section>
          <h2>Мои комнаты</h2>
          <div className="rooms">
            {settings.rooms.length === 0 && <p className="muted">Сохранённых комнат пока нет.</p>}
            {settings.rooms.map(room => <div key={room.secret} className={`room ${active?.secret === room.secret ? 'selected' : ''}`}>
              <strong>{room.name}</strong>
              <div className="row">
                <button disabled={changing || active?.secret === room.secret} onClick={() => void connect(room)}>{active?.secret === room.secret ? 'Вы в комнате' : 'Войти'}</button>
                <button onClick={() => void copy(invitation(room.secret), 'Приглашение скопировано.')}>Копировать ссылку</button>
              </div>
            </div>)}
          </div>
          <form className="stack" onSubmit={createRoom}>
            <label htmlFor="new-room">Новая комната</label>
            <input id="new-room" value={roomName} maxLength={40} onChange={event => setRoomName(event.target.value)} placeholder="Например, Dota 2" />
            <button className="primary" type="submit">Создать комнату</button>
          </form>
        </section>
        <section>
          <h2>Приглашение</h2>
          <form className="stack" onSubmit={joinInvitation}>
            <label htmlFor="invitation">Ссылка от друга</label>
            <input id="invitation" type="password" autoComplete="off" spellCheck={false} value={inviteInput}
              onChange={event => setInviteInput(event.target.value)} placeholder="voiceroom://join/v1/…" />
            <input aria-label="Локальное название комнаты" value={joinName} maxLength={40}
              onChange={event => setJoinName(event.target.value)} placeholder="Название (необязательно)" />
            <button className="primary" disabled={changing} type="submit">Сохранить и войти</button>
          </form>
        </section>
        <section>
          <h2>Сигнализация</h2>
          <label htmlFor="strategy">Способ обнаружения</label>
          <select id="strategy" disabled={Boolean(active) || changing} value={settings.strategy}
            onChange={event => changeStrategy(event.target.value as Strategy)}>
            <option value="nostr">Nostr</option><option value="torrent">BitTorrent</option>
          </select>
          <p className="muted">Все участники используют один способ. Для смены выйдите из комнаты.</p>
          <details>
            <summary>Ретрансляторы ({relays.length})</summary>
            <ul className="relay-hosts">{relays.map(url => <li key={url}>{new URL(url).host}</li>)}</ul>
            <form className="stack" onSubmit={saveRelays}>
              <label htmlFor="relay-urls">Свой список, по одному wss:// на строку</label>
              <textarea id="relay-urls" disabled={Boolean(active)} rows={3} value={relayInput} onChange={event => setRelayInput(event.target.value)} placeholder="Пусто — список по умолчанию" />
              <button disabled={Boolean(active) || changing}>Сохранить список</button>
            </form>
          </details>
        </section>
      </aside>
      <main className="main">
        {(notice || error) && <div role={error ? 'alert' : 'status'} className={`notice ${error ? 'error' : ''}`}>
          <span>{error || notice}</span><button aria-label="Закрыть уведомление" onClick={() => {setError('');setNotice('');}}>×</button>
        </div>}
        <section className="panel session-panel">
          <div className="section-heading">
            <div><h2>{active?.name ?? 'Голосовая комната'}</h2>
              <p>{active ? `${count}/10 участников · ${settings.strategy === 'nostr' ? 'Nostr' : 'BitTorrent'}` : 'Выберите сохранённую комнату или добавьте приглашение.'}</p>
            </div>
            {active && <div className="row"><button disabled={changing} onClick={() => void connect(active)}>Переподключиться</button>
              <button className="danger" disabled={changing} onClick={() => void leave()}>Выйти</button></div>}
          </div>
          <div className="controls">
            <button className={(snap?.micArmed || snap?.pttArmed) && active ? 'on' : ''}
              disabled={!active || changing || snap?.phase !== 'ready' || snap.micBusy}
              onClick={() => void toggleMic()}>{micLabel}</button>
            <button className={snap?.deafened && active ? 'danger' : ''} disabled={!active}
              onClick={() => sessionRef.current?.toggleDeafen()}>{active && snap?.deafened ? 'Включить звук' : 'Выключить звук'}</button>
            {active && <button aria-pressed={Boolean(snap?.monitoring)} className={snap?.monitoring ? 'on' : ''}
              disabled={changing || snap?.phase !== 'ready' || snap.micBusy}
              onClick={() => sessionRef.current?.toggleMonitoring()}>
              {snap?.monitoring ? 'Выключить прослушивание' : 'Слушать себя'}
            </button>}
            {active && snap?.audioBlocked && <button onClick={() => sessionRef.current?.retryAudio()}>Возобновить звук</button>}
          </div>
          {active && snap?.monitoring && <p className="muted">
            {snap.micOn ? 'Прослушивание передачи включено.' : 'Прослушивание ждёт передачи микрофона.'} Используйте наушники.
          </p>}
          <div className="device">
            <label htmlFor="mic">Микрофон</label>
            <select id="mic" value={settings.micId} disabled={Boolean(active && (snap?.micBusy || snap?.phase !== 'ready'))}
              onChange={event => void changeDevice(event.target.value)}>
              <option value="">Системный по умолчанию</option>
              {selectedMissing && <option value={settings.micId}>Ранее выбранное устройство</option>}
              {devices.filter(device => device.deviceId && device.deviceId !== 'default').map((device, index) =>
                <option key={device.deviceId} value={device.deviceId}>{device.label || `Микрофон ${index + 1}`}</option>)}
            </select>
            <button onClick={() => void refreshDevices()}>Обновить</button>
          </div>
          <fieldset className="mic-processing" disabled={changing || Boolean(active && snap?.micBusy)}>
            <legend>Обработка микрофона</legend>
            <div className="row">{processingControls.map(([key, label]) => {
              const actual = active ? snap?.micProcessing[key] : previewProcessing?.[key];
              return <label key={key} className="processing-option">
                <input id={`processing-${key}`} type="checkbox" checked={processing[key]}
                  onChange={event => void changeProcessing(key, event.target.checked)} />
                <span>{label}</span>
                {actual != null && <span className="muted" data-applied={actual}>
                  {actual ? 'Активно' : 'Отключено'}
                </span>}
              </label>;
            })}</div>
          </fieldset>
          {!active && !changing && <MicTest deviceId={settings.micId} processing={processing}
            onApplied={updatePreviewProcessing} threshold={threshold} onThreshold={changeThreshold} walkie={ptt.enabled} />}
          {active && <RoomMicLevel enabled={Boolean(snap?.micArmed || snap?.pttArmed)} readLevel={readMicLevel}
            threshold={threshold} onThreshold={changeThreshold} walkie={ptt.enabled} />}
          <div className="push-to-talk row">
            <label className="processing-option">
              <input type="checkbox" id="ptt-enabled" checked={ptt.enabled} disabled={walkieDisabled}
                onChange={event => void changePushToTalk({ ...ptt, enabled: event.target.checked })} />
              Режим рации
            </label>
            {ptt.enabled && <WalkieBinding binding={ptt.key} disabled={walkieDisabled}
              onBind={(key: PushToTalkKey) => void changePushToTalk({ ...ptt, key })} />}
            {active && ptt.enabled && <span className="muted">
              {snap?.pttArmed ? `Для передачи удерживайте кнопку «${bindingLabel(ptt.key)}»` : 'Включите рацию в комнате'}
            </span>}
            {!active && ptt.enabled && <span className="muted">
              Нажмите на назначенную кнопку, чтобы поменять её.
            </span>}
          </div>
          {active && snap && <div className={`self ${snap.speaking ? 'speaking' : ''}`}>
            <span className="avatar">{settings.name.charAt(0).toUpperCase()}</span>
            <strong>{settings.name} (вы)</strong>
            <span>{snap.speaking ? 'Говорите' : snap.micOn ? 'Микрофон включён'
              : snap.pttArmed ? 'Рация ждёт нажатия' : snap.micArmed ? 'Ожидание сигнала выше порога' : 'Микрофон выключен'}</span>
          </div>}
        </section>

        <section className="panel">
          <div className="section-heading">
            <div><h2>Собеседники</h2><p>{active ? `Подключено: ${snap?.peers.length ?? 0}` : 'Нет активного сеанса'}</p></div>
          </div>
          <label className="processing-option">
            <input id="voice-relay" type="checkbox" checked={allowRelay} disabled={changing}
              onChange={event => changeVoiceRelay(event.target.checked)} />
            Помогать собеседникам соединяться через мой компьютер
          </label>
          {Boolean(snap?.forwarded && active) && <p className="muted" role="status">Ваш компьютер сейчас пересылает голос.</p>}
          {!active ? <div className="empty">Войдите в комнату, чтобы увидеть участников.</div> :
            snap?.peers.length ? <div className="participants">{snap.peers.map(peer =>
              <PeerRow key={peer.id} peer={peer} volume={value => sessionRef.current?.setVolume(peer.id, value)} />)}</div> :
              <div className="empty"><strong>{snap?.phase === 'error' ? 'Ошибка подключения' : 'Ожидаем участников…'}</strong>
                <p>{snap?.phase === 'starting' ? 'Инициализация комнаты.' : 'Убедитесь, что друг использует то же приглашение и способ сигнализации.'}</p></div>}
        </section>

        <UpdatePanel room={active && !changing ? sessionRef.current?.getUpdateRoom() ?? null : null} install={installUpdate} />
        <section className="panel diagnostics">
          <div className="section-heading">
            <div><h2>Диагностика {active ? '' : snap ? 'последнего сеанса' : ''}</h2>
              <p>{active ? `Сеть: ${snap?.online ? 'доступна' : 'нет связи'} · Сокеты: ${openCount}/${snap?.relays.length ?? 0}` : 'Отчёт не содержит имён, IP-адресов или секретов комнат.'}</p></div>
            <button disabled={!active && !lastReport} onClick={() => void copy(sessionRef.current?.report() ?? lastReport, 'Диагностический отчёт скопирован.')}>Копировать отчёт</button>
          </div>
          {snap && <><div className="relays">{snap.relays.map((relay, index) => <div key={relay.label}>
            <span className={`dot ${relay.open ? 'live' : ''}`} />
            <span>{active && relays[index] ? new URL(relays[index]).host : relay.label}</span>
            <span className="muted">{relay.state}</span></div>)}</div>
            <div className="journal" aria-label="Журнал соединения">
              {snap.logs.slice().reverse().map((entry, index) => <div key={`${entry.time}-${index}`}><time>{new Date(entry.time).toLocaleTimeString('ru-RU')}</time><span>{entry.text}</span></div>)}
            </div></>}
          <p className="muted">Метрики WebRTC обновляются каждые 2 секунды. «—» означает отсутствие данных. Открытый сокет показывает связь с ретранслятором, выбранная пара ICE показывает маршрут медиа.</p>
        </section>
      </main>
    </div>
  </div>;
}
