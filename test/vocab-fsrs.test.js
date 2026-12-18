import test from 'node:test';
import assert from 'node:assert/strict';
import router from '../server/routes/vocab.js';
import { VocabPrivateDeck, VocabPrivateFlashcard, VocabPublicDeck, VocabPublicFlashcard } from '../server/models/Vocab.js';

const userId = '507f1f77bcf86cd799439011';
const fields = { lapses: 2, stability: 3.2, difficulty: 5.1, fsrs_state: 0, fsrs_step: 1 };
const stored = { lapses: 2, stability: 3.2, difficulty: 5.1, fsrsState: 0, fsrsStep: 1 };
async function request(method, path, body, params = { deckId: 'DECK', cardId: 'card' }) {
    const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
    let status = 200, response;
    const res = { status(code) { status = code; return this; }, json(value) { response = value; return this; } };
    await layer.route.stack.at(-1).handle({ user: { _id: userId, role: 'user' }, params, body }, res);
    return { status, body: response };
}

test('private card create, batch, PUT and read preserve FSRS fields without a database', async t => {
    let card;
    t.mock.method(VocabPrivateDeck, 'findOne', async () => ({ deckId: 'DECK' }));
    t.mock.method(VocabPrivateFlashcard, 'findOne', async () => card ?? null);
    t.mock.method(VocabPrivateFlashcard, 'create', async data => {
        card = new VocabPrivateFlashcard(data);
        await card.validate();
        return card;
    });
    t.mock.method(VocabPrivateFlashcard, 'bulkWrite', async ops => {
        Object.assign(card, ops[0].updateOne.update.$set);
        await card.validate();
    });
    t.mock.method(VocabPrivateFlashcard, 'find', () => {
        const cards = Promise.resolve([card]);
        cards.sort = async () => [card];
        return cards;
    });
    const payload = { id: 'card', front: 'one', back: 'mot', ...fields };
    const created = await request('post', '/my-decks/:deckId/cards', payload);
    assert.equal(created.status, 200);
    for (const [key, value] of Object.entries(fields)) assert.equal(created.body.data[key], value, key);
    for (const [key, value] of Object.entries(stored)) assert.equal(card.toObject()[key], value, key);
    const batch = await request('post', '/my-decks/:deckId/cards/batch', [payload]);
    for (const [key, value] of Object.entries(fields)) assert.equal(batch.body.data[0][key], value, key);
    card.save = async () => { await card.validate(); return card; };
    const updated = await request('put', '/my-decks/:deckId/cards/:cardId', { ...fields, fsrs_state: 2, fsrs_step: 0 });
    assert.equal(updated.body.data.fsrs_state, 2);
    assert.equal(updated.body.data.fsrs_step, 0);
    const legacyUpdate = await request('put', '/my-decks/:deckId/cards/:cardId', { front: 'two' });
    assert.equal(legacyUpdate.body.data.stability, fields.stability);
    const legacyBatch = await request('post', '/my-decks/:deckId/cards/batch', [{ id: 'card', front: 'two', back: 'hai' }]);
    // Existing fields must not be overwritten by old clients omitting FSRS data.
    assert.equal(legacyBatch.status, 200);
    assert.equal(legacyBatch.body.data[0].stability, fields.stability);
    const reloaded = await request('get', '/my-decks/:deckId/cards');
    assert.equal(reloaded.body.data[0].fsrs_state, 2);
    assert.equal(reloaded.body.data[0].fsrs_step, 0);
    const graduated = await request('put', '/my-decks/:deckId/cards/:cardId', { fsrs_state: 1, fsrs_step: null });
    assert.equal(graduated.body.data.fsrs_step, null);
    const cleared = await request('post', '/my-decks/:deckId/cards/batch', [
        { id: 'card', front: 'two', back: 'hai', stability: null, difficulty: null, fsrs_state: null, fsrs_step: null },
    ]);
    assert.equal(cleared.status, 200);
    for (const key of ['stability', 'difficulty', 'fsrs_state', 'fsrs_step']) {
        assert.equal(cleared.body.data[0][key], null, key);
    }
    assert.equal(cleared.body.data[0].lapses, fields.lapses);
});

