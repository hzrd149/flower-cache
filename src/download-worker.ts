import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { blobWriter, encryptedStorage } from "./blob-storage";
import {
  CACHE_DIR,
  DOWNLOAD_BUDGET,
  DOWNLOAD_MAX_DURATION,
  DOWNLOAD_MIN_SPEED,
  DOWNLOAD_STALL_TIMEOUT,
  STREAM_THROUGH,
  STREAM_THROUGH_MIN_SIZE,
} from "./config";
import {
  buildCachePath,
  getPreferredExtensionFromMimeType,
  normalizeCacheExtension,
} from "./cache-file";
import {
  errorDownload,
  formatDurationMs,
  logDownload,
  warnDownload,
} from "./download-log";
import { fetchFromServer } from "./proxy";
import type {
  DownloadHeadersMessage,
  DownloadJob,
  DownloadProgressMessage,
  WorkerRequestMessage,
  WorkerResponseMessage,
  VerifiedCacheFile,
} from "./worker-protocol";

/** Bytes buffered in the file sink before forcing a flush, bounding memory use
 *  when an upstream delivers faster than the disk can absorb. */
const FLUSH_INTERVAL_BYTES = 4 * 1024 * 1024;

/** Thrown when an upstream transfer is aborted for making too little progress. */
class DownloadStalledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DownloadStalledError";
  }
}

/** Thrown when the bytes an upstream served don't hash to the requested id. */
class HashMismatchError extends Error {
  constructor() {
    super("Hash validation failed");
    this.name = "HashMismatchError";
  }
}

function getTempCachePath(sha256: string): string {
  return `${CACHE_DIR}/.${sha256}.${randomUUID()}.part`;
}

type TransferResult = { size: number } & (
  | { verified: true; file: VerifiedCacheFile }
  | { verified: false }
);

/**
 * How a transfer may turn into a stream.
 *
 * An upstream that declares a large enough body opens the stream on the first
 * chunk (`threshold` 0). One that declares nothing has to be measured instead:
 * the stream only opens once `threshold` bytes have arrived, proving the body
 * is large enough to be worth streaming. A body that ends first was a small
 * blob all along and is served the verified way, which is what makes
 * STREAM_THROUGH_MIN_SIZE mean the same thing for every upstream.
 *
 * Once open, the main thread reads the temp file directly while it grows, so
 * any number of requests (and byte ranges) can be served from one transfer.
 */
interface StreamGate {
  /** Bytes to receive before committing to a stream. */
  threshold: number;
  /** Opens the stream: posts the headers with where the bytes are landing. */
  begin: (tempPath: string, finalPath: string, written: number) => void;
  /** Set once `begin` has been called; failover is off from that point. */
  started: boolean;
}

