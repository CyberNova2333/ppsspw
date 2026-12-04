// Verify real QA and native-hook ordering with a deterministic, nonblocking GL model.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import vm from 'node:vm';

const preview = process.argv[2];
if (!preview) throw Error('Usage: node verify-native-poll.mjs <prepared player directory>');
const read = name => readFileSync(join(preview, name), 'utf8');
const observer = read('qa-observe.js').replace(/^import .*;\n/gm, '');
const bridge = read('frameflow-bridge.js');
const hookStart = bridge.indexOf('  globalThis.ppsspwGameSrPresent = ');
const hookEnd = bridge.indexOf('  // Keep foreign offscreen draws', hookStart);
const dispatchStart = bridge.indexOf('  function dispatchGameFrame()');
const dispatchEnd = bridge.indexOf('  // ── 2.', dispatchStart);
assert.ok(hookStart >= 0 && hookEnd > hookStart && dispatchStart > hookEnd && dispatchEnd > dispatchStart);

async function fixture({nativePoll = true, rawTrial = true} = {}) {
  let now = 0, flips = 0, age = 0, lost = false, worker, timer;
  const calls = [], deleted = [], work = {flush: 0, finish: 0};
  const ui = Object.assign(new EventTarget(), {dataset: {widthTrial: '1'}});
  const canvas = Object.assign(new EventTarget(), {width: 1280, height: 720});
  const elements = {'qa-present': ui, canvas, 'player-render-resolution': {value: '2'}};
  const gl = {
    canvas, TIMEOUT_EXPIRED: 0, CONDITION_SATISFIED: 1, WAIT_FAILED: 3,
    getParameter() {}, getIndexedParameter() {}, isEnabled() {}, getExtension() {},
    isContextLost: () => lost,
    clientWaitSync(fence, flags, timeout) {
      calls.push({fence, flags, timeout, at: now});
      now += 0.25;
      if (fence.error) throw Error('synthetic wait failure');
      return fence.result ?? (now >= fence.readyAt ? 1 : 0);
    },
    deleteSync(fence) { deleted.push(fence); },
    fenceSync: () => ({}),
    flush() { work.flush++; }, finish() { work.finish++; }
  };
  const context = vm.createContext({
    document: {getElementById: key => elements[key], hidden: false},
    Worker: class {constructor() {worker = this;} postMessage() {}},
    setInterval(callback) {timer = callback; return 1;}, clearInterval() {}, clearTimeout() {},
    performance: {now: () => now, timeOrigin: 0},
    readPpssppCorePerformance: () => ({emulating: true, flips, emulatedUs: now * 1000, sampleAgeMs: age}),
    async openSharedPrototype(_, width) {
      return {gl, inputWidth: width, warm() {}, prepareFrameNumbers() {}, reset() {},
        render() {return true;}, hold() {return 'shader';}};
    }
  });
  for (const name of ['first-512.js', 'raw-512-recovery.js'])
    vm.runInContext(read(name).replace('export class', 'class'), context);
  vm.runInContext(observer, context);
  worker.onmessage({data: {ready: true, renderer: 'test'}});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.dataset.ready, '1');
  const qa = context.sharedQA;
  const getData = vm.runInContext('() => data', context);
  const live = vm.runInContext('live', context);
  const trigger = vm.runInContext(`(() => {
    const gameCanvas = document.getElementById('canvas');
    let pendingScreenDraws = 1, pendingOffscreenDraws = 1, currentFbo = null;
    let firstScreenDrawAt = null, nativeScope = null, lastTickOffscreen, lastTickScreen;
    let active = true, source, screenOnly, action;
    const isBridgeActive = () => active;
    const onGameFrameRendered = at => {
      action = globalThis.sharedQA.stepRawRecovery(at, screenOnly, source);
    };
    ${bridge.slice(hookStart, hookEnd)}
    ${bridge.slice(dispatchStart, dispatchEnd)}
    return (gl, input, screen, enabled) => {
      source = input; screenOnly = screen; active = enabled; action = undefined;
      pendingScreenDraws = 1; pendingOffscreenDraws = screen ? 0 : 1;
      globalThis.ppsspwGameSrPresent(gl, {});
      return action;
    };
  })()`, context);
  const mode = 'guard-shared-native-autowidth-severe-trial512-queue512-recover640-confirm' +
    (rawTrial ? '-rawtrial' : '') + (nativePoll ? '-nativepoll' : '');
  ui.dataset.mode = mode;
  ui.dispatchEvent(new Event('qa-start'));
  qa.handoff();
  const window = (at, outputs, slow) => ({
    endedAt: at, elapsedMs: 700, frames: 20, outputs, outputSlow: true,
    clockSlow: false, emulatedMs: 700, consecutiveSlow: slow
  });
  now = 700; flips = 20;
  assert.equal(qa.reduceWidth(window(now, 12, 1)), false);
  for (const [source, readyAt] of [[1298, 1315], [1336, 1353]]) {
    now = source;
    qa.sample(gl, {readyAt}, source);
    now = readyAt;
    timer();
  }
  now = 1400; flips = 40;
  assert.equal(qa.keepRecovered640(window(now, 4, 2), {start: 700, screenOnly: false}), true);
  now = 2100; flips = 60;
  assert.equal(qa.reduceWidth(window(now, 11, 2)), true);
  assert.equal(qa.recoveryRaw, rawTrial);
  function native(at, {source = at, screenOnly = false, advanceFlips = 1, active = true} = {}) {
    now = at; flips += advanceFlips;
    return trigger(gl, source, screenOnly, active);
  }
  function submit(readyAt = Infinity) {
    const source = getData().rawRecoveryClocks.at(-1).source;
    const fence = {readyAt};
    qa.sample(gl, fence, source, false, true);
    const row = getData().draw.at(-1);
    row.frameId = getData().draw.length;
    return {fence, row, entry: live.get(fence)};
  }
  function prime() {
    assert.equal(native(2133), 'raw');
    assert.equal(native(2166), 'probe');
    return submit();
  }
  function checkWaits() {
    assert.ok(calls.every(call => call.flags === 0 && call.timeout === 0));
    assert.equal(work.flush, 0);
    assert.equal(work.finish, 0);
  }
  return {qa, ui, gl, canvas, live, calls, deleted, getData, native, submit, prime, checkWaits,
    at(t) {now = t;}, poll(t) {now = t; timer();}, stale(value = 250) {age = value;},
    loseContext() {lost = true; canvas.dispatchEvent(new Event('webglcontextlost'));},
    end() {ui.dispatchEvent(new Event('qa-end')); return JSON.parse(ui.textContent);}
  };
}

