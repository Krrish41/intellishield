import { h } from "./dom.js";
import { isLive } from "./source.js";

const PAGES = [
  { path: "overview", name: "Overview", load: () => import("./pages/overview.js") },
  { path: "console", name: "Console", load: () => import("./pages/console.js") },
  { path: "results", name: "Results", load: () => import("./pages/results.js") },
  { path: "score", name: "Score", load: () => import("./pages/score.js") },
  { path: "guide", name: "Guide", load: () => import("./pages/guide.js") },
];
const main = document.querySelector("main");
const nav = document.querySelector("nav");
let leave = () => {};
let turn = 0;

async function show() {
  const wanted = location.hash.slice(2).split("?")[0] || (isLive ? "console" : "overview");
  const page = PAGES.find((p) => p.path === wanted);
  const mine = ++turn;
  leave();
  leave = () => {};
  document.body.classList.toggle("on-scene", page?.path === "overview");
  nav.replaceChildren(
    ...PAGES.map((p) => h("a", { href: `#/${p.path}`, "aria-current": p === page ? "page" : null }, p.name)),
  );
  if (!page) {
    document.title = "Page not found | IntelliShield";
    main.replaceChildren(h("h1", {}, "This page does not exist"), h("p", {}, h("a", { href: "#/overview" }, "Go to the overview")));
    return;
  }
  document.title = `${page.name} | IntelliShield`;
  try {
    const { render } = await page.load();
    const view = await render();
    if (mine !== turn) return view.leave?.();
    main.replaceChildren(...view.content);
    leave = view.leave ?? leave;
    scrollTo(0, 0);
  } catch (error) {
    if (mine !== turn) return;
    document.body.classList.remove("on-scene");
    main.replaceChildren(
      h("h1", {}, page.name),
      h("p", { role: "alert" }, `This page could not be loaded (${error.message}). Check the connection, then `, h("button", { onclick: show }, "load it again")),
    );
  }
}

const themeButton = document.querySelector("#theme");
const otherTheme = () => (document.documentElement.dataset.theme === "dark" ? "light" : "dark");
const nameTheme = () => (themeButton.textContent = otherTheme() === "dark" ? "Dark theme" : "Light theme");
themeButton.addEventListener("click", () => {
  document.documentElement.dataset.theme = otherTheme();
  localStorage.setItem("intellishield-theme", document.documentElement.dataset.theme);
  nameTheme();
});
nameTheme();
addEventListener("hashchange", show);
show();
