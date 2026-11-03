// HTTP Range request handling (RFC 9110 §14)

/** A resolved, satisfiable byte range. Both ends are inclusive. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * What the Range header asks of a representation of a given size.
 *
 * - `none`: serve the whole representation with 200. Covers no header, a
 *   header we can't parse or don't support (RFC 9110 lets a server ignore
 *   Range), multiple ranges, and a failed If-Range.
 * - `range`: serve exactly these bytes with 206.
 * - `unsatisfiable`: every requested range lies past the end; answer 416.
 */
export type RangeResolution =
  | { kind: "none" }
  | { kind: "range"; range: ByteRange }
  | { kind: "unsatisfiable" };

/** One `first-last` / `first-` / `-suffix` spec, before a size is known. */
export type ParsedRangeSpec =
  | { start: number; end?: number }
  | { suffix: number };

const DIGITS = /^\d+$/;

/**
 * Parse a Range header into a single byte-range spec, or `null` if it should be
 * ignored. Multi-range requests are ignored rather than answered with
 * `multipart/byteranges`: media players never send them, and a full 200 is a
 * valid answer to any Range request.
 */
export function parseRangeHeader(
  header: string | null,
): ParsedRangeSpec | null {
  if (!header) {
    return null;
  }

  const eq = header.indexOf("=");
  if (eq < 0 || header.slice(0, eq).trim().toLowerCase() !== "bytes") {
    return null;
  }

  const specs = header.slice(eq + 1).split(",");
  if (specs.length !== 1) {
    return null;
  }

  const spec = specs[0]!.trim();
  const dash = spec.indexOf("-");
  if (dash < 0) {
    return null;
  }

  const first = spec.slice(0, dash).trim();
  const last = spec.slice(dash + 1).trim();

  if (first === "") {
    // Suffix range: the final N bytes.
    if (!DIGITS.test(last)) {
      return null;
    }
    return { suffix: Number(last) };
  }

  if (!DIGITS.test(first) || (last !== "" && !DIGITS.test(last))) {
    return null;
  }

  const start = Number(first);
  if (last === "") {
    return { start };
  }

  const end = Number(last);
  // first > last is syntactically invalid, so the header is ignored.
  return end < start ? null : { start, end };
}

/** Resolve a parsed spec against the representation's length. */
export function resolveRange(
  spec: ParsedRangeSpec,
  size: number,
): RangeResolution {
  if ("suffix" in spec) {
    if (spec.suffix === 0 || size === 0) {
      return { kind: "unsatisfiable" };
    }
    return {
      kind: "range",
      range: { start: Math.max(0, size - spec.suffix), end: size - 1 },
    };
  }

  if (spec.start >= size) {
    return { kind: "unsatisfiable" };
  }

  // A last-byte-pos past the end is clamped, not rejected (RFC 9110 §14.1.2).
  // Safari's first probe is `bytes=0-1`; others ask for far more than exists.
  const end = spec.end === undefined ? size - 1 : Math.min(spec.end, size - 1);
  return { kind: "range", range: { start: spec.start, end } };
}

/**
 * Whether an If-Range precondition lets the Range header apply. Blobs are
 * content-addressed, so the only validator is the strong ETag; an HTTP-date
 * can't be compared against anything and is treated as a mismatch, which falls
 * back to the always-correct full response.
 */
export function ifRangeAllows(req: Request, etag: string): boolean {
  const ifRange = req.headers.get("If-Range");
  if (ifRange === null) {
    return true;
  }

  return ifRange.trim() === etag;
}

/** Work out how a GET for a representation of `size` bytes should be answered. */
export function resolveRequestRange(
  req: Request,
  size: number,
  etag: string,
): RangeResolution {
  const spec = parseRangeHeader(req.headers.get("Range"));
  if (!spec || !ifRangeAllows(req, etag)) {
    return { kind: "none" };
  }

  return resolveRange(spec, size);
}