test('invalid optional FSRS values are rejected before model mutations', async t => {
    t.mock.method(VocabPrivateDeck, 'findOne', async () => ({ deckId: 'DECK' }));
    t.mock.method(VocabPrivateFlashcard, 'findOne', async () => null);
    t.mock.method(VocabPrivateFlashcard, 'create', () => assert.fail('must not write'));
    t.mock.method(VocabPrivateFlashcard, 'bulkWrite', () => assert.fail('must not write'));
    for (const bad of [
        { fsrs_state: 3 }, { fsrs_state: 0.5 }, { fsrs_step: -1 }, { fsrs_step: 0.5 },
        { lapses: 0.5 }, { lapses: null }, { difficulty: 0 }, { difficulty: 11 },
        { stability: 'bad' }, { stability: Infinity }, { stability: NaN }, { stability: false },
    ]) {
        assert.equal((await request('post', '/my-decks/:deckId/cards', { front: 'one', back: 'mot', ...bad })).status, 400);
        assert.equal((await request('post', '/my-decks/:deckId/cards/batch', [{ front: 'one', back: 'mot', ...bad }])).status, 400);
    }
    t.mock.method(VocabPrivateFlashcard, 'findOne', async () => ({ save() { assert.fail('must not write'); } }));
    assert.equal((await request('put', '/my-decks/:deckId/cards/:cardId', { fsrs_step: -1 })).status, 400);
});

test('legacy documents keep nullable FSRS state and zero lapses', () => {
    const legacy = new VocabPrivateFlashcard({ cardId: 'old', deckId: 'DECK', userId, front: 'one', back: 'mot' });
    assert.equal(legacy.lapses, 0);
    assert.equal(legacy.fsrsState, null);
    assert.equal(legacy.fsrsStep, null);
    assert.equal(legacy.stability, null);
});

