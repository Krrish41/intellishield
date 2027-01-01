import { h } from "./dom.js";

let count = 0;

/**
 * A list to choose one entry from, in the look of the page instead of the browser's own control.
 * `entries` are [value, name]. The element has `value` like a select, and `onchange` is called after
 * a choice of the visitor. The focus stays on the field, aria-activedescendant names the marked entry.
 */
export function choice(label, entries, onchange) {
  const id = `choice-${++count}`;
  let chosen = 0;
  let marked = 0;
  let typed = "";
  let typedAt = 0;

  const options = entries.map(([, name], i) =>
    h("li", { role: "option", id: `${id}-${i}`, onclick: () => choose(i), onmousemove: () => mark(i) }, name),
  );
  const list = h("ul", { role: "listbox", id, "aria-label": label, hidden: true }, options);
  const shown = h("span");
  const field = h(
    "div",
    { role: "combobox", tabindex: 0, "aria-label": label, "aria-haspopup": "listbox", "aria-controls": id, "aria-expanded": "false" },
    shown,
  );
  const element = h("div", { class: "choice" }, field, list);

  function show() {
    shown.textContent = entries[chosen][1];
    options.forEach((option, i) => option.setAttribute("aria-selected", String(i === chosen)));
  }

  function open() {
    if (!list.hidden) return;
    list.hidden = false;
    const box = field.getBoundingClientRect();
    const below = innerHeight - box.bottom;
    element.classList.toggle("opens-up", below < list.offsetHeight + 12 && box.top > below);
    field.setAttribute("aria-expanded", "true");
    field.focus({ preventScroll: true });
    mark(chosen);
  }

  function close() {
    list.hidden = true;
    field.setAttribute("aria-expanded", "false");
    field.removeAttribute("aria-activedescendant");
  }

  function mark(index) {
    options[marked].classList.remove("marked");
    marked = index;
    options[marked].classList.add("marked");
    field.setAttribute("aria-activedescendant", options[marked].id);
    options[marked].scrollIntoView({ block: "nearest" });
  }

  function choose(index) {
    close();
    if (index === chosen) return;
    chosen = index;
    show();
    onchange();
  }

  /** Typed letters lead to the next entry that begins like them. */
  function search(letter, goesOn) {
    typed = goesOn ? typed + letter : letter;
    typedAt = Date.now();
    const from = typed.length === 1 ? marked + 1 : marked;
    const found = entries.map((_, i) => (from + i) % entries.length).find((i) => entries[i][1].toLowerCase().startsWith(typed));
    if (found !== undefined) mark(found);
  }

  function key(event) {
    if (event.ctrlKey || event.metaKey) return;
    const isOpen = !list.hidden;
    const isTyping = Date.now() - typedAt < 700;
    const last = entries.length - 1;
    const steps = {
      ArrowDown: Math.min(last, marked + 1),
      ArrowUp: Math.max(0, marked - 1),
      Home: 0,
      PageUp: 0,
      End: last,
      PageDown: last,
    };
    if (event.key === "Tab") {
      if (isOpen) choose(marked);
      return;
    }
    if (event.key.length === 1 && (event.key !== " " || isTyping)) {
      open();
      search(event.key.toLowerCase(), isTyping);
    } else if (event.key === "Escape" && isOpen) close();
    else if (event.key === "Enter" || event.key === " ") isOpen ? choose(marked) : open();
    else if (event.key in steps) isOpen ? mark(steps[event.key]) : open();
    else return;
    event.preventDefault();
  }

  field.addEventListener("click", () => (list.hidden ? open() : close()));
  field.addEventListener("keydown", key);
  field.addEventListener("blur", close);
  list.addEventListener("mousedown", (event) => event.preventDefault()); // the field keeps the focus
  Object.defineProperty(element, "value", {
    get: () => entries[chosen][0],
    set(value) {
      chosen = Math.max(0, entries.findIndex(([own]) => own === value));
      show();
    },
  });
  show();
  return element;
}
