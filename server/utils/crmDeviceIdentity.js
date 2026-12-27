import crypto from 'node:crypto';

export const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function computeEd25519Fingerprint4x4(raw32Buf) {
    if (!Buffer.isBuffer(raw32Buf) || raw32Buf.length !== 32) {
        return null;
    }
    const hex = crypto.createHash('sha256').update(raw32Buf).digest('hex').slice(0, 16).toUpperCase();
    return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

export function normalizeFingerprint4x4(raw) {
    if (typeof raw !== 'string') return null;
    const compact = raw.replace(/[\s\-:]/g, '').toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(compact)) return null;
    return `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
}

/**
 * Accepts a raw 32-byte Ed25519 public key (base64), a 44-byte SPKI DER key
 * (base64), or a PEM-encoded SPKI public key. Returns `{ publicKeyB64, fingerprint }`
 * using the canonical raw 32-byte base64 form, or `null` if invalid.
 */
export function normalizeEd25519PublicKey(rawInput) {
    if (typeof rawInput !== 'string') return null;
    let cleaned = rawInput.trim();
    if (!cleaned) return null;
    if (cleaned.includes('-----BEGIN')) {
        cleaned = cleaned
            .split(/\r?\n/)
            .filter((line) => !line.trim().startsWith('-----'))
            .join('');
    }
    cleaned = cleaned.replace(/\s+/g, '');
    if (!cleaned || !/^[A-Za-z0-9+/=_-]+$/.test(cleaned)) return null;

    const standardB64 = cleaned.replace(/-/g, '+').replace(/_/g, '/');
    let decoded;
    try {
        decoded = Buffer.from(standardB64, 'base64');
    } catch {
        return null;
    }

    let raw32 = null;
    if (decoded.length === 32) {
        raw32 = decoded;
    } else if (
        decoded.length === 44
        && decoded.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
    ) {
        raw32 = decoded.subarray(12);
    } else {
        return null;
    }

    const fingerprint = computeEd25519Fingerprint4x4(raw32);
    if (!fingerprint) return null;
    return {
        publicKeyB64: raw32.toString('base64'),
        fingerprint
    };
}

export function verifyEd25519Signature(publicKeyB64, message, signatureB64) {
    try {
        const normalized = normalizeEd25519PublicKey(publicKeyB64);
        if (!normalized || typeof message !== 'string' || typeof signatureB64 !== 'string') {
            return false;
        }
        const raw32 = Buffer.from(normalized.publicKeyB64, 'base64');
        const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, raw32]);
        const keyObject = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
        const sig = Buffer.from(signatureB64.trim(), 'base64');
        if (sig.length !== 64) return false;
        return crypto.verify(null, Buffer.from(message, 'utf8'), keyObject, sig);
    } catch {
        return false;
    }
}
