import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeInventoryFilter } from "../src/inventory-filter";

const VECTOR_HASHES = [
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
];

test("encodes the BUD-14 v1 vectors byte for byte", async () => {
  const cutoff = 1700000000;
  const first = await encodeInventoryFilter(cutoff, VECTOR_HASHES, {
    bits: 64,
    probes: 3,
  });
  expect(Buffer.from(first).toString("hex")).toBe(
    "424c4d460101030000f1536500000000020000000000000040000000000000000820044002800000",
  );

  const second = await encodeInventoryFilter(cutoff, VECTOR_HASHES, {
    bits: 72,
    probes: 3,
  });
  expect(Buffer.from(second.subarray(32)).toString("hex")).toBe(
    "884020020000040000",
  );

  const empty = await encodeInventoryFilter(cutoff, []);
  expect(Buffer.from(empty).toString("hex")).toBe(
    "424c4d460101010000f15365000000000000000000000000080000000000000000",
  );
});

test("serves and revalidates snapshots across uploads and deletions", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "flower-inventory-http-"));
  const server = Bun.spawn([process.execPath, "run", "index.ts"], {
    env: {
      ...process.env,
      PORT: "0",
      CACHE_DIR: cacheDir,
      MAX_CACHE_SIZE: "",
      DOWNLOAD_WORKERS: "1",
      ALLOWED_UPLOAD_IPS: "127.0.0.1,::ffff:127.0.0.1",
      ENABLE_INVENTORY: "true",
      INVENTORY_REFRESH_SECONDS: "1",
    },
    stdout: "pipe",
    stderr: "inherit",
  });

  const started = Promise.withResolvers<string>();
  const output = (async () => {
    let pending = "";
    const reader = server.stdout
      .pipeThrough(new TextDecoderStream())
      .getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (pending + value).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const address = line.match(/server running at (\S+)/)?.[1];
        if (address) started.resolve(address);
      }
    }
  })();

  try {
    const address = await Promise.race([
      started.promise,
      server.exited.then((code) => {
        throw new Error(`Server exited before listening (${code})`);
      }),
    ]);
    const base = new URL(address);
    base.hostname = "127.0.0.1";
    const inventory = new URL("/inventory", base);
    const deadline = Date.now() + 4500;
    async function waitForCount(count: bigint, previousETag?: string) {
      while (Date.now() < deadline) {
        const response = await fetch(inventory);
        const body = await response.arrayBuffer();
        if (
          response.status === 200 &&
          new DataView(body).getBigUint64(16, true) === count &&
          response.headers.get("ETag") !== previousETag
        ) {
          return { response, body };
        }
        await Bun.sleep(25);
      }
      throw new Error(`Timed out waiting for inventory count ${count}`);
    }

    const options = await fetch(inventory, {
      method: "OPTIONS",
      headers: {
        Origin: "https://client.example",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "if-none-match",
      },
    });
    expect(options.status).toBe(204);
    expect(await options.text()).toBe("");
    expect(options.headers.get("Access-Control-Allow-Methods")).toBe(
      "GET, OPTIONS",
    );
    expect(options.headers.get("Access-Control-Allow-Headers")).toContain(
      "If-None-Match",
    );
    const unsupported = await fetch(inventory, { method: "PUT" });
    expect(unsupported.status).toBe(405);
    expect(unsupported.headers.get("Allow")).toBe("GET, OPTIONS");

    const empty = await waitForCount(0n);
    expect(empty.body.byteLength).toBe(33);
    expect(empty.response.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
    expect(
      empty.response.headers.get("Access-Control-Expose-Headers"),
    ).toContain("ETag");
    const emptyETag = empty.response.headers.get("ETag")!;
    expect(emptyETag).toBe(`"${Bun.SHA256.hash(empty.body, "hex")}"`);

    const content = "test inventory blob";
    const hash = Bun.SHA256.hash(content, "hex");
    const blobUrl = new URL(`/${hash}`, base);
    const upload = await fetch(blobUrl, { method: "PUT", body: content });
    expect(upload.status).toBe(201);

    const populated = await waitForCount(1n, emptyETag);
    const etag = populated.response.headers.get("ETag")!;
    const revalidated = await fetch(inventory, {
      headers: { "If-None-Match": `W/${etag}` },
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get("ETag")).toBe(etag);
    expect(revalidated.headers.get("Cache-Control")).toBe(
      "public, max-age=1, no-transform",
    );
    expect(revalidated.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await revalidated.text()).toBe("");

    expect((await fetch(blobUrl, { method: "DELETE" })).status).toBe(204);
    expect((await waitForCount(0n, etag)).body.byteLength).toBe(33);
  } finally {
    server.kill();
    await server.exited;
    await output;
    await rm(cacheDir, { recursive: true, force: true });
  }
}, 10_000);
