import express from 'express';
import mongoose from 'mongoose';
import crypto from 'crypto';
import { authMiddleware } from '../middleware/auth.js';
import User from '../models/User.js';
import Transaction from '../models/Transaction.js';
import SystemSetting from '../models/SystemSetting.js';
import {
    VocabDeckRating,
    VocabFeedback,
    VocabImportLink,
    VocabProfile,
    VocabPublicDeck,
    VocabPublicFlashcard,
    VocabPrivateDeck,
    VocabPrivateFlashcard,
    VocabChineseDictionary,
    VocabDictionaryCache,
    VocabStudySession,
    VocabReviewLog,
} from '../models/Vocab.js';

const router = express.Router();

const categories = [
    { id: 'general', name: 'General', icon: 'category', color: '#64748b', order: 0 },
    { id: 'business', name: 'Business', icon: 'business', color: '#0ea5e9', order: 1 },
    { id: 'travel', name: 'Travel', icon: 'flight', color: '#22c55e', order: 2 },
    { id: 'food', name: 'Food', icon: 'restaurant', color: '#f97316', order: 3 },
    { id: 'technology', name: 'Technology', icon: 'computer', color: '#6366f1', order: 4 },
    { id: 'education', name: 'Education', icon: 'school', color: '#a855f7', order: 5 },
    { id: 'other', name: 'Other', icon: 'more_horiz', color: '#71717a', order: 99 },
];

function ok(res, data, message = 'OK') {
    return res.json({ success: true, message, data });
}

function userId(req) {
    return req.user._id || req.user.id;
}

function toDate(value) {
    if (!value) return null;
    return value instanceof Date ? value.toISOString() : value;
}

function serializeDeck(deck) {
    const d = deck.toObject ? deck.toObject() : deck;
    return {
        id: d.deckId,
        original_local_id: d.originalLocalId,
        author_id: String(d.authorId),
        author_name: d.authorName,
        name: d.name,
        description: d.description,
        source_language: d.sourceLanguage,
        target_language: d.targetLanguage,
        category_id: d.categoryId,
        tags: d.tags || [],
        card_count: d.cardCount || 0,
        version: d.version || 1,
        rating_sum: d.ratingSum || 0,
        rating_count: d.ratingCount || 0,
        download_count: d.downloadCount || 0,
        created_at: toDate(d.createdAt),
        updated_at: toDate(d.updatedAt),
        published_at: toDate(d.publishedAt),
        is_active: d.isActive !== false,
        short_id: d.shortId || d.deckId,
        image_url: d.imageUrl,
        front_fields: d.frontFields,
        back_fields: d.backFields,
        image_display_mode: d.imageDisplayMode,
        show_back_first: Boolean(d.showBackFirst),
    };
}

function serializeFlashcard(card) {
    const c = card.toObject ? card.toObject() : card;
    return {
        id: c.cardId || String(c._id),
        public_deck_id: c.publicDeckId,
        front: c.front,
        front_phonetic: c.frontPhonetic,
        back: c.back,
        example: c.example,
        notes: c.notes,
        tags: c.tags || [],
        order: c.order || 0,
        front_image_url: c.frontImageUrl,
        back_image_url: c.backImageUrl,
        share_image: c.shareImage !== false,
        created_at: toDate(c.createdAt),
        updated_at: toDate(c.updatedAt),
    };
}

function serializeRating(rating) {
    const r = rating.toObject ? rating.toObject() : rating;
    return {
        id: String(r._id),
        public_deck_id: r.publicDeckId,
        user_id: String(r.userId),
        user_name: r.userName,
        rating: r.rating,
        review: r.review,
        created_at: toDate(r.createdAt),
        updated_at: toDate(r.updatedAt),
    };
}

function serializeImportLink(link) {
    const l = link.toObject ? link.toObject() : link;
    return {
        id: String(l._id),
        public_deck_id: l.publicDeckId,
        local_deck_id: l.localDeckId,
        user_id: String(l.userId),
        imported_version: l.importedVersion,
        imported_at: toDate(l.importedAt),
        last_synced_at: toDate(l.lastSyncedAt),
        auto_sync: l.autoSync !== false,
    };
}

function vocabCdnBase() {
    return (process.env.CDN_BASE_URL || 'https://download.giaiphapsangtao.com/file/alpha-studio').replace(/\/+$/, '');
}

function toVocabCdnUrl(url) {
    if (!url || typeof url !== 'string') return url;
    return url.replace('https://f004.backblazeb2.com/file/alpha-studio', vocabCdnBase());
}

// GET /api/vocab/releases/latest
router.get('/releases/latest', async (_req, res) => {
    try {
        let b2Data = null;
        try {
            const response = await fetch(`${vocabCdnBase()}/vocabflip-app/version.json`);
            if (response.ok) {
                const release = await response.json();
                const assets = release.assets || [];
                const windowsAsset = assets.find((asset) => {
                    const name = (asset.name || '').toLowerCase();
                    return name.includes('windows') && name.endsWith('.zip');
                }) || assets.find((asset) => (asset.name || '').toLowerCase().endsWith('.zip'));
                const androidAsset = assets.find((asset) => (asset.name || '').toLowerCase().endsWith('.apk'));
                const version = release.tag_name
                    ? (release.tag_name.startsWith('v') ? release.tag_name.substring(1) : release.tag_name)
                    : (release.version || '1.1.6');

                b2Data = {
                    version,
                    windowsInstallerUrl: windowsAsset
                        ? toVocabCdnUrl(windowsAsset.browser_download_url)
                        : `${vocabCdnBase()}/vocabflip-app/releases/vocabflip-windows-v${version}.zip`,
                    androidApkUrl: androidAsset
                        ? toVocabCdnUrl(androidAsset.browser_download_url)
                        : `${vocabCdnBase()}/vocabflip-app/releases/vocabflip-v${version}.apk`,
                    releaseNotes: release.body || 'VocabFlip release build',
                    publishedAt: release.published_at || new Date().toISOString(),
                    windowsSize: windowsAsset?.size,
                    androidSize: androidAsset?.size,
                };

                // Automatically update/cache in SystemSetting database so the override remains fresh!
                await SystemSetting.findOneAndUpdate(
                    { key: 'vocab_latest_release' },
                    { value: b2Data },
                    { upsert: true, new: true }
                );
            }
        } catch (fetchError) {
            console.error('Failed to fetch VocabFlip release metadata from B2:', fetchError.message);
        }

        if (b2Data) {
            return ok(res, b2Data);
        }

        // If CDN fetch fails, fall back to cached settings in DB
        const setting = await SystemSetting.findOne({ key: 'vocab_latest_release' });
        if (setting && setting.value) {
            const val = { ...setting.value };
            if (val.windowsInstallerUrl) val.windowsInstallerUrl = toVocabCdnUrl(val.windowsInstallerUrl);
            if (val.androidApkUrl) val.androidApkUrl = toVocabCdnUrl(val.androidApkUrl);
            return ok(res, val);
        }

        // Final fallback if both CDN fetch and DB cache are unavailable
        return ok(res, {
            version: '1.1.6',
            windowsInstallerUrl: `${vocabCdnBase()}/vocabflip-app/releases/vocabflip-windows-v1.1.6.zip`,
            androidApkUrl: `${vocabCdnBase()}/vocabflip-app/releases/vocabflip-v1.1.6.apk`,
            releaseNotes: 'VocabFlip release build',
            publishedAt: new Date().toISOString(),
        });
    } catch (error) {
        console.error('Error fetching latest VocabFlip release:', error);
        return res.status(500).json({
            success: false,
            message: 'Lỗi server khi lấy thông tin bản phát hành VocabFlip mới nhất'
        });
    }
});

