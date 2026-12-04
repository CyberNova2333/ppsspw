// A QA-only stamp in the retained SR texture. Its top row is the 16-bit ID
// (least significant bit first) and width flag. The next row is its inverse.
// The top-down texture is flipped once by the existing presentation shader.
export function createFrameNumberStamp(gl) {
  const program = gl.createProgram();
  const vao = gl.createVertexArray();
  function close() {
    gl.deleteProgram(program);
    gl.deleteVertexArray(vao);
  }
  function attach(type, source) {
    const shader = gl.createShader(type);
    if (!shader) throw Error('Could not allocate the frame number shader');
    try {
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    } finally {
      gl.deleteShader(shader);
    }
  }
  try {
    if (!program || !vao) throw Error('Could not allocate the frame number stamp');
    attach(gl.VERTEX_SHADER, `#version 300 es
      out vec2 uv;
      void main() {
        uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
        gl_Position = vec4(2.0 * uv - 1.0, 0.0, 1.0);
      }`);
    attach(gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float;
      precision highp int;
      in vec2 uv;
      uniform int frameId, lowWidth;
      out vec4 color;
      const int glyph[10] = int[10](31599,11415,29671,29647,23497,31183,31215,29257,31727,31695);
      const int place[5] = int[5](10000,1000,100,10,1);
      void main() {
        float x = uv.x * 32.0;
        int cell = int(x);
        if (cell == 0 || cell == 20) color = vec4(1,0,1,1);
        else if (cell == 1 || cell == 19) color = vec4(0,1,1,1);
        else if (cell < 19) {
          int bit = cell == 18 ? lowWidth : ((frameId >> (cell - 2)) & 1);
          color = vec4(vec3(float(uv.y < 0.5 ? bit : 1-bit)), 1);
        } else {
          int pixel = int(floor((x - 22.0) * 2.0));
          int row = int(uv.y * 7.0) - 1;
          int value = 0;
          if (pixel >= 0 && pixel < 20 && pixel % 4 < 3 && row >= 0 && row < 5) {
            int digit = (frameId / place[pixel / 4]) % 10;
            value = (glyph[digit] >> (14 - 3 * row - pixel % 4)) & 1;
          }
          color = vec4(vec3(float(value)), 1);
        }
      }`);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  } catch (error) {
    close();
    throw error;
  }
  const id = gl.getUniformLocation(program, 'frameId');
  const low = gl.getUniformLocation(program, 'lowWidth');
  return {
    draw(fbo, w, h, frameId, inputWidth) {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbo);
      gl.viewport(Math.round(w * .29), Math.round(h * .08), Math.round(w * .42), Math.round(h * .06));
      gl.useProgram(program);
      gl.bindVertexArray(vao);
      gl.uniform1i(id, frameId);
      gl.uniform1i(low, Number(inputWidth === 512));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    close
  };
}
