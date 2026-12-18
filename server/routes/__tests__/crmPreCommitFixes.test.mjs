import test from 'node:test';
import assert from 'node:assert/strict';

import {
    createOrReuseCrmCampaign,
    startOrReconcileCrmCampaign,
    finalizeCampaignFromAgentResult,
    sweepExpiredAgentCommands
} from '../crm.js';

function makeDoc(initial) {
    return {
        ...initial,
        async save() {
            return this;
        }
    };
}

test('H-01: bulk campaign rejects raw local attachment paths and resolves owned B2 temp keys to presigned HTTPS GET URLs', async () => {
    const template = { _id: 'tpl-1', userId: 'user-1', content: 'Xin chao' };
    const createdCampaigns = [];
    const createdCommands = [];
    const models = {
        CrmTemplate: { async findOne() { return template; } },
        CrmCampaign: {
            async findOne(q) {
                if (q._id) return createdCampaigns.find((c) => c._id === q._id) || null;
                return null;
            },
            async create(doc) {
                const saved = makeDoc({
                    _id: 'camp-att-1',
                    status: 'draft',
                    metrics: { totalTargets: 0, totalSent: 0, successCount: 0, failedCount: 0, cancelledCount: 0, unknownCount: 0 },
                    ...doc
                });
                createdCampaigns.push(saved);
                return saved;
            }
        },
        CrmDevice: { async findOne() { return { _id: 'dev-1', status: 'active' }; } },
        CrmCustomer: { async find() { return []; } },
        CrmExecutionLog: { async insertMany() { return []; } },
        CrmAgentCommand: { async findOne() { return null; } }
    };

    // 1. Raw Windows local path rejected at create
    const badCreate = await createOrReuseCrmCampaign({
        userId: 'user-1',
        body: {
            name: 'Bad Campaign',
            templateId: 'tpl-1',
            manualRecipients: [{ phone: '0901', name: 'A' }],
            attachments: ['C:\\Users\\Alice\\Desktop\\brochure.pdf']
        },
        models
    });
    assert.equal(badCreate.httpStatus, 400);

    // 2. Owner-scoped B2 temp key accepted at create and resolved to presigned HTTPS URL + tempAttachmentKeys on start
    const tempKey = 'crm-temp-attachments/user-1/abc123_brochure.pdf';
    const goodCreate = await createOrReuseCrmCampaign({
        userId: 'user-1',
        body: {
            name: 'Good Campaign',
            templateId: 'tpl-1',
            manualRecipients: [{ phone: '0901', name: 'A' }],
            attachments: [tempKey]
        },
        models
    });
    assert.equal(goodCreate.httpStatus, 200);

    const startRes = await startOrReconcileCrmCampaign({
        userId: 'user-1',
        subscriptionId: 'sub-1',
        campaignId: 'camp-att-1',
        body: {},
        models,
        createCommand: async (cmd) => {
            createdCommands.push(cmd);
            return { _id: 'cmd-att-1', ...cmd };
        },
        storage: {
            async headFile(key) { return { exists: key === tempKey, size: 1024 }; },
            async generatePresignedDownloadUrl(key) { return `https://b2.example.test/${key}?sig=ok`; }
        }
    });
    assert.equal(startRes.httpStatus, 200);
    assert.equal(createdCommands.length, 1);
    assert.deepEqual(createdCommands[0].payload.attachments, [`https://b2.example.test/${tempKey}?sig=ok`]);
    assert.deepEqual(createdCommands[0].payload.tempAttachmentKeys, [tempKey]);
});

