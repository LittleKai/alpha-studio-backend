import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import LedStudioWorkspacePurgePreview from '../server/models/LedStudioWorkspacePurgePreview.js';
import LedStudioWorkspaceQuota from '../server/models/LedStudioWorkspaceQuota.js';
import LedStudioWorkspaceProject from '../server/models/LedStudioWorkspaceProject.js';
import LedStudioWorkspaceAsset from '../server/models/LedStudioWorkspaceAsset.js';
import LedStudioProject from '../server/models/LedStudioProject.js';
import ledStudioWorkspaceRouter from '../server/routes/ledStudioWorkspace.js';
import LedStudioWorkspaceUpload from '../server/models/LedStudioWorkspaceUpload.js';
import ledStudioWorkspaceAdminRouter, { getAssetDeleteBlockReason } from '../server/routes/ledStudioWorkspaceAdmin.js';
import ledStudioRouter, { hashShareToken } from '../server/routes/ledStudio.js';
import {
  WORKSPACE_FREE_MAX_SLOTS,
  WORKSPACE_PRO_MAX_SLOTS,
  WORKSPACE_FREE_MAX_FILE_BYTES,
  WORKSPACE_PRO_MAX_FILE_BYTES,
  WORKSPACE_FREE_MAX_USER_BYTES,
  WORKSPACE_PRO_MAX_USER_BYTES,
  WORKSPACE_MAX_MANIFEST_BYTES,
  resolveWorkspaceEntitlement,
  isMediaKindAllowedForPlan,
  isDeclaredMimeAllowedForKind,
  detectMagicBytesMime,
  validateWorkspaceManifest,
  buildWorkspaceAssetKey
} from '../server/utils/ledWorkspacePolicy.js';

test('resolveWorkspaceEntitlement separates slots and storage limits for free vs Pro or admin/partner', () => {
  const free = resolveWorkspaceEntitlement({ role: 'user', lumiStage: { plan: 'free' } });
  assert.equal(free.proActive, false);
  assert.equal(free.maxSlots, WORKSPACE_FREE_MAX_SLOTS);
  assert.equal(free.maxFileBytes, WORKSPACE_FREE_MAX_FILE_BYTES);
  assert.equal(free.maxUserBytes, WORKSPACE_FREE_MAX_USER_BYTES);
  assert.equal(free.maxFileBytes, 50 * 1024 * 1024);
  assert.equal(free.maxUserBytes, 200 * 1024 * 1024);

  const activePro = resolveWorkspaceEntitlement({
    role: 'user',
    lumiStage: { plan: 'pro_monthly', expiresAt: new Date(Date.now() + 60_000).toISOString() }
  });
  assert.equal(activePro.proActive, true);
  assert.equal(activePro.maxSlots, WORKSPACE_PRO_MAX_SLOTS);
  assert.equal(activePro.maxFileBytes, WORKSPACE_PRO_MAX_FILE_BYTES);
  assert.equal(activePro.maxUserBytes, WORKSPACE_PRO_MAX_USER_BYTES);
  assert.equal(activePro.maxFileBytes, 256 * 1024 * 1024);
  assert.equal(activePro.maxUserBytes, 1024 * 1024 * 1024);

  const expiredPro = resolveWorkspaceEntitlement({
    role: 'user',
    lumiStage: { plan: 'pro_monthly', expiresAt: new Date(Date.now() - 60_000).toISOString() }
  });
  assert.equal(expiredPro.proActive, false);
  assert.equal(expiredPro.maxSlots, WORKSPACE_FREE_MAX_SLOTS);
  assert.equal(expiredPro.maxFileBytes, WORKSPACE_FREE_MAX_FILE_BYTES);
  assert.equal(expiredPro.maxUserBytes, WORKSPACE_FREE_MAX_USER_BYTES);

  const admin = resolveWorkspaceEntitlement({ role: 'admin' });
  assert.equal(admin.proActive, true);
  assert.equal(admin.maxSlots, WORKSPACE_PRO_MAX_SLOTS);
  assert.equal(admin.maxFileBytes, WORKSPACE_PRO_MAX_FILE_BYTES);
  assert.equal(admin.maxUserBytes, WORKSPACE_PRO_MAX_USER_BYTES);
});

