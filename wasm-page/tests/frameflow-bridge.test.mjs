// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const source = await readFile(new URL('../public/frameflow-bridge.js', import.meta.url), 'utf8');

function player(screenOnly = false, readback = null, directDisplay = false) {
  let now = 0, busy = false, captures = 0, released = 0, hiddenGame = false;
  const timers = new Map();
  const uploads = [], enhanced = [];
  let timerId = 0;
  const game = Object.assign(new EventTarget(), { id: 'canvas', width: readback ? 1280 : 480, height: readback ? 720 : 272, classList: {
    toggle(_, value) { hiddenGame = value; },
  } });
  const overlay = { hidden: true };
  const elements = { canvas: game, frameflowCanvas: overlay, iRenderer: { textContent: 'Intel' } };
  const baseGl = readback || class {
    FRAMEBUFFER = 1;
    bindFramebuffer() {}
    getParameter() { return 'Intel'; }
  };
  class GameGl extends baseGl {
    canvas = game;
    drawArrays() {}
    getExtension() { return null; }
  }
  const gl = { TIMEOUT_EXPIRED: 0, ALREADY_SIGNALED: 1, CONDITION_SATISFIED: 2, WAIT_FAILED: 3,
    clientWaitSync: () => busy ? 0 : 1, fenceSync: () => ({}), deleteSync() {}, flush() {} };
  const engine = {
    gl, info: () => ({ precision: 'f16' }),
    createSession(_, size) {
      const slots = [];
      const session = { ...size, pushFrame(slot, source) {
        slots[slot] = ++captures;
        uploads.push([slot, captures]);
        if (readback && source === game) now += 10;
      }, upscale(slot) { enhanced.push([slot, slots[slot]]); }, present() {}, destroy() { released++; } };
      if (directDisplay) {
        session.upscaleToCanvas = session.upscale;
        session.upscale = session.present = () => assert.fail('Unexpected separate display pass');
      }
      return session;
    },
  };
  const document = new EventTarget();
  document.getElementById = id => elements[id];
  const context = { document, URLSearchParams, location: { search: '' }, WebGL2RenderingContext: GameGl,
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    readPpssppCorePerformance: () => ({ emulating: true, sampleAgeMs: 0, emulatedUs: now * 1000, flips: Math.floor(now / 50) }),
    queueMicrotask, performance: { now: () => now }, runtime: {
      createFrameFlow: async () => engine, loadModelFromUrl: async () => ({}),
    } };
  runInNewContext(source.replace("import('./frameflow/index.js')", 'globalThis.runtime'), context);
  const gameGl = new GameGl();
  game.getContext = () => gameGl;
  return {
    bridge: context.PpssppFrameFlow, overlay, document, gameGl, overlayGl: gl,
    timers, uploads, enhanced,
    setCoreSample(read) { context.readPpssppCorePerformance = read; },
    runNextTimer() {
      const [id, { fn, ms }] = timers.entries().next().value;
      timers.delete(id);
      now += ms;
      fn();
    },
    setBusy(value) { busy = value; },
    counts() { return { captures, released, hiddenGame }; },
    async draw(count, dt = 35, afterDraw) {
      for (let i = 0; i < count; i++) {
        now += dt;
        if (!screenOnly) {
          gameGl.bindFramebuffer(1, {});
          gameGl.drawArrays();
        }
        gameGl.bindFramebuffer(1, null);
        gameGl.drawArrays();
        afterDraw?.(gameGl);
        await Promise.resolve();
      }
    },
  };
}

test('WebGL2 submits exactly one direct SR display per accepted frame', async () => {
  const p = player(false, null, true);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(3);
  assert.deepEqual(p.enhanced, [[0, 1], [0, 2], [0, 3]]);
  assert.equal(p.bridge.getStats().totalPresented, p.enhanced.length);
  assert.equal(p.bridge.getStats().srError, null);
});

