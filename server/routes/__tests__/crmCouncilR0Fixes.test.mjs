import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import crmEventHub from '../../utils/crmEventHub.js';
import { shutdown } from '../../db/lifecycle.js';
import { authMiddleware, generateToken, isDbUnavailableError } from '../../middleware/auth.js';
import User from '../../models/User.js';
import {
    enqueueLiveChatSendCommand,
    sseAuthMiddleware,
    agentAuthMiddleware,
    upsertConversationFromInbound,
    drainCommandWaiters
} from '../crm.js';
import CrmDevice from '../../models/CrmDevice.js';

function createMockRes() {
    const headers = {};
    const listeners = new Map();
    const res = {
        statusCode: 200,
        body: null,
        writableEnded: false,
        chunks: [],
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
            this.writableEnded = true;
            return this;
        },
        write(chunk) {
            this.chunks.push(String(chunk));
            return true;
        },
        end() {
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
    return res;
}

test('R0-uc1a: metadata-only managed group event blanks text preview and keeps type placeholder', async () => {
    const convUpdates = [];
    const models = {
        CrmZaloGroup: {
            async findOne() {
                return { _id: 'grp-1', isManaged: true, name: 'Nhom Ban Hang' };
            }
        },
        CrmConversation: {
            async findOne() {
                return null;
            },
            async findOneAndUpdate(filter, update) {
                convUpdates.push({ filter, update });
                return { ...filter, ...(update.$set || {}) };
            }
        },
        CrmCustomer: { async findOne() { return null; } },
        CrmMessage: { async create() { throw new Error('must not create cloud message'); } }
    };

    const textRes = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        enforceManagedGroup: true,
        models,
        event: {
            localFirst: true,
            accountId: 'acc-1',
            threadId: 'group-123',
            threadType: 'group',
            messageType: 'text',
            lastMessagePreview: 'Bi mat nhom noi bo',
            timestamp: '2026-12-27T10:00:00.000Z'
        }
    });

    assert.equal(textRes.metadataOnly, true);
    assert.equal(convUpdates[0].update.$set.lastMessagePreview, '');

    const imgRes = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        enforceManagedGroup: true,
        models,
        event: {
            localFirst: true,
            accountId: 'acc-1',
            threadId: 'group-123',
            threadType: 'group',
            messageType: 'image',
            lastMessagePreview: 'Ten anh nhay cam',
            timestamp: '2026-12-27T10:01:00.000Z'
        }
    });

    assert.equal(imgRes.metadataOnly, true);
    assert.equal(convUpdates[1].update.$set.lastMessagePreview, '[image]');

    const userRes = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        enforceManagedGroup: true,
        models,
        event: {
            localFirst: true,
            accountId: 'acc-1',
            threadId: 'user-456',
            threadType: 'user',
            messageType: 'text',
            lastMessagePreview: 'Chao ban',
            timestamp: '2026-12-27T10:02:00.000Z'
        }
    });

    assert.equal(userRes.metadataOnly, true);
    assert.equal(convUpdates[2].update.$set.lastMessagePreview, 'Chao ban');
});

