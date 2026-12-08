// Main request handler for blob requests

import type { BunFile } from "bun";
import { openBlob } from "./blob-storage";
import type { ParsedRequest } from "./types";
import { ensureCacheDir, checkCache } from "./cache";
import {
  errorDownload,
  formatDurationMs,
  logDownload,
  warnDownload,
} from "./download-log";
import { getOrCreateDownload } from "./request-queue";
import {
  getDownloadWorkerPool,
  DownloadJobTimeoutError,
  DownloadQueueFullError,
  DownloadQueueTimeoutError,
} from "./worker-pool";
import { isKnownMissing, markMissing } from "./negative-cache";
import { resolveCandidateServers } from "./servers";
import type { DownloadOutcome } from "./worker-protocol";
import type { LiveDownload } from "./live-download";
import { parseRangeHeader, resolveRequestRange, ifRangeAllows } from "./range";
import {
  getContentType,
  addCorsHeaders,
  createErrorResponse,
  generateETag,
  checkIfNoneMatch,
  createNotModifiedResponse,
  getCacheControlHeaders,
} from "./response";

/** Live ranges up to this size are buffered so they carry a Content-Length. */
const BUFFERED_RANGE_LIMIT = 64 * 1024;

/**
 * Handle GET and HEAD requests for blobs
 * Checks cache first, then proxies to upstream servers
 */
export async function handleBlobRequest(
  req: Request,
  parsed: ParsedRequest,
): Promise<Response> {
  const { sha256, extension, authorPubkeys, serverHints } = parsed;
  const startedAt = performance.now();
  const etag = generateETag(sha256);

  // If-None-Match is evaluated before Range (RFC 9110 §13.2.2): a client that
  // already holds this immutable blob — or part of it — is told so either way.
  if (checkIfNoneMatch(req, etag)) {
    return createNotModifiedResponse(etag);
  }

  // Ensure cache directory exists
  await ensureCacheDir();

  // Check cache first
  const cachedFile = await checkCache(sha256);
  if (cachedFile) {
    return serveCachedFile(req, cachedFile, extension, etag, sha256);
  }

  // If we recently confirmed this blob is missing everywhere, answer 404
  // immediately instead of re-hunting every upstream server. This is what
  // stops repeated polling for a not-yet-existent blob from amplifying into
  // continuous upstream fan-out.
  if (isKnownMissing(sha256)) {
    logDownload(
      sha256,
      `download not found (cached) ${formatDurationMs(startedAt)}`,
    );
    return createErrorResponse(404, "Blob not found");
  }

  // Not in cache: start the download, or join the one already running. Every
  // request kind — full GET, Range, HEAD — shares it, and a large blob can be
  // answered from its temp file while it is still arriving.
  let outcome: DownloadOutcome;
  try {
    outcome = await getOrCreateDownload(sha256, async () => {
      const servers = await resolveCandidateServers(authorPubkeys, serverHints);

      if (servers.length === 0) {
        return { kind: "notFound" } as DownloadOutcome;
      }

      return getDownloadWorkerPool().download(sha256, servers, extension);
    });
  } catch (error) {
    if (
      error instanceof DownloadQueueFullError ||
      error instanceof DownloadQueueTimeoutError
    ) {
      logDownload(
        sha256,
        `download rejected (busy) ${formatDurationMs(startedAt)}`,
      );
      return addCorsHeaders(
        new Response("Server busy, try again later", {
          status: 503,
          headers: { "Retry-After": "5" },
        }),
      );
    }

    if (error instanceof DownloadJobTimeoutError) {
      logDownload(sha256, `download timed out ${formatDurationMs(startedAt)}`);
      return addCorsHeaders(
        new Response("Upstream download timed out", {
          status: 504,
          headers: { "Retry-After": "30" },
        }),
      );
    }

    throw error;
  }

  if (outcome.kind === "notFound") {
    markMissing(sha256);
    logDownload(sha256, `download not found ${formatDurationMs(startedAt)}`);
    return createErrorResponse(404, "Blob not found");
  }

  if (outcome.kind === "stream") {
    const response = await serveLiveDownload(
      req,
      outcome.live,
      extension,
      etag,
      startedAt,
    );
    if (response) {
      return response;
    }
    // The transfer has finished and verified; serve it from the cache.
  }

  const downloadedFile = await checkCache(sha256);
  if (!downloadedFile) {
    errorDownload(
      sha256,
      `download missing from cache ${formatDurationMs(startedAt)}`,
    );
    return createErrorResponse(500, "Downloaded blob was not written to cache");
  }

  const response = await serveCachedFile(req, downloadedFile, extension, etag, sha256);
  logDownload(
    sha256,
    `download served ${response.status} ${formatDurationMs(startedAt)}`,
  );
  return response;
}

/**
 * Answer from a download that is still being written. The hash is only known
 * once the last byte lands, so these bytes are served unverified; the cache
 * itself stays trustworthy because the worker only commits a blob to disk when
 * it hashes correctly.
 *
 * Returns null when the download has already finished and verified, so the
 * caller serves the cached file instead.
 */
