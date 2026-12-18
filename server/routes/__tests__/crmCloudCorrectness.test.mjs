import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CrmExecutionLog from '../../models/CrmExecutionLog.js';
import CrmCampaign from '../../models/CrmCampaign.js';
import {
    finalizeCampaignFromAgentResult,
    mapAgentExecutionStatus,
    prepareGroupSummaryBatch,
    upsertConversationFromInbound
} from '../crm.js';

function createInMemoryCampaignModels(initialLogs = [], initialCampaign = null) {
    const logs = initialLogs.map((log, idx) => ({ _id: log._id || `log-${idx + 1}`, ...log }));
    const customerUpdates = [];
    const campaignDoc = initialCampaign
        ? {
            ...initialCampaign,
            metrics: { ...(initialCampaign.metrics || {}) },
            savedCount: 0,
            async save() {
                this.savedCount += 1;
                return this;
            }
        }
        : null;

    const matchesFilter = (doc, filter) => {
        for (const [key, expected] of Object.entries(filter)) {
            if (key === '$or' && Array.isArray(expected)) {
                if (!expected.some((clause) => matchesFilter(doc, clause))) return false;
            } else if (expected && typeof expected === 'object' && Array.isArray(expected.$in)) {
                if (!expected.$in.includes(doc[key])) return false;
            } else if (String(doc[key]) !== String(expected)) {
                return false;
            }
        }
        return true;
    };

    const models = {
        CrmCampaign: {
            async findById(id) {
                return campaignDoc && String(campaignDoc._id) === String(id) ? campaignDoc : null;
            }
        },
        CrmExecutionLog: {
            async findOneAndUpdate(filter, update) {
                const found = logs.find((log) => matchesFilter(log, filter));
                if (!found) return null;
                Object.assign(found, update.$set || {});
                return found;
            },
            async create(doc) {
                const created = { _id: `log-${logs.length + 1}`, ...doc };
                logs.push(created);
                return created;
            },
            async updateMany(filter, update) {
                let modifiedCount = 0;
                for (const log of logs) {
                    if (matchesFilter(log, filter)) {
                        Object.assign(log, update.$set || {});
                        modifiedCount += 1;
                    }
                }
                return { modifiedCount };
            },
            async aggregate(pipeline) {
                const matchStage = pipeline.find((stage) => stage.$match)?.$match || {};
                const counts = new Map();
                for (const log of logs) {
                    if (!matchesFilter(log, matchStage)) continue;
                    counts.set(log.status, (counts.get(log.status) || 0) + 1);
                }
                return Array.from(counts.entries()).map(([status, count]) => ({ _id: status, count }));
            }
        },
        CrmCustomer: {
            async updateMany(filter, update) {
                customerUpdates.push({ filter, update });
                return { modifiedCount: 1 };
            }
        }
    };

    return { models, logs, campaignDoc, customerUpdates };
}

