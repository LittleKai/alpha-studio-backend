import test from 'node:test';
import assert from 'node:assert/strict';
import router from '../server/routes/vocab.js';
import { authMiddleware } from '../server/middleware/auth.js';
import { VocabStudySession, VocabReviewLog } from '../server/models/Vocab.js';
import { REQUIRED_INDEXES } from '../server/migrations/m0/indexPlan.js';

const userId = '507f1f77bcf86cd799439011';

function findRoute(method, path) {
    const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
    assert.ok(layer, `Route ${method.toUpperCase()} ${path} must exist`);
    return layer.route;
}

async function request(method, path, { body, params = {}, query = {}, user = { _id: userId } } = {}) {
    const route = findRoute(method, path);
    let status = 200;
    let response;
    const res = {
        status(code) { status = code; return this; },
        json(value) { response = value; return this; },
    };
    await route.stack.at(-1).handle({ user, params, query, body }, res);
    return { status, body: response };
}

test('all study analytics routes require authMiddleware', () => {
    const expected = [
        ['post', '/study-sessions'],
        ['put', '/study-sessions/:sessionId'],
        ['get', '/study-sessions'],
        ['post', '/review-logs'],
        ['get', '/review-logs'],
        ['get', '/analytics/heatmap'],
    ];
    for (const [method, path] of expected) {
        const route = findRoute(method, path);
        assert.ok(
            route.stack.some(layer => layer.handle === authMiddleware),
            `${method.toUpperCase()} ${path} must use authMiddleware`
        );
    }
});

test('POST /study-sessions upserts owner-scoped session and validates inputs before mutation', async t => {
    const store = new Map();
    let lastFilter;
    let lastOptions;

    t.mock.method(VocabStudySession, 'findOneAndUpdate', async (filter, update, options) => {
        lastFilter = filter;
        lastOptions = options;
        const key = `${filter.userId}:${filter.sessionId}`;
        const doc = new VocabStudySession({ ...(store.get(key)?.toObject?.() || {}), ...update.$set });
        await doc.validate();
        store.set(key, doc);
        return doc;
    });

    const first = await request('post', '/study-sessions', {
        body: {
            id: 'sess-1',
            deck_id: 'deck-1',
            started_at: '2026-12-10T08:00:00.000Z',
        },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.success, true);
    assert.equal(first.body.message, 'Study session saved');
    assert.deepEqual(lastFilter, { userId, sessionId: 'sess-1' });
    assert.equal(lastOptions.upsert, true);
    assert.equal(lastOptions.new, true);
    assert.equal(lastOptions.runValidators, true);
    assert.deepEqual(first.body.data, {
        id: 'sess-1',
        deck_id: 'deck-1',
        started_at: '2026-12-10T08:00:00.000Z',
        ended_at: null,
        cards_studied: 0,
        cards_correct: 0,
        cards_incorrect: 0,
    });

    // Idempotent re-upsert updates the same record
    const second = await request('post', '/study-sessions', {
        body: {
            id: 'sess-1',
            deck_id: 'deck-1',
            started_at: '2026-12-10T08:00:00.000Z',
            ended_at: '2026-12-10T08:15:00.000Z',
            cards_studied: 12,
            cards_correct: 10,
            cards_incorrect: 2,
        },
    });
    assert.equal(second.status, 200);
    assert.equal(store.size, 1);
    assert.deepEqual(second.body.data, {
        id: 'sess-1',
        deck_id: 'deck-1',
        started_at: '2026-12-10T08:00:00.000Z',
        ended_at: '2026-12-10T08:15:00.000Z',
        cards_studied: 12,
        cards_correct: 10,
        cards_incorrect: 2,
    });
});

test('POST /study-sessions rejects invalid payloads with 400 before model mutation', async t => {
    t.mock.method(VocabStudySession, 'findOneAndUpdate', () => assert.fail('must not write'));

    const validBase = {
        id: 'sess-1',
        deck_id: 'deck-1',
        started_at: '2026-12-10T08:00:00.000Z',
    };
    const invalidPayloads = [
        { ...validBase, id: '' },
        { ...validBase, id: '   ' },
        { ...validBase, id: 'a'.repeat(129) },
        { ...validBase, deck_id: '' },
        { ...validBase, started_at: 'not-a-date' },
        { ...validBase, started_at: '2026-02-30T00:00:00Z' },
        { ...validBase, started_at: 1700000000000 },
        { ...validBase, ended_at: 'bad-date' },
        { ...validBase, cards_studied: -1 },
        { ...validBase, cards_correct: 1.5 },
        { ...validBase, cards_incorrect: null },
        { ...validBase, cards_studied: '5' },
    ];

    for (const body of invalidPayloads) {
        const res = await request('post', '/study-sessions', { body });
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.success, false);
    }
});

