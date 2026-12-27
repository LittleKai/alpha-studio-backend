import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import mongoose from 'mongoose';
import crmEventHub from '../../utils/crmEventHub.js';
import { crmGzipMiddleware, CRM_GZIP_THRESHOLD_BYTES } from '../../middleware/crmGzip.js';
import {
    buildSafeMobilePushPayload,
    buildServiceAccountJwt,
    getFcmAccessToken,
    sendFcmPushNotification,
    _resetFcmTokenCacheForTest
} from '../../utils/fcmPush.js';
import CrmDevice from '../../models/CrmDevice.js';
import {
    CRM_MIN_DESKTOP_APP_VERSION,
    CRM_MIN_MOBILE_APP_VERSION,
    checkPairingCooldown,
    clearPairingFailures,
    extractMobileSessionToken,
    notifyPairedMobileDevices,
    recordPairingFailure,
    requireMobileSessionIfPresent,
    sanitizeDeviceForClient,
    _resetPairingCooldownForTest
} from '../crm.js';

function createMockRes() {
    const headers = {};
    const listeners = new Map();
    return {
        statusCode: 200,
        body: null,
        rawEnded: null,
        headersSent: false,
        writableEnded: false,
        set(key, value) {
            headers[String(key).toLowerCase()] = String(value);
            return this;
        },
        getHeader(key) {
            return headers[String(key).toLowerCase()];
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            this.headersSent = true;
            this.writableEnded = true;
            return this;
        },
        end(chunk) {
            this.rawEnded = chunk;
            this.headersSent = true;
            this.writableEnded = true;
            const cbs = listeners.get('close') || [];
            for (const cb of cbs) cb();
        },
        on(event, cb) {
            const list = listeners.get(event) || [];
            list.push(cb);
            listeners.set(event, list);
        }
    };
}

test('P5: min-version constants and pairing failure cooldown enforce 5 failures / 60s block', () => {
    assert.match(CRM_MIN_MOBILE_APP_VERSION, /^\d+\.\d+\.\d+$/);
    assert.match(CRM_MIN_DESKTOP_APP_VERSION, /^\d+\.\d+\.\d+$/);

    _resetPairingCooldownForTest();
    const key = 'user-1:127.0.0.1';
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 4; i++) {
        recordPairingFailure(key, t0 + i * 1000);
        assert.equal(checkPairingCooldown(key, t0 + i * 1000).blocked, false);
    }
    recordPairingFailure(key, t0 + 4000);
    const blocked = checkPairingCooldown(key, t0 + 5000);
    assert.equal(blocked.blocked, true);
    assert.ok(blocked.retryAfterSec >= 50 && blocked.retryAfterSec <= 60);

    // After cooldown expires -> unblocked.
    assert.equal(checkPairingCooldown(key, t0 + 70_000).blocked, false);
    clearPairingFailures(key);
});

