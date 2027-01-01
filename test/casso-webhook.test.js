import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Transaction from '../server/models/Transaction.js';
import paymentRouter from '../server/routes/payment.js';
import { settleWalletTopup, verifyCassoSignature } from '../server/utils/cassoWebhook.js';

// Public sample vector from CassoHQ/casso-webhook-v2-verify-signature (python.py).
const SAMPLE_KEY = 'mgExMrjj4i7a1p8Cs6LmFbpCd8lbw4sSX4LZXPag7TKazeIogtR90tvWYTkwQbvs';
const SAMPLE_HEADER = 't=1727948258788,v1=ed0a4bd2e826d5cb69988cdb141e6c1a080e21f3b57eb72cd78192220042b9e7dde0868fc667faea8e224900fa7904e7c88dfa098032fb2d6b6996856e8b7ff3';
const sampleBody = () => ({
    error: 0,
    data: {
        id: 0,
        reference: 'MA_GIAO_DICH_THU_NGHIEM',
        description: 'giao dich thu nghiem',
        amount: 599000,
        runningBalance: 25000000,
        transactionDateTime: '2024-10-03 15:06:37',
        accountNumber: '88888888',
        bankName: 'VPBank',
        bankAbbreviation: 'VPB',
        virtualAccountNumber: '',
        virtualAccountName: '',
        counterAccountName: 'NGUYEN VAN A',
        counterAccountNumber: '8888888888',
        counterAccountBankId: '970415',
        counterAccountBankName: 'VietinBank'
    }
});

test('verifyCassoSignature accepts the official Casso sample', () => {
    assert.equal(verifyCassoSignature(SAMPLE_HEADER, sampleBody(), SAMPLE_KEY), true);
});

test('verifyCassoSignature rejects tampering, wrong key and malformed headers', () => {
    const tampered = sampleBody();
    tampered.data.amount = 5990000;
    assert.equal(verifyCassoSignature(SAMPLE_HEADER, tampered, SAMPLE_KEY), false);
    assert.equal(verifyCassoSignature(SAMPLE_HEADER, sampleBody(), 'wrong'), false);
    assert.equal(verifyCassoSignature(SAMPLE_HEADER, sampleBody(), ''), false);
    assert.equal(verifyCassoSignature(SAMPLE_HEADER, undefined, SAMPLE_KEY), false);
    for (const header of [undefined, '', 't=1,v1=abc', SAMPLE_HEADER.slice(0, -1)]) {
        assert.equal(verifyCassoSignature(header, sampleBody(), SAMPLE_KEY), false);
    }
});

function fakeDb(order, { userExists = true } = {}) {
    const state = { balance: 0, order };
    return {
        state,
        mongooseClient: {
            startSession: async () => ({ withTransaction: (fn) => fn(), endSession: async () => {} })
        },
        models: {
            Transaction: {
                findOne: (query) => ({
                    session: async () => (
                        order.transactionCode === query.transactionCode &&
                        query.status.$in.includes(order.status) ? order : null
                    )
                })
            },
            User: {
                updateOne: async (_query, update) => {
                    if (userExists) state.balance += update.$inc.balance;
                    return { matchedCount: userExists ? 1 : 0 };
                }
            }
        }
    };
}

const makeOrder = (status) => ({
    userId: 'u1', transactionCode: 'ALPHA123ABC', amount: 20000, credits: 2000, status, save: async () => {}
});

for (const status of ['pending', 'timeout', 'cancelled']) {
    test(`settleWalletTopup credits a ${status} order exactly once`, async () => {
        const { state, ...deps } = fakeDb(makeOrder(status));
        const input = { transactionCode: 'ALPHA123ABC', amount: 20000, ...deps };

        assert.equal((await settleWalletTopup(input)).status, 'completed');
        assert.equal((await settleWalletTopup(input)).status, 'not_found');
        assert.equal(state.balance, 2000);
        assert.equal(state.order.status, 'completed');
    });
}

test('cancelling keeps the order as cancelled so late money can still be credited', async (t) => {
    const update = t.mock.method(Transaction, 'findOneAndUpdate', async () => ({ _id: 't1' }));
    const handler = paymentRouter.stack.find((l) => l.route?.path === '/cancel/:transactionId').route.stack.at(-1).handle;
    let body;
    await handler({ params: { transactionId: 't1' }, user: { _id: 'u1' } }, { json: (data) => { body = data; } });

    assert.equal(body.success, true);
    assert.deepEqual(update.mock.calls[0].arguments, [
        { _id: 't1', userId: 'u1', status: 'pending' },
        { $set: { status: 'cancelled' } }
    ]);
});

test('settleWalletTopup does not credit a mismatched amount', async () => {
    const { state, ...deps } = fakeDb(makeOrder('pending'));
    const result = await settleWalletTopup({ transactionCode: 'ALPHA123ABC', amount: 10000, ...deps });
    assert.equal(result.status, 'amount_mismatch');
    assert.equal(state.order.status, 'failed');
    assert.equal(state.balance, 0);
});

test('settleWalletTopup aborts when the user no longer exists', async () => {
    const { state, ...deps } = fakeDb(makeOrder('pending'), { userExists: false });
    await assert.rejects(settleWalletTopup({ transactionCode: 'ALPHA123ABC', amount: 20000, ...deps }), /User not found/);
    assert.equal(state.balance, 0);
});

test('settleWalletTopup admin reprocess options allow overpayment and keep underpaid orders payable', async () => {
    const underpaid = fakeDb(makeOrder('timeout'));
    const underResult = await settleWalletTopup({
        transactionCode: 'ALPHA123ABC',
        amount: 10000,
        allowOverpayment: true,
        markFailedOnMismatch: false,
        mongooseClient: underpaid.mongooseClient,
        models: underpaid.models
    });
    assert.equal(underResult.status, 'amount_mismatch');
    assert.equal(underpaid.state.order.status, 'timeout');
    assert.equal(underpaid.state.balance, 0);

    const overpaid = fakeDb(makeOrder('timeout'));
    const overResult = await settleWalletTopup({
        transactionCode: 'ALPHA123ABC',
        amount: 25000,
        processedBy: 'admin1',
        adminNote: 'Reprocessed',
        allowOverpayment: true,
        markFailedOnMismatch: false,
        mongooseClient: overpaid.mongooseClient,
        models: overpaid.models
    });
    assert.equal(overResult.status, 'completed');
    assert.equal(overpaid.state.order.status, 'completed');
    assert.equal(overpaid.state.order.processedBy, 'admin1');
    assert.equal(overpaid.state.order.adminNote, 'Reprocessed');
    assert.equal(overpaid.state.balance, 2000);
});

test('verifyCassoSignature sorts object keys inside arrays', () => {
    const bodyCanonical = sampleBody();
    bodyCanonical.data.items = [{ a: 1, b: 2 }];
    const ts = '1727948258788';
    const sig = crypto
        .createHmac('sha512', SAMPLE_KEY)
        .update(`${ts}.${JSON.stringify({ data: { ...Object.fromEntries(Object.keys(bodyCanonical.data).sort().map((k) => [k, bodyCanonical.data[k]])) }, error: 0 })}`)
        .digest('hex');
    const reordered = sampleBody();
    reordered.data.items = [{ b: 2, a: 1 }];
    assert.equal(verifyCassoSignature(`t=${ts},v1=${sig}`, reordered, SAMPLE_KEY), true);
});
