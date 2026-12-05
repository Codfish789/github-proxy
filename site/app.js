const root = document.documentElement;

const themeButton = document.querySelector(".theme-toggle");
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const themes = ["auto", "light", "dark"];
const themeNames = { auto: "跟随系统", light: "白天", dark: "夜晚" };
let theme = root.dataset.theme || "auto";
let themeTimer;

function syncTheme() {
  root.dataset.theme = theme;
  const next = themes[(themes.indexOf(theme) + 1) % themes.length];
  themeButton.setAttribute("aria-label", `主题：${themeNames[theme]}，点击切换为${themeNames[next]}`);
  themeButton.title = `主题：${themeNames[theme]}（点击切换为${themeNames[next]}）`;
  themeButton.querySelector("use").setAttribute("href", theme === "auto" ? "#system" : theme === "light" ? "#sun" : "#moon");
  const dark = theme === "dark" || (theme === "auto" && systemTheme.matches);
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = dark ? "#101112" : "#ffffff";
}

themeButton.hidden = false;
themeButton.addEventListener("click", () => {
  theme = themes[(themes.indexOf(theme) + 1) % themes.length];
  try {
    if (theme === "auto") localStorage.removeItem("6github-theme");
    else localStorage.setItem("6github-theme", theme);
  } catch { /* Theme switching also works when browser storage is disabled. */ }
  syncTheme();
  clearTimeout(themeTimer);
  themeButton.classList.remove("switching");
  void themeButton.offsetWidth;
  themeButton.classList.add("switching");
  themeTimer = setTimeout(() => themeButton.classList.remove("switching"), 450);
});
systemTheme.addEventListener("change", syncTheme);
syncTheme();

root.classList.add("js-motion");
function syncVisibility() {
  root.classList.toggle("motion-suspended", document.hidden);
}
document.addEventListener("visibilitychange", syncVisibility);
syncVisibility();

if ("IntersectionObserver" in window) {
  const revealObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("is-visible");
      revealObserver.unobserve(entry.target);
    }
  }, { threshold: .12 });
  document.querySelectorAll(".reveal").forEach((element) => revealObserver.observe(element));
  const demoObserver = new IntersectionObserver(([entry]) => {
    root.classList.toggle("demo-offscreen", !entry.isIntersecting);
  }, { threshold: .1 });
  demoObserver.observe(document.querySelector(".address-demo"));
}
