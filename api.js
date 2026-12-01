import { getRequestHeaders } from '../../../../script.js';

async function postPlugin(path, body, fallbackMessage = 'Character search failed') {
    const tokenResponse = await fetch('/csrf-token', { credentials: 'same-origin' });
    if (!tokenResponse.ok) {
        throw new Error(`Could not refresh SillyTavern's CSRF token (HTTP ${tokenResponse.status}).`);
    }
    const tokenData = await tokenResponse.json();
    if (typeof tokenData?.token !== 'string' || !tokenData.token) {
        throw new Error('SillyTavern returned an invalid CSRF token.');
    }
    const response = await fetch(`/api/plugins/migration-assistant/${path}`, {
        method: 'POST',
        headers: {
            ...getRequestHeaders(),
            'Content-Type': 'application/json',
            'X-CSRF-Token': tokenData.token,
        },
        credentials: 'same-origin',
        body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(payload.error || `${fallbackMessage} (HTTP ${response.status}).`);
        error.status = response.status;
        error.code = payload.code || null;
        // True when the user must set up (or re-test) FlareSolverr before searching can continue.
        error.flaresolverrRequired = !!payload.flaresolverrRequired;
        throw error;
    }
    return payload;
}

/**
 * Same-origin server-plugin proxy for the Character.AI recovery search API.
 * The session cookie is sent only with the request and is never persisted.
 */
export async function searchCharactersByGreeting(greeting, options = {}) {
    const request = (text) => postPlugin('character-search', {
        greeting: String(text || '').slice(0, 140),
        sessionCookie: options.sessionCookie,
        nsfw: !!options.nsfw,
        flaresolverrUrl: String(options.flaresolverrUrl || '').trim() || undefined,
    });
    let payload;
    try {
        payload = await request(greeting);
    } catch (error) {
        if (error.status !== 422) {
            throw error;
        }
        console.warn('[migration-assistant] Character search returned HTTP 422; retrying with a shorter greeting.');
        try {
            payload = await request(String(greeting || '').slice(0, 120));
        } catch (retryError) {
            if (retryError.status === 422) {
                retryError.message = 'The provider rejected the shortened greeting (HTTP 422). Edit or shorten the greeting before retrying.';
            }
            throw retryError;
        }
    }
    return Array.isArray(payload.results) ? payload.results : [];
}

export async function searchCharactersByQuery(query, options = {}) {
    return searchCharactersByGreeting(query, options);
}

/**
 * Ask the server plugin to verify a FlareSolverr instance. On success the server
 * lifts any earlier Cloudflare (HTTP 403) lockout on searching.
 * @param {string} url address of the FlareSolverr instance, e.g. 192.168.1.20:8191
 * @returns {Promise<{ok: boolean, version: string|null}>}
 */
export async function testFlareSolverr(url) {
    return postPlugin('flaresolverr/test', { url: String(url || '').trim() }, 'FlareSolverr connection test failed');
}

export async function downloadCharacterImage(url) {
    const payload = await postPlugin('character-image', { url });
    return payload.imageDataUrl;
}

export async function fetchCharacterById() {
    return null;
}
