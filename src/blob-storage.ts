import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BunFile } from "bun";

const hex = Bun.env.CACHE_ENCRYPTION_KEY;
if (hex !== undefined && !/^[0-9a-f]{64}$/i.test(hex)) {
  throw new Error(
    "CACHE_ENCRYPTION_KEY must contain exactly 64 hexadecimal characters",
  );
}
const master = hex === undefined ? undefined : Buffer.from(hex, "hex");
export const encryptedStorage = master !== undefined;

// v1: random salt | fixed-size GCM records (last may be short) | manifest MAC.
// The manifest authenticates the expected blob ID, salt and exact file length,
// including for empty blobs. Each file gets an independent AES key.
const BLOCK = 64 * 1024;
const SALT = 32;
const TAG = 16;
const MAC = 32;
const marker = ".flower-encryption-v1";

export async function checkStorageKey(directory: string) {
  const mode = Bun.env.CACHE_ENCRYPTION ?? "none";
  if (mode === "fscrypt") {
    try {
      execFileSync("fscryptctl", ["get_policy", resolve(directory)], {
        stdio: "ignore",
        timeout: 5000,
      });
      const probe = await mkdtemp(join(directory, ".encryption-check-"));
      await rmdir(probe);
    } catch {
      throw new Error(
        "CACHE_ENCRYPTION=fscrypt requires fscryptctl and an unlocked encrypted CACHE_DIR",
      );
    }
  } else if (mode !== "none") {
    throw new Error("CACHE_ENCRYPTION must be fscrypt or none");
  }
  const entries = await readdir(directory);
  if (!master && !entries.includes(marker)) return;
  if (!master) throw new Error("This cache requires CACHE_ENCRYPTION_KEY");
  const verifier = createHmac("sha256", master).update(marker).digest();
  if (entries.includes(marker)) {
    const stored = await readFile(join(directory, marker));
    if (
      stored.length !== verifier.length ||
      !timingSafeEqual(stored, verifier)
    ) {
      throw new Error("CACHE_ENCRYPTION_KEY does not match this cache");
    }
  } else {
    if (entries.length)
      throw new Error("Enabling blob encryption requires an empty CACHE_DIR");
    await writeFile(join(directory, marker), verifier, {
      flag: "wx",
      mode: 0o600,
    });
  }
}

function fileKey(salt: Uint8Array) {
  return createHmac("sha256", master!)
    .update("flower-cache:v1:file")
    .update(salt)
    .digest();
}

function nonce(index: number) {
  const iv = Buffer.alloc(12);
  iv.writeBigUInt64BE(BigInt(index), 4);
  return iv;
}

function manifest(salt: Uint8Array, hash: string, size: number) {
  return createHmac("sha256", master!)
    .update("flower-cache:v1:manifest")
    .update(salt)
    .update(Buffer.from(hash, "hex"))
    .update(nonce(size))
    .digest();
}

export function plaintextSize(diskSize: number) {
  if (!master) return diskSize;
  const payload = diskSize - SALT - MAC;
  const records = Math.ceil(payload / (BLOCK + TAG));
  const size = payload - records * TAG;
  if (size < 0 || Math.ceil(size / BLOCK) !== records)
    throw new Error("Invalid encrypted blob length");
  return size;
}

export function blobWriter(path: string) {
  const sink = Bun.file(path).writer();
  if (!master)
    return {
      write: (bytes: Uint8Array) => sink.write(bytes),
      flush: () => sink.flush(),
      end: (_hash?: string) => sink.end(),
    };
  const salt = randomBytes(SALT);
  const key = fileKey(salt);
  const pending = Buffer.allocUnsafe(BLOCK);
  let used = 0;
  let index = 0;
  let size = 0;
  sink.write(salt);

  function seal() {
    const cipher = createCipheriv("aes-256-gcm", key, nonce(index++));
    sink.write(cipher.update(pending.subarray(0, used)));
    cipher.final();
    sink.write(cipher.getAuthTag());
    used = 0;
  }
  return {
    write(bytes: Uint8Array) {
      size += bytes.length;
      for (let offset = 0; offset < bytes.length;) {
        const count = Math.min(BLOCK - used, bytes.length - offset);
        pending.set(bytes.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (used === BLOCK) seal();
      }
    },
    flush: () => sink.flush(),
    end(hash?: string) {
      if (hash !== undefined) {
        if (used) seal();
        sink.write(manifest(salt, hash, size));
      }
      return sink.end();
    },
  };
}

export async function openBlob(file: BunFile, hash: string) {
  const diskSize = (await file.stat()).size;
  const size = plaintextSize(diskSize);
  if (!master)
    return {
      size,
      body: (start: number, end: number) =>
        start === 0 && end === size - 1 ? file : file.slice(start, end + 1),
    };
  const salt = await file.slice(0, SALT).bytes();
  const footer = await file.slice(diskSize - MAC, diskSize).bytes();
  if (
    footer.length !== MAC ||
    !timingSafeEqual(footer, manifest(salt, hash, size))
  ) {
    throw new Error("Encrypted blob failed authentication");
  }
  const key = fileKey(salt);
  return {
    size,
    body(start: number, end: number) {
      let index = Math.floor(start / BLOCK);
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const base = index * BLOCK;
          const offset = SALT + index * (BLOCK + TAG);
          const length = Math.min(BLOCK, size - base);
          const record = await file
            .slice(offset, offset + length + TAG)
            .bytes();
          const cipher = createDecipheriv("aes-256-gcm", key, nonce(index++), {
            authTagLength: TAG,
          });
          cipher.setAuthTag(record.subarray(length));
          const plain = cipher.update(record.subarray(0, length));
          cipher.final();
          controller.enqueue(
            plain.subarray(Math.max(0, start - base), end - base + 1),
          );
          if (base + length > end) controller.close();
        },
      });
    },
  };
}
