// Run against the patched experiment page made by prepare-preview.py.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import vm from 'node:vm';

const preview = process.argv[2];
if (!preview) throw Error('Usage: node verify-width-guard.mjs <prepared player directory>');
const read = name => readFileSync(join(preview, name), 'utf8');
const observer = read('qa-observe.js')
  .replace("import {openSharedPrototype} from './shared.js';", '')
  .replace("import {First512Preparation} from './first-512.js';", '')
  .replace("import {Raw512Recovery} from './raw-512-recovery.js';", '');
const bridge = read('frameflow-bridge.js');
const resetStart = bridge.indexOf('  function resetSrGuard()');
const resetEnd = bridge.indexOf("  document.addEventListener('visibilitychange'", resetStart);
const start = bridge.indexOf('  function checkSrThroughput(');
const end = bridge.indexOf('  function trackGpuCompletion(', start);
assert.ok(resetStart >= 0 && resetEnd > resetStart && start > resetEnd && end > start,
          'Expected the player throughput guard and reset');

const probe = Object.assign(new EventTarget(), {dataset: {widthTrial: '1'}});
const elements = {canvas: Object.assign(new EventTarget(), {width: 1280, height: 720}),
  'qa-present': probe, 'player-render-resolution': {value: '2'}};
const gl = {getParameter() {}, getIndexedParameter() {}, isEnabled() {}, getExtension() {},
  TIMEOUT_EXPIRED: 0, WAIT_FAILED: 3, clientWaitSync: fence => fence.ready === false ? 0 : 1, deleteSync() {},
  fenceSync: () => ({}), flush() {}, isContextLost: () => false, finish() {}};
let worker, poll, now = 0, flips = 0, sampleAgeMs = 0;
const context = vm.createContext({
  document: {getElementById: id => elements[id]},
  Worker: class {constructor() {worker = this;} postMessage() {}},
  setInterval(callback) {poll = callback; return 1;}, clearInterval() {}, clearTimeout() {},
  performance: {now: () => now, timeOrigin: 0},
  readPpssppCorePerformance: () => ({flips, emulating: true, emulatedUs: now * 1000, sampleAgeMs}),
  async openSharedPrototype(canvas, width) {
    return {gl, inputWidth: width, warm() {}, prepareFrameNumbers() {}, captureForPreparation() { return true; },
      enhanceCaptured() { return true; },
      render(options) {
        if (options.valid === false) return false;
        if (options.markStage) for (const stage of ['before', 'input', 'afterLoad']) options.markStage(stage);
        options.beforeReconstruction?.();
        return true;
      }, hold() { return 'shader'; }};
  }
});
vm.runInContext(read('first-512.js').replace('export class', 'class'), context);
vm.runInContext(read('raw-512-recovery.js').replace('export class', 'class'), context);
vm.runInContext(observer, context);
worker.onmessage({data: {ready: true, renderer: 'test'}});
await new Promise(resolve => setImmediate(resolve));
assert.equal(probe.dataset.ready, '1');

// Provide source counts rather than a synthetic decision. The actual player
// computes consecutiveSlow, invokes reduceWidth and takes its fallback branch.
const makeGuard = vm.runInContext(`(() => {
  let srWindow = null, srSlowWindows = 0, srBypassed = false, totalPresented = 0;
  let lastSrWindow, srCapture, glFence;
  const destroySession = () => {}, destroySrSession = () => {};
  const syncActiveOverlay = () => {}, emitStats = () => {};
  ${bridge.slice(resetStart, resetEnd)}
  ${bridge.slice(start, end)}
  return {
    begin(t, screenOnly) {resetSrGuard(); checkSrThroughput(t, screenOnly);},
    tick(t, screenOnly) {checkSrThroughput(t, screenOnly); return srBypassed;},
    finish(t, frames, outputs, screenOnly) {
      srWindow.sources = frames;
      totalPresented += outputs;
      checkSrThroughput(t, screenOnly);
      return srBypassed;
    }
  };
})`, context);

