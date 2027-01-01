// Draws the flood with WebGL. Nothing here decides anything: every light comes from worker.js with its
// time of arrival and its outcome, and the graphics card works out where it is.

import { FIELDS, LEAD, YOU } from "./shared.js";

const CAPACITY = 24000;
const HITS = 24;
const WINDOWS = 40;

const PLACE = `
const float LEAD = ${LEAD.toFixed(2)};
uniform float now;
uniform vec3 yours;

float bulge(vec2 p) { return 0.075 * dot(p, p); }

// Position of a light at time t. life: 0 invisible, 1 full
vec3 place(vec4 a, vec3 b, float t, out float life, out float heat) {
  float dt = t - a.x;
  float who = a.y, outcome = a.z, seed = b.z;
  float r1 = fract(seed * 91.7), r2 = fract(seed * 373.3), r3 = fract(seed * 1543.1);
  vec2 hit = vec2(a.w * 2.1, b.x * 2.6) + (vec2(r1, r2) - 0.5) * b.y * 2.6;
  hit *= min(1.0, 2.75 / max(length(hit), 0.001));
  float wall = bulge(hit);
  vec3 p;
  heat = 0.0;
  if (dt < 0.0) {
    float u = 1.0 + dt / LEAD;
    vec3 from = vec3(-17.0, hit.x * 1.5 + 0.5, hit.y * 1.9);
    if (who > 1.5) from = yours;
    p = vec3(mix(from.x, wall, u), mix(from.yz, hit, u * u * (3.0 - 2.0 * u)));
    p.y += sin(p.x * 0.8 + a.w * 9.0) * 0.22 * (1.0 - u) + sin(p.x * 2.1 + seed * 6.3) * 0.05 * (1.0 - u);
    life = smoothstep(0.0, 0.16, u);
  } else if (outcome < 0.5) {
    float s = min(dt / 1.15, 1.0);
    p = vec3(wall + dt * 6.2, hit * mix(1.0, 0.42, s * s));
    life = (who > 0.5 && who < 1.5 ? 0.8 : 1.0) * (1.0 - smoothstep(0.7, 1.0, s));
  } else {
    // refused: thrown back, then it falls into the water
    float hard = outcome - 1.0;
    float reach = mix(1.1, 2.6, r3) * mix(0.8, 1.5, hard);
    float out1 = reach * (1.0 - exp(-3.2 * dt));
    vec3 normal = normalize(vec3(-1.0, hit * 0.32 + (vec2(r1, r2) - 0.5) * 1.5));
    p = vec3(wall, hit) + normal * out1;
    p.y -= 1.5 * dt * dt;
    life = (1.0 - smoothstep(0.35, mix(1.5, 1.1, hard), dt)) * step(-2.6, p.y);
    heat = exp(-5.0 * dt);
  }
  return p;
}`;

const LIGHT_VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec2 corner;
layout(location = 1) in vec4 a;
layout(location = 2) in vec3 b;
uniform mat4 view;
uniform vec2 size;
uniform float mirror;
uniform float thick;
${PLACE}
out vec2 at;
out float len;
out vec4 tone;

