// Lightweight procedural Web Audio synth (Hole K):
// Rate-limited mineral chisel pops up close, softly attenuated when zoomed far out.

const PENTATONIC_HZ = [330, 392, 440, 523.25, 587.33, 659.25, 783.99, 880];

export class PixelAudio {
  private ctx: AudioContext | null = null;
  private muted = false;
  private lastPopAt = 0;
  private lastSmashAt = 0;
  private noteIdx = 0;

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    return this.muted;
  }

  unlock(): void {
    if (this.muted) return;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  }

  onStepEvents(breaks: number, smashHits: number, zoom: number): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const now = performance.now();

    // Smoothly attenuate & soften tone as camera zooms out (0.2x..4x)
    const zoomFactor = Math.max(0.18, Math.min(1, (zoom - 0.15) / 2.2));

    if (breaks > 0 && now - this.lastPopAt >= 68) {
      this.lastPopAt = now;
      const t = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const freq = PENTATONIC_HZ[this.noteIdx % PENTATONIC_HZ.length] * (0.94 + Math.random() * 0.12);
      this.noteIdx++;

      osc.type = zoom < 0.7 ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(freq * (0.75 + 0.25 * zoomFactor), t);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.6, t + 0.045);

      const peak = (0.025 + Math.min(0.035, breaks * 0.002)) * zoomFactor;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(peak, t + 0.004);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);

      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(t);
      osc.stop(t + 0.06);
    }

    if (smashHits > 0 && now - this.lastSmashAt >= 110) {
      this.lastSmashAt = now;
      const t = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(145, t);
      osc.frequency.exponentialRampToValueAtTime(52, t + 0.09);

      const peak = 0.055 * zoomFactor;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(peak, t + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.095);

      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(t);
      osc.stop(t + 0.1);
    }
  }

  dispose(): void {
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
