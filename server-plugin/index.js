'use strict';

const path = require('path');
const fs = require('fs');
const https = require('https');
const { createSession, getSession, getSessionByClientKey, destroySession, destroyAll } = require('./lib/sessions');
const { extractExportZip } = require('./lib/zip');
const { parseExport, applyChatOverrides } = require('./lib/parse');
const { buildCharacterClusters, applyMatchOverrides, buildImportPlan } = require('./lib/match');
const { materializeImportPayloads, stagePayloads } = require('./lib/import');
const { FlareSolverrClient, FlareSolverrError, normalizeEndpoint } = require('./lib/flaresolverr');

const PLUGIN_ID = 'migration-assistant';
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const SEARCH_HOST = 'caibotlist.com';
const FLARESOLVERR_URL = 'https://github.com/FlareSolverr/FlareSolverr';
const FLARESOLVERR_MAX_CONSECUTIVE_FAILURES = 3;

const flaresolverr = new FlareSolverrClient();

/**
 * Direct (non-proxied) search request to the provider.
 * @param {string} queryString
 * @param {string} sessionCookie
 * @returns {Promise<{status: number, body: string}>}
 */
function fetchSearchDirect(queryString, sessionCookie) {
    return new Promise((resolve, reject) => {
        const request = https.request({
            hostname: SEARCH_HOST,
            path: `/api/recovery/search?${queryString}`,
            method: 'GET',
            headers: {
                Cookie: `session=${sessionCookie}`,
                Accept: 'text/html,application/json',
            },
            timeout: 15000,
        }, (upstream) => {
            const chunks = [];
            let size = 0;
            upstream.on('data', (chunk) => {
                size += chunk.length;
                if (size > 2 * 1024 * 1024) {
                    request.destroy(new Error('Character search response exceeded 2 MB.'));
                    return;
                }
                chunks.push(chunk);
            });
            upstream.on('end', () => resolve({
                status: upstream.statusCode || 502,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
        });
        request.on('timeout', () => request.destroy(new Error('Character search request timed out.')));
        request.on('error', reject);
        request.end();
    });
}

/**
 * Bounded JSON body parser that does not depend on a specific Express build.
 * Rejects oversized payloads and invalid JSON.
 */
function jsonParser(req, res, next) {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
        next();
        return;
    }
    const chunks = [];
    let size = 0;
    const limit = 8 * 1024 * 1024;
    req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
            res.status(413).json({ error: 'JSON body too large.' });
            req.destroy();
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', () => {
        if (res.headersSent) {
            return;
        }
        if (!chunks.length) {
            req.body = {};
            next();
            return;
        }
        try {
            req.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                res.status(400).json({ error: 'JSON body must be an object.' });
                return;
            }
            next();
        } catch {
            res.status(400).json({ error: 'Invalid JSON body.' });
        }
    });
}

/**
 * Require a valid session; send 404 otherwise.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
function requireSession(req, res) {
    const sessionId = String(req.params.sessionId || req.body?.sessionId || '');
    const session = getSession(sessionId);
    if (!session) {
        res.status(404).json({ error: 'Session not found or expired.' });
        return null;
    }
    return { sessionId, session };
}

/**
 * Slim chat list for UI review (omit full message bodies until requested).
 * @param {object} parsed
 */
function summarizeChats(parsed) {
    return parsed.chats.map((c) => ({
        chatId: c.chatId,
        messageCount: c.messageCount,
        startedAt: c.startedAt,
        endedAt: c.endedAt,
        greetingPreview: String(c.greeting || '').slice(0, 180),
        skip: !!c.skip,
        characterKey: c.characterKey,
        roleSummary: c.messages.reduce((acc, m) => {
            acc[m.role] = (acc[m.role] || 0) + 1;
            return acc;
        }, {}),
    }));
}

function summarizeClusters(matchResult) {
    return matchResult.clusters.map((c) => ({
        clusterId: c.clusterId,
        greetingPreview: String(c.greeting || '').slice(0, 200),
        chatCount: c.chatIds.length,
        messageCount: c.messageCount,
        match: c.match
            ? {
                key: c.match.key,
                name: c.match.name,
                source: c.match.source,
                greetingPreview: String(c.match.greeting || '').slice(0, 160),
                hasDefinition: !!c.match.definition,
                imageUrl: c.match.imageUrl || null,
            }
            : null,
        matchSource: c.matchSource,
        matchConfidence: c.matchConfidence,
        needsSearch: c.needsSearch,
        candidates: (c.candidates || []).map((x) => ({
            key: x.key,
            name: x.name,
            greetingPreview: String(x.greeting || '').slice(0, 120),
        })),
        overrides: c.overrides || null,
    }));
}

