// The first view of the site: the scene, the lever for the attack, and your own requests.

import { h, number } from "../dom.js";
import { Scene } from "./scene.js";
import { FIELDS, LEAD, YOU, YOUR_RATE } from "./shared.js";

const START_LEVEL = 0.45;
/** Whoever holds longer than this sends like a script */
const HOLD_MS = 220;
/** If one picture takes longer than this, a still one is shown */
const TOO_SLOW_MS = 80;
const NAMES = { flood: "that many requests for one page is a flood", "fixed timer": "no person is that regular" };

export function flood() {
  const canvas = h("canvas", { "aria-hidden": "true" });
  const lever = h("input", { type: "range", id: "lever", min: 0, max: 100, step: 1, value: START_LEVEL * 100 });
  const speed = h("output", { for: "lever" }, "\u00a0");
  const people = h("dd", {}, "0");
  const bots = h("dd", {}, "0");
  const button = h("button", { type: "button", class: "send" }, "Hold to send requests");
  const answer = h("p", { class: "you", role: "status" }, "Try to get through. Click like a person, or hold like a bot.");
  const again = h("button", { type: "button", class: "quiet", hidden: true }, "Come back with a new address");
  const origin = "Simulation with generated clients in your browser, with the rules, the model and the limits of the real proxy.";
  const note = h("p", { class: "flood-note" }, "Every light is one request, and a window lights up when one reaches the server. " + origin);
  const element = h(
    "section",
    { class: "flood" },
    canvas,
    h(
      "div",
      { class: "flood-title" },
      h("h1", {}, h("span", {}, "People pass."), " ", h("span", {}, "Bots bounce.")),
      h("p", {}, "IntelliShield is a reverse proxy in Rust. It slows down web clients that behave like bots and blocks floods and password guessing."),
    ),
    h(
      "div",
      { class: "flood-panel" },
      h("div", { class: "lever" }, h("label", { for: "lever" }, "Attack"), lever, speed),
      h("dl", {}, h("div", {}, h("dt", {}, "Requests of people refused"), people), h("div", {}, h("dt", {}, "Requests of bots refused"), bots)),
      h("div", { class: "yours" }, button, again, answer),
    ),
    note,
  );

  let calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let scene;
  try {
    scene = new Scene(canvas);
    calm ||= scene.slow;
  } catch {
    note.textContent = "The picture needs WebGL 2, which this browser does not offer. The lever and the numbers work without it. " + origin;
  }

  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.postMessage({ forest: new URL("../../data/forest.json", import.meta.url).href, level: START_LEVEL });

  const waiting = [];
  const count = { people: 0, bots: 0 };
  let recent = [];
  let now = 0;
  let before = 0;
  let asked = -9;
  let busy = false;
  let holding = false;
  /** Whether you have sent like a script since your last new address */
  let held = false;
  let pressed = 0;
  let owed = 0;
  let you = null;
  let visible = true;
  let frame = 0;
  let written = 0;
  let timer = 0;
  let measured = false;
  let redraw = false;

  const ask = (more = {}) => {
    busy = true;
    asked = now;
    worker.postMessage({ until: now + LEAD + 0.35, ...more });
  };
  worker.onmessage = ({ data }) => {
    busy = false;
    if (data.lights.length) {
      scene?.add(data.lights);
      waiting.push(data.lights);
      waiting.at(-1).at = 0;
      if (!measured && scene && !calm) {
        measured = true;
        calm = scene.drawingTime(LEAD) >= TOO_SLOW_MS;
        if (calm) newPicture();
        run();
      }
    }
    you = data.you;
    if (redraw && data.at >= now) {
      redraw = false;
      arrivals();
      if (scene) scene.pressure = lever.value / 150;
      scene?.draw(now, 0.016);
    }
  };
  worker.onerror = () => {
    answer.textContent = "The simulation could not be loaded. Check the connection and load the page again.";
    measured = true;
    run();
  };

  /** Counts a request when its light reaches the shield, not before. */
  function arrivals() {
    while (waiting.length) {
      const lights = waiting[0];
      while (lights.at < lights.length && lights[lights.at] <= now) {
        const [time, who, outcome, y, z, spread, seed] = lights.subarray(lights.at, (lights.at += FIELDS));
        recent.push(time);
        if (outcome > 0 && who !== YOU) count[who === 0 ? "people" : "bots"]++;
        scene?.arrive(time, who, outcome, y, z, spread, seed);
      }
      if (lights.at < lights.length) break;
      waiting.shift();
    }
  }

  function write() {
    recent = recent.filter((time) => time > now - 1);
    speed.textContent = `${number(recent.length)} requests per second`;
    people.textContent = number(count.people);
    bots.textContent = number(count.bots);
    if (scene) scene.pressure += (Math.min(1, recent.length / 1800) - scene.pressure) * 0.25;
    if (!you) return;
    again.hidden = !you.blockedFor;
    button.disabled = you.blockedFor > 0;
    if (you.blockedFor) {
      stop();
      answer.textContent = `Blocked for ${Math.ceil(you.blockedFor)} seconds: ${NAMES[you.rule] ?? "too many requests"}. ${number(you.passed)} of your ${number(you.sent)} requests got through.`;
    } else if (you.slowed) {
      answer.textContent = `Slowed down to ${Math.max(1, Math.round(you.share * 100))}% of your limit: ${NAMES[you.rule] ?? "this looks unusual to the model"}.`;
    } else if (you.sent) {
      const passed = `${number(you.passed)} of your ${number(you.sent)} requests got through.`;
      if (holding) answer.textContent = `You send ${YOUR_RATE} requests per second now. Keep holding.`;
      else answer.textContent = held ? `${passed} Hold longer and the shield reacts.` : `${passed} You look like a person.`;
    }
  }

  function step(time) {
    frame = requestAnimationFrame(step);
    const passed = Math.min(0.05, (time - before) / 1000);
    before = time;
    tick(passed);
    scene?.draw(now, passed);
  }

  /** Everything but the picture */
  function tick(passed) {
    now += passed;
    if (holding) owed += passed * YOUR_RATE;
    if (!busy && now - asked > 0.15) {
      ask(owed >= 1 ? { yours: Math.floor(owed) } : {});
      owed %= 1;
    }
    arrivals();
    if (now - written > 0.2) {
      written = now;
      write();
    }
  }

  /** One picture out of the middle, renewed when the lever moves. The numbers go on. */
  function newPicture() {
    now += 3;
    redraw = true;
    ask();
  }

  function run() {
    cancelAnimationFrame(frame);
    clearInterval(timer);
    if (!visible || document.hidden) return;
    // The first lights are needed to measure how long a picture takes.
    if (!measured && scene && !calm) return busy || ask();
    if (calm) timer = setInterval(tick, 250, 0.25);
    else frame = requestAnimationFrame((time) => ((before = time), step(time)));
  }

  function press(event) {
    if (event.button || button.disabled) return;
    if (event.currentTarget === canvas && scene) {
      const box = canvas.getBoundingClientRect();
      scene.aim(((event.clientX - box.left) / box.width) * 2 - 1, 1 - ((event.clientY - box.top) / box.height) * 2);
    } else if (scene) scene.yours = [-9, -1, 2];
    stop();
    pressed = setTimeout(() => {
      pressed = 0;
      holding = held = true;
    }, HOLD_MS);
  }
  function release() {
    if (pressed) owed += 1;
    stop();
  }
  function stop() {
    clearTimeout(pressed);
    pressed = 0;
    holding = false;
  }
  function look(event) {
    if (event.pointerType !== "mouse" || !scene) return;
    scene.target = [event.clientX / innerWidth - 0.5, 0.5 - event.clientY / innerHeight];
    scene.look = scene.look.map((v, i) => v + (scene.target[i] * 2 - v) * 0.12);
  }

  canvas.addEventListener("pointerdown", press);
  button.addEventListener("pointerdown", press);
  button.addEventListener("keydown", (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) press({ currentTarget: button });
  });
  button.addEventListener("keyup", release);
  button.addEventListener("contextmenu", (event) => event.preventDefault());
  again.addEventListener("click", () => {
    worker.postMessage({ forgive: true });
    button.disabled = false;
    again.hidden = true;
    you = null;
    held = false;
    answer.textContent = "New address, clean record. Try again.";
    button.focus();
  });
  lever.addEventListener("input", () => {
    worker.postMessage({ level: lever.value / 100 });
    if (calm) newPicture();
  });
  addEventListener("pointerup", release);
  addEventListener("pointercancel", stop);
  addEventListener("pointermove", look, { passive: true });
  document.addEventListener("visibilitychange", run);
  const watcher = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    run();
  });
  watcher.observe(element);
  if (calm) newPicture();

  return {
    element,
    leave() {
      cancelAnimationFrame(frame);
      clearInterval(timer);
      stop();
      watcher.disconnect();
      worker.terminate();
      removeEventListener("pointerup", release);
      removeEventListener("pointercancel", stop);
      removeEventListener("pointermove", look);
      document.removeEventListener("visibilitychange", run);
    },
  };
}
