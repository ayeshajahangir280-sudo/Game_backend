// A tiny clock abstraction so the game can run on real timers in production and on a
// fast-forward clock in tests.

export class RealScheduler {
  now() {
    return Date.now();
  }
  after(ms, fn) {
    const handle = setTimeout(fn, Math.max(0, ms));
    return () => clearTimeout(handle);
  }
}

export class VirtualScheduler {
  constructor(start = 1_000_000) {
    this.t = start;
    this.queue = [];
    this.seq = 0;
  }
  now() {
    return this.t;
  }
  after(ms, fn) {
    const item = { at: this.t + Math.max(0, ms), fn, seq: this.seq++, on: true };
    this.queue.push(item);
    return () => {
      item.on = false;
    };
  }
  advance(ms) {
    const end = this.t + ms;
    for (;;) {
      this.queue = this.queue.filter((i) => i.on);
      this.queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.queue[0];
      if (!next || next.at > end) break;
      this.queue.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
  pending() {
    return this.queue.filter((i) => i.on).length;
  }
}