void main() {
  float life, heat, skip1, skip2;
  vec3 p = place(a, b, now, life, heat);
  vec3 q = place(a, b, now - (a.z > 0.5 && now > a.x ? 0.02 : 0.05), skip1, skip2);
  if (mirror > 0.5) {
    p.y = -5.2 - p.y; q.y = -5.2 - q.y;
    float wobble = sin(p.x * 3.1 + now * 1.7) * 0.07 + sin(p.z * 5.0 - now * 2.3) * 0.05;
    p.x += wobble; q.x += wobble * 1.6;
    life *= 0.34;
  }
  vec4 head = view * vec4(p, 1.0), tail = view * vec4(q, 1.0);
  if (life < 0.004 || now - a.x > 1.7 || a.x - now > LEAD || head.w < 0.5 || tail.w < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 h = head.xy / head.w * size * 0.5, l = tail.xy / tail.w * size * 0.5;
  vec2 along = h - l;
  float d = length(along);
  along = d > 0.01 ? along / d : vec2(1.0, 0.0);
  float near = clamp(11.0 / head.w, 0.45, 2.2);
  float radius = thick * near * (a.y > 1.5 ? 1.7 : a.y < 0.5 ? 1.25 : 1.0) * (1.0 + heat * 0.8);
  vec2 centre = (h + l) * 0.5;
  float half_ = d * 0.5 + radius * 4.0;
  vec2 pixel = centre + along * corner.x * half_ + vec2(-along.y, along.x) * corner.y * radius * 4.0;
  gl_Position = vec4(pixel / (size * 0.5), 0.0, 1.0);
  at = vec2(corner.x * half_, corner.y * radius * 4.0) / radius;
  len = d * 0.5 / radius;
  vec3 people = vec3(1.0, 0.86, 0.62), bots = vec3(1.0, 0.27, 0.2), mine = vec3(0.45, 1.0, 0.82);
  vec3 colour = a.y > 1.5 ? mine : a.y > 0.5 ? bots : people;
  if (a.z > 0.5 && now > a.x) colour = mix(colour * vec3(0.75, 0.6, 0.8), vec3(1.0, 0.82, 0.7), heat);
  tone = vec4(colour, life * (a.y > 1.5 ? 1.0 : a.y > 0.5 ? 0.55 : 0.95));
}`;

const LIGHT_FRAGMENT = `#version 300 es
precision highp float;
in vec2 at;
in float len;
in vec4 tone;
out vec4 result;
void main() {
  float along = at.x - clamp(at.x, -len, len);
  float d2 = along * along + at.y * at.y;
  float fade = mix(0.25, 1.0, clamp((at.x + len) / (2.0 * len + 0.001), 0.0, 1.0));
  float light = exp(-d2 * 1.6) + 0.16 * exp(-d2 * 0.28);
  result = vec4((tone.rgb * light + vec3(exp(-d2 * 5.0) * 0.35)) * tone.a * fade, 1.0);
}`;

const WALL_VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec2 corner;
uniform mat4 view;
uniform float mirror;
out vec2 at;
out vec3 position;
void main() {
  at = corner * 3.1;
  position = vec3(0.075 * dot(at, at), at.x, at.y);
  vec3 p = position;
  if (mirror > 0.5) p.y = -5.2 - p.y;
  gl_Position = view * vec4(p, 1.0);
}`;

const WALL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 at;
in vec3 position;
uniform float now;
uniform float mirror;
uniform vec3 eye;
uniform vec4 hits[${HITS}];
uniform vec3 marks[${HITS}];
out vec4 result;
void main() {
  float r = length(at) / 3.05;
  if (r > 1.0) discard;
  vec3 normal = normalize(vec3(-1.0, 0.15 * at));
  float slope = 1.0 - abs(dot(normal, normalize(eye - position)));
  float edge = smoothstep(0.9, 0.985, r) * (1.0 - smoothstep(0.985, 1.0, r));
  vec3 glass = vec3(0.35, 0.8, 0.86);
  vec3 light = glass * (0.018 + 0.11 * pow(slope, 3.0) + 0.7 * edge);
  light += glass * 0.05 * smoothstep(0.4, 1.0, r);
  for (int i = 0; i < ${HITS}; i++) {
    float age = now - hits[i].z;
    if (age < 0.0 || age > 1.4) continue;
    float d = distance(at, hits[i].xy);
    float ring = exp(-pow((d - age * 2.3) * 7.0, 2.0)) * exp(-age * 3.4);
    float spot = exp(-d * d * 9.0) * exp(-age * 7.0);
    light += marks[i] * (ring * 0.42 + spot * 0.8) * hits[i].w;
  }
  light *= 1.0 - smoothstep(0.97, 1.0, r) * 0.5;
  result = vec4(light * (mirror > 0.5 ? 0.3 : 1.0), 1.0);
}`;

// The shop behind the shield: windows that light up when somebody gets through
const WINDOW_VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec2 corner;
uniform mat4 view;
uniform float mirror;
uniform float lit[${WINDOWS}];
out vec2 at;
out float glow;
void main() {
  int i = gl_InstanceID;
  float column = float(i % 8), row = float(i / 8);
  vec3 p = vec3(7.6, -1.75 + row * 0.8, (column - 3.5) * 0.62);
  p.z += corner.x * 0.34;
  p.y += corner.y * 0.44;
  if (mirror > 0.5) p.y = -5.2 - p.y;
  at = corner;
  glow = lit[i];
  gl_Position = view * vec4(p, 1.0);
}`;

const WINDOW_FRAGMENT = `#version 300 es
precision highp float;
in vec2 at;
in float glow;
uniform float mirror;
out vec4 result;
void main() {
  vec2 d = max(abs(at) - vec2(0.52, 0.6), 0.0);
  float pane = 1.0 - smoothstep(0.0, 0.06, length(d));
  float halo = exp(-dot(d, d) * 14.0) * 0.3;
  vec3 warm = mix(vec3(1.0, 0.62, 0.3), vec3(1.0, 0.86, 0.62), glow);
  result = vec4(warm * (pane + halo) * (0.1 + 0.9 * glow) * (mirror > 0.5 ? 0.3 : 1.0), 1.0);
}`;

const SKY_VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec2 corner;
out vec2 at;
void main() { at = corner; gl_Position = vec4(corner, 0.0, 1.0); }`;

// Dusk over water. The horizon lies where the plane y = -2.6 ends
const SKY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 at;
uniform float horizon;
uniform float now;
uniform float pressure;
out vec4 result;
float noise(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  float y = at.y - horizon;
  vec3 high = vec3(0.012, 0.055, 0.082), low = vec3(0.03, 0.17, 0.205), sea = vec3(0.008, 0.05, 0.07);
  vec3 c = y > 0.0 ? mix(low, high, smoothstep(0.0, 1.1, y)) : mix(low, sea * 0.8, smoothstep(0.0, 0.42, -y));
  c += vec3(0.16, 0.035, 0.02) * pressure * exp(-pow(y * 2.6, 2.0)) * smoothstep(0.5, -1.0, at.x);
  if (y < 0.0) c *= 1.0 + 0.1 * sin(260.0 * pow(-y, 0.55) + sin(at.x * 7.0 + now * 0.5) * 2.0) * smoothstep(0.0, 0.25, -y);
  result = vec4(c + (noise(gl_FragCoord.xy) - 0.5) / 160.0, 1.0);
}`;

export class Scene {
  constructor(canvas) {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, powerPreference: "high-performance" });
    if (!gl) throw new Error("no WebGL 2");
    this.gl = gl;
    this.canvas = canvas;
    const names = gl.getExtension("WEBGL_debug_renderer_info");
    /** Without a graphics card the processor draws, and that is too slow for a moving picture. */
    this.slow = /swiftshader|llvmpipe|basic render|software/i.test(names ? gl.getParameter(names.UNMASKED_RENDERER_WEBGL) : "");
    this.programs = {
      sky: program(gl, SKY_VERTEX, SKY_FRAGMENT),
      wall: program(gl, WALL_VERTEX, WALL_FRAGMENT),
      window: program(gl, WINDOW_VERTEX, WINDOW_FRAGMENT),
      light: program(gl, LIGHT_VERTEX, LIGHT_FRAGMENT),
    };
    this.next = 0;
    this.used = 0;
    this.hits = new Float32Array(HITS * 4).fill(-99);
    this.marks = new Float32Array(HITS * 3);
    this.nextHit = 0;
    this.lit = new Float32Array(WINDOWS).fill(0.25);
    /** Where the camera leans to, and the place of the mouse that it follows */
    this.look = [0, 0];
    this.target = [0, 0];
    this.yours = [-9, -1, 2];
    this.pressure = 0;

    this.square = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.square);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.grid = gl.createBuffer();
    const points = [];
    const cells = 28;
    for (let i = 0; i < cells; i++) {
      for (let j = 0; j < cells; j++) {
        const [x0, y0, x1, y1] = [i, j, i + 1, j + 1].map((v) => (v / cells) * 2 - 1);
        points.push(x0, y0, x1, y0, x0, y1, x0, y1, x1, y0, x1, y1);
      }
    }
    this.gridPoints = points.length / 2;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.grid);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW);

    this.lights = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lights);
    gl.bufferData(gl.ARRAY_BUFFER, CAPACITY * FIELDS * 4, gl.DYNAMIC_DRAW);

    this.plain = vertexArray(gl, this.square);
    this.surface = vertexArray(gl, this.grid);
    this.instanced = vertexArray(gl, this.square);
    gl.bindVertexArray(this.instanced);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lights);
    for (const [index, parts, offset] of [[1, 4, 0], [2, 3, 16]]) {
      gl.enableVertexAttribArray(index);
      gl.vertexAttribPointer(index, parts, gl.FLOAT, false, FIELDS * 4, offset);
      gl.vertexAttribDivisor(index, 1);
    }
    gl.bindVertexArray(null);
  }

  /** Lights are written once and never touched again. */
  add(lights) {
    const { gl } = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lights);
    const count = lights.length / FIELDS;
    const first = Math.min(count, CAPACITY - this.next);
    gl.bufferSubData(gl.ARRAY_BUFFER, this.next * FIELDS * 4, lights.subarray(0, first * FIELDS));
    if (first < count) gl.bufferSubData(gl.ARRAY_BUFFER, 0, lights.subarray(first * FIELDS));
    this.used = Math.min(CAPACITY, Math.max(this.used, this.next + count));
    this.next = (this.next + count) % CAPACITY;
  }

  /** A light reaches the shield. */
  arrive(time, who, outcome, y, z, spread, seed) {
    if (outcome === 0) {
      const window = Math.floor(seed * WINDOWS);
      this.lit[window] = Math.min(1, this.lit[window] + (who === 1 ? 0.12 : 0.55));
      if (who !== YOU && seed < 0.8) return;
    } else if (seed > 0.12 && who !== YOU) return;
    const r1 = (seed * 91.7) % 1;
    const r2 = (seed * 373.3) % 1;
    let at = [y * 2.1 + (r1 - 0.5) * spread * 2.6, z * 2.6 + (r2 - 0.5) * spread * 2.6];
    const far = Math.min(1, 2.75 / Math.max(Math.hypot(...at), 0.001));
    at = at.map((v) => v * far);
    const colour = who === YOU ? [0.35, 1, 0.8] : outcome === 0 ? [0.5, 0.42, 0.28] : [1, 0.33, 0.22];
    this.hits.set([...at, time, outcome === 0 ? 0.5 : who === YOU ? 1.6 : 1], this.nextHit * 4);
    this.marks.set(colour, this.nextHit * 3);
    this.nextHit = (this.nextHit + 1) % HITS;
  }

  resize() {
    const ratio = Math.min(devicePixelRatio, 1.5);
    const width = Math.round(this.canvas.clientWidth * ratio);
    const height = Math.round(this.canvas.clientHeight * ratio);
    if (this.canvas.width !== width || this.canvas.height !== height) Object.assign(this.canvas, { width, height });
    this.ratio = ratio;
  }

  camera() {
    const { width, height } = this.canvas;
    const shape = width / height;
    const tall = shape < 0.9;
    const eye = tall ? [-11.2, 4.4, 12.4] : [-6.4, 1.5, 11.2];
    const target = tall ? [0.7, -0.4, 0] : [-0.2, 0.35, 0];
    eye[0] += this.look[0] * 1.1;
    eye[1] += this.look[1] * 0.7;
    const opening = tall ? 0.95 : Math.min(0.72, 1.12 / shape);
    this.eye = eye;
    this.view = multiply(perspective(opening, shape, 0.1, 80), lookAt(eye, target));
    const far = [-60 * (eye[0] - target[0]), -2.6, -60 * (eye[2] - target[2])];
    const w = this.view[3] * far[0] + this.view[7] * far[1] + this.view[11] * far[2] + this.view[15];
    this.horizon = (this.view[1] * far[0] + this.view[5] * far[1] + this.view[9] * far[2] + this.view[13]) / w;
  }

  /** Turns a point of the screen (-1 to 1) into the place where your lights start. */
  aim(x, y) {
    const inverse = invert(this.view);
    const near = project(inverse, [x, y, -1]);
    const far = project(inverse, [x, y, 1]);
    const share = 8.5 / Math.hypot(...far.map((v, i) => v - near[i]));
    this.yours = near.map((v, i) => v + (far[i] - v) * share);
  }

  /**
   * Milliseconds for one picture, the shortest of three. The time between two frames says nothing about
   * this computer: a covered window gets one frame per second. Reading a pixel waits until all is drawn.
   */
  drawingTime(now) {
    const { gl } = this;
    const pixel = new Uint8Array(4);
    const once = () => {
      const start = performance.now();
      this.draw(now, 0);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return performance.now() - start;
    };
    once(); // builds the shaders
    return Math.min(once(), once(), once());
  }

  draw(now, passed) {
    const { gl, programs } = this;
    this.resize();
    this.look = this.look.map((v, i) => v + (this.target[i] - v) * (1 - Math.exp(-passed * 7.7)));
    this.camera();
    for (let i = 0; i < WINDOWS; i++) this.lit[i] = 0.22 + (this.lit[i] - 0.22) * Math.exp(-passed * 1.8);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.BLEND);
    use(gl, programs.sky, { horizon: this.horizon, now, pressure: this.pressure });
    gl.bindVertexArray(this.plain);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (const mirror of [1, 0]) {
      use(gl, programs.window, { view: this.view, mirror, lit: this.lit });
      gl.bindVertexArray(this.plain);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, WINDOWS);
      use(gl, programs.wall, { view: this.view, mirror, now, eye: this.eye, hits: this.hits, marks: this.marks });
      gl.bindVertexArray(this.surface);
      gl.drawArrays(gl.TRIANGLES, 0, this.gridPoints);
      use(gl, programs.light, {
        view: this.view, mirror, now, yours: this.yours, size: [this.canvas.width, this.canvas.height],
        thick: 1.35 * this.ratio * Math.max(0.8, Math.min(1.3, this.canvas.clientHeight / 800)),
      });
      gl.bindVertexArray(this.instanced);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.used);
    }
  }
}

