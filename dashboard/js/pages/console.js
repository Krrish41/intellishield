import { RateChart } from "../charts.js";
import { capital, h, number, table } from "../dom.js";
import { FEATURES } from "../model.js";
import { RUN_SECONDS } from "../simulation.js";
import { isLive, openSource } from "../source.js";
import { KINDS } from "../traffic.js";

const EVERY_MS = 500;
const STATES = { Clean: "Normal", Monitored: "Watched", Throttled: "Slowed down", Blocked: "Blocked" };
const ACTIONS = { forward: "passed on", throttle: "slowed down", block: "blocked" };
const SHOWN = 50;

export async function render() {
  const source = await openSource();
  const chart = new RateChart();
  const totals = h("p", { class: "source" });
  const problem = h("p", { class: "notice alert", role: "alert", hidden: true });
  const about = h("p", { class: "notice" });
  const message = h("p", { class: "hint", role: "status" });
  const clientBox = h("div");
  const eventBox = h("div");
  const search = h("input", { type: "search", placeholder: "Address", "aria-label": "Filter by address", oninput: draw });
  const state = h(
    "select",
    { "aria-label": "Filter by state", onchange: draw },
    h("option", { value: "" }, "Every state"),
    Object.entries(STATES).map(([value, name]) => h("option", { value }, name)),
  );
  let open = null;
  let last = { clients: [], events: [], history: [], clients_total: 0, totals: { forwarded: 0, throttled: 0, blocked: 0 } };
  let timer;
  let gone = false;

  async function act(action, done) {
    try {
      message.textContent = done(await action());
      await refresh();
    } catch (error) {
      const reason = error instanceof TypeError ? "the proxy doesn't answer" : error.message;
      message.textContent = `That did not work: ${reason}.`;
    }
  }

  async function refresh() {
    try {
      last = await source.read();
      problem.hidden = true;
      chart.show(last.history);
      about.textContent = NOTICES[last.isSample ? "sample" : isLive ? "live" : "simulated"];
      draw();
    } catch {
      if (problem.hidden) {
        const since = new Date().toLocaleTimeString("en-GB");
        problem.textContent = `No answer from the proxy since ${since}. The numbers below are from before. It is asked again every half second.`;
        problem.hidden = false;
      }
    }
  }

  async function loop() {
    await refresh();
    if (!gone) timer = setTimeout(loop, EVERY_MS);
  }

  function draw() {
    const { forwarded, throttled, blocked } = last.totals;
    totals.textContent = `${number(forwarded)} requests reached the server, ${number(throttled)} were slowed down (429), ${number(blocked)} were blocked (403).`;
    const focused = clientBox.contains(document.activeElement) ? document.activeElement.dataset.ip : null;
    clientBox.replaceChildren(clientTable());
    if (focused) clientBox.querySelector(`[data-ip="${focused}"]`)?.focus();
    eventBox.replaceChildren(eventTable());
  }

  function clientTable() {
    const found = last.clients.filter(
      (c) => c.ip.includes(search.value.trim()) && (!state.value || c.tier === state.value),
    );
    if (!last.clients.length) return h("p", { class: "hint" }, "No client in the last minute. Start one above.");
    if (!found.length) {
      return h("p", { class: "hint" }, "No client matches the filter. ", h("button", { onclick: clearFilter }, "Clear the filter"));
    }
    return h(
      "div",
      { class: "table-box" },
      h(
        "table",
        { class: "clients" },
        h("caption", {}, `${number(Math.min(found.length, SHOWN))} of ${number(last.clients_total)} clients, blocked ones first, then by score`),
        h("thead", {}, h("tr", {}, COLUMNS.map(([name, look]) => h("th", { scope: "col", class: look }, name)))),
        h("tbody", {}, found.slice(0, SHOWN).flatMap(clientRows)),
      ),
    );
  }

  function clientRows(client) {
    const isOpen = open === client.ip;
    const toggle = () => {
      open = isOpen ? null : client.ip;
      draw();
    };
    const row = h(
      "tr",
      { onclick: toggle },
      h("th", { scope: "row" }, h("button", { "data-ip": client.ip, "aria-expanded": String(isOpen) }, client.ip)),
      h("td", { class: client.tier === "Blocked" && "alert" }, client.blocked_for ? `Blocked for ${client.blocked_for}\u00a0s` : STATES[client.tier]),
      h("td", { class: "wide-only" }, reason(client)),
      h("td", { class: "number wide-only" }, number(client.score, 2)),
      h("td", { class: "number wide-only" }, number(client.window?.values.request_rate ?? 0, 1)),
      h("td", { class: "number" }, number(client.forwarded)),
      h("td", { class: "number" }, number(client.throttled + client.blocked)),
    );
    if (!isOpen) return [row];
    return [row, h("tr", {}, h("td", { class: "details", colspan: COLUMNS.length }, details(client)))];
  }

  function eventTable() {
    if (!last.events.length) return h("p", { class: "hint" }, "Requests appear here as soon as one arrives.");
    return table(
      [
        { name: "Address", cell: (e) => h("span", { class: "mono address" }, e.ip) },
        { name: "Time", look: "wide-only", cell: (e) => new Date(e.time_ms).toLocaleTimeString("en-GB") },
        { name: "Request", cell: (e) => h("span", { class: "mono" }, `${e.method} ${e.path}`) },
        { name: "Answer", cell: (e) => [e.status, h("span", { class: "wide-only" }, `, ${ACTIONS[e.action]}`)] },
      ],
      last.events.slice(0, 15),
    );
  }

  function clearFilter() {
    search.value = "";
    state.value = "";
    draw();
  }

  const start = (kind) =>
    act(
      () => source.start(kind.id),
      (ip) => `${ip} sends as "${kind.id}" for ${RUN_SECONDS} seconds.`,
    );
  const buttons = (harmless) =>
    h(
      "div",
      { class: "kinds" },
      KINDS.filter((kind) => Boolean(kind.harmless) === harmless).map((kind) =>
        h("button", { onclick: () => start(kind) }, capital(kind.id), h("small", {}, kind.about)),
      ),
    );

  loop();
  return {
    content: [
      h("h1", {}, "Console"),
      about,
      problem,
      h("h2", {}, "Start a client"),
      h("h3", {}, "Harmless"),
      buttons(true),
      h("h3", {}, "Attacks"),
      buttons(false),
      h(
        "div",
        { class: "row" },
        h("button", { onclick: () => act(source.stop, () => "All traffic stopped.") }, "Stop the traffic"),
        h("button", { onclick: () => act(source.reset, () => "All clients forgotten and all blocks lifted.") }, "Forget all clients"),
      ),
      message,
      chart.element,
      totals,
      h("h2", {}, "Clients"),
      h("div", { class: "row" }, search, state),
      clientBox,
      h("h2", {}, "Latest requests"),
      eventBox,
    ],
    leave() {
      gone = true;
      clearTimeout(timer);
    },
  };
}