function createInMemoryInboundModels({
    conversations = [],
    messages = [],
    customers = [],
    groups = [],
    failCreateWithDuplicateOnce = false
} = {}) {
    let nextId = 1;
    let triggerDuplicate = failCreateWithDuplicateOnce;
    const convList = conversations.map((c) => ({ ...c }));
    const msgList = messages.map((m) => ({ ...m }));
    const custList = customers.map((c) => ({
        ...c,
        savedCount: 0,
        async save() {
            this.savedCount += 1;
            return this;
        }
    }));
    const groupList = groups.map((g) => ({
        ...g,
        savedCount: 0,
        async save() {
            this.savedCount += 1;
            return this;
        }
    }));

    const findConv = (filter) => convList.find((c) => (
        String(c.userId) === String(filter.userId)
        && c.accountId === filter.accountId
        && c.threadId === filter.threadId
        && c.threadType === filter.threadType
    )) || null;

    const models = {
        CrmZaloGroup: {
            async findOne(filter) {
                return groupList.find((g) => (
                    String(g.userId) === String(filter.userId)
                    && g.accountId === filter.accountId
                    && g.groupId === filter.groupId
                )) || null;
            }
        },
        CrmCustomer: {
            async findOne(filter) {
                return custList.find((c) => {
                    if (String(c.userId) !== String(filter.userId)) return false;
                    if (Array.isArray(filter.$or)) {
                        return filter.$or.some((clause) => (
                            (clause.zaloThreadId && c.zaloThreadId === clause.zaloThreadId)
                            || (clause.zaloUserId && c.zaloUserId === clause.zaloUserId)
                        ));
                    }
                    return true;
                }) || null;
            }
        },
        CrmConversation: {
            async findById(id) {
                return convList.find((c) => String(c._id) === String(id)) || null;
            },
            async findOne(filter) {
                return findConv(filter);
            },
            async findOneAndUpdate(filter, update, options = {}) {
                let conv = findConv(filter);
                if (!conv) {
                    if (!options.upsert) return null;
                    conv = {
                        _id: `conv-${nextId++}`,
                        unreadCount: 0,
                        lastMessagePreview: '',
                        lastMessageAt: null,
                        lastInboundAt: null,
                        ...(update.$setOnInsert || {})
                    };
                    convList.push(conv);
                }
                if (update.$set) {
                    Object.assign(conv, update.$set);
                }
                if (update.$inc) {
                    for (const [field, delta] of Object.entries(update.$inc)) {
                        conv[field] = (Number(conv[field]) || 0) + Number(delta);
                    }
                }
                return conv;
            }
        },
        CrmMessage: {
            async findOne(filter) {
                return msgList.find((m) => (
                    String(m.userId) === String(filter.userId)
                    && m.accountId === filter.accountId
                    && m.providerMessageId === filter.providerMessageId
                )) || null;
            },
            async create(doc) {
                if (triggerDuplicate) {
                    triggerDuplicate = false;
                    const err = new Error('E11000 duplicate key error');
                    err.code = 11000;
                    throw err;
                }
                if (doc.providerMessageId) {
                    const exists = msgList.find((m) => (
                        String(m.userId) === String(doc.userId)
                        && m.accountId === doc.accountId
                        && m.providerMessageId === doc.providerMessageId
                    ));
                    if (exists) {
                        const err = new Error('E11000 duplicate key error');
                        err.code = 11000;
                        throw err;
                    }
                }
                const created = { _id: `msg-${nextId++}`, ...doc };
                msgList.push(created);
                return created;
            }
        }
    };

    return { models, convList, msgList, custList, groupList };
}

// ==========================================
// R-01 / C-07: Campaign unknown status & partial-failure metrics preservation
// ==========================================

test('R-01: CrmExecutionLog schema accepts unknown status and mapAgentExecutionStatus maps unknown -> unknown', () => {
    const statusEnum = CrmExecutionLog.schema.path('status').enumValues;
    assert.ok(statusEnum.includes('unknown'));

    const doc = new CrmExecutionLog({
        userId: new mongoose.Types.ObjectId(),
        status: 'unknown'
    });
    assert.equal(doc.validateSync(), undefined);

    assert.equal(mapAgentExecutionStatus('unknown'), 'unknown');
    assert.equal(mapAgentExecutionStatus('succeeded'), 'success');
    assert.equal(mapAgentExecutionStatus('success'), 'success');
    assert.equal(mapAgentExecutionStatus('failed'), 'failed');
    assert.equal(mapAgentExecutionStatus('cancelled'), 'cancelled');
    assert.equal(mapAgentExecutionStatus('running'), 'running');
    assert.equal(mapAgentExecutionStatus('anything-else'), 'queued');
});

test('R-01: CrmCampaign schema supports optional unknownCount, abortedReason, inFlightRecipient and stays backward-compatible', () => {
    const legacyDoc = new CrmCampaign({
        userId: new mongoose.Types.ObjectId(),
        name: 'Legacy Campaign',
        templateId: new mongoose.Types.ObjectId()
    });
    assert.equal(legacyDoc.validateSync(), undefined);
    assert.equal(legacyDoc.metrics.unknownCount, 0);
    assert.equal(legacyDoc.abortedReason, '');
    assert.equal(legacyDoc.inFlightRecipient, null);

    const newDoc = new CrmCampaign({
        userId: new mongoose.Types.ObjectId(),
        name: 'Aborted Campaign',
        templateId: new mongoose.Types.ObjectId(),
        metrics: { totalTargets: 5, totalSent: 3, successCount: 2, failedCount: 0, unknownCount: 1, cancelledCount: 2 },
        abortedReason: 'agent_timeout',
        inFlightRecipient: { phone: '0900000003', customerId: 'cust-3' }
    });
    assert.equal(newDoc.validateSync(), undefined);
    assert.equal(newDoc.metrics.unknownCount, 1);
    assert.equal(newDoc.abortedReason, 'agent_timeout');
    assert.deepEqual(newDoc.inFlightRecipient, { phone: '0900000003', customerId: 'cust-3' });
});

