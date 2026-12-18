import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CrmAgentCommand from '../../models/CrmAgentCommand.js';
import CrmCampaign from '../../models/CrmCampaign.js';
import {
    COMMAND_RUNNING_LEASE_MS,
    COMMAND_SENT_LEASE_MS,
    LEASE_EXPIRED_ERROR_MESSAGE,
    applyAgentCommandResult,
    claimNextAgentCommand,
    createOrReuseCrmCampaign,
    enqueueLiveChatSendCommand,
    startOrReconcileCrmCampaign,
    sweepExpiredAgentCommands
} from '../crm.js';

function makeDoc(initial) {
    return {
        ...initial,
        savedCount: 0,
        async save() {
            this.savedCount += 1;
            return this;
        }
    };
}

// ==========================================
// C-11: Delivery lease, disconnect guard, and safe expiry sweeper
// ==========================================

test('C-11: CrmAgentCommand schema accepts optional leaseUntil, receiptAckedAt, projectionAppliedAt (backward compatible)', () => {
    const legacy = new CrmAgentCommand({
        userId: new mongoose.Types.ObjectId(),
        subscriptionId: new mongoose.Types.ObjectId(),
        deviceId: new mongoose.Types.ObjectId(),
        type: 'zalo.message.send'
    });
    assert.equal(legacy.validateSync(), undefined);
    assert.equal(legacy.leaseUntil, null);
    assert.equal(legacy.receiptAckedAt, null);
    assert.equal(legacy.projectionAppliedAt, null);

    const now = new Date();
    const withLease = new CrmAgentCommand({
        userId: new mongoose.Types.ObjectId(),
        subscriptionId: new mongoose.Types.ObjectId(),
        deviceId: new mongoose.Types.ObjectId(),
        type: 'zalo.message.send',
        leaseUntil: new Date(now.getTime() + COMMAND_SENT_LEASE_MS),
        receiptAckedAt: now,
        projectionAppliedAt: now
    });
    assert.equal(withLease.validateSync(), undefined);
});

test('C-11: claimNextAgentCommand skips claiming when socket is already disconnected and sets leaseUntil when connected', async () => {
    const now = new Date('2026-12-18T10:00:00.000Z');
    const commands = [
        {
            _id: 'cmd-1',
            deviceId: 'dev-1',
            userId: 'user-1',
            type: 'zalo.message.send',
            status: 'queued',
            expiresAt: new Date(now.getTime() + 60_000),
            createdAt: new Date('2026-12-18T09:59:00.000Z')
        }
    ];
    let claimCalls = 0;

    const models = {
        CrmAgentCommand: {
            async updateMany() { return { modifiedCount: 0 }; },
            async find() { return []; },
            async findOneAndUpdate(filter, update) {
                claimCalls += 1;
                const found = commands.find((c) => c.deviceId === filter.deviceId && c.status === filter.status);
                if (!found) return null;
                Object.assign(found, update.$set);
                return found;
            }
        }
    };

    // Disconnected request on immediate path MUST NOT claim
    const skipped = await claimNextAgentCommand({
        deviceId: 'dev-1',
        isDisconnected: () => true,
        now,
        models
    });
    assert.equal(skipped, null);
    assert.equal(claimCalls, 0);
    assert.equal(commands[0].status, 'queued');

    // Connected request claims and sets leaseUntil = now + COMMAND_SENT_LEASE_MS
    const claimed = await claimNextAgentCommand({
        deviceId: 'dev-1',
        isDisconnected: () => false,
        now,
        models
    });
    assert.equal(claimed._id, 'cmd-1');
    assert.equal(claimed.status, 'sent');
    assert.equal(claimed.sentAt.toISOString(), now.toISOString());
    assert.equal(claimed.leaseUntil.getTime(), now.getTime() + COMMAND_SENT_LEASE_MS);
});

