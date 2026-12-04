// Exercise the preview's offscreen job without a GPU or a wall-clock timer.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import vm from 'node:vm';

const preview = process.argv[2];
if (!preview) throw Error('Usage: node verify-first-512.mjs <prepared player directory>');
let now;
const context = vm.createContext({performance: {now: () => now}, clearTimeout() {}});
const source = readFileSync(join(preview, 'first-512.js'), 'utf8').replace('export class', 'class');
const Job = vm.runInContext(source + '\nFirst512Preparation', context);

function setup() {
  now = 650;
  const rows = [], errors = [], work = [], timers = [], fence = {queued: now + 5};
  const low = {
    captureForPreparation(scope) { return scope.valid; },
    enhanceCaptured(extra) { work.push(extra); }
  };
  const job = new Job(low, rows, () => fence, e => errors.push(String(e)));
  const schedule = callback => timers.push(callback);
  function reserve({start = 0, remaining = 50, scope = {valid: true}} = {}) {
    job.reserve(start, remaining, 70, now, scope, 38, schedule);
  }
  return {job, rows, errors, work, timers, fence, low, reserve};
}
const decision = {endedAt: 700, elapsedMs: 700};
{
  const {job, low, rows, timers} = setup();
  let captures = 0;
  low.captureForPreparation = () => { captures++; return true; };
  const schedule = callback => timers.push(callback);
  // An old game frame must not overwrite the inactive input, even when the
  // two observed game frames would otherwise give it more than 100 ms.
  job.reserve(0, 20, 140, now - 101, {}, 0, schedule);
  assert.equal(captures, 0);
  job.reserve(0, 20, 40, now, {}, 0, schedule);
  assert.equal(captures, 1);
  assert.equal(rows[0].expires, now + 40 + 1000 / 60);
  timers[0](true);
  job.discard('newer-640');
  job.reserve(700, 20, 40, now, {}, 0, schedule);
  assert.equal(captures, 1);
  assert.equal(job.inFlight, true);
}
{
  const {job, rows, fence, low} = setup();
  const scope = {valid: true};
  let computes = 0;
  low.enhanceCaptured = (extra, row, capturedScope) => {
    assert.equal(capturedScope, scope);
    assert.equal(extra, 38);
    assert.equal(row.source, 650);
    computes++;
  };
  job.reserve(0, 50, 70, now, scope, 38, null);
  assert.equal(computes, 0);
  job.finishHold(scope);
  job.finishHold(scope);
  assert.equal(computes, 1);
  assert.equal(rows[0].fence, fence);
  job.endWindow(decision, true);
  assert.equal(job.take(700), rows[0]);
  job.finishPresentation(rows[0], true);
}
{
  const {job, rows, work, timers, fence, reserve} = setup();
  reserve({remaining: 71});
  reserve({scope: {valid: false}});
  assert.equal(rows.length, 0);
  reserve();
  reserve();
  assert.equal(timers.length, 1);
  assert.equal(job.take(665), null);
  timers[0](true);
  assert.deepEqual(work, [38]);
  assert.equal(job.inFlight, true);
  assert.equal(job.take(690), null);
  job.endWindow(decision, true);
  assert.equal(job.take(700), rows[0]);
  assert.equal(job.inFlight, true);
  assert.equal(job.take(700), null);
  job.finishPresentation(rows[0], true);
  assert.equal(rows[0].source, 650);
  assert.equal(rows[0].fence, fence);
  assert.equal(job.inFlight, false);
  assert.equal(job.take(701), null);
}
for (const reason of ['newer-640', 'reset', 'raw', 'ended', 'context-lost']) {
  const {job, rows, timers, work, reserve} = setup();
  reserve();
  job.discard(reason);
  timers[0](true);
  reserve();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result, reason);
  assert.deepEqual(work, []);
}
{
  const {job, rows, timers, reserve} = setup();
  reserve();
  timers[0](true);
  job.endWindow(decision, true);
  job.finishPresentation(job.take(700), false); // Resized or lost the drawing buffer before presentation.
  assert.equal(rows[0].result, 'present-failed');
  assert.equal(job.inFlight, true);
}
{
  const {job, rows, timers, fence, reserve} = setup();
  reserve();
  timers[0](true);
  job.endWindow(decision, true);
  assert.equal(job.take(751), null);
  assert.equal(rows[0].result, 'expired-or-invalid');
  assert.equal(job.inFlight, true);
  reserve({start: 700});
  assert.equal(rows.length, 1);
  fence.ready = 760;
  fence.observed = 'probe';
  assert.equal(job.inFlight, false);
  now = 1350;
  reserve({start: 700});
  assert.equal(rows.length, 2);
}
for (const action of ['inactive', 'expired', 'window-ended', 'not-submitted', 'failed']) {
  const {job, rows, timers, low, errors, reserve} = setup();
  reserve();
  if (action === 'failed') low.enhanceCaptured = () => { throw Error('lost context'); };
  if (action === 'expired') now = 751;
  if (action !== 'not-submitted') timers[0](action !== 'inactive');
  job.endWindow(action === 'window-ended' ? {...decision, elapsedMs: 600} : decision, true);
  assert.equal(rows[0].result, action);
  assert.equal(job.take(700), null);
  assert.equal(errors.length, Number(action === 'failed'));
}

