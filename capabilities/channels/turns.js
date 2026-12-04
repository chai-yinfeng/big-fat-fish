// When a channel bridge runs a turn: the part the QQ and WeChat bridges share. One serial queue per conversation, at
// most `concurrency` turns at once across conversations, at most `streamQueueLimit` turns queued per conversation, and
// the burst of a person's messages in quick succession answered by one turn (the numbers are the bridge's pacing:
// capabilities/qq/pacing.js). What is the channel's own (how a message is read, sent, worded) stays in its bridge.
//
// The bridge is the host: its `pacing`, `clock`, `setTimer` and `clearTimer` are read at the moment they are needed,
// so a test that replaces one on the bridge changes them here too.

export class TurnQueue {
  /** host: the bridge. concurrency: turns at once. streamQueueLimit: turns queued per conversation (`full`).
   * limits: what one burst may hold besides pacing.burstMaxMessages (`media`, `chars`). measure(entry): how much a
   * message adds to its burst (`{ media, chars }`). */
  constructor(host, { concurrency, streamQueueLimit, limits, measure }) {
    Object.assign(this, { host, concurrency, streamQueueLimit, limits, measure });
    // One serial queue per conversation, at most `concurrency` conversations at once.
    this.streams = new Map(); this.active = 0; this.waiting = [];
    // Per conversation, the burst of the person's messages not yet taken by a turn (see gather).
    this.bursts = new Map();
  }
  /** Turns queued or running in this conversation. */
  queued(streamId) { return this.streams.get(streamId)?.queued ?? 0; }
  /** The conversation has as many turns queued as it may. */
  full(streamId) { return this.queued(streamId) >= this.streamQueueLimit; }
  /** Anything queued, running or gathering here. */
  busy() { return this.active > 0 || this.waiting.length > 0 || this.streams.size > 0 || this.bursts.size > 0; }
  /** Run `job` after earlier jobs of the same conversation, holding one of `concurrency` slots. `gate` (a group
   * turn's): what the job passes before it takes a slot. */
  enqueue(streamId, job, gate) {
    let lane = this.streams.get(streamId);
    if (!lane) { lane = { tail: Promise.resolve(), queued: 0 }; this.streams.set(streamId, lane); }
    lane.queued++;
    const task = lane.tail.then(() => gate ? gate(() => this.slot(job)) : this.slot(job));
    lane.tail = task.catch(() => {}).finally(() => { lane.queued--; if (!lane.queued && this.streams.get(streamId) === lane) this.streams.delete(streamId); });
    return task;
  }
  async slot(job) {
    if (this.active >= this.concurrency) await new Promise(resolve => this.waiting.push(resolve)); else this.active++;
    // A released slot is handed directly to the next waiter, so `active` never overshoots.
    try { return await job(); } finally { const next = this.waiting.shift(); if (next) next(); else this.active--; }
  }
  /** Adds a message to its conversation's burst; resolves when the turn that answers the burst has ended. The burst
   * waits for the person to be quiet for burstQuietMs (each message restarts the wait), at most burstMaxWaitMs after its
   * first message, then queues one turn in the conversation's queue. Until that turn starts (e.g. while an earlier turn
   * of the conversation is still running) later messages still join it; once it has started they begin the next burst.
   * A message that would make the burst too big (`max`, `limits`) closes it and begins the next one. `run`: the turn.
   * `gate`: what the turn passes before it takes a slot (a group's). */
  gather(streamId, entry, { max = this.host.pacing.burstMaxMessages, run, gate } = {}) {
    let burst = this.bursts.get(streamId);
    const { media = 0, chars = 0 } = this.measure(entry);
    if (burst && (burst.entries.length >= max || burst.media + media > this.limits.media || burst.chars + chars > this.limits.chars)) { this.bursts.delete(streamId); if (!burst.queued) this.flush(streamId, burst); burst = null; }
    if (!burst) {
      burst = { entries: [], media: 0, chars: 0, firstAt: this.host.clock(), timer: null, queued: false, run, gate };
      burst.done = new Promise((resolve, reject) => { burst.resolve = resolve; burst.reject = reject; });
      this.bursts.set(streamId, burst);
    }
    burst.entries.push(entry); burst.media += media; burst.chars += chars;
    if (!burst.queued) {
      if (burst.timer !== null) this.host.clearTimer(burst.timer);
      const pacing = this.host.pacing, wait = Math.max(0, Math.min(pacing.burstQuietMs, burst.firstAt + pacing.burstMaxWaitMs - this.host.clock()));
      burst.timer = this.host.setTimer(() => this.flush(streamId, burst), wait);
    }
    return burst.done;
  }
  flush(streamId, burst) {
    if (burst.queued) return;
    if (burst.timer !== null) { this.host.clearTimer(burst.timer); burst.timer = null; }
    burst.queued = true;
    this.enqueue(streamId, () => {
      if (this.bursts.get(streamId) === burst) this.bursts.delete(streamId);
      return burst.run(burst.entries.sort((a, b) => a.arrival - b.arrival));
    }, burst.gate).then(burst.resolve, burst.reject);
  }
}
