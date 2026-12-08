# flower-cache

A high-performance Blossom proxy server that caches blobs locally and proxies requests to upstream Blossom servers. Implements [BUD-01](https://github.com/hzrd149/blossom/blob/master/buds/01.md) and [BUD-10](https://github.com/hzrd149/blossom/blob/master/buds/10.md) URL schemas for decentralized blob storage and retrieval.

## Features

- **Streaming Responses**: Streams blob data to clients immediately as it arrives from upstream servers, reducing latency for large files
- **Incremental Hash Calculation**: Calculates SHA-256 hash incrementally while streaming, validating blob integrity without buffering
- **Streaming Cache Writes**: Writes blobs to cache incrementally as data arrives, minimizing memory usage
- **Request Deduplication**: Multiple concurrent requests for the same blob share a single upstream fetch, eliminating redundant network traffic
- **Local Caching**: Automatically caches downloaded blobs to disk for fast subsequent access
- **LRU Cache Pruning**: Automatically removes least-recently-used blobs when cache size limit is exceeded
- **SHA-256 Validation**: Validates blob integrity before caching to ensure data integrity
- **ETag Support**: Implements HTTP ETags for efficient client-side caching (304 Not Modified responses)
- **Range Requests**: Supports HTTP range requests for partial content delivery (video streaming, resume downloads)
- **Multi-Server Proxying**: Tries multiple upstream servers in order until blob is found
- **CORS Support**: Full CORS headers for cross-origin requests
- **Author Server Resolution**: BUD-03 author server list resolution for automatic server discovery
- **High Performance**: Built with [Bun](https://bun.com) for maximum speed

## Installation

```bash
bun install
```

## Usage

### Running with bunx (Quick Start)

Run directly from GitHub without cloning:

```bash
bunx https://github.com/hzrd149/flower-cache
```

The server will start on port 24242 (configurable via `PORT` environment variable). You can also set environment variables:

```bash
PORT=8080 FALLBACK_SERVERS="https://blossom.primal.net" bunx https://github.com/hzrd149/flower-cache
```

### Running with Bun

Start the server:

```bash
bun run index.ts
```

The server will start on port 24242 (configurable via `PORT` environment variable).

### Optional encrypted blob storage (Bun or Docker)

Set `CACHE_ENCRYPTION_KEY` to the output of `openssl rand -hex 32` in the
service environment or its private `.env` file. Generate it once, keep a backup
outside the cache, and supply the same value on every restart. No filesystem
setup or other encryption flag is required. Leave the variable **unset** for
ordinary plaintext storage.

Start with an empty `CACHE_DIR` (for Compose, the directory mounted at `/cache`).
The server refuses to initialize encryption over a populated plaintext cache,
and refuses an encrypted directory if its key is missing or incorrect. Keep the
hidden `.flower-encryption-v1` marker with backups. To migrate or rotate keys,
use a fresh cache and refetch or re-upload blobs through the API; copying files
directly bypasses encryption. Existing plaintext copies are unaffected.

Blob contents, including uploads and partial downloads, are written as
authenticated AES-256-GCM chunks. Filenames, hashes, sizes, and SQLite metadata
remain visible. Cache misses wait for download verification before serving;
cached GET and Range responses decrypt only the requested chunks.

Linux deployments can independently require a host-managed encrypted directory
with `CACHE_ENCRYPTION=fscrypt`. That check requires `fscryptctl` in the runtime.

### Running with Docker

#### Using Docker Compose (Recommended)

The easiest way to run with Docker:

```bash
docker-compose up -d
```

The cache directory (`./cache`) will be persisted as a volume. You can customize configuration using environment variables in a `.env` file or by setting them before running:

```bash
FALLBACK_SERVERS="https://blossom.primal.net" docker-compose up -d
```

**Note:** The default port mapping is `24242:24242`. To use a different port, either modify the `ports` section in `docker-compose.yml` or use `docker run` directly (see below).

#### Using Docker directly

Build the image:

```bash
docker build -t flower-cache .
```

Run the container:

```bash
docker run -d \
  --name flower-cache \
  -p 24242:24242 \
  -v $(pwd)/cache:/cache \
  -e LOOKUP_RELAYS="wss://purplepag.es" \
  -e FALLBACK_SERVERS="https://blossom.primal.net" \
  --restart unless-stopped \
  ghcr.io/hzrd149/flower-cache:latest
```

## API Endpoints

### GET /<sha256>[.ext][?as=<pubkey>&xs=<server>]

Retrieve a blob by its SHA-256 hash.

**Parameters:**

- `sha256` (path): 64-character hexadecimal SHA-256 hash of the blob
- `.ext` (optional): File extension (e.g., `.pdf`, `.png`)
- `as` (query, optional): Author pubkey(s) for server discovery (can be repeated)
- `xs` (query, optional): Server hint(s) where blob may be available, per [BUD-10](https://github.com/hzrd149/blossom/blob/master/buds/10.md) (can be repeated). The legacy `sx` alias is also accepted.

**Example:**

```bash
# Basic request
curl http://localhost:24242/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf

# With server hints
curl "http://localhost:24242/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf?xs=cdn.example.com&xs=blossom.primal.net"

# With author pubkey
curl "http://localhost:24242/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf?as=ec4425ff5e9446080d2f70440188e3ca5d6da8713db7bdeef73d0ed54d9093f0"
```

### GET /inventory

Set `ENABLE_INVENTORY=true` to publish a binary [BUD-14 inventory snapshot](https://github.com/hzrd149/blossom/pull/120).
It covers finalized blobs in the local cache. Use a cache directory managed
exclusively by this Flower Cache process.

`INVENTORY_REFRESH_SECONDS` sets the refresh cadence and HTTP cache lifetime
(default 300 seconds). `OPTIONS /inventory` advertises support, and clients can
send the snapshot's ETag in `If-None-Match` to revalidate it. Before the first
successful build, `GET /inventory` returns `503`. An empty cache returns a valid
binary filter.

Anyone can download the filter and test candidate hashes offline. A match is
probabilistic, and the snapshot can lag uploads and removals. Use
`HEAD /<sha256>` to check current availability.

### HEAD /<sha256>[.ext][?as=<pubkey>&xs=<server>]

Check if a blob exists without downloading it.

**Example:**

```bash
curl -I http://localhost:24242/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf
```

### PUT /<sha256>

Upload a blob using the BUD-13 path-based endpoint. The request body must hash to the SHA-256 value in the path.

**Example:**

```bash
sha=$(sha256sum ./file.png | cut -d ' ' -f 1)
curl -X PUT \
  -H "Content-Type: image/png" \
  --data-binary @./file.png \
  "http://localhost:24242/$sha"
```

### PUT /<sha256>?url=<source>

Mirror a blob from one or more absolute `http` or `https` source URLs using BUD-13 remote source upload mode. Repeat the `url` parameter to provide fallback sources. The fetched bytes must hash to the SHA-256 value in the path.

**Example:**

```bash
curl -X PUT \
  "http://localhost:24242/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553?url=https%3A%2F%2Fcdn.example.com%2Fb1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf"
```

### PUT /<sha256>?xs=<server>&as=<pubkey>

Mirror a blob from Blossom servers using BUD-10-style source hints. The server uses the same source ordering as GET requests: `xs`/`sx` server hints first, then `as` author server list resolution, then configured fallback servers.

**Example:**

```bash
curl -X PUT \
  "http://localhost:24242/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553?xs=cdn.example.com&as=ec4425ff5e9446080d2f70440188e3ca5d6da8713db7bdeef73d0ed54d9093f0"
```

### PUT /upload

Upload a blob using the legacy BUD-02 endpoint. If provided, the optional `X-SHA-256` header must match the uploaded body.

### OPTIONS /\*

CORS preflight requests are automatically handled.

## How It Works

1. **Request Parsing**: Extracts SHA-256 hash, file extension, and query parameters from URL
2. **Cache Check**: First checks local cache directory (`./cache/`) for the blob
3. **Request Deduplication**: If multiple requests arrive for the same uncached blob, they share a single upstream fetch
4. **Server Proxying**: If not cached, tries upstream servers in this order:
   - Server hints from `xs` query parameter
   - Author servers (from `as` query parameter via BUD-03 resolution)
   - Fallback servers (from `FALLBACK_SERVERS` environment variable, if configured)
5. **Transfer**: As data arrives from upstream it is hashed incrementally and written to a temporary file
6. **Stream-through**: Once the transfer is known to be large enough (see `STREAM_THROUGH_MIN_SIZE`),
   the response starts immediately and chunks are relayed to the client as they arrive, rather than
   the client waiting for the whole download. See [Stream-through](#stream-through) below
7. **Hash Validation**: When the transfer completes, the computed hash is checked against the requested one
8. **Cache Commit**: Only a blob that hashes correctly is renamed into the cache; a bad one is deleted
9. **Response**: Returns blob with proper headers (Content-Type, ETag, Cache-Control)

### Stream-through

Time-to-first-byte on a cache miss used to be the length of the entire upstream transfer — a large
blob from a slow server meant a long silence before anything reached the client. Misses are now
served while they download.

The catch is that a blob's hash isn't known until its last byte arrives, so a streamed response is
sent before it can be verified. The trade-off is drawn deliberately:

- **The cache is never wrong.** A blob is only committed to `CACHE_DIR` after it hashes correctly,
  so a bad upstream can never poison later requests. It is written to a temporary file first and
  deleted on mismatch.
- **Small blobs are still verified first.** Below `STREAM_THROUGH_MIN_SIZE` (2MB by default) the old
  download-verify-serve path is used, which also keeps the ability to fail over to another server
  when one serves the wrong bytes. Blobs that big are fast to fetch anyway. An upstream that doesn't
  declare a `Content-Length` is measured as it arrives, so the threshold means the same thing either
  way.
- **Above the threshold, bytes are served unverified.** If the hash turns out to be wrong the client
  keeps what it got (with a warning logged and nothing cached). Clients that verify hashes
  themselves — as Blossom clients generally do — still catch it. Set `STREAM_THROUGH=false` to
  return to store-and-forward everywhere.

Once a transfer streams, every request for that blob is answered from its temporary file while it
grows: full `GET`s, `Range` requests at any offset, and `HEAD` (which gets the full `Content-Length`
straight away). Concurrent requests share one upstream fetch, and the download runs to completion
even if the client that started it hangs up, so a media player that cancels a request to seek
doesn't throw the cache fill away.

A `Range` request that starts more than `RANGE_PROXY_GAP` (4MB by default) beyond what has been
downloaded so far is fetched from the upstream directly with its own range request, so seeking ahead
during a first play, or reading an MP4 index stored at the end of the file, doesn't wait for every
byte in between. The response switches back to the local file as soon as the download catches up.
If the upstream doesn't support ranges, the request waits for the download instead.

## Caching

### Local Cache

Blobs are cached in the `./cache/` directory using the SHA-256 hash as the filename (no extension). The cache directory is created automatically on first run.

The cache uses an SQLite database to track access times for each blob, enabling efficient Least-Recently-Used (LRU) pruning when a maximum cache size is configured. Access times are updated automatically on every cache hit, ensuring accurate tracking without relying on filesystem access times.

#### Cache Size Management

If `MAX_CACHE_SIZE` is configured, the cache will automatically prune least-recently-used blobs when the total cache size exceeds the limit. Pruning reduces the cache to 90% of the maximum size to provide headroom for new blobs.

**Example:**

- If `MAX_CACHE_SIZE=10GB` and the cache reaches 10GB, it will prune until it's at 9GB
- The oldest accessed blobs (by `last_accessed` timestamp) are removed first
- Pruning happens automatically after new blobs are written to cache

### HTTP Caching

The server implements comprehensive HTTP caching:

- **ETag**: Every response includes an `ETag` header with the SHA-256 hash
- **Cache-Control**: `public, max-age=31536000, immutable` (1 year, immutable since content-addressed)
- **304 Not Modified**: Returns 304 when client sends matching `If-None-Match` header (also for range requests)

### Range Requests

Supports HTTP range requests (RFC 9110), so browser `<video>`/`<audio>` playback and seeking work on
both cached blobs and cache misses that are still downloading (see [Stream-through](#stream-through)):

```bash
# Request bytes 0-1023
curl -H "Range: bytes=0-1023" http://localhost:24242/<sha256>.mp4

# Request from byte 1024 to end
curl -H "Range: bytes=1024-" http://localhost:24242/<sha256>.mp4

# Request the last 500 bytes
curl -H "Range: bytes=-500" http://localhost:24242/<sha256>.mp4
```

- A range that runs past the end is clamped to the blob size. One that starts past the end gets
  `416` with `Content-Range: bytes */<size>`.
- `If-Range` is honoured against the ETag. Multi-range and malformed headers are answered with the
  full blob (`200`), which RFC 9110 allows.
- `Content-Range`, `Accept-Ranges` and `Content-Length` are exposed to cross-origin scripts, so
  fetch/MSE-based players can read them.
- Without an extension in the URL, the `Content-Type` comes from the type the blob was stored
  under, so `/<sha256>` still plays as `video/mp4`.

## Configuration

All configuration can be done via environment variables. You can also edit `src/config.ts` directly, but environment variables take precedence.

### Environment Variables

| Variable                     | Description                                                                                                                 | Default                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `PORT`                       | Server port number                                                                                                          | `24242`                                             |
| `CACHE_DIR`                  | Cache directory path where blobs are stored                                                                                 | `./cache`                                           |
| `CACHE_METADATA_DIR`         | Directory for `.cache-metadata.db` and its SQLite sidecar files                                                              | `CACHE_DIR`                                         |
| `MAX_CACHE_SIZE`             | Maximum cache size (e.g., `10GB`, `500MB`, `1TB`). When exceeded, least-recently-used blobs are pruned.                     | (no limit)                                          |
| `REQUEST_TIMEOUT`            | Upstream request timeout in milliseconds (per server attempt)                                                               | `10000` (10s)                                       |
| `DOWNLOAD_BUDGET`            | Time budget for finding a server that has the blob, bounding worst-case miss cost (excludes the transfer itself)            | `30000` (30s)                                       |
| `DOWNLOAD_STALL_TIMEOUT`     | Abort an upstream transfer that delivers no bytes for this long                                                             | `15000` (15s)                                       |
| `DOWNLOAD_MIN_SPEED`         | Minimum sustained upstream throughput in bytes/sec, enforced after `DOWNLOAD_STALL_TIMEOUT` has elapsed                     | `16384` (16 KiB/s)                                  |
| `DOWNLOAD_MAX_DURATION`      | Hard ceiling on a single blob transfer regardless of throughput                                                             | `1800000` (30m)                                     |
| `STREAM_THROUGH`             | Serve a cache miss while it is still downloading instead of waiting for the whole transfer                                  | `true`                                              |
| `STREAM_THROUGH_MIN_SIZE`    | Blob size (e.g. `2MB`) at or above which a miss is streamed; smaller blobs are verified before a byte is sent               | `2MB`                                               |
| `RANGE_PROXY_GAP`            | How far (e.g. `4MB`) a range may start beyond an in-flight download before it is fetched from the upstream directly         | `4MB`                                               |
| `MAX_DOWNLOAD_QUEUE`         | Max downloads queued for a free worker before requests are rejected with `503` (spam/backpressure guard)                    | `100`                                               |
| `DOWNLOAD_QUEUE_TIMEOUT`     | How long a download may wait for a free worker before the caller gets a `503`                                               | `30000` (30s)                                       |
| `DOWNLOAD_JOB_TIMEOUT`       | Backstop covering queue wait plus execution; on expiry the caller gets a `504` and the worker is replaced                   | `DOWNLOAD_BUDGET + DOWNLOAD_MAX_DURATION + 30000`   |
| `WORKER_RESPAWN_DELAY`       | Delay before replacing a lost download worker (rate-limits crash loops)                                                     | `1000` (1s)                                         |
| `REQUEST_IDLE_TIMEOUT`       | Seconds a client connection may sit without traffic before Bun closes it (max `255`)                                        | `120` (2m)                                          |
| `NEGATIVE_CACHE_TTL`         | How long (ms) to remember a not-found blob and answer repeats with an instant `404` (`0` disables)                          | `60000` (60s)                                       |
| `NEGATIVE_CACHE_MAX_ENTRIES` | Max distinct missing hashes remembered by the negative cache (bounds memory)                                                | `10000`                                             |
| `MAX_REDIRECTS`              | Maximum number of redirects to follow                                                                                       | `5`                                                 |
| `USER_SERVER_LIST_TIMEOUT`   | Upper bound (ms) on looking up user server lists from Nostr relays (BUD-03); lookups end early once every relay answers     | `5000` (5s)                                         |
| `LOOKUP_RELAYS`              | Comma-separated list of Nostr relay URLs for author server lookup (BUD-03)                                                  | (empty)                                             |
| `FALLBACK_SERVERS`           | Comma-separated list of Blossom server URLs to try as last resort (must include protocol: http:// or https://)              | (empty)                                             |
| `ALLOWED_UPLOAD_IPS`         | Comma-separated list of allowed IP addresses and CIDR ranges for upload/delete endpoints (e.g., `192.168.0.0/24,127.0.0.1`) | `127.0.0.0/8,::1,::ffff:127.0.0.1` (localhost only) |

### Storing the metadata database separately

Set `CACHE_METADATA_DIR` to a writable directory separate from `CACHE_DIR`, for
example `CACHE_METADATA_DIR=./cache-metadata`. This works with or without blob
encryption. The database is plaintext unless the volume holding it is encrypted.

For Docker Compose, set `CACHE_METADATA_DIR` to a container path such as
`/cache-metadata` and add a persistent mount such as
`./cache-metadata:/cache-metadata` to the service's `volumes` list.

To keep existing metadata, stop flower-cache and move `.cache-metadata.db`
and any accompanying `-wal` and `-shm` files into the new directory before
restarting. If no database is present there, flower-cache rebuilds it from the
blob files using their modification times in place of the original timestamps.

### Using Multiple Environment Variables

You can set multiple environment variables at once:

```bash
PORT=8080 CACHE_DIR="./my-cache" REQUEST_TIMEOUT=60000 FALLBACK_SERVERS="https://blossom.primal.net" bun run index.ts
```

Or use a `.env` file (Bun automatically loads `.env` files). See `.env.example` for a complete example:

```bash
# .env
PORT=8080
CACHE_DIR=./my-cache
MAX_CACHE_SIZE=10GB
REQUEST_TIMEOUT=60000
LOOKUP_RELAYS=wss://relay1.example.com,wss://relay2.example.com
FALLBACK_SERVERS=https://blossom.primal.net,https://cdn.example.com
ALLOWED_UPLOAD_IPS=192.168.0.0/24,127.0.0.1
```

## Using from Web Apps

web applications can use this proxy server to fetch blobs from any BUD-01 or BUD-10 source. The proxy handles server discovery, caching, and validation automatically.

### Transforming BUD-01 URLs

Convert BUD-01 URLs to use the proxy by extracting the server domain and adding it as the `xs` parameter:

```javascript
// Transform BUD-01 URL to proxy URL
function transformBud01Url(originalUrl, proxyBase = "http://localhost:24242") {
  const url = new URL(originalUrl);
  const pathParts = url.pathname.split("/").filter(Boolean);
  const sha256WithExt = pathParts[pathParts.length - 1]; // e.g., "abc123...def.pdf"

  // Extract server domain (remove protocol)
  const server = url.hostname;

  // Build proxy URL with xs parameter
  const proxyUrl = new URL(`/${sha256WithExt}`, proxyBase);
  proxyUrl.searchParams.append("xs", server);

  return proxyUrl.toString();
}

// Example usage
const originalUrl =
  "https://cdn.example.com/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf";
const proxyUrl = transformBud01Url(originalUrl);
// Result: "http://localhost:24242/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf?xs=cdn.example.com"
```

### Transforming BUD-10 URIs

Convert BUD-10 URIs (with `blossom:` scheme) to proxy URLs, preserving server hints and author pubkeys:

```javascript
// Transform BUD-10 URI to proxy URL
function transformBud10Uri(blossomUri, proxyBase = "http://localhost:24242") {
  // Remove "blossom:" prefix and parse
  const uri = blossomUri.replace(/^blossom:/, "");
  const [pathPart, queryPart] = uri.split("?");

  // Build proxy URL
  const proxyUrl = new URL(`/${pathPart}`, proxyBase);

  if (queryPart) {
    const params = new URLSearchParams(queryPart);

    // Add xs parameters (server hints)
    params.getAll("xs").forEach((server) => {
      // Remove protocol if present
      const cleanServer = server.replace(/^https?:\/\//, "");
      proxyUrl.searchParams.append("xs", cleanServer);
    });

    // Add as parameters (author pubkeys)
    params.getAll("as").forEach((pubkey) => {
      proxyUrl.searchParams.append("as", pubkey);
    });
  }

  return proxyUrl.toString();
}

// Example usage
const blossomUri =
  "blossom:b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf?xs=cdn.example.com&as=ec4425ff5e9446080d2f70440188e3ca5d6da8713db7bdeef73d0ed54d9093f0";
const proxyUrl = transformBud10Uri(blossomUri);
// Result: "http://localhost:24242/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.pdf?xs=cdn.example.com&as=ec4425ff5e9446080d2f70440188e3ca5d6da8713db7bdeef73d0ed54d9093f0"
```

## BUD-01 & BUD-10 Compliance

This server implements:

- **BUD-01**: Server requirements and blob retrieval
  - GET/HEAD endpoints with SHA-256 hash
  - Optional file extensions
  - CORS headers
  - Range request support
  - Error responses with X-Reason header

- **BUD-10**: Blossom URI schema support
  - `xs` parameter for server hints (legacy `sx` alias accepted)
  - `as` parameter for author pubkeys
  - Server discovery via multiple hints

- **BUD-02/BUD-13**: Blob upload and management (`PUT /upload`, `PUT /<sha256>`, `DELETE /<sha256>`)
  - `201 Created` for newly stored blobs, `200 OK` when the blob already exists
  - Optional `X-SHA-256` request header validation for `PUT /upload` (`409 Conflict` on mismatch)
  - Path-hash validation for `PUT /<sha256>` (`409 Conflict` on mismatch)
  - BUD-13 remote source mirroring via repeated `url` parameters
  - BUD-10 source-hint mirroring via `xs`, `sx`, and `as` parameters

> **Note on authorization:** upload and delete are **not** protected by [BUD-11](https://github.com/hzrd149/blossom/blob/master/buds/11.md) Nostr authorization. Because this is a local caching server, those endpoints are gated by an IP allowlist (`ALLOWED_UPLOAD_IPS`, defaulting to localhost) instead. This is a deliberate deviation from the spec.

## Error Responses

All error responses include an `X-Reason` header with a human-readable message:

- `400 Bad Request`: Invalid request format or hash mismatch
- `404 Not Found`: Blob not found in cache or upstream servers
- `405 Method Not Allowed`: Unsupported HTTP method
- `416 Range Not Satisfiable`: Invalid range request
- `500 Internal Server Error`: Server error
- `502 Bad Gateway`: An upstream served bytes that did not hash to the requested id
- `503 Service Unavailable`: Download queue is saturated, or a shared download was interrupted; retry after `Retry-After`
- `504 Gateway Timeout`: Upstream download exceeded its deadline

## License

MIT
