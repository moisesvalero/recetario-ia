/**
 * Regresión de Service Worker, fuentes de Google Fonts y estilos en producción.
 *
 * Previene el fallo que rompía todas las fuentes (Gochi Hand, Karla, Bricolage
 * Grotesque, JetBrains Mono y Material Symbols) en producción:
 *  - `public/sw.js` interceptaba peticiones cross-origin (`fonts.googleapis.com`,
 *    `fonts.gstatic.com`, avatares externos) y lanzaba `fetch()` dentro del SW,
 *    donde aplica la directiva `connect-src` del CSP de `vercel.json` -> `net::ERR_FAILED`.
 *  - `public/sw.js` cacheaba `/_astro/*.css` sin validar `Content-Type` y con
 *    estrategia cache-first, arriesgando hojas obsoletas o 404 HTML tras despliegues.
 *  - `src/styles/global.css` cargaba Google Fonts con `@import url(...)` en lugar
 *    de un `<link rel="stylesheet">` independiente en `src/layouts/Layout.astro`.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const SW_PATH = resolve(ROOT, "public/sw.js");
const LAYOUT_PATH = resolve(ROOT, "src/layouts/Layout.astro");
const GLOBAL_CSS_PATH = resolve(ROOT, "src/styles/global.css");
const VERCEL_JSON_PATH = resolve(ROOT, "vercel.json");

interface FakeFetchEvent {
  request: {
    url: string;
    method: string;
    mode: string;
  };
  respondWith: ReturnType<typeof vi.fn>;
}

function loadServiceWorkerHarness(fetchImpl: typeof fetch) {
  const listeners = new Map<string, (event: unknown) => void>();
  const stored = new Map<string, Response>();

  const fakeCache = {
    addAll: vi.fn(async () => {}),
    put: vi.fn(async (req: { url: string }, res: Response) => {
      stored.set(req.url, res);
    }),
  };

  const caches = {
    open: vi.fn(async () => fakeCache),
    keys: vi.fn(async () => []),
    delete: vi.fn(async () => true),
    match: vi.fn(async (req: { url: string } | string) => {
      const key = typeof req === "string" ? req : req.url;
      return stored.get(key);
    }),
  };

  const selfObj: Record<string, unknown> = {
    location: { origin: "https://umami.moisesvalero.es" },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn() },
    addEventListener: (type: string, cb: (event: unknown) => void) => {
      listeners.set(type, cb);
    },
  };

  const context = vm.createContext({
    self: selfObj,
    caches,
    fetch: fetchImpl,
    URL,
    Response,
    Promise,
  });

  const code = readFileSync(SW_PATH, "utf8");
  vm.runInContext(code, context, { filename: "public/sw.js" });

  function dispatchFetch(
    url: string,
    opts?: { method?: string; mode?: string },
  ) {
    const handler = listeners.get("fetch");
    if (!handler) throw new Error("El SW no registró listener de fetch");
    const event: FakeFetchEvent = {
      request: {
        url,
        method: opts?.method ?? "GET",
        mode: opts?.mode ?? "cors",
      },
      respondWith: vi.fn(),
    };
    handler(event);
    return event;
  }

  return { dispatchFetch, fakeCache, stored };
}

describe("Service Worker: aislamiento cross-origin y estilos", () => {
  it("no intercepta peticiones a Google Fonts, fonts.gstatic ni imágenes externas", () => {
    const fetchMock = vi.fn();
    const { dispatchFetch } = loadServiceWorkerHarness(
      fetchMock as unknown as typeof fetch,
    );

    const urlsExternas = [
      "https://fonts.googleapis.com/css2?family=Gochi+Hand&display=swap",
      "https://fonts.gstatic.com/s/gochihand/v27/hES06XlsOjtJsgCkx1Pkfon_-18kTWE.woff2",
      "https://lh3.googleusercontent.com/a/avatar-ejemplo",
    ];

    for (const url of urlsExternas) {
      const event = dispatchFetch(url);
      expect(event.respondWith).not.toHaveBeenCalled();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("no intercepta /api ni /appwrite en el propio dominio", () => {
    const fetchMock = vi.fn();
    const { dispatchFetch } = loadServiceWorkerHarness(
      fetchMock as unknown as typeof fetch,
    );

    const apiEvent = dispatchFetch(
      "https://umami.moisesvalero.es/api/generate-recipe",
    );
    const appwriteEvent = dispatchFetch(
      "https://umami.moisesvalero.es/appwrite/account",
    );

    expect(apiEvent.respondWith).not.toHaveBeenCalled();
    expect(appwriteEvent.respondWith).not.toHaveBeenCalled();
  });

  it("usa Network-First para /_astro/*.css y no cachea respuestas 404 o HTML", async () => {
    const cssUrl =
      "https://umami.moisesvalero.es/_astro/recipe-image.test123.css";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("<html>404</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("body{color:red}", {
          status: 200,
          headers: { "content-type": "text/css; charset=utf-8" },
        }),
      );

    const { dispatchFetch, fakeCache } = loadServiceWorkerHarness(
      fetchMock as unknown as typeof fetch,
    );

    // Una respuesta text/html bajo URL .css nunca debe envenenar la caché
    const badEvent = dispatchFetch(cssUrl);
    expect(badEvent.respondWith).toHaveBeenCalledTimes(1);
    await badEvent.respondWith.mock.calls[0]![0];
    expect(fakeCache.put).not.toHaveBeenCalled();

    // Una respuesta text/css válida sí se guarda para respaldo offline
    const okEvent = dispatchFetch(cssUrl);
    expect(okEvent.respondWith).toHaveBeenCalledTimes(1);
    await okEvent.respondWith.mock.calls[0]![0];
    await Promise.resolve();
    expect(fakeCache.put).toHaveBeenCalledTimes(1);
  });

  it("si falla la red en /_astro/*.css sin caché previa, devuelve Response.error() en vez de undefined", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"));
    const { dispatchFetch } = loadServiceWorkerHarness(
      fetchMock as unknown as typeof fetch,
    );

    const event = dispatchFetch(
      "https://umami.moisesvalero.es/_astro/missing.css",
    );
    const result = await event.respondWith.mock.calls[0]![0];
    expect(result).toBeInstanceOf(Response);
    expect(result.type).toBe("error");
  });
});

describe("Carga de fuentes y configuración de cabeceras", () => {
  it("Layout.astro carga Google Fonts con <link rel='stylesheet'> y global.css no usa @import externo", () => {
    const layout = readFileSync(LAYOUT_PATH, "utf8");
    const globalCss = readFileSync(GLOBAL_CSS_PATH, "utf8");

    expect(layout).toContain('rel="stylesheet"');
    expect(layout).toContain("https://fonts.googleapis.com/css2?");
    expect(layout).toContain("Gochi+Hand");
    expect(layout).toContain("Material+Symbols+Outlined");
    expect(globalCss).not.toContain("fonts.googleapis.com");
  });

  it("Layout.astro solo recarga en controllerchange si ya existía un SW previo", () => {
    const layout = readFileSync(LAYOUT_PATH, "utf8");
    expect(layout).toContain("hadController");
    expect(layout).toContain("if (hadController && !refreshing)");
  });

  it("vercel.json mantiene CSP compatible con Google Fonts y no-cache en /sw.js", () => {
    const config = JSON.parse(readFileSync(VERCEL_JSON_PATH, "utf8")) as {
      headers: Array<{
        source: string;
        headers: Array<{ key: string; value: string }>;
      }>;
    };

    const swHeaders = config.headers.find((h) => h.source === "/sw.js");
    const swCache = swHeaders?.headers.find(
      (h) => h.key.toLowerCase() === "cache-control",
    )?.value;
    expect(swCache).toContain("no-cache");
    expect(swCache).toContain("no-store");

    const globalHeaders = config.headers.find((h) => h.source === "/(.*)");
    const csp = globalHeaders?.headers.find(
      (h) => h.key.toLowerCase() === "content-security-policy",
    )?.value;
    expect(csp).toContain("style-src");
    expect(csp).toContain("https://fonts.googleapis.com");
    expect(csp).toContain("font-src");
    expect(csp).toContain("https://fonts.gstatic.com");
  });
});