function serializeProfile(profile, fallbackUser = null) {
    if (!profile && !fallbackUser) return null;
    const p = profile?.toObject ? profile.toObject() : profile;
    return {
        id: p?.userId ? String(p.userId) : String(fallbackUser?._id),
        user_id: p?.userId ? String(p.userId) : String(fallbackUser?._id),
        nickname: p?.nickname || fallbackUser?.name || null,
        gender: p?.gender || 'preferNotToSay',
        avatar_index: p?.avatarIndex || 0,
        avatar_url: p?.avatarUrl || fallbackUser?.avatar || null,
        bio: p?.bio || fallbackUser?.bio || null,
        updated_at: toDate(p?.updatedAt || fallbackUser?.updatedAt),
    };
}

function serializeFeedback(item) {
    const f = item.toObject ? item.toObject() : item;
    return {
        id: String(f._id),
        user_id: f.userId ? String(f.userId) : null,
        category: f.category,
        message: f.message,
        email: f.email,
        app_version: f.appVersion,
        platform: f.platform,
        created_at: toDate(f.createdAt),
    };
}

function serializePrivateDeck(deck) {
    const d = deck.toObject ? deck.toObject() : deck;
    return {
        id: d.deckId,
        name: d.name,
        description: d.description,
        source_language: d.sourceLanguage,
        target_language: d.targetLanguage,
        created_at: toDate(d.createdAt),
        updated_at: toDate(d.updatedAt),
        linked_public_deck_id: d.linkedPublicDeckId,
        linked_version: d.linkedVersion,
        is_published: d.isPublished ? 1 : 0,
        published_deck_id: d.publishedDeckId,
        was_imported: d.wasImported ? 1 : 0,
        show_back_first: d.showBackFirst ? 1 : 0,
        front_fields: d.frontFields,
        back_fields: d.backFields,
        image_display_mode: d.imageDisplayMode,
        image_path: d.imagePath,
        auto_play_tts_on_flip: d.autoPlayTtsOnFlip ? 1 : 0,
        category: d.category,
        tags: d.tags && d.tags.length > 0 ? d.tags.join(',') : null,
        card_count: d.cardCount || 0,
        new_count: d.newCount || 0,
        learning_count: d.learningCount || 0,
        review_count: d.reviewCount || 0,
    };
}

function serializePrivateFlashcard(card) {
    const c = card.toObject ? card.toObject() : card;
    return {
        id: c.cardId,
        deck_id: c.deckId,
        source_card_id: c.sourceCardId ?? null,
        front: c.front,
        front_phonetic: c.frontPhonetic,
        back: c.back,
        example: c.example,
        notes: c.notes,
        image_url: c.imageUrl,
        front_image_url: c.frontImageUrl,
        back_image_url: c.backImageUrl,
        share_image: c.shareImage ? 1 : 0,
        tags: c.tags && c.tags.length > 0 ? c.tags.join(',') : '',
        created_at: toDate(c.createdAt),
        updated_at: toDate(c.updatedAt),
        easiness_factor: c.easinessFactor || 2.5,
        interval: c.interval || 0,
        repetitions: c.repetitions || 0,
        lapses: c.lapses ?? 0,
        stability: c.stability ?? null,
        difficulty: c.difficulty ?? null,
        fsrs_state: c.fsrsState ?? null,
        fsrs_step: c.fsrsStep ?? null,
        next_review_date: toDate(c.nextReviewDate),
        last_review_date: toDate(c.lastReviewDate),
    };
}

function privateFsrsFields(body) {
    const fields = {};
    for (const [api, model] of [
        ['lapses', 'lapses'], ['stability', 'stability'], ['difficulty', 'difficulty'],
        ['fsrs_state', 'fsrsState'], ['fsrs_step', 'fsrsStep'],
    ]) {
        const value = body[api];
        if (value === undefined) continue;
        const nullable = api !== 'lapses';
        const integer = ['lapses', 'fsrs_state', 'fsrs_step'].includes(api);
        if (!(value === null && nullable) && (
            typeof value !== 'number' || !Number.isFinite(value) || value < 0 ||
            (integer && !Number.isInteger(value)) ||
            (api === 'fsrs_state' && value > 2) ||
            (api === 'difficulty' && (value < 1 || value > 10))
        )) {
            throw new TypeError(`Invalid ${api}`);
        }
        fields[model] = value;
    }
    return fields;
}

router.get('/categories', async (_req, res) => ok(res, categories));

router.get('/public-decks/mine', authMiddleware, async (req, res) => {
    try {
        const decks = await VocabPublicDeck.find({
            authorId: userId(req),
            isActive: true,
        }).sort({ updatedAt: -1 });
        return ok(res, decks.map(serializeDeck));
    } catch (error) {
        console.error('Vocab my decks error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load published decks' });
    }
});

router.get('/public-decks', async (req, res) => {
    try {
        const {
            category_id,
            source_language,
            target_language,
            q,
            tags,
            sort_by = 'popular',
            descending = 'true',
            limit = 20,
            skip = 0,
        } = req.query;

        const query = { isActive: true };
        if (category_id) query.categoryId = category_id;
        if (source_language) query.sourceLanguage = source_language;
        if (target_language) query.targetLanguage = target_language;
        if (tags) query.tags = { $in: String(tags).split(',').map((t) => t.trim()).filter(Boolean) };
        if (q) {
            const regex = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            query.$or = [{ name: regex }, { description: regex }, { tags: regex }];
        }

        const sortField = {
            popular: 'downloadCount',
            rating: 'ratingSum',
            newest: 'publishedAt',
            updated: 'updatedAt',
        }[sort_by] || 'downloadCount';

        const decks = await VocabPublicDeck.find(query)
            .sort({ [sortField]: String(descending) === 'false' ? 1 : -1 })
            .skip(Number(skip) || 0)
            .limit(Math.min(Number(limit) || 20, 100));

        return ok(res, decks.map(serializeDeck));
    } catch (error) {
        console.error('Vocab browse error:', error);
        return res.status(500).json({ success: false, message: 'Cannot browse decks' });
    }
});

router.get('/public-decks/:id', async (req, res) => {
    const deck = await VocabPublicDeck.findOne({ deckId: req.params.id, isActive: true });
    if (!deck) return res.status(404).json({ success: false, message: 'Deck not found' });
    return ok(res, serializeDeck(deck));
});

router.get('/public-decks/:id/flashcards', async (req, res) => {
    const cards = await VocabPublicFlashcard.find({ publicDeckId: req.params.id }).sort({ order: 1 });
    return ok(res, cards.map(serializeFlashcard));
});

router.post('/public-decks', authMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        const deckId = String(body.id || body.short_id || new mongoose.Types.ObjectId().toString()).toUpperCase();
        const existing = await VocabPublicDeck.findOne({ deckId });
        if (existing) {
            return res.status(409).json({ success: false, message: 'Deck ID already exists' });
        }

        const deck = await VocabPublicDeck.create({
            deckId,
            shortId: body.short_id || deckId,
            originalLocalId: body.original_local_id || null,
            authorId: userId(req),
            authorName: body.author_name || req.user.name || 'Anonymous',
            name: body.name,
            description: body.description || null,
            sourceLanguage: body.source_language || 'en',
            targetLanguage: body.target_language || 'vi',
            categoryId: body.category_id || 'other',
            tags: Array.isArray(body.tags) ? body.tags : [],
            cardCount: Array.isArray(body.flashcards) ? body.flashcards.length : 0,
            imageUrl: body.image_url || null,
            frontFields: body.front_fields || null,
            backFields: body.back_fields || null,
            imageDisplayMode: body.image_display_mode || null,
            showBackFirst: Boolean(body.show_back_first),
            publishedAt: new Date(),
        });

        if (Array.isArray(body.flashcards) && body.flashcards.length > 0) {
            const usedCardIds = new Set();
            await VocabPublicFlashcard.insertMany(body.flashcards.map((card, index) => {
                const explicitId = (typeof card?.card_id === 'string' && card.card_id.trim())
                    ? card.card_id.trim()
                    : ((typeof card?.id === 'string' && card.id.trim()) ? card.id.trim() : '');
                const cardId = (explicitId && !usedCardIds.has(explicitId))
                    ? explicitId
                    : new mongoose.Types.ObjectId().toString();
                usedCardIds.add(cardId);
                return {
                    publicDeckId: deckId,
                    cardId,
                    front: card.front,
                    frontPhonetic: card.front_phonetic || null,
                    back: card.back,
                    example: card.example || null,
                    notes: card.notes || null,
                    tags: Array.isArray(card.tags) ? card.tags : [],
                    order: index,
                    frontImageUrl: card.front_image_url || null,
                    backImageUrl: card.back_image_url || null,
                    shareImage: card.share_image !== false,
                };
            }));
        }

        return ok(res, serializeDeck(deck), 'Deck published');
    } catch (error) {
        console.error('Vocab publish error:', error);
        return res.status(500).json({ success: false, message: 'Cannot publish deck' });
    }
});