function run(mode, windows, {ready = true, restartAfter, lowReady = [], preparedFirst = false,
                             confirm, screenOnly = false} = {}) {
  now = flips = sampleAgeMs = 0;
  probe.dataset.mode = 'guard-shared-native-' + mode + '-sr-w0';
  probe.dispatchEvent(new Event('qa-start'));
  const qa = context.sharedQA, guard = makeGuard();
  guard.begin(now, screenOnly);
  qa.handoff();
  qa.completed(true);
  qa.sample(gl, {}, now);
  if (ready) poll();
  const previousDrawFences = [];
  for (const [i, [outputs, frames = 20]] of windows.entries()) {
    if (i === restartAfter) {
      now += 150; // Visibility or presentation-source change started a new guard epoch.
      guard.begin(now, screenOnly);
    }
    const windowEnd = now + 700;
    if (qa.inputWidth === 512 && lowReady[i] !== undefined) {
      for (let j = 0; j < outputs; ++j) {
        now += 600 / outputs;
        qa.completed(true);
        const fence = {ready: j < lowReady[i]};
        previousDrawFences.push(fence);
        qa.sample(gl, fence, now, preparedFirst && j === 0);
        poll();
      }
    }
    now = windowEnd;
    flips += frames;
    if (guard.finish(now, frames, outputs, screenOnly)) break;
  }
  if (confirm) {
    const begin = now;
    const events = [];
    for (const [i, t] of confirm.ticks.entries()) {
      events.push([t, () => {
        flips += confirm.flips?.[i] ?? 1;
        sampleAgeMs = confirm.age ?? 0;
        return guard.tick(now, confirm.changeScreenOnly ? !screenOnly : screenOnly);
      }]);
    }
    if (confirm.resetAt != null) events.push([confirm.resetAt, () => { guard.begin(now, screenOnly); }]);
    if (confirm.retireOldAt != null) events.push([confirm.retireOldAt, () => {
      previousDrawFences.forEach(fence => { fence.ready = true; });
      poll();
    }]);
    for (const [queued, readyAt] of confirm.draws ?? []) {
      const fence = {ready: false};
      events.push([queued, () => { qa.completed(true); qa.sample(gl, fence, now); }]);
      if (readyAt != null) events.push([readyAt, () => { fence.ready = true; poll(); }]);
    }
    // Source callbacks decide before their corresponding submission.
    for (const [offset, act] of events.sort((a, b) => a[0] - b[0])) {
      now = begin + offset;
      if (act()) break;
    }
  }
  const width = qa.inputWidth;
  probe.dispatchEvent(new Event('qa-end'));
  const result = JSON.parse(probe.textContent);
  assert.deepEqual(result.errors, []);
  return {...result, width};
}

const severe = 'autowidth-severe';
const heavy = [[5, 19], [6, 22]]; // Last emulator measurement at 640.
const direct = run(severe, heavy);
assert.equal(direct.width, 640);
assert.equal(direct.fallbackAt, 1400);
assert.equal(direct.directFallback.at, direct.fallbackAt);
assert.equal(direct.directFallback.rule, 'severe-output');
assert.deepEqual(direct.directFallback.windows.map(w => [w.outputs, w.frames]), heavy);
assert.deepEqual(direct.widthEvents.map(e => e.width), [640]);

for (const [label, windows] of [
  ['exactly 40%', [[8], [6]]],
  ['exactly 40% in the second window', [[6], [8]]],
  ['too few sources', [[3, 11], [6]]],
  ['moderate pressure', [[10, 20], [9, 21]]],
  ['mixed pressure at onset', [[13], [6]]]
]) {
  const r = run(severe, windows);
  assert.equal(r.directFallback, null, label);
  assert.equal(r.fallbackAt, null, label);
  assert.equal(r.width, 512, label);
}
assert.equal(run(severe, [[4, 12], [4, 12]]).directFallback.at, 1400);
assert.equal(run(severe, heavy, {ready: false}).width, 512);
assert.equal(run(severe, heavy, {restartAfter: 1}).width, 640);
assert.equal(run(severe, [[6], [20], [6]]).width, 640);
assert.equal(run(severe, [[6]]).directFallback, null); // Fresh trial after prior tests.
assert.equal(run(severe, [[15], [15], [15]]).widthEvents.at(-1).rule, 'marginal');
const alreadyLow = run(severe, [[13], [12], [5], [6]]);
assert.equal(alreadyLow.directFallback, null);
assert.equal(alreadyLow.fallbackAt, 2800);
assert.equal(alreadyLow.width, 512);
assert.equal(run('autowidth', heavy).width, 512);
for (const fixed of [640, 512]) {
  const r = run('input' + fixed, heavy);
  assert.equal(r.width, fixed);
  assert.equal(r.directFallback, null);
  assert.equal(r.fallbackAt, 1400);
}

// Keep the 640-only threshold intact. A mixed onset must first try 512.
const trial = 'autowidth-severe-trial512';
const mixed = [[15, 22], [3, 17]]; // First 640 window contains some light frames.
assert.equal(run(trial, heavy).trial512, null);
const withConfirm = (confirm, options = {}) => run(trial, [...mixed, [4, 18]],
    {lowReady: {2: 2}, confirm, ...options});
