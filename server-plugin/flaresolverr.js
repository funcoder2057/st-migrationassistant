'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const DEFAULT_PORT = 8191;
const HEALTH_TIMEOUT_MS = 8 * 1000;
const SOLVE_TIMEOUT_MS = 60 * 1000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

// FlareSolverr is normally on localhost or the LAN, so private ranges must stay allowed.
// Only block targets that are never a legitimate FlareSolverr host (cloud metadata endpoints etc.).
const BLOCKED_HOSTS = [/^169\.254\./, /^0\.0\.0\.0$/, /^metadata\.google\.internal$/i];

const NETWORK_DOWN_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET']);

class FlareSolverrError extends Error {
    /**
     * @param {'invalid_address'|'unreachable'|'not_flaresolverr'|'session_lost'|'solve_failed'} code
     * @param {string} message
     */
    constructor(code, message) {
        super(message);
        this.name = 'FlareSolverrError';
        this.code = code;
    }
}

/**
 * Turn whatever the user typed ("192.168.1.20", "localhost:8191", "http://flare:8191/v1")
 * into a bare origin. Only http(s) is accepted, credentials and paths are discarded,
 * and a bare host/IP defaults to FlareSolverr's standard port 8191.
 * @param {unknown} input
 * @returns {string} origin, e.g. "http://192.168.1.20:8191"
 */
function normalizeEndpoint(input) {
    let text = String(input ?? '').trim();
    if (!text || text.length > 300) {
        throw new FlareSolverrError('invalid_address', 'Enter the address of your FlareSolverr instance, e.g. 192.168.1.20:8191.');
    }
    const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
    if (!hadScheme) {
        text = `http://${text}`;
    }
    let url;
    try {
        url = new URL(text);
    } catch {
        throw new FlareSolverrError('invalid_address', 'That does not look like a valid FlareSolverr address.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new FlareSolverrError('invalid_address', 'The FlareSolverr address must use http:// or https://.');
    }
    if (url.username || url.password) {
        throw new FlareSolverrError('invalid_address', 'Do not put credentials in the FlareSolverr address.');
    }
    if (!url.hostname || BLOCKED_HOSTS.some((pattern) => pattern.test(url.hostname))) {
        throw new FlareSolverrError('invalid_address', 'That FlareSolverr address is not allowed.');
    }
    if (!hadScheme && !url.port) {
        url.port = String(DEFAULT_PORT);
    }
    return url.origin;
}

/**
 * Minimal JSON-over-HTTP helper. Never follows redirects, bounds response size and time.
 * @returns {Promise<{httpStatus: number, json: any}>}
 */
function requestJson(origin, pathname, { method = 'GET', body = null, timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(pathname, origin);
        const client = url.protocol === 'https:' ? https : http;
        const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
        const headers = { Accept: 'application/json' };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = payload.length;
        }
        const request = client.request(url, { method, headers, timeout: timeoutMs }, (upstream) => {
            const chunks = [];
            let size = 0;
            upstream.on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_RESPONSE_BYTES) {
                    request.destroy(new Error('FlareSolverr response exceeded the size limit.'));
                    return;
                }
                chunks.push(chunk);
            });
            upstream.on('error', reject);
            upstream.on('end', () => {
                let json = null;
                try {
                    json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                } catch {
                    // Non-JSON body: caller treats a null json as "not FlareSolverr" / unexpected.
                }
                resolve({ httpStatus: upstream.statusCode || 502, json });
            });
        });
        request.on('timeout', () => request.destroy(new Error('FlareSolverr request timed out.')));
        request.on('error', reject);
        if (payload) {
            request.write(payload);
        }
        request.end();
    });
}

async function destroyRemoteSession(origin, sessionId) {
    try {
        await requestJson(origin, '/v1', {
            method: 'POST',
            body: { cmd: 'sessions.destroy', session: sessionId },
            timeoutMs: HEALTH_TIMEOUT_MS,
        });
    } catch {
        // Best effort only.
    }
}

/**
 * Talks to a user-supplied FlareSolverr instance. Holds one verified endpoint and one
 * long-lived browser session so Cloudflare is solved once per run instead of once per search.
 */
class FlareSolverrClient {
    constructor() {
        /** @type {string|null} */
        this.origin = null;
        /** @type {string|null} */
        this.version = null;
        /** @type {string|null} */
        this.sessionId = null;
    }

    /** @param {string|null} origin */
    isVerified(origin) {
        return !!origin && this.origin === origin;
    }