router.patch('/public-decks/:id', authMiddleware, async (req, res) => {
    try {
        const deck = await VocabPublicDeck.findOne({ deckId: req.params.id });
        if (!deck) return res.status(404).json({ success: false, message: 'Deck not found' });
        if (String(deck.authorId) !== String(userId(req)) && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Only the author can update this deck' });
        }

        const body = req.body || {};
        if (body.name !== undefined) deck.name = body.name;
        if (body.description !== undefined) deck.description = body.description;
        if (body.category_id !== undefined) deck.categoryId = body.category_id;
        if (body.tags !== undefined) deck.tags = Array.isArray(body.tags) ? body.tags : [];
        if (body.image_url !== undefined) deck.imageUrl = body.image_url;
        if (body.front_fields !== undefined) deck.frontFields = body.front_fields;
        if (body.back_fields !== undefined) deck.backFields = body.back_fields;
        if (body.image_display_mode !== undefined) deck.imageDisplayMode = body.image_display_mode;
        if (body.show_back_first !== undefined) deck.showBackFirst = Boolean(body.show_back_first);
        if (Array.isArray(body.flashcards)) {
            if (body.flashcards.some(card => !card || typeof card !== 'object' || Array.isArray(card))) {
                return res.status(400).json({ success: false, message: 'Invalid flashcards' });
            }
            const claimedExplicitIds = new Set();
            const incomingUnidentifiedFrontCounts = new Map();
            for (const card of body.flashcards) {
                const explicitId = (typeof card.card_id === 'string' && card.card_id.trim())
                    ? card.card_id.trim()
                    : ((typeof card.id === 'string' && card.id.trim()) ? card.id.trim() : '');
                if (explicitId) {
                    claimedExplicitIds.add(explicitId);
                    continue;
                }
                const key = typeof card.front === 'string' ? card.front.trim().toLowerCase() : '';
                if (!key) continue;
                incomingUnidentifiedFrontCounts.set(key, (incomingUnidentifiedFrontCounts.get(key) || 0) + 1);
            }

            const existingCards = await VocabPublicFlashcard.find({ publicDeckId: deck.deckId }).lean();
            const existingFrontCounts = new Map();
            const existingIdByFront = new Map();
            for (const existingCard of existingCards) {
                const existingId = existingCard.cardId || String(existingCard._id);
                if (claimedExplicitIds.has(existingId)) continue;
                const key = typeof existingCard.front === 'string' ? existingCard.front.trim().toLowerCase() : '';
                if (!key) continue;
                existingFrontCounts.set(key, (existingFrontCounts.get(key) || 0) + 1);
                existingIdByFront.set(key, existingId);
            }

            const usedCardIds = new Set();
            const nextCards = body.flashcards.map((card, index) => {
                const explicitId = (typeof card.card_id === 'string' && card.card_id.trim())
                    ? card.card_id.trim()
                    : ((typeof card.id === 'string' && card.id.trim()) ? card.id.trim() : '');
                const frontKey = typeof card.front === 'string' ? card.front.trim().toLowerCase() : '';
                const legacyId = (!explicitId && frontKey
                    && existingFrontCounts.get(frontKey) === 1
                    && incomingUnidentifiedFrontCounts.get(frontKey) === 1)
                    ? existingIdByFront.get(frontKey)
                    : null;
                const candidateId = explicitId || legacyId;
                const cardId = (candidateId && !usedCardIds.has(candidateId))
                    ? candidateId
                    : new mongoose.Types.ObjectId().toString();
                usedCardIds.add(cardId);
                return {
                    publicDeckId: deck.deckId,
                    cardId,
                    front: card.front,
                    frontPhonetic: card.front_phonetic || null,
                    back: card.back,
                    example: card.example || null,
                    notes: card.notes || null,
                    tags: Array.isArray(card.tags) ? card.tags : [],
                    order: index,
                    frontImageUrl: card.front_image_url || null,
                    backImageUrl: card.back_image_url || null,
                    shareImage: card.share_image !== false,
                };
            });

            await Promise.all(nextCards.map(doc => new VocabPublicFlashcard(doc).validate()));
            await VocabPublicFlashcard.deleteMany({ publicDeckId: deck.deckId });
            await VocabPublicFlashcard.insertMany(nextCards);
            deck.cardCount = nextCards.length;
        }
        deck.version += 1;
        await deck.save();
        return ok(res, serializeDeck(deck), 'Deck updated');
    } catch (error) {
        if (error?.name === 'ValidationError' || error?.name === 'InlineMediaError') {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Vocab update error:', error);
        return res.status(500).json({ success: false, message: 'Cannot update deck' });
    }
});

router.delete('/public-decks/:id', authMiddleware, async (req, res) => {
    const deck = await VocabPublicDeck.findOne({ deckId: req.params.id });
    if (!deck) return res.status(404).json({ success: false, message: 'Deck not found' });
    if (String(deck.authorId) !== String(userId(req)) && req.user.role !== 'admin') {
        return res.status(403).json({ success: false, message: 'Only the author can unpublish this deck' });
    }
    await VocabPublicFlashcard.deleteMany({ publicDeckId: deck.deckId });
    await VocabPublicDeck.deleteOne({ _id: deck._id });
    return ok(res, null, 'Deck unpublished');
});

router.post('/public-decks/:id/download', async (req, res) => {
    await VocabPublicDeck.updateOne({ deckId: req.params.id }, { $inc: { downloadCount: 1 } });
    return ok(res, null);
});

router.put('/public-decks/:id/rating', authMiddleware, async (req, res) => {
    const ratingValue = Number(req.body.rating);
    if (ratingValue < 1 || ratingValue > 5) {
        return res.status(400).json({ success: false, message: 'Rating must be 1-5' });
    }

    const filter = { publicDeckId: req.params.id, userId: userId(req) };
    const previous = await VocabDeckRating.findOne(filter);
    const rating = await VocabDeckRating.findOneAndUpdate(filter, {
        userName: req.body.user_name || req.user.name,
        rating: ratingValue,
        review: req.body.review || null,
    }, { new: true, upsert: true, setDefaultsOnInsert: true });

    const inc = previous ? ratingValue - previous.rating : ratingValue;
    await VocabPublicDeck.updateOne({ deckId: req.params.id }, {
        $inc: { ratingSum: inc, ratingCount: previous ? 0 : 1 },
    });
    return ok(res, serializeRating(rating));
});

router.get('/public-decks/:id/rating/me', authMiddleware, async (req, res) => {
    const rating = await VocabDeckRating.findOne({ publicDeckId: req.params.id, userId: userId(req) });
    if (!rating) return res.status(404).json({ success: false, message: 'Rating not found' });
    return ok(res, serializeRating(rating));
});

router.get('/public-decks/:id/ratings', async (req, res) => {
    const ratings = await VocabDeckRating.find({ publicDeckId: req.params.id })
        .sort({ updatedAt: -1 })
        .limit(Math.min(Number(req.query.limit) || 20, 100));
    return ok(res, ratings.map(serializeRating));
});

router.delete('/public-decks/:id/rating', authMiddleware, async (req, res) => {
    const rating = await VocabDeckRating.findOneAndDelete({ publicDeckId: req.params.id, userId: userId(req) });
    if (rating) {
        await VocabPublicDeck.updateOne({ deckId: req.params.id }, {
            $inc: { ratingSum: -rating.rating, ratingCount: -1 },
        });
    }
    return ok(res, null);
});

router.post('/imports', authMiddleware, async (req, res) => {
    const link = await VocabImportLink.findOneAndUpdate({
        userId: userId(req),
        localDeckId: req.body.local_deck_id,
    }, {
        publicDeckId: req.body.public_deck_id,
        importedVersion: req.body.imported_version,
        autoSync: req.body.auto_sync !== false,
    }, { new: true, upsert: true, setDefaultsOnInsert: true });
    return ok(res, serializeImportLink(link));
});

router.get('/imports', authMiddleware, async (req, res) => {
    const links = await VocabImportLink.find({ userId: userId(req) }).sort({ updatedAt: -1 });
    return ok(res, links.map(serializeImportLink));
});

router.get('/imports/by-local/:localDeckId', authMiddleware, async (req, res) => {
    const link = await VocabImportLink.findOne({ userId: userId(req), localDeckId: req.params.localDeckId });
    if (!link) return res.status(404).json({ success: false, message: 'Import link not found' });
    return ok(res, serializeImportLink(link));
});

router.get('/imports/by-public/:publicDeckId', authMiddleware, async (req, res) => {
    const link = await VocabImportLink.findOne({ userId: userId(req), publicDeckId: req.params.publicDeckId });
    if (!link) return res.status(404).json({ success: false, message: 'Import link not found' });
    return ok(res, serializeImportLink(link));
});

router.patch('/imports/:id', authMiddleware, async (req, res) => {
    const updates = {};
    if (req.body.imported_version !== undefined) updates.importedVersion = req.body.imported_version;
    if (req.body.last_synced_at !== undefined) updates.lastSyncedAt = req.body.last_synced_at;
    if (req.body.auto_sync !== undefined) updates.autoSync = req.body.auto_sync;
    const link = await VocabImportLink.findOneAndUpdate({ _id: req.params.id, userId: userId(req) }, updates, { new: true });
    if (!link) return res.status(404).json({ success: false, message: 'Import link not found' });
    return ok(res, serializeImportLink(link));
});

router.delete('/imports/:id', authMiddleware, async (req, res) => {
    await VocabImportLink.deleteOne({ _id: req.params.id, userId: userId(req) });
    return ok(res, null);
});

router.get('/profile', authMiddleware, async (req, res) => {
    const profile = await VocabProfile.findOne({ userId: userId(req) });
    return ok(res, serializeProfile(profile, req.user));
});

router.put('/profile', authMiddleware, async (req, res) => {
    const profile = await VocabProfile.findOneAndUpdate({ userId: userId(req) }, {
        nickname: req.body.nickname || null,
        gender: req.body.gender || 'preferNotToSay',
        avatarIndex: req.body.avatar_index || 0,
        avatarUrl: req.body.avatar_url || null,
        bio: req.body.bio || null,
    }, { new: true, upsert: true, setDefaultsOnInsert: true });
    return ok(res, serializeProfile(profile, req.user));
});

router.get('/profiles/check-nickname', authMiddleware, async (req, res) => {
    const nickname = String(req.query.nickname || '').trim();
    if (!nickname) return res.status(400).json({ success: false, message: 'nickname is required' });
    const profile = await VocabProfile.findOne({ nickname });
    if (!profile) return res.status(404).json({ success: false, message: 'Nickname is available' });
    return ok(res, serializeProfile(profile));
});

router.get('/profiles/:id', async (req, res) => {
    const profile = await VocabProfile.findOne({ userId: req.params.id });
    if (profile) return ok(res, serializeProfile(profile));
    const user = await User.findById(req.params.id).select('name avatar bio updatedAt');
    if (!user) return res.status(404).json({ success: false, message: 'Profile not found' });
    return ok(res, serializeProfile(null, user));
});

router.get('/sync/notifications', authMiddleware, async (_req, res) => ok(res, []));
router.patch('/sync/notifications/:id/read', authMiddleware, async (_req, res) => ok(res, null));
router.post('/sync/notifications/read-all', authMiddleware, async (_req, res) => ok(res, null));

router.post('/feedback', authMiddleware, async (req, res) => {
    const item = await VocabFeedback.create({
        userId: userId(req),
        category: req.body.category,
        message: req.body.message,
        email: req.body.email || null,
        appVersion: req.body.app_version || null,
        platform: req.body.platform || null,
    });
    return ok(res, serializeFeedback(item), 'Feedback submitted');
});

router.get('/feedback', authMiddleware, async (req, res) => {
    if (req.user.role !== 'admin' && req.user.role !== 'mod') {
        return res.status(403).json({ success: false, message: 'Admin or moderator only' });
    }
    const items = await VocabFeedback.find({})
        .sort({ createdAt: -1 })
        .limit(Math.min(Number(req.query.limit) || 50, 200));
    return ok(res, items.map(serializeFeedback));
});

router.get('/feedback/count', authMiddleware, async (req, res) => {
    if (req.user.role !== 'admin' && req.user.role !== 'mod') {
        return res.status(403).json({ success: false, message: 'Admin or moderator only' });
    }
    const since = req.query.since ? new Date(req.query.since) : new Date(0);
    const count = await VocabFeedback.countDocuments({ createdAt: { $gt: since } });
    return ok(res, { count });
});

/**
 * @route   POST /api/vocab/spend
 * @desc    Deduct credits for VocabFlip actions
 * @access  Private
 */
router.post('/spend', authMiddleware, async (req, res) => {
    try {
        const { amount, reason } = req.body;

        if (!amount || typeof amount !== 'number' || amount <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Số xu không hợp lệ'
            });
        }

        const user = await User.findById(userId(req));
        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'Không tìm thấy người dùng'
            });
        }

        if (user.balance < amount) {
            return res.status(400).json({
                success: false,
                message: 'Không đủ số dư để thực hiện thao tác này'
            });
        }

        user.balance -= amount;
        await user.save();

        await Transaction.create({
            userId: user._id,
            type: 'spend',
            serviceType: 'vocab',
            amount,
            status: 'completed',
            notes: reason || 'VocabFlip action',
            createdAt: new Date()
        });

        return ok(res, { remainingBalance: user.balance }, 'Đã trừ xu thành công');
    } catch (error) {
        console.error('Vocab spend error:', error);
        return res.status(500).json({
            success: false,
            message: 'Lỗi server khi trừ xu VocabFlip'
        });
    }
});

