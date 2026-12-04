import assert from 'node:assert/strict';
import {Raw512Recovery} from './raw-512-recovery.js';

const core = (time, overrides = {}) => ({
  emulating: true, sampleAgeMs: 0, emulatedUs: time * 1000,
  flips: Math.floor(time / 33), ...overrides
});
const input = (time, overrides = {}) => ({source: time, outstanding: 0, core: core(time), ...overrides});
let count = 0;
function test(name, run) { run(); count++; console.log('PASS ' + name); }

function drive({releaseAt = 0, oldBusyUntil = 0, duration = 1600, options, clockAt,
                sourceAt, screenAt, latencyAt} = {}) {
  const events = [], recovery = new Raw512Recovery(0, events, options);
  const rows = [], decisions = [];
  let pending = null, highestInFlight = 0;
  for (let at = 0; at <= duration; at += 33) {
    if (pending && pending.finish <= at) {
      pending.row.ready = pending.finish;
      pending = null;
    }
    const outstanding = Number(at < oldBusyUntil) + Number(!!pending);
    highestInFlight = Math.max(highestInFlight, outstanding);
    const source = sourceAt ? sourceAt(at) : at;
    const action = recovery.step(at, input(at, {source, outstanding,
      core: clockAt ? clockAt(at) : core(at), screenOnly: !!screenAt?.(at)}));
    decisions.push({at, action});
    if (action === 'probe') {
      assert.equal(pending, null, 'a hidden probe cannot overlap another');
      assert.ok(at >= oldBusyUntil, 'old GPU work must retire first');
      const row = {source, queued: at + 0.5, width: 512};
      assert.equal(recovery.submitted(row), true);
      assert.equal(row.hidden, true);
      const latency = latencyAt ? latencyAt(at) : at < releaseAt ? 200 : 20;
      pending = {row, finish: at + latency};
      rows.push(row);
    }
    if (action === 'resume' || action === 'bypass') break;
  }
  return {recovery, events, rows, decisions, highestInFlight};
}

test('raw is yielded before two distinct fresh hidden frames restore enhancement', () => {
  const r = drive();
  assert.equal(r.decisions[0].action, 'raw');
  assert.equal(r.recovery.status, 'resumed');
  assert.equal(r.rows.length, 2);
  const decision = r.events.find(event => event.type === 'resume');
  assert.ok(decision.pair[1].source > decision.pair[0].source);
  assert.ok(decision.pair.every(row => row.ready <= decision.at && row.hidden));
  const snapshot = JSON.stringify(decision);
  r.rows[1].ready += 1000;
  assert.equal(JSON.stringify(decision), snapshot, 'decision evidence cannot change after a later poll');
});

test('old 640 work drains before a single 512 probe enters the queue', () => {
  const r = drive({oldBusyUntil: 313});
  assert.equal(r.recovery.status, 'resumed');
  assert.ok(r.events.find(event => event.type === 'probe').at > 313);
  assert.ok(r.highestInFlight <= 1);
});

test('late relief remains recoverable without reading the injected phase', () => {
  for (const releaseAt of [300, 535, 645, 690]) {
    const r = drive({releaseAt, oldBusyUntil: 220});
    assert.equal(r.recovery.status, 'resumed', 'release at ' + releaseAt);
    const resume = r.events.find(event => event.type === 'resume');
    assert.ok(resume.pair.every(row => row.source >= releaseAt));
    assert.ok(resume.at < 1500);
  }
});

test('sustained overload uses increasing quiet intervals and ends at the deadline', () => {
  const r = drive({releaseAt: Infinity});
  assert.equal(r.recovery.status, 'bypassed');
  assert.equal(r.events.at(-1).reason, 'deadline');
  assert.ok(r.rows.length <= 6);
  const slow = r.events.filter(event => event.type === 'observed');
  assert.equal(slow[0].nextProbeAt - slow[0].at, 200);
  assert.equal(slow[1].nextProbeAt - slow[1].at, 400);
  for (const event of slow) {
    const next = r.events.find(next => next.type === 'probe' && next.at > event.at);
    if (next) assert.ok(next.at >= event.nextProbeAt);
  }
});

test('probe quota lets the final in-flight evidence finish but never exceeds the limit', () => {
  const fail = drive({releaseAt: Infinity, options: {maxProbes: 2}});
  assert.equal(fail.recovery.status, 'bypassed');
  assert.equal(fail.rows.length, 2);
  assert.equal(fail.events.at(-1).reason, 'probe-limit');
  assert.equal(fail.events.filter(event => event.type === 'observed').length, 2);
  const recover = drive({options: {maxProbes: 2}});
  assert.equal(recover.recovery.status, 'resumed');
  assert.equal(recover.rows.length, 2);
});

