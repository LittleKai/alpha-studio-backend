import crypto from 'node:crypto';
import express from 'express';
import { authMiddleware, adminOnly } from '../middleware/auth.js';
import LedStudioWorkspaceProject from '../models/LedStudioWorkspaceProject.js';
import LedStudioWorkspaceAsset from '../models/LedStudioWorkspaceAsset.js';
import LedStudioWorkspaceUpload from '../models/LedStudioWorkspaceUpload.js';
import LedStudioWorkspacePurgePreview from '../models/LedStudioWorkspacePurgePreview.js';
import LedStudioWorkspaceQuota from '../models/LedStudioWorkspaceQuota.js';
import {
  deleteWorkspaceObjectVersion,
  generateWorkspacePresignedGetUrl,
  isLedWorkspaceB2Configured
} from '../utils/b2Storage.js';

const router = express.Router();
router.use(authMiddleware);
router.use(adminOnly);

const PREVIEW_TTL_MS = 10 * 60 * 1000;
const UNREFERENCED_GRACE_MS = 15 * 60 * 1000;

/**
 * Why an asset cannot be deleted right now ('' = deletable).
 * Order matters: 'referenced' wins over 'not-downloaded' so the UI shows the real blocker.
 */
export function getAssetDeleteBlockReason(asset, referencedSet, now = Date.now()) {
  if (!asset || asset.status !== 'active') return 'inactive';
  if (referencedSet.has(asset.assetId)) return 'referenced';
  if (!asset.adminDownloadedAt) return 'not-downloaded';
  if (!asset.createdAt || new Date(asset.createdAt).getTime() > now - UNREFERENCED_GRACE_MS) return 'grace';
  return '';
}

function basename(logicalPath) {
  return String(logicalPath || '').split(/[\\/]/).pop().trim();
}

function safeDownloadName(raw, assetId) {
  const name = typeof raw === 'string' ? basename(raw).slice(0, 200) : '';
  return name || `${assetId}.bin`;
}

async function getReferencedAssetIdSet() {
  const projects = await LedStudioWorkspaceProject.find({}).select('assetIds').lean();
  const referenced = new Set();
  for (const p of projects) {
    if (Array.isArray(p.assetIds)) {
      for (const id of p.assetIds) referenced.add(id);
    }
  }
  const now = new Date();
  const pendingUploads = await LedStudioWorkspaceUpload.find({
    status: 'pending',
    expiresAt: { $gt: now }
  }).select('assetId sha256').lean();
  for (const u of pendingUploads) {
    if (u.assetId) referenced.add(u.assetId);
  }
  return referenced;
}