function program(gl, vertex, fragment) {
  const made = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    gl.attachShader(made, shader);
  }
  gl.linkProgram(made);
  if (!gl.getProgramParameter(made, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(made));
  const places = {};
  for (let i = 0; i < gl.getProgramParameter(made, gl.ACTIVE_UNIFORMS); i++) {
    const { name, type } = gl.getActiveUniform(made, i);
    places[name.replace("[0]", "")] = { type, at: gl.getUniformLocation(made, name) };
  }
  return { made, places };
}

function use(gl, { made, places }, values) {
  gl.useProgram(made);
  for (const [name, value] of Object.entries(values)) {
    const place = places[name];
    if (!place) continue;
    if (place.type === gl.FLOAT_MAT4) gl.uniformMatrix4fv(place.at, false, value);
    else if (place.type === gl.FLOAT_VEC2) gl.uniform2fv(place.at, value);
    else if (place.type === gl.FLOAT_VEC3) gl.uniform3fv(place.at, value);
    else if (place.type === gl.FLOAT_VEC4) gl.uniform4fv(place.at, value);
    else if (typeof value === "number") gl.uniform1f(place.at, value);
    else gl.uniform1fv(place.at, value);
  }
}

function vertexArray(gl, buffer) {
  const made = gl.createVertexArray();
  gl.bindVertexArray(made);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  return made;
}