async function writeValidatedBlobToCache(
  jobId: string,
  sha256: string,
  extension: string,
  upstreamStream: ReadableStream<Uint8Array>,
  transferAbort: AbortController,
  gate?: StreamGate,
): Promise<TransferResult> {
  await mkdir(CACHE_DIR, { recursive: true });

  const tempPath = getTempCachePath(sha256);
  const finalPath = buildCachePath(sha256, extension);
  const hasher = new Bun.CryptoHasher("sha256");
  const writer = blobWriter(tempPath);
  const transferStartedAt = performance.now();
  let size = 0;
  let flushedAt = 0;
  // A response that starts and never finishes is the cheapest way to pin a
  // download worker indefinitely, so bound the body read three ways: no bytes
  // for DOWNLOAD_STALL_TIMEOUT, sustained throughput under DOWNLOAD_MIN_SPEED,
  // and a hard DOWNLOAD_MAX_DURATION ceiling. Aborting the shared controller
  // also tears down the underlying fetch so the socket is released.
  let stallError: DownloadStalledError | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;

  const failTransfer = (reason: string): DownloadStalledError => {
    const error = new DownloadStalledError(reason);
    stallError ??= error;
    transferAbort.abort(stallError);
    return stallError;
  };

  const armStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(
      () => failTransfer(`no data for ${DOWNLOAD_STALL_TIMEOUT}ms`),
      DOWNLOAD_STALL_TIMEOUT,
    );
  };

  const maxDurationTimer = setTimeout(
    () => failTransfer(`transfer exceeded ${DOWNLOAD_MAX_DURATION}ms`),
    DOWNLOAD_MAX_DURATION,
  );

  try {
    const reader = upstreamStream.getReader();
    armStallTimer();

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      armStallTimer();
      hasher.update(value);
      size += value.length;
      writer.write(value);

      if (gate && !gate.started && size >= gate.threshold) {
        await writer.flush();
        flushedAt = size;
        gate.begin(tempPath, finalPath, size);
      }

      if (gate?.started) {
        // Readers on the main thread can only see what has reached the disk,
        // so flush every chunk while streaming and say how far it got.
        if (size > flushedAt) {
          await writer.flush();
          flushedAt = size;
          self.postMessage({
            type: "download:progress",
            jobId,
            written: size,
          } satisfies DownloadProgressMessage);
        }
      } else if (size - flushedAt >= FLUSH_INTERVAL_BYTES) {
        await writer.flush();
        flushedAt = size;
      }

      // Only judge throughput once the transfer has run at least as long as the
      // stall window, so slow starts and small blobs aren't measured on a
      // sample that is mostly connection setup.
      const elapsedMs = performance.now() - transferStartedAt;
      if (
        elapsedMs > DOWNLOAD_STALL_TIMEOUT &&
        size / (elapsedMs / 1000) < DOWNLOAD_MIN_SPEED
      ) {
        throw failTransfer(`throughput below ${DOWNLOAD_MIN_SPEED} B/s`);
      }
    }

    const digest = hasher.digest("hex").toLowerCase();
    await writer.end(digest);
    if (digest !== sha256.toLowerCase()) {
      try {
        await Bun.file(tempPath).delete();
      } catch {
        // ignore cleanup error
      }

      // Once the bytes are already on their way to a client there is nothing
      // to fail over to — report the transfer as unverified and let the caller
      // decide. A body that never crossed the gate was never served, so it
      // still gets the ordinary treatment: skip this server and try the next.
      if (gate?.started) {
        return { size, verified: false };
      }

      throw new HashMismatchError();
    }

    return { size, verified: true, file: { tempPath, finalPath } };
  } catch (error) {
    try {
      await writer.end();
    } catch {
      // ignore cleanup error
    }

    try {
      await Bun.file(tempPath).delete();
    } catch {
      // ignore cleanup error
    }

    // An abort surfaces here as a generic stream error; report the reason we
    // aborted for rather than the symptom.
    throw stallError ?? error;
  } finally {
    clearTimeout(stallTimer);
    clearTimeout(maxDurationTimer);
  }
}

/**
 * How many bytes must be seen before this response may be streamed, or
 * `undefined` if it may not be streamed at all.
 *
 * A declared length settles it up front. An undeclared one is measured as the
 * body arrives, so a chunked upstream can't quietly opt every blob — however
 * small — out of verify-before-send.
 */
function streamThresholdFor(
  job: DownloadJob,
  declaredSize: number | undefined,
): number | undefined {
  if (!STREAM_THROUGH || encryptedStorage) {
    return undefined;
  }

  if (declaredSize === undefined) {
    return STREAM_THROUGH_MIN_SIZE;
  }

  return declaredSize >= STREAM_THROUGH_MIN_SIZE ? 0 : undefined;
}

function readContentLength(response: Response): number | undefined {
  const header = response.headers.get("Content-Length");
  if (header === null) {
    return undefined;
  }

  const size = Number.parseInt(header, 10);
  return Number.isFinite(size) && size >= 0 ? size : undefined;
}

