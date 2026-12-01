import { getRequestHeaders } from '../../../../script.js';

async function postPlugin(path, body) {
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
        const error = new Error(payload.error || `Character search failed (HTTP ${response.status}).`);
        error.status = response.status;
        throw error;
    }
    return payload;
}

/**
 * Same-origin server-plugin proxy for the Character.AI recovery search API.
 * The session cookie is sent only with the request and is never persisted.
 */
export async function searchCharactersByGreeting(greeting, options = {}) {
    const payload = await postPlugin('character-search', {
        greeting: String(greeting || '').slice(0, 140),
        sessionCookie: options.sessionCookie,
        nsfw: !!options.nsfw,
    });
    return Array.isArray(payload.results) ? payload.results : [];
}

export async function searchCharactersByQuery(query, options = {}) {
    return searchCharactersByGreeting(query, options);
}

export async function downloadCharacterImage(url) {
    const payload = await postPlugin('character-image', { url });
    return payload.imageDataUrl;
}

export async function fetchCharacterById() {
    return null;
}
