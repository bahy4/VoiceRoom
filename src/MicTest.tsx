import { useEffect, useRef, useState } from 'react';
import { appliedProcessing, Meter, micMonitorGain, microphoneError, openMicrophone } from './audio';
import type { AppliedProcessing, MicProcessing } from './audio';
import MicLevel from './MicLevel';
import { gateInterval, gateOff, levelDb, VoiceGate } from './voiceGate';

type Props = {
  deviceId: string;
  processing: MicProcessing;
  onApplied: (settings: AppliedProcessing | null) => void;
  threshold: number;
  onThreshold: (value: number) => void;
  walkie: boolean;
};

export default function MicTest({ deviceId, processing, onApplied, threshold, onThreshold, walkie }: Props) {
  const [running, setRunning] = useState(false);
  const [ready, setReady] = useState(false);
  const [monitoring, setMonitoring] = useState(false);
  const [level, setLevel] = useState(gateOff);
  const [error, setError] = useState('');
  const outputRef = useRef<GainNode | null>(null);
  const monitoringRef = useRef(false);
  const thresholdRef = useRef(gateOff);
  const activeThreshold = walkie ? gateOff : threshold;

  useEffect(() => { thresholdRef.current = activeThreshold; }, [activeThreshold]);

  useEffect(() => {
    if (!running) return;
    let disposed = false;
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let meter: Meter | undefined;
    let timer: number | undefined;
    setReady(false);
    setLevel(gateOff);

    async function start() {
      try {
        const captured = await openMicrophone(deviceId, processing);
        if (disposed) {
          captured.getTracks().forEach(track => track.stop());
          return;
        }
        stream = captured;
        const track = captured.getAudioTracks()[0];
        if (!track) throw new Error('Empty microphone stream');
        context = new AudioContext();
        const output = context.createGain();
        output.gain.value = 0;
        output.connect(context.destination);
        outputRef.current = output;
        meter = new Meter(context, captured, output, 1024);
        track.addEventListener('ended', () => {
          if (disposed) return;
          setError('Микрофон отключён системой.');
          setRunning(false);
        }, { once: true });
        await context.resume();
        if (disposed || track.readyState !== 'live') return;
        onApplied(appliedProcessing(track));
        const gate = new VoiceGate();
        let lastThreshold = thresholdRef.current;
        let ticks = 0;
        timer = window.setInterval(() => {
          const db = levelDb(meter?.rms() ?? 0);
          const threshold = thresholdRef.current;
          if (lastThreshold !== threshold) gate.reset();
          lastThreshold = threshold;
          const passing = gate.allows(db, threshold);
          output.gain.value = passing && monitoringRef.current ? micMonitorGain : 0;
          if (ticks++ % 4 === 0) setLevel(Math.round(db));
        }, gateInterval);
        setReady(true);
      } catch (reason) {
        if (disposed) return;
        setError(microphoneError(reason));
        setRunning(false);
      }
    }

    void start();
    return () => {
      disposed = true;
      window.clearInterval(timer);
      outputRef.current?.disconnect();
      outputRef.current = null;
      meter?.close();
      stream?.getTracks().forEach(track => track.stop());
      void context?.close().catch(() => {});
      onApplied(null);
    };
  }, [running, deviceId, processing, onApplied]);

  function toggleMonitoring() {
    const output = outputRef.current;
    if (!output) return;
    monitoringRef.current = !monitoring;
    if (monitoring) output.gain.value = 0;
    setMonitoring(!monitoring);
  }

  return <section className="mic-test" aria-label="Локальный тест микрофона">
    <div className="row">
      <button onClick={() => {
        setError('');
        monitoringRef.current = false;
        setMonitoring(false);
        setRunning(!running);
      }}>
        {running ? 'Остановить тест' : 'Проверить микрофон'}
      </button>
      {running && <button aria-pressed={monitoring} disabled={!ready} onClick={toggleMonitoring}>
        {monitoring ? 'Выключить прослушивание' : 'Слушать себя'}
      </button>}
    </div>
    <MicLevel level={running ? level : gateOff} threshold={threshold} onThreshold={onThreshold} walkie={walkie} />
    {running && !ready && <p className="muted">Подключение микрофона…</p>}
    {running && <p className="muted">Звук остаётся на этом устройстве. Для прослушивания используйте наушники.</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