test('sustained backpressure restores the native canvas and latches until the SR selection changes', async () => {
  const p = player();
  await p.bridge.setSrPreset('sr-lite');
  assert.ok(p.overlay.hidden);
  await p.draw(1);
  assert.equal(p.overlay.hidden, false);
  p.setBusy(true);
  await p.draw(21);
  assert.equal(p.bridge.getStats().srBypassed, false);
  await p.draw(20);
  const stats = p.bridge.getStats();
  assert.ok(stats.srBypassed);
  const window = stats.srGuardWindow;
  assert.equal(window.outputs, 0);
  assert.equal(window.frames, 20);
  assert.equal(window.emulatedMs, window.elapsedMs);
  assert.equal(window.outputSlow, true);
  assert.equal(window.clockSlow, false);
  assert.equal(window.consecutiveSlow, 2);
  assert.ok(Object.isFrozen(window));
  assert.equal(stats.srActive, false);
  assert.equal(stats.totalSources, stats.totalPresented + stats.totalDropped);
  assert.ok(p.overlay.hidden);
  assert.deepEqual(p.counts(), { captures: 1, released: 1, hiddenGame: false });
  await p.bridge.setSrPreset('sr-lite'); // The settings panel reapplies saved values.
  await p.draw(50);
  assert.equal(p.bridge.getStats().totalSources, stats.totalSources);
  assert.equal(p.bridge.getStats().srGuardWindow, window);
  await p.bridge.setSrPreset('off');
  assert.equal(p.bridge.getStats().srGuardWindow, null);
  await p.bridge.setSrPreset('sr-lite');
  p.setBusy(false);
  await p.draw(2);
  assert.equal(p.overlay.hidden, false);
  assert.equal(p.counts().captures, 3);
});

test('a native 20 FPS game, an isolated slow window and a background interval keep SR available', async () => {
  const p = player();
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(57, 50);
  p.setBusy(true);
  await p.draw(14, 50);
  p.setBusy(false);
  await p.draw(40, 50);
  p.setBusy(true);
  await p.draw(15, 50);
  p.document.hidden = true;
  p.document.dispatchEvent(new Event('visibilitychange'));
  await p.draw(30, 50);
  p.document.hidden = false;
  p.document.dispatchEvent(new Event('visibilitychange'));
  p.setBusy(false);
  await p.draw(40, 50);
  assert.equal(p.bridge.getStats().srBypassed, false);
  assert.equal(p.overlay.hidden, false);
});

test('guard reports a slow emulation clock independently of the submitted frame count', async () => {
  const p = player();
  let emulatedUs = 0;
  p.setCoreSample(() => ({ emulating: true, sampleAgeMs: 0, emulatedUs }));
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(42, 35, () => { emulatedUs += 17500; });
  const { srBypassed, srGuardWindow } = p.bridge.getStats();
  assert.ok(srBypassed);
  assert.equal(srGuardWindow.frames, srGuardWindow.outputs);
  assert.equal(srGuardWindow.emulatedMs, srGuardWindow.elapsedMs / 2);
  assert.equal(srGuardWindow.clockSlow, true);
  assert.equal(srGuardWindow.outputSlow, false);
});

test('screen-only games use core flips as the deadline and still recover from a stuck GPU', async () => {
  const p = player(true);
  await p.bridge.setSrPreset('sr-lite');
  for (let i = 0; i < 70; i++) {
    p.setBusy(true);
    await p.draw(2, 16);
    p.setBusy(false);
    await p.draw(1, 16);
  }
  assert.equal(p.bridge.getStats().srBypassed, false);
  p.setBusy(true);
  await p.draw(150, 16);
  assert.ok(p.bridge.getStats().srBypassed);
  assert.ok(p.overlay.hidden);
});

