// Exercise the real experiment renderer and stamp against a stateful GL model.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const sourceRoot = process.argv[2] ? resolve(process.argv[2]) : dirname(fileURLToPath(import.meta.url));
const sharedSource = readFileSync(join(sourceRoot, 'shared.js'), 'utf8')
  .replace(/^import .*;\n/gm, '').replace('export async function', 'async function');
const stampSource = readFileSync(join(sourceRoot, 'frame-number.js'), 'utf8')
  .replace('export function', 'function');

async function fixture() {
  const constants = [
    'BLEND', 'DEPTH_TEST', 'STENCIL_TEST', 'SCISSOR_TEST', 'CULL_FACE', 'RASTERIZER_DISCARD',
    'SAMPLE_COVERAGE', 'SAMPLE_ALPHA_TO_COVERAGE', 'ACTIVE_TEXTURE', 'CURRENT_PROGRAM',
    'VERTEX_ARRAY_BINDING', 'DRAW_FRAMEBUFFER_BINDING', 'READ_FRAMEBUFFER_BINDING',
    'VIEWPORT', 'COLOR_WRITEMASK', 'UNIFORM_BUFFER_BINDING', 'UNIFORM_BUFFER_START',
    'UNIFORM_BUFFER_SIZE', 'TEXTURE_BINDING_2D', 'TEXTURE_BINDING_2D_ARRAY', 'SAMPLER_BINDING',
    'TEXTURE_2D', 'TEXTURE_2D_ARRAY', 'UNIFORM_BUFFER', 'FRAMEBUFFER', 'READ_FRAMEBUFFER',
    'DRAW_FRAMEBUFFER', 'RGBA8', 'COLOR_ATTACHMENT0', 'FRAMEBUFFER_COMPLETE', 'COLOR_BUFFER_BIT',
    'LINEAR', 'TRIANGLES', 'TRIANGLE_STRIP', 'VERTEX_SHADER', 'FRAGMENT_SHADER', 'COMPILE_STATUS',
    'LINK_STATUS', 'RGBA', 'UNSIGNED_BYTE'
  ];
  const gl = Object.fromEntries(constants.map((name, i) => [name, i + 1]));
  gl.TEXTURE0 = 1000;
  let next = 1;
  const object = kind => ({kind, id: next++});
  const nativeProgram = object('core-program');
  const state = {read: null, draw: null, active: gl.TEXTURE0, program: nativeProgram,
    vao: null, ubo: null, indexed: null, viewport: [0, 0, 960, 544],
    color: [true, true, true, true], caps: new Set(), textures: new Map(), samplers: new Map()};
  const attachments = new Map();
  const contents = new Map([[null, 'core-original-frame']]);
  const writes = [], calls = [], uniforms = new Map();
  let fault = null;
  const target = fbo => fbo === null ? null : attachments.get(fbo);
  const textureKey = binding => state.active + ':' + binding;
  function write(value) {
    const where = target(state.draw);
    assert.notEqual(where, undefined, 'Drawing requires an attached target');
    contents.set(where, value);
    writes.push({fbo: state.draw, value});
  }
  function get(p) {
    if (p === gl.ACTIVE_TEXTURE) return state.active;
    if (p === gl.CURRENT_PROGRAM) return state.program;
    if (p === gl.VERTEX_ARRAY_BINDING) return state.vao;
    if (p === gl.DRAW_FRAMEBUFFER_BINDING) return state.draw;
    if (p === gl.READ_FRAMEBUFFER_BINDING) return state.read;
    if (p === gl.VIEWPORT) return [...state.viewport];
    if (p === gl.COLOR_WRITEMASK) return [...state.color];
    if (p === gl.UNIFORM_BUFFER_BINDING) return state.ubo;
    if (p === gl.TEXTURE_BINDING_2D) return state.textures.get(textureKey(gl.TEXTURE_2D)) ?? null;
    if (p === gl.TEXTURE_BINDING_2D_ARRAY) return state.textures.get(textureKey(gl.TEXTURE_2D_ARRAY)) ?? null;
    if (p === gl.SAMPLER_BINDING) return state.samplers.get(state.active) ?? null;
    throw Error('Unexpected GL query ' + p);
  }
  Object.assign(gl, {
    drawingBufferWidth: 960, drawingBufferHeight: 544,
    getContextAttributes: () => ({alpha: false, antialias: false}),
    getParameter: get,
    getIndexedParameter: p => p === gl.UNIFORM_BUFFER_START || p === gl.UNIFORM_BUFFER_SIZE ? 0 : state.indexed,
    isEnabled: p => state.caps.has(p),
    enable: p => state.caps.add(p), disable: p => state.caps.delete(p),
    activeTexture: p => {state.active = p;},
    bindTexture: (kind, value) => {state.textures.set(textureKey(kind), value);},
    bindSampler: (slot, value) => {state.samplers.set(gl.TEXTURE0 + slot, value);},
    useProgram: p => {state.program = p;},
    bindVertexArray: p => {state.vao = p;},
    bindBufferBase: (_, slot, p) => {assert.equal(slot, 0); state.ubo = state.indexed = p;},
    bindBufferRange: (_, slot, p) => {assert.equal(slot, 0); state.indexed = p;},
    bindBuffer: (_, p) => {state.ubo = p;},
    bindFramebuffer(kind, value) {
      if (kind === gl.READ_FRAMEBUFFER || kind === gl.FRAMEBUFFER) state.read = value;
      if (kind === gl.DRAW_FRAMEBUFFER || kind === gl.FRAMEBUFFER) state.draw = value;
    },
    viewport: (...values) => {state.viewport = values;},
    colorMask: (...values) => {state.color = values;},
    createFramebuffer: () => object('fbo'), createTexture: () => object('texture'),
    framebufferTexture2D: (_, __, ___, tex) => {attachments.set(state.draw, tex);},
    checkFramebufferStatus: () => gl.FRAMEBUFFER_COMPLETE,
    texStorage2D() {}, deleteFramebuffer() {}, deleteTexture() {}, finish() {},
    blitFramebuffer() {
      calls.push('copy-input');
      assert.equal(state.read, null, 'Probe captures the current core image');
      assert.notEqual(state.draw, null, 'Input copy must target an offscreen framebuffer');
      write('input:' + contents.get(target(state.read)));
      if (fault === 'copy') throw Error('copy fault');
    },
    readPixels() {throw Error('A hidden probe must not synchronously read pixels');},
    createProgram: () => object('stamp-program'), createVertexArray: () => object('stamp-vao'),
    createShader: () => object('shader'), shaderSource() {}, compileShader() {},
    getShaderParameter: () => true, attachShader() {}, deleteShader() {}, linkProgram() {},
    getProgramParameter: () => true, getUniformLocation: (_, name) => name,
    uniform1i: (name, value) => {uniforms.set(name, value);},
    drawArrays() {
      calls.push('stamp');
      write(contents.get(target(state.draw)) + ':stamp:' + uniforms.get('frameId'));
      if (fault === 'stamp') throw Error('stamp fault');
    },
    deleteProgram() {}, deleteVertexArray() {}
  });
  const input = object('input'), output = object('output');
  const internalFbo = gl.createFramebuffer();
  attachments.set(internalFbo, output);
  const kernelProgram = object('kernel-program'), kernelVao = object('kernel-vao'), kernelUbo = object('kernel-ubo');
  function dirtyKernelState() {
    for (let slot = 0; slot < 4; slot++) {
      gl.activeTexture(gl.TEXTURE0 + slot);
      gl.bindTexture(gl.TEXTURE_2D, input);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, output);
    }
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, kernelUbo);
    gl.useProgram(kernelProgram);
    gl.bindVertexArray(kernelVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, internalFbo);
    gl.viewport(0, 0, 512, 290);
  }
  const session = {
    width: 512, outW: 1024, outH: 580, plan: {pairSteps: []},
    inputTexture: () => input, outputTexture: () => output, destroy() {},
    upscale() {
      calls.push('upscale-offscreen');
      dirtyKernelState();
      write('enhanced:' + contents.get(input));
      if (fault === 'upscale') throw Error('upscale fault');
    },
    present(frame) {
      calls.push('present');
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      write(contents.get(frame.source === 0 ? input : output));
    },
    upscaleToCanvas() {
      calls.push('upscale-canvas');
      this.upscale();
      this.present({output: 0});
    }
  };
  const engine = {loadModel: () => ({}), createSession: () => session, destroy() {}};
  let tick = 100;
  const context = vm.createContext({
    performance: {now: () => ++tick},
    Uint8Array,
    loadModelFromUrl: async loader => loader.loadModel(),
    WebGL2Engine: {create: async () => engine}
  });
  vm.runInContext(stampSource + '\n' + sharedSource, context);
  const canvas = {width: 960, height: 544, getContext: () => gl};
  gl.canvas = canvas;
  const open = vm.runInContext('openSharedPrototype', context);
  const pipe = await open(canvas, 512, 290, true);
  pipe.prepareFrameNumbers();
  writes.length = calls.length = 0;
  const scope = {gl, program: nativeProgram};
  function restored() {
    assert.equal(state.read, null);
    assert.equal(state.draw, null);
    assert.equal(state.active, gl.TEXTURE0);
    assert.equal(state.program, nativeProgram);
    assert.equal(state.vao, null);
    assert.equal(state.ubo, null);
    assert.equal(state.indexed, null);
    assert.deepEqual(state.viewport, [0, 0, 960, 544]);
    assert.deepEqual(state.color, [true, true, true, true]);
    assert.equal(state.caps.size, 0);
    for (let slot = 0; slot < 4; slot++) {
      assert.equal(state.textures.get((gl.TEXTURE0 + slot) + ':' + gl.TEXTURE_2D) ?? null, null);
      assert.equal(state.textures.get((gl.TEXTURE0 + slot) + ':' + gl.TEXTURE_2D_ARRAY) ?? null, null);
    }
  }
  return {pipe, gl, scope, writes, calls, contents, output, restored, setFault: f => {fault = f;}};
}