function setupGate(remaining, waitForDeadline) {
  const state = setup();
  const start = now;
  const draw = {queued: now - 200, frameId: 8};
  const bridge = {active: true};
  state.job.reserve(start + remaining - 700, remaining, 70, start, {valid: true}, 38, null,
                    {draw, earliest: start + (waitForDeadline ? remaining : 0), run: f => f(bridge.active)});
  function signal(after, scope) {
    now = start + after;
    draw.ready = now;
    draw.observed = 'probe';
    state.job.pollGate(scope);
  }
  return {...state, draw, start, signal, bridge};
}
// Reproduce the ordering from the two Android recordings with a 209/263 ms
// first fresh submit. Times are relative to the captured game frame.
for (const [due, ready, newer] of [[64.80, 58.74, 61.98], [59.72, 28.10, 35.24]]) {
  for (const waitForDeadline of [false, true]) {
    const {job, start, work, rows, signal} = setupGate(due, waitForDeadline);
    job.finishHold({valid: true});
    assert.equal(job.inFlight, false);
    signal(ready);
    now = start + newer;
    job.discard('newer-640');
    now = start + due;
    job.pollGate();
    assert.equal(rows[0].result, 'newer-640');
    assert.equal(work.length, Number(!waitForDeadline));
    assert.equal(job.inFlight, !waitForDeadline);
  }
}
{
  const {job, rows, start, work, signal} = setupGate(42.20, true);
  signal(47.10, {valid: true});
  job.pollGate();
  job.finishHold({valid: true});
  assert.deepEqual(work, [38]);
  assert.equal(rows[0].gate.path, 'hold');
  assert.equal(rows[0].gate.ready640, start + 47.10);
  now = start + 77.06;
  job.endWindow({endedAt: now, elapsedMs: 700 + 77.06 - 42.20}, true);
  assert.equal(job.take(now), rows[0]);
  job.finishPresentation(rows[0], true);
}
for (const action of ['decision', 'expired', 'invalid', 'inactive', 'newer', 'slow-snapshot']) {
  const {job, rows, draw, bridge, work, start, signal, low} = setupGate(50, true);
  if (action === 'decision') {
    now = start + 50;
    job.endWindow({endedAt: now, elapsedMs: 700}, true);
    signal(60);
    assert.equal(rows[0].result, 'decision-before-dispatch');
  } else if (action === 'expired' || action === 'invalid') {
    now = start + (action === 'expired' ? 95 : 51);
    draw.observed = 'ended';
    job.pollGate();
    assert.equal(rows[0].result, action === 'expired' ? 'expired-at-gate' : 'invalid-640');
  } else {
    if (action === 'newer') job.discard('newer-640');
    if (action === 'slow-snapshot') low.enhanceCaptured = () => false;
    bridge.active = action !== 'inactive';
    signal(60);
    assert.equal(rows[0].result, {newer: 'newer-640', inactive: 'inactive',
                                  'slow-snapshot': 'expired-before-kernels'}[action]);
  }
  assert.deepEqual(work, []);
  assert.equal(job.take(now), null);
  assert.equal(job.inFlight, false);
}
for (const action of ['early', 'marker-failed', 'draw-failed', 'superseded', 'decision', 'expired']) {
  const {job, rows, work} = setup();
  const draw = {queued: 500, frameId: 12}, progress = {queued: 495};
  job.reserve(0, 50, 70, now, {valid: true}, 38, null, {draw, progress, earliest: now, run: f => f(true)});
  now += 24;
  if (action === 'marker-failed') progress.observed = 'ended';
  else Object.assign(progress, {ready: now, observed: 'probe'});
  if (action === 'draw-failed') draw.observed = 'ended';
  if (action === 'decision') job.endWindow(decision, true);
  if (action === 'superseded') job.discard('newer-640');
  if (action === 'expired') now = 750;
  job.pollGate();
  now += 35;
  Object.assign(draw, {ready: now, observed: 'probe'});
  job.pollGate();
  assert.equal(work.length, Number(action === 'early'));
  assert.equal(job.inFlight, action === 'early');
  assert.equal(rows[0].gate.progress640, 495);
  assert.equal(rows[0].result, {early: 'submitted', 'marker-failed': 'invalid-640',
    'draw-failed': 'invalid-640', superseded: 'newer-640', decision: 'decision-before-dispatch',
    expired: 'expired-at-gate'}[action]);
}
// Exercise the backend in the prepared player. A marker before a low-resolution
// step or after the output draw would measure a different part of the frame.
{
  const {WebGL2Engine} = await import(pathToFileURL(resolve(preview, 'frameflow/webgl2-backend.js')));
  const calls = [];
  const gl = {createTexture: () => ({})};
  for (const method of ['bindTexture', 'texParameteri', 'texStorage2D', 'texStorage3D', 'disable',
                        'useProgram', 'activeTexture', 'uniform1i', 'uniform2i', 'bindFramebuffer',
                        'framebufferTexture2D', 'drawBuffers', 'viewport']) gl[method] = () => {};
  const ops = [{op: 'neg', in: ['A'], out: ['delta_lr']}];
  const model = {data: {meta: {task: 'sr'}, graph: {ops}, shapes: new Map()}};
  const engine = {gl, programs: {renderSr: {u() {}}}};
  const session = WebGL2Engine.prototype.createSession.call(engine, model, {width: 16, height: 8});
  session._ingestInput = () => calls.push('input');
  session._execStep = step => calls.push(step.op);
  session._drawQuad = () => calls.push('reconstruct');
  session.upscale(0, 0);
  session.upscale(0, 0, () => calls.push('progress'));
  assert.deepEqual(calls, ['input', 'neg', 'reconstruct', 'input', 'neg', 'progress', 'reconstruct']);
}
console.log('Passed offscreen timing, age, slot ownership, predecessor and reconstruction fences, and cancellation.');