test('R-01: partial campaign failure/timeout preserves confirmed successCount, persists unknown status, and only cancels queued/running logs', async () => {
    const campaignId = 'camp-1';
    const { models, logs, campaignDoc } = createInMemoryCampaignModels(
        [
            { campaignId, recipientPhone: '0901', status: 'queued' },
            { campaignId, recipientPhone: '0902', status: 'queued' },
            { campaignId, recipientPhone: '0903', status: 'running' },
            { campaignId, recipientPhone: '0904', status: 'queued' },
            { campaignId, recipientPhone: '0905', status: 'queued' }
        ],
        {
            _id: campaignId,
            name: 'Flash Sale',
            channel: 'zalo',
            selectedAccountId: 'acc-1',
            templateId: 'tpl-1',
            status: 'running',
            metrics: { totalTargets: 5, totalSent: 0, successCount: 0, failedCount: 0, cancelledCount: 0, unknownCount: 0 }
        }
    );

    const finalized = await finalizeCampaignFromAgentResult({
        command: {
            userId: 'user-1',
            deviceId: 'dev-1',
            type: 'START_CAMPAIGN',
            payload: {
                campaignId,
                message: 'Xin chao {{name}}',
                recipients: [
                    { customerId: 'c1', phone: '0901', name: 'A' },
                    { customerId: 'c2', phone: '0902', name: 'B' },
                    { customerId: 'c3', phone: '0903', name: 'C' },
                    { customerId: 'c4', phone: '0904', name: 'D' },
                    { customerId: 'c5', phone: '0905', name: 'E' }
                ]
            }
        },
        success: false,
        errorMessage: 'Command timed out after 30m',
        result: {
            abortedReason: 'zalo_session_disconnected',
            unknownCount: 1,
            inFlightRecipient: { customerId: 'c3', phone: '0903', name: 'C' },
            results: [
                { customerId: 'c1', phone: '0901', status: 'success', messageId: 'm1' },
                { customerId: 'c2', phone: '0902', status: 'failed', error: 'User blocked' },
                { customerId: 'c3', phone: '0903', status: 'unknown', error: 'Disconnected mid-send' }
            ]
        },
        models
    });

    assert.equal(finalized.status, 'cancelled');
    assert.equal(finalized.abortedReason, 'zalo_session_disconnected');
    assert.deepEqual(finalized.inFlightRecipient, { customerId: 'c3', phone: '0903', name: 'C' });

    // Confirmed metrics are preserved — NEVER overwritten with zeros!
    assert.deepEqual(finalized.metrics, {
        totalSent: 3,
        totalTargets: 5,
        successCount: 1,
        failedCount: 1,
        unknownCount: 1,
        cancelledCount: 2
    });

    // Resolved logs were NOT overwritten by cancelled; only remaining queued logs became cancelled.
    const statusByPhone = Object.fromEntries(logs.map((l) => [l.recipientPhone, l.status]));
    assert.deepEqual(statusByPhone, {
        '0901': 'success',
        '0902': 'failed',
        '0903': 'unknown',
        '0904': 'cancelled',
        '0905': 'cancelled'
    });
    assert.equal(logs.find((l) => l.recipientPhone === '0903').failedAt, null);
    assert.equal(logs.find((l) => l.recipientPhone === '0903').sentAt, null);
    assert.equal(campaignDoc.savedCount, 1);
});

test('R-01: crash/timeout with empty results preserves previously persisted intermediate execution logs and marks inFlightRecipient unknown', async () => {
    const campaignId = 'camp-2';
    const { models, logs } = createInMemoryCampaignModels(
        [
            { campaignId, recipientPhone: '0901', status: 'success' },
            { campaignId, recipientPhone: '0902', status: 'success' },
            { campaignId, recipientPhone: '0903', status: 'running' },
            { campaignId, recipientPhone: '0904', status: 'queued' }
        ],
        {
            _id: campaignId,
            name: 'Crash Test',
            channel: 'zalo',
            status: 'running',
            metrics: { totalTargets: 4, totalSent: 2, successCount: 2, failedCount: 0, cancelledCount: 0, unknownCount: 0 }
        }
    );

    const finalized = await finalizeCampaignFromAgentResult({
        command: {
            userId: 'user-1',
            deviceId: 'dev-1',
            type: 'START_CAMPAIGN',
            payload: { campaignId, recipients: [] }
        },
        success: false,
        errorMessage: 'Agent heartbeat lost',
        result: {
            abortedReason: 'agent_crashed',
            inFlightRecipient: { phone: '0903' }
        },
        models
    });

    assert.equal(finalized.metrics.successCount, 2);
    assert.equal(finalized.metrics.unknownCount, 1);
    assert.equal(finalized.metrics.cancelledCount, 1);
    assert.equal(finalized.metrics.totalSent, 3);
    assert.deepEqual(
        Object.fromEntries(logs.map((l) => [l.recipientPhone, l.status])),
        { '0901': 'success', '0902': 'success', '0903': 'unknown', '0904': 'cancelled' }
    );
});