let cases = 0;
for (const frameId of [undefined, 17]) {
  const f = await fixture();
  assert.equal(f.pipe.render({nativeScope: f.scope, fromScreen: true, present: false,
    frameId, extra: 2}), true);
  assert.equal(f.contents.get(null), 'core-original-frame');
  assert.equal(f.writes.filter(w => w.fbo === null).length, 0);
  assert.equal(f.calls.filter(c => c === 'upscale-offscreen').length, 3);
  assert.equal(f.calls.filter(c => c === 'copy-input').length, 1);
  assert.ok(f.contents.get(f.output).startsWith('enhanced:input:core-original-frame'));
  assert.equal(f.calls.includes('stamp'), frameId !== undefined);
  assert.equal(f.calls.includes('present'), false);
  assert.equal(f.calls.includes('upscale-canvas'), false);
  f.restored();
  cases++;
}
for (const kind of ['copy', 'upscale', 'stamp']) {
  const f = await fixture();
  f.setFault(kind);
  assert.throws(() => f.pipe.render({nativeScope: f.scope, fromScreen: true, present: false,
    frameId: 18}), new RegExp(kind + ' fault'));
  assert.equal(f.contents.get(null), 'core-original-frame');
  assert.equal(f.writes.filter(w => w.fbo === null).length, 0);
  f.restored();
  cases++;
}
for (const frameId of [undefined, 19]) {
  const f = await fixture();
  assert.equal(f.pipe.render({nativeScope: f.scope, fromScreen: true, frameId}), true);
  assert.ok(f.contents.get(null).startsWith('enhanced:input:core-original-frame'));
  assert.equal(f.writes.filter(w => w.fbo === null).length, 1);
  assert.equal(f.calls.includes('upscale-canvas'), frameId === undefined);
  f.restored();
  cases++;
}
for (const bad of [{nativeScope: null}, {fromScreen: false}, {raw: true}, {verify: true},
                   {prepared: {}}, {verifyPrepared: true}, {nativeScope: {gl: {}, program: {}}}]) {
  const f = await fixture();
  assert.throws(() => f.pipe.render({nativeScope: f.scope, fromScreen: true, present: false, ...bad}),
    /Hidden recovery probes|different game context/);
  assert.equal(f.writes.length, 0);
  f.restored();
  cases++;
}
{
  const f = await fixture();
  f.gl.drawingBufferWidth = 1200;
  assert.equal(f.pipe.render({nativeScope: f.scope, fromScreen: true, present: false}), false);
  assert.equal(f.writes.length, 0);
  cases++;
}
console.log('Passed ' + cases + ' raw-render cases: no default-framebuffer writes or readback, offscreen stamps, normal presentation, parameter checks, and state restoration after failures.');
