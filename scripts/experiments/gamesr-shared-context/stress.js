// The worker clock and dispatch rate are independent of emulator and enhancement frames.
const canvas = new OffscreenCanvas(768, 512);
const gl = canvas.getContext('webgl2', {alpha: false, antialias: false});
function shader(type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
    throw Error(gl.getShaderInfoLog(s));
  return s;
}
function init() {
  if (!gl)
    throw Error('no worker WebGL2');
  const p = gl.createProgram();
  gl.attachShader(p, shader(gl.VERTEX_SHADER, `#version 300 es
 void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(2.*p-1.,0.,1.);}`));
  gl.attachShader(p, shader(gl.FRAGMENT_SHADER, `#version 300 es
 precision highp float;uniform sampler2D u;uniform float phase;out vec4 color;
 void main(){ivec2 xy=ivec2(gl_FragCoord.xy);vec3 c=texelFetch(u,xy,0).rgb+vec3(.2,.1,.3);
 for(int i=0;i<24;i++)c=fract(c.yzx*vec3(1.713,2.173,1.937)+c.zxy*.185+vec3(phase));
 color=vec4(c,1.);}`));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS))
    throw Error(gl.getProgramInfoLog(p));
  gl.useProgram(p);
  const phase = gl.getUniformLocation(p, 'phase'), tex = [], fb = [];
  for (let i = 0; i < 2; i++) {
    tex[i] = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex[i]);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, canvas.width, canvas.height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    fb[i] = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb[i]);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex[i], 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw Error('incomplete framebuffer');
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  let parity = 0, seq = 0;
  return passes => {
    for (let i = 0; i < passes; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb[1 - parity]);
      gl.bindTexture(gl.TEXTURE_2D, tex[parity]);
      gl.uniform1f(phase, ((++seq) % 67) / 251);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      parity = 1 - parity;
    }
    const f = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!f)
      throw Error('no stress fence');
    gl.flush();
    return f;
  };
}
try {
  const run = init(), warm = run(4);
  gl.finish();
  gl.deleteSync(warm);
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  postMessage({ready: true, renderer: gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)});
  let timer, queue = [], id;
  onmessage = ({data}) => {
    clearTimeout(timer);
    for (const f of queue) gl.deleteSync(f);
    queue = [];
    id = data.id;
    if (!data.passes)
      return;
    const period = 50, start = performance.now(), origin = performance.timeOrigin;
    let next = 0;
    function tick() {
      const now = performance.now(), ordinal = Math.floor((now - start) / period);
      if (ordinal >= next) {
        const missed = ordinal - next;
        next = ordinal + 1;
        while (queue.length) {
          const r = gl.clientWaitSync(queue[0], 0, 0);
          if (r === gl.TIMEOUT_EXPIRED)
            break;
          if (r === gl.WAIT_FAILED)
            throw Error('stress wait failed');
          gl.deleteSync(queue.shift());
        }
        const sent = queue.length < 2;
        if (sent)
          queue.push(run(data.passes));
        postMessage({id, stamp: origin + now, sent, missed});
      }
      timer = setTimeout(tick, Math.max(1, start + next * period - performance.now()));
    }
    tick();
  };
} catch (e) {
  postMessage({error: String(e)});
}
