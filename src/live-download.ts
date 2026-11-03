// Main-thread view of a download that is still being written to disk.
//
// The download worker writes the blob to a temporary file and reports how many
// bytes have reached the disk. Any number of requests can read from that file
// at their own offsets while it grows, which is what lets a media player issue
// `Range` requests (the initial `bytes=0-`, Safari's `bytes=0-1` probe, a seek)
// against a blob whose first download hasn't finished yet. The download itself
// runs to completion whether or not anyone is still reading, so the cache fills
// even when the player hangs up to seek.

import { open, type FileHandle } from "node:fs/promises";
import {
  RANGE_PROXY_GAP,
  REQUEST_TIMEOUT,
  DOWNLOAD_STALL_TIMEOUT,
} from "./config";
import { warnDownload } from "./download-log";
import type { StreamCompletion } from "./worker-protocol";

/** Largest single read from the temp file per pull. */
const READ_CHUNK_SIZE = 256 * 1024;

export interface LiveDownloadInit {
  sha256: string;
  tempPath: string;
  /** Where the blob lands once verified; read from here if the temp file is already gone. */
  finalPath: string;
  /** Length the upstream declared, if any. */
  size?: number;
  contentType?: string;
  /** URL the bytes are coming from, for fetching ranges ahead of the download. */
  sourceUrl?: string;
  /** Bytes already on disk when the stream opened. */
  written: number;
}

type LiveState = "open" | "complete" | "failed";

export class LiveDownload {
  readonly sha256: string;
  readonly size?: number;
  readonly contentType?: string;
  readonly sourceUrl?: string;
  /** Resolves once the transfer has ended, however it ended. Never rejects. */
  readonly done: Promise<StreamCompletion>;

  /** Bytes that are on disk and safe to read. */
  written: number;
  state: LiveState = "open";
  verified = false;
  error?: string;

  private resolveDone!: (completion: StreamCompletion) => void;
  private file: Promise<FileHandle | null>;
  private fileClosed = false;
  private readers = 0;
  private waiters: Array<() => void> = [];

