import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CRM_TEMP_ATTACHMENT_MAX_BYTES,
    CRM_TEMP_ATTACHMENT_PRESIGN_GET_TTL_SEC,
    CRM_TEMP_ATTACHMENT_PRESIGN_PUT_TTL_SEC,
    applyAgentCommandResult,
    cleanupCommandTempAttachments,
    createCrmAttachmentPresign,
    enqueueLiveChatSendCommand,
    resolveSendAttachmentInputs,
    sanitizeCrmAttachmentFileName,
    sweepExpiredAgentCommands,
    validateOwnedTempAttachmentKey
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
// 1. Presign validation (filename, MIME, size, owner-scoped key)
// ==========================================

test('R-06: createCrmAttachmentPresign generates owner-scoped B2 key and short-lived PUT URL', async () => {
    const storageCalls = [];
    const storage = {
        async generatePresignedUploadUrl(key, contentType, expiresIn, contentLength) {
            storageCalls.push({ key, contentType, expiresIn, contentLength });
            return {
                presignedUrl: `https://s3.us-west-004.backblazeb2.com/test-bucket/${key}?X-Amz-Signature=fake`,
                publicUrl: `https://cdn.example.com/${key}`
            };
        }
    };

    const res = await createCrmAttachmentPresign({
        userId: 'user_abc123',
        fileName: 'Hóa đơn tháng 12.pdf',
        contentType: 'application/pdf; charset=utf-8',
        sizeBytes: 2048,
        storage,
        uuid: () => '11111111-2222-3333-4444-555555555555'
    });

    assert.equal(res.httpStatus, 200);
    assert.equal(res.body.success, true);
    assert.equal(
        res.body.data.key,
        'crm-temp-attachments/user_abc123/11111111-2222-3333-4444-555555555555_Hoa_don_thang_12.pdf'
    );
    assert.ok(res.body.data.uploadUrl.startsWith('https://'));
    assert.equal(res.body.data.expiresInSec, CRM_TEMP_ATTACHMENT_PRESIGN_PUT_TTL_SEC);
    assert.equal(res.body.data.maxBytes, CRM_TEMP_ATTACHMENT_MAX_BYTES);
    assert.deepEqual(res.body.data.requiredHeaders, { 'Content-Type': 'application/pdf' });

    assert.equal(storageCalls.length, 1);
    assert.equal(storageCalls[0].key, res.body.data.key);
    assert.equal(storageCalls[0].contentType, 'application/pdf');
    assert.equal(storageCalls[0].expiresIn, CRM_TEMP_ATTACHMENT_PRESIGN_PUT_TTL_SEC);
    assert.equal(storageCalls[0].contentLength, 2048);
});

test('R-06: presign rejects invalid fileSize, disallowed MIME, executables, traversal, and NUL bytes', async () => {
    let storageCalled = false;
    const storage = {
        async generatePresignedUploadUrl() {
            storageCalled = true;
            return { presignedUrl: 'https://b2.example.com/put' };
        }
    };

    const badCases = [
        // Size bounds
        { fileName: 'photo.jpg', contentType: 'image/jpeg', sizeBytes: 0 },
        { fileName: 'photo.jpg', contentType: 'image/jpeg', sizeBytes: -10 },
        { fileName: 'photo.jpg', contentType: 'image/jpeg', sizeBytes: CRM_TEMP_ATTACHMENT_MAX_BYTES + 1 },
        { fileName: 'photo.jpg', contentType: 'image/jpeg', sizeBytes: 12.5 },
        { fileName: 'photo.jpg', contentType: 'image/jpeg', sizeBytes: true },
        { fileName: 'photo.jpg', contentType: 'image/jpeg', sizeBytes: null },
        // Disallowed MIME types
        { fileName: 'app.bin', contentType: 'application/x-msdownload', sizeBytes: 100 },
        { fileName: 'page.html', contentType: 'text/html', sizeBytes: 100 },
        { fileName: 'icon.svg', contentType: 'image/svg+xml', sizeBytes: 100 },
        { fileName: 'script.js', contentType: 'application/javascript', sizeBytes: 100 },
        { fileName: 'photo.jpg', contentType: '', sizeBytes: 100 },
        // Executable / script extensions even with spoofed safe MIME
        { fileName: 'malware.exe', contentType: 'application/pdf', sizeBytes: 100 },
        { fileName: 'dropper.bat', contentType: 'text/plain', sizeBytes: 100 },
        { fileName: 'shell.ps1', contentType: 'text/plain', sizeBytes: 100 },
        { fileName: 'payload.apk', contentType: 'application/zip', sizeBytes: 100 },
        { fileName: 'xss.svg', contentType: 'image/png', sizeBytes: 100 },
        { fileName: 'evil.html', contentType: 'text/plain', sizeBytes: 100 },
        // Path traversal / separators / NUL
        { fileName: '../secret.pdf', contentType: 'application/pdf', sizeBytes: 100 },
        { fileName: 'sub/photo.jpg', contentType: 'image/jpeg', sizeBytes: 100 },
        { fileName: 'sub\\photo.jpg', contentType: 'image/jpeg', sizeBytes: 100 },
        { fileName: 'photo\0.jpg', contentType: 'image/jpeg', sizeBytes: 100 },
        { fileName: '', contentType: 'image/jpeg', sizeBytes: 100 }
    ];

    for (const input of badCases) {
        const res = await createCrmAttachmentPresign({ userId: 'user-1', ...input, storage });
        assert.equal(res.httpStatus, 400, `Expected 400 for ${JSON.stringify(input)}`);
        assert.equal(res.body.success, false);
    }

    assert.equal(storageCalled, false, 'Storage presigner must never be called for invalid inputs');
    assert.equal(sanitizeCrmAttachmentFileName('..').ok, false);
});

