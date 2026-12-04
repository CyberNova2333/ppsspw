// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { WebGL2Engine } from '../public/frameflow/webgl2-backend.js';

function session({ extra = [], channels = 3, skip = 'A', specialized = true } = {}) {
  const ops = [
    { op: 'conv', in: ['A'], out: ['branch'], w: ['weight'] },
    { op: 'add', in: ['branch', skip], out: ['sum'] },
    ...extra,
  ];
  const data = { meta: { task: 'sr' }, graph: { ops }, shapes: new Map([['weight', [channels, 3, 3, 3]]]) };
  const kernel = {};
  const convWeights = new Map([['weight', { kernel, cout: channels, cin: 3 }]]);
  const gl = {
    drawingBufferWidth: 30, drawingBufferHeight: 18,
    createTexture() { return {}; }, bindTexture() {}, texParameteri() {}, texStorage2D() {}, texStorage3D() {},
  };
  const engine = { gl, ownsContext: true, _srKernel: () => specialized ? kernel : null };
  return WebGL2Engine.prototype.createSession.call(engine, { data, convWeights }, { width: 15, height: 9 });
}

test('fused SR writes the sum directly and releases only the private convolution intermediate', () => {
  const s = session();
  const [step] = s.plan.pairSteps;
  assert.equal(s.plan.pairSteps.length, 1);
  assert.equal(step.op, 'conv');
  assert.equal(step.residual.input, 'A');
  assert.deepEqual(step.outIds, ['sum#1']);
  assert.ok(s.tensors.has('sum#1'));
  assert.ok(!s.tensors.has('branch#0'));
});

test('SR keeps both passes when a texture is still observable or the fused kernel is unavailable', () => {
  for (const options of [
    { extra: [{ op: 'neg', in: ['branch'], out: ['later'] }] },
    { extra: [{ op: 'copy', in: ['branch'], out: ['delta_lr'] }] },
    { skip: 'branch' },
    { channels: 4 },
    { specialized: false },
  ]) {
    const s = session(options);
    assert.ok(s.tensors.has('branch#0'));
    assert.equal(s.plan.pairSteps[1].op, 'add');
  }
});

test('direct SR presentation preserves texture output, input slots and the scaled display fallback', () => {
  const s = session();
  const calls = [];
  s._renderSr = (slot, target) => calls.push([slot, target]);
  s.present = frame => calls.push(frame);
  const out = s.addOutput();
  s.upscale(1, out);
  s.upscaleToCanvas(1);
  s.gl.drawingBufferHeight++;
  s.upscaleToCanvas(0);
  s.gl.drawingBufferHeight--;
  s.engine.ownsContext = false;
  s.upscaleToCanvas(1);
  assert.deepEqual(calls, [
    [1, s.outputs[out]], [1, null],
    [0, s.outputs[0]], { output: 0 },
    [1, s.outputs[0]], { output: 0 },
  ]);
});
