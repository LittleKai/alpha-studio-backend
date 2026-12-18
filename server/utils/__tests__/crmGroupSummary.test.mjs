import test from 'node:test';
import assert from 'node:assert/strict';
import {
    GROUP_SUMMARY_TRANSCRIPT_CHAR_BUDGET,
    buildGroupSummaryBatchV2,
    buildGroupSummaryPromptV2,
    packGroupSummaryMessages
} from '../crmGroupSummary.js';

function makeMessage(index, contentLength, { baseTimeMs = Date.parse('2026-10-01T00:00:00.000Z'), idPrefix = 'msg' } = {}) {
    const sentAt = new Date(baseTimeMs + index * 60_000);
    return {
        id: `${idPrefix}-${index}`,
        senderName: `Member ${index}`,
        content: `M${index}:${'a'.repeat(contentLength)}`,
        sentAt
    };
}

test('buildGroupSummaryBatchV2 packs contiguous oldest-first complete messages within 18,000-char budget', () => {
    // Each message line is ~3,040 chars -> 5 messages fit (~15,200 chars), 6th (~18,240) overflows 18,000.
    const messages = Array.from({ length: 8 }, (_, idx) => makeMessage(idx + 1, 3000));

    const batch = buildGroupSummaryBatchV2({
        group: { name: 'Sales VIP', groupId: 'g-1' },
        messages
    });

    assert.equal(batch.includedCount, 5);
    assert.equal(batch.remainingCount, 3);
    assert.equal(batch.includedMessages.length, 5);
    assert.deepEqual(
        batch.includedMessages.map((m) => m.id),
        ['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5']
    );
    assert.equal(batch.coveredFrom.toISOString(), messages[0].sentAt.toISOString());
    assert.equal(batch.coveredTo.toISOString(), messages[4].sentAt.toISOString());
    assert.equal(batch.lastIncludedMessageId, 'msg-5');

    // Prompt must include the 5th message completely and must NOT contain the 6th..8th messages.
    assert.ok(batch.prompt.includes('M5:'));
    assert.ok(!batch.prompt.includes('M6:'));
    assert.ok(!batch.prompt.includes('M8:'));

    // Transcript portion strictly respects 18,000 char budget.
    const transcriptMarker = 'Doan hoi thoai:\n';
    const transcript = batch.prompt.slice(batch.prompt.indexOf(transcriptMarker) + transcriptMarker.length);
    assert.ok(transcript.length <= GROUP_SUMMARY_TRANSCRIPT_CHAR_BUDGET);
});

test('packGroupSummaryMessages does not skip a large message to include a later tiny message (stays contiguous)', () => {
    const messages = [
        makeMessage(1, 5000),
        makeMessage(2, 5000),
        makeMessage(3, 12000), // overflows remaining ~7,900 chars
        makeMessage(4, 10)     // tiny, but MUST NOT be included out of order
    ];

    const packed = packGroupSummaryMessages(messages);

    assert.equal(packed.includedCount, 2);
    assert.equal(packed.remainingCount, 2);
    assert.equal(packed.coveredTo.toISOString(), messages[1].sentAt.toISOString());
    assert.equal(packed.lastIncludedMessageId, 'msg-2');
    assert.ok(!packed.transcript.includes('M3:'));
    assert.ok(!packed.transcript.includes('M4:'));
});

test('packGroupSummaryMessages always includes at least 1 message truncated to budget when first message exceeds 18k chars', () => {
    const oversized = makeMessage(1, 25000);
    const second = makeMessage(2, 20);

    const packed = packGroupSummaryMessages([oversized, second]);

    assert.equal(packed.includedCount, 1);
    assert.equal(packed.remainingCount, 1);
    assert.equal(packed.transcript.length, GROUP_SUMMARY_TRANSCRIPT_CHAR_BUDGET);
    assert.equal(packed.coveredFrom.toISOString(), oversized.sentAt.toISOString());
    assert.equal(packed.coveredTo.toISOString(), oversized.sentAt.toISOString());
    assert.equal(packed.lastIncludedMessageId, 'msg-1');
});

test('packGroupSummaryMessages enforces maxMessages cap and reports accurate remainingCount', () => {
    const messages = Array.from({ length: 205 }, (_, idx) => makeMessage(idx + 1, 10));

    const packed = packGroupSummaryMessages(messages, { maxMessages: 200 });

    assert.equal(packed.includedCount, 200);
    assert.equal(packed.remainingCount, 5);
    assert.equal(packed.coveredTo.toISOString(), messages[199].sentAt.toISOString());
    assert.equal(packed.lastIncludedMessageId, 'msg-200');
});

test('buildGroupSummaryPromptV2 stays backward-compatible and returns a prompt string', () => {
    const messages = [makeMessage(1, 20), makeMessage(2, 20)];
    const prompt = buildGroupSummaryPromptV2({
        group: { name: 'Support', groupId: 'g-2' },
        messages,
        goals: ['leads']
    });

    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.includes('Nhom: Support'));
    assert.ok(prompt.includes('M1:'));
    assert.ok(prompt.includes('M2:'));
});