// ==========================================
// 2. Ownership enforcement & raw local path rejection
// ==========================================

test('R-06: cross-user attachmentKeys are rejected with HTTP 403 and malformed/traversal keys with HTTP 400', async () => {
    const storage = {
        async headFile() {
            throw new Error('Must not call headFile on invalid/foreign keys');
        },
        async generatePresignedDownloadUrl() {
            throw new Error('Must not generate download URL on invalid/foreign keys');
        }
    };

    // Foreign user key via attachmentKeys -> 403
    const foreignRes = await resolveSendAttachmentInputs({
        userId: 'user-owner',
        rawAttachmentKeys: ['crm-temp-attachments/user-victim/11111111-2222-3333-4444-555555555555_bill.pdf'],
        storage
    });
    assert.equal(foreignRes.ok, false);
    assert.equal(foreignRes.status, 403);

    // Foreign user key via legacy attachments -> 403
    const foreignLegacy = await resolveSendAttachmentInputs({
        userId: 'user-owner',
        rawLegacyAttachments: ['crm-temp-attachments/user-victim/11111111-2222-3333-4444-555555555555_bill.pdf'],
        storage
    });
    assert.equal(foreignLegacy.ok, false);
    assert.equal(foreignLegacy.status, 403);

    // Traversal / nested / query / wrong prefix -> 400
    const badKeys = [
        'crm-temp-attachments/user-owner/../user-victim/bill.pdf',
        'crm-temp-attachments/user-owner/sub/bill.pdf',
        'crm-temp-attachments/user-owner/bill.pdf?foo=bar',
        'workflow-docs/user-owner/bill.pdf',
        'crm-temp-attachments/user-owner/dropper.exe'
    ];
    for (const key of badKeys) {
        const res = validateOwnedTempAttachmentKey(key, 'user-owner');
        assert.equal(res.ok, false, `Expected failure for key: ${key}`);
        assert.equal(res.status, 400, `Expected 400 for key: ${key}`);
    }
});

test('R-06: raw local filesystem paths and non-HTTPS schemes are rejected with HTTP 400', async () => {
    const rawPaths = [
        '/data/user/0/com.alphacrm.app/cache/photo.jpg',
        '/storage/emulated/0/DCIM/Camera/IMG_001.jpg',
        '/etc/passwd',
        'C:\\Users\\Operator\\Desktop\\invoice.pdf',
        'D:/secret/creds.json',
        '\\\\fileserver\\share\\doc.pdf',
        '../../etc/shadow',
        'file:///data/user/0/app/photo.jpg',
        'content://media/external/images/media/42',
        'http://insecure.example.com/photo.jpg',
        'photo.jpg\0.png'
    ];

    const storage = {
        async headFile() { throw new Error('Should not be called'); },
        async generatePresignedDownloadUrl() { throw new Error('Should not be called'); }
    };

    for (const badPath of rawPaths) {
        const viaKeys = await resolveSendAttachmentInputs({
            userId: 'user-1',
            rawAttachmentKeys: [badPath],
            storage
        });
        assert.equal(viaKeys.ok, false, `attachmentKeys should reject ${badPath}`);
        assert.equal(viaKeys.status, 400, `attachmentKeys should return 400 for ${badPath}`);

        const viaLegacy = await resolveSendAttachmentInputs({
            userId: 'user-1',
            rawLegacyAttachments: [badPath],
            storage
        });
        assert.equal(viaLegacy.ok, false, `legacy attachments should reject ${badPath}`);
        assert.equal(viaLegacy.status, 400, `legacy attachments should return 400 for ${badPath}`);
    }
});

