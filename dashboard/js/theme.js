// Runs before the first paint, so that the page never flashes in the wrong colours.
document.documentElement.dataset.theme =
  localStorage.getItem("intellishield-theme") ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