async function serveLiveDownload(
  req: Request,
  live: LiveDownload,
  extension: string | undefined,
  etag: string,
  startedAt: number,
): Promise<Response | null> {
  const isHead = req.method === "HEAD";
  const sha256 = live.sha256;

  // Without a declared length there is nothing to put in Content-Range or
  // Content-Length, so only a plain GET can be answered before the transfer
  // ends. Everything else waits for it and is served from the cache.
  const needsSize =
    isHead ||
    (parseRangeHeader(req.headers.get("Range")) !== null &&
      ifRangeAllows(req, etag));
  if (live.size === undefined && needsSize) {
    await live.done;
  }

  if (live.state === "complete" && live.verified) {
    return null;
  }

  if (live.state === "failed") {
    // The transfer broke part-way (worker lost, upstream stalled). Nothing
    // was learned about the blob, so don't cache a verdict — just tell this
    // caller to come back.
    logDownload(
      sha256,
      `download interrupted upstream ${formatDurationMs(startedAt)}`,
    );
    return addCorsHeaders(
      new Response("Download interrupted, try again", {
        status: 503,
        headers: { "Retry-After": "1" },
      }),
    );
  }

  if (!live.readable) {
    // Streamed out to earlier requests, but the bytes didn't hash to the id
    // we asked for, so nothing was cached. Don't poison the negative cache —
    // the blob exists upstream, it just can't be trusted.
    warnDownload(
      sha256,
      `download unverified upstream ${formatDurationMs(startedAt)}`,
    );
    return createErrorResponse(502, "Upstream blob failed verification");
  }

  const contentType = extension
    ? getContentType(extension)
    : live.contentType || getContentType(undefined);

  if (live.size === undefined) {
    // Plain GET of a body of unknown length: stream it as it arrives.
    return addCorsHeaders(
      new Response(live.createBody(0), {
        status: 200,
        headers: {
          "Content-Type": contentType,
          ETag: etag,
          ...getCacheControlHeaders(),
        },
      }),
    );
  }

  return buildBlobResponse(req, {
    size: live.size,
    contentType,
    etag,
    body: async (start, end) => {
      const body = live.createBody(start, end);
      // Bun sends a streamed body chunked and drops our Content-Length, which
      // is valid alongside Content-Range but trips up strict clients on the
      // tiny probes players open with (Safari's `bytes=0-1`). Those are cheap
      // to buffer, so they go out with an exact length.
      if (end - start + 1 <= BUFFERED_RANGE_LIMIT) {
        return new Uint8Array(await new Response(body).arrayBuffer());
      }
      return body;
    },
  });
}

/**
 * Handle requests for cached files
 */
async function serveCachedFile(
  req: Request,
  cachedFile: BunFile,
  extension: string | undefined,
  etag: string,
  sha256: string,
): Promise<Response> {
  const blob = await openBlob(cachedFile, sha256);

  // Prefer the type the URL asked for; without an extension fall back to the
  // one the blob was stored under, so `/<sha256>` still plays as video/mp4.
  const contentType = extension
    ? getContentType(extension)
    : cachedFile.type || getContentType(undefined);

  return buildBlobResponse(req, {
    size: blob.size,
    contentType,
    etag,
    body: async (start, end) => {
      const body = blob.body(start, end);
      if (body instanceof ReadableStream && end - start + 1 <= BUFFERED_RANGE_LIMIT) {
        return new Uint8Array(await new Response(body).arrayBuffer());
      }
      return body;
    },
  });
}

/**
 * Build a GET/HEAD response for a blob of known size, honouring Range.
 *
 * HEAD ignores Range (RFC 9110 defines range handling for GET only) and
 * reports the full length, which is what players use to size a seek bar.
 */
async function buildBlobResponse(
  req: Request,
  blob: {
    size: number;
    contentType: string;
    etag: string;
    /** Bytes `start..end`, both inclusive. */
    body: (start: number, end: number) => BodyInit | Promise<BodyInit>;
  },
): Promise<Response> {
  const { size, contentType, etag } = blob;
  const headers = new Headers({
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    ETag: etag,
    ...getCacheControlHeaders(),
  });

  if (req.method === "HEAD") {
    headers.set("Content-Length", size.toString());
    return addCorsHeaders(new Response(null, { status: 200, headers }));
  }

  const resolution = resolveRequestRange(req, size, etag);

  if (resolution.kind === "unsatisfiable") {
    const response = createErrorResponse(416, "Range not satisfiable");
    response.headers.set("Content-Range", `bytes */${size}`);
    response.headers.set("Accept-Ranges", "bytes");
    return response;
  }

  if (resolution.kind === "range") {
    const { start, end } = resolution.range;
    headers.set("Content-Length", (end - start + 1).toString());
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    return addCorsHeaders(
      new Response(await blob.body(start, end), { status: 206, headers }),
    );
  }

  headers.set("Content-Length", size.toString());
  return addCorsHeaders(
    new Response(size === 0 ? null : await blob.body(0, size - 1), {
      status: 200,
      headers,
    }),
  );
}