test('C-11: sweepExpiredAgentCommands expires side-effecting sends/campaigns safely without re-queuing, and re-queues read-only syncs', async () => {
    const now = new Date('2026-12-18T10:10:00.000Z');
    const expiredLease = new Date('2026-12-18T10:05:00.000Z');
    const futureTtl = new Date('2026-12-18T12:00:00.000Z');

    const commands = [
        {
            _id: 'cmd-send-stale',
            deviceId: 'dev-1',
            userId: 'user-1',
            type: 'zalo.message.send',
            status: 'sent',
            leaseUntil: expiredLease,
            expiresAt: futureTtl,
            payload: { crmMessageId: 'msg-1' }
        },
        {
            _id: 'cmd-camp-stale',
            deviceId: 'dev-1',
            userId: 'user-1',
            type: 'START_CAMPAIGN',
            status: 'running',
            leaseUntil: expiredLease,
            expiresAt: futureTtl,
            payload: { campaignId: 'camp-1', recipients: [{ phone: '0901' }, { phone: '0902' }] }
        },
        {
            _id: 'cmd-sync-stale',
            deviceId: 'dev-1',
            userId: 'user-1',
            type: 'zalo.groups.sync',
            status: 'sent',
            leaseUntil: expiredLease,
            expiresAt: futureTtl,
            payload: {}
        }
    ];

    const messages = [
        { _id: 'msg-1', userId: 'user-1', conversationId: 'conv-1', status: 'queued', errorMessage: '' }
    ];
    const campaignDoc = makeDoc({
        _id: 'camp-1',
        name: 'Lease Campaign',
        channel: 'zalo',
        status: 'running',
        metrics: { totalTargets: 2, totalSent: 1, successCount: 1, failedCount: 0, cancelledCount: 0, unknownCount: 0 }
    });
    const logs = [
        { campaignId: 'camp-1', recipientPhone: '0901', status: 'success' },
        { campaignId: 'camp-1', recipientPhone: '0902', status: 'queued' }
    ];
    const publishedEvents = [];

    const models = {
        CrmAgentCommand: {
            async updateMany() { return { modifiedCount: 0 }; },
            async find(query = {}) {
                const statuses = query?.status?.$in
                    ? query.status.$in
                    : (typeof query?.status === 'string' ? [query.status] : ['sent', 'running']);
                return commands.filter((c) => statuses.includes(c.status));
            },
            async findOneAndUpdate(filter, update) {
                const found = commands.find(
                    (c) => c._id === filter._id && filter.status.$in.includes(c.status)
                );
                if (!found) return null;
                Object.assign(found, update.$set);
                return found;
            },
            async updateOne(filter, update) {
                const found = commands.find((c) => c._id === filter._id);
                if (found) Object.assign(found, update.$set);
                return { modifiedCount: found ? 1 : 0 };
            }
        },
        CrmMessage: {
            async findOneAndUpdate(filter, update) {
                const found = messages.find(
                    (m) => m._id === filter._id && m.userId === filter.userId && m.status === filter.status
                );
                if (!found) return null;
                Object.assign(found, update.$set);
                return found;
            }
        },
        CrmCampaign: {
            async findById(id) {
                return id === campaignDoc._id ? campaignDoc : null;
            }
        },
        CrmExecutionLog: {
            async updateMany(filter, update) {
                for (const l of logs) {
                    if (l.campaignId === filter.campaignId && filter.status.$in.includes(l.status)) {
                        Object.assign(l, update.$set);
                    }
                }
                return { modifiedCount: 1 };
            },
            async aggregate() {
                const counts = new Map();
                for (const l of logs) counts.set(l.status, (counts.get(l.status) || 0) + 1);
                return Array.from(counts.entries()).map(([k, v]) => ({ _id: k, count: v }));
            }
        },
        CrmCustomer: { async updateMany() { return { modifiedCount: 0 }; } }
    };

    const eventHub = {
        publish(userId, eventName, payload) {
            publishedEvents.push({ userId, eventName, payload });
        }
    };

    const summary = await sweepExpiredAgentCommands({ deviceId: 'dev-1', now, models, eventHub });
    assert.deepEqual(summary, { requeued: 1, expired: 2 });

    // Side-effecting send: expired, NEVER re-queued, CrmMessage marked failed + SSE emitted
    assert.equal(commands[0].status, 'expired');
    assert.equal(commands[0].errorMessage, LEASE_EXPIRED_ERROR_MESSAGE);
    assert.equal(commands[0].leaseUntil, null);
    assert.ok(commands[0].projectionAppliedAt instanceof Date);
    assert.equal(messages[0].status, 'failed');
    assert.equal(messages[0].errorMessage, LEASE_EXPIRED_ERROR_MESSAGE);
    assert.equal(publishedEvents.length, 1);
    assert.equal(publishedEvents[0].eventName, 'message.status');
    assert.equal(publishedEvents[0].payload.status, 'failed');

    // Side-effecting campaign: expired, NEVER re-queued, confirmed success preserved, queued cancelled
    assert.equal(commands[1].status, 'expired');
    assert.equal(campaignDoc.status, 'cancelled');
    assert.equal(campaignDoc.abortedReason, 'command_lease_expired');
    assert.equal(campaignDoc.metrics.successCount, 1);
    assert.equal(campaignDoc.metrics.cancelledCount, 1);
    assert.equal(logs[0].status, 'success');
    assert.equal(logs[1].status, 'cancelled');

    // Safe read-only sync: cleanly re-queued
    assert.equal(commands[2].status, 'queued');
    assert.equal(commands[2].leaseUntil, null);
    assert.equal(commands[2].sentAt, null);
});

