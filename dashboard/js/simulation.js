// A proxy in the browser for the public page, where no real one is running. It gives the same
// answers as the admin API of the proxy, computed with the same rules and the same model.

import * as model from "./model.js";
import { addressOf, KINDS } from "./traffic.js";

export const RUN_SECONDS = 15;
const SCORE_EVERY = 0.5;
const KEEP_EVENTS = 150;
const KEEP_SECONDS = 62;
/** What the console shows before anybody pressed a button: kind and seconds ago. */
const SAMPLE = [
  ["office", 50], ["visitor", 45], ["flood", 40], ["poller", 34], ["password guesser", 28],
  ["visitor", 24], ["scraper", 18], ["careful scraper", 16], ["path prober", 12],
];

export class Simulation {
  constructor(forest) {
    this.forest = forest;
    this.started = 0;
    this.reset(0);
  }

  /** Plays the sample clients up to `now`, so that lists and chart are filled from the start. */
  playSample(now) {
    this.reset(now - 50);
    for (const [kind, ago] of SAMPLE) this.start(kind, now - ago);
    this.advance(now);
  }

  reset(now) {
    this.clients = new Map();
    this.history = [];
    this.recent = [];
    this.due = [];
    this.totals = { forwarded: 0, throttled: 0, blocked: 0 };
    this.nextScore = now;
  }

  start(id, now) {
    const kind = KINDS.find((k) => k.id === id);
    const ip = addressOf(kind, ++this.started);
    this.plan(kind.make(RUN_SECONDS), ip, now);
    return ip;
  }

  /** Lets an address send these requests, their times counted from `now`. */
  plan(requests, ip, now) {
    for (const request of requests) this.due.push({ ...request, ip, t: now + request.t });
    this.due.sort((a, b) => a.t - b.t);
  }

  stop() {
    this.due = [];
  }

  /** Handles everything that is due until `now` (seconds). */
  advance(now) {
    let handled = 0;
    while (true) {
      const request = this.due[handled];
      const nextRequest = request && request.t <= now ? request.t : Infinity;
      if (this.nextScore <= Math.min(nextRequest, now)) {
        this.scoreAll(this.nextScore);
        this.history.push({ now: this.nextScore, ...this.totals });
        while (this.history[0].now < this.nextScore - KEEP_SECONDS) this.history.shift();
        this.nextScore = Math.max(this.nextScore + SCORE_EVERY, now - KEEP_SECONDS);
      } else if (nextRequest < Infinity) {
        this.handle(request);
        handled++;
      } else {
        break;
      }
    }
    this.due.splice(0, handled);
  }

  handle(request) {
    const { ip, t } = request;
    if (!this.clients.has(ip)) this.clients.set(ip, newClient(ip, t));
    const client = this.clients.get(ip);
    client.seen = t;
    if (client.blockedUntil !== null && t >= client.blockedUntil) {
      Object.assign(client, { blockedUntil: null, strikes: 0, score: 0, tier: "Clean", share: 1, tokens: 1, refilled: t });
    }

    let action = "block";
    if (client.blockedUntil === null) {
      const capacity = Math.max(1, model.BURST * client.share);
      client.tokens = Math.min(capacity, client.tokens + (t - client.refilled) * model.REFILL * client.share);
      client.refilled = t;
      action = client.tokens >= 1 ? "forward" : "throttle";
      if (action === "forward") client.tokens -= 1;
    }
    const count = { forward: "forwarded", throttle: "throttled", block: "blocked" }[action];
    client[count]++;
    this.totals[count]++;
    const status = { forward: request.status, throttle: 429, block: 403 }[action];
    client.window.push({ ...request, answered: action === "forward" });
    this.recent.unshift({ time_ms: performance.timeOrigin + t * 1000, ip, method: request.method, path: request.path, status, action });
    this.recent.length = Math.min(this.recent.length, KEEP_EVENTS);
    return action;
  }

  scoreAll(now) {
    for (const [ip, client] of this.clients) {
      while (client.window.length && now - client.window[0].t > model.WINDOW_SECONDS) client.window.shift();
      if (now - client.seen > 60 && !(client.blockedUntil > now)) {
        this.clients.delete(ip);
        continue;
      }
      const values = model.features(client.window);
      const samples = client.window.length;
      const blocked = client.blockedUntil !== null && now < client.blockedUntil;
      if (!values) {
        client.view = null;
        if (!blocked) Object.assign(client, { score: 0, strikes: 0, tier: "Clean", share: 1, blockedUntil: null });
        continue;
      }
      const { score: byRule, rule } = model.ruleScore(values, samples);
      const byModel = this.forest.score(values);
      const score = Math.max(byRule, byModel);
      client.view = {
        values: Object.fromEntries(model.FEATURES.map(({ key }, i) => [key, values[i]])),
        samples,
        model_score: byModel,
        rule,
      };
      client.score = score;
      client.strikes = score >= model.BLOCK_AT ? client.strikes + 1 : 0;
      if (client.strikes >= model.BLOCK_AFTER) {
        client.tier = "Blocked";
        client.blockedUntil = now + model.BLOCK_SECONDS;
        client.blockedBy = rule;
      } else if (!blocked) {
        client.blockedUntil = null;
        client.tier = model.tierOf(score);
        client.share = model.bucketShare(score);
      }
    }
  }

  status(now) {
    const clients = [...this.clients.values()].map((c) => {
      const left = c.blockedUntil === null ? 0 : Math.max(0, Math.ceil(c.blockedUntil - now));
      return {
        ip: c.ip,
        tier: c.tier === "Blocked" && left === 0 ? "Clean" : c.tier,
        score: c.score,
        capacity: left ? 0 : Math.max(1, model.BURST * c.share),
        refill_rate: left ? 0 : model.REFILL * c.share,
        blocked_for: left,
        blocked_by: left ? c.blockedBy : null,
        forwarded: c.forwarded,
        throttled: c.throttled,
        blocked: c.blocked,
        window: c.view,
      };
    });
    clients.sort((a, b) => (b.blocked_for > 0) - (a.blocked_for > 0) || b.score - a.score);
    return { totals: { ...this.totals }, clients, clients_total: clients.length, events: this.recent, history: this.history };
  }
}

function newClient(ip, t) {
  return {
    ip, tier: "Clean", score: 0, tokens: model.BURST, share: 1, refilled: t, seen: t, blockedUntil: null,
    strikes: 0, forwarded: 0, throttled: 0, blocked: 0, window: [], view: null,
  };
}
