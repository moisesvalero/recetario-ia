// Service Worker para Umami PWA
// v8: nunca interceptar peticiones cross-origin (Google Fonts, fuentes woff2,
// imágenes externas) para no chocar con el CSP `connect-src` del SW, ni servir
// bundles CSS/JS obsoletos o respuestas 404 HTML tras un despliegue.
const CACHE_NAME = "umami-cache-v8";

const STATIC_ASSETS = [
  "/favicon.svg",
  "/favicon.ico",
  "/favicon.png",
  "/apple-touch-icon.png",
  "/pwa-192.png",
  "/pwa-512.png",
  "/manifest.webmanifest",
];

function isCacheableAssetResponse(pathname, response) {
  if (!response || !response.ok) return false;
  const contentType = (
    response.headers.get("content-type") || ""
  ).toLowerCase();
  if (pathname.endsWith(".css")) return contentType.includes("text/css");
  if (pathname.endsWith(".js")) return contentType.includes("javascript");
  if (pathname.startsWith("/images/")) return contentType.startsWith("image/");
  return true;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS);
    }),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        }),
      );
    }),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  // Solo interceptar peticiones GET del mismo origen.
  // Cualquier dominio externo (fonts.googleapis.com, fonts.gstatic.com, avatares
  // externos, etc.) debe gestionarlo el navegador directamente con su CSP natural
  // (style-src / font-src / img-src) y nunca pasar por el connect-src del SW.
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Evitar interceptar la API ni el proxy /appwrite en nuestro propio dominio.
  if (url.pathname.startsWith("/api") || url.pathname.startsWith("/appwrite")) {
    return;
  }

  // 1. ESTRATEGIA NETWORK-FIRST PARA NAVEGACIÓN (HTML)
  // Garantiza que Safari y todos los navegadores reciban SIEMPRE la versión más
  // reciente si hay conexión. Solo usa la caché si el usuario está offline.
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          const contentType = (
            response.headers.get("content-type") || ""
          ).toLowerCase();
          if (response.ok && contentType.includes("text/html")) {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone);
            });
          }
          return response;
        })
        .catch(async () => {
          const cached =
            (await caches.match(event.request)) || (await caches.match("/"));
          return cached || Response.error();
        }),
    );
    return;
  }

  // 2. BUNDLES DE ASTRO (/_astro/*.css, /_astro/*.js): Network-First con
  // validación de Content-Type para evitar estilos rotos o 404 cacheados.
  if (url.pathname.startsWith("/_astro/")) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (isCacheableAssetResponse(url.pathname, response)) {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone);
            });
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(event.request);
          return cached || Response.error();
        }),
    );
    return;
  }

  // 3. RECURSOS ESTÁTICOS PROPIOS (iconos PWA e imágenes locales)
  if (
    STATIC_ASSETS.includes(url.pathname) ||
    url.pathname.startsWith("/images/")
  ) {
    event.respondWith(
      caches.match(event.request).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse;

        return fetch(event.request).then((response) => {
          if (isCacheableAssetResponse(url.pathname, response)) {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone);
            });
          }
          return response;
        });
      }),
    );
  }
});