router.get('/summary', async (req, res) => {
  try {
    const now = Date.now();
    const [activeAssets, referencedSet, expiredPendingCount] = await Promise.all([
      LedStudioWorkspaceAsset.find({ status: 'active' })
        .select('assetId sizeBytes status createdAt adminDownloadedAt')
        .lean(),
      getReferencedAssetIdSet(),
      LedStudioWorkspaceUpload.countDocuments({
        status: 'pending',
        expiresAt: { $lte: new Date() }
      })
    ]);

    let referencedCount = 0;
    let referencedBytes = 0;
    let purgeableCount = 0;
    let purgeableBytes = 0;
    let notDownloadedCount = 0;

    for (const a of activeAssets) {
      const reason = getAssetDeleteBlockReason(a, referencedSet, now);
      if (reason === 'referenced') {
        referencedCount += 1;
        referencedBytes += Number(a.sizeBytes) || 0;
      } else if (reason === '') {
        purgeableCount += 1;
        purgeableBytes += Number(a.sizeBytes) || 0;
      } else if (reason === 'not-downloaded') {
        notDownloadedCount += 1;
      }
    }

    return res.json({
      success: true,
      message: 'OK',
      data: {
        referencedCount,
        referencedBytes,
        purgeableCount,
        purgeableBytes,
        notDownloadedCount,
        expiredPendingCount
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/purge-preview', async (req, res) => {
  try {
    const cutoffAt = new Date(Date.now() - UNREFERENCED_GRACE_MS);
    const [activeAssets, referencedSet] = await Promise.all([
      LedStudioWorkspaceAsset.find({ status: 'active', createdAt: { $lte: cutoffAt } }).lean(),
      getReferencedAssetIdSet()
    ]);

    const candidates = [];
    let totalBytes = 0;
    const now = Date.now();
    for (const a of activeAssets) {
      if (getAssetDeleteBlockReason(a, referencedSet, now) === '') {
        candidates.push({
          assetId: a.assetId,
          owner: a.owner,
          objectKey: a.objectKey,
          versionId: a.versionId,
          sizeBytes: a.sizeBytes,
          mimeType: a.mimeType,
          deleted: false,
          skippedReason: '',
          error: ''
        });
        totalBytes += Number(a.sizeBytes) || 0;
      }
    }

    const previewId = `lswg_${crypto.randomUUID()}`;
    const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);

    await LedStudioWorkspacePurgePreview.create({
      previewId,
      adminId: req.user._id,
      cutoffAt,
      status: 'pending',
      candidates,
      totalFiles: candidates.length,
      totalBytes,
      expiresAt
    });

    return res.json({
      success: true,
      message: 'Purge preview created',
      data: {
        previewId,
        totalFiles: candidates.length,
        totalBytes,
        expiresAt: expiresAt.toISOString()
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/purges/:previewId', async (req, res) => {
  let executingPreview = null;
  try {
    const preview = await LedStudioWorkspacePurgePreview.findOneAndUpdate(
      {
        previewId: req.params.previewId,
        adminId: req.user._id,
        status: 'pending',
        expiresAt: { $gt: new Date() }
      },
      { $set: { status: 'executing' } },
      { new: true }
    );

    if (!preview) {
      return res.status(409).json({
        success: false,
        message: 'Purge preview not found, expired, or already executed'
      });
    }
    executingPreview = preview;

    const currentReferenced = await getReferencedAssetIdSet();
    let deletedCount = 0;
    let deletedBytes = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (const item of preview.candidates) {
      if (currentReferenced.has(item.assetId)) {
        item.skippedReason = 're-referenced';
        skippedCount += 1;
        continue;
      }
      try {
        await deleteWorkspaceObjectVersion(item.objectKey, item.versionId);
        await LedStudioWorkspaceAsset.updateOne(
          { assetId: item.assetId, versionId: item.versionId },
          { $set: { status: 'purged', deletedAt: new Date() } }
        );
        item.deleted = true;
        deletedCount += 1;
        deletedBytes += Number(item.sizeBytes) || 0;
      } catch (err) {
        item.error = err?.message || 'B2 delete failed';
        failedCount += 1;
      }
    }

    preview.status = 'completed';
    preview.executedAt = new Date();
    await preview.save();

    return res.json({
      success: true,
      message: 'Purge executed',
      data: {
        previewId: preview.previewId,
        deletedCount,
        deletedBytes,
        skippedCount,
        failedCount,
        failedItems: preview.candidates
          .filter((c) => c.error)
          .map((c) => ({ assetId: c.assetId, error: c.error }))
      }
    });
  } catch (err) {
    if (executingPreview) {
      executingPreview.status = 'failed';
      await executingPreview.save().catch((saveErr) => {
        console.error('[led-workspace-admin] failed to mark purge preview failed:', saveErr?.message || saveErr);
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ponytail: returns every active asset in one response; add pagination when the list reaches thousands.
router.get('/assets', async (req, res) => {
  try {
    const [assets, projects, referencedSet] = await Promise.all([
      LedStudioWorkspaceAsset.find({ status: 'active' })
        .select('assetId owner sizeBytes mimeType kind status createdAt adminDownloadedAt adminDownloadedBy')
        .populate('owner', 'name email role')
        .populate('adminDownloadedBy', 'name email')
        .sort({ createdAt: -1 })
        .lean(),
      LedStudioWorkspaceProject.find({}).select('title assetIds manifest.assets').lean(),
      getReferencedAssetIdSet()
    ]);

    const nameById = new Map();
    const projectsById = new Map();
    for (const p of projects) {
      for (const entry of p.manifest?.assets || []) {
        const name = basename(entry?.logicalPath);
        if (entry?.assetId && name && !nameById.has(entry.assetId)) nameById.set(entry.assetId, name);
      }
      for (const id of p.assetIds || []) {
        if (!projectsById.has(id)) projectsById.set(id, []);
        projectsById.get(id).push(p.title || '');
      }
    }

    const now = Date.now();
    const person = (u) => (u && typeof u === 'object' ? { name: u.name || '', email: u.email || '' } : null);
    const items = assets.map((a) => {
      const blockReason = getAssetDeleteBlockReason(a, referencedSet, now);
      return {
        assetId: a.assetId,
        fileName: nameById.get(a.assetId) || '',
        kind: a.kind,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        createdAt: a.createdAt,
        owner: person(a.owner),
        ownerIsAdmin: a.owner?.role === 'admin',
        referenced: referencedSet.has(a.assetId),
        projectTitles: projectsById.get(a.assetId) || [],
        downloadedAt: a.adminDownloadedAt || null,
        downloadedBy: person(a.adminDownloadedBy),
        deletable: blockReason === '',
        blockReason
      };
    });

    return res.json({ success: true, message: 'OK', data: { items } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Issues a presigned GET and records the admin backup; works for referenced and unreferenced assets.
// The mark is set when the link is issued: the browser download itself cannot be confirmed server-side.
router.post('/assets/:assetId/download', async (req, res) => {
  try {
    if (!isLedWorkspaceB2Configured()) {
      return res.status(503).json({ success: false, message: 'LED workspace B2 storage is not configured' });
    }
    const asset = await LedStudioWorkspaceAsset.findOne({ assetId: req.params.assetId, status: 'active' })
      .select('assetId objectKey versionId')
      .lean();
    if (!asset) {
      return res.status(404).json({ success: false, message: 'Asset not found' });
    }
    const fileName = safeDownloadName(req.body?.fileName, asset.assetId);
    const url = await generateWorkspacePresignedGetUrl(asset.objectKey, asset.versionId, 600, fileName);
    const downloadedAt = new Date();
    await LedStudioWorkspaceAsset.updateOne(
      { assetId: asset.assetId },
      { $set: { adminDownloadedAt: downloadedAt, adminDownloadedBy: req.user._id } }
    );
    return res.json({ success: true, message: 'Download URL created', data: { url, fileName, downloadedAt } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

const DOWNLOAD_BATCH_MAX = 100;

// Bulk backup: one presigned GET per asset; admin-owned assets are skipped, never linked or marked.
router.post('/assets/download-batch', async (req, res) => {
  try {
    if (!isLedWorkspaceB2Configured()) {
      return res.status(503).json({ success: false, message: 'LED workspace B2 storage is not configured' });
    }
    const requested = Array.isArray(req.body?.items) ? req.body.items : [];
    const nameById = new Map();
    for (const item of requested) {
      if (typeof item?.assetId === 'string' && item.assetId) nameById.set(item.assetId, item.fileName);
    }
    if (nameById.size === 0 || nameById.size > DOWNLOAD_BATCH_MAX) {
      return res.status(400).json({ success: false, message: `items must contain 1-${DOWNLOAD_BATCH_MAX} assets` });
    }

    const assets = await LedStudioWorkspaceAsset.find({ assetId: { $in: [...nameById.keys()] }, status: 'active' })
      .select('assetId owner objectKey versionId')
      .populate('owner', 'role')
      .lean();
    const found = new Set(assets.map((a) => a.assetId));
    const skipped = [...nameById.keys()].filter((id) => !found.has(id)).map((assetId) => ({ assetId, reason: 'not-found' }));
    const downloadable = [];
    for (const a of assets) {
      if (a.owner?.role === 'admin') skipped.push({ assetId: a.assetId, reason: 'admin-owner' });
      else downloadable.push(a);
    }

    const links = await Promise.all(downloadable.map(async (a) => {
      const fileName = safeDownloadName(nameById.get(a.assetId), a.assetId);
      const url = await generateWorkspacePresignedGetUrl(a.objectKey, a.versionId, 600, fileName);
      return { assetId: a.assetId, url, fileName };
    }));
    if (links.length > 0) {
      await LedStudioWorkspaceAsset.updateMany(
        { assetId: { $in: links.map((l) => l.assetId) } },
        { $set: { adminDownloadedAt: new Date(), adminDownloadedBy: req.user._id } }
      );
    }
    return res.json({ success: true, message: 'Download URLs created', data: { links, skipped } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.delete('/assets/:assetId', async (req, res) => {
  try {
    const [asset, referencedSet] = await Promise.all([
      LedStudioWorkspaceAsset.findOne({ assetId: req.params.assetId })
        .select('assetId objectKey versionId status createdAt adminDownloadedAt')
        .lean(),
      getReferencedAssetIdSet()
    ]);
    if (!asset) {
      return res.status(404).json({ success: false, message: 'Asset not found' });
    }
    const blockReason = getAssetDeleteBlockReason(asset, referencedSet);
    if (blockReason) {
      return res.status(409).json({
        success: false,
        message: `Asset cannot be deleted: ${blockReason}`,
        data: { blockReason }
      });
    }
    if (!isLedWorkspaceB2Configured()) {
      return res.status(503).json({ success: false, message: 'LED workspace B2 storage is not configured' });
    }
    const claimed = await LedStudioWorkspaceAsset.findOneAndUpdate(
      { assetId: asset.assetId, versionId: asset.versionId, status: 'active' },
      { $set: { status: 'purged', deletedAt: new Date() } },
      { new: true }
    );
    if (!claimed) {
      return res.status(409).json({
        success: false,
        message: 'Asset cannot be deleted: inactive',
        data: { blockReason: 'inactive' }
      });
    }
    const rollbackClaim = () => LedStudioWorkspaceAsset.updateOne(
      { assetId: asset.assetId, versionId: asset.versionId, status: 'purged' },
      { $set: { status: 'active', deletedAt: null } }
    ).catch((rbErr) => {
      console.error('[led-workspace-admin] failed to rollback purged claim:', rbErr?.message || rbErr);
    });

    const latestReferenced = await getReferencedAssetIdSet();
    if (latestReferenced.has(asset.assetId)) {
      await rollbackClaim();
      return res.status(409).json({
        success: false,
        message: 'Asset cannot be deleted: referenced',
        data: { blockReason: 'referenced' }
      });
    }
    try {
      await deleteWorkspaceObjectVersion(asset.objectKey, asset.versionId);
    } catch (b2Err) {
      await rollbackClaim();
      throw b2Err;
    }
    return res.json({ success: true, message: 'Asset deleted', data: { assetId: asset.assetId } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/reconcile-uploads', async (req, res) => {
  try {
    const now = new Date();
    const expiredUploads = await LedStudioWorkspaceUpload.find({
      status: 'pending',
      expiresAt: { $lte: now }
    })
      .select('uploadId owner sizeBytes')
      .lean();

    let expiredCount = 0;
    const bytesByOwner = new Map();
    for (const u of expiredUploads) {
      const transitioned = await LedStudioWorkspaceUpload.findOneAndUpdate(
        { uploadId: u.uploadId, status: 'pending' },
        { $set: { status: 'expired' } },
        { new: true }
      ).lean();
      if (transitioned) {
        expiredCount += 1;
        const ownerKey = String(u.owner);
        bytesByOwner.set(ownerKey, (bytesByOwner.get(ownerKey) || 0) + (Number(u.sizeBytes) || 0));
      }
    }

    for (const [ownerId, bytes] of bytesByOwner.entries()) {
      if (bytes > 0) {
        await LedStudioWorkspaceQuota.updateOne(
          { owner: ownerId },
          [{ $set: { reservedBytes: { $max: [0, { $subtract: [{ $ifNull: ['$reservedBytes', 0] }, bytes] }] } } }]
        ).catch(() => {});
      }
    }

    return res.json({
      success: true,
      message: 'Reconciled expired uploads',
      data: { expiredCount }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
