import { h, number, s } from "./dom.js";

/** Horizontal bars from zero with the value at the end. Rows are {name, value, note, accent}. */
export function bars(rows, { title, unit, digits = 0, max = Math.max(...rows.map((r) => r.value)) }) {
  return h(
    "figure",
    { class: "chart" },
    h("figcaption", {}, title),
    h(
      "div",
      { class: "bars" },
      rows.map((row) => {
        const fill = s("rect", { width: `${max ? (100 * row.value) / max : 0}%`, height: 16, rx: 3, class: row.accent ? "accent" : "quiet" });
        return h(
          "div",
          { class: row.value ? "bar" : "bar empty", title: row.note ?? `${row.name}: ${number(row.value, digits)}${unit}` },
          h("span", { class: "bar-name" }, row.name),
          s("svg", { height: 16, width: "100%", "aria-hidden": "true" }, fill),
          h("span", { class: "bar-value" }, `${number(row.value, digits)}${unit}`),
        );
      }),
    ),
  );
}

/** Requests per second of the last minute as two lines, with the numbers of a second on hover. */
export class RateChart {
  constructor(seconds = 60) {
    this.seconds = seconds;
    this.history = [];
    this.svg = s("svg", { viewBox: "0 0 600 160", preserveAspectRatio: "none", "aria-hidden": "true" });
    this.scale = h("span", { class: "chart-scale" });
    this.readout = h("span", { class: "chart-readout" });
    this.plot = h("div", { class: "plot" }, this.svg, this.scale);
    this.element = h(
      "figure",
      { class: "chart" },
      h(
        "figcaption",
        {},
        "Requests per second in the last minute",
        h("span", { class: "key" }, h("i", { class: "accent" }), "reached the server"),
        h("span", { class: "key" }, h("i", { class: "warm" }), "refused"),
        this.readout,
      ),
      this.plot,
    );
    this.plot.addEventListener("pointermove", (event) => {
      const box = this.plot.getBoundingClientRect();
      this.hover = (event.clientX - box.left) / box.width;
      this.draw();
    });
    this.plot.addEventListener("pointerleave", () => {
      this.hover = undefined;
      this.draw();
    });
  }

  /** `history` holds the totals at several moments. The chart shows how fast they grow. */
  show(history) {
    this.history = history;
    this.draw();
  }

  draw() {
    // Two readings a few milliseconds apart would show a peak that never happened.
    const points = this.history.reduce((kept, p) => (kept.length && p.now - kept.at(-1).now < 0.4 ? kept : [...kept, p]), []);
    const rates = points.slice(1).map((point, i) => {
      const before = points[i];
      const span = point.now - before.now;
      const refused = point.throttled + point.blocked - before.throttled - before.blocked;
      return { now: point.now, passed: (point.forwarded - before.forwarded) / span, refused: refused / span };
    });
    if (!rates.length) {
      this.svg.replaceChildren();
      return;
    }
    const end = rates.at(-1).now;
    const top = niceTop(Math.max(...rates.flatMap((r) => [r.passed, r.refused])));
    const x = (now) => 600 - ((end - now) / this.seconds) * 600;
    const line = (key, name) =>
      s("polyline", {
        points: rates.map((r) => `${x(r.now).toFixed(1)},${(158 - (r[key] / top) * 150).toFixed(1)}`).join(" "),
        class: name,
        "vector-effect": "non-scaling-stroke",
      });
    const grid = [8, 83, 158].map((y) => s("line", { x1: 0, x2: 600, y1: y, y2: y, class: "grid", "vector-effect": "non-scaling-stroke" }));
    const marks = [...grid, line("passed", "accent"), line("refused", "warm")];
    let shown;
    if (this.hover !== undefined) {
      const at = end - (1 - this.hover) * this.seconds;
      shown = rates.reduce((best, r) => (Math.abs(r.now - at) < Math.abs(best.now - at) ? r : best));
      marks.push(s("line", { x1: x(shown.now), x2: x(shown.now), y1: 0, y2: 160, class: "cursor", "vector-effect": "non-scaling-stroke" }));
    }
    this.svg.replaceChildren(...marks);
    this.scale.textContent = `${number(top)} per second`;
    this.readout.textContent = shown
      ? `${number(end - shown.now)} s ago: ${number(shown.passed)} reached, ${number(shown.refused)} refused`
      : "";
  }
}

function niceTop(value) {
  if (value <= 10) return 10;
  const power = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 5, 10].map((step) => step * power).find((top) => top >= value);
}
