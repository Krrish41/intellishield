// "Which one is the bot?" Four clients as strips of light, one line for each request.

import { h, number } from "./dom.js";
import { Simulation } from "./simulation.js";
import { loadForest } from "./source.js";
import { addressOf, KINDS } from "./traffic.js";

const SECONDS = 12;
/** The bot of each round. The last one gets past the proxy as well. */
const ROUNDS = ["scraper", "password guesser", "careful scraper"];
const PEOPLE = ["visitor", "poller", "visitor"];
const REASONS = {
  scraper: "Its pauses are all the same length.",
  "password guesser": "It only tries passwords, and they are all wrong.",
  "careful scraper": "It pauses at random and calls itself a browser.",
};

const kindOf = (id) => KINDS.find((kind) => kind.id === id);

export async function strips() {
  const forest = await loadForest();
  const list = h("div", { class: "strips" });
  const verdict = h("p", { class: "strips-verdict", role: "status" }, `Twelve seconds of four visitors to a shop. Every line is one request.`);
  const next = h("button", { type: "button", hidden: true, onclick: () => play(round + 1) }, "Next four");
  const drawings = new Map();
  const watcher = new ResizeObserver((entries) => entries.forEach(({ target }) => drawings.get(target)?.()));
  let round = 0;

  function play(number_) {
    round = number_;
    const bot = ROUNDS[round % ROUNDS.length];
    const kinds = [...PEOPLE, bot].map((id) => ({ id, sort: Math.random() })).sort((a, b) => a.sort - b.sort);
    drawings.clear();
    watcher.disconnect();
    const rows = kinds.map(({ id }, index) => client(id, index, () => solve(rows, rows[index], bot)));
    list.replaceChildren(...rows.map((row) => row.element));
    next.hidden = true;
    if (round) {
      verdict.textContent = "Four new ones. Which is the bot?";
      rows[0].element.focus();
    }
  }

  function client(id, index, choose) {
    const kind = kindOf(id);
    const simulation = new Simulation(forest);
    let requests = [];
    while (requests.length < 4) requests = kind.make(SECONDS);
    const seen = [];
    simulation.handle = (request) => seen.push({ t: request.t, action: Simulation.prototype.handle.call(simulation, request) });
    simulation.plan(requests, addressOf(kind, index), 0);
    simulation.advance(SECONDS);
    const canvas = h("canvas", { "aria-hidden": "true" });
    const name = h("span", { class: "strip-name" }, `Client ${index + 1}`);
    const element = h("button", { type: "button", class: "strip", onclick: choose }, name, canvas);
    const row = { id, seen, element, name, refused: seen.filter((r) => r.action !== "forward").length, solved: false };
    row.draw = () => draw(canvas, row);
    drawings.set(canvas, row.draw);
    watcher.observe(canvas);
    return row;
  }

  function solve(rows, chosen, bot) {
    for (const row of rows) {
      row.solved = true;
      row.element.disabled = true;
      row.element.classList.toggle("is-bot", row.id === bot);
      row.name.textContent = `${row.id}: ${number(row.refused)} of ${number(row.seen.length)} refused`;
      row.draw();
    }
    const caught = rows.find((row) => row.id === bot);
    verdict.textContent =
      (chosen.id === bot ? "Right. " : `No, that was a harmless ${chosen.id}. `) +
      `The bot is a ${bot}. ${REASONS[bot]} ` +
      (caught.refused ? "The proxy caught it, too." : "The proxy let it through, and that is one of its known gaps.");
    next.hidden = false;
    next.focus({ preventScroll: true });
  }

  play(0);
  return h("div", {}, list, h("div", { class: "strips-foot" }, verdict, next));
}

function draw(canvas, { seen, solved, id }) {
  const ratio = Math.min(devicePixelRatio, 2);
  const width = (canvas.width = Math.round(canvas.clientWidth * ratio));
  const height = (canvas.height = Math.round(canvas.clientHeight * ratio));
  const context = canvas.getContext("2d");
  const style = getComputedStyle(canvas);
  const bot = !kindOf(id).harmless;
  const thick = Math.max(1.5, 1.6 * ratio);
  for (const { t, action } of seen) {
    const refused = solved && action !== "forward";
    context.fillStyle = style.getPropertyValue(solved && bot ? "--bots" : "--people");
    context.globalAlpha = refused ? 0.55 : 0.95;
    const tall = refused ? 0.28 : 1;
    context.fillRect((t / SECONDS) * (width - thick), height * (1 - tall), thick, height * tall);
  }
}