test('H-02: finalizeCampaignFromAgentResult matches agent inFlightRecipient.recipientId and marks it unknown (not cancelled)', async () => {
    const campaign = makeDoc({
        _id: 'camp-h02',
        name: 'Crash Campaign',
        channel: 'zalo',
        status: 'running',
        metrics: { totalTargets: 3, totalSent: 1, successCount: 1, failedCount: 0, cancelledCount: 0, unknownCount: 0 }
    });
    const logs = [
        { campaignId: 'camp-h02', recipientPhone: '0901', status: 'success' },
        { campaignId: 'camp-h02', recipientPhone: '0902', status: 'queued' },
        { campaignId: 'camp-h02', recipientPhone: '0903', status: 'queued' }
    ];

    const matchesFilter = (log, filter) => {
        if (filter.campaignId && log.campaignId !== filter.campaignId) return false;
        if (filter.status?.$in && !filter.status.$in.includes(log.status)) return false;
        if (filter.$or) {
            return filter.$or.some((clause) =>
                (clause.recipientPhone && log.recipientPhone === clause.recipientPhone)
                || (clause.recipientId && log.recipientId === clause.recipientId)
                || (clause.customerId && log.customerId === clause.customerId)
            );
        }
        return true;
    };

    const models = {
        CrmCampaign: { async findById() { return campaign; } },
        CrmExecutionLog: {
            async findOneAndUpdate(filter, update) {
                const found = logs.find((l) => matchesFilter(l, filter));
                if (!found) return null;
                Object.assign(found, update.$set);
                return found;
            },
            async updateMany(filter, update) {
                for (const l of logs) {
                    if (matchesFilter(l, filter)) Object.assign(l, update.$set);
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

    await finalizeCampaignFromAgentResult({
        command: { _id: 'cmd-h02', userId: 'user-1', payload: { campaignId: 'camp-h02', recipients: [{ phone: '0901' }, { phone: '0902' }, { phone: '0903' }] } },
        success: false,
        result: {
            abortedReason: 'agent_crashed_mid_campaign',
            inFlightRecipient: { index: 1, recipientId: '0902', startedAt: '2026-12-18T10:00:00.000Z' }
        },
        errorMessage: 'Agent crashed',
        models
    });

    assert.equal(logs[0].status, 'success');
    assert.equal(logs[1].status, 'unknown', 'in-flight recipient matched via recipientId must be unknown, NOT cancelled');
    assert.equal(logs[2].status, 'cancelled');
    assert.equal(campaign.metrics.successCount, 1);
    assert.equal(campaign.metrics.unknownCount, 1);
    assert.equal(campaign.metrics.cancelledCount, 1);
});

test('M-03: sweepExpiredAgentCommands fails CrmMessage, publishes SSE, and cleans B2 tempAttachmentKeys for expired unclaimed queued commands', async () => {
    const now = new Date('2026-12-18T12:00:00.000Z');
    const tempKey = 'crm-temp-attachments/user-1/stale_photo.png';
    const commands = [
        {
            _id: 'cmd-q-1',
            userId: 'user-1',
            deviceId: 'dev-1',
            type: 'zalo.message.send',
            status: 'queued',
            expiresAt: new Date(now.getTime() - 60000),
            payload: { crmMessageId: 'msg-q-1', tempAttachmentKeys: [tempKey] }
        }
    ];
    const messages = [
        { _id: 'msg-q-1', userId: 'user-1', conversationId: 'conv-q-1', status: 'queued', errorMessage: '' }
    ];
    const published = [];
    const deletedKeys = [];

    const models = {
        CrmAgentCommand: {
            async find(query = {}) {
                const statuses = query?.status?.$in || [];
                return commands.filter((c) => statuses.includes(c.status));
            },
            async findOneAndUpdate(filter, update) {
                const found = commands.find((c) => c._id === filter._id && filter.status.$in.includes(c.status));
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
                const found = messages.find((m) => m._id === filter._id && m.userId === filter.userId && m.status === filter.status);
                if (!found) return null;
                Object.assign(found, update.$set);
                return found;
            }
        }
    };

    const summary = await sweepExpiredAgentCommands({
        deviceId: 'dev-1',
        now,
        models,
        eventHub: { publish(userId, event, payload) { published.push({ userId, event, payload }); } },
        storage: { async deleteFile(key) { deletedKeys.push(key); } }
    });

    assert.deepEqual(summary, { requeued: 0, expired: 1 });
    assert.equal(commands[0].status, 'expired');
    assert.equal(messages[0].status, 'failed');
    assert.equal(published.length, 1);
    assert.equal(published[0].event, 'message.status');
    assert.equal(published[0].payload.status, 'failed');
    assert.deepEqual(deletedKeys, [tempKey]);
});