class CaptureGl {
  FRAMEBUFFER = 1;
  READ_FRAMEBUFFER = 2;
  DRAW_FRAMEBUFFER = 3;
  READ_FRAMEBUFFER_BINDING = 4;
  DRAW_FRAMEBUFFER_BINDING = 5;
  RENDERBUFFER_BINDING = 6;
  PIXEL_PACK_BUFFER_BINDING = 7;
  READ_BUFFER = 8;
  BACK = 9;
  PACK_ROW_LENGTH = 10;
  FRAMEBUFFER_COMPLETE = 11;
  ALREADY_SIGNALED = 12;
  TIMEOUT_EXPIRED = 13;
  WAIT_FAILED = 14;
  drawingBufferWidth = 1280;
  drawingBufferHeight = 720;
  state = new Map([[6, 'game color'], [7, 'game pack'], [8, 9]]);
  scissor = true;
  signaled = false;
  reads = 0;
  allocated = 0;
  bufferFrames = new Map();
  copiedFrames = [];
  backQueries = 0;
  signaledThrough = 0;
  copies = 0;
  deleted = [];
  getContextAttributes() { return { alpha: false, antialias: false }; }
  getParameter(key) {
    if (key === this.READ_BUFFER) this.backQueries++;
    return this.state.get(key) ?? 0;
  }
  readBuffer(value) { this.state.set(this.READ_BUFFER, value); }
  isEnabled() { return this.scissor; }
  enable() { this.scissor = true; }
  disable() { this.scissor = false; }
  createFramebuffer() { return 'capture fb'; }
  createRenderbuffer() { return 'capture color'; }
  createBuffer() { return 'capture pack ' + ++this.allocated; }
  bindFramebuffer(target, value) {
    if (target !== this.DRAW_FRAMEBUFFER) this.state.set(this.READ_FRAMEBUFFER_BINDING, value);
    if (target !== this.READ_FRAMEBUFFER) this.state.set(this.DRAW_FRAMEBUFFER_BINDING, value);
  }
  bindBuffer(_, value) { this.state.set(this.PIXEL_PACK_BUFFER_BINDING, value); }
  bindRenderbuffer(_, value) { this.state.set(this.RENDERBUFFER_BINDING, value); }
  renderbufferStorage() {}
  framebufferRenderbuffer() {}
  checkFramebufferStatus() { return this.FRAMEBUFFER_COMPLETE; }
  bufferData(_, size) { this.bytes = size; }
  getBufferParameter() { return this.bytes; }
  blitFramebuffer(...rect) {
    assert.deepEqual(rect.slice(0, 8), [0, 0, 1280, 720, 0, 360, 640, 0]);
    assert.equal(this.state.get(this.READ_FRAMEBUFFER_BINDING), null);
    assert.equal(this.state.get(this.DRAW_FRAMEBUFFER_BINDING), 'capture fb');
    assert.equal(this.scissor, false);
  }
  readPixels() { this.bufferFrames.set(this.state.get(this.PIXEL_PACK_BUFFER_BINDING), ++this.reads); }
  fenceSync() { return { frame: this.reads }; }
  flush() {}
  clientWaitSync(fence, flags, timeout) {
    assert.deepEqual([flags, timeout], [0, 0]);
    return this.signaled || fence.frame <= this.signaledThrough ? this.ALREADY_SIGNALED : this.TIMEOUT_EXPIRED;
  }
  getBufferSubData(_, offset, pixels) {
    const source = this.state.get(this.PIXEL_PACK_BUFFER_BINDING);
    assert.match(source, /^capture pack [12]$/);
    const frame = this.bufferFrames.get(source);
    assert.ok(this.signaled || frame <= this.signaledThrough);
    this.copiedFrames.push(frame);
    assert.equal(offset, 0);
    assert.equal(pixels.byteLength, 640 * 360 * 4);
    this.copies++;
  }
  deleteSync() {}
  deleteFramebuffer(x) { this.deleted.push(x); }
  deleteRenderbuffer(x) { this.deleted.push(x); }
  deleteBuffer(x) { this.deleted.push(x); }
}

test('scaled SR reads preserve independent game bindings and never consume an unfinished frame', async () => {
  const p = player(false, CaptureGl);
  await p.bridge.setSrPreset('sr-lite');
  const g = p.gameGl;
  const draw = () => p.draw(1, 35, () => {
    g.bindFramebuffer(g.READ_FRAMEBUFFER, 'game read');
    g.bindFramebuffer(g.DRAW_FRAMEBUFFER, 'game draw');
  });
  await draw(); await draw();
  assert.equal(p.bridge.getStats().srCapturePath, 'canvas'); // The direct uploads meet every deadline.
  p.setBusy(true);
  await draw();
  p.setBusy(false);
  await draw(); await draw(); await draw();
  assert.equal(p.bridge.getStats().srCapturePath, 'pixel-pack');
  assert.equal(g.reads, 2);
  assert.equal(g.copies, 0);
  g.signaled = true;
  await draw();
  assert.equal(g.copies, 1);
  assert.equal(g.reads, 3);
  assert.deepEqual([g.getParameter(g.READ_FRAMEBUFFER_BINDING), g.getParameter(g.DRAW_FRAMEBUFFER_BINDING),
    g.getParameter(g.RENDERBUFFER_BINDING), g.getParameter(g.PIXEL_PACK_BUFFER_BINDING), g.scissor],
    ['game read', 'game draw', 'game color', 'game pack', true]);
  // A hidden tab cancels the queued snapshot. Nondefault pack layout on resume
  // selects the DOM upload before the next read.
  p.document.hidden = true;
  p.document.dispatchEvent(new Event('visibilitychange'));
  g.state.set(g.PACK_ROW_LENGTH, 70);
  p.document.hidden = false;
  await draw(); await draw();
  assert.equal(g.copies, 1);
  assert.equal(g.reads, 3);
  assert.equal(p.bridge.getStats().srCapturePath, 'canvas');
  assert.deepEqual(g.deleted.sort(), ['capture color', 'capture fb', 'capture pack 1', 'capture pack 2']);
  assert.equal(g.getParameter(g.PACK_ROW_LENGTH), 70);
  assert.equal(p.counts().captures, 6);
});

