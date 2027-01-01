import crypto from 'crypto';
import mongoose from 'mongoose';
import Transaction from '../models/Transaction.js';
import User from '../models/User.js';

// Expired orders stay payable: a bank transfer or a Casso retry can arrive late.
export const PAYABLE_STATUSES = ['pending', 'timeout', 'cancelled'];

const sortKeysDeep = (value) => {
    if (Array.isArray(value)) return value.map(sortKeysDeep);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.keys(value).sort().map((key) => [key, sortKeysDeep(value[key])])
    );
};

/**
 * Verify the Casso Webhook V2 header `X-Casso-Signature: t=<ts>,v1=<hex>`.
 * Signed string is `<ts>.<JSON of the WHOLE body with keys sorted>`, HMAC-SHA512.
 * https://github.com/CassoHQ/casso-webhook-v2-verify-signature
 */
export function verifyCassoSignature(header, body, secret) {
    const match = /^t=(\d+),v1=([a-f0-9]{128})$/.exec(header || '');
    if (!match || !secret || !body) return false;

    const expected = crypto
        .createHmac('sha512', secret)
        .update(`${match[1]}.${JSON.stringify(sortKeysDeep(body))}`)
        .digest();
    return crypto.timingSafeEqual(Buffer.from(match[2], 'hex'), expected);
}

/**
 * Settle a wallet top-up. Order status and user balance change in one MongoDB
 * transaction, so concurrent or repeated webhooks credit the user only once.
 */
export async function settleWalletTopup({
    transactionCode,
    amount,
    bankTxId = null,
    payerName = null,
    webhookData = null,
    webhookLogId = null,
    processedBy = null,
    adminNote = null,
    allowOverpayment = false,
    markFailedOnMismatch = true,
    models = { Transaction, User },
    mongooseClient = mongoose
}) {
    const session = await mongooseClient.startSession();
    try {
        return await session.withTransaction(async () => {
            const transaction = await models.Transaction.findOne({
                transactionCode,
                status: { $in: PAYABLE_STATUSES }
            }).session(session);
            if (!transaction) return { status: 'not_found' };

            const mismatch = allowOverpayment
                ? amount < transaction.amount
                : transaction.amount !== amount;
            if (mismatch) {
                if (markFailedOnMismatch) {
                    transaction.webhookData = webhookData;
                    transaction.webhookLogId = webhookLogId;
                    transaction.status = 'failed';
                    transaction.failedReason = `Amount mismatch: expected ${transaction.amount}, got ${amount}`;
                    await transaction.save({ session });
                }
                return { status: 'amount_mismatch', transaction };
            }

            transaction.webhookData = webhookData;
            transaction.webhookLogId = webhookLogId;
            transaction.status = 'completed';
            transaction.bankTransactionId = bankTxId;
            transaction.processedAt = new Date();
            if (processedBy) transaction.processedBy = processedBy;
            if (adminNote) transaction.adminNote = adminNote;
            if (!processedBy) {
                transaction.description = `Nạp ${transaction.credits} credits từ ${payerName || 'Bank Transfer'}`;
            }
            await transaction.save({ session });

            const credited = await models.User.updateOne(
                { _id: transaction.userId },
                { $inc: { balance: transaction.credits } },
                { session }
            );
            if (credited.matchedCount !== 1) {
                throw new Error(`User not found for transaction ${transactionCode}`);
            }
            return { status: 'completed', transaction };
        });
    } finally {
        await session.endSession();
    }
}