/**
 * =========================================================================
 * VocabFlip Private Storage & CRUD Routes (Web client integration)
 * =========================================================================
 */

router.get('/my-decks', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const now = new Date();
        const counts = await VocabPrivateFlashcard.aggregate([
            { $match: { userId: new mongoose.Types.ObjectId(uId.toString()) } },
            {
                $group: {
                    _id: "$deckId",
                    total: { $sum: 1 },
                    newCount: {
                        $sum: { $cond: [{ $eq: ["$repetitions", 0] }, 1, 0] }
                    },
                    learningCount: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $gt: ["$repetitions", 0] },
                                        { $lt: ["$repetitions", 3] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    reviewCount: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $gte: ["$repetitions", 3] },
                                        {
                                            $or: [
                                                { $eq: ["$nextReviewDate", null] },
                                                { $lte: ["$nextReviewDate", now] }
                                            ]
                                        }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    }
                }
            }
        ]);

        const countsMap = {};
        counts.forEach(c => {
            countsMap[c._id] = {
                total: c.total || 0,
                newCount: c.newCount || 0,
                learning: c.learningCount || 0,
                review: c.reviewCount || 0
            };
        });

        const decks = await VocabPrivateDeck.find({ userId: uId }).sort({ createdAt: 1 });
        const serialized = decks.map(d => {
            const c = countsMap[d.deckId] || { total: 0, newCount: 0, learning: 0, review: 0 };
            return serializePrivateDeck({
                ...d.toObject(),
                cardCount: c.total,
                newCount: c.newCount,
                learningCount: c.learning,
                reviewCount: c.review
            });
        });

        return ok(res, serialized);
    } catch (error) {
        console.error('Get private decks error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load decks' });
    }
});

