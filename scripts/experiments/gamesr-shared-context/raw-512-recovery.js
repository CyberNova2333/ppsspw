// Opt-in recovery experiment. Hidden probes never decide from injected load phases.
export class Raw512Recovery {
  constructor(started, events, {maxDurationMs = 1500, maxProbes = 6} = {}) {
    if (!Number.isFinite(started) || !Array.isArray(events) ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 ||
        !Number.isInteger(maxProbes) || maxProbes < 1)
      throw new TypeError('Invalid raw recovery limits');
    this.started = started;
    this.deadline = started + maxDurationMs;
    this.maxProbes = maxProbes;
    this.events = events;
    this.state = 'raw';
    this.rawSeen = false;
    this.lastSource = null;
    this.lastStep = started;
    this.nextProbeAt = started;
    this.slowStreak = 0;
    this.probes = [];
    this.clockSamples = [];
    this.awaiting = null;
    this.events.push({type: 'start', at: started, deadline: this.deadline, maxProbes});
  }

  get status() { return this.state; }

  snapshot(probe) {
    const {source, queued} = probe;
    const ready = probe.row.ready;
    return {source, queued, ...(ready === undefined ? {} : {ready}),
      ...(probe.row.frameId === undefined ? {} : {frameId: probe.row.frameId}), hidden: true};
  }

  finish(state, type, now, reason, details = {}) {
    this.state = state;
    this.awaiting = null;
    this.events.push({type, at: now, reason, attempts: this.probes.length, ...details});
    return state === 'resumed' ? 'resume' : 'bypass';
  }

  fail(now, reason = 'probe-error') {
    if (this.state === 'raw') return this.finish('bypassed', 'bypass', now, reason);
    return this.state === 'resumed' ? 'resume' : 'bypass';
  }

  cancel(now, reason = 'reset') {
    if (this.state === 'raw') this.finish('cancelled', 'cancel', now, reason);
  }

  clock(now, core) {
    if (!core?.emulating || !Number.isFinite(core.sampleAgeMs) || core.sampleAgeMs < 0 ||
        core.sampleAgeMs >= 250 || !Number.isFinite(core.emulatedUs) ||
        !Number.isFinite(core.flips) || core.flips < 0) {
      this.clockSamples = [];
      return null;
    }
    const current = {at: now, us: core.emulatedUs, flips: core.flips};
    const previous = this.clockSamples.at(-1);
    if (previous && (current.us < previous.us || current.flips < previous.flips)) {
      this.clockSamples = [current];
      return null;
    }
    // Duplicate callbacks and stale core samples supply no new frame evidence.
    if (previous && (now <= previous.at || current.us <= previous.us || current.flips <= previous.flips))
      return null;
    this.clockSamples.push(current);
    while (this.clockSamples.length > 2 && this.clockSamples[1].at <= now - 250)
      this.clockSamples.shift();
    const first = this.clockSamples[0];
    const elapsed = now - first.at, frames = current.flips - first.flips;
    if (elapsed <= 0 || frames <= 0 || (current.us - first.us) / 1000 < elapsed * 0.75)
      return null;
    return Math.min(80, 2 * elapsed / frames);
  }

  step(now, {source, outstanding, screenOnly = false, core} = {}) {
    if (this.state !== 'raw') return this.state === 'resumed' ? 'resume' : 'bypass';
    if (!Number.isFinite(now) || now < this.lastStep) return this.fail(now, 'invalid-time');
    this.lastStep = now;
    if (now >= this.deadline) return this.fail(now, 'deadline');
    if (this.awaiting) return this.fail(now, 'unregistered-probe');
    if (!Number.isInteger(outstanding) || outstanding < 0) return this.fail(now, 'invalid-queue');

    const newSource = Number.isFinite(source) && source <= now &&
        (this.lastSource === null || source > this.lastSource);
    const twoFrameMs = screenOnly || !newSource ? null : this.clock(now, core);
    if (!screenOnly && newSource) this.lastSource = source;
    const healthy = twoFrameMs !== null && source >= this.started && now - source <= twoFrameMs;
    const latest = this.probes.at(-1);
    if (latest && !latest.observed && latest.row.ready !== undefined && !Number.isFinite(latest.row.ready))
      return this.fail(now, 'invalid-completion');
    if (latest && !latest.observed && latest.row.ready !== undefined && latest.row.ready <= now) {
      const ready = latest.row.ready;
      if (!Number.isFinite(ready) || ready < latest.queued)
        return this.fail(now, 'invalid-completion');
      latest.observed = true;
      const fast = healthy && ready - latest.source <= twoFrameMs;
      this.slowStreak = fast ? 0 : this.slowStreak + 1;
      this.nextProbeAt = fast ? now : now + Math.min(400, 200 * this.slowStreak);
      this.events.push({type: 'observed', at: now, attempt: this.probes.length,
        ...this.snapshot(latest), fast, twoFrameMs, nextProbeAt: this.nextProbeAt});
    }

    if (healthy && outstanding === 0 && this.probes.length >= 2) {
      const pair = this.probes.slice(-2);
      const fresh = pair.every(probe => probe.observed &&
          probe.row.ready - probe.source <= twoFrameMs) &&
          pair[1].source > pair[0].source &&
          pair[1].source - pair[0].source <= twoFrameMs &&
          now - pair[1].source <= twoFrameMs;
      if (fresh) return this.finish('resumed', 'resume', now, 'fresh-pair',
        {twoFrameMs, pair: pair.map(probe => this.snapshot(probe))});
    }

    // The caller leaves this native frame untouched before any new probe.
    if (!this.rawSeen) {
      if (!screenOnly && newSource) this.rawSeen = true;
      return 'raw';
    }
    if (latest && !latest.observed) return 'raw';
    if (this.probes.length >= this.maxProbes) return this.fail(now, 'probe-limit');
    if (!healthy || outstanding !== 0 || now < this.nextProbeAt) return 'raw';
    this.awaiting = {source, at: now};
    return 'probe';
  }

  submitted(row) {
    if (this.state !== 'raw' || !this.awaiting) return false;
    const awaiting = this.awaiting;
    this.awaiting = null;
    if (!row || row.prepared || row.width !== 512 || row.source !== awaiting.source ||
        !Number.isFinite(row.queued) || row.source > row.queued || row.queued < awaiting.at ||
        this.probes.some(probe => probe.source === row.source)) {
      this.fail(awaiting.at, 'invalid-probe');
      return false;
    }
    row.hidden = true;
    const probe = {row, source: row.source, queued: row.queued, observed: false};
    this.probes.push(probe);
    this.events.push({type: 'probe', at: row.queued, attempt: this.probes.length,
      source: probe.source, queued: probe.queued, hidden: true});
    return true;
  }
}