async function runDownload(job: DownloadJob): Promise<WorkerResponseMessage> {
  const startedAt = performance.now();
  const deadline = startedAt + DOWNLOAD_BUDGET;
  let sawInvalidBlob = false;
  let sawStalledUpstream = false;
  let budgetExhausted = false;
  let gate: StreamGate | undefined;

  for (const server of job.servers) {
    // Stop hunting once the overall time budget is spent, so a miss can't cost
    // REQUEST_TIMEOUT × (number of servers).
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      budgetExhausted = true;
      break;
    }

    // One controller per attempt, shared between the fetch and the body read so
    // the reader can tear down a transfer that stops making progress.
    const transferAbort = new AbortController();

    try {
      const response = await fetchFromServer(
        server,
        job.sha256,
        job.extension,
        undefined,
        0,
        remaining,
        transferAbort.signal,
      );

      if (!response || !response.ok || !response.body) {
        continue;
      }

      const extension = response.headers.get("Content-Type")
        ? getPreferredExtensionFromMimeType(
            response.headers.get("Content-Type"),
          )
        : normalizeCacheExtension(job.extension);

      const declaredSize = readContentLength(response);
      const threshold = streamThresholdFor(job, declaredSize);

      if (threshold !== undefined) {
        const contentType = response.headers.get("Content-Type") ?? undefined;
        gate = {
          threshold,
          started: false,
          begin: (tempPath, finalPath, written) => {
            gate!.started = true;
            self.postMessage({
              type: "download:headers",
              jobId: job.jobId,
              sha256: job.sha256,
              tempPath,
              finalPath,
              written,
              size: declaredSize,
              contentType,
              sourceUrl: response.url || undefined,
            } satisfies DownloadHeadersMessage);
            logDownload(
              job.sha256,
              `stream started from ${server} ${declaredSize ?? "unknown"} bytes`,
            );
          },
        };
      }

      const transfer = await writeValidatedBlobToCache(
        job.jobId,
        job.sha256,
        extension,
        response.body,
        transferAbort,
        gate,
      );

      const { size, verified } = transfer;
      if (verified) {
        logDownload(
          job.sha256,
          `verify ok ${size} bytes ${formatDurationMs(startedAt)}`,
        );
      } else {
        warnDownload(
          job.sha256,
          `verify failed after streaming ${size} bytes from ${server}; not cached`,
        );
      }

      return {
        type: "download:complete",
        jobId: job.jobId,
        sha256: job.sha256,
        ...transfer,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown worker error";

      // Once bytes have left for a client there is nothing to fail over to.
      if (gate?.started) {
        throw error;
      }

      // The gate never opened, so this attempt was ordinary buffered work and
      // the next server gets a clean one.
      gate = undefined;

      // A stalled upstream is that server's problem, not a job failure — drop it
      // and let the budget check at the top of the loop decide whether there is
      // time left to try another.
      if (error instanceof DownloadStalledError) {
        sawStalledUpstream = true;
        warnDownload(job.sha256, `download aborted from ${server}: ${message}`);
        continue;
      }

      if (error instanceof HashMismatchError) {
        sawInvalidBlob = true;
        warnDownload(job.sha256, `verify skipped invalid blob from ${server}`);
        continue;
      }

      throw error;
    }
  }

  if (sawInvalidBlob) {
    warnDownload(
      job.sha256,
      "verify miss after invalid upstream blob responses",
    );
  }
  if (sawStalledUpstream) {
    warnDownload(job.sha256, "verify miss after stalled upstream transfers");
  }
  if (budgetExhausted) {
    warnDownload(
      job.sha256,
      `download budget exhausted after ${formatDurationMs(startedAt)}`,
    );
  }
  logDownload(job.sha256, `verify miss ${formatDurationMs(startedAt)}`);
  return {
    type: "download:notFound",
    jobId: job.jobId,
    sha256: job.sha256,
  };
}

self.onmessage = async (event: MessageEvent<WorkerRequestMessage>) => {
  const message = event.data;

  if (message.type !== "download") {
    return;
  }

  try {
    const result = await runDownload(message);
    self.postMessage(result);
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : "Unknown worker error";

    errorDownload(message.sha256, `verify failed ${reason}`);

    self.postMessage({
      type: "download:error",
      jobId: message.jobId,
      sha256: message.sha256,
      error: reason,
    } satisfies WorkerResponseMessage);
  }
};