test('P5: requireMobileSessionIfPresent enforces per-device mobile session and sanitizeDeviceForClient strips secrets', async () => {
    const userId = new mongoose.Types.ObjectId();
    const deviceId = new mongoose.Types.ObjectId();
    const rawToken = 'mob-secret-token-abc';
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    assert.equal(
        extractMobileSessionToken({ headers: { 'x-crm-mobile-session': rawToken }, query: {} }),
        rawToken
    );
    assert.equal(
        extractMobileSessionToken({ headers: {}, query: { mobileSession: rawToken } }),
        rawToken
    );

    const origFindOne = CrmDevice.findOne;
    CrmDevice.findOne = async (filter) => {
        const expectedHash = filter?.pairedMobileDevices?.$elemMatch?.mobileSessionTokenHash;
        if (expectedHash === tokenHash) {
            return {
                _id: deviceId,
                userId,
                pairedMobileDevices: [{
                    userId,
                    mobileSessionId: 'sid-1',
                    mobileSessionTokenHash: tokenHash,
                    pushToken: 'fcm-token-secret',
                    revokedAt: null
                }]
            };
        }
        return null;
    };

    try {
        // Desktop call (no mobile token and no mobile role) -> passes through.
        let passed = false;
        await requireMobileSessionIfPresent(
            { user: { _id: userId }, headers: {}, query: {} },
            createMockRes(),
            () => { passed = true; }
        );
        assert.equal(passed, true);

        // Mobile role without token -> 403 MOBILE_SESSION_REVOKED.
        const resNoTok = createMockRes();
        await requireMobileSessionIfPresent(
            { user: { _id: userId }, headers: { 'x-crm-client-role': 'mobile' }, query: {} },
            resNoTok,
            () => { throw new Error('must not call next'); }
        );
        assert.equal(resNoTok.statusCode, 403);
        assert.equal(resNoTok.body?.code, 'MOBILE_SESSION_REVOKED');

        // Revoked / wrong token -> 403 MOBILE_SESSION_REVOKED.
        const resBad = createMockRes();
        await requireMobileSessionIfPresent(
            { user: { _id: userId }, headers: { 'x-crm-mobile-session': 'wrong' }, query: {} },
            resBad,
            () => { throw new Error('must not call next'); }
        );
        assert.equal(resBad.statusCode, 403);
        assert.equal(resBad.body?.code, 'MOBILE_SESSION_REVOKED');

        // Valid mobile session token -> attaches req.crmMobileSession and calls next.
        const reqOk = { user: { _id: userId }, headers: { 'x-crm-mobile-session': rawToken }, query: {} };
        let okNext = false;
        await requireMobileSessionIfPresent(reqOk, createMockRes(), () => { okNext = true; });
        assert.equal(okNext, true);
        assert.equal(reqOk.crmMobileSession.mobileSessionId, 'sid-1');

        // Sanitizer strips mobileSessionTokenHash and pushToken.
        const clean = sanitizeDeviceForClient({
            _id: deviceId,
            pairedMobileDevices: [{
                mobileSessionId: 'sid-1',
                mobileSessionTokenHash: tokenHash,
                pushToken: 'fcm-token-secret',
                platform: 'Android'
            }]
        });
        assert.equal(clean.pairedMobileDevices[0].mobileSessionId, 'sid-1');
        assert.equal(Object.hasOwn(clean.pairedMobileDevices[0], 'mobileSessionTokenHash'), false);
        assert.equal(Object.hasOwn(clean.pairedMobileDevices[0], 'pushToken'), false);

        // Route-level contract guard: no route in crm.js serializes raw device/devices without sanitizeDeviceForClient.
        const crmSource = fs.readFileSync(new URL('../crm.js', import.meta.url), 'utf8');
        const unsanitizedDeviceReturns = crmSource
            .split(/\r?\n/)
            .map((line, i) => ({ line: i + 1, text: line }))
            .filter(({ text }) => /\bdata:\s*(?:device|devices|\{\s*devices\b)(?!\s*:)/.test(text) && !text.includes('sanitizeDeviceForClient'));
        assert.deepEqual(unsanitizedDeviceReturns, []);
    } finally {
        CrmDevice.findOne = origFindOne;
    }
});

test('P5: crmEventHub.closeBySession closes only the revoked mobile session SSE stream', () => {
    const res1 = createMockRes();
    const res2 = createMockRes();
    crmEventHub.subscribe('u-sess', res1, { mobileSessionId: 'sid-a' });
    crmEventHub.subscribe('u-sess', res2, { mobileSessionId: 'sid-b' });
    assert.equal(crmEventHub.connectionCount('u-sess'), 2);

    const closedCount = crmEventHub.closeBySession('u-sess', 'sid-a');
    assert.equal(closedCount, 1);
    assert.equal(res1.writableEnded, true);
    assert.equal(res2.writableEnded, false);
    assert.equal(crmEventHub.connectionCount('u-sess'), 1);

    crmEventHub.closeBySession('u-sess', 'sid-b');
    assert.equal(crmEventHub.connectionCount('u-sess'), 0);
});

test('P6: zero-dep FCM v1 JWT signing, privacy-safe payload, token cache, and unregistered auto-clear', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const jwt = buildServiceAccountJwt({
        clientEmail: 'svc@example.com',
        privateKey: privPem,
        nowSec: 1_700_000_000
    });
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const sig = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    assert.equal(verifier.verify(pubPem, sig), true);

    // Payload never includes message content/preview.
    const groupPayload = buildSafeMobilePushPayload({
        threadType: 'group',
        conversationId: 'conv-1',
        accountId: 'acc-1',
        messageId: 'msg-1',
        content: 'Bi mat nhom'
    });
    assert.equal(JSON.stringify(groupPayload).includes('Bi mat nhom'), false);
    assert.equal(groupPayload.notification.body, 'Tin nhắn mới trong nhóm');

    // Token cache + send + UNREGISTERED handling.
    _resetFcmTokenCacheForTest();
    let oauthCalls = 0;
    const env = {
        FCM_PROJECT_ID: 'proj-1',
        FCM_CLIENT_EMAIL: 'svc@example.com',
        FCM_PRIVATE_KEY: privPem
    };
    const fakeFetch = async (url) => {
        if (String(url).includes('oauth2.googleapis.com/token')) {
            oauthCalls += 1;
            return new Response(JSON.stringify({ access_token: 'tok-123', expires_in: 3600 }), { status: 200 });
        }
        return new Response(JSON.stringify({
            error: {
                status: 'NOT_FOUND',
                message: 'Requested entity was not found.',
                details: [{ errorCode: 'UNREGISTERED' }]
            }
        }), { status: 404 });
    };
    const t1 = await getFcmAccessToken({ fetchImpl: fakeFetch, env, nowMs: 1_000 });
    const t2 = await getFcmAccessToken({ fetchImpl: fakeFetch, env, nowMs: 2_000 });
    assert.equal(t1, 'tok-123');
    assert.equal(t2, 'tok-123');
    assert.equal(oauthCalls, 1);

    const sendRes = await sendFcmPushNotification({
        token: 'dead-token',
        payload: groupPayload,
        fetchImpl: fakeFetch,
        env,
        nowMs: 3_000
    });
    assert.equal(sendRes.ok, false);
    assert.equal(sendRes.unregistered, true);

    // notifyPairedMobileDevices skips when SSE connected, atomically clears unregistered via updateOne when disconnected.
    const updateCalls = [];
    const fakeDevice = {
        _id: 'dev-fcm-1',
        pairedMobileDevices: [{ mobileSessionId: 'sid-1', pushToken: 'dead-token', revokedAt: null }],
        async save() { throw new Error('must not call stale device.save()'); }
    };
    const fakeDeviceModel = {
        async find() { return [fakeDevice]; },
        async updateOne(filter, update) {
            updateCalls.push({ filter, update });
            return { modifiedCount: 1 };
        }
    };
    const skipped = await notifyPairedMobileDevices({
        userId: 'u-1',
        conversation: { _id: 'c1', threadType: 'user', accountId: 'a1' },
        message: { _id: 'm1' },
        deviceModel: fakeDeviceModel,
        eventHub: { connectionCount: () => 1 },
        fcmConfigured: () => true,
        fcmSender: async () => ({ ok: true })
    });
    assert.equal(skipped.skipped, 'sse_connected');
    assert.equal(updateCalls.length, 0);

    const cleared = await notifyPairedMobileDevices({
        userId: 'u-1',
        conversation: { _id: 'c1', threadType: 'user', accountId: 'a1' },
        message: { _id: 'm1' },
        deviceModel: fakeDeviceModel,
        eventHub: { connectionCount: () => 0 },
        fcmConfigured: () => true,
        fcmSender: async () => ({ ok: false, unregistered: true })
    });
    assert.equal(cleared.cleared, 1);
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0], {
        filter: {
            _id: 'dev-fcm-1',
            pairedMobileDevices: {
                $elemMatch: { mobileSessionId: 'sid-1', pushToken: 'dead-token' }
            }
        },
        update: { $set: { 'pairedMobileDevices.$.pushToken': '' } }
    });
});

