(() => {
  const key = "skill-cabinet-theme";
  let theme = "dark";
  try {
    if (localStorage.getItem(key) === "light") theme = "light";
  } catch {
    // Storage can be unavailable; the theme still works for this visit.
  }
  function apply() {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="color-scheme"]').content = theme;
    document.querySelector('meta[name="theme-color"]').content =
      theme === "dark" ? "#1b2620" : "#ffffff";
  }
  apply();
  document.addEventListener("DOMContentLoaded", () => {
    const toggle = document.querySelector("#theme-toggle");
    const update = () => toggle.setAttribute("aria-pressed", String(theme === "dark"));
    update();
    toggle.addEventListener("click", () => {
      theme = theme === "dark" ? "light" : "dark";
      apply();
      update();
      try {
        localStorage.setItem(key, theme);
      } catch {
        // Keep the chosen theme even when preferences cannot be persisted.
      }
    });
  });
})();
