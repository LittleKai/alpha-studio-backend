import mongoose from 'mongoose';

const crmDeviceSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    subscriptionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'CrmSubscription',
        required: true,
        index: true
    },
    machineFingerprintHash: {
        type: String,
        required: true,
        index: true
    },
    displayName: {
        type: String,
        required: true
    },
    platform: {
        type: String,
        default: 'windows'
    },
    appVersion: {
        type: String,
        default: ''
    },
    agentVersion: {
        type: String,
        default: ''
    },
    status: {
        type: String,
        enum: ['pending', 'active', 'disabled', 'replaced'],
        default: 'active',
        index: true
    },
    agentSecretHash: {
        type: String,
        required: true
    },
    identityPublicKey: {
        type: String,
        default: ''
    },
    identityFingerprint: {
        type: String,
        default: ''
    },
    revokedAgentSecretHashes: [{
        type: String
    }],
    pairedMobileUserIds: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }],
    pairedMobileDevices: [{
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User'
        },
        platform: {
            type: String,
            default: 'Mobile'
        },
        displayName: {
            type: String,
            default: 'Thiết bị di động'
        },
        pairedAt: {
            type: Date,
            default: Date.now
        },
        mobileSessionId: {
            type: String,
            default: ''
        },
        mobileSessionTokenHash: {
            type: String,
            default: ''
        },
        pushToken: {
            type: String,
            default: ''
        },
        pushPlatform: {
            type: String,
            default: ''
        },
        lastActiveAt: {
            type: Date,
            default: null
        },
        revokedAt: {
            type: Date,
            default: null
        }
    }],
    lastSeenAt: {
        type: Date,
        default: Date.now
    },
    lastIp: {
        type: String,
        default: ''
    },
    agentStatus: {
        type: String,
        enum: ['online', 'offline'],
        default: 'offline'
    },
    zaloAccounts: [{
        accountId: { type: String, trim: true },
        displayName: { type: String, default: '', trim: true },
        status: {
            type: String,
            enum: ['online', 'expired', 'logged_out'],
            default: 'online'
        }
    }],
    queueDepth: {
        type: Number,
        default: 0
    },
    lastHeartbeatAt: {
        type: Date,
        default: null
    },
    registeredAt: {
        type: Date,
        default: Date.now
    },
    replacedAt: {
        type: Date,
        default: null
    },
    // Tín hiệu ổn định của backend cục bộ trên máy khách, do heartbeat gửi lên.
    // uptimeSec tụt về gần 0 giữa hai nhịp = tiến trình vừa khởi động lại.
    uptimeSec: {
        type: Number,
        default: 0
    },
    // Số liệu vòng đời do supervisor Flutter nắm (backend không tự đếm được số
    // lần restart của chính nó — mỗi lần restart là một tiến trình mới).
    supervisor: {
        restartCount: { type: Number, default: 0 },
        lastExitCode: { type: Number, default: null },
        lastError: { type: String, default: '' },
        reportedAt: { type: Date, default: null }
    }
}, {
    timestamps: true
});

// Compound indexes
crmDeviceSchema.index({ userId: 1, status: 1 });

// Strictly enforce one active device per subscription at the database layer (race-safe)
crmDeviceSchema.index(
    { subscriptionId: 1 },
    { 
        name: 'unique_active_device_per_subscription',
        unique: true, 
        partialFilterExpression: { status: 'active' } 
    }
);

const CrmDevice = mongoose.model('CrmDevice', crmDeviceSchema);

export default CrmDevice;
