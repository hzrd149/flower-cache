import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cacheDir = await mkdtemp(join(tmpdir(), "flower-inventory-"));
const testEnvironment = {
  CACHE_DIR: cacheDir,
  MAX_CACHE_SIZE: "",
  STREAM_THROUGH: "true",
  STREAM_THROUGH_MIN_SIZE: "1B",
};
const previousEnvironment = Object.entries(testEnvironment).map(
  ([key, value]) => {
    const previous = Bun.env[key];
    Bun.env[key] = value;
    return [key, previous] as const;
  },
);
const { CACHE_DIR } = await import("../src/config");
if (CACHE_DIR !== cacheDir) {
  await rm(cacheDir, { recursive: true, force: true });
  throw new Error("Cache inventory test requires an isolated cache directory");
}
const {
  captureCacheInventory,
  deleteBlobFromCache,
  initializeCache,
  writeCache,
} = await import("../src/cache");
const { DownloadWorkerPool } = await import("../src/worker-pool");

afterAll(async () => {
  for (const [key, value] of previousEnvironment) {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
  await rm(cacheDir, { recursive: true, force: true });
});

test("captures distinct committed files and follows worker commits and deletions", async () => {
  const stale = "a".repeat(64);
  const orphan = "b".repeat(64);
  await initializeCache();
  await writeCache(stale, new ArrayBuffer(0));
  await rm(join(cacheDir, `${stale}.bin`));
  await writeFile(join(cacheDir, `${orphan}.bin`), "");
  await writeFile(join(cacheDir, `${orphan.toUpperCase()}.txt`), "");
  await writeFile(join(cacheDir, `.${"c".repeat(64)}.part`), "");
  await mkdir(join(cacheDir, `${"d".repeat(64)}.bin`));

  const before = captureCacheInventory();
  expect(before.hashes).toEqual([orphan]);

  const body = new TextEncoder().encode("verified worker download");
  const finishDownload = Promise.withResolvers<void>();
  const hash = Bun.SHA256.hash(body, "hex");
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(body.subarray(0, 1));
            await finishDownload.promise;
            controller.enqueue(body.subarray(1));
            controller.close();
          },
        }),
        { headers: { "Content-Length": String(body.length) } },
      ),
  });
  const pool = new DownloadWorkerPool(1);
  try {
    const outcome = await pool.download(hash, [upstream.url.href]);
    expect(outcome.kind).toBe("stream");
    if (outcome.kind !== "stream") throw new Error("Expected a live download");
    expect(captureCacheInventory().hashes).toEqual([orphan]);
    finishDownload.resolve();
    expect((await outcome.live.done).verified).toBe(true);
    const after = captureCacheInventory();
    expect(after.snapshotAt).toBeGreaterThanOrEqual(before.snapshotAt);
    expect(after.hashes.sort()).toEqual([orphan, hash].sort());
    expect(before.hashes).toEqual([orphan]);

    expect(await deleteBlobFromCache(hash)).toBe(true);
    expect(captureCacheInventory().hashes).toEqual([orphan]);
  } finally {
    finishDownload.resolve();
    await pool.terminate();
    upstream.stop(true);
  }
});

test("discovers support before the first snapshot is ready", async () => {
  const { handleInventoryRequest } = await import("../src/inventory");
  const url = "http://localhost/inventory";
  const options = handleInventoryRequest(
    new Request(url, { method: "OPTIONS" }),
  );
  expect(options.status).toBe(204);
  expect(options.headers.get("Allow")).toBe("GET, OPTIONS");

  const unavailable = handleInventoryRequest(new Request(url));
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("Cache-Control")).toBe("no-store");
  expect(unavailable.headers.get("Access-Control-Allow-Origin")).toBe("*");
});