function summarizePlan(plan) {
    return plan.items.map((item) => ({
        clusterId: item.clusterId,
        name: item.character.name,
        matchSource: item.matchSource,
        matchConfidence: item.matchConfidence,
        chatCount: item.chatCount,
        messageCount: item.messageCount,
        include: item.include,
        firstMesPreview: String(item.character.first_mes || '').slice(0, 160),
        hasDefinition: !!item.character.personality,
        hasAvatar: !!item.character.avatarImage,
    }));
}

function markProcessStep(session, step) {
    session.data.step = step;
    session.data.processUpdatedAt = Date.now();
}

function sessionSnapshot(sessionId, session) {
    const parsed = session.data.parsed;
    if (!parsed) {
        return null;
    }

    const step = session.data.step;
    const derivedStep = step === 'chats-confirmed' && !session.data.matchResult
        ? 'chats'
        : step === 'chats' || step === 'chats-confirmed'
            ? (session.data.matchResult ? 'match' : 'chats')
            : step === 'match' ? 'match'
                : step === 'match-confirmed' ? 'search'
                    : step === 'plan' ? 'import'
                        : step === 'imported' ? 'import'
                            : 'chats';
    const clientStepIsCurrent = ['upload', 'chats', 'match', 'search', 'import', 'profiles'].includes(session.data.clientStep)
        && (session.data.clientStepUpdatedAt || 0) >= (session.data.processUpdatedAt || 0);
    const uiStep = clientStepIsCurrent
        ? session.data.clientStep
        : derivedStep;
    const chatOverrides = parsed.chats.map((chat) => ({
        chatId: chat.chatId,
        skip: !!chat.skip,
        roles: chat.messages.flatMap((message, index) => message.roleSource === 'manual'
            ? [{ index, role: message.role }]
            : []),
    })).filter((override) => override.skip || override.roles.length);

    return {
        sessionId,
        step: uiStep,
        user: parsed.user,
        stats: parsed.stats,
        imageCount: session.data.imageCount || 0,
        chats: summarizeChats(parsed),
        characters: parsed.characters.map((c) => ({
            key: c.key,
            name: c.name,
            title: c.title,
            description: String(c.description || '').slice(0, 20000),
            greeting: String(c.greeting || '').slice(0, 20000),
            definition: String(c.definition || '').slice(0, 100000),
            greetingPreview: String(c.greeting || '').slice(0, 160),
            hasDefinition: !!c.definition,
        })),
        chatOverrides,
        clusters: session.data.matchResult ? summarizeClusters(session.data.matchResult) : [],
        matchSummary: session.data.matchResult?.summary || null,
        matchOverrides: (session.data.matchResult?.clusters || [])
            .filter((cluster) => cluster.overrides)
            .map((cluster) => cluster.overrides),
        planItems: session.data.plan ? summarizePlan(session.data.plan) : [],
        planSummary: session.data.plan?.summary || null,
        importPrepared: step === 'imported',
    };
}

/**
 * @param {import('express').Router} router
 */
