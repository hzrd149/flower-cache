const HEADER_BYTES = 32;
const DOMAIN = Buffer.from("blossom/inventory/v1\0", "ascii");

export interface InventoryFilterSize {
  bits: number;
  probes: number;
}

function sizeFilter(count: number): InventoryFilterSize {
  const log2 = Math.log(2);
  const bits = Math.max(
    256,
    8 * Math.ceil((-count * Math.log(0.01)) / log2 ** 2 / 8),
  );
  const probes = Math.max(1, Math.min(32, Math.round((bits / count) * log2)));
  return { bits, probes };
}

/** Encode a cutoff and its distinct, normalized SHA-256 hashes as BUD-14 v1. */
export async function encodeInventoryFilter(
  snapshotAt: number,
  hashes: readonly string[],
  size = hashes.length > 0 ? sizeFilter(hashes.length) : { bits: 8, probes: 1 },
): Promise<Uint8Array<ArrayBuffer>> {
  const { bits, probes } = size;
  const body = new Uint8Array(HEADER_BYTES + bits / 8);
  body.set([0x42, 0x4c, 0x4d, 0x46, 1, 1, probes]);
  const header = new DataView(body.buffer);
  header.setBigUint64(8, BigInt(snapshotAt), true);
  header.setBigUint64(16, BigInt(hashes.length), true);
  header.setBigUint64(24, BigInt(bits), true);

  const modulus = BigInt(bits);
  const input = Buffer.alloc(DOMAIN.length + 32);
  DOMAIN.copy(input);

  for (const [index, hash] of hashes.entries()) {
    // Let the server handle requests between batches of SHA-256 calculations.
    if (index > 0 && index % 4096 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    input.write(hash, DOMAIN.length, 32, "hex");
    const digest = Bun.SHA256.hash(input);
    const words = new DataView(
      digest.buffer,
      digest.byteOffset,
      digest.byteLength,
    );
    let position = words.getBigUint64(0, true) % modulus;
    const step = (words.getBigUint64(8, true) | 1n) % modulus;
    for (let probe = 0; probe < probes; probe++) {
      const byte = HEADER_BYTES + Number(position / 8n);
      body[byte] = body[byte]! | (1 << Number(position % 8n));
      position = (position + step) % modulus;
    }
  }

  return body;
}