// ==========================================
// 3. Presigned GET URL generation into command payload + HeadObject check
// ==========================================

test('R-06: resolveSendAttachmentInputs checks HeadObject and enqueues presigned HTTPS GET URLs + tempAttachmentKeys', async () => {
    const ownedKey = 'crm-temp-attachments/user-1/11111111-2222-3333-4444-555555555555_photo.jpg';
    const headCalls = [];
    const getUrlCalls = [];

    const missingStorage = {
        async headFile(key) {
            headCalls.push(key);
            return { exists: false, size: null, contentType: null };
        },
        async generatePresignedDownloadUrl() {
            throw new Error('Should not generate GET URL for missing object');
        }
    };
    const missingRes = await resolveSendAttachmentInputs({
        userId: 'user-1',
        rawAttachmentKeys: [ownedKey],
        storage: missingStorage
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.status, 400);
    assert.deepEqual(headCalls, [ownedKey]);

    const okStorage = {
        async headFile(key) {
            return { exists: true, size: 4096, contentType: 'image/jpeg' };
        },
        async generatePresignedDownloadUrl(key, expiresIn) {
            getUrlCalls.push({ key, expiresIn });
            return `https://s3.us-west-004.backblazeb2.com/test-bucket/${key}?X-Amz-Expires=${expiresIn}&X-Amz-Signature=sig`;
        }
    };

    const resolved = await resolveSendAttachmentInputs({
        userId: 'user-1',
        rawAttachmentKeys: [ownedKey],
        storage: okStorage
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.resolvedAttachments.length, 1);
    assert.ok(resolved.resolvedAttachments[0].startsWith('https://'));
    assert.deepEqual(resolved.tempAttachmentKeys, [ownedKey]);
    assert.deepEqual(resolved.messageAttachments, [{ tempKey: ownedKey, fileName: 'photo.jpg' }]);
    assert.deepEqual(getUrlCalls, [{ key: ownedKey, expiresIn: CRM_TEMP_ATTACHMENT_PRESIGN_GET_TTL_SEC }]);

    // Wire into enqueueLiveChatSendCommand and verify command payload vs CrmMessage payload
    const createdMessages = [];
    const createdCommands = [];
    const conv = makeDoc({
        _id: 'conv-1',
        accountId: 'acc-1',
        threadId: 'thread-1',
        threadType: 'user'
    });
    const { message, command } = await enqueueLiveChatSendCommand({
        kind: 'send-attach',
        userId: 'user-1',
        subscriptionId: 'sub-1',
        conversation: conv,
        activeDevice: { _id: 'dev-1' },
        content: 'Gui anh',
        messageType: 'image',
        attachments: resolved.resolvedAttachments,
        tempAttachmentKeys: resolved.tempAttachmentKeys,
        messageAttachments: resolved.messageAttachments,
        clientOperationId: 'op-mobile-1',
        models: {
            CrmAgentCommand: { async findOne() { return null; } },
            CrmMessage: {
                async create(doc) {
                    const created = { _id: 'msg-1', ...doc };
                    createdMessages.push(created);
                    return created;
                }
            },
            CrmCustomer: { async updateOne() {} }
        },
        eventHub: null,
        createCommand: async (doc) => {
            const created = { _id: 'cmd-1', ...doc };
            createdCommands.push(created);
            return created;
        }
    });

    assert.equal(command.type, 'zalo.message.send');
    assert.deepEqual(command.payload.attachments, resolved.resolvedAttachments);
    assert.deepEqual(command.payload.tempAttachmentKeys, [ownedKey]);
    assert.equal(command.payload.clientOperationId, 'op-mobile-1');
    // CrmMessage must NOT store signed AWS query params
    assert.deepEqual(message.attachments, [{ tempKey: ownedKey, fileName: 'photo.jpg' }]);
    assert.equal(JSON.stringify(message.attachments).includes('X-Amz-Signature'), false);
    assert.equal(createdMessages.length, 1);
    assert.equal(createdCommands.length, 1);
});

// ==========================================
// 4. Post-ACK / terminal settlement B2 cleanup
// ==========================================

test('R-06: applyAgentCommandResult deletes tempAttachmentKeys on terminal success and failure, but NOT on running', async () => {
    const key1 = 'crm-temp-attachments/user-1/11111111-2222-3333-4444-555555555555_a.jpg';
    const key2 = 'crm-temp-attachments/user-1/22222222-2222-3333-4444-555555555555_b.pdf';
    const deletedKeys = [];
    const storage = {
        async deleteFile(key) {
            deletedKeys.push(key);
        }
    };
    const models = {
        CrmMessage: {
            async findOneAndUpdate(_filter, update) {
                return { _id: 'msg-1', conversationId: 'conv-1', content: 'Gui anh', ...update.$set };
            }
        },
        CrmConversation: { async findOneAndUpdate() {} },
        CrmZaloGroup: {},
        CrmCampaign: {},
        CrmExecutionLog: {},
        CrmCustomer: {}
    };

    const cmdRunning = makeDoc({
        _id: 'cmd-run',
        userId: 'user-1',
        type: 'zalo.message.send',
        status: 'sent',
        payload: { crmMessageId: 'msg-1', tempAttachmentKeys: [key1] }
    });
    const runOutcome = await applyAgentCommandResult({
        command: cmdRunning,
        success: true,
        result: { status: 'running' },
        models,
        eventHub: null,
        storage
    });
    assert.equal(runOutcome.httpStatus, 200);
    assert.deepEqual(deletedKeys, [], 'Non-terminal running update must NOT delete B2 temp files');

    // Terminal success -> deletes tempAttachmentKeys
    const okOutcome = await applyAgentCommandResult({
        command: cmdRunning,
        success: true,
        result: { success: true, messageId: 'zalo-msg-1' },
        models,
        eventHub: null,
        storage
    });
    assert.equal(okOutcome.httpStatus, 200);
    assert.deepEqual(deletedKeys, [key1]);

    // Terminal failure -> also deletes tempAttachmentKeys
    const cmdFail = makeDoc({
        _id: 'cmd-fail',
        userId: 'user-1',
        type: 'zalo.message.send',
        status: 'running',
        payload: { crmMessageId: 'msg-2', tempAttachmentKeys: [key2] }
    });
    const failOutcome = await applyAgentCommandResult({
        command: cmdFail,
        success: false,
        errorMessage: 'Zalo network error',
        models,
        eventHub: null,
        storage
    });
    assert.equal(failOutcome.httpStatus, 200);
    assert.deepEqual(deletedKeys, [key1, key2]);
});

test('R-06: B2 cleanup is best-effort (delete error never fails settlement) and refuses foreign/non-temp keys', async () => {
    const ownedKey = 'crm-temp-attachments/user-1/11111111-2222-3333-4444-555555555555_ok.jpg';
    const foreignKey = 'crm-temp-attachments/user-2/11111111-2222-3333-4444-555555555555_other.jpg';
    const nonTempKey = 'crm-app/version.json';
    const attempted = [];

    const failingStorage = {
        async deleteFile(key) {
            attempted.push(key);
            throw new Error('Transient B2 503');
        }
    };

    const cleanupRes = await cleanupCommandTempAttachments(
        {
            userId: 'user-1',
            payload: { tempAttachmentKeys: [ownedKey, foreignKey, nonTempKey] }
        },
        failingStorage
    );
    assert.deepEqual(attempted, [ownedKey], 'Must ONLY attempt deletion for owner-scoped temp keys');
    assert.equal(cleanupRes.deleted.length, 0);
    assert.equal(cleanupRes.failed.length, 1);

    // Ensure sweepExpiredAgentCommands also cleans up expired claimed commands
    const sweptDeletes = [];
    const now = new Date('2026-12-18T12:00:00.000Z');
    const expiredCmd = {
        _id: 'cmd-exp',
        userId: 'user-1',
        deviceId: 'dev-1',
        type: 'zalo.message.send',
        status: 'sent',
        leaseUntil: new Date('2026-12-18T11:50:00.000Z'),
        expiresAt: new Date('2026-12-18T11:55:00.000Z'),
        payload: { crmMessageId: 'msg-exp', tempAttachmentKeys: [ownedKey] }
    };
    const sweepModels = {
        CrmAgentCommand: {
            async updateMany() { return { modifiedCount: 0 }; },
            async find(query = {}) {
                const statuses = query?.status?.$in || [];
                return statuses.includes(expiredCmd.status) ? [expiredCmd] : [];
            },
            async findOneAndUpdate() { return { ...expiredCmd, status: 'expired' }; },
            async updateOne() { return { modifiedCount: 1 }; }
        },
        CrmMessage: {
            async findOneAndUpdate() { return { _id: 'msg-exp', conversationId: 'conv-1', status: 'failed' }; }
        },
        CrmConversation: {},
        CrmCampaign: {},
        CrmExecutionLog: {},
        CrmCustomer: {}
    };
    await sweepExpiredAgentCommands({
        deviceId: 'dev-1',
        now,
        models: sweepModels,
        eventHub: null,
        storage: {
            async deleteFile(key) { sweptDeletes.push(key); }
        }
    });
    assert.deepEqual(sweptDeletes, [ownedKey]);
});
