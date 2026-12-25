import test from 'node:test';
import assert from 'node:assert/strict';
import {
    isHostCloudEnabled,
    isFlowAgentEnabled,
    isOpenClawEnabled,
    isFlowCloudPath,
    createCloudRouteGate
} from '../server/config/hostConnections.js';
import { callOpenClaw } from '../server/utils/aiProvider.js';
import studioRoutes from '../server/routes/studio.js';
import settingsRoutes from '../server/routes/settings.js';
import User from '../server/models/User.js';
import SystemSetting from '../server/models/SystemSetting.js';

function createMockRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}

test('host connection flags default to false and require exact "true"', () => {
    assert.equal(isHostCloudEnabled({}), false);
    assert.equal(isFlowAgentEnabled({}), false);
    assert.equal(isOpenClawEnabled({}), false);

    assert.equal(isHostCloudEnabled({ ENABLE_HOST_CLOUD: '1' }), false);
    assert.equal(isFlowAgentEnabled({ ENABLE_FLOW_AGENT: 'false' }), false);
    assert.equal(isOpenClawEnabled({ ENABLE_OPENCLAW: 'yes' }), false);

    assert.equal(isHostCloudEnabled({ ENABLE_HOST_CLOUD: 'true' }), true);
    assert.equal(isFlowAgentEnabled({ ENABLE_FLOW_AGENT: 'true' }), true);
    assert.equal(isOpenClawEnabled({ ENABLE_OPENCLAW: 'true' }), true);
});

test('isFlowCloudPath separates flow-agent routes from host-cloud routes', () => {
    assert.equal(isFlowCloudPath('/flow-heartbeat'), true);
    assert.equal(isFlowCloudPath('/Flow-Heartbeat'), true);
    assert.equal(isFlowCloudPath('/admin/flow-servers'), true);
    assert.equal(isFlowCloudPath('/ADMIN/FLOW-SERVERS'), true);
    assert.equal(isFlowCloudPath('/admin/flow-servers/abc/sync'), true);
    assert.equal(isFlowCloudPath('/Admin/Flow-Servers/abc/sync'), true);
    assert.equal(isFlowCloudPath('/admin/flow-servers-extra'), false);
    assert.equal(isFlowCloudPath('/connect'), false);
    assert.equal(isFlowCloudPath('/heartbeat'), false);
    assert.equal(isFlowCloudPath('/admin/machines'), false);
});

test('createCloudRouteGate returns 503 for all cloud and flow paths when disabled', () => {
    let called = 0;
    const gate = createCloudRouteGate(() => { called += 1; }, {});

    for (const path of ['/connect', '/heartbeat', '/admin/machines', '/flow-heartbeat', '/admin/flow-servers']) {
        const res = createMockRes();
        gate({ path }, res, () => {});
        assert.equal(res.statusCode, 503, `Expected 503 for ${path}`);
        assert.deepEqual(res.body, {
            success: false,
            message: 'Host connection is temporarily disabled',
            data: null
        });
    }
    assert.equal(called, 0);
});

test('createCloudRouteGate selectively enables host-cloud vs flow-agent paths', () => {
    const passed = [];
    const cloudRouter = (req) => passed.push(req.path);

    const hostOnlyGate = createCloudRouteGate(cloudRouter, { ENABLE_HOST_CLOUD: 'true' });
    const hostOkRes = createMockRes();
    hostOnlyGate({ path: '/connect' }, hostOkRes, () => {});
    assert.deepEqual(passed, ['/connect']);

    const flowBlockedRes = createMockRes();
    hostOnlyGate({ path: '/flow-heartbeat' }, flowBlockedRes, () => {});
    assert.equal(flowBlockedRes.statusCode, 503);

    const flowBlockedMixedRes = createMockRes();
    hostOnlyGate({ path: '/Flow-Heartbeat' }, flowBlockedMixedRes, () => {});
    assert.equal(flowBlockedMixedRes.statusCode, 503);

    const flowBlockedUpperAdminRes = createMockRes();
    hostOnlyGate({ path: '/ADMIN/FLOW-SERVERS' }, flowBlockedUpperAdminRes, () => {});
    assert.equal(flowBlockedUpperAdminRes.statusCode, 503);

    const flowOnlyGate = createCloudRouteGate(cloudRouter, { ENABLE_FLOW_AGENT: 'true' });
    const flowOkRes1 = createMockRes();
    const flowOkRes2 = createMockRes();
    flowOnlyGate({ path: '/flow-heartbeat' }, flowOkRes1, () => {});
    flowOnlyGate({ path: '/admin/flow-servers' }, flowOkRes2, () => {});
    assert.deepEqual(passed, ['/connect', '/flow-heartbeat', '/admin/flow-servers']);

    const hostBlockedRes = createMockRes();
    flowOnlyGate({ path: '/connect' }, hostBlockedRes, () => {});
    assert.equal(hostBlockedRes.statusCode, 503);
});