  constructor(init: LiveDownloadInit) {
    this.sha256 = init.sha256;
    this.size = init.size;
    this.contentType = init.contentType;
    this.sourceUrl = init.sourceUrl;
    this.written = init.written;
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });

    // Open straight away and keep the handle: an open descriptor survives the
    // worker renaming the temp file into the cache (or deleting it after a hash
    // mismatch), so readers never race those.
    this.file = open(init.tempPath, "r").catch(() =>
      open(init.finalPath, "r").catch(() => null),
    );
  }

  /** More bytes reached the disk. */
  progress(written: number): void {
    if (this.state !== "open" || written <= this.written) {
      return;
    }
    this.written = written;
    this.wake();
  }

  /** The worker finished the transfer; `verified` says whether it was cached. */
  complete(size: number, verified: boolean): void {
    if (this.state !== "open") {
      return;
    }
    this.state = "complete";
    this.verified = verified;
    this.written = Math.max(this.written, size);
    this.resolveDone({ size, verified });
    this.wake();
    this.maybeClose();
  }

  /** The transfer broke part-way; readers waiting for more bytes are errored. */
  fail(error: string): void {
    if (this.state !== "open") {
      return;
    }
    this.state = "failed";
    this.error = error;
    this.resolveDone({ size: this.written, verified: false, error });
    this.wake();
    this.maybeClose();
  }

  /**
   * Whether a new reader can still be served from this download. False once it
   * has ended and every earlier reader has let go of the file.
   */
  get readable(): boolean {
    return !this.fileClosed && this.state !== "failed";
  }

  /**
   * Bytes `start..end` (inclusive) as a stream. With `end` undefined the stream
   * runs to the end of the transfer, whatever its length turns out to be.
   */
  createBody(start: number, end?: number): ReadableStream<Uint8Array> {
    this.readers += 1;

    let pos = start;
    let released = false;
    let proxyTried = false;
    let proxy: UpstreamRange | null = null;

    const release = () => {
      if (released) {
        return;
      }
      released = true;
      proxy?.cancel();
      proxy = null;
      this.readers -= 1;
      this.maybeClose();
    };

    const fail = (
      controller: ReadableStreamDefaultController<Uint8Array>,
      message: string,
    ) => {
      release();
      controller.error(new Error(message));
    };

    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          while (true) {
            if (end !== undefined && pos > end) {
              release();
              controller.close();
              return;
            }

            // Prefer the local copy as soon as it covers the next byte, even if
            // an upstream range was carrying the response until now.
            if (pos < this.written) {
              if (proxy) {
                proxy.cancel();
                proxy = null;
              }

              const file = await this.file;
              if (!file) {
                fail(controller, "Download file is unavailable");
                return;
              }

              const limit = end === undefined ? this.written - 1 : end;
              const length = Math.min(
                READ_CHUNK_SIZE,
                this.written - pos,
                limit - pos + 1,
              );
              const buffer = new Uint8Array(length);
              const { bytesRead } = await file.read(buffer, 0, length, pos);
              if (bytesRead > 0) {
                pos += bytesRead;
                controller.enqueue(
                  bytesRead === length ? buffer : buffer.subarray(0, bytesRead),
                );
                return;
              }
            }

            if (this.state === "failed") {
              fail(controller, this.error ?? "Download failed");
              return;
            }

            if (this.state === "complete" && pos >= this.written) {
              if (end !== undefined && pos <= end) {
                fail(controller, "Download ended before the requested range");
                return;
              }
              release();
              controller.close();
              return;
            }

            // The reader is ahead of the download. A big enough gap is worth
            // fetching from the upstream directly rather than making a seeking
            // player wait for every byte in between.
            if (
              !proxy &&
              !proxyTried &&
              end !== undefined &&
              this.sourceUrl &&
              pos - this.written >= RANGE_PROXY_GAP
            ) {
              proxyTried = true;
              proxy = await UpstreamRange.open(
                this.sha256,
                this.sourceUrl,
                pos,
                end,
              );
              continue;
            }

            if (proxy) {
              const chunk = await proxy.read();
              if (chunk && chunk.length > 0) {
                const wanted = end === undefined ? chunk.length : end - pos + 1;
                const piece =
                  chunk.length > wanted ? chunk.subarray(0, wanted) : chunk;
                pos += piece.length;
                controller.enqueue(piece);
                return;
              }
              // Upstream range ended, stalled or broke: fall back to waiting on
              // the download, which is fetching the same bytes anyway.
              proxy.cancel();
              proxy = null;
              continue;
            }

            await this.waitForChange();
          }
        } catch (error) {
          fail(
            controller,
            error instanceof Error ? error.message : "Read failed",
          );
        }
      },
      cancel: () => {
        release();
      },
    });
  }

  private waitForChange(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      waiter();
    }
  }

  private maybeClose(): void {
    if (this.state === "open" || this.readers > 0 || this.fileClosed) {
      return;
    }
    this.fileClosed = true;
    void this.file.then((file) => file?.close()).catch(() => {});
  }
}

/**
 * A byte range fetched straight from the upstream that is serving a download,
 * used to answer a seek far ahead of what has been written locally. Like
 * stream-through itself these bytes are unverified; the cache only ever holds
 * the downloaded blob once it hashes correctly.
 */
class UpstreamRange {
  private constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly abort: AbortController,
  ) {}

  static async open(
    sha256: string,
    url: string,
    start: number,
    end: number,
  ): Promise<UpstreamRange | null> {
    const abort = new AbortController();
    const headerTimer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT);

    try {
      const response = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        signal: abort.signal,
      });

      // Only an exact partial answer is usable; a 200 would mean reading (and
      // discarding) everything before `start`, which the download already does.
      const contentRange = response.headers.get("Content-Range");
      const match = contentRange?.match(/^bytes\s+(\d+)-(\d+)\//i);
      if (
        response.status !== 206 ||
        !response.body ||
        !match ||
        Number(match[1]) !== start
      ) {
        abort.abort();
        return null;
      }

      return new UpstreamRange(response.body.getReader(), abort);
    } catch (error) {
      abort.abort();
      warnDownload(
        sha256,
        `range proxy failed ${error instanceof Error ? error.message : error}`,
      );
      return null;
    } finally {
      clearTimeout(headerTimer);
    }
  }

  /** Next chunk, or null when the range ended, stalled or failed. */
  async read(): Promise<Uint8Array | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.reader.read(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), DOWNLOAD_STALL_TIMEOUT);
        }),
      ]);
      if (!result || result.done) {
        return null;
      }
      return result.value;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  cancel(): void {
    this.abort.abort();
    this.reader.cancel().catch(() => {});
  }
}
