// Android acceptance prototype. All foreign GL operations finish synchronously inside a state scope.
import {loadModelFromUrl} from './frameflow/index.js';
import {WebGL2Engine} from './frameflow/webgl2-backend.js';
import {createFrameNumberStamp} from './frame-number.js';

function withGameState(gl, fn, kernels = false) {
  const get = key => gl.getParameter(key);
  const caps = [
    gl.BLEND, gl.DEPTH_TEST, gl.STENCIL_TEST, gl.SCISSOR_TEST, gl.CULL_FACE, gl.RASTERIZER_DISCARD,
    gl.SAMPLE_COVERAGE, gl.SAMPLE_ALPHA_TO_COVERAGE
  ];
  const enabled = caps.map(key => gl.isEnabled(key));
  const active = get(gl.ACTIVE_TEXTURE), program = get(gl.CURRENT_PROGRAM),
        vao = get(gl.VERTEX_ARRAY_BINDING);
  const draw = get(gl.DRAW_FRAMEBUFFER_BINDING), read = get(gl.READ_FRAMEBUFFER_BINDING);
  const viewport = get(gl.VIEWPORT), mask = get(gl.COLOR_WRITEMASK);
  const ubo = kernels && {
    base: get(gl.UNIFORM_BUFFER_BINDING),
    slot: gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, 0),
    start: gl.getIndexedParameter(gl.UNIFORM_BUFFER_START, 0),
    size: gl.getIndexedParameter(gl.UNIFORM_BUFFER_SIZE, 0)
  };
  const units = [];
  for (let i = 0; i < 4; i++) {
    gl.activeTexture(gl.TEXTURE0 + i);
    units.push([get(gl.TEXTURE_BINDING_2D), get(gl.TEXTURE_BINDING_2D_ARRAY), get(gl.SAMPLER_BINDING)]);
    gl.bindSampler(i, null);
  }
  try {
    gl.activeTexture(gl.TEXTURE0);
    caps.forEach(key => gl.disable(key));
    gl.colorMask(true, true, true, true);
    return fn();
  } finally {
    for (let i = 0; i < units.length; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, units[i][0]);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, units[i][1]);
      gl.bindSampler(i, units[i][2]);
    }
    if (ubo) {
      if (ubo.slot && ubo.size > 0)
        gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, ubo.slot, ubo.start, ubo.size);
      else
        gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo.slot);
      gl.bindBuffer(gl.UNIFORM_BUFFER, ubo.base);
    }
    gl.activeTexture(active);
    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
    gl.viewport(...viewport);
    gl.colorMask(...mask);
    caps.forEach((key, i) => enabled[i] && gl.enable(key));
  }
}

// Called synchronously between the core's final render pass and its buffer swap.
// The queue releases the VAO and raster tests at the end of the pass. Texture
// and viewport tracking starts fresh in the next pass. The WebGL core uses no
// sampler objects or indexed uniform buffers. Both framebuffer caches point at
// the default framebuffer. Keep the Emscripten program mirror consistent.
function withPresentState(gl, fn, scope) {
  if (scope.gl !== gl)
    throw Error('The present callback belongs to a different game context');
  try {
    return fn();
  } finally {
    for (let slot = 0; slot < 4; slot++) {
      gl.activeTexture(gl.TEXTURE0 + slot);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    }
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.useProgram(scope.program);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
  }
}

function compare(a, b) {
  let worst = 0, diff = 0, total = 0, hash = 2166136261;
  for (let i = 0; i < a.length; i++) {
    if (i % 4 === 3)
      continue;
    const delta = Math.abs(a[i] - b[i]);
    worst = Math.max(worst, delta);
    diff += delta > 0;
    total += delta;
    hash = Math.imul(hash ^ a[i], 16777619);
  }
  return {max: worst, diff, mean: total / (a.length * .75), hash: hash >>> 0};
}