test('isMediaKindAllowedForPlan restricts audio and video to active Pro', () => {
  assert.equal(isMediaKindAllowedForPlan('model', false), true);
  assert.equal(isMediaKindAllowedForPlan('image', false), true);
  assert.equal(isMediaKindAllowedForPlan('texture', false), true);
  assert.equal(isMediaKindAllowedForPlan('binary', false), true);
  assert.equal(isMediaKindAllowedForPlan('audio', false), false);
  assert.equal(isMediaKindAllowedForPlan('video', false), false);
  assert.equal(isMediaKindAllowedForPlan('audio', true), true);
  assert.equal(isMediaKindAllowedForPlan('video', true), true);
});

test('detectMagicBytesMime enforces WebP for images and blocks executables/spoofed files', () => {
  const webpHeader = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');
  assert.deepEqual(detectMagicBytesMime(webpHeader, 'image', 'image/webp'), {
    ok: true,
    detectedMime: 'image/webp'
  });

  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(detectMagicBytesMime(pngHeader, 'image', 'image/png').ok, false);

  const exeHeader = Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'latin1');
  assert.equal(detectMagicBytesMime(exeHeader, 'model', 'model/gltf-binary').ok, false);

  const elfHeader = Buffer.from('\x7fELF\x02\x01\x01\x00', 'latin1');
  assert.equal(detectMagicBytesMime(elfHeader, 'binary', 'application/octet-stream').ok, false);

  const shebangHeader = Buffer.from('#!/bin/sh\necho hi\n', 'utf8');
  assert.equal(detectMagicBytesMime(shebangHeader, 'model', 'model/gltf+json').ok, false);

  const glbHeader = Buffer.from('glTF\x02\x00\x00\x00', 'latin1');
  assert.deepEqual(detectMagicBytesMime(glbHeader, 'model', 'model/gltf-binary'), {
    ok: true,
    detectedMime: 'model/gltf-binary'
  });

  const gltfJson = Buffer.from('{"asset":{"version":"2.0"}}', 'utf8');
  assert.deepEqual(detectMagicBytesMime(gltfJson, 'model', 'model/gltf+json'), {
    ok: true,
    detectedMime: 'model/gltf+json'
  });
});

test('validateWorkspaceManifest checks asset entries, size limit, and prototype pollution', () => {
  const valid = validateWorkspaceManifest({
    schemaVersion: 1,
    catalogRefs: [{ catalogId: 'stage-dancer', assetVersion: '1.0.0' }],
    assets: [
      { assetId: 'lswa_1', logicalPath: 'textures/wall.webp', storedMime: 'image/webp', kind: 'image' },
      { assetId: 'lswa_1', logicalPath: 'textures/wall_copy.webp', storedMime: 'image/webp', kind: 'image' }
    ],
    scene: { model: { name: 'Demo' } }
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.assetIds, ['lswa_1']);

  const badAsset = validateWorkspaceManifest({
    schemaVersion: 1,
    assets: [{ assetId: 'lswa_1' }]
  });
  assert.equal(badAsset.ok, false);

  const polluted = JSON.parse('{"schemaVersion":1,"__proto__":{"polluted":true}}');
  assert.equal(validateWorkspaceManifest(polluted).ok, false);

  const oversized = validateWorkspaceManifest({
    schemaVersion: 1,
    assets: [],
    blob: 'x'.repeat(WORKSPACE_MAX_MANIFEST_BYTES + 10)
  });
  assert.equal(oversized.ok, false);
});

test('buildWorkspaceAssetKey namespaces by owner and sha256', () => {
  const key = buildWorkspaceAssetKey('user123', 'AABBCC'.padEnd(64, '0'));
  assert.equal(key, `led-studio-workspace/user123/${'aabbcc'.padEnd(64, '0')}`);
});

test('isDeclaredMimeAllowedForKind rejects active HTML/SVG/JS MIMEs and detectMagicBytesMime returns canonical types', () => {
  assert.equal(isDeclaredMimeAllowedForKind('image', 'image/webp'), true);
  assert.equal(isDeclaredMimeAllowedForKind('image', 'image/svg+xml'), false);
  assert.equal(isDeclaredMimeAllowedForKind('model', 'text/html'), false);
  assert.equal(isDeclaredMimeAllowedForKind('model', 'application/javascript'), false);
  assert.equal(isDeclaredMimeAllowedForKind('model', 'model/gltf-binary'), true);
  assert.equal(isDeclaredMimeAllowedForKind('audio', 'text/html'), false);

  const objSample = Buffer.from('v 0 0 0\nv 1 0 0\n', 'utf8');
  assert.deepEqual(detectMagicBytesMime(objSample, 'model', 'text/html'), {
    ok: true,
    detectedMime: 'text/plain'
  });

  const daeSample = Buffer.from('<COLLADA version="1.4.1"></COLLADA>', 'utf8');
  assert.deepEqual(detectMagicBytesMime(daeSample, 'model', 'text/html'), {
    ok: true,
    detectedMime: 'model/vnd.collada+xml'
  });

  assert.ok(LedStudioWorkspacePurgePreview.schema.path('status').enumValues.includes('failed'));
  assert.ok(LedStudioWorkspaceQuota.schema.path('reservedBytes'));
});

test('ledStudioWorkspace route uses per-plan entitlement limits instead of hardcoded global caps', () => {
  const routeSrc = fs.readFileSync(new URL('../server/routes/ledStudioWorkspace.js', import.meta.url), 'utf8');
  assert.equal(routeSrc.includes('WORKSPACE_MAX_USER_BYTES'), false);
  assert.equal(routeSrc.includes('WORKSPACE_MAX_FILE_BYTES'), false);
  assert.equal(routeSrc.includes('entitlement.maxFileBytes'), true);
  assert.equal(routeSrc.includes('entitlement.maxUserBytes'), true);
});

function getRouterHandler(router, method, routePath) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method.toLowerCase()]
  );
  assert.ok(layer, `Expected route ${method.toUpperCase()} ${routePath}`);
  const handlers = layer.route.stack.map((s) => s.handle);
  return handlers[handlers.length - 1];
}

function makeTestRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

test('Workspace V24 share lifecycle: enable, session-ticket, GET /share/:token manifest, comments, decision, disable, and legacy fallback', async () => {
  const prevSecret = process.env.LUMI_STUDIO_TICKET_SECRET;
  process.env.LUMI_STUDIO_TICKET_SECRET = 'test-ticket-secret-for-workspace-share';
  const origWsFindOne = LedStudioWorkspaceProject.findOne;
  const origWsAssetFind = LedStudioWorkspaceAsset.find;
  const origLegacyFindOne = LedStudioProject.findOne;

  const wsDoc = {
    id: 'lswp_share_1',
    owner: 'owner_1',
    title: 'Show V24 Share',
    revision: 2,
    assetIds: ['lswa_1'],
    manifest: {
      schemaVersion: 1,
      assets: [{ assetId: 'lswa_1', logicalPath: 'model/0/stage.glb', kind: 'model' }],
      scene: { model: { name: 'Stage.glb', files: [{ cloudAssetId: 'lswa_1' }] }, master: { width: 1920, height: 1080 }, screens: [], lights: [] }
    },
    shareEnabled: false,
    shareTokenHash: null,
    shareExpiresAt: null,
    shareUntilPro: false,
    sharePasswordProtected: false,
    sharePasswordHash: null,
    reviewStatus: 'pending',
    reviewBy: '',
    reviewNote: '',
    reviewUpdatedAt: null,
    reviewComments: [],
    async save() {
      return this;
    }
  };

  const legacyDoc = {
    _id: 'legacy_proj_1',
    owner: 'owner_1',
    title: 'Legacy Share',
    shareEnabled: true,
    shareTokenHash: hashShareToken('legacy-tok-99'),
    shareExpiresAt: new Date(Date.now() + 60_000),
    shareUntilPro: false,
    sharePasswordProtected: false,
    projectPayload: { model: { name: 'Old.glb' }, master: { width: 1280, height: 720 }, screens: [], lights: [] }
  };

  LedStudioWorkspaceProject.findOne = (filter) => {
    const matched =
      (filter.id && filter.id === wsDoc.id && String(filter.owner) === String(wsDoc.owner)) ||
      (filter.shareTokenHash && wsDoc.shareEnabled && filter.shareTokenHash === wsDoc.shareTokenHash)
        ? wsDoc
        : null;
    const cloneOrDoc = (lean) => (matched ? (lean ? { ...matched } : matched) : null);
    return {
      select: () => ({
        lean: async () => cloneOrDoc(true),
        then: (resolve, reject) => Promise.resolve(cloneOrDoc(false)).then(resolve, reject)
      }),
      lean: async () => cloneOrDoc(true),
      then: (resolve, reject) => Promise.resolve(cloneOrDoc(false)).then(resolve, reject)
    };
  };

  LedStudioWorkspaceAsset.find = () => ({
    lean: async () => [
      { assetId: 'lswa_1', owner: 'owner_1', sha256: 'a'.repeat(64), sizeBytes: 123, mimeType: 'model/gltf-binary', kind: 'model', objectKey: 'k1', versionId: 'v1', status: 'active' }
    ]
  });

  LedStudioProject.findOne = (filter) => {
    const matched = filter.shareTokenHash === legacyDoc.shareTokenHash && filter.shareEnabled ? legacyDoc : null;
    return {
      select: () => ({ lean: async () => (matched ? { ...matched } : null) }),
      lean: async () => (matched ? { ...matched } : null),
      then: (resolve, reject) => Promise.resolve(matched).then(resolve, reject)
    };
  };

  try {
    const postWsShare = getRouterHandler(ledStudioWorkspaceRouter, 'post', '/projects/:id/share');
    const postTicket = getRouterHandler(ledStudioRouter, 'post', '/session-ticket');
    const getShare = getRouterHandler(ledStudioRouter, 'get', '/share/:shareToken');
    const postComment = getRouterHandler(ledStudioRouter, 'post', '/share/:shareToken/comments');
    const postDecision = getRouterHandler(ledStudioRouter, 'post', '/share/:shareToken/decision');

    // 1. Enable workspace share with password
    const enableRes = makeTestRes();
    await postWsShare({
      user: { _id: 'owner_1', role: 'user' },
      params: { id: 'lswp_share_1' },
      body: { enabled: true, expiresInHours: 48, password: 'vip' }
    }, enableRes);
    assert.equal(enableRes.statusCode, 200);
    const shareToken = enableRes.body.data.shareToken;
    assert.ok(shareToken);
    assert.equal(enableRes.body.data.passwordProtected, true);

    // 2. Session ticket supports workspace share token + password
    const ticketRes = makeTestRes();
    await postTicket({
      headers: { 'x-share-password': 'vip' },
      body: { shareToken },
      query: {},
      ip: '127.0.0.1'
    }, ticketRes);
    assert.equal(ticketRes.statusCode, 200);
    assert.equal(ticketRes.body.data.issued, true);

    // 3. GET /share/:shareToken returns workspace manifest + assetUrls
    const shareRes = makeTestRes();
    await getShare({
      params: { shareToken },
      headers: { 'x-share-password': 'vip' },
      query: {}
    }, shareRes);
    assert.equal(shareRes.statusCode, 200);
    assert.equal(shareRes.body.data.source, 'workspace');
    assert.equal(shareRes.body.data.manifest.scene.model.name, 'Stage.glb');
    assert.ok(shareRes.body.data.assetUrls.lswa_1);

    // 4. Client pinned comment + decision persist onto workspace project
    const cmtRes = makeTestRes();
    await postComment({
      params: { shareToken },
      headers: { 'x-share-password': 'vip' },
      body: { author: 'Client X', message: 'Check truss', position: [2, 4, 0] },
      query: {}
    }, cmtRes);
    assert.equal(cmtRes.statusCode, 201);
    assert.equal(wsDoc.reviewComments.length, 1);

    const decRes = makeTestRes();
    await postDecision({
      params: { shareToken },
      headers: { 'x-share-password': 'vip' },
      body: { decision: 'approved', reviewerName: 'Client X', note: 'OK to build' },
      query: {}
    }, decRes);
    assert.equal(decRes.statusCode, 200);
    assert.equal(wsDoc.reviewStatus, 'approved');

    // 5. Disable workspace share -> GET /share/:token returns 403
    const disRes = makeTestRes();
    await postWsShare({
      user: { _id: 'owner_1', role: 'user' },
      params: { id: 'lswp_share_1' },
      body: { enabled: false }
    }, disRes);
    assert.equal(disRes.statusCode, 200);

    const blockedRes = makeTestRes();
    await getShare({ params: { shareToken }, headers: {}, query: {} }, blockedRes);
    assert.equal(blockedRes.statusCode, 403);

    // 6. Legacy share link fallback remains functional
    const legRes = makeTestRes();
    await getShare({ params: { shareToken: 'legacy-tok-99' }, headers: {}, query: {} }, legRes);
    assert.equal(legRes.statusCode, 200);
    assert.equal(legRes.body.data.source, 'legacy');
    assert.equal(legRes.body.data.projectJson.model.name, 'Old.glb');
  } finally {
    if (prevSecret === undefined) delete process.env.LUMI_STUDIO_TICKET_SECRET;
    else process.env.LUMI_STUDIO_TICKET_SECRET = prevSecret;
    LedStudioWorkspaceProject.findOne = origWsFindOne;
    LedStudioWorkspaceAsset.find = origWsAssetFind;
    LedStudioProject.findOne = origLegacyFindOne;
  }
});

