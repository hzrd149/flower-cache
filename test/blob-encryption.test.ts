import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("encrypted storage: uploads, verified downloads, range reads and key checks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "flower-encryption-"));
  const blobDir = join(directory, "blobs");
  const metadataDir = join(directory, "metadata");
  const content = "private blob contents\n".repeat(7000);
  const upstreamContent = content + "from upstream";
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(upstreamContent),
  });
  const key = "1b".repeat(32);
  function start(secret?: string) {
    const env = {
      ...process.env,
      CACHE_DIR: blobDir,
      CACHE_METADATA_DIR: metadataDir,
      CACHE_ENCRYPTION: "none",
      CACHE_ENCRYPTION_KEY: secret,
      PORT: "0",
      DOWNLOAD_WORKERS: "1",
      FALLBACK_SERVERS: upstream.url.href,
      ALLOWED_UPLOAD_IPS: "127.0.0.1,::ffff:127.0.0.1",
    };
    return Bun.spawn([process.execPath, "--no-env-file", "index.ts"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  const server = start(key);
  try {
    let log = "";
    let address: string | undefined;
    const reader = server.stdout.getReader();
    while (!address) {
      const { done, value } = await reader.read();
      if (done) break;
      log += new TextDecoder().decode(value);
      address = log.match(/server running at (\S+)/)?.[1];
    }
    if (!address) throw new Error("Test cache failed to start");
    expect(await Bun.file(join(metadataDir, ".cache-metadata.db")).exists()).toBe(
      true,
    );
    expect(await readdir(blobDir)).toEqual([".flower-encryption-v1"]);
    const base = new URL(address);
    base.hostname = "127.0.0.1";
    for (const text of [content, upstreamContent]) {
      const hash = Bun.SHA256.hash(text, "hex");
      const url = new URL(hash, base);
      if (text !== upstreamContent) {
        expect(
          (
            await fetch(url, {
              method: "PUT",
              body: text,
              headers: { "Content-Type": "text/plain" },
            })
          ).status,
        ).toBe(201);
      }
      expect(await (await fetch(url)).text()).toBe(text);
      expect(
        (await fetch(url, { method: "HEAD" })).headers.get("content-length"),
      ).toBe(String(text.length));
      const filename = (await readdir(blobDir)).find((name) =>
        name.startsWith(hash),
      )!;
      const path = join(blobDir, filename);
      const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
      expect(bytes.includes(Buffer.from("private blob contents"))).toBe(false);
      const range = { headers: { Range: "bytes=65530-65540" } };
      const response = await fetch(url, range);
      expect(response.status).toBe(206);
      expect(await response.text()).toBe(text.slice(65530, 65541));
      bytes[32] = bytes[32]! ^ 1;
      await writeFile(path, bytes);
      expect((await fetch(url, range)).status).toBe(500);
    }
    server.kill();
    await server.exited;
    for (const bad of [undefined, "2c".repeat(32), "invalid"]) {
      const rejected = start(bad);
      expect(await rejected.exited).not.toBe(0);
      expect(await new Response(rejected.stderr).text()).toContain(
        "CACHE_ENCRYPTION_KEY",
      );
    }
  } finally {
    server.kill();
    await server.exited;
    upstream.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 15000);