const ticks = [33, 66, 99, 132, 165, 200];
const pending = withConfirm();
assert.equal(pending.trial512.result, 'pending-confirm');
const carried = withConfirm(undefined, {preparedFirst: true});
assert.equal(carried.trial512.submitted512, 3);
assert.equal(carried.trial512.ready512, 1);
assert.equal(carried.trial512.result, 'pending-output');
assert.equal(pending.fallbackAt, null);
const early = withConfirm({ticks, draws: [[20, 220], [180, 240]]});
assert.equal(early.directFallback, null);
assert.deepEqual(early.widthEvents.map(e => e.width), [640, 512]);
assert.equal(early.trial512.result, 'early-raw');
assert.equal(early.trial512.submitted512, 4);
assert.equal(early.trial512.ready512, 2);
assert.equal(early.trial512Fallback, 2300);
assert.equal(early.trial512Fallback, early.fallbackAt);
assert.deepEqual([early.trial512.confirm.frames, early.trial512.confirm.submitted512,
                  early.trial512.confirm.fastReady512], [6, 2, 0]);
assert.equal(withConfirm({ticks: [33, 66, 99, 132, 165, 199]}).trial512.result, 'pending-confirm');
assert.equal(withConfirm({ticks: [50, 100, 150, 200, 250]}).trial512.result, 'pending-confirm');
// Releasing the load late in the first 512 window can leave a slow average
// despite fast new work at +68, +100 and +131 ms in the next window.
for (const draws of [
  [[62, 68], [93, 100]],                 // Two quick frames below 50% coverage.
  [[62], [93], [125]],                   // Exactly 50%, even before their fences retire.
  [[62, 68], [93, 100], [125, 131]]       // Observed recovery at the edge.
]) {
  const r = withConfirm({ticks, draws});
  assert.equal(r.trial512.result, 'confirm-recovered');
  assert.equal(r.fallbackAt, null);
}
assert.equal(withConfirm({ticks, draws: [[1, 68], [7, 74]]}).trial512.result, 'early-raw');
assert.equal(withConfirm({ticks, draws: [[1, 67], [7, 73]]}).trial512.result, 'confirm-recovered');
const oldFences = withConfirm({ticks, retireOldAt: 32, draws: [[38, 43]]});
assert.equal(oldFences.trial512.result, 'early-raw');
assert.equal(oldFences.trial512.confirm.fastReady512, 1);
assert.equal(withConfirm({ticks, draws: [[5, 70], [200, 200]]}).trial512.result, 'early-raw');
// Repeated host callbacks, stale core measurements and a reset must not
// manufacture game flips or let a short confirmation cross a guard window.
assert.equal(withConfirm({ticks}, {screenOnly: true}).trial512.result, 'early-raw');
assert.equal(withConfirm({ticks, flips: [0, 1, 0, 1, 1, 1]}, {screenOnly: true}).trial512.result, 'pending-confirm');
assert.equal(withConfirm({ticks, age: 250}, {screenOnly: true}).trial512.result, 'pending-confirm');
assert.equal(withConfirm({ticks, resetAt: 166}).trial512.result, 'gap');
assert.equal(withConfirm({ticks, changeScreenOnly: true}).trial512.result, 'gap');
const expired = run(trial, [...mixed, [4, 18], [4, 18]], {lowReady: {2: 2}});
assert.equal(expired.trial512.result, 'confirm-expired');
assert.equal(expired.trial512Fallback, null);
assert.equal(expired.fallbackAt, 2800); // Ordinary two-window fallback still works.
assert.equal(run(severe, [...mixed, [4, 18]], {lowReady: {2: 2}}).fallbackAt, null);
assert.equal(run(trial, [...mixed, [4, 18]], {ready: false, lowReady: {2: 2}}).trial512, null);
assert.equal(run(trial, [[5, 11], [3, 17], [4, 18]], {lowReady: {2: 2}}).trial512, null);
assert.equal(run(trial, [[13], [8], [4]], {lowReady: {2: 2}}).trial512, null);
assert.equal(run(trial, [...mixed, [4]], {restartAfter: 2, lowReady: {2: 2}}).trial512.result, 'gap');
// A deferred or inapplicable probe must never gain a second chance. Later
// back-to-back slow windows still reach the original 512 bypass normally.
for (const [firstLow, readyCount, result] of [
  [[4, 18], 0, 'pending-output'],
  [[4, 18], 1, 'pending-output'],
  [[2, 11], 2, 'few-sources'],
  [[8, 20], 2, 'recovered'], // Exactly 40% is outside the severe category.
  [[21, 21], 20, 'recovered'] // Pressure cleared and the trial width caught up.
]) {
  const r = run(trial, [...mixed, firstLow, [20], [4], [4]],
                {lowReady: {2: readyCount}});
  assert.equal(r.trial512.result, result);
  assert.equal(r.trial512Fallback, null);
  assert.equal(r.fallbackAt, 4200);
}
assert.equal(run(trial, [[15], [15], [15], [4]], {lowReady: {3: 2}}).trial512, null);
assert.equal(run(trial, [[20]]).trial512, null);

