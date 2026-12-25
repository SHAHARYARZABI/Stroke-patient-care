const CACHE_NAME = "stroke-patient";
const SHELL_ASSETS = [
  "/",
  "/patient",
  "/caretaker",
  "/setup",
  "/static/styles.css",
  "/static/icons.js",
  "/static/icon.svg",
  "/static/icon-192.png",
  "/static/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/ws")
  ) {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.ok && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = new URL(
    (event.notification.data && event.notification.data.url) || "/caretaker",
    self.location.origin
  ).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.includes("/caretaker") && "focus" in client) {
          return client.navigate(targetUrl).then((navigatedClient) => {
            return navigatedClient ? navigatedClient.focus() : client.focus();
          });
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});

self.addEventListener("push", (event) => {
  let payload = { title: "Stroke Patient Alert", body: "Patient needs assistance.", url: "/caretaker" };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {}
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const caretakerIsVisible = clients.some((client) =>
        client.url.includes("/caretaker") && client.visibilityState === "visible"
      );
      if (caretakerIsVisible) return undefined;
      return self.registration.showNotification(payload.title, {
        body: payload.body,
        tag: payload.tag || "stroke-patient-alert",
        renotify: true,
        icon: "/static/icon-192.png",
        badge: "/static/icon-192.png",
        vibrate: [240, 90, 240, 90, 260],
        requireInteraction: true,
        data: { url: payload.url || "/caretaker" },
      });
    })
  );
});