let passed = 0;
async function test(name, callback) {
  await callback();
  passed++;
  console.log('PASS ' + name);
}

await test('native observation is consumed in the same actual dispatch with a fresh timestamp', async () => {
  const f = await fixture(), first = f.prime();
  first.fence.readyAt = 2198;
  const before = f.calls.length;
  assert.equal(f.native(2199), 'probe');
  assert.equal(f.calls.length - before, 1);
  const data = f.getData(), record = data.nativePolls.at(-1);
  assert.equal(record.outcome, 'ready');
  assert.equal(record.begin, 2199);
  assert.equal(record.end, 2199.25);
  assert.equal(first.row.observed, 'native');
  assert.equal(first.row.ready, 2199.25);
  assert.ok(first.row.ready <= data.rawRecoveryClocks.at(-1).at);
  assert.equal(data.rawRecoveryClocks.at(-1).outstanding, 0);
  assert.equal(f.deleted.filter(x => x === first.fence).length, 1);
  const second = f.submit(2231);
  assert.equal(f.native(2232), 'resume');
  assert.equal(second.row.observed, 'native');
  assert.equal(data.trial512.result, 'raw-recovered');
  assert.equal(data.probeSubmitted, 2);
  assert.equal(data.rawRecoveryEvents.filter(x => x.type === 'resume').length, 1);
  assert.equal(data.errors.length, 0);
  const count = f.calls.length;
  f.native(2265);
  assert.equal(f.calls.length, count);
  f.checkWaits();
});

await test('the old rawtrial still waits for its timer and the next source callback', async () => {
  const f = await fixture({nativePoll: false}), first = f.prime();
  first.fence.readyAt = 2198;
  const count = f.calls.length;
  assert.equal(f.native(2199), 'raw');
  assert.equal(f.calls.length, count);
  assert.equal(f.getData().nativePolls, undefined);
  f.poll(2201);
  assert.equal(f.native(2232), 'probe');
  f.submit(2264);
  f.poll(2264.5);
  assert.equal(f.native(2265), 'resume');
  f.checkWaits();
});

await test('a busy fence is checked once without freeing or resubmitting its slot', async () => {
  const f = await fixture(), first = f.prime(), count = f.calls.length;
  assert.equal(f.native(2199), 'raw');
  assert.equal(f.calls.length - count, 1);
  assert.equal(f.getData().nativePolls.at(-1).outcome, 'busy');
  assert.equal(first.row.lastBusy, 2199);
  assert.equal(first.row.ready, undefined);
  assert.equal(f.live.has(first.fence), true);
  assert.equal(f.getData().probeSubmitted, 1);
  assert.equal(f.getData().rawRecoveryClocks.at(-1).outstanding, 1);
  f.checkWaits();
});