router.get('/my-decks/cards/search', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const { q, limit = 50 } = req.query;
        if (!q) {
            return res.status(400).json({ success: false, message: 'Search query q is required' });
        }

        const regex = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const cards = await VocabPrivateFlashcard.find({
            userId: uId,
            $or: [
                { front: regex },
                { back: regex },
                { example: regex },
                { notes: regex },
                { tags: regex }
            ]
        }).limit(Math.min(Number(limit) || 50, 100));

        return ok(res, cards.map(serializePrivateFlashcard));
    } catch (error) {
        console.error('Search private cards error:', error);
        return res.status(500).json({ success: false, message: 'Cannot search cards' });
    }
});

router.get('/my-decks/cards/:cardId', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const card = await VocabPrivateFlashcard.findOne({ cardId: req.params.cardId, userId: uId });
        if (!card) {
            return res.status(404).json({ success: false, message: 'Card not found' });
        }
        return ok(res, serializePrivateFlashcard(card));
    } catch (error) {
        console.error('Get private card error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load card' });
    }
});

router.get('/my-decks/:deckId', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const deckId = req.params.deckId.toUpperCase();
        const deck = await VocabPrivateDeck.findOne({ deckId, userId: uId });
        if (!deck) {
            return res.status(404).json({ success: false, message: 'Deck not found' });
        }

        const now = new Date();
        const counts = await VocabPrivateFlashcard.aggregate([
            { $match: { deckId, userId: new mongoose.Types.ObjectId(uId.toString()) } },
            {
                $group: {
                    _id: "$deckId",
                    total: { $sum: 1 },
                    newCount: {
                        $sum: { $cond: [{ $eq: ["$repetitions", 0] }, 1, 0] }
                    },
                    learningCount: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $gt: ["$repetitions", 0] },
                                        { $lt: ["$repetitions", 3] }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    },
                    reviewCount: {
                        $sum: {
                            $cond: [
                                {
                                    $and: [
                                        { $gte: ["$repetitions", 3] },
                                        {
                                            $or: [
                                                { $eq: ["$nextReviewDate", null] },
                                                { $lte: ["$nextReviewDate", now] }
                                            ]
                                        }
                                    ]
                                },
                                1,
                                0
                            ]
                        }
                    }
                }
            }
        ]);

        const c = counts[0] || { total: 0, newCount: 0, learningCount: 0, reviewCount: 0 };
        const serialized = serializePrivateDeck({
            ...deck.toObject(),
            cardCount: c.total,
            newCount: c.newCount,
            learningCount: c.learningCount,
            reviewCount: c.reviewCount
        });

        return ok(res, serialized);
    } catch (error) {
        console.error('Get private deck error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load deck' });
    }
});

router.post('/my-decks', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const body = req.body || {};
        const deckId = String(body.id || new mongoose.Types.ObjectId().toString()).toUpperCase();
        
        const existing = await VocabPrivateDeck.findOne({ deckId, userId: uId });
        if (existing) {
            return res.status(409).json({ success: false, message: 'Deck ID already exists for this user' });
        }

        const deck = await VocabPrivateDeck.create({
            deckId,
            userId: uId,
            name: body.name,
            description: body.description || null,
            sourceLanguage: body.source_language || 'en',
            targetLanguage: body.target_language || 'vi',
            linkedPublicDeckId: body.linked_public_deck_id || null,
            linkedVersion: body.linked_version || null,
            isPublished: Boolean(body.is_published),
            publishedDeckId: body.published_deck_id || null,
            wasImported: Boolean(body.was_imported),
            showBackFirst: Boolean(body.show_back_first),
            frontFields: body.front_fields || null,
            backFields: body.back_fields || null,
            imageDisplayMode: body.image_display_mode || 'both',
            imagePath: body.image_path || null,
            autoPlayTtsOnFlip: body.auto_play_tts_on_flip !== false,
            category: body.category || null,
            tags: Array.isArray(body.tags) ? body.tags : (body.tags ? body.tags.split(',') : []),
        });

        return ok(res, serializePrivateDeck(deck), 'Deck created');
    } catch (error) {
        console.error('Create private deck error:', error);
        return res.status(500).json({ success: false, message: 'Cannot create deck' });
    }
});

router.put('/my-decks/:deckId', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const deckId = req.params.deckId.toUpperCase();
        const deck = await VocabPrivateDeck.findOne({ deckId, userId: uId });
        if (!deck) {
            return res.status(404).json({ success: false, message: 'Deck not found' });
        }

        const body = req.body || {};
        if (body.name !== undefined) deck.name = body.name;
        if (body.description !== undefined) deck.description = body.description;
        if (body.source_language !== undefined) deck.sourceLanguage = body.source_language;
        if (body.target_language !== undefined) deck.targetLanguage = body.target_language;
        if (body.linked_public_deck_id !== undefined) deck.linkedPublicDeckId = body.linked_public_deck_id;
        if (body.linked_version !== undefined) deck.linkedVersion = body.linked_version;
        if (body.is_published !== undefined) deck.isPublished = Boolean(body.is_published);
        if (body.published_deck_id !== undefined) deck.publishedDeckId = body.published_deck_id;
        if (body.was_imported !== undefined) deck.wasImported = Boolean(body.was_imported);
        if (body.show_back_first !== undefined) deck.showBackFirst = Boolean(body.show_back_first);
        if (body.front_fields !== undefined) deck.frontFields = body.front_fields;
        if (body.back_fields !== undefined) deck.backFields = body.back_fields;
        if (body.image_display_mode !== undefined) deck.imageDisplayMode = body.image_display_mode;
        if (body.image_path !== undefined) deck.imagePath = body.image_path;
        if (body.auto_play_tts_on_flip !== undefined) deck.autoPlayTtsOnFlip = Boolean(body.auto_play_tts_on_flip);
        if (body.category !== undefined) deck.category = body.category;
        if (body.tags !== undefined) {
            deck.tags = Array.isArray(body.tags) ? body.tags : (body.tags ? body.tags.split(',') : []);
        }

        await deck.save();
        return ok(res, serializePrivateDeck(deck), 'Deck updated');
    } catch (error) {
        console.error('Update private deck error:', error);
        return res.status(500).json({ success: false, message: 'Cannot update deck' });
    }
});

router.delete('/my-decks/:deckId', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const deckId = req.params.deckId.toUpperCase();
        const deck = await VocabPrivateDeck.findOne({ deckId, userId: uId });
        if (!deck) {
            return res.status(404).json({ success: false, message: 'Deck not found' });
        }

        await VocabPrivateFlashcard.deleteMany({ deckId, userId: uId });
        await VocabPrivateDeck.deleteOne({ _id: deck._id });

        return ok(res, null, 'Deck deleted');
    } catch (error) {
        console.error('Delete private deck error:', error);
        return res.status(500).json({ success: false, message: 'Cannot delete deck' });
    }
});

