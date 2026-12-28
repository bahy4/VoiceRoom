import { useEffect, useState } from 'react';
import { isPushToTalkKey } from './storage';
import type { PushToTalkKey } from './storage';

const mouseCodes: Partial<Record<number, PushToTalkKey>> = { 1: 'MouseMiddle', 3: 'Mouse4', 4: 'Mouse5' };
const labels: Partial<Record<PushToTalkKey, string>> = {
  MouseMiddle: 'Колесо мыши',
  Mouse4: 'Боковая кнопка мыши 1',
  Mouse5: 'Боковая кнопка мыши 2',
  Space: 'Пробел',
  ShiftLeft: 'Левый Shift',
  ShiftRight: 'Правый Shift',
  ControlLeft: 'Левый Ctrl',
  ControlRight: 'Правый Ctrl',
  AltLeft: 'Левый Alt',
  AltRight: 'Правый Alt',
  ArrowUp: 'Стрелка вверх',
  ArrowDown: 'Стрелка вниз',
  ArrowLeft: 'Стрелка влево',
  ArrowRight: 'Стрелка вправо'
};

export function bindingLabel(key: PushToTalkKey) {
  return labels[key] ?? key.replace(/^(Key|Digit)/, '');
}

type Props = { binding: PushToTalkKey; onBind: (key: PushToTalkKey) => void; disabled: boolean };

export default function WalkieBinding({ binding, onBind, disabled }: Props) {
  const [capturing, setCapturing] = useState(false);

  useEffect(() => {
    if (disabled) { setCapturing(false); return; }
    if (!capturing) return;
    const cancel = () => setCapturing(false);
    const bind = (key: PushToTalkKey, event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      onBind(key);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        return;
      }
      if (event.repeat) return;
      const code = /^[a-z]$/i.test(event.key) ? 'Key' + event.key.toUpperCase() : event.code;
      if (isPushToTalkKey(code)) bind(code, event);
    };
    const onMouse = (event: MouseEvent) => {
      const key = mouseCodes[event.button];
      if (key) bind(key, event);
      else if (!(event.target instanceof Element && event.target.closest('#ptt-key'))) cancel();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onMouse, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onMouse, true);
      window.removeEventListener('blur', cancel);
    };
  }, [capturing, disabled, onBind]);

  return <button id="ptt-key" type="button" disabled={disabled} aria-pressed={capturing}
    aria-label={capturing ? 'Нажмите клавишу или боковую кнопку мыши. Escape отменяет выбор.'
      : `Назначить кнопку рации. Сейчас: ${bindingLabel(binding)}`}
    onClick={() => setCapturing(current => !current)}>
    {capturing ? 'Нажмите клавишу или кнопку мыши · Esc для отмены' : bindingLabel(binding)}
  </button>;
}
