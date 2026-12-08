import { captureCacheInventory } from "./cache";
import { INVENTORY_REFRESH_SECONDS } from "./config";
import { encodeInventoryFilter } from "./inventory-filter";
import { checkIfNoneMatch, generateETag } from "./response";

const METHODS = "GET, OPTIONS";
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "ETag, Allow, X-Reason",
};
const CACHE_CONTROL = `public, max-age=${INVENTORY_REFRESH_SECONDS}, no-transform`;

let snapshot: { body: Uint8Array<ArrayBuffer>; etag: string } | undefined;
let building = false;

async function refreshInventory(): Promise<void> {
  if (building) return;
  building = true;
  try {
    const { snapshotAt, hashes } = captureCacheInventory();
    const body = await encodeInventoryFilter(snapshotAt, hashes);
    snapshot = { body, etag: generateETag(Bun.SHA256.hash(body, "hex")) };
  } catch (error) {
    console.error("Failed to build inventory snapshot:", error);
  } finally {
    building = false;
  }
}

export function startInventory(): () => void {
  const initial = setImmediate(() => void refreshInventory());
  const timer = setInterval(
    () => void refreshInventory(),
    INVENTORY_REFRESH_SECONDS * 1000,
  );
  return () => {
    clearImmediate(initial);
    clearInterval(timer);
  };
}

function inventoryError(
  status: number,
  reason: string,
  headers?: HeadersInit,
): Response {
  return new Response(reason, {
    status,
    headers: {
      ...CORS_HEADERS,
      "Cache-Control": "no-store",
      "X-Reason": reason,
      ...headers,
    },
  });
}

export function handleInventoryRequest(request: Request): Response {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS_HEADERS,
        Allow: METHODS,
        "Access-Control-Allow-Methods": METHODS,
        "Access-Control-Allow-Headers": "Authorization, If-None-Match, *",
      },
    });
  }

  if (request.method !== "GET") {
    return inventoryError(405, "Method not allowed", { Allow: METHODS });
  }

  const current = snapshot;
  if (!current) return inventoryError(503, "Inventory snapshot unavailable");

  const headers = {
    ...CORS_HEADERS,
    ETag: current.etag,
    "Cache-Control": CACHE_CONTROL,
  };
  if (checkIfNoneMatch(request, current.etag)) {
    return new Response(null, { status: 304, headers });
  }

  return new Response(current.body, {
    headers: { ...headers, "Content-Type": "application/octet-stream" },
  });
}
