// Restore the explicit theme before styles are painted; auto also works without JavaScript.
try {
  const theme = localStorage.getItem("6github-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {
  // Browser privacy settings may disable storage; the system theme remains available.
}