// ==========================================
// C-10: Idempotent cloud command result application (200 replay, projection-first, 409 conflict)
// ==========================================

test('C-10: running progress extends leaseUntil and sets receiptAckedAt', async () => {
    const now = new Date('2026-12-18T11:00:00.000Z');
    const command = makeDoc({
        _id: 'cmd-run-1',
        userId: 'user-1',
        deviceId: 'dev-1',
        type: 'START_CAMPAIGN',
        status: 'sent',
        payload: { campaignId: 'camp-run-1' }
    });
    const campaignDoc = makeDoc({
        _id: 'camp-run-1',
        metrics: { totalSent: 0, successCount: 0, failedCount: 0, cancelledCount: 0, unknownCount: 0 }
    });
    const models = {
        CrmCampaign: { async findById() { return campaignDoc; } },
        CrmExecutionLog: { async findOneAndUpdate() { return null; } }
    };

    const res = await applyAgentCommandResult({
        command,
        success: true,
        result: { status: 'running', campaignId: 'camp-run-1', processed: 1, successCount: 1 },
        now,
        models
    });

    assert.equal(res.httpStatus, 200);
    assert.equal(command.status, 'running');
    assert.equal(command.receiptAckedAt.toISOString(), now.toISOString());
    assert.equal(command.leaseUntil.getTime(), now.getTime() + COMMAND_RUNNING_LEASE_MS);
});