test('private cards round-trip source_card_id and omit preserves existing value in batch', async t => {
    let card;
    t.mock.method(VocabPrivateDeck, 'findOne', async () => ({ deckId: 'DECK' }));
    t.mock.method(VocabPrivateFlashcard, 'findOne', async () => card ?? null);
    t.mock.method(VocabPrivateFlashcard, 'create', async data => {
        card = new VocabPrivateFlashcard(data);
        await card.validate();
        return card;
    });
    t.mock.method(VocabPrivateFlashcard, 'bulkWrite', async ops => {
        Object.assign(card, ops[0].updateOne.update.$set);
        await card.validate();
    });
    t.mock.method(VocabPrivateFlashcard, 'find', () => {
        const cards = Promise.resolve([card]);
        cards.sort = async () => [card];
        return cards;
    });

    const created = await request('post', '/my-decks/:deckId/cards', {
        id: 'card',
        front: 'one',
        back: 'mot',
        source_card_id: 'pub-card-1',
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.data.source_card_id, 'pub-card-1');

    // Older client batch omitting source_card_id preserves existing sourceCardId
    const batch = await request('post', '/my-decks/:deckId/cards/batch', [
        { id: 'card', front: 'one-v2', back: 'mot' },
    ]);
    assert.equal(batch.status, 200);
    assert.equal(batch.body.data[0].source_card_id, 'pub-card-1');

    card.save = async () => { await card.validate(); return card; };
    const updated = await request('put', '/my-decks/:deckId/cards/:cardId', {
        source_card_id: 'pub-card-2',
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.data.source_card_id, 'pub-card-2');
});

test('PATCH /public-decks/:id preserves cardId across updates (explicit card_id and legacy 1-to-1 front)', async t => {
    let storedCards = [
        { _id: 'mongo-1', cardId: 'stable-1', publicDeckId: 'PUB1', front: 'apple', back: 'tao' },
        { _id: 'mongo-legacy-2', cardId: null, publicDeckId: 'PUB1', front: 'banana', back: 'chuoi' },
    ];
    const deck = {
        deckId: 'PUB1',
        authorId: userId,
        version: 1,
        cardCount: 2,
        save: async () => deck,
    };
    t.mock.method(VocabPublicDeck, 'findOne', async () => deck);
    t.mock.method(VocabPublicFlashcard, 'find', () => ({
        lean: async () => storedCards,
    }));
    t.mock.method(VocabPublicFlashcard, 'deleteMany', async () => ({ deletedCount: storedCards.length }));
    t.mock.method(VocabPublicFlashcard, 'insertMany', async docs => {
        storedCards = docs.map((d, idx) => ({ _id: `new-mongo-${idx}`, ...d }));
        return storedCards;
    });

    const patchRes = await request('patch', '/public-decks/:id', {
        flashcards: [
            { card_id: 'stable-1', front: 'apple (edited)', back: 'trai tao' },
            { front: 'banana', back: 'qua chuoi' },
            { front: 'cherry', back: 'anh dao' },
        ],
    }, { id: 'PUB1' });

    assert.equal(patchRes.status, 200);
    assert.equal(deck.version, 2);
    assert.equal(storedCards[0].cardId, 'stable-1');
    assert.equal(storedCards[1].cardId, 'mongo-legacy-2');
    assert.ok(storedCards[2].cardId && storedCards[2].cardId.length > 0);
});

test('PATCH /public-decks/:id prevents explicit-vs-legacy and duplicate cardId collisions and validates before deleteMany', async t => {
    let storedCards = [
        { _id: 'mongo-1', cardId: 'stable-1', publicDeckId: 'PUB1', front: 'apple', back: 'tao' },
    ];
    let deleteCalled = 0;
    const deck = {
        deckId: 'PUB1',
        authorId: userId,
        version: 1,
        cardCount: 1,
        save: async () => deck,
    };
    t.mock.method(VocabPublicDeck, 'findOne', async () => deck);
    t.mock.method(VocabPublicFlashcard, 'find', () => ({
        lean: async () => storedCards,
    }));
    t.mock.method(VocabPublicFlashcard, 'deleteMany', async () => {
        deleteCalled += 1;
        return { deletedCount: storedCards.length };
    });
    t.mock.method(VocabPublicFlashcard, 'insertMany', async docs => {
        storedCards = docs.map((d, idx) => ({ _id: `new-mongo-${idx}`, ...d }));
        return storedCards;
    });

    // Validation failure (missing back) must return 400 and NOT call deleteMany
    const invalidRes = await request('patch', '/public-decks/:id', {
        flashcards: [{ card_id: 'stable-1', front: 'apple' }],
    }, { id: 'PUB1' });
    assert.equal(invalidRes.status, 400);
    assert.equal(deleteCalled, 0);
    assert.equal(storedCards.length, 1);

    // Inline media payload must return 400 and NOT call deleteMany
    const inlineMediaRes = await request('patch', '/public-decks/:id', {
        flashcards: [{ card_id: 'stable-1', front: 'apple', back: 'tao', front_image_url: 'data:image/png;base64,AAAA' }],
    }, { id: 'PUB1' });
    assert.equal(inlineMediaRes.status, 400);
    assert.equal(deleteCalled, 0);

    // Explicit card_id='stable-1' renames front; new unidentified card with front='apple' must NOT steal 'stable-1'
    // Also duplicate explicit card_id='stable-1' must NOT create duplicate cardId
    const collisionRes = await request('patch', '/public-decks/:id', {
        flashcards: [
            { card_id: 'stable-1', front: 'green apple', back: 'tao xanh' },
            { front: 'apple', back: 'tao do' },
            { card_id: 'stable-1', front: 'duplicate explicit', back: 'trung id' },
        ],
    }, { id: 'PUB1' });
    assert.equal(collisionRes.status, 200);
    assert.equal(deleteCalled, 1);
    assert.equal(storedCards[0].cardId, 'stable-1');
    const uniqueIds = new Set(storedCards.map(c => c.cardId));
    assert.equal(uniqueIds.size, 3);
});

test('POST /public-decks deduplicates card_id and GET /public-decks/:id/flashcards serializes cardId with _id fallback', async t => {
    let inserted = [];
    t.mock.method(VocabPublicDeck, 'findOne', async () => null);
    t.mock.method(VocabPublicDeck, 'create', async data => ({ ...data, _id: 'deck-mongo-1' }));
    t.mock.method(VocabPublicFlashcard, 'insertMany', async docs => {
        inserted = docs;
        return docs;
    });
    t.mock.method(VocabPublicFlashcard, 'find', () => ({
        sort: async () => [
            { _id: 'm1', cardId: 'dup-1', publicDeckId: 'NEWDECK', front: 'a', back: 'b' },
            { _id: 'm2', cardId: null, publicDeckId: 'NEWDECK', front: 'c', back: 'd' },
        ],
    }));

    const postRes = await request('post', '/public-decks', {
        id: 'NEWDECK',
        name: 'Test Deck',
        flashcards: [
            { card_id: 'dup-1', front: 'a', back: 'b' },
            { card_id: 'dup-1', front: 'c', back: 'd' },
        ],
    });
    assert.equal(postRes.status, 200);
    assert.equal(inserted[0].cardId, 'dup-1');
    assert.notEqual(inserted[1].cardId, 'dup-1');

    const getRes = await request('get', '/public-decks/:id/flashcards', undefined, { id: 'NEWDECK' });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.data[0].id, 'dup-1');
    assert.equal(getRes.body.data[1].id, 'm2');
});
