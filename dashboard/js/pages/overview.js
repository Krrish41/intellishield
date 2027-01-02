import { crowd } from "../crowd.js";
import { computer, date, h, number } from "../dom.js";
import { flood } from "../flood/flood.js";
import { loadJson } from "../source.js";
import { strips } from "../strips.js";

/** The race shows the measured times this much slower. */
const SLOWER = 400;

export async function render() {
  const [detection, benchmark, game] = await Promise.all([loadJson("data/detection.json"), loadJson("data/benchmark.json"), strips()]);
  const { direct, intellishield } = benchmark.overhead;
  const added = intellishield.p50_ms_one_at_a_time.median - direct.p50_ms_one_at_a_time.median;
  const measured = [...new Set([detection.measured, benchmark.measured].map(date))].join(" and ");
  const scene = flood();

  return {
    content: [
      scene.element,
      h("section", { class: "wide game" }, h("h2", {}, "One of these four is a bot. Which one?"), game),
      h(
        "section",
        { class: "wide" },
        h("h2", {}, `${number(detection.real_visitors)} real visitors, none refused`),
        h(
          "p",
          {},
          "The visitors come from the ",
          h("a", { href: "https://doi.org/10.5281/zenodo.3477932" }, "public log of a university library"),
          ", the attackers from a script. None of them was used to train the model. Every point is one of them, and whoever had a request refused falls to the ground.",
        ),
        crowd(detection),
      ),
      race(benchmark.visitor_during_flood),
      h(
        "section",
        { class: "wide gaps" },
        h("h2", {}, "What still gets through"),
        h("p", {}, "Three patterns that the tests did not stop."),
        h("ul", {}, GAPS.map(([name, text, moments]) => h("li", {}, h("strong", {}, name), h("span", {}, text), rhythm(moments)))),
        h("p", {}, h("a", { class: "button", href: "#/results" }, "All results and limits")),
      ),
      h(
        "section",
        { class: "wide" },
        h("h2", {}, "How a request passes through"),
        h(
          "picture",
          {},
          h("source", { media: "(max-width: 640px)", srcset: "images/architecture-phone.svg", width: 328, height: 450 }),
          h("img", {
            class: "diagram",
            src: "images/architecture.svg",
            width: 1000,
            height: 430,
            loading: "lazy",
            alt: "The client sends HTTP to the proxy, which forwards it to the web server or refuses it with 429 or 403. Beside that, the proxy sends eight numbers per client to the model worker twice a second and gets scores back. The console reads the state over a separate port.",
          }),
        ),
        h("dl", { class: "parts" }, FEATURES.map(([title, text]) => h("div", {}, h("dt", {}, title), h("dd", {}, text)))),
        h(
          "p",
          { class: "row" },
          h("a", { class: "button main-action", href: "#/console" }, "Send an attack in the console"),
          h("a", { class: "button", href: "#/guide" }, "Run it on your computer"),
        ),
        h(
          "p",
          { class: "source" },
          `Measured on ${measured} on a laptop with ${computer(benchmark.computer)}. The proxy adds ${number(added, 2)} ms to a single request.`,
        ),
      ),
    ],
    leave: scene.leave,
  };
}

/** A sketch of when the requests come, in hundredths of the width. */
function rhythm(moments) {
  const line = h("div", { class: "rhythm", "aria-hidden": "true" }, moments.map(() => h("i", {})));
  moments.forEach((at, i) => (line.children[i].style.left = `${at}%`));
  return line;
}

/** How long a visitor waits for one answer, as three lights that cross the page. On a phone there is no way to cross, so they grow into bars. */
function race(during) {
  const rows = [
    ["Quiet shop", during["no flood"], "people"],
    ["Flood, no proxy", during.flood, "bots"],
    ["Flood, with IntelliShield", during["flood, with proxy"], "people"],
  ].map(([name, measured, look]) => {
    const ms = measured.visitor_p50_ms.median;
    const light = h("i", { class: look });
    const element = h("div", { class: "lane" }, h("span", {}, name), h("div", { class: "track" }, light), h("strong", {}, `${number(ms, 1)} ms`));
    return { ms, light, element };
  });
  const longest = Math.max(...rows.map(({ ms }) => ms));
  for (const { light, ms } of rows) light.style.setProperty("--share", ms / longest);
  const run = () => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const { light, ms } of rows) {
      if (matchMedia("(max-width: 640px)").matches) {
        light.animate([{ transform: "scaleX(0)" }, { transform: "none" }], { duration: ms * SLOWER });
        continue;
      }
      const way = light.parentElement.clientWidth - light.clientWidth;
      light.animate([{ transform: "none" }, { transform: `translateX(${way}px)` }], { duration: ms * SLOWER, fill: "forwards" });
    }
  };
  const element = h(
    "section",
    { class: "wide race" },
    h("h2", {}, "Somebody floods the shop. The others barely notice"),
    h("p", {}, `The time until a visitor has an answer, median of the measured rounds, shown ${SLOWER} times slower.`),
    h("div", { class: "lanes" }, rows.map((row) => row.element)),
    h("button", { type: "button", onclick: run }, "Run it again"),
  );
  const watcher = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return;
      watcher.disconnect();
      run();
    },
    { threshold: 0.6 },
  );
  watcher.observe(element.querySelector(".lanes"));
  return element;
}

const GAPS = [
  ["Careful scraper", "It pauses at random, like a person who reads.", [1, 9, 13, 27, 31, 46, 52, 71, 76, 94]],
  ["Patient password guesser", "It tries once every few seconds.", [6, 35, 64, 93]],
  ["Flood from very many addresses", "Each address sends too little to stand out.", Array.from({ length: 50 }, (_, i) => i * 2 + 0.5)],
];

const FEATURES = [
  [
    "Judges behaviour",
    "Eight numbers per client over the last five seconds: request rate, rhythm, variety of the paths, body sizes, methods, share of 4xx answers and changing user agents. Four fixed rules and an Isolation Forest turn them into a score.",
  ],
  [
    "Slows down before it blocks",
    "From a score of 0.65 the rate limit shrinks fast, down to a hundredth. Only a fixed rule can block, and only after two evaluations in a row. The model alone can slow a client down but never shut it out.",
  ],
  ["Never waits for the model", "Scoring runs beside the traffic twice a second. If the model worker is down, the fixed rules go on alone."],
  [
    "Holds against broken and hostile requests",
    "Slow heads and bodies are cut off, huge heads and bodies refused, requests with two lengths rejected, and connections per address limited. Each of these has a test that talks to a real proxy over a socket.",
  ],
];
