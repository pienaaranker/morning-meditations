// Wraps MediaRecorder with pause/resume, a level meter and a screen wake lock
// (phones stop recording when the screen locks).
const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm'];

export class Recorder {
  #stream; #rec; #chunks = []; #ctx; #raf; #wakeLock;
  #accumulated = 0; #segmentStart = 0; #onLevel;
  startedAt = 0;

  constructor({ onLevel } = {}) {
    this.#onLevel = onLevel ?? (() => {});
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.#rec) this.#lock();
    });
  }

  get state() { return this.#rec?.state ?? 'inactive'; }

  async start() {
    this.#stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const mimeType = MIME_CANDIDATES.find((t) => window.MediaRecorder?.isTypeSupported?.(t));
    this.#rec = new MediaRecorder(this.#stream, { ...(mimeType && { mimeType }), audioBitsPerSecond: 32000 });
    this.#chunks = [];
    this.#rec.ondataavailable = (e) => { if (e.data.size) this.#chunks.push(e.data); };
    this.#rec.start(1000);
    this.startedAt = Date.now();
    this.#accumulated = 0;
    this.#segmentStart = performance.now();
    this.#meter();
    this.#lock();
  }

  pause() {
    if (this.#rec?.state !== 'recording') return;
    this.#rec.pause();
    this.#accumulated += performance.now() - this.#segmentStart;
  }

  resume() {
    if (this.#rec?.state !== 'paused') return;
    this.#rec.resume();
    this.#segmentStart = performance.now();
  }

  /** Seconds recorded, excluding pauses. */
  elapsed() {
    const running = this.#rec?.state === 'recording' ? performance.now() - this.#segmentStart : 0;
    return (this.#accumulated + running) / 1000;
  }

  stop() {
    return new Promise((resolve) => {
      const rec = this.#rec;
      const duration = this.elapsed();
      rec.onstop = () => {
        const mimeType = rec.mimeType || this.#chunks[0]?.type || 'audio/webm';
        const blob = new Blob(this.#chunks, { type: mimeType });
        this.#cleanup();
        resolve({ blob, mimeType, duration });
      };
      rec.stop();
    });
  }

  cancel() {
    if (this.#rec && this.#rec.state !== 'inactive') {
      this.#rec.onstop = null;
      this.#rec.stop();
    }
    this.#cleanup();
  }

  #meter() {
    try {
      this.#ctx = new AudioContext();
      this.#ctx.resume?.();
      const analyser = this.#ctx.createAnalyser();
      analyser.fftSize = 1024;
      this.#ctx.createMediaStreamSource(this.#stream).connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      let smooth = 0;
      const loop = () => {
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += v * v;
        const level = this.#rec?.state === 'recording' ? Math.min(1, Math.sqrt(sum / data.length) * 5) : 0;
        smooth += (level - smooth) * 0.2;
        this.#onLevel(smooth);
        this.#raf = requestAnimationFrame(loop);
      };
      loop();
    } catch {
      // The meter is decoration; recording works without it.
    }
  }

  async #lock() {
    try { this.#wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported or denied */ }
  }

  #cleanup() {
    cancelAnimationFrame(this.#raf);
    this.#ctx?.close().catch(() => {});
    this.#stream?.getTracks().forEach((t) => t.stop());
    this.#wakeLock?.release().catch(() => {});
    this.#rec = this.#ctx = this.#stream = this.#wakeLock = undefined;
    this.#onLevel(0);
  }
}
