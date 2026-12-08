import type { LiveDownload } from "./live-download";

export interface DownloadJob {
  type: "download";
  jobId: string;
  sha256: string;
  extension?: string;
  servers: string[];
}

/**
 * Posted the moment the worker commits to streaming a transfer, so the main
 * thread can start answering requests from the temp file before a single byte
 * has been verified. From here on the worker reports disk progress.
 */
export interface DownloadHeadersMessage {
  type: "download:headers";
  jobId: string;
  sha256: string;
  tempPath: string;
  finalPath: string;
  /** Bytes already flushed to `tempPath`. */
  written: number;
  size?: number;
  contentType?: string;
  sourceUrl?: string;
}

/** More of a streamed transfer has been flushed to its temp file. */
export interface DownloadProgressMessage {
  type: "download:progress";
  jobId: string;
  written: number;
}

export interface VerifiedCacheFile {
  tempPath: string;
  finalPath: string;
}

export type DownloadCompleteMessage = {
  type: "download:complete";
  jobId: string;
  sha256: string;
  size: number;
  /**
   * False when the transfer was already being streamed to a client by the time
   * the hash came out wrong. The bytes were served; nothing was cached.
   */
} & (
  | { verified: true; file: VerifiedCacheFile }
  | { verified: false }
);

export interface DownloadNotFoundMessage {
  type: "download:notFound";
  jobId: string;
  sha256: string;
}

export interface DownloadErrorMessage {
  type: "download:error";
  jobId: string;
  sha256: string;
  error: string;
}

export type WorkerRequestMessage = DownloadJob;

export type WorkerResponseMessage =
  | DownloadHeadersMessage
  | DownloadProgressMessage
  | DownloadCompleteMessage
  | DownloadNotFoundMessage
  | DownloadErrorMessage;

/** What a streamed download reports once the whole transfer has finished. */
export interface StreamCompletion {
  size: number;
  /** True when the bytes hashed to the requested sha256 and were cached. */
  verified: boolean;
  error?: string;
}

/**
 * How a download ended up being delivered.
 *
 * - `stream`: bytes are landing on disk now and can be read from `live` at any
 *   offset as they arrive; the blob lands in the cache only if it verifies,
 *   which is known when `live.done` settles.
 * - `cached`: downloaded, verified and written; serve it from disk.
 * - `notFound`: no upstream had it.
 */
export type DownloadOutcome =
  | { kind: "stream"; live: LiveDownload }
  | { kind: "cached"; size: number }
  | { kind: "notFound" };
