import { bars } from "../charts.js";
import { computer, date, h, number, table } from "../dom.js";
import { loadJson } from "../source.js";

const NAMES = {
  "real library visitor": "Library visitors (real)",
  visitor: "Shop visitors",
  office: "Offices behind one address",
  poller: "Apps on a timer",
  flood: "Floods",
  scraper: "Scrapers",
  "careful scraper": "Careful scrapers",
  "password guesser": "Password guessers",
  "slow password guesser": "Slow password guessers",
  "path prober": "Path probers",
};
const TARGETS = { direct: "Without a proxy", nginx: "NGINX", intellishield: "IntelliShield" };
const WAYS = { bucket: "Plain rate limit", rules: "With the rules", model: "With the model", both: "Rules and model" };

export async function render() {
  const [detection, benchmark] = await Promise.all([loadJson("data/detection.json"), loadJson("data/benchmark.json")]);
  return { content: [h("h1", {}, "Results"), ...refusals(detection), ...cost(benchmark), ...flood(benchmark)] };
}

function refusals(report) {
  const rows = Object.entries({ ...report.harmless, ...report.attacks });
  const { rules, both } = report.overall;
  const visitors = report.real_visitors;
  const wronged = both.visitors_with_refusals;
  const missed = both.attackers_with_refusals - rules.attackers_with_refusals;
  return [
    h("h2", {}, "Who gets refused"),
    h(
      "p",
      {},
      `${number(report.attackers)} generated attackers and ${number(visitors)} real visitors of a university library were replayed through the same steps as in the proxy. ${number(both.attackers_with_refusals)} attackers (${number(both.recall_percent, 1)}%) and ${wronged} real visitors had at least one request refused. Nothing was tuned on these clients, and the visitors are from later days than those the model was trained on.`,
    ),
    bars(
      rows.map(([kind, row]) => ({
        name: NAMES[kind],
        value: row.both.requests_refused_percent,
        accent: kind in report.attacks,
        note: `${NAMES[kind]}: ${number(row.both.requests_refused_percent, 1)}% of ${number(row.requests)} requests refused, ${row.both.clients_with_a_refusal} of ${number(row.clients)} clients affected`,
      })),
      {
        title: "Floods and fast password guessers are mostly refused, careful attackers are not",
        unit: "%",
        digits: 1,
        max: 100,
      },
    ),
    table(
      [
        { name: "Clients", cell: ([kind]) => NAMES[kind] },
        { name: "Number", cell: ([, row]) => number(row.clients), numeric: true },
        ...Object.entries(WAYS).map(([way, name]) => ({
          name,
          cell: ([, row]) => `${number(row[way].requests_refused_percent, 1)}%`,
          look: way === "both" ? "number" : "number wide-only",
        })),
        { name: "Limit lowered for", cell: ([, row]) => number(row.both.clients_slowed_or_blocked), numeric: true },
        { name: "after", cell: ([, row]) => firstAction(row.both), look: "number wide-only" },
      ],
      rows,
      "Share of requests refused, by what decides. The last part counts the clients that got a smaller limit, with the median time until then. Whoever stays under the smaller limit loses no request.",
    ),
    h("h3", {}, "What a false alarm costs"),
    h(
      "p",
      {},
      `A visitor who is slowed down gets error 429 and can go on after a pause. Only the rules for floods and failed logins block, for 30 seconds. With ${wronged} of ${number(visitors)} real visitors refused, the true share could still be as high as about ${number(300 / visitors, 1)}% (95% confidence, rule of three).`,
    ),
    h("h3", {}, "What the model adds"),
    h(
      "p",
      {},
      `${missed ? `The model led to refusals for ${missed} attackers whom the rules had missed.` : "In this test the model refused nobody whom the rules had missed."} It does rank attackers higher: the area under the ROC curve of the highest score per client is ${number(both.roc_auc_of_highest_score, 2)} with the model and ${number(rules.roc_auc_of_highest_score, 2)} without. That helps someone who watches the console.`,
    ),
    h("h3", {}, "What this test cannot show"),
    h(
      "p",
      {},
      `The attacks come from a script of this project, so real attackers may behave differently. The library is one website with few logins. The limits of ${number(report.burst)} requests at once and ${number(report.refill_per_second)} per second fit the demo shop and have to be chosen for each site.`,
    ),
    h(
      "p",
      { class: "source" },
      `Measured on ${date(report.measured)} with `,
      h("code", {}, report.script),
      ". Visitors: Lagopoulos and Tsoumakas, ",
      h("a", { href: "https://doi.org/10.5281/zenodo.3477932" }, "Web robot detection, Server logs"),
      ", CC BY 4.0. Addresses that named themselves a robot were left out.",
    ),
  ];
}