test('R0-d4: enqueueLiveChatSendCommand retries definite failed command but dedups queued/uncertain', async () => {
    const userId = new mongoose.Types.ObjectId();
    const convId = new mongoose.Types.ObjectId();
    const devId = new mongoose.Types.ObjectId();
    const subId = new mongoose.Types.ObjectId();
    const commands = [];
    const messages = [];

    const models = {
        CrmAgentCommand: {
            async findOne(filter) {
                return commands.find((c) => (
                    String(c.userId) === String(filter.userId)
                    && c.idempotencyKey === filter.idempotencyKey
                )) || null;
            },
            find(filter) {
                const matches = commands.filter((c) => (
                    String(c.userId) === String(filter.userId)
                    && (filter.idempotencyKey instanceof RegExp
                        ? filter.idempotencyKey.test(c.idempotencyKey)
                        : c.idempotencyKey === filter.idempotencyKey)
                ));
                const sorted = [...matches].reverse();
                return {
                    sort() {
                        return {
                            limit(n) {
                                return Promise.resolve(sorted.slice(0, n));
                            }
                        };
                    }
                };
            }
        },
        CrmMessage: {
            async create(doc) {
                const msg = { _id: new mongoose.Types.ObjectId(), ...doc };
                messages.push(msg);
                return msg;
            },
            async findOne(filter) {
                return messages.find((m) => String(m._id) === String(filter._id)) || null;
            }
        },
        CrmCustomer: { async updateOne() {} }
    };

    const conversation = {
        _id: convId,
        accountId: 'acc-1',
        threadId: 'thr-1',
        threadType: 'user',
        async save() {}
    };

    const createCommand = async (payload) => {
        const cmd = { _id: new mongoose.Types.ObjectId(), ...payload };
        commands.push(cmd);
        return cmd;
    };

    const first = await enqueueLiveChatSendCommand({
        userId,
        subscriptionId: subId,
        conversation,
        activeDevice: { _id: devId },
        content: 'hello',
        clientOperationId: 'op-retry-1',
        models,
        eventHub: null,
        createCommand
    });
    assert.equal(first.deduplicated, false);
    assert.equal(commands.length, 1);

    // Queued -> must deduplicate.
    const whileQueued = await enqueueLiveChatSendCommand({
        userId,
        subscriptionId: subId,
        conversation,
        activeDevice: { _id: devId },
        content: 'hello',
        clientOperationId: 'op-retry-1',
        models,
        eventHub: null,
        createCommand
    });
    assert.equal(whileQueued.deduplicated, true);
    assert.equal(commands.length, 1);

    // Uncertain delivery -> must still deduplicate.
    commands[0].status = 'failed';
    commands[0].result = { deliveryUncertain: true };
    const whileUncertain = await enqueueLiveChatSendCommand({
        userId,
        subscriptionId: subId,
        conversation,
        activeDevice: { _id: devId },
        content: 'hello',
        clientOperationId: 'op-retry-1',
        models,
        eventHub: null,
        createCommand
    });
    assert.equal(whileUncertain.deduplicated, true);
    assert.equal(commands.length, 1);

    // Definite pre-send failure -> must create a fresh retry command.
    commands[0].result = { deliveryUncertain: false };
    const retried = await enqueueLiveChatSendCommand({
        userId,
        subscriptionId: subId,
        conversation,
        activeDevice: { _id: devId },
        content: 'hello',
        clientOperationId: 'op-retry-1',
        models,
        eventHub: null,
        createCommand
    });
    assert.equal(retried.deduplicated, false);
    assert.equal(commands.length, 2);
    assert.match(commands[1].idempotencyKey, /:retry:/);

    // 3rd call while Attempt 2 is queued -> must deduplicate against Attempt 2.
    const thirdWhileRetryQueued = await enqueueLiveChatSendCommand({
        userId,
        subscriptionId: subId,
        conversation,
        activeDevice: { _id: devId },
        content: 'hello',
        clientOperationId: 'op-retry-1',
        models,
        eventHub: null,
        createCommand
    });
    assert.equal(thirdWhileRetryQueued.deduplicated, true);
    assert.equal(commands.length, 2);

    // 3rd call when Attempt 2 failed with deliveryUncertain=true -> must still deduplicate.
    commands[1].status = 'failed';
    commands[1].result = { deliveryUncertain: true };
    const thirdWhileRetryUncertain = await enqueueLiveChatSendCommand({
        userId,
        subscriptionId: subId,
        conversation,
        activeDevice: { _id: devId },
        content: 'hello',
        clientOperationId: 'op-retry-1',
        models,
        eventHub: null,
        createCommand
    });
    assert.equal(thirdWhileRetryUncertain.deduplicated, true);
    assert.equal(commands.length, 2);
});