test('C-10: failed projection leaves command non-terminal so replay succeeds; subsequent identical replay returns 200 idempotently; conflicting replay returns 409', async () => {
    const t1 = new Date('2026-12-18T11:10:00.000Z');
    const t2 = new Date('2026-12-18T11:10:05.000Z');
    const t3 = new Date('2026-12-18T11:10:10.000Z');

    const command = makeDoc({
        _id: 'cmd-send-10',
        userId: 'user-1',
        deviceId: 'dev-1',
        type: 'zalo.message.send',
        status: 'sent',
        projectionAppliedAt: null,
        payload: { crmMessageId: 'msg-10' }
    });

    let failNextMessageWrite = true;
    let messageWriteCount = 0;
    const messageDoc = {
        _id: 'msg-10',
        userId: 'user-1',
        conversationId: 'conv-10',
        content: 'Hello',
        status: 'queued',
        providerMessageId: '',
        errorMessage: '',
        sentAt: null
    };
    const sseEvents = [];

    const models = {
        CrmMessage: {
            async findOneAndUpdate(_filter, update) {
                if (failNextMessageWrite) {
                    failNextMessageWrite = false;
                    throw new Error('Transient MongoDB timeout');
                }
                messageWriteCount += 1;
                Object.assign(messageDoc, update.$set);
                return messageDoc;
            }
        },
        CrmConversation: {
            async findOneAndUpdate() { return {}; }
        }
    };
    const eventHub = {
        publish(u, name, payload) {
            sseEvents.push({ u, name, payload });
        }
    };

    // Attempt 1: dependent write throws -> command MUST remain non-terminal ('sent')
    await assert.rejects(
        () => applyAgentCommandResult({
            command,
            success: true,
            result: { success: true, messageId: 'zalo-m-10' },
            now: t1,
            models,
            eventHub
        }),
        /Transient MongoDB timeout/
    );
    assert.equal(command.status, 'sent');
    assert.equal(command.projectionAppliedAt, null);
    assert.equal(command.savedCount, 0);

    // Attempt 2 (replay): projection succeeds -> command commits 'succeeded' + projectionAppliedAt
    const second = await applyAgentCommandResult({
        command,
        success: true,
        result: { success: true, messageId: 'zalo-m-10' },
        now: t2,
        models,
        eventHub
    });
    assert.equal(second.httpStatus, 200);
    assert.equal(second.body.success, true);
    assert.equal(second.body.data.replayed, false);
    assert.equal(command.status, 'succeeded');
    assert.equal(command.projectionAppliedAt.toISOString(), t2.toISOString());
    assert.equal(messageDoc.status, 'sent');
    assert.equal(messageDoc.providerMessageId, 'zalo-m-10');
    assert.equal(messageWriteCount, 1);
    assert.equal(sseEvents.length, 1);

    // Attempt 3 (identical replay after response lost): HTTP 200 idempotent ACK, no duplicate writes!
    const third = await applyAgentCommandResult({
        command,
        success: true,
        result: { success: true, messageId: 'zalo-m-10' },
        now: t3,
        models,
        eventHub
    });
    assert.equal(third.httpStatus, 200);
    assert.deepEqual(third.body.data, {
        commandId: 'cmd-send-10',
        status: 'succeeded',
        replayed: true
    });
    assert.equal(messageWriteCount, 1);
    assert.equal(sseEvents.length, 1);

    // Attempt 4 (conflicting replay: succeeded -> failed): rejected with 409!
    const conflict = await applyAgentCommandResult({
        command,
        success: false,
        errorMessage: 'Cannot flip outcome',
        now: t3,
        models,
        eventHub
    });
    assert.equal(conflict.httpStatus, 409);
    assert.equal(conflict.body.success, false);
});

// ==========================================
// C-08: Live Chat send & send-attachment deduplication via clientOperationId
// ==========================================

