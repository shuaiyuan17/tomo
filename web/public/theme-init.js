/* global document, localStorage, matchMedia */
// Runs synchronously before first paint (allowed by script-src 'self') so dark mode never flashes light.
(function () {
  try {
    var t = localStorage.getItem("tomo-theme");
    var dark = t === "dark" || (t !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
    if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
    document.documentElement.classList.toggle("dark", dark);
  } catch { /* Storage unavailable: @media (prefers-color-scheme: dark) still covers system dark. */ }
})();
