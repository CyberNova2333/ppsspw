// One spare queue slot, one captured game frame, and at most one attempt per
// guard window. A discarded GPU job still occupies its slot until observed.
export class First512Preparation {
  constructor(low, attempts, mark, fail) {
    this.low = low;
    this.attempts = attempts;
    this.mark = mark;
    this.fail = fail;
    this.lastWindow = null;
    this.pending = null;
    this.fence = null;
    this.timer = null;
    this.afterHold = null;
    this.waiting = null;
  }

  get inFlight() {
    return !!this.fence && !this.fence.observed;
  }

  reserve(windowStart, remaining, twoFrameMs, source, scope, extra, schedule, gate = null) {
    const expires = source + Math.min(100, twoFrameMs + 1000 / 60);
    if (!scope || this.pending || this.inFlight || this.lastWindow === windowStart ||
        remaining > twoFrameMs || performance.now() > expires || !this.low.captureForPreparation(scope)) return;
    this.lastWindow = windowStart;
    const row = {windowStart, source, extra, remaining, captured: performance.now(),
                 expires, result: 'captured'};
    this.attempts.push(row);
    this.pending = row;
    const compute = (active, nativeScope) => {
      if (this.pending !== row) return;
      this.timer = null;
      if (!active || performance.now() > row.expires) {
        this.discard(active ? 'expired' : 'inactive');
        return;
      }
      try {
        row.began = performance.now();
        if (this.low.enhanceCaptured(extra, row, nativeScope) === false) {
          this.discard('expired-before-kernels');
          return;
        }
        this.fence = row.fence = this.mark();
        if (!this.fence) throw Error('Missing offscreen preparation fence');
        row.result = 'submitted';
      } catch (error) {
        this.discard('failed');
        this.fail(error);
      }
    };
    if (gate) {
      row.gate = {queued640: gate.draw.queued, earliest: gate.earliest};
      if (gate.draw.frameId !== undefined) row.gate.frame640 = gate.draw.frameId;
      if (gate.progress) row.gate.progress640 = gate.progress.queued;
      this.waiting = {draw: gate.draw, signal: gate.progress ?? gate.draw, compute, run: gate.run};
    } else if (schedule) this.timer = schedule(compute);
    else this.afterHold = compute;
  }

  pollGate(nativeScope) {
    const waiting = this.waiting;
    if (!waiting) return;
    const row = this.pending, {draw, signal} = waiting;
    const now = performance.now();
    if (now > row.expires || (draw.observed && draw.ready === undefined) ||
        (signal.observed && signal.ready === undefined)) {
      this.discard(now > row.expires ? 'expired-at-gate' : 'invalid-640');
      return;
    }
    if (signal.ready === undefined || now < row.gate.earliest) return;
    if (signal !== draw) row.gate.readyProgress = signal.ready;
    if (draw.ready !== undefined) row.gate.ready640 = draw.ready;
    row.gate.opened = now;
    this.waiting = null;
    // Use the poll that observed completion. Another task turn can miss the
    // width decision even though the predecessor finished in time.
    if (nativeScope) {
      row.gate.path = 'hold';
      waiting.compute(true, nativeScope);
    } else {
      row.gate.path = 'poll';
      waiting.run(waiting.compute);
    }
  }

  finishHold(scope) {
    if (this.waiting) {
      this.pollGate(scope);
      return;
    }
    const compute = this.afterHold;
    this.afterHold = null;
    compute?.(true, scope);
  }

  endWindow(window, selected) {
    const row = this.pending;
    if (!row) return;
    if (!selected || Math.abs(window.endedAt - window.elapsedMs - row.windowStart) > 0.01) {
      this.discard('window-ended');
    } else if (!row.fence) {
      if (this.waiting) row.gate.decision = window.endedAt;
      this.discard(this.waiting ? 'decision-before-dispatch' : 'not-submitted');
    } else {
      row.decision = window.endedAt;
    }
  }

  take(now) {
    const row = this.pending;
    if (row?.decision === undefined || row.result === 'claimed') return null;
    if (now > row.expires || (row.fence.observed && row.fence.ready === undefined)) {
      this.discard('expired-or-invalid');
      return null;
    }
    row.result = 'claimed';
    row.present = now;
    return row;
  }

  finishPresentation(row, success) {
    if (this.pending !== row) return;
    if (!success) {
      this.discard('present-failed');
      return;
    }
    row.result = 'used';
    this.pending = this.fence = null; // The ordered presentation fence now owns the slot.
  }

  discard(reason) {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.afterHold = null;
    if (this.pending) {
      this.pending.result = reason;
      if (this.pending.gate) {
        this.pending.gate.discarded = performance.now();
        if (this.waiting?.draw.ready !== undefined) this.pending.gate.ready640 = this.waiting.draw.ready;
      }
    }
    this.waiting = null;
    this.pending = null;
  }
}
