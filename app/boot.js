// Applied before first paint, so a dark-theme visitor never sees a light flash.
try {
  const t = localStorage.getItem("sovereign-theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {}