// Replay a mixed 640 window through the real guard, keeping the observation
// time independent of the game input and the CPU submission time.
function recoveryCase(tail, {observe = false, screenOnly = false, stale = false, reset = false,
                             previousOutputs = 12, nextOutputs, frames = 20, checked = false, rawTrial = false, afterDecision} = {}) {
  now = flips = sampleAgeMs = 0;
  probe.dataset.mode = 'guard-shared-native-' + trial + '-queue512-recover640' + (checked ? '-confirm' : '') + (rawTrial ? '-rawtrial' : '') + (observe ? '-observe' : '');
  probe.dispatchEvent(new Event('qa-start'));
  const qa = context.sharedQA, guard = makeGuard();
  guard.begin(now, screenOnly);
  qa.handoff();
  qa.completed(true);
  qa.sample(gl, {}, now);
  poll();
  now = 700;
  flips = 20;
  guard.finish(now, 20, previousOutputs, screenOnly);
  const events = [];
  for (const [source, queued, ready, prepared] of tail) {
    const fence = {ready: false};
    events.push([queued, () => { qa.completed(true); qa.sample(gl, fence, source, prepared); }]);
    if (ready !== null) events.push([ready, () => { fence.ready = true; poll(); }]);
  }
  const ordered = events.sort((a, b) => a[0] - b[0]);
  for (const [at, fn] of ordered.filter(([at]) => at <= 1400)) {
    now = at;
    fn();
  }
  if (reset) qa.resetWidthTrial();
  now = 1400;
  flips += frames;
  if (stale) sampleAgeMs = 250;
  guard.finish(now, frames, 4, screenOnly);
  const atDecision = qa.inputWidth;
  for (const [at, fn] of ordered.filter(([at]) => at > 1400)) {
    now = at;
    fn();
  }
  afterDecision?.(qa, guard);
  if (nextOutputs !== undefined) {
    now = 2100;
    flips += 20;
    guard.finish(now, 20, nextOutputs, screenOnly);
  }
  probe.dispatchEvent(new Event('qa-end'));
  sampleAgeMs = 0;
  const result = JSON.parse(probe.textContent);
  assert.deepEqual(result.errors, []);
  return {...result, atDecision};
}

const fast640 = [[1298, 1299, 1315], [1336, 1337, 1353]];
// Older observation shims can still rely on the existing width guard.
const keepHook = context.sharedQA.keepRecovered640;
delete context.sharedQA.keepRecovered640;
assert.equal(run(trial, mixed).width, 512);
context.sharedQA.keepRecovered640 = keepHook;
const retained640 = recoveryCase(fast640, {nextOutputs: 20});
assert.equal(retained640.atDecision, 640);
assert.deepEqual(retained640.widthEvents.map(e => e.width), [640]);
assert.equal(retained640.recovery640[0].twoFrameMs, 70);
assert.equal(retained640.recovery640[0].kept, true);
assert.equal(retained640.fallbackAt, null);
// Last emulator sweep, aligned to a decision at 1400 ms: three new
// inputs completed after release. In the second trace only old work retired.
assert.equal(recoveryCase([[1291.8, 1291.9, 1310.6], [1322.9, 1323.0, 1336.2],
                           [1353.9, 1354.1, 1368.9]]).atDecision, 640);
assert.equal(recoveryCase([[1031.6, 1032.4, 1234.8], [1048.7, 1049.5, 1385.5]]).atDecision, 512);
const afterDecision640 = recoveryCase([...fast640, [1364, 1365, 1403]]);
assert.equal(afterDecision640.atDecision, 512);
assert.equal(afterDecision640.recovery640[0].pair.at(-1).ready, undefined);
assert.equal(afterDecision640.draw.at(-1).ready, 1403);
const observed640 = recoveryCase(fast640, {observe: true});
assert.equal(observed640.atDecision, 512);
assert.equal(observed640.recovery640[0].fresh, true);
assert.equal(observed640.recovery640[0].kept, false);
const withPending640 = recoveryCase([...fast640, [1380, 1381, null]]);
assert.equal(withPending640.atDecision, 640);
assert.equal(withPending640.recovery640[0].pair.at(-1).source, 1336);
assert.equal(recoveryCase([[1260, 1261, 1290], [1330, 1331, 1400]]).atDecision, 640);
for (const [cause, draws] of [
  ['stale tail', [[1260, 1261, 1280], [1329, 1330, 1348]]],
  ['gap between inputs', [[1265, 1266, 1280], [1336, 1337, 1353]]],
  ['duplicate source', [[1360, 1361, 1369], [1360, 1371, 1380]]],
  ['CPU delay before submit', [[1280, 1324, 1351], [1336, 1337, 1361]]],
  ['one old slow draw', [[1210, 1212, 1350], [1360, 1361, 1380]]],
  ['unfinished draw only', [[1360, 1361, null]]],
  ['older pending tail', [...fast640, [1364, 1365, null]]],
  ['two pending draws', [...fast640, [1365, 1366, null], [1385, 1386, null]]],
  ['prepared input', [[1298, 1299, 1315, true], fast640[1]]],
]) assert.equal(recoveryCase(draws).atDecision, 512, cause);
assert.equal(recoveryCase(fast640, {screenOnly: true}).atDecision, 512);
assert.equal(recoveryCase(fast640, {stale: true}).atDecision, 512);
assert.equal(recoveryCase(fast640, {reset: true}).atDecision, 512);
assert.equal(recoveryCase(fast640, {frames: 11}).atDecision, 512);
assert.equal(recoveryCase(fast640, {previousOutputs: 4}).directFallback.at, 1400);
const relapsed640 = recoveryCase(fast640, {nextOutputs: 3});
assert.equal(relapsed640.atDecision, 640);
assert.equal(relapsed640.directFallback.at, 2100);
assert.equal(relapsed640.fallbackAt, 2100);
assert.equal(relapsed640.recovery640.length, 1);


