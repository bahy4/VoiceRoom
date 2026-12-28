export const gateOff = -60;
export const gateInterval = 20;

export function levelDb(rms: number) {
  return Math.max(gateOff, Math.min(0, 20 * Math.log10(rms)));
}

export class VoiceGate {
  private lastAbove = -Infinity;

  reset() {
    this.lastAbove = -Infinity;
  }

  allows(level: number, threshold: number, now = performance.now()) {
    if (threshold === gateOff) return true;
    const wasOpen = now - this.lastAbove < 250;
    if (level >= (wasOpen ? Math.max(gateOff + 0.1, threshold - 3) : threshold)) {
      this.lastAbove = now;
      return true;
    }
    return wasOpen;
  }
}
