import {openSharedPrototype} from './shared.js';
import {First512Preparation} from './first-512.js';
import {Raw512Recovery} from './raw-512-recovery.js';
let checks = 0, frameCount = 0;
// Isolated timing on implementations without GPU timer queries. Reading the
// drawing target drains preceding work. The second read includes any resolve
// and readback overhead, measured separately by the empty batch.
const shortBatches = [[0, 'shader'], [1, 'shader'], [1, 'blit'], [16, 'shader'], [16, 'blit']];
const longBatches = [[0, 'shader'], [1, 'shader'], [128, 'shader'], [1, 'lean'],
                     [128, 'lean'], [1, 'blit'], [128, 'blit']];
function measureHold(gl, pipe, scope, samples, cases) {
  const round = Math.floor(samples.length / cases.length);
  const index = samples.length % cases.length;
  const [count, method] = cases[round % 2 ? cases.length - 1 - index : index];
  const pixel = new Uint8Array(4);
  const read = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  const start = performance.now();
  read();
  const drained = performance.now();
  for (let i = 0; i < count; i++) pipe.hold(false, scope, method);
  const submitted = performance.now();
  read();
  const end = performance.now();
  samples.push({count, method, end, drain: drained - start,
                submit: submitted - drained, elapsed: end - drained});
}
function checkReleasedState(gl, program) {
  const get = key => gl.getParameter(key);
  const errors = [];
  for (const key of ['READ_FRAMEBUFFER_BINDING', 'DRAW_FRAMEBUFFER_BINDING',
                     'VERTEX_ARRAY_BINDING', 'UNIFORM_BUFFER_BINDING']) {
    if (get(gl[key]) !== null) errors.push(key);
  }
  if (gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, 0)) errors.push('UBO slot 0');
  if (get(gl.CURRENT_PROGRAM) !== program) errors.push('current program');
  const [x, y, w, h] = get(gl.VIEWPORT);
  if (x || y || w !== gl.drawingBufferWidth || h !== gl.drawingBufferHeight)
    errors.push('viewport');
  if (!get(gl.COLOR_WRITEMASK).every(Boolean)) errors.push('color mask');
  for (const key of ['BLEND', 'DEPTH_TEST', 'SCISSOR_TEST', 'STENCIL_TEST', 'CULL_FACE']) {
    if (gl.isEnabled(gl[key])) errors.push(key);
  }
  const active = get(gl.ACTIVE_TEXTURE);
  if (active !== gl.TEXTURE0) errors.push('active texture');
  try {
    for (let i = 0; i < 4; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      if (get(gl.TEXTURE_BINDING_2D) || get(gl.TEXTURE_BINDING_2D_ARRAY))
        errors.push('texture unit ' + i);
    }
  } finally {
    gl.activeTexture(active);
  }
  return errors;
}

// Diagnostic runs only. Read the actual stage target, then repeat with no new
// draw to expose the cost of synchronizing and reading one pixel.
function drainStage(gl, framebuffer, previous) {
  const pixel = new Uint8Array(4);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
  const read = () => {
    gl.finish();
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  };
  try {
    const start = performance.now();
    read();
    const ready = performance.now();
    read();
    return {start, ready, emptyMs: performance.now() - ready};
  } finally {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous);
  }
}