test('C-08: enqueueLiveChatSendCommand deduplicates retries with the same clientOperationId for send and send-attachment', async () => {
    const messages = [];
    const commands = [];
    let idSeq = 1;

    const models = {
        CrmMessage: {
            async create(doc) {
                const created = { _id: `m-${idSeq++}`, ...doc };
                messages.push(created);
                return created;
            },
            async findOne(filter) {
                return messages.find((m) => m._id === filter._id && m.userId === filter.userId) || null;
            },
            async deleteOne(filter) {
                const idx = messages.findIndex((m) => m._id === filter._id && m.userId === filter.userId);
                if (idx >= 0) messages.splice(idx, 1);
                return { deletedCount: idx >= 0 ? 1 : 0 };
            }
        },
        CrmAgentCommand: {
            async findOne(filter) {
                return commands.find(
                    (c) => c.userId === filter.userId && c.idempotencyKey === filter.idempotencyKey
                ) || null;
            }
        },
        CrmCustomer: {
            async updateOne() { return { modifiedCount: 1 }; }
        }
    };

    const createCommand = async (payload) => {
        const exists = commands.find(
            (c) => c.deviceId === payload.deviceId && c.idempotencyKey === payload.idempotencyKey
        );
        if (exists) {
            const err = new Error('E11000 duplicate key');
            err.code = 11000;
            throw err;
        }
        const created = { _id: `cmd-${idSeq++}`, ...payload };
        commands.push(created);
        return created;
    };

    const conversation = makeDoc({
        _id: 'conv-1',
        accountId: 'acc-1',
        threadId: 'thread-1',
        threadType: 'user',
        customerId: 'cust-1'
    });
    const activeDevice = { _id: 'dev-1' };

    const first = await enqueueLiveChatSendCommand({
        kind: 'send',
        userId: 'user-1',
        subscriptionId: 'sub-1',
        conversation,
        activeDevice,
        content: 'Xin chao',
        clientOperationId: '  flutter_1700000000001  ',
        models,
        eventHub: { publish() {} },
        createCommand
    });
    assert.equal(first.deduplicated, false);
    assert.equal(messages.length, 1);
    assert.equal(commands.length, 1);

    // Retry with same clientOperationId -> returns existing message & command, NO duplicate!
    const retry = await enqueueLiveChatSendCommand({
        kind: 'send',
        userId: 'user-1',
        subscriptionId: 'sub-1',
        conversation,
        activeDevice,
        content: 'Xin chao',
        clientOperationId: 'flutter_1700000000001',
        models,
        eventHub: { publish() {} },
        createCommand
    });
    assert.equal(retry.deduplicated, true);
    assert.equal(retry.message._id, first.message._id);
    assert.equal(retry.command._id, first.command._id);
    assert.equal(messages.length, 1);
    assert.equal(commands.length, 1);

    // Attachment send with its own clientOperationId also deduplicates cleanly
    const attach1 = await enqueueLiveChatSendCommand({
        kind: 'send-attach',
        userId: 'user-1',
        subscriptionId: 'sub-1',
        conversation,
        activeDevice,
        content: 'Brochure',
        messageType: 'file',
        attachments: ['https://example.com/a.pdf'],
        clientOperationId: 'flutter_attach_1',
        models,
        eventHub: { publish() {} },
        createCommand
    });
    const attach2 = await enqueueLiveChatSendCommand({
        kind: 'send-attach',
        userId: 'user-1',
        subscriptionId: 'sub-1',
        conversation,
        activeDevice,
        content: 'Brochure',
        messageType: 'file',
        attachments: ['https://example.com/a.pdf'],
        clientOperationId: 'flutter_attach_1',
        models,
        eventHub: { publish() {} },
        createCommand
    });
    assert.equal(attach1.deduplicated, false);
    assert.equal(attach2.deduplicated, true);
    assert.equal(attach2.command._id, attach1.command._id);
    assert.equal(messages.length, 2);
    assert.equal(commands.length, 2);
});

// ==========================================
// C-12: Durable launchOperationId for scheduled campaigns (create & start idempotency)
// ==========================================

test('C-12: CrmCampaign schema accepts optional launchOperationId and stays backward compatible', () => {
    const legacy = new CrmCampaign({
        userId: new mongoose.Types.ObjectId(),
        name: 'Legacy',
        templateId: new mongoose.Types.ObjectId()
    });
    assert.equal(legacy.validateSync(), undefined);
    assert.equal(legacy.launchOperationId, undefined);

    const withOp = new CrmCampaign({
        userId: new mongoose.Types.ObjectId(),
        name: 'Scheduled',
        templateId: new mongoose.Types.ObjectId(),
        launchOperationId: 'sched-op-123'
    });
    assert.equal(withOp.validateSync(), undefined);
    assert.equal(withOp.launchOperationId, 'sched-op-123');
});

