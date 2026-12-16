import express from 'express';
import SystemSetting from '../models/SystemSetting.js';

const router = express.Router();

const SETTING_KEY = 'mesh_optimizer_latest_release';
// ponytail: keep synced when B2 retention (KeepVersions=3) prunes older versions
const FALLBACK_VERSION = '1.2.0';

function baseUrl() {
    const cdn = (process.env.CDN_BASE_URL || 'https://download.giaiphapsangtao.com/file/alpha-studio').replace(/\/+$/, '');
    return `${cdn}/mesh-optimizer-app`;
}

function isGithubUrl(url) {
    return typeof url === 'string' && /(?:^|\/\/)(?:[\w-]+\.)?github\.com(?:\/|$)/i.test(url);
}

function stripGithubLinks(text) {
    if (!text || typeof text !== 'string') return '';
    return text.replace(/https?:\/\/(?:[\w-]+\.)?github\.com\/\S+/gi, '').trim();
}

export function toCdnUrl(url) {
    if (!url || typeof url !== 'string' || isGithubUrl(url)) return undefined;
    const cdn = (process.env.CDN_BASE_URL || 'https://download.giaiphapsangtao.com/file/alpha-studio').replace(/\/+$/, '');
    return url.replace('https://f004.backblazeb2.com/file/alpha-studio', cdn);
}

function manifestUrl() {
    return `${baseUrl()}/version.json`;
}

function windowsZipUrl(version) {
    return `${baseUrl()}/releases/alpha-mesh-optimizer-windows-v${version}.zip`;
}

/**
 * Parse `mesh-optimizer-app/version.json` uploaded by the build-and-release skill.
 */
export function parseMeshOptimizerManifest(manifest) {
    const rawVersion = manifest?.tag_name || manifest?.version || FALLBACK_VERSION;
    const version = String(rawVersion).startsWith('v') ? String(rawVersion).slice(1) : String(rawVersion);

    const assets = Array.isArray(manifest?.assets) ? manifest.assets : [];
    const windowsZipAsset = assets.find((asset) => {
        const name = (asset.name || '').toLowerCase();
        return name.includes('windows') && name.endsWith('.zip');
    }) || assets.find((asset) => (asset.name || '').toLowerCase().endsWith('.zip'));

    const installerAsset = assets.find((asset) => {
        const name = (asset.name || '').toLowerCase();
        return (name.includes('setup') || name.includes('installer')) && (name.endsWith('.exe') || name.endsWith('.msi'));
    }) || assets.find((asset) => {
        const name = (asset.name || '').toLowerCase();
        return name.endsWith('.exe') || name.endsWith('.msi');
    });

    const macosDmgAsset = assets.find((asset) => {
        const name = (asset.name || '').toLowerCase();
        return (name.includes('macos') || name.includes('darwin')) && name.endsWith('.dmg');
    }) || assets.find((asset) => (asset.name || '').toLowerCase().endsWith('.dmg'));

    return {
        version,
        windowsZipUrl: toCdnUrl(windowsZipAsset?.browser_download_url) || windowsZipUrl(version),
        windowsSize: windowsZipAsset?.size,
        windowsInstallerUrl: installerAsset ? toCdnUrl(installerAsset.browser_download_url) : undefined,
        installerSize: installerAsset?.size,
        macosDmgUrl: macosDmgAsset ? toCdnUrl(macosDmgAsset.browser_download_url) : undefined,
        macosSize: macosDmgAsset?.size,
        releaseNotes: stripGithubLinks(manifest?.body) || 'ALPHA Mesh Optimizer release build',
        publishedAt: manifest?.published_at || new Date().toISOString(),
    };
}

// GET /api/mesh-optimizer/releases/latest
router.get('/releases/latest', async (_req, res) => {
    try {
        let release = null;
        try {
            const response = await fetch(`${manifestUrl()}?t=${Date.now()}`, { cache: 'no-store' });
            if (response.ok) {
                release = parseMeshOptimizerManifest(await response.json());
                await SystemSetting.findOneAndUpdate(
                    { key: SETTING_KEY },
                    { value: release },
                    { upsert: true, new: true }
                );
            }
        } catch (fetchError) {
            console.error('Failed to fetch Mesh Optimizer release metadata from B2:', fetchError.message);
        }

        if (release) {
            return res.json({ success: true, message: 'OK', data: release });
        }

        const setting = await SystemSetting.findOne({ key: SETTING_KEY });
        if (setting && setting.value) {
            const val = { ...setting.value };
            delete val.releaseUrl;
            delete val.macosCliUrl;
            delete val.macosCliSize;
            if (val.windowsZipUrl) val.windowsZipUrl = toCdnUrl(val.windowsZipUrl);
            if (val.windowsInstallerUrl) val.windowsInstallerUrl = toCdnUrl(val.windowsInstallerUrl);
            if (val.macosDmgUrl) val.macosDmgUrl = toCdnUrl(val.macosDmgUrl);
            if (val.releaseNotes) val.releaseNotes = stripGithubLinks(val.releaseNotes) || 'ALPHA Mesh Optimizer release build';
            return res.json({ success: true, message: 'OK', data: val });
        }

        return res.json({
            success: true,
            message: 'OK',
            data: {
                version: FALLBACK_VERSION,
                windowsZipUrl: windowsZipUrl(FALLBACK_VERSION),
                releaseNotes: 'ALPHA Mesh Optimizer release build',
                publishedAt: new Date().toISOString(),
            },
        });
    } catch (error) {
        console.error('Error fetching latest Mesh Optimizer release:', error);
        return res.status(500).json({
            success: false,
            message: 'Lỗi server khi lấy thông tin bản phát hành ALPHA Mesh Optimizer mới nhất',
        });
    }
});

export default router;
