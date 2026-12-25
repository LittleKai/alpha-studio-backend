// Soft-disable switches for self-hosted Ubuntu host connections.
// All default to false (disabled) so Fly.io/local deployments stop routing to the
// host until explicitly opted back in with 'true'.

export function isHostCloudEnabled(env = process.env) {
    return env?.ENABLE_HOST_CLOUD === 'true';
}

export function isFlowAgentEnabled(env = process.env) {
    return env?.ENABLE_FLOW_AGENT === 'true';
}

export function isOpenClawEnabled(env = process.env) {
    return env?.ENABLE_OPENCLAW === 'true';
}

export function isFlowCloudPath(reqPath) {
    const path = String(reqPath || '').toLowerCase();
    return path.startsWith('/flow-') || path === '/admin/flow-servers' || path.startsWith('/admin/flow-servers/');
}

export function createCloudRouteGate(cloudRouter, env = process.env) {
    return function cloudRouteGate(req, res, next) {
        const enabled = isFlowCloudPath(req.path)
            ? isFlowAgentEnabled(env)
            : isHostCloudEnabled(env);
        if (enabled) {
            return cloudRouter(req, res, next);
        }
        return res.status(503).json({
            success: false,
            message: 'Host connection is temporarily disabled',
            data: null
        });
    };
}
