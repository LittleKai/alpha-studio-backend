import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
    ED25519_SPKI_PREFIX,
    computeEd25519Fingerprint4x4,
    normalizeEd25519PublicKey,
    normalizeFingerprint4x4,
    verifyEd25519Signature
} from '../../utils/crmDeviceIdentity.js';
import { CRM_SSE_HELLO_DEVICE_SELECT, verifyExpectedDeviceFingerprint } from '../crm.js';

test('P9a: cross-runtime Ed25519 fingerprint vector matches raw 32B and SPKI 44B', () => {
    const raw32 = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
    const rawB64 = raw32.toString('base64');
    const spkiB64 = Buffer.concat([ED25519_SPKI_PREFIX, raw32]).toString('base64');

    assert.equal(rawB64, 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=');
    assert.equal(computeEd25519Fingerprint4x4(raw32), '630D-CD29-66C4-3366');

    const fromRaw = normalizeEd25519PublicKey(rawB64);
    const fromSpki = normalizeEd25519PublicKey(spkiB64);
    assert.deepEqual(fromRaw, { publicKeyB64: rawB64, fingerprint: '630D-CD29-66C4-3366' });
    assert.deepEqual(fromSpki, { publicKeyB64: rawB64, fingerprint: '630D-CD29-66C4-3366' });

    assert.equal(normalizeEd25519PublicKey('not-a-key'), null);
    assert.equal(normalizeFingerprint4x4('630d:cd29 66c4-3366'), '630D-CD29-66C4-3366');
    assert.equal(normalizeFingerprint4x4('1234'), null);
});

test('P9a: Ed25519 signature verification accepts valid signature and rejects tampered payload', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
    const rawB64 = spkiDer.subarray(12).toString('base64');
    const message = 'alpha-crm-device-challenge-2026';
    const sigB64 = crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64');

    assert.equal(verifyEd25519Signature(rawB64, message, sigB64), true);
    assert.equal(verifyEd25519Signature(rawB64, `${message}!`, sigB64), false);
    assert.equal(verifyEd25519Signature(rawB64, message, 'AAAA'), false);
});

test('P9a: CRM_SSE_HELLO_DEVICE_SELECT exposes identityFingerprint', () => {
    assert.match(CRM_SSE_HELLO_DEVICE_SELECT, /\bidentityFingerprint\b/);
});

test('P9a: verifyExpectedDeviceFingerprint rejects missing or mismatched device fingerprint', () => {
    assert.deepEqual(verifyExpectedDeviceFingerprint({ identityFingerprint: '' }, ''), { ok: true });
    assert.equal(
        verifyExpectedDeviceFingerprint({ identityFingerprint: '' }, '630D-CD29-66C4-3366').ok,
        false
    );
    assert.equal(
        verifyExpectedDeviceFingerprint({ identityFingerprint: 'AAAA-BBBB-CCCC-DDDD' }, '630D-CD29-66C4-3366').ok,
        false
    );
    assert.equal(
        verifyExpectedDeviceFingerprint({ identityFingerprint: '630D-CD29-66C4-3366' }, '630d:cd29 66c4-3366').ok,
        true
    );
});

test('P9a: heartbeat identityPublicKey binding is TOFU-only (never silently rotates pinned key)', () => {
    const crmSource = fs.readFileSync(new URL('../crm.js', import.meta.url), 'utf8');
    const start = crmSource.indexOf("router.post('/agent/heartbeat'");
    const end = crmSource.indexOf("router.post('/agent/commands/next'", start);
    assert.ok(start !== -1 && end > start);
    const heartbeatSource = crmSource.slice(start, end);
    assert.match(heartbeatSource, /if\s*\(\s*!device\.identityFingerprint\s*\)\s*{/);
    assert.match(heartbeatSource, /else\s+if\s*\(\s*device\.identityFingerprint\s*!==\s*normalizedIdentity\.fingerprint\s*\)/);
});