const NOTICES = {
  live: "These are the numbers of the running proxy. The buttons start generated traffic, if the proxy was started with the simulator.",
  sample: "Sample data. No request has reached the proxy yet, so generated clients fill this page. The first real request replaces them.",
  simulated:
    "Simulation with sample data. There is no proxy behind this public page, so the clients are made up in your browser and nothing is sent anywhere. Rules, model and rate limits are those of the real proxy. Run it on your computer to see real requests here.",
};

const COLUMNS = [
  ["Address"],
  ["State"],
  ["Reason", "wide-only"],
  ["Score", "number wide-only"],
  ["Requests/s", "number wide-only"],
  ["Passed", "number"],
  ["Refused", "number"],
];

function reason(client) {
  const rule = client.blocked_by ?? client.window?.rule;
  if (rule) return `Rule: ${rule}`;
  return client.score >= 0.5 ? "Model: unusual" : "";
}

function details(client) {
  const { values, model_score: byModel, samples } = client.window ?? {};
  const facts = [
    ...(values ? FEATURES.map((f) => [f.name, number(values[f.key], f.max > 100 ? 1 : 2)]) : []),
    ["Score of the model", byModel == null ? "none" : number(byModel, 2)],
    ["Requests looked at", samples === undefined ? "too few" : number(samples)],
    ["Requests at once allowed", number(client.capacity)],
    ["Requests per second allowed", number(client.refill_rate, 1)],
  ];
  return h(
    "dl",
    { class: "facts" },
    facts.map(([name, value]) => h("div", {}, h("dt", {}, name), h("dd", {}, value))),
  );
}
