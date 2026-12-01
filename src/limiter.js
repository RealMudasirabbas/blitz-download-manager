/**
 * Token-bucket speed limiter shared by any number of connections.
 * rate = bytes per second; 0 means unlimited. Chunks bigger than the bucket are
 * allowed through and paid back later (tokens go negative), so it works at any rate.
 */
export class RateLimiter {
  constructor(rate = 0) {
    this.rate = 0;
    this.tokens = 0;
    this.last = Date.now();
    this.setRate(rate);
  }

  setRate(rate) {
    this.rate = Math.max(0, Number(rate) || 0);
    this.tokens = Math.min(this.tokens, this.rate);
    this.last = Date.now();
  }

  _refill() {
    const now = Date.now();
    this.tokens = Math.min(this.rate, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
  }

  async take(n, signal) {
    while (this.rate > 0 && !signal?.aborted) {
      this._refill();
      if (this.tokens > 0) {
        this.tokens -= n;
        return;
      }
      const wait = Math.min(250, Math.max(5, (-this.tokens / this.rate) * 1000 + 5));
      await new Promise((resolve) => {
        const t = setTimeout(resolve, wait);
        signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
  }
}