test('C-12: createOrReuseCrmCampaign and startOrReconcileCrmCampaign reconcile retries with the same launchOperationId without duplicating campaigns or commands', async () => {
    const campaigns = [];
    const logs = [];
    const commands = [];
    let idSeq = 1;

    const models = {
        CrmTemplate: {
            async findOne(filter) {
                return filter._id === 'tpl-1' && filter.userId === 'user-1'
                    ? { _id: 'tpl-1', body: 'Xin chao {{name}}' }
                    : null;
            }
        },
        CrmDevice: {
            async findOne(filter) {
                return filter.userId === 'user-1' ? { _id: 'dev-1', status: 'active' } : null;
            }
        },
        CrmCustomer: {
            async find() { return []; }
        },
        CrmCampaign: {
            async findOne(filter) {
                return campaigns.find((c) => {
                    if (filter.userId && c.userId !== filter.userId) return false;
                    if (filter._id && c._id !== filter._id) return false;
                    if (filter.launchOperationId && c.launchOperationId !== filter.launchOperationId) return false;
                    return true;
                }) || null;
            },
            async create(doc) {
                const created = makeDoc({
                    _id: `camp-${idSeq++}`,
                    status: 'draft',
                    metrics: { totalTargets: 0, totalSent: 0, successCount: 0, failedCount: 0, cancelledCount: 0, unknownCount: 0 },
                    ...doc
                });
                campaigns.push(created);
                return created;
            }
        },
        CrmExecutionLog: {
            async insertMany(docs) {
                logs.push(...docs);
                return docs;
            }
        },
        CrmAgentCommand: {
            async findOne(filter) {
                return commands.find(
                    (c) => c.userId === filter.userId
                        && c.type === filter.type
                        && c.idempotencyKey === filter.idempotencyKey
                ) || null;
            }
        }
    };

    const createCommand = async (payload) => {
        const created = { _id: `cmd-${idSeq++}`, ...payload };
        commands.push(created);
        return created;
    };

    // 1. Create with launchOperationId
    const c1 = await createOrReuseCrmCampaign({
        userId: 'user-1',
        body: {
            name: 'Scheduled Launch',
            templateId: 'tpl-1',
            manualRecipients: [{ phone: '0901', name: 'An' }],
            launchOperationId: 'sched-launch-001'
        },
        models
    });
    assert.equal(c1.httpStatus, 200);
    assert.equal(campaigns.length, 1);

    // 2. Retry create with same launchOperationId -> returns SAME campaign
    const c2 = await createOrReuseCrmCampaign({
        userId: 'user-1',
        body: {
            name: 'Scheduled Launch',
            templateId: 'tpl-1',
            manualRecipients: [{ phone: '0901', name: 'An' }],
            launchOperationId: 'sched-launch-001'
        },
        models
    });
    assert.equal(c2.httpStatus, 200);
    assert.equal(c2.body.deduplicated, true);
    assert.equal(c2.body.data._id, c1.body.data._id);
    assert.equal(campaigns.length, 1);

    // 3. Start campaign first time
    const s1 = await startOrReconcileCrmCampaign({
        userId: 'user-1',
        subscriptionId: 'sub-1',
        campaignId: c1.body.data._id,
        body: { launchOperationId: 'sched-launch-001' },
        models,
        createCommand
    });
    assert.equal(s1.httpStatus, 200);
    assert.equal(campaigns[0].status, 'running');
    assert.equal(logs.length, 1);
    assert.equal(commands.length, 1);

    // 4. Retry start with same launchOperationId while running -> 200 idempotent, NO duplicate logs/commands!
    const s2 = await startOrReconcileCrmCampaign({
        userId: 'user-1',
        subscriptionId: 'sub-1',
        campaignId: c1.body.data._id,
        body: { launchOperationId: 'sched-launch-001' },
        models,
        createCommand
    });
    assert.equal(s2.httpStatus, 200);
    assert.equal(s2.body.data.deduplicated, true);
    assert.equal(s2.body.data.agentCommand._id, s1.body.data.agentCommand._id);
    assert.equal(logs.length, 1);
    assert.equal(commands.length, 1);

    // 5. Retry start after campaign completed with same launchOperationId -> still 200 idempotent!
    campaigns[0].status = 'completed';
    const s3 = await startOrReconcileCrmCampaign({
        userId: 'user-1',
        subscriptionId: 'sub-1',
        campaignId: c1.body.data._id,
        body: { launchOperationId: 'sched-launch-001' },
        models,
        createCommand
    });
    assert.equal(s3.httpStatus, 200);
    assert.equal(s3.body.data.deduplicated, true);

    // 6. Start without matching launchOperationId on running/completed -> still 400!
    const sBad = await startOrReconcileCrmCampaign({
        userId: 'user-1',
        subscriptionId: 'sub-1',
        campaignId: c1.body.data._id,
        body: {},
        models,
        createCommand
    });
    assert.equal(sBad.httpStatus, 400);
});