test('a stalled capture fence is discarded on overload and releases all capture resources', async () => {
  const p = player(false, CaptureGl);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(1); p.setBusy(true); await p.draw(1); p.setBusy(false);
  await p.draw(48);
  assert.ok(p.bridge.getStats().srBypassed);
  assert.equal(p.overlay.hidden, true);
  assert.equal(p.gameGl.copies, 0);
  assert.equal(p.gameGl.reads, 2); // A hung driver cannot receive a third read.
  assert.equal(p.bridge.getStats().srGuardWindow.pendingReads, 2);
  assert.ok(p.bridge.getStats().srGuardWindow.fullReadQueueSkips > 0);
  assert.equal(p.gameGl.deleted.length, 4);
  const stats = p.bridge.getStats();
  assert.equal(stats.totalSources, stats.totalPresented + stats.totalDropped);
});

test('a ready SR capture reaches the overlay between game frames and a stalled read stops scheduling probes', async () => {
  const p = player(false, CaptureGl);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(1);
  p.setBusy(true); await p.draw(1); p.setBusy(false);
  await p.draw(2);
  assert.equal(p.timers.size, 1);
  const before = p.bridge.getStats();
  p.gameGl.signaled = true;
  p.runNextTimer();
  assert.equal(p.bridge.getStats().totalPresented, before.totalPresented + 1);
  assert.equal(p.bridge.getStats().totalSources, before.totalSources);
  assert.equal(p.timers.size, 0);

  p.gameGl.signaled = false;
  await p.draw(1);
  for (let i = 0; i < 10; i++) p.runNextTimer();
  assert.equal(p.timers.size, 0);
  assert.equal(p.gameGl.reads, 2);
  p.gameGl.signaled = true;
  await p.draw(1);
  assert.equal(p.gameGl.copies, 2);
  assert.equal(p.timers.size, 1);
  p.document.hidden = true;
  p.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(p.timers.size, 0);
});

test('busy SR defers the next copy until the prepared input draws and discards expired inputs', async () => {
  const p = player(false, CaptureGl);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(1);
  p.setBusy(true); await p.draw(1); p.setBusy(false);
  await p.draw(2);
  const initial = p.bridge.getStats();
  p.setBusy(true);
  p.gameGl.signaled = true;
  p.runNextTimer();
  await p.draw(1);
  p.runNextTimer();
  // One additional draw can use the ordered overlay, a third must wait.
  assert.equal(p.bridge.getStats().totalPresented, initial.totalPresented + 1);
  const prepared = p.uploads.at(-1);
  const copies = p.gameGl.copies;
  await p.draw(1);
  p.runNextTimer();
  assert.equal(p.bridge.getStats().totalPresented, initial.totalPresented + 1);
  assert.equal(p.bridge.getStats().totalDropped, initial.totalDropped);
  assert.equal(p.gameGl.copies, copies);
  assert.equal(p.uploads.at(-1), prepared);
  p.setBusy(false);
  p.runNextTimer();
  assert.deepEqual(p.enhanced.at(-1), prepared);
  p.runNextTimer();
  assert.equal(p.gameGl.copies, copies + 1);
  assert.deepEqual(p.enhanced.at(-1), p.uploads.at(-1));
  assert.equal(p.timers.size, 0);
  p.setBusy(true);
  await p.draw(1);
  p.runNextTimer();
  await p.draw(1);
  p.runNextTimer();
  const lastDraw = p.enhanced.at(-1);
  assert.notDeepEqual(p.uploads.at(-1), lastDraw);
  p.setBusy(false);
  await p.draw(1, 140);
  assert.deepEqual(p.enhanced.at(-1), lastDraw);
  p.document.dispatchEvent(new Event('visibilitychange'));
  const stats = p.bridge.getStats();
  assert.equal(stats.totalSources, stats.totalPresented + stats.totalDropped);
});