test('getAssetDeleteBlockReason: only unreferenced, admin-downloaded, past-grace active assets are deletable', () => {
  const now = Date.now();
  const old = new Date(now - 60 * 60 * 1000);
  const referenced = new Set(['lswa_ref']);
  const base = { assetId: 'lswa_x', status: 'active', createdAt: old, adminDownloadedAt: old };
  assert.equal(getAssetDeleteBlockReason(base, referenced, now), '');
  assert.equal(getAssetDeleteBlockReason({ ...base, status: 'purged' }, referenced, now), 'inactive');
  assert.equal(getAssetDeleteBlockReason({ ...base, assetId: 'lswa_ref' }, referenced, now), 'referenced');
  assert.equal(getAssetDeleteBlockReason({ ...base, adminDownloadedAt: null }, referenced, now), 'not-downloaded');
  assert.equal(getAssetDeleteBlockReason({ ...base, createdAt: new Date(now) }, referenced, now), 'grace');
  // referenced wins over not-downloaded so admins see the real blocker
  assert.equal(getAssetDeleteBlockReason({ ...base, assetId: 'lswa_ref', adminDownloadedAt: null }, referenced, now), 'referenced');
});

test('DELETE /assets/:assetId refuses undownloaded assets and 404s unknown ids without touching B2', async () => {
  const origAssetFindOne = LedStudioWorkspaceAsset.findOne;
  const origProjectFind = LedStudioWorkspaceProject.find;
  const origUploadFind = LedStudioWorkspaceUpload.find;
  const old = new Date(Date.now() - 60 * 60 * 1000);
  const docs = {
    lswa_new: { assetId: 'lswa_new', objectKey: 'k', versionId: 'v', status: 'active', createdAt: old, adminDownloadedAt: null }
  };
  const chain = (value) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
  LedStudioWorkspaceAsset.findOne = (filter) => chain(docs[filter.assetId] || null);
  LedStudioWorkspaceProject.find = () => chain([{ assetIds: ['lswa_other'] }]);
  LedStudioWorkspaceUpload.find = () => chain([]);
  try {
    const del = getRouterHandler(ledStudioWorkspaceAdminRouter, 'delete', '/assets/:assetId');
    const blocked = makeTestRes();
    await del({ user: { _id: 'admin_1', role: 'admin' }, params: { assetId: 'lswa_new' } }, blocked);
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.body.success, false);
    assert.equal(blocked.body.data.blockReason, 'not-downloaded');

    const missing = makeTestRes();
    await del({ user: { _id: 'admin_1', role: 'admin' }, params: { assetId: 'lswa_none' } }, missing);
    assert.equal(missing.statusCode, 404);
  } finally {
    LedStudioWorkspaceAsset.findOne = origAssetFindOne;
    LedStudioWorkspaceProject.find = origProjectFind;
    LedStudioWorkspaceUpload.find = origUploadFind;
  }
});

