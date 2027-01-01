import { capital, h, number, s, table } from "../dom.js";
import * as model from "../model.js";
import { loadForest } from "../source.js";
import { KINDS } from "../traffic.js";

const OUTCOMES = {
  Clean: "keeps the full limit",
  Monitored: "is marked, but keeps the full limit",
  Throttled: "is slowed down",
};

export async function render() {
  const forest = await loadForest();
  const sliders = model.FEATURES.map((feature) => {
    const { key, max, step } = feature;
    const input = h("input", { type: "range", min: 0, max, step, id: key, oninput: draw });
    return { feature, input, output: h("output", { for: key, class: "number" }) };
  });
  const verdict = h("p", { class: "verdict", role: "status" });
  const numbers = h("div");
  const curve = h("div");

  function fill(kind) {
    let values = null;
    while (!values) {
      const requests = kind.make(20).map((r) => ({ ...r, answered: true }));
      values = model.features(requests.filter((r) => r.t > 8 && r.t <= 8 + model.WINDOW_SECONDS));
    }
    sliders.forEach(({ input }, i) => (input.value = values[i]));
    draw();
  }

  function draw() {
    const values = sliders.map(({ input }) => Number(input.value));
    sliders.forEach(({ feature, input }, i) => input.style.setProperty("--at", values[i] / feature.max));
    sliders.forEach(({ feature, output }, i) => (output.textContent = number(values[i], feature.max > 100 ? 1 : 2)));
    const samples = Math.round(values[0] * model.WINDOW_SECONDS);
    const byModel = forest.score(values);
    const { score: byRule, rule } = model.ruleScore(values, samples);
    const score = Math.max(byRule, byModel);
    const share = model.bucketShare(score);
    if (samples < model.MIN_SAMPLES) {
      verdict.textContent = "Fewer than three requests in five seconds are not judged at all.";
    } else if (score >= model.BLOCK_AT) {
      verdict.textContent = `Score ${number(score, 2)}. This client is blocked for ${model.BLOCK_SECONDS} seconds if the next evaluation says the same.`;
    } else {
      verdict.textContent = `Score ${number(score, 2)}. This client ${OUTCOMES[model.tierOf(score)]}.`;
    }
    numbers.replaceChildren(
      table(
        [
          { name: "Step", cell: ([name]) => name },
          { name: "Value", cell: ([, value]) => value, numeric: true },
        ],
        [
          ["Score of the model (at most 0.84)", number(byModel, 2)],
          ["Score of the rules", rule ? `${number(byRule, 2)}, ${rule}` : "no rule fits"],
          ["Requests at once allowed", number(Math.max(1, model.BURST * share))],
          ["Requests per second allowed", number(model.REFILL * share, 1)],
        ],
      ),
    );
    curve.replaceChildren(shareCurve(score));
  }

  fill(KINDS[0]);
  return {
    content: [
      h("h1", {}, "Score a client"),
      h(
        "p",
        {},
        "Set the eight numbers the proxy knows about a client and see what it would do. The trained model runs here in your browser.",
      ),
      h("p", { class: "hint" }, "Fill in a generated client:"),
      h("div", { class: "row" }, KINDS.map((kind) => h("button", { onclick: () => fill(kind) }, capital(kind.id)))),
      h(
        "div",
        { class: "columns" },
        h(
          "section",
          {},
          h("h2", {}, "Behaviour in the last five seconds"),
          sliders.map(({ feature, input, output }) =>
            h("div", { class: "slider" }, h("label", { for: feature.key }, feature.name), input, output),
          ),
        ),
        h("section", {}, h("h2", {}, "Decision"), verdict, numbers, curve),
      ),
    ],
  };
}

function shareCurve(score) {
  const x = (value) => 44 + value * 340;
  const y = (value) => 130 - value * 115;
  const share = (at) => (at >= model.BLOCK_AT ? 0 : model.bucketShare(at));
  const points = Array.from({ length: 101 }, (_, i) => `${x(i / 100)},${y(share(i / 100))}`);
  const under = (at) => s("text", { x: x(at), y: 150, "text-anchor": "middle" }, String(at));
  return h(
    "figure",
    { class: "chart curve" },
    h("figcaption", {}, "Share of the rate limit that a client keeps, by score"),
    s(
      "svg",
      { viewBox: "0 0 400 160", role: "img", "aria-label": "Full limit up to 0.65, then falling fast to a hundredth at 0.85" },
      s("line", { x1: 44, x2: 384, y1: 130, y2: 130, class: "grid" }),
      s("line", { x1: 44, x2: 384, y1: 15, y2: 15, class: "grid" }),
      s("polyline", { points: points.join(" "), class: "accent" }),
      s("circle", { cx: x(score), cy: y(share(score)), r: 5, class: "point" }),
      s("text", { x: 38, y: 19, "text-anchor": "end" }, "100%"),
      s("text", { x: 38, y: 134, "text-anchor": "end" }, "0%"),
      ...[0, 0.65, 0.85, 1].map(under),
    ),
  );
}
