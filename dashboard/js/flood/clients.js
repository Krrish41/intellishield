// The clients of the flood. Every light is one request that went through the rules and the model.

import { bucketShare, THROTTLE_AT } from "../model.js";
import { Simulation } from "../simulation.js";
import { addressOf, KINDS } from "../traffic.js";
import { OUTCOMES, YOU, YOUR_RATE } from "./shared.js";

const RUN = 12;
const YOUR_ADDRESS = "192.0.2.1";
const PEOPLE = [["visitor", 10], ["office", 3], ["poller", 4]];
/** Who joins when the lever goes up, in this order. */
const ATTACKERS = [
  "flood", "scraper", "flood", "password guesser", "flood", "path prober", "flood", "scraper", "flood", "password guesser",
  "flood", "path prober", "flood", "scraper", "flood", "flood", "password guesser", "flood",
];

const kindOf = (id) => KINDS.find((kind) => kind.id === id);

export class Flood extends Simulation {
  constructor(forest) {
    super(forest);
    this.senders = [];
    this.lights = [];
    this.level = 0;
    this.clock = 0;
    this.yourNext = 0;
  }

  begin(level, now) {
    this.reset(now);
    this.clock = now;
    for (const [id, count] of PEOPLE) for (let n = 0; n < count; n++) this.join(id, n, -Math.random() * RUN);
    this.setLevel(level);
  }

  join(id, number, begins = 0) {
    const kind = kindOf(id);
    this.senders.push({ kind, ip: addressOf(kind, number), until: this.clock + begins });
  }

  /** Level 0 to 1 */
  setLevel(level) {
    this.level = level;
    const wanted = Math.round(level * ATTACKERS.length);
    const present = this.senders.filter((s) => !s.kind.harmless);
    for (const sender of present.slice(wanted)) {
      this.senders.splice(this.senders.indexOf(sender), 1);
      this.due = this.due.filter((request) => request.ip !== sender.ip);
    }
    for (let n = present.length; n < wanted; n++) {
      this.join(ATTACKERS[n], ATTACKERS.slice(0, n).filter((id) => id === ATTACKERS[n]).length);
    }
  }

  /** What you send, evenly spaced like the requests of a script. */
  yours(count) {
    const request = { method: "GET", path: "/api/v1/products", ua: "you", body: 0, status: 200 };
    const first = Math.max(this.clock, this.yourNext);
    this.plan(Array.from({ length: count }, (_, n) => ({ ...request, t: n / YOUR_RATE })), YOUR_ADDRESS, first);
    this.yourNext = first + count / YOUR_RATE;
  }

  forgive() {
    this.clients.delete(YOUR_ADDRESS);
  }

  handle(request) {
    const action = super.handle(request);
    const you = request.ip === YOUR_ADDRESS;
    const harmless = request.ip.startsWith("198.");
    const [y, z, spread] = you ? [0, 0, 0] : lane(request.ip, harmless);
    this.lights.push(request.t, you ? YOU : harmless ? 0 : 1, OUTCOMES.indexOf(action), y, z, spread, Math.random());
    return action;
  }

  advance(until) {
    for (const sender of this.senders) {
      if (sender.until < until) {
        const begins = Math.max(sender.until, this.clock - RUN);
        this.plan(sender.kind.make(RUN).filter((r) => begins + r.t >= this.clock), sender.ip, begins);
        sender.until = begins + RUN;
      }
    }
    super.advance(until);
    this.clock = until;
  }

  you() {
    const client = this.clients.get(YOUR_ADDRESS);
    if (!client) return null;
    const left = client.blockedUntil === null ? 0 : Math.max(0, client.blockedUntil - this.clock);
    return {
      score: client.score,
      rule: left ? client.blockedBy : client.view?.rule ?? null,
      slowed: client.score >= THROTTLE_AT,
      share: bucketShare(client.score),
      blockedFor: left,
      sent: client.forwarded + client.throttled + client.blocked,
      passed: client.forwarded,
    };
  }
}

/** Every address has its own place, so that a flood is a jet and people are spread out. */
function lane(ip, harmless) {
  let hash = 2166136261;
  for (const letter of ip) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619);
  const a = ((hash >>> 0) % 997) / 997;
  const b = ((hash >>> 10) % 991) / 991;
  return harmless ? [a * 2 - 1, b * 2 - 1, 0.55] : [a * 1.7 - 0.85, b * 1.7 - 0.85, 0.07];
}