test('DELETE /assets/:assetId returns 503 if B2 unconfigured and rolls back claim on concurrent re-reference', async () => {
  const origAssetFindOne = LedStudioWorkspaceAsset.findOne;
  const origAssetFindOneAndUpdate = LedStudioWorkspaceAsset.findOneAndUpdate;
  const origAssetUpdateOne = LedStudioWorkspaceAsset.updateOne;
  const origProjectFind = LedStudioWorkspaceProject.find;
  const origUploadFind = LedStudioWorkspaceUpload.find;
  const envKeys = ['B2_LED_WORKSPACE_BUCKET', 'B2_PRIVATE_BUCKET_NAME', 'B2_LED_WORKSPACE_ENDPOINT', 'B2_ENDPOINT', 'B2_LED_WORKSPACE_KEY_ID', 'B2_ACCESS_KEY_ID', 'B2_LED_WORKSPACE_APP_KEY', 'B2_SECRET_ACCESS_KEY'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];

  const old = new Date(Date.now() - 60 * 60 * 1000);
  const deletable = { assetId: 'lswa_del', objectKey: 'k/1.glb', versionId: 'v1', status: 'active', createdAt: old, adminDownloadedAt: old };
  const chain = (value) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
  let projectFindCalls = 0;
  let updateCalls = [];

  LedStudioWorkspaceAsset.findOne = () => chain(deletable);
  LedStudioWorkspaceAsset.findOneAndUpdate = async () => ({ ...deletable, status: 'purged' });
  LedStudioWorkspaceAsset.updateOne = async (filter, update) => {
    updateCalls.push({ filter, update });
    return { modifiedCount: 1 };
  };
  LedStudioWorkspaceProject.find = () => {
    projectFindCalls += 1;
    // 1st call (for 503 test): unreferenced; 2nd call (initial check): unreferenced; 3rd call (post-claim check): concurrently referenced
    return chain(projectFindCalls >= 3 ? [{ assetIds: ['lswa_del'] }] : []);
  };
  LedStudioWorkspaceUpload.find = () => chain([]);

  try {
    const del = getRouterHandler(ledStudioWorkspaceAdminRouter, 'delete', '/assets/:assetId');
    const noB2 = makeTestRes();
    await del({ user: { _id: 'admin_1', role: 'admin' }, params: { assetId: 'lswa_del' } }, noB2);
    assert.equal(noB2.statusCode, 503);

    process.env.B2_LED_WORKSPACE_BUCKET = 'test-bucket';
    process.env.B2_LED_WORKSPACE_ENDPOINT = 'https://s3.example.invalid';
    process.env.B2_LED_WORKSPACE_KEY_ID = 'test-key-id';
    process.env.B2_LED_WORKSPACE_APP_KEY = 'test-app-key';

    const raced = makeTestRes();
    await del({ user: { _id: 'admin_1', role: 'admin' }, params: { assetId: 'lswa_del' } }, raced);
    assert.equal(raced.statusCode, 409);
    assert.equal(raced.body.data.blockReason, 'referenced');
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0].update.$set, { status: 'active', deletedAt: null });
  } finally {
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    LedStudioWorkspaceAsset.findOne = origAssetFindOne;
    LedStudioWorkspaceAsset.findOneAndUpdate = origAssetFindOneAndUpdate;
    LedStudioWorkspaceAsset.updateOne = origAssetUpdateOne;
    LedStudioWorkspaceProject.find = origProjectFind;
    LedStudioWorkspaceUpload.find = origUploadFind;
  }
});

