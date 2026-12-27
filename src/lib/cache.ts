export const PUBLIC_CACHE_KEYS = {
  PRODUCTS: "https://cache.deepcomputers.internal/api/products",
  BRANDS: "https://cache.deepcomputers.internal/api/brands",
  CERTIFICATES: "https://cache.deepcomputers.internal/api/certificates",
  ONORDER_PRODUCTS: "https://cache.deepcomputers.internal/api/onorder/products",
  STATS: "https://cache.deepcomputers.internal/api/stats",
  SETTINGS: "https://cache.deepcomputers.internal/api/settings",
} as const;

type CacheContext = { executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void } };

function getDefaultCache(): Cache | null {
  try {
    return typeof caches !== "undefined" ? (caches as unknown as { default?: Cache }).default ?? null : null;
  } catch {
    return null;
  }
}

function runInBackground(c: CacheContext, promise: Promise<unknown>): void {
  try {
    if (c.executionCtx && typeof c.executionCtx.waitUntil === "function") {
      c.executionCtx.waitUntil(promise.catch(() => {}));
      return;
    }
  } catch {
    // executionCtx may be unavailable in unit test environments
  }
  promise.catch(() => {});
}

export async function matchEdgeCache(cacheKey: string): Promise<Response | null> {
  const cache = getDefaultCache();
  if (!cache) return null;
  try {
    const hit = await cache.match(cacheKey);
    return hit ? new Response(hit.body, hit) : null;
  } catch {
    return null;
  }
}

export function putEdgeCache(
  c: CacheContext,
  cacheKey: string,
  response: Response,
  ttlSeconds = 60
): Response {
  const cache = getDefaultCache();
  if (cache) {
    const toCache = new Response(response.clone().body, {
      status: response.status,
      headers: {
        "Content-Type": response.headers.get("Content-Type") || "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${ttlSeconds}`,
      },
    });
    runInBackground(c, cache.put(cacheKey, toCache));
  }
  return response;
}

export function invalidateEdgeCache(
  c: CacheContext,
  keys: readonly string[]
): void {
  const cache = getDefaultCache();
  if (!cache || keys.length === 0) return;
  runInBackground(
    c,
    Promise.all(keys.map((k) => cache.delete(k).catch(() => false)))
  );
}