// ==========================================
// R-05 / C-04: Group AI summary route batching & accurate watermark
// ==========================================

test('R-05: prepareGroupSummaryBatch sorts oldest-first, packs >18,000 chars contiguously, and keeps coveredTo at last included message', () => {
    const baseMs = Date.parse('2026-10-05T08:00:00.000Z');
    // Unsorted rawMessages totaling >18,000 chars (7 messages * ~3,500 chars each = ~24,500 chars)
    const rawMessages = [
        { id: 'm7', senderName: 'U7', content: `7:${'x'.repeat(3500)}`, sentAt: new Date(baseMs + 7 * 60_000).toISOString() },
        { id: 'm2', senderName: 'U2', content: `2:${'x'.repeat(3500)}`, sentAt: new Date(baseMs + 2 * 60_000).toISOString() },
        { id: 'm1', senderName: 'U1', content: `1:${'x'.repeat(3500)}`, sentAt: new Date(baseMs + 1 * 60_000).toISOString() },
        { id: 'm5', senderName: 'U5', content: `5:${'x'.repeat(3500)}`, sentAt: new Date(baseMs + 5 * 60_000).toISOString() },
        { id: 'm4', senderName: 'U4', content: `4:${'x'.repeat(3500)}`, sentAt: new Date(baseMs + 4 * 60_000).toISOString() },
        { id: 'm3', senderName: 'U3', content: `3:${'x'.repeat(3500)}`, sentAt: new Date(baseMs + 3 * 60_000).toISOString() },
        { id: 'm6', senderName: 'U6', content: `6:${'x'.repeat(3500)}`, sentAt: new Date(baseMs + 6 * 60_000).toISOString() }
    ];

    const batch = prepareGroupSummaryBatch({
        group: { name: 'VIP Group', groupId: 'grp-1' },
        rawMessages
    });

    // 5 messages * ~3,535 chars = ~17,675 <= 18,000; 6th overflows -> strictly 5 included, 2 remaining.
    assert.equal(batch.includedCount, 5);
    assert.equal(batch.remainingCount, 2);
    assert.equal(batch.lastIncludedMessageId, 'm5');
    assert.equal(batch.coveredFrom.toISOString(), new Date(baseMs + 1 * 60_000).toISOString());
    assert.equal(batch.coveredTo.toISOString(), new Date(baseMs + 5 * 60_000).toISOString());
    assert.notEqual(batch.coveredTo.toISOString(), new Date(baseMs + 7 * 60_000).toISOString());
});

// ==========================================
// N-02: Cloud inbound message deduplication & out-of-order timestamp guard
// ==========================================

test('N-02: replaying an existing providerMessageId does NOT double-increment unreadCount or rewind lastMessagePreview', async () => {
    const { models, convList, msgList } = createInMemoryInboundModels();
    const t1 = '2026-10-01T10:00:00.000Z';
    const t2 = '2026-10-01T10:05:00.000Z';

    // First message arrives
    const first = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        event: {
            accountId: 'acc-1',
            threadId: 'cust-thread-1',
            threadType: 'user',
            senderId: 'cust-thread-1',
            senderName: 'Khach A',
            content: 'Tin nhan 1',
            providerMessageId: 'pmsg-1',
            timestamp: t1
        },
        models
    });
    assert.equal(first.duplicate, undefined);
    assert.equal(first.conversation.unreadCount, 1);
    assert.equal(first.conversation.lastMessagePreview, 'Tin nhan 1');

    // Second newer message arrives
    const second = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        event: {
            accountId: 'acc-1',
            threadId: 'cust-thread-1',
            threadType: 'user',
            senderId: 'cust-thread-1',
            senderName: 'Khach A',
            content: 'Tin nhan 2 moi hon',
            providerMessageId: 'pmsg-2',
            timestamp: t2
        },
        models
    });
    assert.equal(second.conversation.unreadCount, 2);
    assert.equal(second.conversation.lastMessagePreview, 'Tin nhan 2 moi hon');
    assert.equal(second.conversation.lastMessageAt.toISOString(), t2);

    // Replay the older message (pmsg-1) -> MUST be deduplicated BEFORE unreadCount or preview changes!
    const replay = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        event: {
            accountId: 'acc-1',
            threadId: 'cust-thread-1',
            threadType: 'user',
            senderId: 'cust-thread-1',
            senderName: 'Khach A',
            content: 'Tin nhan 1',
            providerMessageId: 'pmsg-1',
            timestamp: t1
        },
        models
    });

    assert.equal(replay.duplicate, true);
    assert.equal(replay.ignored, false);
    assert.equal(convList[0].unreadCount, 2);
    assert.equal(convList[0].lastMessagePreview, 'Tin nhan 2 moi hon');
    assert.equal(convList[0].lastMessageAt.toISOString(), t2);
    assert.equal(msgList.length, 2);
});