async function init(router) {
    router.get('/probe', (_req, res) => res.sendStatus(204));

    let searchBlockedUntil = 0;
    let searchUnauthorized = false;
    let searchForbidden = false;
    let searchInFlight = false;
    let flareFailures = 0;
    router.post('/character-search', jsonParser, async (req, res) => {
        const greeting = typeof req.body?.greeting === 'string' ? req.body.greeting.slice(0, 140) : '';
        const sessionCookie = typeof req.body?.sessionCookie === 'string'
            ? req.body.sessionCookie.trim().replace(/^session=/i, '')
            : '';
        if (!greeting || !sessionCookie || /[\r\n;]/.test(sessionCookie)) {
            return res.status(400).json({ error: 'A greeting and valid c.ai botlist session cookie are required.' });
        }
        if (searchUnauthorized) {
            return res.status(401).json({ error: 'Character search was disabled after an unauthorized response. Check your session cookie and restart SillyTavern to retry.' });
        }
        let flaresolverrOrigin = null;
        if (typeof req.body?.flaresolverrUrl === 'string' && req.body.flaresolverrUrl.trim()) {
            try {
                flaresolverrOrigin = normalizeEndpoint(req.body.flaresolverrUrl);
            } catch (error) {
                return res.status(400).json({ error: error.message, code: error.code, flaresolverrRequired: true });
            }
        }
        if (searchForbidden && !flaresolverrOrigin) {
            return res.status(403).json({
                error: `Character search was blocked by Cloudflare (HTTP 403). Set up FlareSolverr (${FLARESOLVERR_URL}), enter its address in the Auto Search stage and run the connection test. Searches stay disabled until it works.`,
                flaresolverrRequired: true,
            });
        }
        if (Date.now() < searchBlockedUntil) {
            return res.status(429).json({ error: 'Character search is rate limited. Try again after the 10-minute cooldown.' });
        }
        if (searchInFlight) {
            return res.status(409).json({ error: 'Another character search is still running. Retry when it completes.' });
        }
        const query = new URLSearchParams({
            q: greeting,
            creator: '',
            character_name: '',
            fandom: '',
            avatar: '',
            last_seen_days: '',
            content_rating: req.body?.nsfw ? 'both' : 'sfw',
        });
        searchInFlight = true;
        try {
            let result;
            if (flaresolverrOrigin) {
                await flaresolverr.ensureVerified(flaresolverrOrigin);
                // A working FlareSolverr lifts the earlier 403 lockout.
                searchForbidden = false;
                result = await flaresolverr.fetchPage(
                    `https://${SEARCH_HOST}/api/recovery/search?${query.toString()}`,
                    { cookies: [{ name: 'session', value: sessionCookie }] },
                );
            } else {
                result = await fetchSearchDirect(query.toString(), sessionCookie);
            }
            searchInFlight = false;
            if (result.status === 429 || result.status === 503) {
                searchBlockedUntil = Date.now() + 10 * 60 * 1000;
                console.warn(`[migration-assistant] Character search provider returned HTTP ${result.status}; cooling down for 10 minutes.`);
                return res.status(result.status).json({ error: `Character search provider returned HTTP ${result.status}. Try again in 10 minutes.` });
            }
            if (result.status === 401) {
                searchUnauthorized = true;
                console.error('[migration-assistant] Character search provider returned HTTP 401; further searches disabled.');
                return res.status(401).json({ error: 'The provider rejected the session cookie. Sign in again and reload SillyTavern.' });
            }
            if (result.status === 403) {
                searchForbidden = true;
                if (flaresolverrOrigin) {
                    flaresolverr.reset();
                    console.error('[migration-assistant] Character search still returned HTTP 403 through FlareSolverr; automated searches disabled.');
                    return res.status(403).json({
                        error: 'Cloudflare still blocked the request even through FlareSolverr (HTTP 403). Make sure FlareSolverr is up to date, then run the connection test again. Searches stay disabled until it passes.',
                        flaresolverrRequired: true,
                    });
                }
                console.error('[migration-assistant] Character search provider returned HTTP 403; automated searches disabled until FlareSolverr is set up.');
                return res.status(403).json({
                    error: `Character search was blocked by Cloudflare (HTTP 403). Set up FlareSolverr (${FLARESOLVERR_URL}), enter its address in the Auto Search stage and run the connection test. Searches stay disabled until it works.`,
                    flaresolverrRequired: true,
                });
            }
            if (result.status !== 200) {
                console.error(`[migration-assistant] Character search provider returned HTTP ${result.status}.`);
                return res.status(result.status).json({
                    error: `Character search provider returned HTTP ${result.status}. You can retry.`,
                    retryable: true,
                });
            }
            const decodeHtml = (value) => String(value || '')
                .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
                .replace(/&lt;/g, '<').replace(/&gt;/g, ' ').replace(/&nbsp;/g, ' ')
                .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            const results = [];
            const articles = result.body.match(/<article\b[\s\S]*?<\/article>/gi) || [];
            for (const article of articles.slice(0, 10)) {
                const profile = article.match(/href=["']\/character\/[^/"']+\/([^"']+)["']/i);
                const title = article.match(/<p\b[^>]*class=["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
                const image = article.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
                const subtitle = article.match(/<p\b[^>]*class=["'][^"']*\bsubtitle\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
                const creator = article.match(/href=["']\/profile\/([^"']+)["']/i);
                const name = decodeHtml(title?.[1]);
                if (!name || !image?.[1]) {
                    continue;
                }
                const imageUrl = new URL(image[1].replace(/&amp;/g, '&'), 'https://caibotlist.com');
                if (imageUrl.protocol !== 'https:' || !['characterai.io', 'caibotlist.com'].includes(imageUrl.hostname)) {
                    continue;
                }
                results.push({
                    id: decodeURIComponent(profile?.[1] || ''),
                    name: name.slice(0, 120),
                    creator: decodeHtml(creator?.[1]).slice(0, 120),
                    description: decodeHtml(subtitle?.[1]).slice(0, 500),
                    imageUrl: imageUrl.toString(),
                });
            }
            flareFailures = 0;
            return res.json({ results });
        } catch (error) {
            searchInFlight = false;
            if (error instanceof FlareSolverrError) {
                console.error(`[migration-assistant] FlareSolverr error (${error.code}):`, error.message);
                if (error.code === 'solve_failed') {
                    flareFailures += 1;
                    if (flareFailures >= FLARESOLVERR_MAX_CONSECUTIVE_FAILURES) {
                        flareFailures = 0;
                        searchForbidden = true;
                        flaresolverr.reset();
                        return res.status(403).json({
                            error: `FlareSolverr failed to get past Cloudflare ${FLARESOLVERR_MAX_CONSECUTIVE_FAILURES} times in a row, so searches were stopped. Check FlareSolverr's logs, then run the connection test again.`,
                            flaresolverrRequired: true,
                        });
                    }
                    return res.status(502).json({ error: error.message, code: error.code, retryable: true });
                }
                return res.status(502).json({ error: error.message, code: error.code, flaresolverrRequired: true });
            }
            console.error('[migration-assistant] Character search request failed:', error.message);
            return res.status(502).json({ error: 'Character search request failed. Check the server connection and retry.' });
        }
    });

    router.post('/flaresolverr/test', jsonParser, async (req, res) => {
        let origin;
        try {
            origin = normalizeEndpoint(req.body?.url);
        } catch (error) {
            return res.status(400).json({ error: error.message, code: error.code });
        }
        if (searchInFlight) {
            return res.status(409).json({ error: 'A character search is still running. Try again when it completes.' });
        }
        try {
            const info = await flaresolverr.verify(origin);
            // FlareSolverr is set up and functional: allow searching again.
            searchForbidden = false;
            flareFailures = 0;
            return res.json({ ok: true, version: info.version });
        } catch (error) {
            const code = error instanceof FlareSolverrError ? error.code : 'unreachable';
            console.warn(`[migration-assistant] FlareSolverr test failed (${code}):`, error.message);
            return res.status(502).json({ error: error instanceof FlareSolverrError ? error.message : 'Could not connect to FlareSolverr.', code });
        }
    });

    router.post('/character-image', jsonParser, async (req, res) => {
        let imageUrl;
        try {
            imageUrl = new URL(String(req.body?.url || ''));
        } catch {
            return res.status(400).json({ error: 'Invalid character image URL.' });
        }
        if (imageUrl.protocol !== 'https:' || !['characterai.io', 'caibotlist.com'].includes(imageUrl.hostname)) {
            return res.status(400).json({ error: 'Character image host is not allowed.' });
        }
        try {
            const image = await new Promise((resolve, reject) => {
                const request = https.get(imageUrl, { timeout: 15000 }, (upstream) => {
                    if (upstream.statusCode !== 200 || !/^image\/(?:png|jpeg|webp)$/i.test(upstream.headers['content-type'] || '')) {
                        upstream.resume();
                        reject(new Error(`Image provider returned HTTP ${upstream.statusCode || 502}.`));
                        return;
                    }
                    const chunks = [];
                    let size = 0;
                    upstream.on('data', (chunk) => {
                        size += chunk.length;
                        if (size > 4 * 1024 * 1024) {
                            request.destroy(new Error('Character image exceeds 4 MB.'));
                            return;
                        }
                        chunks.push(chunk);
                    });
                    upstream.on('end', () => resolve({
                        type: upstream.headers['content-type'].split(';')[0],
                        data: Buffer.concat(chunks).toString('base64'),
                    }));
                });
                request.on('timeout', () => request.destroy(new Error('Character image request timed out.')));
                request.on('error', reject);
            });
            return res.json({ imageDataUrl: `data:${image.type};base64,${image.data}` });
        } catch (error) {
            console.error('[migration-assistant] Character image download failed:', error.message);
            return res.status(502).json({ error: 'Could not download the selected character image.' });
        }
    });

    router.get('/session/restore/:clientKey', (req, res) => {
        const found = getSessionByClientKey(String(req.params.clientKey || ''));
        if (!found) {
            return res.status(404).json({ error: 'No active migration session.' });
        }
        const snapshot = sessionSnapshot(found.id, found.session);
        if (!snapshot) {
            return res.status(404).json({ error: 'Migration session is not ready.' });
        }
        return res.json(snapshot);
    });

    router.get('/session/:sessionId/state', (req, res) => {
        const ctx = requireSession(req, res);
        if (!ctx) {
            return;
        }
        const snapshot = sessionSnapshot(ctx.sessionId, ctx.session);
        if (!snapshot) {
            return res.status(409).json({ error: 'Migration session is not ready.' });
        }
        return res.json(snapshot);
    });

    router.post('/session/:sessionId/progress', jsonParser, (req, res) => {
        const ctx = requireSession(req, res);
        if (!ctx) {
            return;
        }
        const allowedSteps = ['upload', 'chats', 'match', 'search', 'import', 'profiles'];
        const step = String(req.body?.step || '');
        if (!allowedSteps.includes(step)) {
            return res.status(400).json({ error: 'Invalid migration step.' });
        }
        ctx.session.data.clientStep = step;
        ctx.session.data.clientStepUpdatedAt = Date.now();
        return res.json({ ok: true });
    });

    router.post('/upload', (req, res) => {
        let sessionId = null;
        const uploadedFile = req.file;
        try {
            if (!uploadedFile || uploadedFile.fieldname !== 'avatar') {
                return res.status(400).json({ error: 'Missing uploaded export file.' });
            }
            if (uploadedFile.size > MAX_UPLOAD_BYTES) {
                return res.status(413).json({ error: 'Export files must be smaller than 200 MB.' });
            }

            const name = String(uploadedFile.originalname || '').toLowerCase();
            const isZip = name.endsWith('.zip')
                || uploadedFile.mimetype === 'application/zip'
                || uploadedFile.mimetype === 'application/x-zip-compressed';
            const isJson = name.endsWith('.json')
                || uploadedFile.mimetype === 'application/json'
                || uploadedFile.mimetype === 'text/json';
            if (!isZip && !isJson) {
                return res.status(400).json({ error: 'Choose a CharacterAI export .zip or message .json file.' });
            }

            const buffer = Buffer.isBuffer(uploadedFile.buffer)
                ? uploadedFile.buffer
                : fs.readFileSync(uploadedFile.path);
            if (!buffer.length) {
                return res.status(400).json({ error: 'Uploaded export file is empty.' });
            }

            const clientKey = typeof req.body?.clientKey === 'string' && /^[a-f0-9]{48}$/.test(req.body.clientKey)
                ? req.body.clientKey
                : null;
            const created = createSession(clientKey);
            sessionId = created.id;
            let parsed;
            let imageCount = 0;
            if (isZip) {
                const extracted = extractExportZip(buffer, created.dir);
                parsed = parseExport(extracted.files.messages, extracted.files.characters, extracted.files.user);
                imageCount = extracted.imageCount;
            } else {
                const messagesPath = path.join(created.dir, 'message.json');
                fs.writeFileSync(messagesPath, buffer);
                parsed = parseExport(messagesPath, null, null);
            }

            const session = getSession(sessionId);
            session.data.parsed = parsed;
            session.data.imageCount = imageCount;
            markProcessStep(session, 'chats');

            return res.json({
                sessionId,
                user: parsed.user,
                stats: parsed.stats,
                imageCount,
                chats: summarizeChats(parsed),
                characters: parsed.characters.map((c) => ({
                    key: c.key,
                    name: c.name,
                    title: c.title,
                    description: String(c.description || '').slice(0, 20000),
                    greeting: String(c.greeting || '').slice(0, 20000),
                    definition: String(c.definition || '').slice(0, 100000),
                    greetingPreview: String(c.greeting || '').slice(0, 160),
                    hasDefinition: !!c.definition,
                })),
            });
        } catch (error) {
            if (sessionId) {
                destroySession(sessionId);
            }
            console.error('[migration-assistant] upload failed:', error.message);
            return res.status(400).json({ error: 'Could not process the uploaded export.' });
        } finally {
            if (uploadedFile?.path) {
                try {
                    fs.unlinkSync(uploadedFile.path);
                } catch (error) {
                    if (error.code !== 'ENOENT') {
                        console.warn('[migration-assistant] could not remove temporary upload:', error.message);
                    }
                }
            }
        }
    });

    router.get('/session/:sessionId/chat/:chatId', (req, res) => {
        const ctx = requireSession(req, res);
        if (!ctx) {
            return;
        }
        const chatId = String(req.params.chatId || '');
        if (!/^[a-f0-9-]{36}$/i.test(chatId)) {
            return res.status(400).json({ error: 'Invalid chat id.' });
        }
        const chat = ctx.session.data.parsed?.chats?.find((c) => c.chatId === chatId);
        if (!chat) {
            return res.status(404).json({ error: 'Chat not found.' });
        }
        return res.json({ chat });
    });

    router.post('/session/:sessionId/chats/overrides', jsonParser, (req, res) => {
        const ctx = requireSession(req, res);
        if (!ctx) {
            return;
        }
        try {
            const overrides = Array.isArray(req.body?.overrides) ? req.body.overrides.slice(0, 5000) : [];
            applyChatOverrides(ctx.session.data.parsed, overrides);
            markProcessStep(ctx.session, 'chats-confirmed');
            return res.json({
                ok: true,
                chats: summarizeChats(ctx.session.data.parsed),
            });
        } catch (error) {
            console.error('[migration-assistant] chat overrides failed:', error.message);
            return res.status(400).json({ error: 'Invalid chat overrides.' });
        }
    });

    router.post('/session/:sessionId/match', jsonParser, (req, res) => {
        const ctx = requireSession(req, res);
        if (!ctx) {
            return;
        }
        try {
            const matchResult = buildCharacterClusters(ctx.session.data.parsed);
            ctx.session.data.matchResult = matchResult;
            markProcessStep(ctx.session, 'match');
            return res.json({
                summary: matchResult.summary,
                clusters: summarizeClusters(matchResult),
            });
        } catch (error) {
            console.error('[migration-assistant] match failed:', error.message);
            return res.status(500).json({ error: 'Character matching failed.' });
        }
    });

    router.post('/session/:sessionId/match/overrides', jsonParser, (req, res) => {
        const ctx = requireSession(req, res);
        if (!ctx) {
            return;
        }
        try {
            if (!ctx.session.data.matchResult) {
                return res.status(400).json({ error: 'Run matching first.' });
            }
            const overrides = Array.isArray(req.body?.overrides) ? req.body.overrides.slice(0, 5000) : [];
            // Strip unexpected fields from inbound character objects
            const cleaned = overrides.map((o) => ({
                clusterId: String(o.clusterId || ''),
                action: ['keep', 'replace', 'skip', 'manual'].includes(o.action) ? o.action : 'keep',
                character: o.character && typeof o.character === 'object'
                    ? {
                        key: String(o.character.key || '').slice(0, 120),
                        source: String(o.character.source || 'manual').slice(0, 40),
                        name: String(o.character.name || '').slice(0, 120),
                        title: o.character.title ? String(o.character.title).slice(0, 200) : null,
                        description: String(o.character.description || '').slice(0, 20000),
                        greeting: String(o.character.greeting || '').slice(0, 20000),
                        definition: String(o.character.definition || '').slice(0, 100000),
                        imageUrl: sanitizeImageRef(o.character.imageUrl),
                    }
                    : undefined,
            }));
            applyMatchOverrides(ctx.session.data.matchResult, cleaned);
            markProcessStep(ctx.session, 'match-confirmed');
            return res.json({ ok: true, summary: ctx.session.data.matchResult.summary });
        } catch (error) {
            console.error('[migration-assistant] match overrides failed:', error.message);
            return res.status(400).json({ error: 'Invalid match overrides.' });
        }
    });

    router.post('/session/:sessionId/plan', jsonParser, (req, res) => {
        const ctx = requireSession(req, res);
        if (!ctx) {
            return;
        }
        try {
            if (!ctx.session.data.matchResult) {
                return res.status(400).json({ error: 'Confirm character matches first.' });
            }
            const plan = buildImportPlan(ctx.session.data.parsed, ctx.session.data.matchResult);
            ctx.session.data.plan = plan;
            markProcessStep(ctx.session, 'plan');
            return res.json({
                summary: plan.summary,
                items: summarizePlan(plan),
            });
        } catch (error) {
            console.error('[migration-assistant] plan failed:', error.message);
            return res.status(500).json({ error: 'Could not build import plan.' });
        }
    });

    router.post('/session/:sessionId/import', jsonParser, (req, res) => {
        const ctx = requireSession(req, res);
        if (!ctx) {
            return;
        }
        try {
            if (!ctx.session.data.plan) {
                return res.status(400).json({ error: 'Build an import plan first.' });
            }
            const includeClusterIds = Array.isArray(req.body?.includeClusterIds)
                ? req.body.includeClusterIds.map(String).slice(0, 5000)
                : [];

            // Allow toggling include flags before materializing
            if (Array.isArray(req.body?.excludeClusterIds)) {
                const exclude = new Set(req.body.excludeClusterIds.map(String));
                for (const item of ctx.session.data.plan.items) {
                    if (exclude.has(item.clusterId)) {
                        item.include = false;
                    }
                }
            }

            const payloads = materializeImportPayloads(ctx.session.data.plan, { includeClusterIds });
            const staging = stagePayloads(ctx.session.dir, payloads);
            markProcessStep(ctx.session, 'imported');
            ctx.session.data.payloadCount = payloads.length;

            return res.json({
                ok: true,
                count: payloads.length,
                staged: path.basename(staging),
                payloads: payloads.map((p) => ({
                    clusterId: p.clusterId,
                    character: p.character,
                    chats: p.chats,
                    avatarImage: p.avatarImage,
                })),
            });
        } catch (error) {
            console.error('[migration-assistant] import failed:', error.message);
            return res.status(500).json({ error: 'Import materialization failed.' });
        }
    });

    router.delete('/session/:sessionId', (req, res) => {
        const sessionId = String(req.params.sessionId || '');
        destroySession(sessionId);
        return res.sendStatus(204);
    });

    router.delete('/session/client/:clientKey', (req, res) => {
        const found = getSessionByClientKey(String(req.params.clientKey || ''));
        if (found) {
            destroySession(found.id);
        }
        return res.sendStatus(204);
    });

    console.log(`[${PLUGIN_ID}] Server plugin loaded`);
    return Promise.resolve();
}

/**
 * Allow supported image data URLs or http(s) URLs ending in jpg/png, or null.
 * @param {unknown} value
 * @returns {string|null}
 */
function sanitizeImageRef(value) {
    if (value == null || value === '') {
        return null;
    }
    const str = String(value).trim();
    if (str.length > 6_000_000) {
        return null;
    }
    // Image data URLs from the validated character-image proxy.
    if (/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=\s]+$/i.test(str)) {
        return str.replace(/\s+/g, '');
    }
    if (str.length > 2048) {
        return null;
    }
    try {
        const url = new URL(str);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return null;
        }
        if (!/\.(png|jpe?g)$/i.test(url.pathname)) {
            return null;
        }
        return url.toString();
    } catch {
        return null;
    }
}

async function exit() {
    await flaresolverr.close();
    destroyAll();
    console.log(`[${PLUGIN_ID}] Server plugin unloaded`);
    return Promise.resolve();
}

module.exports = {
    init,
    exit,
    info: {
        id: PLUGIN_ID,
        name: 'Migration Assistant',
        description: 'Parses CharacterAI data exports and prepares SillyTavern import payloads.',
    },
};
