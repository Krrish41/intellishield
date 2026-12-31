// node --test
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BLOCK_SECONDS, bucketShare, features, Forest, ruleScore } from "../dashboard/js/model.js";
import { Simulation } from "../dashboard/js/simulation.js";
import { KINDS } from "../dashboard/js/traffic.js";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const forest = new Forest(read("../dashboard/data/forest.json"));

test("shared cases give the expected features and rules", () => {
  for (const { name, events, features: expected, rule_score } of read("fixtures/feature_cases.json")) {
    const values = features(events);
    expected.forEach((value, i) => assert.ok(Math.abs(values[i] - value) < 1e-6, `${name}, feature ${i}: ${values[i]}`));
    assert.equal(ruleScore(values, events.length).score, rule_score, name);
  }
});

test("the model gives the same scores as in Python", () => {
  const cases = read("fixtures/score_cases.json");
  assert.ok(cases.length >= 50);
  for (const { features: values, score } of cases) assert.ok(Math.abs(forest.score(values) - score) < 1e-6, `${values}`);
});

test("the limit shrinks as in the proxy", () => {
  assert.equal(bucketShare(0.64), 1);
  assert.ok(Math.abs(bucketShare(0.75) - 0.25) < 1e-9);
  assert.equal(bucketShare(0.85), 0.01);
});

function run(id, seconds = 20) {
  const simulation = new Simulation(forest);
  const ip = simulation.start(id, 0);
  let blockedOnce = false;
  for (let now = 0; now <= seconds; now += 0.5) {
    simulation.advance(now);
    blockedOnce ||= simulation.status(now).clients.some((c) => c.ip === ip && c.tier === "Blocked");
  }
  return { ...simulation.status(seconds), blockedOnce };
}

test("the simulation blocks floods and password guessers", () => {
  for (const id of ["flood", "password guesser"]) {
    const { totals, blockedOnce } = run(id);
    assert.ok(blockedOnce, id);
    assert.ok(totals.blocked > totals.forwarded, `${id}: ${JSON.stringify(totals)}`);
  }
});

test("the simulation refuses nothing to harmless clients", () => {
  for (const { id } of KINDS.filter((k) => k.harmless)) {
    for (let n = 0; n < 20; n++) {
      const { totals } = run(id);
      assert.equal(totals.throttled + totals.blocked, 0, id);
    }
  }
});

test("a block ends", () => {
  const simulation = new Simulation(forest);
  simulation.start("flood", 0);
  simulation.advance(16);
  assert.equal(simulation.status(16).clients[0].tier, "Blocked");
  simulation.advance(16 + BLOCK_SECONDS + 6);
  assert.equal(simulation.status(16 + BLOCK_SECONDS + 6).clients[0].tier, "Clean");
});

test("the sample fills the lists and the chart", () => {
  const simulation = new Simulation(forest);
  simulation.playSample(1000);
  const { clients, events, history, totals } = simulation.status(1000);
  assert.ok(clients.some((c) => c.tier === "Blocked") && clients.some((c) => c.tier === "Clean"));
  assert.ok(events.length > 50 && history.length > 80);
  assert.ok(totals.forwarded > 0 && totals.throttled > 0 && totals.blocked > 0);
});