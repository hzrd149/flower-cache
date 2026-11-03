// Request deduplication queue for in-flight blob downloads
// Prevents multiple concurrent requests for the same blob from triggering redundant upstream downloads

import type { DownloadOutcome } from "./worker-protocol";
import { formatDurationMs, logDownload, warnDownload } from "./download-log";

/**
 * Every request for a blob that is already downloading shares the same
 * outcome. A streamed outcome is a file being written to disk, so each request
 * reads its own byte range from it independently — the first play of a video,
 * a seek, and a second viewer all ride one upstream transfer.
 */
const inFlightDownloads = new Map<string, Promise<DownloadOutcome>>();

/**
 * Get or create a download for a given blob.
 *
 * Rejects with the pool's own error (queue full, timed out) for every caller,
 * since that says nothing about the blob and all of them should retry.
 *
 * @param sha256 - The SHA256 hash of the blob
 * @param downloadFn - Function that performs the actual download
 */
export function getOrCreateDownload(
  sha256: string,
  downloadFn: () => Promise<DownloadOutcome>,
): Promise<DownloadOutcome> {
  const existing = inFlightDownloads.get(sha256);
  if (existing) {
    return existing;
  }

  logDownload(sha256, "download start");
  const startedAt = performance.now();

  const download = downloadFn();
  inFlightDownloads.set(sha256, download);

  const release = () => {
    if (inFlightDownloads.get(sha256) === download) {
      inFlightDownloads.delete(sha256);
    }
  };

  download.then((outcome) => {
    if (outcome.kind !== "stream") {
      release();
      return;
    }

    // Hold the entry for the whole transfer, so later requests read from the
    // same file instead of opening their own upstream connection.
    void outcome.live.done.then((completion) => {
      release();
      if (completion.verified) {
        logDownload(
          sha256,
          `download streamed ${completion.size} bytes ${formatDurationMs(startedAt)}`,
        );
      } else {
        warnDownload(
          sha256,
          `download streamed unverified (${completion.error ?? "hash mismatch"}) ${formatDurationMs(startedAt)}`,
        );
      }
    });
  }, release);

  return download;
}
