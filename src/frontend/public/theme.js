try {
  const theme = localStorage.getItem("diffbadger-theme");
  if (theme === "dark" || theme === "light")
    document.documentElement.dataset.theme = theme;
} catch {
  // Keep the system preference when storage is unavailable.
}