test('callOpenClaw throws without calling fetch when ENABLE_OPENCLAW is disabled', async () => {
    const originalFetch = globalThis.fetch;
    const originalFlag = process.env.ENABLE_OPENCLAW;
    let fetchCalled = false;
    globalThis.fetch = async () => {
        fetchCalled = true;
        throw new Error('fetch should not be called');
    };
    delete process.env.ENABLE_OPENCLAW;

    try {
        await assert.rejects(
            () => callOpenClaw('hello', 'session-1'),
            /OpenClaw bridge is temporarily disabled/
        );
        assert.equal(fetchCalled, false);
    } finally {
        globalThis.fetch = originalFetch;
        if (originalFlag === undefined) delete process.env.ENABLE_OPENCLAW;
        else process.env.ENABLE_OPENCLAW = originalFlag;
    }
});

function getRouteHandler(router, method, path) {
    const layer = router.stack.find(
        (l) => l.route && l.route.path === path && l.route.methods[method]
    );
    assert.ok(layer, `Route ${method.toUpperCase()} ${path} not found`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

test('M2/L1: studio Flow routes return 503 before touching quota or DB when ENABLE_FLOW_AGENT is disabled', async () => {
    const originalFlag = process.env.ENABLE_FLOW_AGENT;
    const origFindById = User.findById;
    const origFindByIdAndUpdate = User.findByIdAndUpdate;
    let dbCalls = 0;
    User.findById = () => { dbCalls += 1; throw new Error('User.findById should not be called'); };
    User.findByIdAndUpdate = () => { dbCalls += 1; throw new Error('User.findByIdAndUpdate should not be called'); };
    delete process.env.ENABLE_FLOW_AGENT;

    try {
        const cases = [
            ['post', '/image/generate', { body: { prompt: 'x', model: 'banana2', ratio: '1:1' } }],
            ['post', '/video/generate', { body: { prompt: 'x', model: 'veo', ratio: '16:9' } }],
            ['post', '/cancel/:genId', { params: { genId: 'gen-1' } }],
            ['get', '/progress/:genId', { params: { genId: 'gen-1' } }]
        ];
        for (const [method, path, extra] of cases) {
            const handler = getRouteHandler(studioRoutes, method, path);
            const res = createMockRes();
            await handler({ user: { _id: 'u1', role: 'user' }, body: {}, params: {}, ...extra }, res, () => {});
            assert.equal(res.statusCode, 503, `Expected 503 for ${method.toUpperCase()} ${path}`);
            assert.deepEqual(res.body, {
                success: false,
                message: 'Flow Agent is temporarily disabled',
                data: null
            });
        }
        assert.equal(dbCalls, 0);
    } finally {
        User.findById = origFindById;
        User.findByIdAndUpdate = origFindByIdAndUpdate;
        if (originalFlag === undefined) delete process.env.ENABLE_FLOW_AGENT;
        else process.env.ENABLE_FLOW_AGENT = originalFlag;
    }
});

test('M4: POST /settings skips writing useOpenClawForChat when ENABLE_OPENCLAW is disabled', async () => {
    const originalFlag = process.env.ENABLE_OPENCLAW;
    const origUpdate = SystemSetting.findOneAndUpdate;
    const written = [];
    SystemSetting.findOneAndUpdate = async (filter, update) => {
        written.push({ key: filter.key, value: update.value });
        return { key: filter.key, value: update.value };
    };
    delete process.env.ENABLE_OPENCLAW;

    try {
        const handler = getRouteHandler(settingsRoutes, 'post', '/');
        const res = createMockRes();
        await handler(
            { body: { settings: { useOpenClawForChat: true, gcliBotModel: 'gemini-3.8-flash' } } },
            res,
            () => {}
        );
        assert.equal(res.statusCode, 200);
        assert.deepEqual(written, [{ key: 'gcliBotModel', value: 'gemini-3.8-flash' }]);
    } finally {
        SystemSetting.findOneAndUpdate = origUpdate;
        if (originalFlag === undefined) delete process.env.ENABLE_OPENCLAW;
        else process.env.ENABLE_OPENCLAW = originalFlag;
    }
});
