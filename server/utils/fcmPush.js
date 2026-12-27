import crypto from 'node:crypto';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const FCM_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_TOKEN_EXPIRY_MARGIN_MS = 60_000;
const FCM_SEND_TIMEOUT_MS = 10_000;

let cachedToken = null; // { accessToken: string, expiresAtMs: number, clientEmail: string }

function base64UrlEncode(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
    return buf.toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

/**
 * Reads FCM service-account credentials lazily at call time (never at module
 * scope — avoids ESM import-order bugs before dotenv initializes).
 */
export function getFcmConfig(env = process.env) {
    const projectId = String(env?.FCM_PROJECT_ID || '').trim();
    const clientEmail = String(env?.FCM_CLIENT_EMAIL || '').trim();
    const rawKey = String(env?.FCM_PRIVATE_KEY || '').trim();
    const privateKey = rawKey ? rawKey.replace(/\\n/g, '\n') : '';
    return { projectId, clientEmail, privateKey };
}

export function isFcmConfigured(env = process.env) {
    const cfg = getFcmConfig(env);
    return Boolean(cfg.projectId && cfg.clientEmail && cfg.privateKey);
}

export function _resetFcmTokenCacheForTest() {
    cachedToken = null;
}

export function buildServiceAccountJwt({
    clientEmail,
    privateKey,
    nowSec = Math.floor(Date.now() / 1000)
}) {
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64UrlEncode(JSON.stringify({
        iss: clientEmail,
        scope: FCM_SCOPE,
        aud: FCM_TOKEN_URL,
        iat: nowSec,
        exp: nowSec + 3600
    }));
    const unsigned = `${header}.${payload}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const signature = base64UrlEncode(signer.sign(privateKey));
    return `${unsigned}.${signature}`;
}

export async function getFcmAccessToken({
    fetchImpl = fetch,
    env = process.env,
    nowMs = Date.now()
} = {}) {
    const cfg = getFcmConfig(env);
    if (!cfg.projectId || !cfg.clientEmail || !cfg.privateKey) {
        throw new Error('FCM service account credentials are not configured.');
    }

    if (
        cachedToken
        && cachedToken.clientEmail === cfg.clientEmail
        && cachedToken.expiresAtMs - FCM_TOKEN_EXPIRY_MARGIN_MS > nowMs
    ) {
        return cachedToken.accessToken;
    }

    const assertion = buildServiceAccountJwt({
        clientEmail: cfg.clientEmail,
        privateKey: cfg.privateKey,
        nowSec: Math.floor(nowMs / 1000)
    });

    const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion
    }).toString();

    const response = await fetchImpl(FCM_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(FCM_SEND_TIMEOUT_MS)
    });

    const json = await response.json().catch(() => null);
    if (!response.ok || !json?.access_token) {
        const msg = json?.error_description || json?.error || `HTTP ${response.status}`;
        throw new Error(`FCM OAuth token exchange failed: ${msg}`);
    }

    const expiresInSec = Number(json.expires_in) > 0 ? Number(json.expires_in) : 3600;
    cachedToken = {
        accessToken: String(json.access_token),
        expiresAtMs: nowMs + expiresInSec * 1000,
        clientEmail: cfg.clientEmail
    };
    return cachedToken.accessToken;
}

/**
 * Privacy Invariant #2: Push notifications NEVER include message content or
 * previews — wake/metadata only for both 1:1 and managed group threads.
 */
export function buildSafeMobilePushPayload({
    threadType = 'user',
    conversationId = '',
    accountId = '',
    messageId = ''
} = {}) {
    const normalizedThreadType = threadType === 'group' ? 'group' : 'user';
    return {
        notification: {
            title: 'Alpha CRM',
            body: normalizedThreadType === 'group'
                ? 'Tin nhắn mới trong nhóm'
                : 'Bạn có tin nhắn mới'
        },
        data: {
            type: 'crm.message.new',
            conversationId: String(conversationId || ''),
            accountId: String(accountId || ''),
            threadType: normalizedThreadType,
            messageId: String(messageId || '')
        }
    };
}

export async function sendFcmPushNotification({
    token,
    payload,
    fetchImpl = fetch,
    env = process.env,
    nowMs = Date.now()
}) {
    if (!token || typeof token !== 'string') {
        return { ok: false, unregistered: false, status: 400, error: 'Missing push token' };
    }
    const cfg = getFcmConfig(env);
    if (!cfg.projectId || !cfg.clientEmail || !cfg.privateKey) {
        return { ok: false, unregistered: false, status: 0, error: 'FCM not configured' };
    }

    try {
        const accessToken = await getFcmAccessToken({ fetchImpl, env, nowMs });
        const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/messages:send`;
        const response = await fetchImpl(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                message: {
                    token,
                    notification: payload?.notification,
                    data: payload?.data
                }
            }),
            redirect: 'error',
            signal: AbortSignal.timeout(FCM_SEND_TIMEOUT_MS)
        });

        if (response.ok) {
            return { ok: true, unregistered: false, status: response.status };
        }

        const errJson = await response.json().catch(() => null);
        const errorCode = errJson?.error?.details?.find?.(
            (d) => typeof d?.errorCode === 'string'
        )?.errorCode || errJson?.error?.status || '';
        const unregistered = response.status === 404 || errorCode === 'UNREGISTERED';
        return {
            ok: false,
            unregistered,
            status: response.status,
            error: errJson?.error?.message || `FCM HTTP ${response.status}`
        };
    } catch (error) {
        return {
            ok: false,
            unregistered: false,
            status: 0,
            error: error?.message || String(error)
        };
    }
}