const firstAction = ({ median_seconds_to_first_action: seconds }) =>
  seconds === null ? "" : `${number(seconds, 1)} s`;

const span = (value, digits) => `${number(value.lowest, digits)} to ${number(value.highest, digits)}`;
const range = (value, digits) => [
  `${number(value.median, digits)} `,
  h("span", { class: "range" }, `(${span(value, digits)})`),
];

function cost(report) {
  const rows = Object.entries(TARGETS).map(([key, name]) => ({ key, name, ...report.overhead[key] }));
  const { direct, nginx, intellishield } = report.overhead;
  const added = (row) => row.p50_ms_one_at_a_time.median - direct.p50_ms_one_at_a_time.median;
  const share = (100 * intellishield.requests_per_second.median) / nginx.requests_per_second.median;
  return [
    h("h2", {}, "What the proxy costs"),
    h(
      "p",
      {},
      `One request takes ${number(added(intellishield), 2)} ms longer through IntelliShield and ${number(added(nginx), 2)} ms longer through NGINX. At full load IntelliShield passes ${number(share)}% of what NGINX passes on the same two CPUs. NGINX only forwards here, while IntelliShield also counts, scores and limits 10,000 clients.`,
    ),
    bars(
      rows.map((row) => ({
        name: row.name,
        value: row.requests_per_second.median,
        accent: row.key === "intellishield",
        note: `${row.name}: ${span(row.requests_per_second, 0)} requests per second`,
      })),
      { title: "Requests per second at full load", unit: " /s" },
    ),
    table(
      [
        { name: "Way", cell: (row) => row.name },
        { name: "Requests per second", cell: (row) => range(row.requests_per_second, 0), numeric: true },
        { name: "One at a time, median (ms)", cell: (row) => range(row.p50_ms_one_at_a_time, 3), numeric: true },
        { name: "One at a time, slowest 1% (ms)", cell: (row) => range(row.p99_ms_one_at_a_time, 3), look: "number wide-only" },
        { name: "Full load, slowest 1% (ms)", cell: (row) => range(row.p99_ms_at_full_load, 2), look: "number wide-only" },
      ],
      rows,
      `Median of ${report.rounds} rounds, in brackets the lowest and highest round.`,
    ),
    source(report),
  ];
}

function flood(report) {
  const cases = report.visitor_during_flood;
  const wait = (name) => number(cases[name].visitor_p50_ms.median, 1);
  return [
    h("h2", {}, "What a visitor feels during a flood"),
    h(
      "p",
      {},
      `One address floods the demo shop over 64 connections while 20 visitors browse it. Without the proxy they wait ${wait("flood")} ms for an answer, with it ${wait("flood, with proxy")} ms. None of them was refused. The proxy had three seconds to notice the flood before the measurement began.`,
    ),
    table(
      [
        { name: "Case", cell: ([name]) => name },
        { name: "Visitors wait, median (ms)", cell: ([, row]) => range(row.visitor_p50_ms, 2), numeric: true },
        { name: "Slowest 1% (ms)", cell: ([, row]) => range(row.visitor_p99_ms, 1), numeric: true },
        { name: "Requests of the visitors", cell: ([, row]) => number(row.visitor_requests), look: "number wide-only" },
      ],
      [
        ["No flood, no proxy", cases["no flood"]],
        ["Flood, no proxy", cases.flood],
        ["Flood, with IntelliShield", cases["flood, with proxy"]],
      ],
      `Median of ${report.rounds} rounds, same computer and script as above.`,
    ),
  ];
}

const source = (report) =>
  h(
    "p",
    { class: "source" },
    `Measured on ${date(report.measured)} on a laptop with ${computer(report.computer)}, in containers (${report.system}). ${report.setup}. `,
    h("code", {}, report.script),
  );
