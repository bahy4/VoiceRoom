export const micMonitorGain = 0.25;

export class Meter {
  private readonly source: MediaStreamAudioSourceNode;
  private readonly analyser: AnalyserNode;
  private readonly samples: Float32Array<ArrayBuffer>;
  private lastSpeech = -Infinity;

  constructor(context: AudioContext, stream: MediaStream, output?: AudioNode, windowSize = 512) {
    this.source = context.createMediaStreamSource(stream);
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = windowSize;
    this.samples = new Float32Array(this.analyser.fftSize);
    this.source.connect(this.analyser);
    if (output) this.analyser.connect(output);
  }

  rms() {
    this.analyser.getFloatTimeDomainData(this.samples);
    let energy = 0;
    for (const sample of this.samples) energy += sample * sample;
    return Math.sqrt(energy / this.samples.length);
  }

  speaking(level = this.rms()) {
    if (level > 0.02) this.lastSpeech = performance.now();
    return performance.now() - this.lastSpeech < 320;
  }

  close() {
    this.source.disconnect();
    this.analyser.disconnect();
  }
}

const micErrors: Record<string, string> = {
  NotAllowedError: 'Нет разрешения на микрофон. Проверьте конфиденциальность Windows.',
  NotFoundError: 'Микрофон не найден. Подключите устройство.',
  NotReadableError: 'Микрофон недоступен. Возможно, он занят другим приложением.',
  OverconstrainedError: 'Выбранный микрофон больше недоступен. Выберите другой.',
  AbortError: 'Захват микрофона прерван.',
  SecurityError: 'Операционная система запретила захват микрофона.'
};

export function microphoneError(error: unknown) {
  return error instanceof DOMException && micErrors[error.name]
    ? micErrors[error.name] : 'Не удалось включить микрофон.';
}

export type MicProcessing = { echo: boolean; noise: boolean; gain: boolean };
export type AppliedProcessing = { [K in keyof MicProcessing]: boolean | null };

export function appliedProcessing(track: MediaStreamTrack): AppliedProcessing {
  const settings = track.getSettings();
  return {
    echo: typeof settings.echoCancellation === 'string' ? true : settings.echoCancellation ?? null,
    noise: settings.noiseSuppression ?? null,
    gain: settings.autoGainControl ?? null
  };
}

export async function openMicrophone(deviceId: string, processing: MicProcessing) {
  return navigator.mediaDevices.getUserMedia({
    video: false,
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      channelCount: { ideal: 1 },
      echoCancellation: processing.echo,
      noiseSuppression: processing.noise,
      autoGainControl: processing.gain
    }
  });
}
