const CACHE = "parent-chat-v5";
const SHELL = ["./index.html", "./manifest.json", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then(async (keys) => {
      const old = keys.filter((k) => k !== CACHE);
      await Promise.all(old.map((k) => caches.delete(k)));
      await self.clients.claim();
      // Upgrading from an older version: reload open pages so nobody stays on the old copy.
      if (old.length) {
        const wins = await self.clients.matchAll({ type: "window" });
        wins.forEach((w) => w.navigate(w.url).catch(() => {}));
      }
    })
  );
});

// Only handle same-origin requests for our own shell files.
// Map tiles, fonts and Leaflet are left to the network so they always stay fresh.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  // Leave form posts (the contact form) to the network; only GETs can be cached.
  if (e.request.method !== "GET") return;
  // Pages: always try the network first so visitors get the latest version,
  // falling back to the saved copy only when offline.
  if (e.request.mode === "navigate") {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          // Only the app itself is saved as the offline copy, never another page
          // (Terms, Privacy, a "not found" page) that happens to be opened.
          const path = url.pathname.replace(/index\.html$/, "");
          const scope = new URL("./", self.location).pathname;
          if (res.ok && path === scope) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put("./index.html", copy));
          }
          return res;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then((cached) => {
      const network = fetch(e.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
