import test from 'node:test';
import assert from 'node:assert/strict';
import {
    REPLY_SUGGEST_MAX_CHARS_PER_MESSAGE,
    REPLY_SUGGEST_MAX_MESSAGES,
    REPLY_SUGGEST_MAX_SUGGESTIONS,
    buildReplySuggestionPrompt,
    executeLiveChatSuggestReply,
    normalizeReplySuggestionMessages,
    parseReplySuggestionsJson
} from '../crm.js';

// ==========================================
// 1. Validation (empty messages -> 400)
// ==========================================

test('F-01: executeLiveChatSuggestReply returns 400 when recentMessages is missing or empty', async () => {
    let aiCalled = false;
    const runAi = async () => {
        aiCalled = true;
        return { aiResponse: { text: '' }, quota: {} };
    };
    const getSettings = async () => ({});

    for (const badBody of [
        {},
        { recentMessages: null },
        { recentMessages: [] },
        { recentMessages: [{ direction: 'inbound', content: '   ' }] },
        { recentMessages: [{ direction: 'inbound', senderName: 'Khách' }] }
    ]) {
        const res = await executeLiveChatSuggestReply({
            userId: 'user-1',
            body: badBody,
            getSettings,
            runAi
        });
        assert.equal(res.httpStatus, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
        assert.equal(res.body.success, false);
    }

    assert.equal(aiCalled, false, 'AI provider must not be called for invalid input');
});

// ==========================================
// 2. Prompt assembly, capping & phone redaction
// ==========================================

test('F-01: normalizeReplySuggestionMessages caps to last 12 messages, 1000 chars each, and redacts phones', () => {
    const raw = [];
    for (let i = 1; i <= 18; i += 1) {
        raw.push({
            direction: i % 2 === 0 ? 'outbound' : 'inbound',
            senderName: `Khách ${i} 0901234567`,
            content: i === 18
                ? `Gọi số 0912-345-678 nhé ${'A'.repeat(1500)}`
                : `Tin nhắn số ${i} liên hệ +84 988 777 666`,
            timestamp: `2026-12-18T10:${String(i).padStart(2, '0')}:00Z`
        });
    }

    const normalized = normalizeReplySuggestionMessages(raw);
    assert.equal(normalized.length, REPLY_SUGGEST_MAX_MESSAGES);
    // Kept the LAST 12 messages (7..18)
    assert.ok(normalized[0].content.includes('Tin nhắn số 7'));
    assert.ok(!normalized[0].content.includes('988 777 666'));
    assert.ok(normalized[0].content.includes('[redacted-phone]'));
    assert.ok(!normalized[0].senderName.includes('0901234567'));

    const last = normalized[normalized.length - 1];
    assert.equal(last.content.length, REPLY_SUGGEST_MAX_CHARS_PER_MESSAGE);
    assert.ok(!last.content.includes('0912-345-678'));
    assert.ok(last.content.includes('[redacted-phone]'));
});

test('F-01: buildReplySuggestionPrompt includes persona, knowledge titles, operatorHint, and redacts phone numbers', () => {
    const { systemPrompt, promptContent, normalizedMessages } = buildReplySuggestionPrompt({
        customerName: 'Anh Minh 0909888777',
        threadType: 'user',
        recentMessages: [
            {
                direction: 'inbound',
                senderName: 'Anh Minh',
                content: 'Cho mình xin báo giá gói Business, gọi 0911222333 tư vấn giúp nhé',
                timestamp: '2026-12-18T09:00:00Z'
            }
        ],
        operatorHint: 'Nhắc ưu đãi tháng 12 và số hotline nội bộ 0987654321',
        persona: {
            systemPrompt: 'Tư vấn viên Alpha Studio thân thiện.',
            soulPrompt: 'Giọng điệu lịch sự, rõ ràng.',
            responseRules: 'Không bịa giá.'
        },
        knowledgeTitles: ['Bao_Gia_Alpha_CRM_2026.pdf', 'Catalogue_Alpha_Studio_2026.pdf']
    });

    assert.equal(normalizedMessages.length, 1);
    assert.ok(systemPrompt.includes('Tư vấn viên Alpha Studio thân thiện.'));
    assert.ok(systemPrompt.includes('Giọng điệu lịch sự, rõ ràng.'));
    assert.ok(systemPrompt.includes('Không bịa giá.'));
    assert.ok(systemPrompt.includes('"suggestions"'));

    assert.ok(promptContent.includes('Bao_Gia_Alpha_CRM_2026.pdf'));
    assert.ok(promptContent.includes('Catalogue_Alpha_Studio_2026.pdf'));
    assert.ok(promptContent.includes('Nhắc ưu đãi tháng 12'));
    assert.ok(!promptContent.includes('0909888777'));
    assert.ok(!promptContent.includes('0911222333'));
    assert.ok(!promptContent.includes('0987654321'));
    assert.ok(promptContent.includes('[redacted-phone]'));
});

// ==========================================
// 3. JSON / Markdown-fenced JSON parsing, cap & fallback
// ==========================================

test('F-01: parseReplySuggestionsJson parses clean JSON and enforces max 3 suggestions cap', () => {
    const raw = JSON.stringify({
        suggestions: [
            { tone: 'Thân thiện', text: 'Dạ chào anh, em gửi anh báo giá gói Business ngay ạ!' },
            { tone: 'Chuyên nghiệp', text: 'Xin gửi anh thông tin chi tiết và bảng giá gói Business hiện hành.' },
            { tone: 'Ngắn gọn', text: 'Gói Business 499k/tháng, anh cần em gửi file PDF không ạ?' },
            { tone: 'Thân thiện', text: 'Gợi ý thứ 4 phải bị cắt bỏ.' }
        ]
    });

    const parsed = parseReplySuggestionsJson(raw);
    assert.equal(parsed.length, REPLY_SUGGEST_MAX_SUGGESTIONS);
    assert.deepEqual(
        parsed.map((s) => s.tone),
        ['Thân thiện', 'Chuyên nghiệp', 'Ngắn gọn']
    );
    assert.ok(!parsed.some((s) => s.text.includes('thứ 4')));
});

test('F-01: parseReplySuggestionsJson parses markdown-fenced JSON with surrounding prose', () => {
    const raw = [
        'Dưới đây là các gợi ý trả lời:',
        '```json',
        '{',
        '  "suggestions": [',
        '    { "tone": "friendly", "text": "Dạ em hỗ trợ anh ngay ạ!" },',
        '    { "tone": "concise", "text": "Em đã nhận thông tin, để em kiểm tra ngay." }',
        '  ]',
        '}',
        '```',
        'Chúc bạn chốt đơn tốt!'
    ].join('\n');

    const parsed = parseReplySuggestionsJson(raw);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].tone, 'Thân thiện');
    assert.equal(parsed[0].text, 'Dạ em hỗ trợ anh ngay ạ!');
    assert.equal(parsed[1].tone, 'Ngắn gọn');
    assert.equal(parsed[1].text, 'Em đã nhận thông tin, để em kiểm tra ngay.');
});