export async function openSharedPrototype(canvas, width, height, kernels = false) {
  const gl = canvas.getContext('webgl2');
  const attrs = gl?.getContextAttributes();
  if (!attrs || attrs.alpha || attrs.antialias)
    throw Error('Expected opaque, single-sample game output');
  const engine = await WebGL2Engine.create({gl, canvas});
  engine.scopedSrKernels = kernels;
  const model = await loadModelFromUrl(
      {
        loadModel(...args) {
          return withGameState(gl, () => engine.loadModel(...args), kernels);
        }
      },
      './frameflow/models/sr_lite');
  const session = withGameState(gl, () => engine.createSession(model, {width, height}), kernels);
  const inputFbo = gl.createFramebuffer(), screenFbo = gl.createFramebuffer();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const target = gl.createTexture();
  const outputFbo = gl.createFramebuffer();
  let heldReference, frameStamp;
  function close() {
    frameStamp?.close();
    gl.deleteFramebuffer(outputFbo);
    gl.deleteFramebuffer(inputFbo);
    gl.deleteFramebuffer(screenFbo);
    gl.deleteTexture(target);
    session.destroy();
    engine.destroy();
  }
  try {
    if (!target || !screenFbo || !inputFbo || !outputFbo) throw Error('Could not allocate GameSR targets');
    withGameState(gl, () => {
      gl.bindTexture(gl.TEXTURE_2D, target);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
      const targets = [[screenFbo, target], [inputFbo, session.inputTexture(0)],
                       [outputFbo, session.outputTexture(0)]];
      for (const [fb, tex] of targets) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
          throw Error('Incomplete GameSR framebuffer');
      }
    });
  } catch (error) {
    close();
    throw error;
  }
  let draws = 0, valid = false, capturedAt = null, capturedUntil = null;
  const known = new WeakMap();
  function captureDraw(name, args, drawOriginal) {
    capturedAt = performance.now();
    draws++;
    if (draws !== 1 || name !== 'drawArrays' || args[0] !== gl.TRIANGLE_STRIP || args[2] !== 4 ||
        w !== gl.drawingBufferWidth || h !== gl.drawingBufferHeight) {
      valid = false;
      return;
    }
    const program = gl.getParameter(gl.CURRENT_PROGRAM);
    if (!program)
      return;
    if (!known.has(program)) {
      const matches = gl.getAttachedShaders(program).some(
          s => gl.getShaderSource(s).includes('texture2D(Sampler0, oTexCoord0) * oColor0'));
      known.set(program, matches);
    }
    if (!known.get(program) || gl.isEnabled(gl.BLEND) || gl.isEnabled(gl.STENCIL_TEST) ||
        gl.isEnabled(gl.DEPTH_TEST) || !gl.getParameter(gl.COLOR_WRITEMASK).every(Boolean))
      return;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, screenFbo);
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    try {
      if (scissor)
        gl.disable(gl.SCISSOR_TEST);
      gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 1]);
      if (scissor)
        gl.enable(gl.SCISSOR_TEST);
      drawOriginal();  // The game's active sampler, projection, viewport and vertex data.
      valid = true;
      capturedUntil = performance.now();
    } finally {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      if (scissor)
        gl.enable(gl.SCISSOR_TEST);
    }
  }
  function copyToInput(source) {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, inputFbo);
    gl.blitFramebuffer(0, 0, w, h, 0, height, width, 0, gl.COLOR_BUFFER_BIT, gl.LINEAR);
  }
  function pixels(fbo, pw, ph) {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
    const result = new Uint8Array(pw * ph * 4);
    gl.readPixels(0, 0, pw, ph, gl.RGBA, gl.UNSIGNED_BYTE, result);
    return result;
  }
  function runWithState(fn, nativeScope, usesKernels) {
    return nativeScope ? withPresentState(gl, fn, nativeScope) : withGameState(gl, fn, usesKernels);
  }
  function render({raw, fromScreen, reference, verify, extra = 0, profile, nativeScope, markStage, frameId,
                   prepared, verifyPrepared, beforeReconstruction, present = true}) {
    // A hidden recovery probe must leave the core's default framebuffer intact.
    if (!present && (!nativeScope || !fromScreen || raw || verify || prepared || verifyPrepared))
      throw Error('Hidden recovery probes require an unmodified native game frame');
    if (w !== gl.drawingBufferWidth || h !== gl.drawingBufferHeight || (!fromScreen && !valid))
      return false;
    heldReference = null;
    const entered = profile && performance.now();
    let stateReady, inputReady, submitted;
    markStage?.('before', null, null);
    const result = runWithState(() => {
      if (profile) stateReady = performance.now();
      let original, expected;
      if (verify) {
        copyToInput(null);
        original = pixels(inputFbo, width, height);
        reference.pushFrame(0, original);
        const r = reference.gl, refCanvas = r.canvas;
        const resize = refCanvas.width !== w || refCanvas.height !== h;
        const oldW = refCanvas.width, oldH = refCanvas.height;
        try {
          if (resize) { refCanvas.width = w; refCanvas.height = h; }
          if (raw) reference.present({source: 0});
          else reference.upscaleToCanvas(0);
          expected = new Uint8Array(w * h * 4);
          r.readPixels(0, 0, w, h, r.RGBA, r.UNSIGNED_BYTE, expected);
        } finally {
          if (resize) { refCanvas.width = oldW; refCanvas.height = oldH; }
        }
      }
      const sourceFbo = fromScreen ? null : screenFbo;
      if (!prepared) copyToInput(sourceFbo);
      markStage?.('input', inputFbo, sourceFbo);
      if (profile) inputReady = performance.now();
      const actual = verify ? pixels(inputFbo, width, height) : null;
      if (raw)
        session.present({source: 0});
      else {
        if (!prepared) {
          for (let i = 0; i < extra; i++) session.upscale(0, 0);
        }
        markStage?.('afterLoad', extra ? outputFbo : inputFbo, extra ? null : sourceFbo);
        if (prepared || frameId !== undefined || beforeReconstruction || !present) {
          if (!prepared) session.upscale(0, 0, beforeReconstruction);
          if (frameId !== undefined) frameStamp.draw(outputFbo, session.outW, session.outH, frameId, width);
          if (present) session.present({output: 0});
        } else {
          session.upscaleToCanvas(0);
        }
      }
      if (profile) submitted = performance.now();
      if (verifyPrepared) {
        const displayed = pixels(null, w, h);
        session.upscaleToCanvas(0);
        const expected = pixels(null, w, h);
        prepared.comparison = compare(displayed, expected);
        globalThis.gameSrVisual?.detail?.(w, h, displayed, expected);
      }
      if (verify) {
        heldReference = expected;
        const displayed = pixels(null, w, h);
        globalThis.gameSrVisual?.detail?.(w, h, displayed, expected);
        return {input: compare(actual, original), output: compare(displayed, expected)};
      }
      return true;
    }, nativeScope, kernels);
    if (profile) {
      profile.push({
        at: entered, replay: fromScreen ? 0 : capturedUntil - capturedAt,
        state: stateReady - entered, blit: inputReady - stateReady,
        submit: submitted - inputReady, restore: performance.now() - submitted
      });
    }
    return result;
  }
  return {
    captureDraw,
    render,
    captureForPreparation(scope) {
      if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) return false;
      // The core's default framebuffer still contains this game frame before hold().
      withPresentState(gl, () => copyToInput(null), scope);
      return true;
    },
    enhanceCaptured(extra, row, nativeScope) {
      // A later task must snapshot live state. Work issued immediately after
      // the retained draw can use the native callback's existing GL contract.
      return runWithState(() => {
        row.stateReady = performance.now();
        if (row.gate && row.stateReady > row.expires) return false;
        for (let i = 0; i <= extra; i++) session.upscale(0, 0);
        row.submitted = performance.now();
        return true;
      }, nativeScope, kernels);
    },
    prepareFrameNumbers() {
      frameStamp ??= createFrameNumberStamp(gl);
    },
    gl,
    inputWidth: session.width,
    warm() {
      // Prime the offscreen SR programs before sampling or switching widths.
      withGameState(gl, () => {
        session.upscale(0, 0);
        gl.finish();
      }, kernels);
    },
    get capturedAt() {
      return capturedAt;
    },
    checkHeldFrame(release = true) {
      if (!heldReference) throw Error('Missing reference for the retained frame');
      const result = compare(pixels(null, w, h), heldReference);
      if (release) heldReference = null;
      return result;
    },
    hold(raw, nativeScope, method = 'shader') {
      if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) return null;
      if (method === 'blit' && nativeScope?.gl === gl && !raw) {
        // The swap callback guarantees a default read/draw framebuffer and no scissor.
        // The retained SR texture is top-down. Only the read binding changes here.
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, outputFbo);
        try {
          gl.blitFramebuffer(0, 0, session.outW, session.outH, 0, h, w, 0, gl.COLOR_BUFFER_BIT, gl.LINEAR);
        } finally {
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        }
        return 'blit';
      }
      if (method === 'lean' && nativeScope?.gl === gl && !raw) {
        // present() uses only a 2D texture on unit 0, its private VAO and blit
        // program. It draws to the full default framebuffer and leaves it bound.
        try {
          session.present({output: 0});
        } finally {
          gl.bindTexture(gl.TEXTURE_2D, null);
          gl.bindVertexArray(null);
          gl.useProgram(nativeScope.program);
        }
        return 'lean';
      }
      runWithState(() => session.present(raw ? {source: 0} : {output: 0}), nativeScope, false);
      return 'shader';
    },
    get fused() {
      return session.plan.pairSteps.filter(x => x.residual).length;
    },
    reset() {
      draws = 0;
      valid = false;
      capturedAt = null;
    },
    close
  };
}
