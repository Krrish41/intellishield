/**
 * Builds an element. Text always goes in as text, never as HTML, because the console shows paths
 * that strangers send.
 */
export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith("on")) element.addEventListener(name.slice(2), value);
    else if (value === true) element.setAttribute(name, "");
    else if (value !== false && value != null) element.setAttribute(name, value);
  }
  element.append(...children.flat().filter((child) => child != null && child !== false));
  return element;
}

const SVG = "http://www.w3.org/2000/svg";
export function s(tag, props = {}, ...children) {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(props)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

const formats = new Map();
export function number(value, digits = 0) {
  if (!formats.has(digits)) {
    formats.set(digits, new Intl.NumberFormat("en", { minimumFractionDigits: digits, maximumFractionDigits: digits }));
  }
  return formats.get(digits).format(value);
}

export const capital = (text) => text[0].toUpperCase() + text.slice(1);

export const date = (iso) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(iso),
  );

/** "12th Gen Intel(R) Core(TM) i7-12700H" becomes "Intel Core i7-12700H". */
export const computer = (name) => name.replace(/\((R|TM)\)/g, "").replace(/^\d+th Gen /, "");

const look = (column) => column.look ?? (column.numeric && "number");

/** Columns are {name, cell, numeric, look}. */
export function table(columns, rows, caption) {
  return h(
    "div",
    { class: "table-box" },
    h(
      "table",
      {},
      caption && h("caption", {}, caption),
      h("thead", {}, h("tr", {}, columns.map((c) => h("th", { scope: "col", class: look(c) }, c.name)))),
      h(
        "tbody",
        {},
        rows.map((row) =>
          h("tr", {}, columns.map((c, i) => h(i ? "td" : "th", { scope: i ? null : "row", class: look(c) }, c.cell(row)))),
        ),
      ),
    ),
  );
}
