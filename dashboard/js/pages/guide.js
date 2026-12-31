import { h, table } from "../dom.js";

const RULES = [
  ["Flood", "Over 200 requests per second, or over 40 with little variety in the paths", "0.95, block"],
  ["Failed logins", "At least 8 requests, over half of them POST and over half answered with 4xx", "0.90, block"],
  ["Probing", "At least 20 requests, over 60% answered with 4xx", "0.84, slow down"],
  ["Fixed timer", "At least 10 requests with nearly equal pauses", "0.84, slow down"],
];
const SETTINGS = [
  ["--upstream", "http://127.0.0.1:3000", "Server to protect"],
  ["--bind", "0.0.0.0:8080", "Public port"],
  ["--admin-bind", "127.0.0.1:8081", "Dashboard and its API. Keep it private"],
  ["--burst, --refill", "200, 50", "Requests at once and per second for a normal client"],
  ["--block-secs", "30", "Length of a block"],
  ["--trusted-proxy", "none", "Address whose X-Forwarded-For is believed, for a load balancer in front"],
  ["--max-connections-per-ip", "256", "Open connections per address"],
  ["--max-head, --max-body", "32 KB, 10 MB", "Largest request head and body"],
  ["--head-timeout-ms", "10000", "Time for a complete request head"],
];
const API = [
  ["GET /intellishield/health", "State of the proxy, the model worker and the server behind it"],
  ["GET /intellishield/status", "Totals, latency and the 200 clients with the highest scores"],
  ["GET /intellishield/events", "The latest 150 requests"],
  ["POST /intellishield/reset", "Forgets all clients and lifts all blocks"],
  ["POST /intellishield/simulate", 'Starts generated traffic, for example {"kind": "flood"}'],
];
const LIMITS = [
  ["No TLS. Put it behind something that ends HTTPS, and name that machine with ", h("code", {}, "--trusted-proxy"), "."],
  "HTTP/1.1 only. No WebSocket and no HTTP/2.",
  "It does not look into request bodies, so it finds no SQL injection and no malware.",
  "Clients are told apart by address. An attack from thousands of addresses with a few requests each stays under the limits.",
  "State lives in memory. Two proxies side by side do not know of each other, and a restart forgets all blocks.",
  "The admin port has no login. It is meant for the same computer or a private network.",
];

const columns = (...names) => names.map((name, i) => ({ name, cell: (row) => row[i] }));
const withCode = (rows) => rows.map(([first, ...rest]) => [h("code", {}, first), ...rest]);

export function render() {
  return {
    content: [
      h("h1", {}, "Guide"),
      h("h2", {}, "Run it on your computer"),
      h("p", {}, "With Docker, this starts the proxy, a small demo shop, the model worker and the traffic simulator:"),
      h(
        "pre",
        {},
        "git clone https://github.com/Krrish41/intellishield.git\ncd intellishield\ndocker compose up --build",
      ),
      h(
        "p",
        {},
        "The shop then answers through the proxy on port 8080, and the console with real numbers is on ",
        h("code", {}, "http://localhost:8081/dashboard/"),
        ".",
      ),
      h("h2", {}, "How a client is judged"),
      h(
        "p",
        {},
        "Twice a second the proxy looks at the last five seconds of every client with at least three requests. The higher of two scores counts: that of the rules below and that of the Isolation Forest.",
      ),
      table(columns("Rule", "Fits when", "Score"), RULES),
      h(
        "p",
        {},
        "The proxy's own refusals never count as errors of the client, and neither do 5xx answers, because those are the server's fault.",
      ),
      h("h2", {}, "Settings"),
      table(columns("Option", "Default", "Meaning"), withCode(SETTINGS)),
      h("p", {}, "Every option is listed by ", h("code", {}, "intellishield-proxy --help"), "."),
      h("h2", {}, "Admin API"),
      h(
        "p",
        {},
        "It listens on the admin port only. POST requests need the header ",
        h("code", {}, "x-intellishield-admin"),
        ", which other websites cannot send.",
      ),
      table(columns("Request", "Answer"), withCode(API)),
      h("h2", {}, "What it does not do"),
      h("ul", {}, LIMITS.map((limit) => h("li", {}, limit))),
    ],
  };
}