test('GET /assets and POST /assets/:assetId/download return file metadata, download URL, and persist backup mark', async () => {
  const origAssetFind = LedStudioWorkspaceAsset.find;
  const origAssetFindOne = LedStudioWorkspaceAsset.findOne;
  const origAssetUpdateOne = LedStudioWorkspaceAsset.updateOne;
  const origProjectFind = LedStudioWorkspaceProject.find;
  const origUploadFind = LedStudioWorkspaceUpload.find;
  const envKeys = ['B2_LED_WORKSPACE_BUCKET', 'B2_LED_WORKSPACE_ENDPOINT', 'B2_LED_WORKSPACE_KEY_ID', 'B2_LED_WORKSPACE_APP_KEY'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  const old = new Date(Date.now() - 60 * 60 * 1000);
  const listChain = {
    select() { return this; },
    populate() { return this; },
    sort() { return this; },
    async lean() {
      return [{
        assetId: 'lswa_1',
        owner: { name: 'Alice', email: 'alice@example.com' },
        sizeBytes: 2048,
        mimeType: 'model/gltf-binary',
        kind: 'model',
        status: 'active',
        createdAt: old,
        adminDownloadedAt: null,
        adminDownloadedBy: null
      }];
    }
  };
  const chain = (value) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
  let downloadMark = null;

  LedStudioWorkspaceAsset.find = () => listChain;
  LedStudioWorkspaceAsset.findOne = () => chain({ assetId: 'lswa_1', objectKey: 'led-workspace/1.glb', versionId: 'v1' });
  LedStudioWorkspaceAsset.updateOne = async (filter, update) => {
    downloadMark = { filter, update };
    return { modifiedCount: 1 };
  };
  LedStudioWorkspaceProject.find = () => chain([{ title: 'Stage 1', assetIds: [], manifest: { assets: [{ assetId: 'lswa_1', logicalPath: 'models/stage.glb' }] } }]);
  LedStudioWorkspaceUpload.find = () => chain([]);

  try {
    const listHandler = getRouterHandler(ledStudioWorkspaceAdminRouter, 'get', '/assets');
    const listRes = makeTestRes();
    await listHandler({ user: { _id: 'admin_1', role: 'admin' } }, listRes);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.data.items.length, 1);
    assert.equal(listRes.body.data.items[0].fileName, 'stage.glb');
    assert.equal(listRes.body.data.items[0].referenced, false);
    assert.equal(listRes.body.data.items[0].deletable, false);
    assert.equal(listRes.body.data.items[0].blockReason, 'not-downloaded');

    process.env.B2_LED_WORKSPACE_BUCKET = 'test-bucket';
    process.env.B2_LED_WORKSPACE_ENDPOINT = 'https://s3.example.invalid';
    process.env.B2_LED_WORKSPACE_KEY_ID = 'test-key-id';
    process.env.B2_LED_WORKSPACE_APP_KEY = 'test-app-key';

    const dlHandler = getRouterHandler(ledStudioWorkspaceAdminRouter, 'post', '/assets/:assetId/download');
    const dlRes = makeTestRes();
    await dlHandler({ user: { _id: 'admin_1', role: 'admin' }, params: { assetId: 'lswa_1' }, body: { fileName: '../stage.glb' } }, dlRes);
    assert.equal(dlRes.statusCode, 200);
    assert.equal(dlRes.body.data.fileName, 'stage.glb');
    assert.ok(dlRes.body.data.url.startsWith('https://s3.example.invalid/'));
    assert.equal(downloadMark.filter.assetId, 'lswa_1');
    assert.equal(downloadMark.update.$set.adminDownloadedBy, 'admin_1');
  } finally {
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    LedStudioWorkspaceAsset.find = origAssetFind;
    LedStudioWorkspaceAsset.findOne = origAssetFindOne;
    LedStudioWorkspaceAsset.updateOne = origAssetUpdateOne;
    LedStudioWorkspaceProject.find = origProjectFind;
    LedStudioWorkspaceUpload.find = origUploadFind;
  }
});