// Drive the real guard across the reversible raw interval. Native samples
// remain independent of guard output counters while hidden probes complete.
function rawRecoveryCase({relief = Infinity, resetAt, screenAt} = {}) {
  return recoveryCase(fast640, {checked: true, rawTrial: true, afterDecision(qa, guard) {
    const old = {ready: false};
    now = 2040;
    qa.completed(true);
    qa.sample(gl, old, now);
    now = 2100;
    flips += 20;
    guard.finish(now, 20, 11, false);
    assert.equal(qa.recoveryRaw, true);
    assert.equal(qa.inputWidth, 512);
    let current;
    for (let i = 1; i <= 52; ++i) {
      now = 2100 + i * 33.3333333333;
      flips++;
      if (!old.ready && now >= 2200) { old.ready = true; poll(); }
      if (current && current.readyAt <= now) {
        current.fence.ready = true;
        poll();
        current = undefined;
      }
      if (resetAt && now >= resetAt) { qa.resetWidthTrial(); resetAt = null; }
      const bypassed = guard.tick(now, screenAt != null && now >= screenAt);
      if (bypassed || !qa.recoveryRaw) break;
      if (qa.recoveryProbe) {
        assert.equal(current, undefined, 'Only one hidden probe may own the queue');
        const fence = {ready: false};
        qa.completed(true, true);
        qa.sample(gl, fence, now, false, true);
        current = {fence, readyAt: now + (now >= 2100 + relief ? 20 : 170)};
      }
    }
  }});
}
for (const relief of [300, 690]) {
  const result = rawRecoveryCase({relief});
  assert.equal(result.trial512.result, 'raw-recovered');
  assert.equal(result.fallbackAt, null);
  assert.ok(result.rawRecoveryEvents.some(e => e.type === 'resume'));
  assert.ok(result.draw.filter(r => r.hidden).length >= 2);
}
const rawHeavy = rawRecoveryCase();
assert.equal(rawHeavy.trial512.result, 'raw-final');
assert.ok(rawHeavy.fallbackAt >= 3600 && rawHeavy.fallbackAt < 3634);
assert.ok(rawHeavy.probeSubmitted <= 6);
assert.equal(rawHeavy.rawRecoveryEvents.at(-1).reason, 'deadline');
for (const config of [{resetAt: 2350}, {screenAt: 2350}]) {
  const result = rawRecoveryCase(config);
  assert.equal(result.trial512.result, 'raw-final');
  assert.ok(result.fallbackAt >= 2350);
  assert.ok(!result.rawRecoveryEvents.some(e => e.type === 'resume'));
}

