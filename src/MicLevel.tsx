import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { gateOff } from './voiceGate';

type Props = {
  level: number;
  threshold: number;
  onThreshold: (value: number) => void;
  walkie: boolean;
};

export default function MicLevel({ level, threshold, onThreshold, walkie }: Props) {
  const thresholdLabel = threshold === gateOff ? 'Выкл.' : `${threshold} дБFS`;
  const width = `${(1 - level / gateOff) * 100}%`;
  return <div className="mic-level">
    <div className="row">
      <label htmlFor="mic-threshold">Порог передачи · {thresholdLabel}</label>
      <span className="muted" aria-label="Уровень микрофона">{level <= gateOff ? '—' : `${Math.round(level)} дБFS`}</span>
    </div>
    <input id="mic-threshold" type="range" min={gateOff} max={0} step={1} value={threshold}
      style={{ '--mic-level': width } as CSSProperties} aria-label="Порог передачи"
      aria-valuetext={thresholdLabel} disabled={walkie}
      onChange={event => onThreshold(event.target.valueAsNumber)} />
    <small className="muted">{walkie ? 'В режиме рации передачей управляет кнопка.'
      : 'Передача начинается, когда уровень микрофона доходит до ползунка.'}</small>
  </div>;
}

export function RoomMicLevel({ enabled, readLevel, ...props }: Omit<Props, 'level'> & {
  enabled: boolean;
  readLevel: () => number;
}) {
  const [level, setLevel] = useState(gateOff);
  useEffect(() => {
    if (!enabled) return;
    const update = () => setLevel(Math.round(readLevel()));
    update();
    const timer = window.setInterval(update, 100);
    return () => window.clearInterval(timer);
  }, [enabled, readLevel]);
  return <MicLevel {...props} level={enabled ? level : gateOff} />;
}