router.get('/my-decks/:deckId/cards', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const deckId = req.params.deckId.toUpperCase();
        const deck = await VocabPrivateDeck.findOne({ deckId, userId: uId });
        if (!deck) {
            return res.status(404).json({ success: false, message: 'Deck not found' });
        }

        const cards = await VocabPrivateFlashcard.find({ deckId, userId: uId }).sort({ createdAt: 1 });
        return ok(res, cards.map(serializePrivateFlashcard));
    } catch (error) {
        console.error('Get private cards error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load cards' });
    }
});

router.get('/my-decks/:deckId/due-cards', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const deckId = req.params.deckId.toUpperCase();
        const deck = await VocabPrivateDeck.findOne({ deckId, userId: uId });
        if (!deck) {
            return res.status(404).json({ success: false, message: 'Deck not found' });
        }

        const now = new Date();
        const cards = await VocabPrivateFlashcard.find({
            deckId,
            userId: uId,
            $or: [
                { repetitions: 0 },
                { repetitions: { $gt: 0, $lt: 3 } },
                { 
                    repetitions: { $gte: 3 },
                    $or: [
                        { nextReviewDate: null },
                        { nextReviewDate: { $lte: now } }
                    ]
                }
            ]
        });

        return ok(res, cards.map(serializePrivateFlashcard));
    } catch (error) {
        console.error('Get private due cards error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load due cards' });
    }
});

router.post('/my-decks/:deckId/cards', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const deckId = req.params.deckId.toUpperCase();
        const deck = await VocabPrivateDeck.findOne({ deckId, userId: uId });
        if (!deck) {
            return res.status(404).json({ success: false, message: 'Deck not found' });
        }

        const body = req.body || {};
        const cardId = String(body.id || new mongoose.Types.ObjectId().toString());

        const existing = await VocabPrivateFlashcard.findOne({ cardId, userId: uId });
        if (existing) {
            return res.status(409).json({ success: false, message: 'Card ID already exists for this user' });
        }

        const card = await VocabPrivateFlashcard.create({
            ...privateFsrsFields(body),
            cardId,
            deckId,
            userId: uId,
            sourceCardId: typeof body.source_card_id === 'string' && body.source_card_id.trim()
                ? body.source_card_id.trim()
                : null,
            front: body.front,
            frontPhonetic: body.front_phonetic || null,
            back: body.back,
            example: body.example || null,
            notes: body.notes || null,
            imageUrl: body.image_url || null,
            frontImageUrl: body.front_image_url || null,
            backImageUrl: body.back_image_url || null,
            shareImage: body.share_image !== false,
            tags: Array.isArray(body.tags) ? body.tags : (body.tags ? body.tags.split(',') : []),
            easinessFactor: body.easiness_factor !== undefined ? Number(body.easiness_factor) : 2.5,
            interval: body.interval !== undefined ? Number(body.interval) : 0,
            repetitions: body.repetitions !== undefined ? Number(body.repetitions) : 0,
            nextReviewDate: body.next_review_date ? new Date(body.next_review_date) : null,
            lastReviewDate: body.last_review_date ? new Date(body.last_review_date) : null,
        });

        return ok(res, serializePrivateFlashcard(card), 'Card created');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Create private card error:', error);
        return res.status(500).json({ success: false, message: 'Cannot create card' });
    }
});

router.post('/my-decks/:deckId/cards/batch', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const deckId = req.params.deckId.toUpperCase();
        const deck = await VocabPrivateDeck.findOne({ deckId, userId: uId });
        if (!deck) {
            return res.status(404).json({ success: false, message: 'Deck not found' });
        }

        const cardsData = req.body || [];
        if (!Array.isArray(cardsData)) {
            return res.status(400).json({ success: false, message: 'Body must be an array of flashcards' });
        }

        const preparedCards = cardsData.map(c => {
            const cardId = String(c.id || new mongoose.Types.ObjectId().toString());
            return {
                ...privateFsrsFields(c),
                cardId,
                deckId,
                userId: uId,
                ...(c.source_card_id !== undefined ? {
                    sourceCardId: typeof c.source_card_id === 'string' && c.source_card_id.trim()
                        ? c.source_card_id.trim()
                        : null,
                } : {}),
                front: c.front,
                frontPhonetic: c.front_phonetic || null,
                back: c.back,
                example: c.example || null,
                notes: c.notes || null,
                imageUrl: c.image_url || null,
                frontImageUrl: c.front_image_url || null,
                backImageUrl: c.back_image_url || null,
                shareImage: c.share_image !== false,
                tags: Array.isArray(c.tags) ? c.tags : (c.tags ? c.tags.split(',') : []),
                easinessFactor: c.easiness_factor !== undefined ? Number(c.easiness_factor) : 2.5,
                interval: c.interval !== undefined ? Number(c.interval) : 0,
                repetitions: c.repetitions !== undefined ? Number(c.repetitions) : 0,
                nextReviewDate: c.next_review_date ? new Date(c.next_review_date) : null,
                lastReviewDate: c.last_review_date ? new Date(c.last_review_date) : null,
            };
        });

        const ops = preparedCards.map(c => ({
            updateOne: {
                filter: { cardId: c.cardId, userId: uId },
                update: { $set: c },
                upsert: true
            }
        }));

        await VocabPrivateFlashcard.bulkWrite(ops);

        const updatedCards = await VocabPrivateFlashcard.find({
            cardId: { $in: preparedCards.map(c => c.cardId) },
            userId: uId
        });

        return ok(res, updatedCards.map(serializePrivateFlashcard), 'Batch cards synchronized');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Batch sync private cards error:', error);
        return res.status(500).json({ success: false, message: 'Cannot sync flashcards' });
    }
});

router.put('/my-decks/:deckId/cards/:cardId', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const card = await VocabPrivateFlashcard.findOne({ cardId: req.params.cardId, userId: uId });
        if (!card) {
            return res.status(404).json({ success: false, message: 'Card not found' });
        }

        const body = req.body || {};
        Object.assign(card, privateFsrsFields(body));
        if (body.source_card_id !== undefined) {
            card.sourceCardId = typeof body.source_card_id === 'string' && body.source_card_id.trim()
                ? body.source_card_id.trim()
                : null;
        }
        if (body.front !== undefined) card.front = body.front;
        if (body.front_phonetic !== undefined) card.frontPhonetic = body.front_phonetic;
        if (body.back !== undefined) card.back = body.back;
        if (body.example !== undefined) card.example = body.example;
        if (body.notes !== undefined) card.notes = body.notes;
        if (body.image_url !== undefined) card.imageUrl = body.image_url;
        if (body.front_image_url !== undefined) card.frontImageUrl = body.front_image_url;
        if (body.back_image_url !== undefined) card.backImageUrl = body.back_image_url;
        if (body.share_image !== undefined) card.shareImage = Boolean(body.share_image);
        if (body.tags !== undefined) {
            card.tags = Array.isArray(body.tags) ? body.tags : (body.tags ? body.tags.split(',') : []);
        }
        
        if (body.easiness_factor !== undefined) card.easinessFactor = Number(body.easiness_factor);
        if (body.interval !== undefined) card.interval = Number(body.interval);
        if (body.repetitions !== undefined) card.repetitions = Number(body.repetitions);
        if (body.next_review_date !== undefined) card.nextReviewDate = body.next_review_date ? new Date(body.next_review_date) : null;
        if (body.last_review_date !== undefined) card.lastReviewDate = body.last_review_date ? new Date(body.last_review_date) : null;

        await card.save();
        return ok(res, serializePrivateFlashcard(card), 'Card updated');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Update private card error:', error);
        return res.status(500).json({ success: false, message: 'Cannot update card' });
    }
});

