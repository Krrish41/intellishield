// Where the console gets its numbers: from the proxy that serves this page, or from the simulation.

import { Simulation } from "./simulation.js";
import { Forest } from "./model.js";

/** The proxy serves the dashboard under /dashboard/. Everywhere else there is no proxy to ask. */
export const isLive = location.pathname.startsWith("/dashboard/");

export async function loadJson(path) {
  const answer = await fetch(path);
  if (!answer.ok) throw new Error(`${path}: ${answer.status}`);
  return answer.json();
}

let forest;
export function loadForest() {
  forest ??= loadJson("data/forest.json").then((data) => new Forest(data));
  return forest;
}

async function post(path, body) {
  const answer = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-intellishield-admin": "1" },
    body: body && JSON.stringify(body),
  });
  const content = await answer.json();
  if (!answer.ok) throw new Error(content.error);
  return content;
}

const seconds = () => performance.now() / 1000;
let history = [];
let sample;

const live = {
  /** Before the first request there is nothing to see, so sample clients stand in, marked as such. */
  async read() {
    const [status, events] = await Promise.all([loadJson("/intellishield/status"), loadJson("/intellishield/events")]);
    const { forwarded, throttled, blocked } = status.totals;
    if (forwarded + throttled + blocked === 0) {
      sample ??= loadForest().then((model) => {
        const simulation = new Simulation(model);
        simulation.playSample(seconds());
        return { ...simulation.status(seconds()), isSample: true };
      });
      return sample;
    }
    // A restarted proxy counts from zero again.
    if (history.length && forwarded < history.at(-1).forwarded) history = [];
    history.push({ now: seconds(), ...status.totals });
    while (history[0].now < seconds() - 62) history.shift();
    return { ...status, events, history };
  },
  start: async (kind) => (await post("/intellishield/simulate", { kind })).client,
  stop: () => post("/intellishield/simulate", { kind: "stop" }),
  reset: () => post("/intellishield/reset"),
};

async function simulated() {
  const simulation = new Simulation(await loadForest());
  simulation.playSample(seconds());
  return {
    async read() {
      simulation.advance(seconds());
      return simulation.status(seconds());
    },
    start: async (kind) => simulation.start(kind, seconds()),
    stop: async () => simulation.stop(),
    reset: async () => simulation.reset(seconds()),
  };
}

let source;
/** One source for the whole visit, so that the console keeps its clients when the page changes. */
export function openSource() {
  source ??= isLive ? Promise.resolve(live) : simulated();
  return source;
}
