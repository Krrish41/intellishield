// All clients of the evaluation as points: the real visitors on one side, the generated attackers on
// the other. A point that is caught leaves the crowd and sinks to the ground.

import { h, number } from "./dom.js";

const FALL_MS = 900;

export function crowd(detection) {
  const visitors = detection.real_visitors;
  const attackers = detection.attackers;
  const modes = [
    { id: "none", name: "No protection", visitors: 0, attackers: 0 },
    { id: "bucket", name: "Plain rate limit", ...caught(detection.overall.bucket) },
    { id: "both", name: "IntelliShield", ...caught(detection.overall.both) },
  ];
  const canvas = h("canvas", { "aria-hidden": "true" });
  const text = h("p", { class: "crowd-text", role: "status" });
  const buttons = modes.map((mode) => h("button", { type: "button", onclick: () => choose(mode) }, mode.name));
  const element = h("div", { class: "crowd" }, h("div", { class: "row", role: "group", "aria-label": "Protection" }, buttons), canvas, text);
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  // Every point has a fixed place in the order in which points are caught.
  const order = Float32Array.from({ length: visitors + attackers }, shuffled());
  const rank = [ranks(order.subarray(0, visitors)), ranks(order.subarray(visitors))];
  let from = modes[0];
  let mode = modes[0];
  let begun = 0;
  let frame = 0;

  function choose(next) {
    if (next === mode && begun) return;
    from = mode;
    mode = next;
    begun = performance.now();
    buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(modes[i] === mode)));
    text.textContent = `${number(mode.attackers)} of ${number(attackers)} attackers had requests refused, and ${number(mode.visitors)} of ${number(visitors)} library visitors.`;
    cancelAnimationFrame(frame);
    draw(begun);
  }

  function draw(time) {
    const share = still.matches ? 1 : Math.min(1, (time - begun) / FALL_MS);
    paint(share);
    if (share < 1) frame = requestAnimationFrame(draw);
  }

  function paint(share) {
    const ratio = Math.min(devicePixelRatio, 2);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width) return;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    const context = canvas.getContext("2d");
    context.scale(ratio, ratio);
    const style = getComputedStyle(canvas);
    const colours = [style.getPropertyValue("--people"), style.getPropertyValue("--bots")];
    const stacked = width < 640;
    const field = stacked ? { w: width, h: height / 2 - 14 } : { w: width / 2 - 20, h: height };
    [visitors, attackers].forEach((count, side) => {
      const left = stacked ? 0 : side * (field.w + 40);
      const head = stacked ? side * (field.h + 28) : 0;
      const top = head + 34;
      const room = field.h * 0.8 - 34;
      const gap = Math.sqrt((field.w * room) / attackers);
      const columns = Math.floor(field.w / gap);
      const key = side ? "attackers" : "visitors";
      context.fillStyle = colours[side];
      context.globalAlpha = 1;
      context.font = "600 18px Archivo, sans-serif";
      context.fillText(`${number(count)} ${side ? "generated attackers" : "library visitors"}`, left, head + 16);
      for (let i = 0; i < count; i++) {
        const place = rank[side][i];
        const was = place < from[key];
        const is = place < mode[key];
        const own = Math.min(1, Math.max(0, share * 1.8 - (place / count) * 0.8));
        const fallen = is ? (was ? 1 : own * own) : was ? 1 - own * (2 - own) : 0;
        const x = left + ((i % columns) + 0.5) * gap;
        const y = top + (Math.floor(i / columns) + 0.5) * gap;
        const ground = head + field.h - 2 - ((place * 7) % 23) * (field.h * 0.0045);
        context.globalAlpha = 1 - 0.62 * fallen;
        const size = gap * 0.27;
        context.beginPath();
        context.arc(x, y + (ground - y) * fallen, size, 0, 7);
        context.fill();
      }
    });
  }

  const watcher = new ResizeObserver(() => paint(1));
  watcher.observe(canvas);
  const seen = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return;
      seen.disconnect();
      choose(modes[2]);
    },
    { threshold: 0.5 },
  );
  seen.observe(canvas);
  text.textContent = `${number(visitors)} library visitors and ${number(attackers)} attackers.`;
  return element;
}

const caught = (row) => ({ visitors: row.visitors_with_refusals, attackers: row.attackers_with_refusals });

/** The same random numbers on every visit. */
function shuffled() {
  let state = 41;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

function ranks(values) {
  const result = new Uint16Array(values.length);
  [...values.keys()].sort((a, b) => values[a] - values[b]).forEach((index, place) => (result[index] = place));
  return result;
}
