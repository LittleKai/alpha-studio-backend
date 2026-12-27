import { gzipSync } from 'node:zlib';

export const CRM_GZIP_THRESHOLD_BYTES = 1024;

function acceptsGzip(req) {
    const header = String(req.headers?.['accept-encoding'] || '');
    return /\bgzip\b/i.test(header);
}

/**
 * Zero-dep HTTP gzip compression for JSON CRM API responses >= 1024 bytes.
 * Never compresses SSE (`/events/subscribe` or `text/event-stream`).
 */
export function crmGzipMiddleware(req, res, next) {
    if (req.method === 'HEAD' || req.path === '/events/subscribe' || !acceptsGzip(req)) {
        return next();
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
        if (res.headersSent) {
            return originalJson(body);
        }
        const contentType = String(res.getHeader?.('content-type') || '');
        if (/text\/event-stream/i.test(contentType)) {
            return originalJson(body);
        }
        try {
            const raw = Buffer.from(JSON.stringify(body), 'utf8');
            if (raw.length < CRM_GZIP_THRESHOLD_BYTES) {
                return originalJson(body);
            }
            const compressed = gzipSync(raw);
            if (compressed.length >= raw.length) {
                return originalJson(body);
            }
            res.set('Content-Type', 'application/json; charset=utf-8');
            res.set('Content-Encoding', 'gzip');
            if (typeof res.vary === 'function') {
                res.vary('Accept-Encoding');
            } else {
                const existingVary = String(res.getHeader?.('vary') || '').trim();
                if (!existingVary) {
                    res.set('Vary', 'Accept-Encoding');
                } else if (!/\baccept-encoding\b/i.test(existingVary)) {
                    res.set('Vary', `${existingVary}, Accept-Encoding`);
                }
            }
            res.set('Content-Length', String(compressed.length));
            res.end(compressed);
            return res;
        } catch {
            return originalJson(body);
        }
    };

    return next();
}