// ==========================================
// CHINESE DICTIONARY
// ==========================================

router.get('/dictionary/chinese/search', async (req, res) => {
    try {
        const query = req.query.query;
        const limit = parseInt(req.query.limit) || 20;

        if (!query) {
            return res.status(400).json({ success: false, message: 'Missing query parameter' });
        }

        // Exact match first
        let results = await VocabChineseDictionary.find({ word: query }).limit(limit).lean();

        if (results.length === 0) {
            // Prefix match
            results = await VocabChineseDictionary.find({ word: { $regex: '^' + query } }).limit(limit).lean();
        }

        if (results.length === 0) {
            // Contains match
            results = await VocabChineseDictionary.find({ word: { $regex: query } }).limit(limit).lean();
        }

        return ok(res, results);
    } catch (error) {
        console.error('Dictionary search error:', error);
        return res.status(500).json({ success: false, message: 'Dictionary search failed' });
    }
});

router.get('/dictionary/chinese/lookup', async (req, res) => {
    try {
        const word = req.query.word;

        if (!word) {
            return res.status(400).json({ success: false, message: 'Missing word parameter' });
        }

        const result = await VocabChineseDictionary.findOne({ word: word }).lean();
        return ok(res, result);
    } catch (error) {
        console.error('Dictionary lookup error:', error);
        return res.status(500).json({ success: false, message: 'Dictionary lookup failed' });
    }
});

router.get('/dictionary/chinese/pinyin', async (req, res) => {
    try {
        const pinyin = req.query.pinyin;
        const limit = parseInt(req.query.limit) || 20;

        if (!pinyin) {
            return res.status(400).json({ success: false, message: 'Missing pinyin parameter' });
        }

        const results = await VocabChineseDictionary.find({ pinyin: { $regex: pinyin, $options: 'i' } }).limit(limit).lean();
        return ok(res, results);
    } catch (error) {
        console.error('Dictionary pinyin error:', error);
        return res.status(500).json({ success: false, message: 'Dictionary pinyin search failed' });
    }
});

router.delete('/my-decks/:deckId/cards/:cardId', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const card = await VocabPrivateFlashcard.findOne({ cardId: req.params.cardId, userId: uId });
        if (!card) {
            return res.status(404).json({ success: false, message: 'Card not found' });
        }

        await VocabPrivateFlashcard.deleteOne({ _id: card._id });
        return ok(res, null, 'Card deleted');
    } catch (error) {
        console.error('Delete private card error:', error);
        return res.status(500).json({ success: false, message: 'Cannot delete card' });
    }
});

router.post('/dictionary/proxy', authMiddleware, async (req, res) => {
    try {
        const { url, method, headers, data } = req.body;

        if (!url) {
            return res.status(400).json({ success: false, message: 'URL is required' });
        }

        // Whitelist validation to prevent SSRF
        const allowedHosts = [
            'dict.laban.vn',
            'mazii.net',
            'jisho.org',
            'api.dictionaryapi.dev'
        ];

        let parsedUrl;
        try {
            parsedUrl = new URL(url);
        } catch (e) {
            return res.status(400).json({ success: false, message: 'Invalid URL' });
        }

        if (!allowedHosts.includes(parsedUrl.host)) {
            return res.status(403).json({ success: false, message: 'Forbidden: Host not allowed' });
        }

        // Generate cache key based on URL, method, and request data
        const cacheKey = crypto.createHash('sha256').update(JSON.stringify({ url, method, data })).digest('hex');

        // Check cache first
        const cached = await VocabDictionaryCache.findOne({ key: cacheKey });
        if (cached) {
            if (cached.contentType) {
                res.setHeader('Content-Type', cached.contentType);
            }
            return res.status(cached.statusCode).send(cached.responseBody);
        }

        // Clean headers to forward, excluding host/origin/cookie/auth
        const cleanHeaders = {};
        if (headers) {
            for (const [key, value] of Object.entries(headers)) {
                const lowerKey = key.toLowerCase();
                if (
                    lowerKey !== 'host' &&
                    lowerKey !== 'origin' &&
                    lowerKey !== 'referer' &&
                    lowerKey !== 'cookie' &&
                    lowerKey !== 'authorization'
                ) {
                    cleanHeaders[key] = value;
                }
            }
        }

        // Ensure user-agent is set
        if (!cleanHeaders['user-agent'] && !cleanHeaders['User-Agent']) {
            cleanHeaders['User-Agent'] = 'VocabFlip/1.0';
        }

        const fetchOptions = {
            method: method || 'GET',
            headers: cleanHeaders,
        };

        if (data && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
            fetchOptions.body = typeof data === 'object' ? JSON.stringify(data) : data;
        }

        const response = await fetch(url, fetchOptions);
        const responseData = await response.text();
        const contentType = response.headers.get('content-type');

        // Only cache successful or non-server-error responses (2xx/3xx/404)
        if (response.status < 500) {
            try {
                await VocabDictionaryCache.create({
                    key: cacheKey,
                    responseBody: responseData,
                    contentType,
                    statusCode: response.status,
                });
            } catch (cacheError) {
                console.error('Failed to write to dictionary cache:', cacheError);
            }
        }

        if (contentType) {
            res.setHeader('Content-Type', contentType);
        }

        return res.status(response.status).send(responseData);

    } catch (error) {
        console.error('Dictionary proxy error:', error);
        return res.status(500).json({ success: false, message: 'Proxy request failed' });
    }
});

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;
const REVIEW_RATINGS = VocabReviewLog.schema.path('rating').options.enum.filter(v => v !== null);
const REVIEW_STATES = VocabReviewLog.schema.path('stateBefore').options.enum.filter(v => v !== null);
const DAY_MS = 24 * 60 * 60 * 1000;

function serializeSession(session) {
    const s = session.toObject ? session.toObject() : session;
    return {
        id: s.sessionId,
        deck_id: s.deckId,
        started_at: toDate(s.startedAt),
        ended_at: toDate(s.endedAt),
        cards_studied: s.cardsStudied ?? 0,
        cards_correct: s.cardsCorrect ?? 0,
        cards_incorrect: s.cardsIncorrect ?? 0,
    };
}

function serializeReviewLog(log) {
    const l = log.toObject ? log.toObject() : log;
    return {
        id: l.logId,
        flashcard_id: l.flashcardId,
        session_id: l.sessionId,
        quality: l.quality,
        reviewed_at: toDate(l.reviewedAt),
        response_time_ms: l.responseTimeMs ?? 0,
        interval_before: l.intervalBefore ?? 0,
        interval_after: l.intervalAfter ?? 0,
        rating: l.rating ?? null,
        elapsed_days: l.elapsedDays ?? null,
        state_before: l.stateBefore ?? null,
    };
}

function requireObjectBody(req) {
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body)) {
        throw new TypeError('Invalid request body');
    }
    return body;
}

function requireIdString(value, field, maxLen = 128) {
    if (typeof value !== 'string' || value.length > maxLen) {
        throw new TypeError(`Invalid ${field}`);
    }
    const trimmed = value.trim();
    if (!trimmed) throw new TypeError(`Invalid ${field}`);
    return trimmed;
}

function parseIsoDate(value, field) {
    if (typeof value !== 'string') throw new TypeError(`Invalid ${field}`);
    const trimmed = value.trim();
    const match = ISO_DATE_RE.exec(trimmed);
    if (!match) throw new TypeError(`Invalid ${field}`);
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
        throw new TypeError(`Invalid ${field}`);
    }
    const date = new Date(trimmed);
    if (Number.isNaN(date.getTime())) throw new TypeError(`Invalid ${field}`);
    return date;
}

function parseNonNegInt(value, field, { defaultValue = 0, nullable = false, max = Infinity } = {}) {
    if (value === undefined) return defaultValue;
    if (value === null && nullable) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
        throw new TypeError(`Invalid ${field}`);
    }
    return value;
}

