/* Sets the colour theme before the first paint, so a dark-mode reader never gets a white
   flash. Loaded as a plain blocking script from index.html because the CSP (worker/index.ts,
   script-src 'self') forbids an inline one.

   This is the FIRST-PAINT half only. src/lib/theme.ts owns the setting from then on (the
   header switch, and following the device when it changes); src/lib/__tests__/theme.test.ts
   runs this file and checks that the two agree. */
(function () {
  var theme = null;
  try {
    theme = window.localStorage.getItem("its-theme");
  } catch (e) {
    /* storage blocked: fall through to the device setting */
  }
  if (theme !== "light" && theme !== "dark") {
    theme =
      window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  }
  document.documentElement.setAttribute("data-theme", theme);
})();