async function boot() {
  const canvas = document.getElementById('canvas');
  const max = document.getElementById('player-render-resolution').value === '1' ? 480 : 640;
  const w = Math.min(canvas.width, max), h = Math.round(w * canvas.height / canvas.width / 2) * 2;
  const widthTrial = ui.dataset.widthTrial === '1';
  if (widthTrial && w !== 640) throw Error('Width trials require a 2× game and a 640-pixel source');
  const generic = widthTrial ? null : await openSharedPrototype(canvas, w, h);
  const optimized = await openSharedPrototype(canvas, w, h, true);
  const low = widthTrial
    ? await openSharedPrototype(canvas, 512, Math.round(512 * canvas.height / canvas.width / 2) * 2, true)
    : null;
  if (low) {
    optimized.warm();
    low.warm();
  }
  // Count actual driver state queries during enhancement, including held frames.
  let measuring = false;
  const gl = optimized.gl;
  for (const name of ['getParameter', 'getIndexedParameter', 'isEnabled']) {
    const original = gl[name];
    gl[name] = function (...args) {
      if (measuring && data) data.queries[name]++;
      return original.apply(this, args);
    };
  }
  for (const pipe of [optimized, generic ?? low]) {
    for (const name of ['render', 'hold']) {
      const original = pipe[name];
      pipe[name] = function (...args) {
        let trace, progress, queueStages;
        if (name === 'render' && pipe === optimized && data?.traceQueue640 &&
            !args[0].prepared && !args[0].raw && !args[0].verify) {
          const phase = data.phases.at(-1);
          const samplePhase = phase && (lastTracePhase !== phase ||
            (phaseSamples < 6 && performance.now() - lastTraceAt >= 250));
          if (data.traceQueue640 === 'window' ? reserveFrom !== null : samplePhase) {
            if (lastTracePhase !== phase) phaseSamples = 0;
            lastTracePhase = phase;
            phaseSamples++;
            lastTraceAt = performance.now();
            const drained = data.traceQueue640 === 'drain';
            queueStages = {extra: args[0].extra ?? 0, inFlight: outstanding, drained, stages: {}};
            args[0].markStage = (stage, fb, previous) => {
              queueStages.stages[stage] = drained ? drainStage(gl, fb, previous) : gpuMarker(gl, true);
            };
            args[0].beforeReconstruction = () => {
              // The final pass can leave a different read framebuffer bound.
              if (drained) args[0].markStage('low', null, gl.getParameter(gl.READ_FRAMEBUFFER_BINDING));
              else args[0].markStage('low');
            };
          }
        }
        if (name === 'render' && pipe === optimized && data?.progress640 && reserveFrom !== null) {
          // Extra stress passes never receive this callback. Normally the
          // end-of-draw flush submits both fences together.
          args[0].beforeReconstruction = () => {
            progress = gpuMarker(gl, true);
            if (progress && data.flushProgress640) {
              const start = performance.now();
              gl.flush();
              progress.flushMs = performance.now() - start;
            }
          };
        }
        if (name === 'render' && data?.numberedFrames && !args[0].raw) {
          if (lastFrameId === 65535) throw Error('Frame number exhausted in this trial');
          args[0].frameId = lastFrameId + 1;
        }
        if (name === 'render' && args[0].prepared && mode.includes('checkprepare') && !data.numberedFrames)
          args[0].verifyPrepared = true;
        if (name === 'render' && pipe === low && data?.traceFirst512 &&
            !data.first512 && data.widthEvents.length === 2) {
          trace = {drawIndex: data.draw.length, priorInFlight: outstanding, extra: args[0].extra, stages: {}};
          if (mode.includes('drainfirst512')) {
            trace.drained = true;
            args[0].markStage = (stage, fb, prev) => { trace.stages[stage] = drainStage(gl, fb, prev); };
          } else {
            args[0].markStage = stage => {
              const row = gpuMarker(gl, true);
              if (!row) throw Error('Missing GPU stage fence');
              trace.stages[stage] = row;
            };
          }
        }
        measuring = true;
        let result;
        try { result = original.apply(this, args); }
        finally {
          measuring = false;
          if (name === 'render' && args[0].prepared)
            preparation.finishPresentation(args[0].prepared, !!result);
        }
        if (name === 'render') {
          progressForSample = result ? progress : null;
          stagesForSample = result ? queueStages : null;
        }
        if (result && name === 'render' && args[0].frameId !== undefined) lastFrameId = args[0].frameId;
        if (trace && result) {
          if (trace.drained) args[0].markStage('drawn', null, null);
          data.first512 = trace;
        }
        // Quality-only audit after the timed scope has returned control.
        if (name === 'render' && args[0].verify && args[0].nativeScope && result) {
          result.releaseErrors = checkReleasedState(gl, args[0].nativeScope.program);
        }
        return result;
      };
    }
  }
  let outstanding = 0, lastOutput = null, verifyHeld = false, width = w;
  let marginalWindows = 0, previousWindow = null, retained640At = null;
  let reserveFrom = null, last640Draw = null, progressForSample = null;
  let earlyEstimate = null, stagesForSample = null, lastTracePhase = null, phaseSamples = 0, lastTraceAt = 0;
  let preparation = null, rawRecovery = null, rawProbeRequested = false;
  function closePreparation(reason) {
    if (!preparation) return;
    preparation.discard(reason);
    // The next QA round gets a new slot counter. Settle work owned only by
    // this round before its fence registry is cleared.
    if (preparation.inFlight && !gl.isContextLost()) gl.finish();
    preparation = null;
  }
  canvas.addEventListener('webglcontextlost', () => {
    preparation?.discard('context-lost');
    rawRecovery?.cancel(performance.now(), 'context-lost');
  });
  let lastFrameId = 0;
  // Scaling 40% by the input pixel-count ratio gives a rough 62.5% estimate.
  // Actual throughput depends on the GPU. A few source frames cannot decide.
  function severelyBehind(window) {
    return window.frames >= 12 && window.outputs < window.frames * 0.40;
  }
  ui.addEventListener('qa-start', () => {
    closePreparation('restarted');
    rawRecovery?.cancel(performance.now(), 'restarted');
    rawRecovery = null;
    rawProbeRequested = false;
    lastOutput = null;
    verifyHeld = false;
    marginalWindows = 0;
    previousWindow = retained640At = null;
    reserveFrom = last640Draw = progressForSample = stagesForSample = lastTracePhase = earlyEstimate = null;
    width = widthTrial && mode.includes('input512') ? 512 : w;
    if (widthTrial) {
      lastFrameId = 0;
      if (mode.includes('frameid')) {
        try {
          if (mode.includes('quality') || mode.includes('transfer') || !mode.includes('native'))
            throw Error('Numbered frames require a separate native enhancement trial');
          optimized.prepareFrameNumbers();
          low.prepareFrameNumbers();
          data.numberedFrames = true;
        } catch (error) {
          data.errors.push(String(error));
        }
      }
      data.traceFirst512 = mode.includes('tracefirst512') || mode.includes('drainfirst512');
      if (mode.includes('autowidth-severe-trial512') && mode.includes('queue512'))
        data.reserved640 = [];
      if (data.reserved640 && mode.includes('native') && mode.includes('queue512-recover640') &&
          !mode.includes('prepare') && !mode.includes('transfer')) {
        data.recovery640 = [];
      }
      if (mode.includes('native') && !mode.includes('prepare') && !mode.includes('transfer') &&
          !mode.includes('snapshot') && !mode.includes('quality') && !data.traceFirst512) {
        if (mode.includes('trace640stages')) data.traceQueue640 = 'window';
        if (mode.includes('sample640stages')) data.traceQueue640 = 'sample';
        if (mode.includes('drain640stages')) data.traceQueue640 = 'drain';
      }
      if (data.reserved640 && mode.includes('queue512-prepare') && mode.includes('native') &&
          !data.traceFirst512 && !mode.includes('transfer') && !mode.includes('snapshot')) {
        data.preparations = [];
        if (mode.includes('queue512-prepare-native-fence'))
          data.fenceGate = mode.includes('native-fence-due') ? 'deadline' : 'signal';
        if (mode.includes('native-fence-progress')) {
          data.progress640 = mode.includes('native-fence-progress-observe') ? 'observe' : 'gate';
          if (mode.includes('-flushmark')) data.flushProgress640 = true;
        }
        preparation = new First512Preparation(low, data.preparations, () => {
          const marker = gpuMarker(gl);
          gl.flush();
          return marker;
        }, error => {
          // A partially issued dispatch with no usable fence must still retire.
          if (!gl.isContextLost()) gl.finish();
          data?.errors.push(String(error));
        });
      }
      data.widthEvents = [{at: data.started, width, reason: 'start'}];
      data.transitionHolds = [];
      data.fallbackAt = null;
      data.directFallback = null;
      data.trial512 = null;
      data.trial512Fallback = null;
      if (data.recovery640 && mode.includes('recover640-confirm-rawtrial')) {
        data.rawRecoveryEvents = [];
        data.rawFrames = [];
        data.rawRecoveryClocks = [];
        data.probeSubmitted = 0;
        if (mode.includes('recover640-confirm-rawtrial-nativepoll')) data.nativePolls = [];
      }
      data.phases = [{at: data.started, passes: data.passes, extra: mode.includes('heavy') ? 16 : 0}];
    }
  });
  function session() {
    if (widthTrial) return width === 512 ? low : optimized;
    return mode.includes('generic') ? generic : optimized;
  }
  function pollRawBeforeNative() {
    if (!data?.nativePolls || rawRecovery?.status !== 'raw' || outstanding !== 1) return;
    const begin = performance.now();
    if (begin >= rawRecovery.deadline || gl.isContextLost()) return;
    const row = data.draw.at(-1);
    for (const [fence, entry] of live) {
      if (!entry.owned || entry.gl !== gl || entry.row !== row ||
          entry.rawOwner !== rawRecovery || !row.hidden || row.width !== 512 || row.prepared) continue;
      const record = {begin, source: row.source, queued: row.queued, frameId: row.frameId,
        started: rawRecovery.started, lastBusyBefore: row.lastBusy, readyBefore: row.ready};
      try {
        // A single zero-timeout observation can retire a probe before this
        // native callback reads the recovery clock. It never submits GPU work.
        sample(fence, 'native', begin);
        record.outcome = row.ready !== undefined ? 'ready' : live.has(fence) ? 'busy' : 'failed';
        if (record.outcome === 'failed') rawRecovery.fail(performance.now(), 'probe-wait-failed');
      } catch (error) {
        record.outcome = 'error';
        rawRecovery.fail(performance.now(), 'probe-wait-error');
        data.errors.push('native probe observation failed: ' + String(error));
        // Preserve the existing single retirement path even when the wait throws.
        try { observe(fence, entry.gl.WAIT_FAILED, 'native', begin); }
        catch (retireError) { data.errors.push('native probe retirement failed: ' + String(retireError)); }
      } finally {
        record.end = performance.now();
        record.readyAfter = row.ready;
        data.nativePolls.push(record);
      }
      return;
    }
  }
  globalThis.sharedQA = {
    endRound() {
      closePreparation('ended');
      rawRecovery?.cancel(performance.now(), 'ended');
    },
    get inputWidth() {
      return width;
    },
    get displayedWidth() {
      return lastOutput?.inputWidth ?? null;
    },
    setLoad(passes, extra = 0) {
      if (!data?.phases) throw Error('Start a width trial before changing the load');
      if (![passes, extra].every(n => Number.isInteger(n) && n >= 0 && n <= 128))
        throw Error('Expected a load between 0 and 128 passes');
      const at = performance.now();
      data.phases.push({at, passes, extra});
      worker.postMessage({id, passes});
      return at;
    },
    keepRecovered640(window, current) {
      // Only reconsider a mixed pair of slow native windows. Two severe
      // windows, clock loss, and screen-only callbacks retain their guard.
      if (!data?.recovery640 || width !== 640 || reserveFrom !== current.start || current.screenOnly ||
          window.consecutiveSlow < 2 || !window.outputSlow || window.frames < 12 ||
          window.clockSlow || window.emulatedMs == null || window.emulatedMs <= 0) return false;

      const now = window.endedAt, twoFrameMs = Math.min(80, 2 * window.elapsedMs / window.frames);
      const tail = data.draw.slice(-3);
      const last = tail.at(-1);
      // A single new submission may still be in flight. It cannot serve as
      // completion evidence or hide an older, stalled tail.
      if (last && last.ready === undefined && outstanding === 1 && last.width === 640 &&
          !last.prepared && now - last.source <= twoFrameMs / 2) tail.pop();
      const pair = tail.slice(-2);
      const fast = pair.length === 2 && pair.every(r =>
          !r.prepared && r.width === 640 && r.source >= current.start && r.source <= r.queued &&
          r.queued <= r.ready && r.ready <= now && r.ready - r.source <= twoFrameMs);
      const fresh = fast && pair[1].source > pair[0].source &&
          pair[1].source - pair[0].source <= twoFrameMs && now - pair[1].source <= twoFrameMs;
      const kept = fresh && !mode.includes('recover640-observe');
      // Copy the timestamps as known at this decision. A later poll mutates
      // the draw row and must not turn an unfinished frame into evidence here.
      data.recovery640.push({at: now, start: current.start, twoFrameMs, outstanding, fresh, kept,
        pair: pair.map(({source, queued, ready, frameId}) => ({source, queued, ready, frameId}))});
      if (kept) {
        if (mode.includes('recover640-confirm')) retained640At = now;
        previousWindow = window;
        marginalWindows = 0;
        reserveFrom = earlyEstimate = null;
      }
      return kept;
    },
    reduceWidth(window) {
      if (!data?.widthEvents || !this.native || !mode.includes('autowidth') || width !== 640)
        return false;
      const prior = previousWindow;
      const consecutive = prior && Math.abs(window.endedAt - window.elapsedMs - prior.endedAt) <= 0.01;
      if (!consecutive) marginalWindows = 0;
      // Two healthy windows finish the earlier recovery. Later, unrelated
      // pressure must start with the ordinary guard.
      if (!consecutive || (window.consecutiveSlow === 0 && prior.consecutiveSlow === 0))
        retained640At = null;
      previousWindow = window;
      marginalWindows = window.frames && window.outputs < window.frames * 0.80 ? marginalWindows + 1 : 0;
      reserveFrom = earlyEstimate = null;
      if (marginalWindows < 3 && window.consecutiveSlow < 2) {
        preparation?.endWindow(window, false);
        if (data.reserved640 && window.frames >= 12 && window.outputSlow && !severelyBehind(window))
          reserveFrom = window.endedAt;
        return false;
      }
      const repeatPressure = retained640At !== null && consecutive && window.consecutiveSlow >= 2 &&
          prior.outputSlow && window.outputSlow && window.frames >= 12;
      let assess512 = repeatPressure;
      if (mode.includes('autowidth-severe') && window.consecutiveSlow >= 2 && consecutive &&
          severelyBehind(window) &&
          data.draw.some(frame => frame.width === 640 && frame.ready !== undefined)) {
        if (severelyBehind(prior)) {
          data.directFallback = {at: window.endedAt, rule: 'severe-output', windows: [prior, window]};
          return false;  // The original two-slow-window guard restores the core image.
        }
        if (mode.includes('autowidth-severe-trial512') && prior.frames >= 12 && prior.outputSlow)
          assess512 = true;
      }
      if (assess512) {
        data.trial512 = {at: window.endedAt, high: [prior, window], firstDrawIndex: data.draw.length,
                         firstLow: null, result: 'armed'};
        if (repeatPressure) {
          data.trial512.retained640At = retained640At;
          if (data.rawRecoveryEvents) {
            rawRecovery = new Raw512Recovery(window.endedAt, data.rawRecoveryEvents);
            rawProbeRequested = false;
            data.trial512.result = 'raw-probing';
          }
        }
      }
      retained640At = null;
      width = 512;
      preparation?.endWindow(window, !!data.trial512);
      data.widthEvents.push({at: window.endedAt, from: 640, width, reason: 'slow',
                             rule: window.consecutiveSlow >= 2 ? 'guard' : 'marginal', window});
      return true;
    },
    resetWidthTrial() {
      rawRecovery?.cancel(performance.now(), 'guard-reset');
      rawProbeRequested = false;
      retained640At = null;
      preparation?.discard('reset');
      reserveFrom = earlyEstimate = null;
      const trial = data?.trial512;
      if (trial?.result === 'armed' || trial?.result === 'pending-confirm') trial.result = 'gap';
    },
    stepRawRecovery(now, screenOnly, source) {
      if (!rawRecovery || rawRecovery.status === 'resumed') return null;
      const core = globalThis.readPpssppCorePerformance?.(globalThis.Module);
      const action = rawRecovery.step(now, {source, outstanding, screenOnly, core});
      data.rawRecoveryClocks.push({at: now, source, screenOnly, outstanding, action,
        core: core ? {emulating: core.emulating, flips: core.flips,
          emulatedUs: core.emulatedUs, sampleAgeMs: core.sampleAgeMs} : null});
      rawProbeRequested = action === 'probe';
      if (action === 'resume') data.trial512.result = 'raw-recovered';
      if (action === 'bypass') data.trial512.result = 'raw-final';
      return action;
    },
    get recoveryRaw() {
      return rawRecovery?.status === 'raw';
    },
    get recoveryProbe() {
      return rawProbeRequested;
    },
    rawFrame(now, source) {
      data.rawFrames.push({at: now, source, probe: rawProbeRequested});
    },
    inspectWidthTrial(window) {
      const trial = data?.trial512;
      if (trial?.result === 'pending-confirm') trial.result = 'confirm-expired';
      if (trial?.result !== 'armed') return;
      trial.firstLow = window;
      if (Math.abs(window.endedAt - window.elapsedMs - trial.at) > 0.01) {
        trial.result = 'gap';
        return;
      }
      // This is the first complete window since reducing the width. The old
      // width may still have fences in flight, so count only new submissions.
      const draws = data.draw.slice(trial.firstDrawIndex).filter(frame => !frame.prepared && frame.width === 512 &&
          frame.queued >= trial.at && frame.queued <= window.endedAt);
      const ready = draws.map(frame => frame.ready).filter(at => at <= window.endedAt);
      trial.submitted512 = draws.length;
      trial.ready512 = ready.length;
      trial.firstReadyAt = ready.length ? Math.min(...ready) : null;
      trial.lastReadyAt = ready.length ? Math.max(...ready) : null;
      if (window.frames < 12) trial.result = 'few-sources';
      else if (!severelyBehind(window)) trial.result = 'recovered';
      else if (ready.length < 2) trial.result = 'pending-output';
      else {
        trial.result = 'pending-confirm';
        trial.confirm = {started: window.endedAt, firstDrawIndex: data.draw.length};
      }
    },
    get confirmingWidth() {
      return data?.trial512?.result === 'pending-confirm';
    },
    confirmWidthTrial(now, start, frames) {
      const trial = data.trial512;
      const confirm = trial.confirm;
      if (start !== confirm.started) {
        trial.result = 'gap';
        return false;
      }
      if (frames < 6) return false;
      const elapsedMs = now - start;
      const twoFrameBudgetMs = 2 * elapsedMs / frames;
      // Inspect this short segment once, using the existing fence observations.
      const draws = data.draw.slice(confirm.firstDrawIndex).filter(frame =>
          !frame.prepared && frame.width === 512 && frame.queued >= start && frame.queued <= now);
      const fast = draws.filter(frame => frame.ready <= now && frame.ready - frame.queued <= twoFrameBudgetMs);
      Object.assign(confirm, {at: now, frames, elapsedMs, submitted512: draws.length,
                              fastReady512: fast.length, twoFrameBudgetMs});
      if (draws.length >= frames * 0.5 || fast.length >= 2) {
        trial.result = 'confirm-recovered';
        return false;
      }
      trial.result = 'early-raw';
      data.trial512Fallback = now;
      return true;
    },
    fallback(at) {
      preparation?.discard('raw');
      rawRecovery?.cancel(at, 'permanent-raw');
      rawProbeRequested = false;
      if (data?.widthEvents) data.fallbackAt = at;
    },
    get pipe() {
      return session()
    },
    takePrepared(now) {
      return preparation?.take(now);
    },
    pollPreparation() {
      preparation?.pollGate();
    },
    reserveWidthSlot(now, window, presented, source, scope, schedule, run) {
      if (reserveFrom === null || window?.start !== reserveFrom || window.screenOnly ||
          width !== 640 || outstanding !== 1 || !last640Draw || last640Draw.ready < window.start) return false;
      const elapsed = now - window.start, remaining = 700 - elapsed;
      const frames = window.sources - 1; // The current opportunity has not submitted yet.
      const outputs = presented - window.presented;
      const latency = last640Draw.ready - last640Draw.queued;
      // The optional earlier hold suppresses one second-slot fill. Once the
      // outstanding 640 retires, another draw may start even inside this band.
      const earlier = remaining > 200;
      if (remaining <= 0 || (earlier && (remaining > 300 || !mode.includes('queue512-earlyone'))) ||
          frames < 12 || outputs + 1 >= frames * 0.40) return false;
      const twoFrameMs = 2 * elapsed / frames;
      if (latency < remaining || latency <= twoFrameMs) return false;
      // Keep feeding 640 for longer when the source is advancing regularly.
      // Derive the shorter horizon from actual game frames in this guard window.
      if (mode.includes('queue512-late') && remaining > twoFrameMs) return false;
      if (earlier && earlyEstimate && earlyEstimate !== last640Draw) return false;
      if (earlier) earlyEstimate = last640Draw;
      data.reserved640.push({at: now, windowStart: window.start, frames, outputs, latency, remaining, twoFrameMs,
                             ...(earlier ? {earlier: true, estimateQueued: earlyEstimate.queued} : {})});
      if (preparation) {
        if (data.fenceGate) {
          // The most recently completed draw gave us the latency estimate.
          // Wait on the distinct 640 draw that actually owns the busy slot.
          for (const entry of live.values()) {
            if (entry.owned && entry.gl === gl && entry.row.width === 640) {
              const progress = data.progress640 === 'gate' ? entry.row.beforeReconstruction : null;
              if (data.progress640 === 'gate' && !progress) break;
              const earliest = data.fenceGate === 'deadline' ? now + remaining : now;
              preparation.reserve(window.start, remaining, twoFrameMs, source, scope, this.extra, null,
                                  {draw: entry.row, progress, earliest, run});
              break;
            }
          }
          return true;
        }
        const scheduleTask = mode.includes('queue512-prepare-native') ? null : schedule;
        preparation.reserve(window.start, remaining, twoFrameMs, source, scope, this.extra, scheduleTask);
      }
      return true;
    },
    get busy() {
      if (verifyHeld) return true;
      if (data?.longBatches && lastOutput &&
          performance.now() - (data.holdBatches.at(-1)?.end ?? data.started) >= 225) return true;
      if (outstanding >= 2 && mode.includes('repoll')) {
        // Only the oldest completion can free an ordered game-context slot first.
        for (const [fence, entry] of live) {
          if (!entry.owned || entry.gl !== gl) continue;
          data.repoll.checks++;
          if (sample(fence)) data.repoll.ready++;
          break;
        }
      }
      return outstanding + Number(!!preparation?.inFlight) >= 2;
    },
    hold(scope) {
      if (!lastOutput) return;
      // A decision can land while both old-width draws are still in flight.
      // Keep presenting the last initialized texture until the first new draw.
      const pipe = lastOutput;
      if (data.transitionHolds && pipe.inputWidth !== width)
        data.transitionHolds.push({at: performance.now(), width: pipe.inputWidth});
      if (data.holdBatches && scope) {
        const samples = data.holdBatches;
        if (performance.now() - (samples.at(-1)?.end ?? data.started) >= 225)
          measureHold(gl, pipe, scope, samples, data.longBatches ? longBatches : shortBatches);
      }
      if (data.holdMethod === 'omit') {
        data.holds.omitted++;
        return;
      }
      const pairs = data.holdFences;
      const previous = pairs?.at(-1);
      const trace = pairs && (!previous || (previous.after.ready && performance.now() - previous.after.queued > 120));
      const before = trace && gpuMarker(gl);
      const original = verifyHeld ? pipe.checkHeldFrame(false) : null;
      const path = pipe.hold(qa.transfer, this.snapshot ? null : scope, data.holdMethod);
      if (path) preparation?.finishHold(scope);
      if (before) {
        const after = gpuMarker(gl);
        if (after) pairs.push({before, after});
        gl.flush();
      }
      if (path) data.holds[path]++;
      if (verifyHeld) {
        verifyHeld = false;
        const defaultFramebuffers = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) === null &&
                                    gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) === null;
        const restoredProgram = !scope || gl.getParameter(gl.CURRENT_PROGRAM) === scope.program;
        data.heldChecks.push({defaultFramebuffers, restoredProgram, original, ...pipe.checkHeldFrame()});
      }
    },
    get enabled() {
      return !!data && mode.includes('shared')
    },
    get direct() {
      return this.enabled && !this.native && !mode.includes('back')
    },
    get native() {
      return this.enabled && mode.includes('native');
    },
    get snapshot() {
      return mode.includes('snapshot');
    },
    handoff() {
      if (!data) return;
      data.handoffs++;
      pollRawBeforeNative();
      if (data.holdEpochs) {
        const now = performance.now();
        const slice = Math.floor((now - data.started - 2500) / 2500);
        if (slice >= 0 && slice < 12 && data.holdEpochs.at(-1)?.slice !== slice) {
          const row = (data.crossOffset + Math.floor(slice / 4)) % 4;
          data.holdMethod = holdOrders[row][slice % 4];
          data.holdEpochs.push({slice, at: now, method: data.holdMethod});
        }
      }
    },
    fail(error) {
      rawRecovery?.fail(performance.now(), String(error));
      if (!data.errors.length) data.errors.push(String(error));
    },
    get profile() {
      return ui.dataset.profile === '1' ? (data.cpu ??= []) : null;
    },
    get extra() {
      if (data?.phases) return data.phases.at(-1).extra;
      return mode.includes('heavy') ? 16 : 0;
    },
    verify() {
      frameCount++;
      return (!widthTrial || width === 640) && mode.includes('quality') && checks < 4 && [2, 10, 20, 30].includes(frameCount)
    },
    completed(r, hidden = false) {
      if (!hidden) lastOutput = session();
      if (width === 640) preparation?.discard('newer-640');
      data.fused = session().fused;
      if (typeof r === 'object') {
        checks++;
        verifyHeld = mode.includes('checkhold') && !mode.includes('omithold');
        (data.checks ??= []).push(r);
      }
    },
    missed() {
      data.missed = (data.missed || 0) + 1;
    },
    sample(gl, f, src, prepared, hidden = false) {
      const progress = progressForSample, queueStages = stagesForSample;
      progressForSample = stagesForSample = null;
      if (!f) {
        rawRecovery?.fail(performance.now(), 'missing-fence');
        data.errors.push('Could not create a shared draw fence');
        return;
      }
      qa.register(gl, f, 'draw', src, src);
      if (live.has(f)) {
        if (widthTrial) live.get(f).row.width = width;
        if (prepared) live.get(f).row.prepared = true;
        if (data.numberedFrames) live.get(f).row.frameId = lastFrameId;
        if (queueStages) {
          live.get(f).row.queue640 = queueStages;
          live.get(f).timedPoll = true;
        }
        if (progress) {
          live.get(f).row.beforeReconstruction = progress;
          live.get(f).timedPoll = true;
        }
        if (data.first512?.drawIndex === data.draw.length - 1) live.get(f).timedPoll = true;
        outstanding++;
        live.get(f).owned = true;
        const row = live.get(f).row;
        if (hidden) {
          row.hidden = true;
          rawRecovery.submitted(row);
          live.get(f).rawOwner = rawRecovery;
          data.probeSubmitted++;
        }
        live.get(f).retired = () => {
          outstanding--;
          if (data?.reserved640 && row.width === 640 && row.ready !== undefined) last640Draw = row;
        };
      }
    },
  };
  ui.dataset.ready = '1';
}
const ui = document.getElementById('qa-present'), worker = new Worker('./stress.js');
const holdOrders = [
  ['shader', 'lean', 'omit', 'blit'], ['lean', 'blit', 'shader', 'omit'],
  ['blit', 'omit', 'lean', 'shader'], ['omit', 'shader', 'blit', 'lean']
];
let data = null, mode = '', id = 0, renderer = '', pollTimer;
const live = new Map(), backends = new WeakMap();
worker.onerror = e => {
  ui.dataset.error = e.message;
  if (data)
    data.errors.push(e.message)
};
worker.onmessage = ({data: m}) => {
  if (m.error) {
    ui.dataset.error = m.error;
    if (data)
      data.errors.push(m.error);
  } else if (m.ready) {
    renderer = m.renderer;
    boot().catch(e => ui.dataset.error = String(e));
  } else if (data && m.id === id)
    data.load.push([m.stamp - performance.timeOrigin, m.sent, m.missed]);
};
function observe(f, r, via, pollStart) {
  const x = live.get(f);
  if (!x)
    return;
  const t = performance.now();
  if (r === x.gl.TIMEOUT_EXPIRED) {
    x.row.lastBusy = pollStart ?? t;
    return;
  }
  if (r === x.gl.WAIT_FAILED)
    data.errors.push('probe wait failed');
  else
    x.row.ready = t;
  x.row.observed = via;
  live.delete(f);
  if (x.owned || x.marker) {
    x.retired?.();
    x.gl.deleteSync(f);
  }
}
function gpuMarker(gl, timedPoll = false) {
  const issued = timedPoll ? performance.now() : null;
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence) {
    data.errors.push('Could not create a hold timing fence');
    return null;
  }
  const queued = performance.now(), row = {queued, lastBusy: issued ?? queued};
  live.set(fence, {gl, wait: backend(gl).wait, row, marker: true, timedPoll});
  return row;
}
function backend(gl) {
  let b = backends.get(gl);
  if (b)
    return b;
  const wait = gl.clientWaitSync.bind(gl), del = gl.deleteSync.bind(gl);
  gl.clientWaitSync = (f, ...args) => {
    const r = wait(f, ...args);
    if (live.has(f))
      observe(f, r, 'bridge');
    return r;
  };
  gl.deleteSync = f => {
    if (live.has(f)) {
      observe(f, wait(f, 0, 0), 'retire');
      if (live.has(f)) {
        live.get(f).row.observed = 'censored';
        live.delete(f);
      }
    }
    return del(f);
  };
  b = {wait, timer: !!gl.getExtension('EXT_disjoint_timer_query_webgl2')};
  backends.set(gl, b);
  return b;
}
function sample(f, via = 'probe', started) {
  if (!f)
    return null;
  const entry = live.get(f);
  if (!entry)
    return true;
  const pollStart = started ?? (entry.timedPoll ? performance.now() : undefined);
  observe(f, entry.wait(f, 0, 0), via, pollStart);
  return !live.has(f);
}
const qa = globalThis.rbQA = {
  get observeSlow() {
    return !!data && !mode.includes('guard')
  },
  get forcePbo() {
    return !!data && !mode.includes('guard')
  },
  get transfer() {
    return mode.includes('transfer')
  },
  source(t) {
    if (data)
      data.sources.push(t)
  },
  register(gl, f, kind, source, submit) {
    if (!data)
      return;
    const b = backend(gl), t = performance.now(), row = {queued: t, lastBusy: t, source, submit};
    data[kind].push(row);
    data.timer[kind] = b.timer;
    live.set(f, {gl, wait: b.wait, row});
  },
  full(cap, drawGl, current) {
    if (data)
      data.full.push({
        t: performance.now(),
        read: cap.pending.map(r => sample(r.fence)),
        previous: sample(cap.previousDraw),
        current: sample(current),
        inputReady: cap.readyAt !== null
      });
  }
};
ui.addEventListener('qa-start', () => {
  id++;
  checks = 0;
  frameCount = 0;
  mode = ui.dataset.mode;
  const passes = Number(mode.match(/w(\d+)/)?.[1] || 0);
  data = {
    mode,
    passes,
    renderer,
    timer: {},
    started: performance.now(),
    load: [],
    read: [],
    draw: [],
    full: [],
    sources: [],
    errors: [],
    ticks: []
  };
  data.handoffs = 0;
  data.holds = {shader: 0, blit: 0, lean: 0, omitted: 0};
  data.holdMethod = ['omit', 'blit', 'lean'].find(method => mode.includes(method + 'hold')) ?? 'shader';
  const cross = mode.match(/holdcross([0-3])/);
  if (cross) {
    data.crossOffset = Number(cross[1]);
    data.holdEpochs = [];
  }
  data.heldChecks = [];
  data.longBatches = mode.includes('holdamp');
  if (mode.includes('holdbench') || data.longBatches) data.holdBatches = [];
  if (mode.includes('tracehold')) data.holdFences = [];
  if (mode.includes('repoll')) data.repoll = {checks: 0, ready: 0};
  data.queries = {getParameter: 0, getIndexedParameter: 0, isEnabled: 0};
  worker.postMessage({id, passes});
  pollTimer = setInterval(() => {
    data.ticks.push(performance.now());
    for (const f of live.keys()) sample(f);
    if (data.fenceGate) globalThis.sharedQA?.pollPreparation();
  }, 5);
});
ui.addEventListener('qa-end', () => {
  globalThis.sharedQA?.endRound();
  clearInterval(pollTimer);
  for (const f of live.keys()) sample(f);
  for (const [f, x] of live) {
    x.row.observed = 'ended';
    if (x.owned || x.marker) {
      live.delete(f);
      x.retired?.();
      x.gl.deleteSync(f);
    }
  }
  live.clear();
  worker.postMessage({id, passes: 0});
  if (mode.includes('native') && !data.handoffs)
    data.errors.push('No eligible native present callback reached the game canvas');
  data.ended = performance.now();
  ui.textContent = JSON.stringify(data);
  data = null;
});