test('F-01: parseReplySuggestionsJson falls back safely on plain text and returns empty for blank/empty JSON', () => {
    const plain = parseReplySuggestionsJson('Dạ em gửi anh bảng báo giá qua Zalo nhé ạ.');
    assert.equal(plain.length, 1);
    assert.equal(plain[0].tone, 'Chuyên nghiệp');
    assert.equal(plain[0].text, 'Dạ em gửi anh bảng báo giá qua Zalo nhé ạ.');

    assert.deepEqual(parseReplySuggestionsJson(''), []);
    assert.deepEqual(parseReplySuggestionsJson('   '), []);
    assert.deepEqual(parseReplySuggestionsJson('{}'), []);
    assert.deepEqual(parseReplySuggestionsJson('{"suggestions": []}'), []);
});

// ==========================================
// 4. End-to-end transient execution contract
// ==========================================

test('F-01: executeLiveChatSuggestReply returns suggestions, model, quota and loads chatbot settings', async () => {
    let capturedRunAiArgs = null;
    const res = await executeLiveChatSuggestReply({
        userId: 'user-42',
        body: {
            customerName: 'Chị Lan',
            threadType: 'user',
            recentMessages: [
                { direction: 'inbound', senderName: 'Chị Lan', content: 'Bên mình có hỗ trợ Android không?' }
            ]
        },
        getSettings: async () => ({
            aiModel: 'gemini-3.1-flash-lite',
            systemPrompt: 'Nhân viên hỗ trợ Alpha CRM.',
            knowledgeSnippets: [
                'Hướng dẫn cài đặt\n[File] Tên: Huong_Dan_Android.pdf | ID: abc123 | Mô tả: Cài app Android'
            ]
        }),
        runAi: async (opts) => {
            capturedRunAiArgs = opts;
            return {
                aiResponse: {
                    model: 'gemini-3.1-flash-lite',
                    text: JSON.stringify({
                        suggestions: [
                            { tone: 'Thân thiện', text: 'Dạ có ạ! Alpha CRM hỗ trợ cả Windows và Android chị nhé.' },
                            { tone: 'Ngắn gọn', text: 'Có hỗ trợ Android đầy đủ ạ, em gửi link tải cho chị nhé?' }
                        ]
                    })
                },
                quota: { billingUnit: 'credit', creditsCharged: 12, totalRemaining: 500 }
            };
        }
    });

    assert.equal(res.httpStatus, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.model, 'gemini-3.1-flash-lite');
    assert.equal(res.body.data.suggestions.length, 2);
    assert.equal(res.body.data.quota.creditsCharged, 12);
    assert.equal(capturedRunAiArgs.requestType, 'live_chat_suggest_reply');
    assert.ok(capturedRunAiArgs.promptContent.includes('Huong_Dan_Android.pdf'));
    assert.ok(capturedRunAiArgs.systemPrompt.includes('Nhân viên hỗ trợ Alpha CRM.'));
});