function parseOptionalEnum(value, field, allowed) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || !allowed.includes(value)) {
        throw new TypeError(`Invalid ${field}`);
    }
    return value;
}

// ==========================================
// STUDY ANALYTICS (Sessions, Review Logs, Heatmap)
// ==========================================

router.post('/study-sessions', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const body = requireObjectBody(req);
        const sessionId = requireIdString(body.id, 'id');
        const deckId = requireIdString(body.deck_id, 'deck_id');
        const startedAt = parseIsoDate(body.started_at, 'started_at');
        const endedAt = body.ended_at === undefined || body.ended_at === null
            ? null
            : parseIsoDate(body.ended_at, 'ended_at');
        const cardsStudied = parseNonNegInt(body.cards_studied, 'cards_studied');
        const cardsCorrect = parseNonNegInt(body.cards_correct, 'cards_correct');
        const cardsIncorrect = parseNonNegInt(body.cards_incorrect, 'cards_incorrect');

        const doc = await VocabStudySession.findOneAndUpdate(
            { userId: uId, sessionId },
            {
                $set: {
                    sessionId,
                    userId: uId,
                    deckId,
                    startedAt,
                    endedAt,
                    cardsStudied,
                    cardsCorrect,
                    cardsIncorrect,
                },
            },
            { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
        );

        return ok(res, serializeSession(doc), 'Study session saved');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Save study session error:', error);
        return res.status(500).json({ success: false, message: 'Cannot save study session' });
    }
});

router.put('/study-sessions/:sessionId', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const sessionId = requireIdString(req.params?.sessionId, 'sessionId');
        const body = requireObjectBody(req);

        const updates = {};
        if (body.deck_id !== undefined) updates.deckId = requireIdString(body.deck_id, 'deck_id');
        if (body.started_at !== undefined) updates.startedAt = parseIsoDate(body.started_at, 'started_at');
        if (body.ended_at !== undefined) {
            updates.endedAt = body.ended_at === null ? null : parseIsoDate(body.ended_at, 'ended_at');
        }
        if (body.cards_studied !== undefined) updates.cardsStudied = parseNonNegInt(body.cards_studied, 'cards_studied');
        if (body.cards_correct !== undefined) updates.cardsCorrect = parseNonNegInt(body.cards_correct, 'cards_correct');
        if (body.cards_incorrect !== undefined) updates.cardsIncorrect = parseNonNegInt(body.cards_incorrect, 'cards_incorrect');

        const updateDoc = Object.keys(updates).length > 0 ? { $set: updates } : {};
        const doc = await VocabStudySession.findOneAndUpdate(
            { userId: uId, sessionId },
            updateDoc,
            { new: true, runValidators: true }
        );

        if (!doc) {
            return res.status(404).json({ success: false, message: 'Study session not found' });
        }

        return ok(res, serializeSession(doc), 'Study session updated');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Update study session error:', error);
        return res.status(500).json({ success: false, message: 'Cannot update study session' });
    }
});

router.get('/study-sessions', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const query = req.query || {};
        const since = query.since !== undefined
            ? parseIsoDate(query.since, 'since')
            : new Date(Date.now() - 90 * DAY_MS);

        const docs = await VocabStudySession.find({
            userId: uId,
            startedAt: { $gte: since },
        })
            .sort({ startedAt: 1 })
            .limit(2000);

        return ok(res, docs.map(serializeSession), 'Study sessions fetched');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Get study sessions error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load study sessions' });
    }
});

router.post('/review-logs', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const body = requireObjectBody(req);
        const logId = requireIdString(body.id, 'id');
        const flashcardId = requireIdString(body.flashcard_id, 'flashcard_id');
        const sessionId = requireIdString(body.session_id, 'session_id');
        if (typeof body.quality !== 'number' || !Number.isInteger(body.quality) || body.quality < 0 || body.quality > 5) {
            throw new TypeError('Invalid quality');
        }
        const reviewedAt = parseIsoDate(body.reviewed_at, 'reviewed_at');
        const responseTimeMs = parseNonNegInt(body.response_time_ms, 'response_time_ms');
        const intervalBefore = parseNonNegInt(body.interval_before, 'interval_before');
        const intervalAfter = parseNonNegInt(body.interval_after, 'interval_after');
        const rating = parseOptionalEnum(body.rating, 'rating', REVIEW_RATINGS);
        const elapsedDays = parseNonNegInt(body.elapsed_days, 'elapsed_days', { defaultValue: null, nullable: true });
        const stateBefore = parseOptionalEnum(body.state_before, 'state_before', REVIEW_STATES);

        const doc = await VocabReviewLog.findOneAndUpdate(
            { userId: uId, logId },
            {
                $set: {
                    logId,
                    userId: uId,
                    flashcardId,
                    sessionId,
                    quality: body.quality,
                    reviewedAt,
                    responseTimeMs,
                    intervalBefore,
                    intervalAfter,
                    rating,
                    elapsedDays,
                    stateBefore,
                },
            },
            { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
        );

        return ok(res, serializeReviewLog(doc), 'Review log saved');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Save review log error:', error);
        return res.status(500).json({ success: false, message: 'Cannot save review log' });
    }
});

router.get('/review-logs', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const query = req.query || {};
        const since = query.since !== undefined ? parseIsoDate(query.since, 'since') : null;

        const filter = { userId: uId };
        if (since) filter.reviewedAt = { $gte: since };

        const docs = await VocabReviewLog.find(filter)
            .sort({ reviewedAt: 1 })
            .limit(5000);

        return ok(res, docs.map(serializeReviewLog), 'Review logs fetched');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Get review logs error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load review logs' });
    }
});

router.get('/analytics/heatmap', authMiddleware, async (req, res) => {
    try {
        const uId = userId(req);
        const query = req.query || {};
        const since = query.since !== undefined
            ? parseIsoDate(query.since, 'since')
            : new Date(Date.now() - 365 * DAY_MS);
        const minSince = new Date(Date.now() - 400 * DAY_MS);
        const boundedSince = since < minSince ? minSince : since;

        let tzOffsetMinutes = 0;
        if (query.tz_offset_minutes !== undefined) {
            if (typeof query.tz_offset_minutes !== 'string' || !/^-?\d+$/.test(query.tz_offset_minutes.trim())) {
                throw new TypeError('Invalid tz_offset_minutes');
            }
            const parsedOffset = Number(query.tz_offset_minutes.trim());
            if (!Number.isInteger(parsedOffset) || parsedOffset < -840 || parsedOffset > 840) {
                throw new TypeError('Invalid tz_offset_minutes');
            }
            tzOffsetMinutes = parsedOffset;
        }

        const sessions = await VocabStudySession.find({
            userId: uId,
            startedAt: { $gte: boundedSince },
        })
            .select('startedAt cardsStudied')
            .sort({ startedAt: -1 })
            .limit(10000)
            .lean();

        const heatmap = {};
        for (const session of sessions) {
            const date = session.startedAt instanceof Date
                ? session.startedAt
                : new Date(session.startedAt);
            if (Number.isNaN(date.getTime())) continue;
            const shifted = new Date(date.getTime() + tzOffsetMinutes * 60000);
            const key = shifted.toISOString().slice(0, 10);
            heatmap[key] = (heatmap[key] || 0) + (Number(session.cardsStudied) || 0);
        }

        return ok(res, heatmap, 'Heatmap fetched');
    } catch (error) {
        if (error instanceof TypeError && error.message.startsWith('Invalid ')) {
            return res.status(400).json({ success: false, message: error.message });
        }
        console.error('Get study heatmap error:', error);
        return res.status(500).json({ success: false, message: 'Cannot load study heatmap' });
    }
});

export default router;