// After a verified 640 recovery, a second mixed window can send the game
// to 512. Even if its first completed draws are slow, an independent short
// window can still see the release before stopping enhancement.
function repeatedPressure(lowDraws, {lastHighReady = 2200, lowOutputs = 4, reset = false, retry} = {}) {
  return recoveryCase(fast640, {checked: true, afterDecision(qa, guard) {
    if (reset) qa.resetWidthTrial();
    now = 2040;
    const high = {ready: false};
    qa.completed(true);
    qa.sample(gl, high, now);
    now = 2100;
    flips += 20;
    guard.finish(now, 20, 11, false);
    assert.equal(qa.inputWidth, 512);
    const events = [[lastHighReady, () => { high.ready = true; poll(); }]];
    for (const [source, readyAt] of lowDraws) {
      const fence = {ready: false};
      events.push([source + 1, () => { qa.completed(true); qa.sample(gl, fence, source); }]);
      if (readyAt !== null) events.push([readyAt, () => { fence.ready = true; poll(); }]);
    }
    for (const [at, fn] of events.sort((a, b) => a[0] - b[0])) {
      now = at;
      fn();
    }
    now = 2800;
    flips += 20;
    guard.finish(now, 20, lowOutputs, false);
    if (retry) {
      for (const offset of ticks) {
        now = 2800 + offset;
        flips++;
        if (guard.tick(now, false)) break;
        if (retry === 'recovered' && offset < 100) {
          qa.completed(true);
          qa.sample(gl, {}, now);
          poll();
        }
      }
    }
  }});
}
const sustainedLow = [[2120, 2290], [2320, 2510], [2520, 2760], [2650, null]];
const slowAgain = repeatedPressure(sustainedLow);
assert.equal(slowAgain.trial512.retained640At, 1400);
assert.equal(slowAgain.trial512.result, 'pending-confirm');
assert.equal(slowAgain.fallbackAt, null);
assert.equal(repeatedPressure(sustainedLow, {retry: 'slow'}).fallbackAt, 3000);
assert.equal(repeatedPressure(sustainedLow, {retry: 'recovered'}).trial512.result, 'confirm-recovered');
const freshPending = repeatedPressure([...sustainedLow.slice(0, 3), [2760, null]]);
assert.equal(freshPending.trial512.result, 'pending-confirm');
assert.equal(freshPending.fallbackAt, null);
const recoveringLow = repeatedPressure([[2120, 2290], [2320, 2510], [2715, 2737], [2750, 2768]]);
assert.equal(recoveringLow.trial512.result, 'pending-confirm');
assert.equal(recoveringLow.fallbackAt, null);
const oldBacklog = repeatedPressure([[2300, 2610], [2490, 2660], [2650, 2760]], {lastHighReady: 2600});
assert.equal(oldBacklog.fallbackAt, null);
assert.equal(repeatedPressure(sustainedLow, {lowOutputs: 8}).trial512.result, 'recovered');
assert.equal(repeatedPressure(sustainedLow, {reset: true}).trial512, null);
for (const healthyWindows of [1, 2]) {
  const later = recoveryCase(fast640, {checked: true, afterDecision(qa, guard) {
    for (const outputs of [...Array(healthyWindows).fill(20), 11, 11]) {
      now += 700;
      flips += 20;
      guard.finish(now, 20, outputs, false);
    }
    assert.equal(qa.inputWidth, 512);
  }});
  if (healthyWindows === 1) assert.equal(later.trial512.retained640At, 1400);
  else assert.equal(later.trial512, null);
}

