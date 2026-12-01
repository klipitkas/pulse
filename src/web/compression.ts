import type { MiddlewareHandler } from 'hono';
import { COMPRESSIBLE_CONTENT_TYPE_REGEX, compress } from 'hono/compress';

/**
 * gzip (or deflate) for HTML pages, htmx fragments and text responses, by Accept-Encoding
 * Server-sent events are never compressed: a compressing stream buffers, and
 * the change events must reach the browser as they are written. Static assets are precompressed at
 * startup (static.ts) and already carry Content-Encoding, which this leaves alone. hono/compress
 * supports gzip and deflate only; brotli is used for the precompressed static assets.
 */
export function compression(): MiddlewareHandler {
  return compress({
    contentTypeFilter: (type) => !/^\s*text\/event-stream/i.test(type) && COMPRESSIBLE_CONTENT_TYPE_REGEX.test(type),
  });
}
