// Decides the lights of the flood beside the picture. It works `LEAD` seconds ahead, so that a light
// already knows how it ends when it appears at the left edge.

import { Forest } from "../model.js";
import { Flood } from "./clients.js";
import { FIELDS, LEAD } from "./shared.js";

let flood;
let ready;

onmessage = async ({ data }) => {
  if (data.forest) {
    ready = fetch(data.forest)
      .then((answer) => answer.json())
      .then((forest) => {
        flood = new Flood(new Forest(forest));
        // Runs some seconds before the first picture, so that the first picture is in the middle of it.
        flood.begin(data.level, -6);
        flood.advance(-LEAD);
        flood.lights = [];
      });
    return;
  }
  await ready;
  if (data.level !== undefined) flood.setLevel(data.level);
  if (data.forgive) flood.forgive();
  if (data.yours) flood.yours(data.yours);
  if (data.until !== undefined && data.until > flood.clock) flood.advance(data.until);
  const lights = new Float32Array(flood.lights);
  if (lights.length % FIELDS) throw new Error("incomplete light");
  flood.lights = [];
  postMessage({ lights, you: flood.you(), at: flood.clock }, [lights.buffer]);
};