test('incomplete capture targets release their allocations and keep rendering directly', async () => {
  class IncompleteGl extends CaptureGl {
    checkFramebufferStatus() { return 0; }
  }
  const p = player(false, IncompleteGl);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(1);
  p.setBusy(true);
  await p.draw(1);
  p.setBusy(false);
  await p.draw(6);
  assert.equal(p.bridge.getStats().srCapturePath, 'canvas');
  assert.equal(p.gameGl.reads, 0);
  assert.deepEqual(p.gameGl.deleted.sort(), ['capture color', 'capture fb']);
  assert.equal(p.gameGl.getParameter(p.gameGl.RENDERBUFFER_BINDING), 'game color');
  assert.equal(p.gameGl.getParameter(p.gameGl.PIXEL_PACK_BUFFER_BINDING), 'game pack');
  assert.equal(p.bridge.getStats().totalPresented, 7);
});

test('two reads copy the oldest ready frame until the newer one can supersede it', async () => {
  const p = player(false, CaptureGl);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(1);
  p.setBusy(true); await p.draw(1); p.setBusy(false);
  await p.draw(3);
  const g = p.gameGl;
  assert.equal(g.reads, 2);
  assert.deepEqual(g.copiedFrames, []);
  g.signaledThrough = 1;
  p.runNextTimer();
  assert.deepEqual(g.copiedFrames, [1]);
  await p.draw(1);
  assert.equal(g.reads, 3);
  const before = p.bridge.getStats();
  g.signaledThrough = 3;
  p.runNextTimer();
  assert.deepEqual(g.copiedFrames, [1, 3]);
  assert.equal(p.bridge.getStats().totalDropped, before.totalDropped + 1);
});

test('default read-buffer selection is reused until the game changes it', async () => {
  const p = player(false, CaptureGl);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(1);
  p.setBusy(true); await p.draw(1); p.setBusy(false);
  p.gameGl.signaled = true;
  await p.draw(6);
  const g = p.gameGl;
  assert.equal(g.backQueries, 1);
  const reads = g.reads;
  g.readBuffer(0); // The game selected NONE for the default framebuffer.
  await p.draw(1);
  assert.equal(g.backQueries, 2);
  assert.equal(g.reads, reads);
  assert.equal(p.bridge.getStats().srCapturePath, 'canvas');
  assert.equal(g.state.get(g.READ_BUFFER), 0);
});

test('one usable pack buffer still captures and releases cleanly', async () => {
  class OneBuffer extends CaptureGl {
    createBuffer() { return this.allocated ? null : super.createBuffer(); }
  }
  const p = player(false, OneBuffer);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(1);
  p.setBusy(true); await p.draw(1); p.setBusy(false);
  await p.draw(4);
  const g = p.gameGl;
  assert.equal(g.reads, 1);
  g.signaled = true;
  p.runNextTimer();
  assert.deepEqual(g.copiedFrames, [1]);
  await p.bridge.setSrPreset('off');
  assert.deepEqual(g.deleted.sort(), ['capture color', 'capture fb', 'capture pack 1']);
});


test('failure to fence an enhanced draw releases both source buffers and preserves the canvas path', async () => {
  const p = player(false, CaptureGl);
  await p.bridge.setSrPreset('sr-lite');
  await p.draw(1);
  p.setBusy(true); await p.draw(1); p.setBusy(false);
  await p.draw(3);
  p.gameGl.signaled = true;
  p.overlayGl.fenceSync = () => null;
  p.runNextTimer();
  assert.equal(p.bridge.getStats().srCapturePath, 'canvas');
  assert.equal(p.gameGl.deleted.length, 4);
  assert.equal(p.timers.size, 0);
  await p.draw(2);
  assert.equal(p.bridge.getStats().srActive, true);
});