    /**
     * Confirm that `origin` is a working FlareSolverr and make it the active endpoint.
     * @param {string} origin normalized origin
     * @returns {Promise<{version: string|null}>}
     */
    async verify(origin) {
        let reply;
        try {
            reply = await requestJson(origin, '/', { timeoutMs: HEALTH_TIMEOUT_MS });
        } catch (error) {
            this.reset();
            throw new FlareSolverrError('unreachable', `Could not reach FlareSolverr at ${origin} (${error.message}). Check the address and that FlareSolverr is running.`);
        }
        const message = String(reply.json?.msg || '');
        if (reply.httpStatus !== 200 || !/flaresolverr/i.test(message)) {
            this.reset();
            throw new FlareSolverrError('not_flaresolverr', `${origin} responded, but it does not look like FlareSolverr.`);
        }
        if (this.origin && this.origin !== origin) {
            this.reset();
        }
        this.origin = origin;
        this.version = typeof reply.json.version === 'string' ? reply.json.version.slice(0, 32) : null;
        return { version: this.version };
    }

    /** @param {string} origin */
    async ensureVerified(origin) {
        if (!this.isVerified(origin)) {
            await this.verify(origin);
        }
    }

    /**
     * Forget the endpoint (so it must be re-tested) and release its browser session.
     */
    reset() {
        const { origin, sessionId } = this;
        this.origin = null;
        this.version = null;
        this.sessionId = null;
        if (origin && sessionId) {
            void destroyRemoteSession(origin, sessionId);
        }
    }

    /** Release resources on plugin unload. */
    async close() {
        const { origin, sessionId } = this;
        this.origin = null;
        this.version = null;
        this.sessionId = null;
        if (origin && sessionId) {
            await destroyRemoteSession(origin, sessionId);
        }
    }

    /**
     * @param {object} body FlareSolverr /v1 command
     * @returns {Promise<any>} parsed reply with status === 'ok'
     */
    async command(body) {
        if (!this.origin) {
            throw new FlareSolverrError('unreachable', 'FlareSolverr has not been set up. Enter its address and run the connection test.');
        }
        let reply;
        try {
            reply = await requestJson(this.origin, '/v1', {
                method: 'POST',
                body,
                timeoutMs: SOLVE_TIMEOUT_MS + 15 * 1000,
            });
        } catch (error) {
            if (NETWORK_DOWN_CODES.has(error.code)) {
                this.reset();
                throw new FlareSolverrError('unreachable', 'Lost connection to FlareSolverr. Check that it is still running, then run the connection test again.');
            }
            throw new FlareSolverrError('solve_failed', `FlareSolverr request failed: ${error.message}`);
        }
        if (!reply.json || typeof reply.json !== 'object') {
            throw new FlareSolverrError('solve_failed', `FlareSolverr returned an unexpected response (HTTP ${reply.httpStatus}).`);
        }
        if (reply.json.status !== 'ok') {
            const message = String(reply.json.message || 'unknown error').slice(0, 300);
            const sessionLost = /session/i.test(message) && /(not found|doesn't exist|does not exist|invalid)/i.test(message);
            throw new FlareSolverrError(sessionLost ? 'session_lost' : 'solve_failed', `FlareSolverr could not load the page: ${message}`);
        }
        return reply.json;
    }

    /** @returns {Promise<string|null>} */
    async ensureSession() {
        if (this.sessionId) {
            return this.sessionId;
        }
        const id = `migasst-${crypto.randomBytes(6).toString('hex')}`;
        try {
            await this.command({ cmd: 'sessions.create', session: id });
            this.sessionId = id;
        } catch (error) {
            if (error.code === 'unreachable') {
                throw error;
            }
            // Sessions are an optimisation; fall back to one-shot requests.
            this.sessionId = null;
        }
        return this.sessionId;
    }

    /**
     * GET `targetUrl` through FlareSolverr and return the upstream status and body,
     * in the same shape as a direct request.
     * @param {string} targetUrl absolute https URL built by the plugin (never user supplied)
     * @param {{cookies?: Array<{name: string, value: string}>}} [options]
     * @returns {Promise<{status: number, body: string}>}
     */
    async fetchPage(targetUrl, { cookies = [] } = {}) {
        const attempt = async () => {
            const session = await this.ensureSession();
            const payload = { cmd: 'request.get', url: targetUrl, maxTimeout: SOLVE_TIMEOUT_MS };
            if (cookies.length) {
                payload.cookies = cookies;
            }
            if (session) {
                payload.session = session;
            }
            return this.command(payload);
        };

        let reply;
        try {
            reply = await attempt();
        } catch (error) {
            if (error.code !== 'session_lost') {
                throw error;
            }
            this.sessionId = null;
            reply = await attempt();
        }
        const solution = reply.solution || {};
        return {
            status: Number.isInteger(solution.status) ? solution.status : 502,
            body: String(solution.response || '').slice(0, MAX_RESPONSE_BYTES),
        };
    }
}

module.exports = {
    FlareSolverrClient,
    FlareSolverrError,
    normalizeEndpoint,
};