test('PUT /study-sessions/:sessionId updates owner-scoped session and returns 404 when missing', async t => {
    const existing = new VocabStudySession({
        sessionId: 'sess-2',
        userId,
        deckId: 'deck-1',
        startedAt: new Date('2026-12-11T09:00:00.000Z'),
        cardsStudied: 3,
        cardsCorrect: 2,
        cardsIncorrect: 1,
    });
    let capturedFilter;

    t.mock.method(VocabStudySession, 'findOneAndUpdate', async (filter, update) => {
        capturedFilter = filter;
        if (filter.sessionId !== existing.sessionId || String(filter.userId) !== String(existing.userId)) {
            return null;
        }
        if (update.$set) Object.assign(existing, update.$set);
        await existing.validate();
        return existing;
    });

    const updated = await request('put', '/study-sessions/:sessionId', {
        params: { sessionId: 'sess-2' },
        body: {
            ended_at: '2026-12-11T09:20:00.000Z',
            cards_studied: 15,
            cards_correct: 13,
            cards_incorrect: 2,
        },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.success, true);
    assert.equal(updated.body.message, 'Study session updated');
    assert.deepEqual(capturedFilter, { userId, sessionId: 'sess-2' });
    assert.deepEqual(updated.body.data, {
        id: 'sess-2',
        deck_id: 'deck-1',
        started_at: '2026-12-11T09:00:00.000Z',
        ended_at: '2026-12-11T09:20:00.000Z',
        cards_studied: 15,
        cards_correct: 13,
        cards_incorrect: 2,
    });

    const missing = await request('put', '/study-sessions/:sessionId', {
        params: { sessionId: 'missing-session' },
        body: { cards_studied: 5 },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.success, false);

    // Invalid payload rejected before DB update
    t.mock.method(VocabStudySession, 'findOneAndUpdate', () => assert.fail('must not write'));
    const bad = await request('put', '/study-sessions/:sessionId', {
        params: { sessionId: 'sess-2' },
        body: { cards_studied: -3 },
    });
    assert.equal(bad.status, 400);
});

test('POST /review-logs upserts valid logs (including FSRS fields) and rejects invalid payloads', async t => {
    let capturedFilter;
    t.mock.method(VocabReviewLog, 'findOneAndUpdate', async (filter, update) => {
        capturedFilter = filter;
        const doc = new VocabReviewLog(update.$set);
        await doc.validate();
        return doc;
    });

    const full = await request('post', '/review-logs', {
        body: {
            id: 'log-1',
            flashcard_id: 'card-1',
            session_id: 'sess-1',
            quality: 4,
            reviewed_at: '2026-12-12T10:00:00.000Z',
            response_time_ms: 1450,
            interval_before: 1,
            interval_after: 6,
            rating: 3,
            elapsed_days: 2,
            state_before: 1,
        },
    });
    assert.equal(full.status, 200);
    assert.equal(full.body.success, true);
    assert.equal(full.body.message, 'Review log saved');
    assert.deepEqual(capturedFilter, { userId, logId: 'log-1' });
    assert.deepEqual(full.body.data, {
        id: 'log-1',
        flashcard_id: 'card-1',
        session_id: 'sess-1',
        quality: 4,
        reviewed_at: '2026-12-12T10:00:00.000Z',
        response_time_ms: 1450,
        interval_before: 1,
        interval_after: 6,
        rating: 3,
        elapsed_days: 2,
        state_before: 1,
    });

    const minimal = await request('post', '/review-logs', {
        body: {
            id: 'log-2',
            flashcard_id: 'card-2',
            session_id: 'sess-1',
            quality: 0,
            reviewed_at: '2026-12-12T10:05:00.000Z',
            rating: null,
            elapsed_days: null,
            state_before: null,
        },
    });
    assert.equal(minimal.status, 200);
    assert.equal(minimal.body.data.response_time_ms, 0);
    assert.equal(minimal.body.data.interval_before, 0);
    assert.equal(minimal.body.data.interval_after, 0);
    assert.equal(minimal.body.data.rating, null);
    assert.equal(minimal.body.data.elapsed_days, null);
    assert.equal(minimal.body.data.state_before, null);

    // Invalid payloads rejected before mutation
    t.mock.method(VocabReviewLog, 'findOneAndUpdate', () => assert.fail('must not write'));
    const validBase = {
        id: 'log-bad',
        flashcard_id: 'card-1',
        session_id: 'sess-1',
        quality: 3,
        reviewed_at: '2026-12-12T10:00:00.000Z',
    };
    for (const bad of [
        { ...validBase, id: '' },
        { ...validBase, flashcard_id: '' },
        { ...validBase, session_id: '' },
        { ...validBase, quality: 9 },
        { ...validBase, quality: -1 },
        { ...validBase, quality: 2.5 },
        { ...validBase, quality: undefined },
        { ...validBase, reviewed_at: 'invalid' },
        { ...validBase, response_time_ms: -10 },
        { ...validBase, interval_before: -1 },
        { ...validBase, interval_after: 1.5 },
        { ...validBase, elapsed_days: -1 },
        { ...validBase, rating: 5 },
        { ...validBase, rating: 0 },
        { ...validBase, state_before: 3 },
        { ...validBase, state_before: -1 },
    ]) {
        const res = await request('post', '/review-logs', { body: bad });
        assert.equal(res.status, 400, JSON.stringify(bad));
        assert.equal(res.body.success, false);
    }
});

test('GET /study-sessions and GET /review-logs filter by owner and since, and reject invalid since', async t => {
    const sessionDocs = [
        new VocabStudySession({
            sessionId: 's1',
            userId,
            deckId: 'd1',
            startedAt: new Date('2026-12-01T08:00:00.000Z'),
            cardsStudied: 5,
            cardsCorrect: 4,
            cardsIncorrect: 1,
        }),
    ];
    let sessionQuery;
    let sessionSort;
    let sessionLimit;
    t.mock.method(VocabStudySession, 'find', (filter) => {
        sessionQuery = filter;
        return {
            sort(s) {
                sessionSort = s;
                return {
                    async limit(n) {
                        sessionLimit = n;
                        return sessionDocs;
                    },
                };
            },
        };
    });

    const sessionsRes = await request('get', '/study-sessions', {
        query: { since: '2026-12-01T00:00:00.000Z' },
    });
    assert.equal(sessionsRes.status, 200);
    assert.equal(sessionsRes.body.message, 'Study sessions fetched');
    assert.equal(sessionQuery.userId, userId);
    assert.equal(sessionQuery.startedAt.$gte.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.deepEqual(sessionSort, { startedAt: 1 });
    assert.equal(sessionLimit, 2000);
    assert.equal(sessionsRes.body.data.length, 1);
    assert.equal(sessionsRes.body.data[0].id, 's1');

    // Default 90-day window when since is omitted
    const defaultSessionsRes = await request('get', '/study-sessions');
    assert.equal(defaultSessionsRes.status, 200);
    assert.ok(sessionQuery.startedAt.$gte instanceof Date);

    // Invalid since rejected before query
    t.mock.method(VocabStudySession, 'find', () => assert.fail('must not query'));
    assert.equal((await request('get', '/study-sessions', { query: { since: 'not-iso' } })).status, 400);
    assert.equal((await request('get', '/study-sessions', { query: { since: '' } })).status, 400);

    // GET /review-logs
    const logDocs = [
        new VocabReviewLog({
            logId: 'l1',
            userId,
            flashcardId: 'c1',
            sessionId: 's1',
            quality: 5,
            reviewedAt: new Date('2026-12-02T10:00:00.000Z'),
            responseTimeMs: 900,
            intervalBefore: 1,
            intervalAfter: 4,
            rating: 4,
            elapsedDays: 1,
            stateBefore: 0,
        }),
    ];
    let logQuery;
    let logSort;
    let logLimit;
    t.mock.method(VocabReviewLog, 'find', (filter) => {
        logQuery = filter;
        return {
            sort(s) {
                logSort = s;
                return {
                    async limit(n) {
                        logLimit = n;
                        return logDocs;
                    },
                };
            },
        };
    });

    const logsRes = await request('get', '/review-logs', {
        query: { since: '2026-12-01T00:00:00.000Z' },
    });
    assert.equal(logsRes.status, 200);
    assert.equal(logsRes.body.message, 'Review logs fetched');
    assert.equal(logQuery.userId, userId);
    assert.equal(logQuery.reviewedAt.$gte.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.deepEqual(logSort, { reviewedAt: 1 });
    assert.equal(logLimit, 5000);
    assert.equal(logsRes.body.data[0].id, 'l1');
    assert.equal(logsRes.body.data[0].rating, 4);

    // Omitting since queries all user review logs (no reviewedAt filter)
    const allLogsRes = await request('get', '/review-logs');
    assert.equal(allLogsRes.status, 200);
    assert.deepEqual(logQuery, { userId });

    t.mock.method(VocabReviewLog, 'find', () => assert.fail('must not query'));
    assert.equal((await request('get', '/review-logs', { query: { since: 'bad-date' } })).status, 400);
});

test('GET /analytics/heatmap groups multiple sessions on the same day, supports tz_offset_minutes, bounds since/limit, and rejects invalid params', async t => {
    let heatmapQuery;
    let heatmapSort;
    let heatmapLimit;
    t.mock.method(VocabStudySession, 'find', (filter) => {
        heatmapQuery = filter;
        return {
            select() {
                return {
                    sort(s) {
                        heatmapSort = s;
                        return {
                            limit(n) {
                                heatmapLimit = n;
                                return {
                                    async lean() {
                                        return [
                                            { startedAt: new Date('2026-12-10T01:15:00.000Z'), cardsStudied: 8 },
                                            { startedAt: new Date('2026-12-10T22:45:00.000Z'), cardsStudied: 12 },
                                            { startedAt: new Date('2026-12-11T09:00:00.000Z'), cardsStudied: 5 },
                                        ];
                                    },
                                };
                            },
                        };
                    },
                };
            },
        };
    });

    const recentSince = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const res = await request('get', '/analytics/heatmap', {
        query: { since: recentSince },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.message, 'Heatmap fetched');
    assert.equal(heatmapQuery.userId, userId);
    assert.equal(heatmapQuery.startedAt.$gte.toISOString(), recentSince);
    assert.deepEqual(heatmapSort, { startedAt: -1 });
    assert.equal(heatmapLimit, 10000);
    assert.deepEqual(res.body.data, {
        '2026-12-10': 20,
        '2026-12-11': 5,
    });

    // tz_offset_minutes=+420 (Asia/Ho_Chi_Minh) shifts 22:45Z on Dec 10 into Dec 11
    const tzRes = await request('get', '/analytics/heatmap', {
        query: { since: recentSince, tz_offset_minutes: '420' },
    });
    assert.equal(tzRes.status, 200);
    assert.deepEqual(tzRes.body.data, {
        '2026-12-10': 8,
        '2026-12-11': 17,
    });

    // Very old since is clamped to at most 400 days lookback
    const clampedRes = await request('get', '/analytics/heatmap', {
        query: { since: '2020-01-01T00:00:00.000Z' },
    });
    assert.equal(clampedRes.status, 200);
    const minExpected = Date.now() - 401 * 24 * 60 * 60 * 1000;
    assert.ok(heatmapQuery.startedAt.$gte.getTime() >= minExpected);

    // Default 365-day window when since is omitted
    const defaultRes = await request('get', '/analytics/heatmap');
    assert.equal(defaultRes.status, 200);
    assert.ok(heatmapQuery.startedAt.$gte instanceof Date);

    t.mock.method(VocabStudySession, 'find', () => assert.fail('must not query'));
    assert.equal((await request('get', '/analytics/heatmap', { query: { since: '2026-02-30' } })).status, 400);
    assert.equal((await request('get', '/analytics/heatmap', { query: { since: 'nope' } })).status, 400);
    assert.equal((await request('get', '/analytics/heatmap', { query: { tz_offset_minutes: '999' } })).status, 400);
    assert.equal((await request('get', '/analytics/heatmap', { query: { tz_offset_minutes: 'abc' } })).status, 400);
    assert.equal((await request('get', '/analytics/heatmap', { query: { tz_offset_minutes: '1.5' } })).status, 400);
});

test('REQUIRED_INDEXES includes all VocabStudySession and VocabReviewLog production indexes', () => {
    const hasIndex = (collection, key, unique = false) => REQUIRED_INDEXES.some(
        def => def.collection === collection
            && JSON.stringify(def.key) === JSON.stringify(key)
            && Boolean(def.options?.unique) === unique
    );
    assert.ok(hasIndex('vocabstudysessions', { userId: 1, sessionId: 1 }, true));
    assert.ok(hasIndex('vocabstudysessions', { userId: 1, startedAt: 1 }, false));
    assert.ok(hasIndex('vocabreviewlogs', { userId: 1, logId: 1 }, true));
    assert.ok(hasIndex('vocabreviewlogs', { userId: 1, reviewedAt: 1 }, false));
});

test('VocabStudySession and VocabReviewLog schemas declare required defaults and indexes', () => {
    const session = new VocabStudySession({
        sessionId: 's-default',
        userId,
        deckId: 'd-default',
        startedAt: new Date('2026-12-10T00:00:00.000Z'),
    });
    assert.equal(session.validateSync(), undefined);
    assert.equal(session.endedAt, null);
    assert.equal(session.cardsStudied, 0);
    assert.equal(session.cardsCorrect, 0);
    assert.equal(session.cardsIncorrect, 0);

    const log = new VocabReviewLog({
        logId: 'l-default',
        userId,
        flashcardId: 'c-default',
        sessionId: 's-default',
        quality: 3,
        reviewedAt: new Date('2026-12-10T00:01:00.000Z'),
    });
    assert.equal(log.validateSync(), undefined);
    assert.equal(log.responseTimeMs, 0);
    assert.equal(log.intervalBefore, 0);
    assert.equal(log.intervalAfter, 0);
    assert.equal(log.rating, null);
    assert.equal(log.elapsedDays, null);
    assert.equal(log.stateBefore, null);

    const sessionIndexes = VocabStudySession.schema.indexes();
    assert.ok(sessionIndexes.some(([spec, opts]) => spec.userId === 1 && spec.sessionId === 1 && opts.unique === true));
    assert.ok(sessionIndexes.some(([spec]) => spec.userId === 1 && spec.startedAt === 1));

    const logIndexes = VocabReviewLog.schema.indexes();
    assert.ok(logIndexes.some(([spec, opts]) => spec.userId === 1 && spec.logId === 1 && opts.unique === true));
    assert.ok(logIndexes.some(([spec]) => spec.userId === 1 && spec.reviewedAt === 1));
});