test('stale, stalled, slow and repeated core clocks cannot certify recovery', () => {
  for (const clockAt of [
    at => core(at, {sampleAgeMs: 250}),
    at => core(at, {emulating: false}),
    at => core(0),
    at => core(at, {emulatedUs: at * 500}),
    at => core(at, {flips: 0})
  ]) {
    const r = drive({clockAt});
    assert.equal(r.recovery.status, 'bypassed');
    assert.equal(r.rows.length, 0);
  }
});

test('screen redraws and duplicate inputs do not manufacture two game frames', () => {
  const screens = drive({screenAt: () => true});
  assert.equal(screens.recovery.status, 'bypassed');
  assert.equal(screens.rows.length, 0);
  const duplicate = drive({sourceAt: () => 0});
  assert.equal(duplicate.recovery.status, 'bypassed');
  assert.equal(duplicate.rows.length, 0);
});

test('old quick frames cannot hide a new unfinished probe or become a fresh tail', () => {
  const events = [], r = new Raw512Recovery(0, events);
  assert.equal(r.step(0, input(0)), 'raw');
  assert.equal(r.step(33, input(33)), 'probe');
  const first = {source: 33, queued: 34, ready: 50, width: 512};
  assert.ok(r.submitted(first));
  assert.equal(r.step(66, input(66)), 'probe');
  const second = {source: 66, queued: 67, width: 512};
  assert.ok(r.submitted(second));
  assert.equal(r.step(99, input(99, {outstanding: 1})), 'raw');
  second.ready = 85;
  assert.equal(r.step(300, input(300)), 'probe', 'the old pair is now stale');
  assert.equal(events.some(event => event.type === 'resume'), false);
});

test('a newly stale clock or screen-only callback cannot approve an otherwise fast pair', () => {
  for (const override of [
    {core: core(99, {sampleAgeMs: 250})}, {screenOnly: true},
    {core: core(66)}, {source: 66}
  ]) {
    const events = [], r = new Raw512Recovery(0, events);
    r.step(0, input(0));
    assert.equal(r.step(33, input(33)), 'probe');
    r.submitted({source: 33, queued: 34, ready: 50, width: 512});
    assert.equal(r.step(66, input(66)), 'probe');
    r.submitted({source: 66, queued: 67, ready: 85, width: 512});
    assert.equal(r.step(99, input(99, override)), 'raw');
    assert.equal(events.some(event => event.type === 'resume'), false);
  }
});

test('malformed completion is rejected without converting it to successful evidence', () => {
  for (const ready of [NaN, Infinity, 20]) {
    const r = new Raw512Recovery(0, []);
    r.step(0, input(0));
    r.step(33, input(33));
    r.submitted({source: 33, queued: 34, ready, width: 512});
    assert.equal(r.step(66, input(66)), 'bypass');
    assert.equal(r.status, 'bypassed');
  }
});

test('reset and probe errors are terminal and late completions cannot resurrect them', () => {
  for (const terminate of [
    r => r.cancel(40, 'visibility'),
    r => r.fail(40, 'render-failed')
  ]) {
    const r = new Raw512Recovery(0, []);
    r.step(0, input(0));
    assert.equal(r.step(33, input(33)), 'probe');
    const row = {source: 33, queued: 34, width: 512};
    r.submitted(row);
    terminate(r);
    row.ready = 50;
    assert.equal(r.step(66, input(66)), 'bypass');
  }
  const r = drive().recovery;
  r.cancel(200, 'guard-reset');
  assert.equal(r.status, 'resumed');
});

test('prepared, wrong-width and mismatched-source rows are rejected', () => {
  for (const change of [{prepared: true}, {width: 640}, {source: 1}, {queued: 32}]) {
    const r = new Raw512Recovery(0, []);
    r.step(0, input(0));
    assert.equal(r.step(33, input(33)), 'probe');
    assert.equal(r.submitted({source: 33, queued: 34, width: 512, ...change}), false);
    assert.equal(r.status, 'bypassed');
  }
});

test('unobserved future completion cannot satisfy recovery at the hard deadline', () => {
  const r = new Raw512Recovery(0, []);
  r.step(0, input(0));
  assert.equal(r.step(33, input(33)), 'probe');
  r.submitted({source: 33, queued: 34, ready: 5000, width: 512});
  assert.equal(r.step(66, input(66, {outstanding: 1})), 'raw');
  assert.equal(r.step(1500, input(1500, {outstanding: 1})), 'bypass');
});

console.log('Passed ' + count + ' raw recovery scenarios.');
