// Synchronous theme bootstrapper loaded in <head> to prevent flash of unstyled content.
(function () {
  var STORAGE_KEY = "cutso_theme";

  function readTheme() {
    try {
      var saved = localStorage.getItem(STORAGE_KEY);
      if (saved === "light" || saved === "dark") return saved;
    } catch {
      // Ignore storage access errors in restricted frames.
    }
    return "dark";
  }

  function applyTheme(theme) {
    var next = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    return next;
  }

  function setTheme(theme) {
    var next = applyTheme(theme);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage access errors in restricted frames.
    }
    window.dispatchEvent(new CustomEvent("cutso:themechange", { detail: { theme: next } }));
    return next;
  }

  function toggleTheme() {
    return setTheme(readTheme() === "light" ? "dark" : "light");
  }

  applyTheme(readTheme());

  window.CutsoTheme = {
    get: function () {
      return document.documentElement.dataset.theme === "light" ? "light" : "dark";
    },
    set: setTheme,
    toggle: toggleTheme,
  };
})();