test('R0-d1: crmEventHub.closeAll() ends open SSE streams and shutdown() drains with timeout', async () => {
    const res1 = createMockRes();
    const res2 = createMockRes();
    crmEventHub.subscribe('u-close-1', res1);
    crmEventHub.subscribe('u-close-2', res2);
    assert.equal(crmEventHub.connectionCount('u-close-1'), 1);
    assert.equal(crmEventHub.connectionCount('u-close-2'), 1);

    let beforeCloseCalled = false;
    let disconnectCalled = false;
    let closeAllConnectionsCalled = false;
    const hangingServer = {
        close() {
            // simulate keep-alive socket that never completes server.close callback
        },
        closeAllConnections() {
            closeAllConnectionsCalled = true;
        }
    };

    await shutdown({
        server: hangingServer,
        closeTimeoutMs: 25,
        beforeClose: () => {
            beforeCloseCalled = true;
            crmEventHub.closeAll();
            drainCommandWaiters();
        },
        disconnect: async () => {
            disconnectCalled = true;
        }
    });

    assert.equal(beforeCloseCalled, true);
    assert.equal(disconnectCalled, true);
    assert.equal(closeAllConnectionsCalled, true);
    assert.equal(res1.writableEnded, true);
    assert.equal(res2.writableEnded, true);
    assert.equal(crmEventHub.connectionCount('u-close-1'), 0);
    assert.equal(crmEventHub.connectionCount('u-close-2'), 0);
});

test('R0-d1: authMiddleware, sseAuthMiddleware, and agentAuthMiddleware return 503 Retry-After on DB outage', async () => {
    assert.equal(isDbUnavailableError({ name: 'MongoServerSelectionError', message: 'timeout' }), true);
    assert.equal(isDbUnavailableError({ name: 'Error', message: 'Topology is closed' }), true);
    assert.equal(isDbUnavailableError({ name: 'JsonWebTokenError', message: 'bad token' }), false);

    const token = generateToken(new mongoose.Types.ObjectId().toString(), 0);
    const origFindById = User.findById;
    const origDeviceFindOne = CrmDevice.findOne;
    const dbError = Object.assign(new Error('Server selection timed out'), {
        name: 'MongoServerSelectionError'
    });

    User.findById = () => ({ select: async () => { throw dbError; } });
    CrmDevice.findOne = async () => { throw dbError; };

    try {
        const resAuth = createMockRes();
        await authMiddleware({ headers: { authorization: `Bearer ${token}` }, cookies: {} }, resAuth, () => {
            throw new Error('next must not be called');
        });
        assert.equal(resAuth.statusCode, 503);
        assert.equal(resAuth.getHeader('retry-after'), '5');
        assert.equal(resAuth.body?.code, 'SERVICE_UNAVAILABLE');

        const resSse = createMockRes();
        await sseAuthMiddleware({ query: { token }, headers: {}, cookies: {} }, resSse, () => {
            throw new Error('next must not be called');
        });
        assert.equal(resSse.statusCode, 503);
        assert.equal(resSse.getHeader('retry-after'), '5');
        assert.equal(resSse.body?.code, 'SERVICE_UNAVAILABLE');

        const resAgent = createMockRes();
        await agentAuthMiddleware({
            headers: { 'x-agent-device-id': new mongoose.Types.ObjectId().toString(), 'x-agent-secret': 'sec' },
            body: {}
        }, resAgent, () => {
            throw new Error('next must not be called');
        });
        assert.equal(resAgent.statusCode, 503);
        assert.equal(resAgent.getHeader('retry-after'), '5');
        assert.equal(resAgent.body?.code, 'SERVICE_UNAVAILABLE');
    } finally {
        User.findById = origFindById;
        CrmDevice.findOne = origDeviceFindOne;
    }
});