test('POST /assets/download-batch skips admin-owned and missing assets, marks only linked ones', async () => {
  const envKeys = ['B2_LED_WORKSPACE_BUCKET', 'B2_LED_WORKSPACE_ENDPOINT', 'B2_LED_WORKSPACE_KEY_ID', 'B2_LED_WORKSPACE_APP_KEY'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    B2_LED_WORKSPACE_BUCKET: 'test-bucket',
    B2_LED_WORKSPACE_ENDPOINT: 'https://s3.example.invalid',
    B2_LED_WORKSPACE_KEY_ID: 'test-key-id',
    B2_LED_WORKSPACE_APP_KEY: 'test-app-key'
  });
  const origFind = LedStudioWorkspaceAsset.find;
  const origUpdateMany = LedStudioWorkspaceAsset.updateMany;
  const assets = [
    { assetId: 'lswa_user', owner: { role: 'student' }, objectKey: 'u/k', versionId: 'v1' },
    { assetId: 'lswa_admin', owner: { role: 'admin' }, objectKey: 'a/k', versionId: 'v2' }
  ];
  let marked = null;
  LedStudioWorkspaceAsset.find = () => ({ select: () => ({ populate: () => ({ lean: async () => assets }) }) });
  LedStudioWorkspaceAsset.updateMany = async (filter) => { marked = filter.assetId.$in; };
  try {
    const batch = getRouterHandler(ledStudioWorkspaceAdminRouter, 'post', '/assets/download-batch');
    const res = makeTestRes();
    await batch({
      user: { _id: 'admin_1', role: 'admin' },
      body: { items: [{ assetId: 'lswa_user', fileName: '../stage.glb' }, { assetId: 'lswa_admin' }, { assetId: 'lswa_gone' }] }
    }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.links.map((l) => [l.assetId, l.fileName]), [['lswa_user', 'stage.glb']]);
    assert.match(res.body.data.links[0].url, /^https:\/\//);
    assert.deepEqual(res.body.data.skipped.map((s) => s.reason).sort(), ['admin-owner', 'not-found']);
    assert.deepEqual(marked, ['lswa_user']);

    const empty = makeTestRes();
    await batch({ user: { _id: 'admin_1', role: 'admin' }, body: { items: [] } }, empty);
    assert.equal(empty.statusCode, 400);
  } finally {
    LedStudioWorkspaceAsset.find = origFind;
    LedStudioWorkspaceAsset.updateMany = origUpdateMany;
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  }
});