test('N-02: out-of-order older NEW message does NOT rewind lastMessagePreview or lastMessageAt', async () => {
    const { models, convList, msgList } = createInMemoryInboundModels({
        conversations: [{
            _id: 'conv-existing',
            userId: 'user-1',
            accountId: 'acc-1',
            threadId: 'cust-thread-2',
            threadType: 'user',
            displayName: 'Khach B',
            lastMessagePreview: 'Tin moi nhat',
            lastMessageAt: new Date('2026-10-01T12:00:00.000Z'),
            lastInboundAt: new Date('2026-10-01T12:00:00.000Z'),
            unreadCount: 1
        }]
    });

    const olderNew = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        event: {
            accountId: 'acc-1',
            threadId: 'cust-thread-2',
            threadType: 'user',
            senderId: 'cust-thread-2',
            content: 'Tin cu bi tre mang',
            providerMessageId: 'pmsg-old-new',
            timestamp: '2026-10-01T11:30:00.000Z'
        },
        models
    });

    assert.equal(olderNew.duplicate, undefined);
    assert.equal(msgList.length, 1);
    assert.equal(convList[0].unreadCount, 2);
    assert.equal(convList[0].lastMessagePreview, 'Tin moi nhat');
    assert.equal(convList[0].lastMessageAt.toISOString(), '2026-10-01T12:00:00.000Z');
    assert.equal(convList[0].lastInboundAt.toISOString(), '2026-10-01T12:00:00.000Z');
});

test('N-02: concurrent E11000 duplicate race aborts BEFORE incrementing unreadCount or changing preview', async () => {
    const { models, convList } = createInMemoryInboundModels({
        conversations: [{
            _id: 'conv-race',
            userId: 'user-1',
            accountId: 'acc-1',
            threadId: 'cust-race',
            threadType: 'user',
            lastMessagePreview: 'Existing preview',
            lastMessageAt: new Date('2026-10-01T12:00:00.000Z'),
            unreadCount: 1
        }],
        failCreateWithDuplicateOnce: true
    });

    const res = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        event: {
            accountId: 'acc-1',
            threadId: 'cust-race',
            threadType: 'user',
            senderId: 'cust-race',
            content: 'Concurrent duplicate',
            providerMessageId: 'pmsg-race-1',
            timestamp: '2026-10-01T12:01:00.000Z'
        },
        models
    });

    assert.equal(res.duplicate, true);
    assert.equal(convList[0].unreadCount, 1);
    assert.equal(convList[0].lastMessagePreview, 'Existing preview');
});

test('N-02: explicit unreadCountDelta=0 is preserved (never turned into 1) for both metadata-only and full-content events', async () => {
    const { models, convList } = createInMemoryInboundModels();

    const meta = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        event: {
            accountId: 'acc-1',
            threadId: 'thread-meta',
            threadType: 'user',
            localFirst: true,
            lastMessagePreview: 'Self sent preview',
            unreadCountDelta: 0,
            lastMessageAt: '2026-10-01T13:00:00.000Z'
        },
        models
    });
    assert.equal(meta.metadataOnly, true);
    assert.equal(meta.conversation.unreadCount, 0);

    // Out-of-order older metadata event must also NOT rewind preview
    await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        event: {
            accountId: 'acc-1',
            threadId: 'thread-meta',
            threadType: 'user',
            localFirst: true,
            lastMessagePreview: 'Older preview',
            unreadCountDelta: 0,
            lastMessageAt: '2026-10-01T12:00:00.000Z'
        },
        models
    });
    assert.equal(convList[0].lastMessagePreview, 'Self sent preview');
    assert.equal(convList[0].unreadCount, 0);

    const full = await upsertConversationFromInbound({
        userId: 'user-1',
        deviceId: 'dev-1',
        event: {
            accountId: 'acc-1',
            threadId: 'thread-full-zero',
            threadType: 'user',
            senderId: 'thread-full-zero',
            content: 'Synced already-read message',
            providerMessageId: 'pmsg-read-0',
            unreadCountDelta: 0,
            timestamp: '2026-10-01T13:05:00.000Z'
        },
        models
    });
    assert.equal(full.conversation.unreadCount, 0);
});