test('P8: crmGzipMiddleware compresses JSON >= 1024B with Accept-Encoding gzip and skips small or SSE responses', () => {
    const bigPayload = { data: 'alpha-crm-message-'.repeat(120) };
    assert.ok(Buffer.byteLength(JSON.stringify(bigPayload), 'utf8') >= CRM_GZIP_THRESHOLD_BYTES);

    const resBig = createMockRes();
    crmGzipMiddleware({ path: '/conversations', headers: { 'accept-encoding': 'gzip, deflate' } }, resBig, () => {});
    resBig.json(bigPayload);
    assert.equal(resBig.getHeader('content-encoding'), 'gzip');
    assert.equal(resBig.getHeader('vary'), 'Accept-Encoding');
    assert.deepEqual(JSON.parse(gunzipSync(resBig.rawEnded).toString('utf8')), bigPayload);

    const resSmall = createMockRes();
    crmGzipMiddleware({ path: '/conversations', headers: { 'accept-encoding': 'gzip' } }, resSmall, () => {});
    resSmall.json({ ok: true });
    assert.equal(resSmall.getHeader('content-encoding'), undefined);
    assert.deepEqual(resSmall.body, { ok: true });

    const resSse = createMockRes();
    crmGzipMiddleware({ path: '/events/subscribe', headers: { 'accept-encoding': 'gzip' } }, resSse, () => {});
    resSse.json(bigPayload);
    assert.equal(resSse.getHeader('content-encoding'), undefined);

    const resVary = createMockRes();
    resVary.set('Vary', 'Origin');
    crmGzipMiddleware({ method: 'GET', path: '/conversations', headers: { 'accept-encoding': 'gzip' } }, resVary, () => {});
    resVary.json(bigPayload);
    assert.equal(resVary.getHeader('content-encoding'), 'gzip');
    assert.equal(resVary.getHeader('vary'), 'Origin, Accept-Encoding');

    const resHead = createMockRes();
    crmGzipMiddleware({ method: 'HEAD', path: '/conversations', headers: { 'accept-encoding': 'gzip' } }, resHead, () => {});
    resHead.json(bigPayload);
    assert.equal(resHead.getHeader('content-encoding'), undefined);
});