// 4 x 4 matrices, column by column

function perspective(opening, shape, near, far) {
  const f = 1 / Math.tan(opening / 2);
  return [f / shape, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0];
}

const minus = (a, b) => a.map((v, i) => v - b[i]);
const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => a.map((v) => v / Math.hypot(...a));

function lookAt(eye, target) {
  const back = unit(minus(eye, target));
  const right = unit(cross([0, 1, 0], back));
  const up = cross(back, right);
  return [
    right[0], up[0], back[0], 0, right[1], up[1], back[1], 0, right[2], up[2], back[2], 0,
    -dot(right, eye), -dot(up, eye), -dot(back, eye), 1,
  ];
}

function multiply(a, b) {
  return b.map((_, i) => [0, 1, 2, 3].reduce((sum, k) => sum + a[(i % 4) + 4 * k] * b[4 * Math.floor(i / 4) + k], 0));
}

function project(m, [x, y, z]) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [0, 1, 2].map((i) => (m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12]) / w);
}

/** Gauss-Jordan, only used when somebody presses. */
function invert(m) {
  const rows = [0, 1, 2, 3].map((r) => [...[0, 1, 2, 3].map((c) => m[c * 4 + r]), ...[0, 1, 2, 3].map((c) => +(c === r))]);
  for (let c = 0; c < 4; c++) {
    const best = [0, 1, 2, 3].slice(c).sort((a, b) => Math.abs(rows[b][c]) - Math.abs(rows[a][c]))[0];
    [rows[c], rows[best]] = [rows[best], rows[c]];
    rows[c] = rows[c].map((v) => v / rows[c][c]);
    for (let r = 0; r < 4; r++) if (r !== c) rows[r] = rows[r].map((v, i) => v - rows[r][c] * rows[c][i]);
  }
  return [0, 1, 2, 3].flatMap((c) => rows.map((row) => row[c + 4]));
}