for (const kind of ['failed', 'error']) await test(kind + ' waits retire once and cannot certify recovery', async () => {
  const f = await fixture(), first = f.prime();
  if (kind === 'failed') first.fence.result = f.gl.WAIT_FAILED;
  else first.fence.error = true;
  assert.equal(f.native(2199), 'bypass');
  const data = f.getData();
  assert.equal(data.nativePolls.at(-1).outcome, kind);
  assert.equal(first.row.ready, undefined);
  assert.equal(f.live.has(first.fence), false);
  assert.equal(f.deleted.filter(x => x === first.fence).length, 1);
  assert.equal(data.rawRecoveryClocks.at(-1).outstanding, 0);
  assert.ok(data.errors.length > 0);
  const count = f.calls.length;
  assert.equal(f.native(2232), 'bypass');
  assert.equal(f.calls.length, count);
  assert.equal(data.rawRecoveryEvents.some(x => x.type === 'resume'), false);
  f.checkWaits();
});

await test('timer retirement prevents a second native wait or deletion', async () => {
  const f = await fixture(), first = f.prime();
  first.fence.readyAt = 2190;
  f.poll(2191);
  const count = f.calls.length;
  assert.equal(f.native(2199), 'probe');
  assert.equal(f.calls.length, count);
  assert.equal(f.getData().nativePolls.length, 0);
  assert.equal(f.deleted.filter(x => x === first.fence).length, 1);
  f.checkWaits();
});

for (const kind of ['unowned', 'visible', '640', 'prepared', 'other-gl', 'old-row', 'old-owner']) {
  await test('ineligible ' + kind + ' work is excluded from native polling', async () => {
    const f = await fixture(), probe = f.prime();
    if (kind === 'unowned') probe.entry.owned = false;
    if (kind === 'visible') probe.row.hidden = false;
    if (kind === '640') probe.row.width = 640;
    if (kind === 'prepared') probe.row.prepared = true;
    if (kind === 'other-gl') probe.entry.gl = {};
    if (kind === 'old-row') f.getData().draw.push({...probe.row});
    if (kind === 'old-owner') probe.entry.rawOwner = {};
    const count = f.calls.length;
    f.native(2199);
    assert.equal(f.calls.length, count);
    assert.equal(f.getData().nativePolls.length, 0);
    f.checkWaits();
  });
}

await test('two outstanding draws cannot enter the single-probe path', async () => {
  const f = await fixture();
  f.prime();
  f.qa.sample(f.gl, {readyAt: Infinity}, 2166);
  const count = f.calls.length;
  assert.equal(f.native(2199), 'raw');
  assert.equal(f.calls.length, count);
  assert.equal(f.getData().nativePolls.length, 0);
});

await test('a query crossing the deadline cannot use its earlier entry time', async () => {
  const f = await fixture(), probe = f.prime();
  probe.fence.readyAt = 3599;
  assert.equal(f.native(3599.9), 'bypass');
  assert.equal(f.getData().nativePolls.at(-1).outcome, 'ready');
  assert.ok(f.getData().rawRecoveryClocks.at(-1).at >= 3600);
  assert.equal(f.getData().rawRecoveryEvents.at(-1).reason, 'deadline');
  assert.equal(f.getData().probeSubmitted, 1);
  f.checkWaits();
});

for (const kind of ['deadline', 'reset', 'context-loss', 'inactive', 'ended']) {
  await test(kind + ' prevents another native query or late recovery', async () => {
    const f = await fixture(), probe = f.prime();
    probe.fence.readyAt = 2198;
    if (kind === 'reset') f.qa.resetWidthTrial();
    if (kind === 'context-loss') f.loseContext();
    const data = f.getData();
    if (kind === 'ended') f.end();
    const count = f.calls.length;
    f.native(kind === 'deadline' ? 3600 : 2199, {active: kind !== 'inactive'});
    if (kind === 'ended') f.qa.handoff();
    assert.equal(f.calls.length, count);
    assert.equal(data.nativePolls.length, 0);
    assert.equal(data.rawRecoveryEvents.some(x => x.type === 'resume'), false);
    f.checkWaits();
  });
}

for (const kind of ['duplicate-source', 'stalled-clock', 'stale-clock', 'screen-only']) {
  await test(kind + ' cannot turn a completed fence into fresh recovery evidence', async () => {
    const f = await fixture(), probe = f.prime();
    probe.fence.readyAt = 2198;
    if (kind === 'stale-clock') f.stale();
    const options = kind === 'duplicate-source' ? {source: 2166} :
      kind === 'stalled-clock' ? {advanceFlips: 0} : kind === 'screen-only' ? {screenOnly: true} : {};
    assert.equal(f.native(2199, options), 'raw');
    assert.equal(f.getData().rawRecoveryEvents.some(x => x.type === 'resume'), false);
    assert.equal(f.getData().probeSubmitted, 1);
    f.checkWaits();
  });
}

await test('a non-raw control has no native-poll instrumentation or queries', async () => {
  const f = await fixture({rawTrial: false}), count = f.calls.length;
  f.native(2133);
  assert.equal(f.calls.length, count);
  assert.equal(f.getData().nativePolls, undefined);
  assert.equal(f.qa.recoveryRaw, false);
  f.checkWaits();
});

console.log('Passed ' + passed + ' native-poll integration scenarios.');
