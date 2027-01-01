/**
 * Đổi đơn vị hạn mức AI đang lưu từ 100đ sang 10đ/credit: nhân 10 `lumiStage.freeAiCreditsRemaining`
 * và các gói CRM còn hiệu lực. KHÔNG đụng `User.balance` (ví vốn đã bán theo 10đ/credit).
 *
 * Chạy NGAY TRƯỚC khi deploy code 10đ: chạy sau thì tài khoản mới tạo (mặc định 1.000) sẽ bị nhân lần nữa.
 * Cờ `credit_unit_vnd` trong SystemSetting ghi cùng transaction nên chạy lại không nhân đôi.
 *
 *   node scripts/migrate-credit-unit-10vnd.mjs            # chạy khô
 *   node scripts/migrate-credit-unit-10vnd.mjs --apply
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const FLAG = 'credit_unit_vnd';
const times10 = (field) => ({ $round: [{ $multiply: [{ $ifNull: [`$${field}`, 0] }, 10] }, 4] });

const USER_FILTER = { 'lumiStage.freeAiCreditsRemaining': { $gt: 0 } };
const USER_UPDATE = [{ $set: { 'lumiStage.freeAiCreditsRemaining': times10('lumiStage.freeAiCreditsRemaining') } }];
// Gói hết hạn vẫn mang `extraAiRemaining` sang gói mới khi gia hạn, nên phải đổi cả phần đó.
const SUB_FILTER = { $or: [{ status: 'active' }, { extraAiRemaining: { $gt: 0 } }] };
const SUB_UPDATE = [{
    $set: {
        includedAiLimit: times10('includedAiLimit'),
        includedAiUsed: times10('includedAiUsed'),
        extraAiRemaining: times10('extraAiRemaining')
    }
}];

async function main() {
    const apply = process.argv.includes('--apply');
    if (!process.env.MONGODB_URI) throw new Error('Thiếu MONGODB_URI trong .env');
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });
    const db = mongoose.connection.db;
    const users = db.collection('users');
    const subs = db.collection('crmsubscriptions');
    const settings = db.collection('systemsettings');
    console.log(`DB: ${db.databaseName} — ${apply ? 'GHI THẬT' : 'CHẠY KHÔ (thêm --apply để ghi)'}`);

    if (await settings.findOne({ key: FLAG })) {
        console.log('Đã chạy trước đó, bỏ qua.');
    } else {
        console.log(`Tài khoản có AI credit miễn phí: ${await users.countDocuments(USER_FILTER)}`);
        console.log(`Gói CRM cần đổi: ${await subs.countDocuments(SUB_FILTER)}`);
        if (apply) {
            await mongoose.connection.transaction(async (session) => {
                const now = new Date();
                await settings.insertOne(
                    { key: FLAG, value: 10, description: '1 credit = 10đ', createdAt: now, updatedAt: now },
                    { session }
                );
                const u = await users.updateMany(USER_FILTER, USER_UPDATE, { session });
                const c = await subs.updateMany(SUB_FILTER, SUB_UPDATE, { session });
                console.log(`Đã đổi ${u.modifiedCount} tài khoản, ${c.modifiedCount} gói CRM.`);
            });
        }
    }
    await mongoose.disconnect();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