// Exercise admission separately from the unmodified throughput/fallback counts.
// The older fence is observed complete in this window. The next draw is in flight.
for (const mode of ['', '-queue512', '-queue512-late']) {
  now = 700;
  probe.dataset.mode = 'guard-shared-native-' + trial + mode + '-sr-w0';
  probe.dispatchEvent(new Event('qa-start'));
  const qa = context.sharedQA;
  const previous = {endedAt: now, elapsedMs: 700, frames: 20, outputs: 12, outputSlow: true, consecutiveSlow: 1};
  const current = {start: now, screenOnly: false, presented: 12, sources: 17};
  assert.equal(qa.reduceWidth(previous), false);
  const submit = () => { qa.completed(true); qa.sample(gl, {}, now); };
  now = 800;
  submit();
  now = 1150;
  poll();
  assert.equal(qa.reserveWidthSlot(1230, current, 16), false); // Empty queue can always accept a frame.
  submit();
  assert.equal(qa.reserveWidthSlot(1199, current, 16), false);
  assert.equal(qa.reserveWidthSlot(1230, {...current, screenOnly: true}, 16), false);
  assert.equal(qa.reserveWidthSlot(1230, {...current, start: 701}, 16), false);
  assert.equal(qa.reserveWidthSlot(1230, {...current, sources: 12}, 16), false);
  assert.equal(qa.reserveWidthSlot(1230, {...current, sources: 16}, 17), false); // 6/15 with this submit.
  assert.equal(qa.reserveWidthSlot(1230, current, 16), mode === '-queue512');
  assert.equal(qa.reserveWidthSlot(1322, current, 16), mode === '-queue512'); // 78 ms > 2 × 622/16.
  assert.equal(qa.reserveWidthSlot(1323, current, 16), Boolean(mode));
  assert.equal(qa.reserveWidthSlot(1400, current, 16), false); // The decision is due.
  qa.resetWidthTrial();
  assert.equal(qa.reserveWidthSlot(1330, current, 16), false);
  probe.dispatchEvent(new Event('qa-end'));
}
// Before the normal 200 ms limit, hold the second slot for just one
// predecessor. A recovery, an empty queue or a second predecessor can proceed.
{
  now = 700;
  probe.dataset.mode = 'guard-shared-native-' + trial + '-queue512-earlyone-trace640stages-frameid';
  probe.dispatchEvent(new Event('qa-start'));
  const qa = context.sharedQA;
  qa.handoff();
  qa.setLoad(64, 38);
  const current = {start: now, screenOnly: false, presented: 12, sources: 17};
  const draw = (options, fence) => {
    assert.ok(qa.pipe.render(options));
    qa.completed(true);
    qa.sample(gl, fence, now);
  };
  draw({}, {}); // No marker outside the admission window.
  qa.reduceWidth({endedAt: now, elapsedMs: 700, frames: 20, outputs: 12, outputSlow: true, consecutiveSlow: 1});
  now = 810;
  const pending = {ready: false};
  draw({extra: 38}, pending);
  now = 1010;
  poll(); // First 640 took 310 ms. The second remains in flight despite the stage markers.
  assert.equal(qa.reserveWidthSlot(1099, current, 16), false);
  assert.equal(qa.reserveWidthSlot(1100, {...current, sources: 12}, 16), false);
  assert.equal(qa.reserveWidthSlot(1100, current, 16), true);
  assert.equal(qa.reserveWidthSlot(1110, current, 18), false); // Coverage recovered.
  assert.equal(qa.reserveWidthSlot(1125, current, 16), true); // Same outstanding draw.
  now = 1150;
  pending.ready = true;
  poll();
  assert.equal(qa.reserveWidthSlot(1160, current, 16), false); // Never leave both slots empty.
  draw({raw: true}, {});
  assert.equal(qa.reserveWidthSlot(1199, current, 16), false); // Another predecessor, still >200 ms.
  assert.equal(qa.reserveWidthSlot(1200, current, 16), true); // Ordinary rule takes over.
  qa.resetWidthTrial();
  assert.equal(qa.reserveWidthSlot(1230, current, 16), false);
  now = 1300;
  poll();
  probe.dispatchEvent(new Event('qa-end'));
  const result = JSON.parse(probe.textContent);
  assert.deepEqual(result.errors, []);
  assert.equal(result.draw[0].queue640, undefined);
  const sample = result.draw[1].queue640;
  assert.equal(sample.extra, 38);
  assert.equal(sample.inFlight, 1);
  assert.deepEqual(Object.keys(sample.stages), ['before', 'input', 'afterLoad', 'low']);
  assert.ok(Object.values(sample.stages).every(m => m.ready === 1010 && m.queued === 810));
  assert.equal(result.draw[1].ready, 1150);
  assert.equal(result.draw[2].queue640, undefined);
  assert.deepEqual(result.reserved640.map(r => [r.remaining, r.estimateQueued]),
                   [[300, 700], [275, 700], [200, undefined]]);
}
// The 640 that triggered the latency estimate already completed. A signal from
// that older draw must never start work on behalf of the actual in-flight one.
for (const due of [false, true]) {
  now = 700;
  probe.dataset.mode = 'guard-shared-native-' + trial + '-queue512-prepare-native-fence' +
    (due ? '-due' : '') + '-sr-w0';
  probe.dispatchEvent(new Event('qa-start'));
  const qa = context.sharedQA;
  let dispatched = 0;
  const run = f => { dispatched++; f(true); };
  const current = {start: now, screenOnly: false, presented: 12, sources: 17};
  qa.handoff();
  qa.reduceWidth({endedAt: now, elapsedMs: 700, frames: 20, outputs: 12, outputSlow: true, consecutiveSlow: 1});
  now = 800;
  qa.completed(true);
  qa.sample(gl, {}, now);
  now = 1150;
  poll();
  const predecessor = {ready: false};
  qa.completed(true);
  qa.sample(gl, predecessor, now);
  now = 1340;
  assert.equal(qa.reserveWidthSlot(now, current, 16, now, {}, null, run), true);
  qa.hold({});
  poll();
  assert.equal(qa.busy, false);
  assert.equal(dispatched, 0);
  now = 1380;
  predecessor.ready = true;
  poll();
  assert.equal(dispatched, due ? 0 : 1);
  qa.completed(true); // A new 640 wins before the 1400 ms nominal boundary.
  now = 1405;
  poll();
  probe.dispatchEvent(new Event('qa-end'));
  const result = JSON.parse(probe.textContent);
  const [row] = result.preparations;
  assert.equal(result.preparations.length, 1);
  assert.equal(row.gate.queued640, 1150);
  assert.equal(row.gate.ready640, 1380);
  assert.equal(row.result, 'newer-640');
  assert.equal(!!row.fence, !due);
  assert.deepEqual(result.errors, []);
}
// Only the marker belonging to the one in-flight 640 can open the progress
// gate. Its retirement does not free the real draw's slot. The passive control
// has identical markers and still waits for the final presentation fence.
for (const kind of ['progress', 'progress-observe', 'progress-flushmark', 'unmarked']) {
  now = 700;
  const active = kind === 'progress' || kind === 'progress-flushmark';
  probe.dataset.mode = 'guard-shared-native-' + trial + '-queue512-prepare-native-fence-' +
    (kind === 'unmarked' ? 'progress' : kind) + '-frameid';
  probe.dispatchEvent(new Event('qa-start'));
  const qa = context.sharedQA;
  const current = {start: now, screenOnly: false, presented: 12, sources: 17};
  qa.handoff();
  qa.reduceWidth({endedAt: now, elapsedMs: 700, frames: 20, outputs: 12, outputSlow: true, consecutiveSlow: 1});
  now = 800;
  qa.pipe.render({});
  qa.completed(true);
  qa.sample(gl, {}, now);
  now = 1150;
  poll();
  const predecessor = {ready: false}, marker = {ready: false};
  const makeFence = gl.fenceSync;
  gl.fenceSync = () => marker;
  const flush = gl.flush;
  let flushes = 0;
  gl.flush = () => { flushes++; };
  if (kind !== 'unmarked') qa.pipe.render({});
  gl.flush = flush;
  assert.equal(flushes, Number(kind === 'progress-flushmark'));
  gl.fenceSync = makeFence;
  qa.completed(true);
  qa.sample(gl, predecessor, now);
  now = 1340;
  let dispatches = 0;
  const run = compute => { dispatches++; compute(true); };
  assert.equal(qa.reserveWidthSlot(now, current, 16, now, {}, null, run), true);
  qa.hold({});
  poll();
  assert.equal(dispatches, 0);
  now = 1360;
  marker.ready = true;
  poll();
  assert.equal(dispatches, Number(active));
  assert.equal(qa.busy, active);
  now = 1385;
  predecessor.ready = true;
  poll();
  assert.equal(dispatches, Number(kind !== 'unmarked'));
  assert.equal(qa.busy, false);
  probe.dispatchEvent(new Event('qa-end'));
  const result = JSON.parse(probe.textContent), [row] = result.preparations;
  if (kind === 'unmarked') {
    assert.equal(row, undefined);
  } else {
    assert.equal(row.gate.frame640, 2);
    const draw = result.draw[1];
    assert.equal(draw.beforeReconstruction.ready, 1360);
    assert.equal(draw.ready, 1385);
    if (active) {
      assert.equal(row.gate.readyProgress, draw.beforeReconstruction.ready);
      assert.equal(row.gate.ready640, undefined);
    } else {
      assert.equal(row.gate.ready640, draw.ready);
      assert.equal(row.gate.readyProgress, undefined);
    }
  }
  assert.deepEqual(result.errors, []);
}
// Only a successful fresh enhancement consumes a visible ID, across widths.
// A failed capture or re-presenting the prior texture must leave the ID alone.
for (const numbered of [true, false, true]) {
  probe.dataset.mode = 'guard-shared-native-autowidth-sr-w0' + (numbered ? '-frameid' : '');
  probe.dispatchEvent(new Event('qa-start'));
  const qa = context.sharedQA;
  qa.handoff();
  function draw(valid) {
    const options = {valid};
    if (qa.pipe.render(options)) {
      qa.completed(true);
      qa.sample(gl, {}, now);
      poll();
    }
    return options.frameId;
  }
  assert.equal(draw(true), numbered ? 1 : undefined);
  qa.hold();
  draw(false);
  assert.equal(qa.reduceWidth({endedAt: now, elapsedMs: 700, frames: 20, outputs: 4, consecutiveSlow: 2}), true);
  qa.hold();
  assert.equal(draw(true), numbered ? 2 : undefined);
  probe.dispatchEvent(new Event('qa-end'));
  const rows = JSON.parse(probe.textContent).draw;
  assert.deepEqual(rows.map(r => r.width), [640, 512]);
  assert.deepEqual(rows.map(r => r.frameId), numbered ? [1, 2] : [undefined, undefined]);
}
for (const incompatible of ['quality', 'transfer']) {
  probe.dataset.mode = 'guard-shared-native-autowidth-frameid-' + incompatible;
  probe.dispatchEvent(new Event('qa-start'));
  context.sharedQA.handoff();
  probe.dispatchEvent(new Event('qa-end'));
  const result = JSON.parse(probe.textContent);
  assert.match(result.errors[0], /separate native enhancement trial/);
  assert.equal(result.numberedFrames, undefined);
}
console.log('Passed width guards, 640 recovery evidence, queue admission and retained frame numbers.');
