import { downloadCharacterImage, searchCharactersByGreeting, searchCharactersByQuery, testFlareSolverr } from './api.js';
import { getUserAvatars, initPersona } from '../../../../scripts/personas.js';
import { getRequestHeaders, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';

const MODULE_NAME = 'st-migrationasst';
const PLUGIN_ID = 'migration-assistant';
const RUNTIME_KEY = '__stMigrationAssistantMounted';
const PLUGIN_BASE = `/api/plugins/${PLUGIN_ID}`;
const WIZARD_TEMPLATE_URL = new URL('./wizard.html', import.meta.url).href;
const STYLESHEET_URL = new URL('./style.css?v=12', import.meta.url).href;

const STEPS = ['upload', 'chats', 'match', 'search', 'import', 'profiles'];
const THEME_STORAGE_KEY = 'migasst-theme-v2';
const CLIENT_KEY_STORAGE_KEY = 'migasst-client-key-v1';
const PROGRESS_DB_NAME = 'migasst-progress-v1';
const PROGRESS_STORE_NAME = 'workflows';

const STEP_META = {
    upload: { title: 'Drop your export', next: 'Continue' },
    chats: { title: 'Review sorted chats', next: 'Confirm chats' },
    match: { title: 'Confirm character clusters', next: 'Continue to search' },
    search: { title: 'Find or add characters', next: 'Build import plan' },
    import: { title: 'Import chats', next: 'Import chats' },
    profiles: { title: 'Optional profiles', next: 'Finish' },
};

/** @type {{sessionId: string|null, step: string, chats: any[], characters: any[], clusters: any[], planItems: any[], chatOverrides: Map<string, any>, matchOverrides: Map<string, any>, stats: any}} */
const state = {
    sessionId: null,
    step: 'upload',
    chats: [],
    characters: [],
    clusters: [],
    planItems: [],
    chatOverrides: new Map(),
    matchOverrides: new Map(),
    stats: null,
    openChatId: null,
    /** @type {Map<string, object>} */
    searchHits: new Map(),
    searchDrafts: new Map(),
    profiles: [],
    profilesImported: false,
    importCompleted: false,
    importPrepared: false,
    importInProgress: false,
    importedClusterIds: new Set(),
    importedCharacterFiles: new Map(),
    importTargets: new Map(),
    exportProfileChoices: new Map(),
    manualSearchClusters: new Set(),
    clientKey: null,
};

let progressDbPromise = null;
let progressWriteQueue = Promise.resolve();
let serverStepWriteQueue = Promise.resolve();
let progressSaveTimer = null;
let activeUploadController = null;
let longTaskCount = 0;
let longTaskShowTimer = null;
let longTaskRotationTimer = null;
let longTaskMessageIndex = 0;
let longTaskIsUpload = false;

const LONG_TASK_MESSAGES = [
    'Still working. Your migration is in progress.',
    'You talk a lot, give us a few minutes to read it all.',
    "That's a lot of words, let us sort through it, grab a coffee.",
    'This migration has more plot than a season finale. Almost there.',
];

function getContext() {
    return SillyTavern.getContext();
}

function getExistingCharacters() {
    const characters = getContext()?.characters || window.characters;
    return Array.isArray(characters)
        ? characters.filter((character) => typeof character.avatar === 'string' && character.avatar)
        : [];
}

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function boundedText(value, maxLength = 20000) {
    return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

function normalizeCardData(value) {
    const source = value?.data && typeof value.data === 'object' ? value.data : value;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
        throw new Error('Character card data must be a JSON object.');
    }
    const userName = [source.first_name, source.last_name].filter((part) => typeof part === 'string').join(' ').trim();
    const card = {
        name: boundedText(source.name || source.char_name || source.username || userName || value.name, 120).trim(),
        description: boundedText(source.description || source.char_persona || source.persona_description, 20000),
        greeting: boundedText(source.first_mes || source.greeting || source.char_greeting, 20000),
        definition: boundedText(source.personality || source.definition, 100000),
        scenario: boundedText(source.scenario || source.world_scenario, 20000),
        mes_example: boundedText(source.mes_example || source.example_dialogue, 20000),
        creator_notes: boundedText(source.creator_notes || source.creatorcomment || source.creatornotes, 20000),
    };
    if (!card.name) {
        throw new Error('This file does not contain a character name.');
    }
    return card;
}

async function decodeCardMetadata(file) {
    if (file.size > 25 * 1024 * 1024) {
        throw new Error('Character card files must be smaller than 25 MB.');
    }
    if (file.name.toLowerCase().endsWith('.json')) {
        return normalizeCardData(JSON.parse(await file.text()));
    }
    if (file.type !== 'image/png' && !file.name.toLowerCase().endsWith('.png')) {
        throw new Error('Choose a PNG character card or a character JSON file.');
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 8 || signature.some((byte, index) => bytes[index] !== byte)) {
        throw new Error('This file is not a valid PNG image.');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    let encodedCard = '';
    let chunkCount = 0;
    while (offset + 12 <= bytes.length && chunkCount < 4096) {
        const length = view.getUint32(offset);
        const type = new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8));
        const start = offset + 8;
        const end = start + length;
        if (length > 8 * 1024 * 1024 || end + 4 > bytes.length) {
            throw new Error('PNG contains an invalid or oversized metadata chunk.');
        }
        const chunk = bytes.subarray(start, end);
        if (type === 'tEXt') {
            const separator = chunk.indexOf(0);
            if (separator > 0 && new TextDecoder('latin1').decode(chunk.subarray(0, separator)).toLowerCase() === 'chara') {
                encodedCard = new TextDecoder('latin1').decode(chunk.subarray(separator + 1));
            }
        } else if (type === 'iTXt') {
            const separator = chunk.indexOf(0);
            if (separator > 0 && new TextDecoder('latin1').decode(chunk.subarray(0, separator)).toLowerCase() === 'chara') {
                const compressionFlag = chunk[separator + 1];
                let textStart = separator + 3;
                for (let field = 0; field < 2; field += 1) {
                    const nextSeparator = chunk.indexOf(0, textStart);
                    if (nextSeparator < 0) {
                        textStart = chunk.length;
                        break;
                    }
                    textStart = nextSeparator + 1;
                }
                let textBytes = chunk.subarray(textStart);
                if (compressionFlag === 1) {
                    if (typeof DecompressionStream === 'undefined') {
                        throw new Error('This browser cannot read compressed PNG card metadata.');
                    }
                    const stream = new Blob([textBytes]).stream().pipeThrough(new DecompressionStream('deflate'));
                    textBytes = await readStreamLimited(stream, 2 * 1024 * 1024);
                }
                encodedCard = new TextDecoder().decode(textBytes);
            }
        }
        offset = end + 4;
        chunkCount += 1;
        if (type === 'IEND') {
            break;
        }
    }
    if (chunkCount >= 4096) {
        throw new Error('PNG contains too many metadata chunks.');
    }
    if (!encodedCard || encodedCard.length > 2 * 1024 * 1024) {
        throw new Error('No supported SillyTavern character card metadata was found in this PNG.');
    }
    const binary = atob(encodedCard.replace(/\s+/g, ''));
    const cardBytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return normalizeCardData(JSON.parse(new TextDecoder().decode(cardBytes)));
}

function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
        reader.readAsDataURL(file);
    });
}

function safeCardPayload(card) {
    const clean = normalizeCardData(card);
    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: clean.name,
            description: clean.description,
            personality: clean.definition,
            first_mes: clean.greeting,
            scenario: clean.scenario,
            mes_example: clean.mes_example,
            creator_notes: clean.creator_notes,
            system_prompt: '',
            post_history_instructions: '',
            tags: [],
            creator: 'Migration Assistant',
            character_version: '1.0',
            extensions: {},
        },
    };
}

function safeUploadName(value) {
    return String(value || 'character')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || 'character';
}

async function readStreamLimited(stream, maxBytes) {
    const reader = stream.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        size += value.byteLength;
        if (size > maxBytes) {
            await reader.cancel();
            throw new Error('PNG character card metadata is too large.');
        }
        chunks.push(value);
    }
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

async function apiFetch(path, options = {}) {
    const opts = { ...options };
    const isFormData = opts.body instanceof FormData;
    opts.headers = {
        ...getRequestHeaders({ omitContentType: isFormData || !opts.body }),
        ...(options.headers || {}),
    };
    const method = String(opts.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const tokenResponse = await fetch('/csrf-token', { credentials: 'same-origin' });
        if (!tokenResponse.ok) {
            throw new Error(`Could not refresh SillyTavern's CSRF token (HTTP ${tokenResponse.status}).`);
        }
        const tokenData = await tokenResponse.json();
        if (typeof tokenData?.token !== 'string' || !tokenData.token) {
            throw new Error('SillyTavern returned an invalid CSRF token.');
        }
        opts.headers['X-CSRF-Token'] = tokenData.token;
    }
    if (opts.body && !(opts.body instanceof FormData)) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(opts.body);
    }
    opts.credentials = 'same-origin';
    const res = await fetch(`${PLUGIN_BASE}${path}`, opts);
    if (!res.ok) {
        let message = `Request failed (${res.status})`;
        let code = null;
        try {
            const data = await res.json();
            if (data?.error) {
                message = data.error;
                if (data.error === 'Session not found or expired.') {
                    code = 'SESSION_EXPIRED';
                }
            }
        } catch {
            // ignore
        }
        const error = new Error(message);
        error.status = res.status;
        error.code = code;
        throw error;
    }
    if (res.status === 204) {
        return null;
    }
    return res.json();
}

async function getFreshRequestHeaders(options = {}) {
    const tokenResponse = await fetch('/csrf-token', { credentials: 'same-origin' });
    if (!tokenResponse.ok) {
        throw new Error(`Could not refresh SillyTavern's CSRF token (HTTP ${tokenResponse.status}).`);
    }
    const tokenData = await tokenResponse.json();
    if (typeof tokenData?.token !== 'string' || !tokenData.token) {
        throw new Error('SillyTavern returned an invalid CSRF token.');
    }
    return {
        ...getRequestHeaders(options),
        'X-CSRF-Token': tokenData.token,
    };
}

function getClientKey() {
    let key = localStorage.getItem(CLIENT_KEY_STORAGE_KEY);
    if (!key) {
        const bytes = crypto.getRandomValues(new Uint8Array(24));
        key = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        localStorage.setItem(CLIENT_KEY_STORAGE_KEY, key);
    }
    return key;
}

function openProgressDb() {
    if (!globalThis.indexedDB) {
        return Promise.reject(new Error('This browser does not support resumable migration storage.'));
    }
    if (!progressDbPromise) {
        progressDbPromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(PROGRESS_DB_NAME, 1);
            request.onupgradeneeded = () => {
                if (!request.result.objectStoreNames.contains(PROGRESS_STORE_NAME)) {
                    request.result.createObjectStore(PROGRESS_STORE_NAME);
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error('Could not open migration progress storage.'));
        });
    }
    return progressDbPromise;
}

function makeProgressSnapshot() {
    return {
        sessionId: state.sessionId,
        step: state.step,
        chats: state.chats,
        characters: state.characters,
        clusters: state.clusters,
        planItems: state.planItems,
        chatOverrides: [...state.chatOverrides.entries()],
        matchOverrides: [...state.matchOverrides.entries()],
        searchHits: [...state.searchHits.entries()],
        searchDrafts: [...state.searchDrafts.entries()],
        profiles: state.profiles,
        profilesImported: state.profilesImported,
        importCompleted: state.importCompleted,
        importPrepared: state.importPrepared,
        importedClusterIds: [...state.importedClusterIds],
        importedCharacterFiles: [...state.importedCharacterFiles.entries()],
        importTargets: [...state.importTargets.entries()],
        exportProfileChoices: [...state.exportProfileChoices.entries()],
        manualSearchClusters: [...state.manualSearchClusters],
    };
}

function persistProgressSoon() {
    if (progressSaveTimer) {
        clearTimeout(progressSaveTimer);
    }
    progressSaveTimer = setTimeout(() => {
        progressSaveTimer = null;
        void persistProgress();
    }, 250);
}

function persistProgress() {
    if (!state.clientKey) {
        return Promise.resolve();
    }
    const clientKey = state.clientKey;
    document.querySelectorAll('#migasst_search_list [data-cluster-id]').forEach((row) => {
        const fields = {};
        row.querySelectorAll('[data-field]').forEach((input) => {
            if (input.type !== 'file') {
                fields[input.dataset.field] = input.value;
            }
        });
        state.searchDrafts.set(row.dataset.clusterId, {
            fields,
            cardImage: row.dataset.cardImage || null,
        });
    });
    const snapshot = makeProgressSnapshot();
    progressWriteQueue = progressWriteQueue.then(async () => {
        const db = await openProgressDb();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction(PROGRESS_STORE_NAME, 'readwrite');
            transaction.objectStore(PROGRESS_STORE_NAME).put(snapshot, clientKey);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error || new Error('Could not save migration progress.'));
            transaction.onabort = () => reject(transaction.error || new Error('Migration progress save was cancelled.'));
        });
    }).catch((error) => {
        console.error('[migration-assistant] could not save migration progress:', error);
        const status = document.getElementById('migasst_plugin_status');
        if (status) {
            status.textContent = `Migration progress could not be saved: ${error.message}`;
        }
    });
    return progressWriteQueue;
}

async function loadProgress(clientKey) {
    const db = await openProgressDb();
    return new Promise((resolve, reject) => {
        const request = db.transaction(PROGRESS_STORE_NAME, 'readonly')
            .objectStore(PROGRESS_STORE_NAME)
            .get(clientKey);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error || new Error('Could not read saved migration progress.'));
    });
}

async function deleteProgress(clientKey) {
    await progressWriteQueue;
    const db = await openProgressDb();
    await new Promise((resolve, reject) => {
        const transaction = db.transaction(PROGRESS_STORE_NAME, 'readwrite');
        transaction.objectStore(PROGRESS_STORE_NAME).delete(clientKey);
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error('Could not clear migration progress.'));
    });
}

function updateSessionButtons() {
    const resume = document.getElementById('migasst_resume_migration');
    if (resume) {
        resume.hidden = !state.sessionId;
    }
}

async function recoverExpiredSession(error) {
    if (error?.code !== 'SESSION_EXPIRED' || !state.sessionId) {
        return false;
    }

    const clientKey = state.clientKey || localStorage.getItem(CLIENT_KEY_STORAGE_KEY);
    state.clientKey = clientKey;
    state.sessionId = null;
    state.chats = [];
    state.characters = [];
    state.clusters = [];
    state.planItems = [];
    state.chatOverrides.clear();
    state.matchOverrides.clear();
    state.searchHits.clear();
    state.searchDrafts.clear();
    state.profiles = [];
    state.profilesImported = false;
    state.importCompleted = false;
    state.importPrepared = false;
    state.importedClusterIds.clear();
    state.importedCharacterFiles.clear();
    state.importTargets.clear();
    state.exportProfileChoices.clear();
    state.manualSearchClusters.clear();
    state.stats = null;
    state.openChatId = null;
    state.step = 'upload';

    if (clientKey) {
        try {
            await deleteProgress(clientKey);
        } catch (storageError) {
            console.error('[migration-assistant] could not clear expired migration progress:', storageError);
            toastr.error('The old migration session expired, and its saved browser progress could not be cleared.');
        }
    }

    renderChatList();
    renderMatchList();
    renderSearchList();
    renderImportList();
    renderProfileList();
    renderExportProfileList();
    updateSessionButtons();
    setStatus(
        document.getElementById('migasst_upload_status'),
        'This migration session is no longer available, often because SillyTavern was restarted. Re-upload your export to continue.',
        true,
    );
    goToStep('upload');
    return true;
}

function saveServerStep(sessionId, step) {
    serverStepWriteQueue = serverStepWriteQueue.then(() => apiFetch(`/session/${sessionId}/progress`, {
        method: 'POST',
        body: { step },
    })).catch((error) => {
        if (error?.code === 'SESSION_EXPIRED') {
            void recoverExpiredSession(error);
        } else {
            console.error('[migration-assistant] could not save migration step:', error);
        }
    });
}

function restoreSnapshot(snapshot, saved) {
    state.sessionId = snapshot.sessionId;
    state.clientKey = getClientKey();
    state.chats = snapshot.chats || [];
    state.characters = snapshot.characters || [];
    state.clusters = snapshot.clusters || [];
    state.planItems = snapshot.planItems || [];
    state.stats = snapshot.stats || null;
    state.chatOverrides = new Map(saved?.chatOverrides || snapshot.chatOverrides?.map((item) => [item.chatId, item]) || []);
    state.matchOverrides = new Map(saved?.matchOverrides || snapshot.matchOverrides?.map((item) => [item.clusterId, item]) || []);
    state.searchHits = new Map(saved?.searchHits || []);
    state.searchDrafts = new Map(saved?.searchDrafts || []);
    state.profiles = saved?.profiles || [];
    state.profilesImported = !!saved?.profilesImported;
    state.importCompleted = !!saved?.importCompleted;
    state.importPrepared = !!(snapshot.importPrepared || saved?.importPrepared);
    state.importedClusterIds = new Set(saved?.importedClusterIds || []);
    state.importedCharacterFiles = new Map(saved?.importedCharacterFiles || []);
    state.importTargets = new Map(saved?.importTargets || []);
    state.exportProfileChoices = new Map(saved?.exportProfileChoices || []);
    state.manualSearchClusters = new Set(saved?.manualSearchClusters || []);
    const savedStep = STEPS.includes(snapshot.step)
        ? snapshot.step
        : saved?.sessionId === snapshot.sessionId && STEPS.includes(saved.step)
            ? saved.step
            : 'upload';
    state.step = STEPS.includes(snapshot.step)
        ? snapshot.step
        : savedStep;
    renderChatList();
    renderMatchList();
    renderSearchList();
    renderImportList();
    renderProfileList();
    renderExportProfileList();
    const matchStats = document.getElementById('migasst_match_stats');
    if (matchStats && snapshot.matchSummary) {
        matchStats.textContent = `${snapshot.matchSummary.total} clusters · ${snapshot.matchSummary.matchedExport} export-matched · ${snapshot.matchSummary.needsSearch} need search`;
    }
    const importStats = document.getElementById('migasst_import_stats');
    if (importStats && snapshot.planSummary) {
        importStats.textContent = `${snapshot.planSummary.characters} characters · ${snapshot.planSummary.chats} chats · ${snapshot.planSummary.messages} messages`;
    }
    if (snapshot.importPrepared && !state.importCompleted) {
        setStatus(document.getElementById('migasst_import_result'), 'Import was interrupted. Resume to continue without repeating completed imports.');
    }
    for (const [clusterId, draft] of state.searchDrafts) {
        const row = document.querySelector(`#migasst_search_list [data-cluster-id="${CSS.escape(clusterId)}"]`);
        if (!row) {
            continue;
        }
        for (const [field, value] of Object.entries(draft.fields || {})) {
            const input = row.querySelector(`[data-field="${field}"]`);
            if (input && input.type !== 'file') {
                input.value = value;
            }
        }
        if (draft.cardImage) {
            row.dataset.cardImage = draft.cardImage;
        }
    }
    updateSessionButtons();
    goToStep(state.step);
    persistProgress();
}

async function restoreSession() {
    const clientKey = localStorage.getItem(CLIENT_KEY_STORAGE_KEY);
    if (!clientKey || !/^[a-f0-9]{48}$/.test(clientKey)) {
        return false;
    }
    state.clientKey = clientKey;
    let saved = null;
    try {
        saved = await loadProgress(clientKey);
        let snapshot;
        if (saved?.sessionId) {
            try {
                snapshot = await apiFetch(`/session/${saved.sessionId}/state`);
            } catch (error) {
                if (!/session not found|expired/i.test(error.message)) {
                    throw error;
                }
            }
        }
        if (!snapshot) {
            snapshot = await apiFetch(`/session/restore/${clientKey}`);
        }
        restoreSnapshot(snapshot, saved);
        const status = document.getElementById('migasst_plugin_status');
        if (status) {
            status.textContent = 'An unfinished migration is ready to resume.';
        }
        return true;
    } catch (error) {
        if (saved?.sessionId && /no active migration|not ready|session not found|expired/i.test(error.message)) {
            try {
                await deleteProgress(clientKey);
            } catch (storageError) {
                console.error('[migration-assistant] could not clear expired migration progress:', storageError);
                toastr.error('The old migration session expired, and its saved browser progress could not be cleared.');
            }
            setStatus(
                document.getElementById('migasst_upload_status'),
                'This migration session is no longer available, often because SillyTavern was restarted. Re-upload your export to continue.',
                true,
            );
            return false;
        }
        if (!/no active migration|not ready|session not found|expired/i.test(error.message)) {
            console.error('[migration-assistant] could not restore migration:', error);
            const status = document.getElementById('migasst_plugin_status');
            if (status) {
                status.textContent = `Could not resume migration: ${error.message}`;
            }
        }
        return false;
    }
}

async function probePlugin() {
    try {
        const res = await fetch(`${PLUGIN_BASE}/probe`, { method: 'GET' });
        return res.status === 204 || res.ok;
    } catch {
        return false;
    }
}

function setStatus(el, text, isError = false) {
    if (!el) {
        return;
    }
    el.hidden = !text;
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
}

function updateLongTaskMessage() {
    document.querySelectorAll('[data-long-task-message]').forEach((message) => {
        message.textContent = LONG_TASK_MESSAGES[longTaskMessageIndex];
    });
}

function showLongTask() {
    const indicator = document.getElementById(longTaskIsUpload ? 'migasst_upload_long_task' : 'migasst_long_task');
    if (!indicator || longTaskCount === 0) {
        return;
    }
    longTaskMessageIndex = 0;
    updateLongTaskMessage();
    indicator.hidden = false;
    longTaskRotationTimer = setInterval(() => {
        longTaskMessageIndex = (longTaskMessageIndex + 1) % LONG_TASK_MESSAGES.length;
        updateLongTaskMessage();
    }, 5 * 60 * 1000);
}

async function withLongTask(operation, isUpload = false) {
    longTaskCount += 1;
    if (longTaskCount === 1) {
        longTaskIsUpload = isUpload;
        longTaskShowTimer = setTimeout(showLongTask, 5000);
    }
    try {
        return await operation();
    } finally {
        longTaskCount = Math.max(0, longTaskCount - 1);
        if (longTaskCount === 0) {
            clearTimeout(longTaskShowTimer);
            clearInterval(longTaskRotationTimer);
            longTaskShowTimer = null;
            longTaskRotationTimer = null;
            document.querySelectorAll('.migasst-long-task').forEach((indicator) => {
                indicator.hidden = true;
            });
        }
    }
}

function ensureAssets() {
    if (!document.getElementById('migasst_font_link')) {
        const preconnect1 = document.createElement('link');
        preconnect1.rel = 'preconnect';
        preconnect1.href = 'https://fonts.googleapis.com';
        const preconnect2 = document.createElement('link');
        preconnect2.rel = 'preconnect';
        preconnect2.href = 'https://fonts.gstatic.com';
        preconnect2.crossOrigin = 'anonymous';
        const font = document.createElement('link');
        font.id = 'migasst_font_link';
        font.rel = 'stylesheet';
        font.href = 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Sora:wght@400;500;600;700&display=swap';
        document.head.append(preconnect1, preconnect2, font);
    }
    const stylesheetPath = new URL(STYLESHEET_URL).pathname;
    const stylesheet = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .find((link) => link.href && new URL(link.href).pathname === stylesheetPath);
    if (stylesheet) {
        stylesheet.href = STYLESHEET_URL;
    } else if (!document.getElementById('migasst_style_link')) {
        const link = document.createElement('link');
        link.id = 'migasst_style_link';
        link.rel = 'stylesheet';
        link.href = STYLESHEET_URL;
        document.head.appendChild(link);
    }
}

function applyTheme(theme) {
    const selected = theme === 'dark' ? 'dark' : 'light';
    document.getElementById('migasst_wizard')?.setAttribute('data-theme', selected);
    document.getElementById('migration_assistant_settings')?.setAttribute('data-theme', selected);
    const toggle = document.getElementById('migasst_theme_toggle');
    if (toggle) {
        toggle.checked = selected === 'dark';
        toggle.setAttribute('aria-checked', String(toggle.checked));
    }
    const label = document.getElementById('migasst_theme_label');
    if (label) {
        label.textContent = selected === 'dark' ? 'Dark mode' : 'Light mode';
    }
    localStorage.setItem(THEME_STORAGE_KEY, selected);
    extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || {};
    extension_settings[MODULE_NAME].theme = selected;
    saveSettingsDebounced();
}

function initializeTheme() {
    extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || {};
    const savedTheme = extension_settings[MODULE_NAME].theme
        || localStorage.getItem(THEME_STORAGE_KEY)
        || 'dark';
    applyTheme(savedTheme);
}

function openWizard() {
    const wizard = document.getElementById('migasst_wizard');
    if (!wizard) {
        return;
    }
    wizard.hidden = false;
    wizard.classList.add('is-open');
    document.body.style.overflow = 'hidden';
    goToStep(state.sessionId ? state.step : 'upload');
}

function closeWizard() {
    const wizard = document.getElementById('migasst_wizard');
    if (wizard) {
        wizard.classList.remove('is-open');
        wizard.hidden = true;
    }
    document.body.style.overflow = '';
    void persistProgress();
}

function openMigrationWindow() {
    openWizard();
}

async function beginNewMigration() {
    if (state.sessionId) {
        const { Popup } = getContext();
        const confirmed = Popup?.show?.confirm
            ? await Popup.show.confirm(
                'Start a new migration?',
                'This will permanently remove the saved migration that is available to resume.',
            )
            : window.confirm('Start a new migration? This will permanently remove the saved migration that is available to resume.');
        if (!confirmed) {
            return;
        }
        await discardSession(false);
    }
    openWizard();
}

function setNextLabel(label) {
    const next = document.getElementById('migasst_next');
    if (!next) {
        return;
    }
    const span = next.querySelector('span');
    if (span) {
        span.textContent = label;
    } else {
        next.textContent = label;
    }
}

function goToStep(step) {
    if (!STEPS.includes(step)) {
        return;
    }
    state.step = step;
    const current = STEPS.indexOf(step);

    document.querySelectorAll('#migasst_wizard .migasst-panel').forEach((panel) => {
        panel.classList.toggle('is-visible', panel.dataset.panel === step);
    });

    document.querySelectorAll('#migasst_wizard .migasst-step').forEach((item) => {
        const key = item.dataset.step;
        const idx = STEPS.indexOf(key);
        item.classList.toggle('is-active', key === step);
        item.classList.toggle('is-done', idx < current);
        const btn = item.querySelector('.migasst-step-btn');
        if (!btn) {
            return;
        }
        if (!state.sessionId && key !== 'upload') {
            btn.disabled = true;
        } else {
            btn.disabled = idx > current;
        }
    });

    const phase = document.getElementById('migasst_phase_label');
    const heading = document.getElementById('migasst_heading');
    if (phase) {
        phase.textContent = `Step ${current + 1} of ${STEPS.length}`;
    }
    if (heading) {
        heading.textContent = STEP_META[step]?.title || step;
    }

    const back = document.getElementById('migasst_back');
    const next = document.getElementById('migasst_next');
    const danger = document.getElementById('migasst_danger');
    if (back) {
        back.disabled = step === 'upload';
    }
    if (danger) {
        danger.hidden = !(state.sessionId || state.clientKey);
    }
    if (next) {
        next.disabled = step === 'upload' ? !state.sessionId : false;
        const label = step === 'profiles'
            ? (state.profilesImported
                ? 'Finish'
                : state.profiles.some((profile) => profile.include && profile.type)
                    || state.characters.some((character) => state.exportProfileChoices.has(character.key))
                    ? 'Import selected profiles'
                    : 'Skip & finish')
            : step === 'import' && state.importCompleted
                ? 'Continue to profiles'
                : STEP_META[step]?.next || 'Continue';
        setNextLabel(label);
    }
    updateSessionButtons();
    void persistProgress();
    if (state.sessionId) {
        saveServerStep(state.sessionId, step);
    }
}

function handleUpload(file) {
    return withLongTask(() => performUpload(file), true);
}

async function performUpload(file) {
    const status = document.getElementById('migasst_upload_status');
    if (!file) {
        return;
    }
    const fileName = String(file.name || '').toLowerCase();
    const isZip = fileName.endsWith('.zip');
    const isJson = fileName.endsWith('.json');
    if (!isZip && !isJson) {
        setStatus(status, 'Choose an export .zip or message .json file.', true);
        return;
    }
    setStatus(status, isZip ? 'Uploading and parsing export…' : 'Uploading and parsing messages…');
    const form = new FormData();
    state.clientKey = getClientKey();
    form.append('clientKey', state.clientKey);
    form.append('avatar', file, file.name);
    const cancelButton = document.getElementById('migasst_danger');
    if (cancelButton) {
        cancelButton.hidden = false;
    }
    const controller = new AbortController();
    activeUploadController = controller;
    void persistProgress();
    try {
        const data = await apiFetch('/upload', { method: 'POST', body: form, signal: controller.signal });
        state.sessionId = data.sessionId;
        state.chats = data.chats || [];
        state.characters = data.characters || [];
        state.stats = data.stats || null;
        state.chatOverrides = new Map();
        state.matchOverrides = new Map();
        state.importCompleted = false;
        state.importPrepared = false;
        state.importedClusterIds.clear();
        state.importedCharacterFiles.clear();
        state.importTargets.clear();
        state.exportProfileChoices.clear();
        state.manualSearchClusters.clear();
        const characterLabel = data.stats?.characterCount
            ? ` · ${data.stats.characterCount} export characters`
            : ' · no character data (you can add cards later)';
        setStatus(status, `Parsed ${data.stats?.chatCount ?? 0} chats · ${data.stats?.messageCount ?? 0} messages${characterLabel}.`);
        renderChatList();
        renderExportProfileList();
        updateSessionButtons();
        void persistProgress();
        goToStep('chats');
    } catch (error) {
        if (error.name !== 'AbortError') {
            setStatus(status, error.message || 'Upload failed.', true);
        }
    } finally {
        if (activeUploadController === controller) {
            activeUploadController = null;
        }
    }
}

function renderChatList() {
    const list = document.getElementById('migasst_chat_list');
    const stats = document.getElementById('migasst_chat_stats');
    const filter = String(document.getElementById('migasst_chat_filter')?.value || '').toLowerCase();
    if (!list) {
        return;
    }
    const rows = state.chats.filter((c) => {
        if (!filter) {
            return true;
        }
        return `${c.greetingPreview} ${c.chatId}`.toLowerCase().includes(filter);
    });
    if (stats) {
        const skipped = state.chats.filter((c) => c.skip).length;
        stats.textContent = `${state.chats.length} chats · ${skipped} skipped · showing ${rows.length}`;
    }
    if (!rows.length) {
        list.innerHTML = '<div class="migasst-empty">No chats match this filter.</div>';
        return;
    }
    list.innerHTML = rows.map((chat, i) => {
        const override = state.chatOverrides.get(chat.chatId);
        const skipped = override?.skip ?? chat.skip;
        return `
        <article class="migasst-card ${skipped ? 'is-skipped' : ''}" role="listitem" data-chat-id="${escapeHtml(chat.chatId)}" style="animation-delay:${Math.min(i, 12) * 28}ms">
            <div class="migasst-card-body">
                <p class="migasst-card-title">
                    <span class="migasst-badge">${escapeHtml(String(chat.messageCount))} msgs</span>
                    ${escapeHtml((chat.startedAt || '').slice(0, 19) || 'Unknown start')}
                </p>
                <p class="migasst-card-meta">${escapeHtml(chat.chatId)} · bot ${chat.roleSummary?.bot ?? 0} / user ${chat.roleSummary?.user ?? 0}</p>
                <p class="migasst-card-preview">${escapeHtml(chat.greetingPreview || '(empty greeting)')}</p>
            </div>
            <div class="migasst-card-actions">
                <button type="button" class="migasst-btn migasst-btn-ghost migasst-btn-small" data-action="inspect">Inspect</button>
                <button type="button" class="migasst-btn migasst-btn-danger migasst-btn-small" data-action="toggle-skip">${skipped ? 'Unskip' : 'Skip'}</button>
            </div>
        </article>`;
    }).join('');
}

async function openChatDrawer(chatId) {
    const drawer = document.getElementById('migasst_chat_drawer');
    const title = document.getElementById('migasst_chat_drawer_title');
    const msgList = document.getElementById('migasst_msg_list');
    if (!drawer || !msgList || !state.sessionId) {
        return;
    }
    state.openChatId = chatId;
    drawer.hidden = false;
    if (title) {
        title.textContent = `Chat ${chatId.slice(0, 8)}…`;
    }
    msgList.innerHTML = '<p class="migasst-row-meta">Loading…</p>';
    try {
        const data = await apiFetch(`/session/${state.sessionId}/chat/${encodeURIComponent(chatId)}`);
        const override = state.chatOverrides.get(chatId);
        const roleMap = new Map((override?.roles || []).map((r) => [r.index, r.role]));
        msgList.innerHTML = (data.chat?.messages || []).map((m) => {
            const role = roleMap.get(m.index) || m.role;
            return `
            <div class="migasst-msg ${role === 'bot' ? 'is-bot' : 'is-user'}" data-index="${m.index}">
                <div class="migasst-msg-top">
                    <span>${escapeHtml(role)} · ${escapeHtml(m.roleSource || '')}</span>
                    <button type="button" class="migasst-btn migasst-btn-danger migasst-btn-small" data-action="flip-role">Flip role</button>
                </div>
                <div class="migasst-msg-body">${escapeHtml(m.raw_content)}</div>
            </div>`;
        }).join('');
    } catch (error) {
        if (await recoverExpiredSession(error)) {
            return;
        }
        msgList.innerHTML = `<p class="migasst-status is-error">${escapeHtml(error.message)}</p>`;
    }
}

function flipMessageRole(index) {
    if (!state.openChatId) {
        return;
    }
    const current = state.chatOverrides.get(state.openChatId) || { chatId: state.openChatId, roles: [] };
    const roles = Array.isArray(current.roles) ? [...current.roles] : [];
    const existing = roles.find((r) => r.index === index);
    const chat = state.chats.find((c) => c.chatId === state.openChatId);
    void chat;
    const node = document.querySelector(`#migasst_msg_list .migasst-msg[data-index="${index}"]`);
    const currentRole = node?.classList.contains('is-bot') ? 'bot' : 'user';
    const nextRole = currentRole === 'bot' ? 'user' : 'bot';
    if (existing) {
        existing.role = nextRole;
    } else {
        roles.push({ index, role: nextRole });
    }
    state.chatOverrides.set(state.openChatId, { ...current, chatId: state.openChatId, roles });
    openChatDrawer(state.openChatId);
    persistProgressSoon();
}

async function confirmChatsAndMatch() {
    if (!state.sessionId) {
        return;
    }
    const overrides = state.chats.map((c) => {
        const o = state.chatOverrides.get(c.chatId);
        return {
            chatId: c.chatId,
            skip: o?.skip ?? c.skip ?? false,
            roles: o?.roles || [],
        };
    });
    await apiFetch(`/session/${state.sessionId}/chats/overrides`, {
        method: 'POST',
        body: { overrides },
    });
    const match = await apiFetch(`/session/${state.sessionId}/match`, { method: 'POST', body: {} });
    state.clusters = match.clusters || [];
    renderMatchList();
    goToStep('match');
    const stats = document.getElementById('migasst_match_stats');
    if (stats && match.summary) {
        stats.textContent = `${match.summary.total} clusters · ${match.summary.matchedExport} export-matched · ${match.summary.needsSearch} need search`;
    }
}

function renderMatchList() {
    const list = document.getElementById('migasst_match_list');
    if (!list) {
        return;
    }
    list.innerHTML = state.clusters.map((cluster, i) => {
        const override = state.matchOverrides.get(cluster.clusterId);
        const skipped = override?.action === 'skip';
        const name = override?.character?.name || cluster.match?.name || 'Unmatched';
        const source = override?.action === 'manual' || override?.action === 'replace'
            ? override.action
            : cluster.matchSource;
        return `
        <article class="migasst-row ${skipped ? 'is-skipped' : (cluster.needsSearch ? 'is-warn' : '')}" data-cluster-id="${escapeHtml(cluster.clusterId)}" style="animation-delay:${Math.min(i, 12) * 25}ms">
            <div>
                <p class="migasst-row-title">
                    <span class="migasst-badge ${cluster.needsSearch ? 'warn' : ''}">${escapeHtml(source)}</span>
                    ${escapeHtml(name)}
                </p>
                <p class="migasst-row-meta">${cluster.chatCount} chats · ${cluster.messageCount} messages · confidence ${Math.round((cluster.matchConfidence || 0) * 100)}%</p>
                <p class="migasst-row-preview">${escapeHtml(cluster.greetingPreview || '')}</p>
                ${(cluster.candidates || []).length > 1 ? `<p class="migasst-row-meta">Ambiguous export candidates: ${cluster.candidates.map((c) => escapeHtml(c.name)).join(', ')}</p>` : ''}
            </div>
            <div class="migasst-row-actions">
                ${(cluster.candidates || []).map((c) => `<button type="button" class="migasst-btn migasst-btn-primary migasst-btn-small" data-action="pick-candidate" data-key="${escapeHtml(c.key)}">Use ${escapeHtml(c.name)}</button>`).join('')}
                <button type="button" class="migasst-btn migasst-btn-ghost migasst-btn-small" data-action="keep-match">Keep</button>
                <button type="button" class="migasst-btn migasst-btn-danger migasst-btn-small" data-action="skip-cluster">${skipped ? 'Unskip' : 'Skip'}</button>
            </div>
        </article>`;
    }).join('');
}

function renderSearchList() {
    const list = document.getElementById('migasst_search_list');
    if (!list) {
        return;
    }
    const needing = state.clusters.filter((c) => {
        const o = state.matchOverrides.get(c.clusterId);
        if (o?.action === 'skip') {
            return false;
        }
        if (o?.action === 'manual' || o?.action === 'replace' || o?.action === 'keep') {
            return state.manualSearchClusters.has(c.clusterId);
        }
        return c.needsSearch || !c.match || state.manualSearchClusters.has(c.clusterId);
    });
    if (!needing.length) {
        list.innerHTML = '<div class="migasst-status">No clusters need external search. Continue to import.</div>';
        return;
    }
    list.innerHTML = needing.map((cluster, i) => {
        const results = [...state.searchHits.entries()]
            .filter(([hitId]) => hitId.startsWith(`${cluster.clusterId}:`))
            .map(([hitId, hit]) => `
                <div class="migasst-msg">
                    <div class="migasst-msg-top">${hit.imageUrl ? `<img class="migasst-search-hit-image" src="${escapeHtml(hit.imageUrl)}" alt="" loading="lazy">` : ''}<span>${escapeHtml(hit.name)}</span>
                    <button type="button" class="migasst-btn migasst-btn-primary migasst-btn-small" data-action="apply-search" data-hit-id="${escapeHtml(hitId)}">Use</button></div>
                    <div class="migasst-msg-body">${escapeHtml((hit.greeting || '').slice(0, 240))}</div>
                </div>`)
            .join('');
        return `
        <article class="migasst-row is-warn" data-cluster-id="${escapeHtml(cluster.clusterId)}" style="animation-delay:${Math.min(i, 12) * 25}ms">
            <div>
                <p class="migasst-row-title">${escapeHtml(cluster.match?.name || 'Needs manual character match')}</p>
                <p class="migasst-row-meta">${cluster.chatCount} chats · ${cluster.messageCount} messages</p>
                <p class="migasst-row-preview">${escapeHtml(cluster.greetingPreview || '')}</p>
                <div class="migasst-manual-box">
                    <input class="migasst-input" data-field="name" placeholder="Character name" value="${escapeHtml(cluster.match?.name || '')}">
                    <textarea class="migasst-textarea" data-field="greeting" placeholder="Greeting">${escapeHtml(cluster.greetingPreview || '')}</textarea>
                    <textarea class="migasst-textarea" data-field="description" placeholder="Optional description"></textarea>
                    <textarea class="migasst-textarea" data-field="definition" placeholder="Optional definition / personality"></textarea>
                    <label class="migasst-card-upload-btn">
                        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 13V3m0 0L6.5 6.5M10 3l3.5 3.5M4 12.5v3A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5v-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
                        <span>Upload character card</span>
                        <small>PNG or JSON</small>
                        <input type="file" data-field="card" accept=".png,.json,image/png,application/json" aria-label="Upload character card PNG or JSON">
                    </label>
                    <label class="migasst-file-picker">Optional character image (PNG or JPEG)
                        <input type="file" data-field="image" accept="image/png,image/jpeg,.png,.jpg,.jpeg">
                    </label>
                    <input class="migasst-input" data-field="query" placeholder="Character name or search phrase">
                </div>
                <div class="migasst-search-results" data-results>${results}</div>
            </div>
            <div class="migasst-row-actions">
                <button type="button" class="migasst-btn migasst-btn-primary migasst-btn-small" data-action="search-greeting">Search greeting</button>
                <button type="button" class="migasst-btn migasst-btn-ghost migasst-btn-small" data-action="search-query">Search query</button>
                <button type="button" class="migasst-btn migasst-btn-primary migasst-btn-small" data-action="save-manual">Save manual</button>
                <button type="button" class="migasst-btn migasst-btn-danger migasst-btn-small" data-action="skip-cluster">Skip</button>
            </div>
        </article>
    `;
    }).join('');
}

function setSearchSubstage(stage) {
    const selected = stage === 'manual' ? 'manual' : 'auto';
    document.querySelectorAll('#migasst_wizard [data-search-stage]').forEach((tab) => {
        const active = tab.dataset.searchStage === selected;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('#migasst_wizard [data-search-substage]').forEach((panel) => {
        const active = panel.dataset.searchSubstage === selected;
        panel.classList.toggle('is-active', active);
        panel.hidden = !active;
    });
}

async function runClusterSearch(clusterId, mode) {
    const row = document.querySelector(`#migasst_search_list [data-cluster-id="${CSS.escape(clusterId)}"]`);
    const cluster = state.clusters.find((c) => c.clusterId === clusterId);
    if (!row || !cluster) {
        return;
    }
    const resultsEl = row.querySelector('[data-results]');
    const queryInput = row.querySelector('[data-field="query"]');
    const searchButton = row.querySelector(`[data-action="search-${mode}"]`);
    if (mode === 'query' && !String(queryInput?.value || '').trim()) {
        if (resultsEl) {
            resultsEl.innerHTML = '<p class="migasst-status is-error">Enter a character name or search phrase first.</p>';
        }
        return;
    }
    if (!searchOptions().sessionCookie.trim()) {
        if (resultsEl) {
            resultsEl.innerHTML = '<p class="migasst-status is-error">Enter your c.ai botlist session cookie above to search.</p>';
        }
        return;
    }
    if (searchButton) {
        searchButton.disabled = true;
    }
    if (resultsEl) {
        resultsEl.innerHTML = '<p class="migasst-row-meta">Searching…</p>';
    }
    try {
        const results = mode === 'query'
            ? await searchCharactersByQuery(String(queryInput?.value || cluster.greetingPreview || ''), searchOptions())
            : await searchCharactersByGreeting(cluster.greetingPreview || cluster.greeting || '', searchOptions());
        if (!resultsEl) {
            return;
        }
        if (!results.length) {
            resultsEl.innerHTML = '<p class="migasst-row-meta">No matching characters found. Complete a manual match below.</p>';
            return;
        }
        resultsEl.innerHTML = results.map((r, idx) => {
            const hitId = `${clusterId}:${idx}`;
            state.searchHits.set(hitId, {
                source: 'search',
                name: String(r.name || 'Unnamed').slice(0, 120),
                greeting: String(r.greeting || '').slice(0, 20000),
                definition: String(r.definition || '').slice(0, 100000),
                description: String(r.description || '').slice(0, 20000),
                imageUrl: r.imageUrl || null,
            });
            return `
            <div class="migasst-msg">
                <div class="migasst-msg-top"><span>${escapeHtml(r.name)}</span>
                <button type="button" class="migasst-btn migasst-btn-primary migasst-btn-small" data-action="apply-search" data-hit-id="${escapeHtml(hitId)}">Use</button></div>
                <div class="migasst-msg-body">${escapeHtml((r.greeting || '').slice(0, 240))}</div>
            </div>`;
        }).join('');
    } catch (error) {
        if (resultsEl) {
            const retryable = ![401, 403, 429, 503].includes(error.status) && !error.flaresolverrRequired;
            resultsEl.innerHTML = `<p class="migasst-status is-error">${escapeHtml(error.message)}</p>${retryable ? `<button type="button" class="migasst-btn migasst-btn-ghost migasst-btn-small" data-action="retry-search" data-mode="${mode}">Try again</button>` : ''}`;
        }
    }
    if (searchButton) {
        searchButton.disabled = false;
    }
    persistProgressSoon();
}

function searchOptions() {
    return {
        sessionCookie: document.getElementById('migasst_search_cookie')?.value || '',
        nsfw: !!document.getElementById('migasst_search_nsfw')?.checked,
        flaresolverrUrl: getFlaresolverrUrl(),
    };
}

function getFlaresolverrUrl() {
    return String(document.getElementById('migasst_flaresolverr_url')?.value || '').trim();
}

/** The FlareSolverr address is not a secret, so it is remembered between sessions. */
function saveFlaresolverrUrl() {
    extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || {};
    extension_settings[MODULE_NAME].flaresolverrUrl = getFlaresolverrUrl();
    saveSettingsDebounced();
}

/**
 * Open the FlareSolverr panel on the Auto Search tab and explain what is needed.
 * @param {string} [reason] message from the server (e.g. the 403 explanation)
 */
function revealFlaresolverrSetup(reason) {
    setSearchSubstage('auto');
    const panel = document.getElementById('migasst_flaresolverr');
    if (panel) {
        panel.open = true;
    }
    setStatus(document.getElementById('migasst_auto_search_status'), reason || 'Cloudflare is blocking searches. Set up FlareSolverr to continue.', true);
    setStatus(document.getElementById('migasst_flaresolverr_status'), 'Enter your FlareSolverr address and run the connection test, then start the search again.');
    document.getElementById('migasst_flaresolverr_url')?.focus();
}

async function testFlaresolverrConnection() {
    const status = document.getElementById('migasst_flaresolverr_status');
    const button = document.getElementById('migasst_flaresolverr_test');
    const url = getFlaresolverrUrl();
    if (!url) {
        setStatus(status, 'Enter the address of your FlareSolverr instance first, e.g. 192.168.1.20:8191.', true);
        return;
    }
    if (button) {
        button.disabled = true;
    }
    setStatus(status, 'Testing connection…');
    try {
        const info = await testFlareSolverr(url);
        saveFlaresolverrUrl();
        setStatus(status, `Connected to FlareSolverr${info?.version ? ` v${info.version}` : ''}. Searches will now be made through it.`);
        setStatus(document.getElementById('migasst_auto_search_status'), '');
    } catch (error) {
        setStatus(status, error.message || 'Could not connect to FlareSolverr.', true);
    } finally {
        if (button) {
            button.disabled = false;
        }
    }
}

function chooseSearchResult(cluster, results) {
    const dialog = document.getElementById('migasst_search_dialog');
    const resultList = document.getElementById('migasst_search_dialog_results');
    const greeting = document.getElementById('migasst_search_dialog_greeting');
    if (!dialog || !resultList) {
        return Promise.resolve(null);
    }
    greeting.textContent = cluster.greetingPreview || '';
    resultList.innerHTML = results.map((item, index) => `
        <button type="button" class="migasst-search-choice" data-choice="${index}">
            <img src="${escapeHtml(item.imageUrl)}" alt="" loading="lazy">
            <span><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.creator || item.description || '')}</small></span>
        </button>
    `).join('');
    return new Promise((resolve) => {
        const finish = (value) => {
            dialog.removeEventListener('click', onClick);
            dialog.removeEventListener('close', onClose);
            resolve(value);
        };
        const onClick = (event) => {
            const choice = event.target.closest('[data-choice]');
            if (choice) {
                const selected = results[Number(choice.dataset.choice)];
                dialog.close();
                finish(selected || null);
            } else if (event.target.closest('[data-search-dialog="skip"], [data-search-dialog="manual"]')) {
                dialog.close();
                finish(null);
            }
        };
        const onClose = () => finish(null);
        dialog.addEventListener('click', onClick);
        dialog.addEventListener('close', onClose, { once: true });
        dialog.showModal();
    });
}

async function automaticallySearchExportCharacters() {
    const cookie = document.getElementById('migasst_search_cookie')?.value.trim();
    if (!cookie) {
        toastr.warning('Enter your c.ai botlist session cookie to search export greetings.');
        return;
    }
    const button = document.getElementById('migasst_auto_search');
    const status = document.getElementById('migasst_auto_search_status');
    if (button) {
        button.disabled = true;
    }
    if (getFlaresolverrUrl()) {
        saveFlaresolverrUrl();
    }
    try {
        const candidates = state.clusters.filter((cluster) => {
            const override = state.matchOverrides.get(cluster.clusterId);
            return !['skip', 'manual'].includes(override?.action);
        });
        let selectedCount = 0;
        let notFoundCount = 0;
        for (let index = 0; index < candidates.length; index += 1) {
            const cluster = candidates[index];
            setStatus(status, `Searching character ${index + 1} of ${candidates.length}: ${cluster.match?.name || cluster.greetingPreview || 'Unknown character'}…`);
            let results;
            try {
                results = await searchCharactersByGreeting(cluster.greeting || cluster.greetingPreview || '', {
                    sessionCookie: cookie,
                    nsfw: !!document.getElementById('migasst_search_nsfw')?.checked,
                    flaresolverrUrl: getFlaresolverrUrl(),
                });
            } catch (error) {
                if ([401, 403, 429, 503].includes(error.status) || error.flaresolverrRequired) {
                    throw error;
                }
                console.error(`[migration-assistant] search failed for ${cluster.clusterId}:`, error);
                state.manualSearchClusters.add(cluster.clusterId);
                notFoundCount += 1;
                continue;
            }
            if (!results.length) {
                state.manualSearchClusters.add(cluster.clusterId);
                notFoundCount += 1;
                continue;
            }
            const selected = await chooseSearchResult(cluster, results);
            if (!selected) {
                state.manualSearchClusters.add(cluster.clusterId);
                notFoundCount += 1;
                continue;
            }
            let imageUrl;
            try {
                imageUrl = await downloadCharacterImage(selected.imageUrl);
            } catch (error) {
                state.manualSearchClusters.add(cluster.clusterId);
                notFoundCount += 1;
                console.error(`[migration-assistant] could not import search result avatar for ${cluster.clusterId}:`, error);
                continue;
            }
            state.matchOverrides.set(cluster.clusterId, {
                clusterId: cluster.clusterId,
                action: 'replace',
                character: {
                    source: 'caibotlist',
                    name: selected.name,
                    greeting: cluster.greeting || cluster.greetingPreview || '',
                    description: selected.description || '',
                    definition: '',
                    imageUrl,
                },
            });
            state.manualSearchClusters.delete(cluster.clusterId);
            selectedCount += 1;
            await persistProgress();
        }
        renderSearchList();
        setStatus(status, `Automatic search finished. ${selectedCount} character(s) matched; ${notFoundCount} skipped, unmatched, or unavailable. Review those in Manual Import.`);
    } catch (error) {
        if (error.flaresolverrRequired) {
            // Stay on the Auto Search tab so FlareSolverr can be set up and the search re-run.
            // Nothing is moved to Manual Import; characters matched so far are kept.
            revealFlaresolverrSetup(error.message);
            toastr.warning('Cloudflare is blocking searches. Set up FlareSolverr to continue.');
            return;
        }
        for (const cluster of state.clusters) {
            if (state.matchOverrides.get(cluster.clusterId)?.action !== 'skip') {
                state.manualSearchClusters.add(cluster.clusterId);
            }
        }
        renderSearchList();
        setSearchSubstage('manual');
        setStatus(status, error.message || 'Automatic character search failed.', true);
        toastr.error(error.message || 'Automatic character search failed.');
    } finally {
        if (button) {
            button.disabled = false;
        }
    }
}

async function saveManualCharacter(clusterId, row) {
    const name = String(row.querySelector('[data-field="name"]')?.value || '').trim().slice(0, 120) || 'Unnamed';
    const definition = String(row.querySelector('[data-field="definition"]')?.value || '').slice(0, 100000);
    const description = String(row.querySelector('[data-field="description"]')?.value || '').slice(0, 20000);
    const greeting = String(row.querySelector('[data-field="greeting"]')?.value || '').slice(0, 20000);
    const cluster = state.clusters.find((c) => c.clusterId === clusterId);
    const imageInput = row.querySelector('[data-field="image"]');
    const imageFile = imageInput?.files?.[0];
    if (imageFile && imageFile.size > 4 * 1024 * 1024) {
        throw new Error('Manual character images must be smaller than 4 MB.');
    }
    const imageUrl = imageFile
        ? await readAsDataUrl(imageFile)
        : row.dataset.cardImage || null;
    state.matchOverrides.set(clusterId, {
        clusterId,
        action: 'manual',
        character: {
            source: 'manual',
            name,
            greeting: greeting || cluster?.greetingPreview || '',
            definition,
            description,
            imageUrl,
        },
    });
    state.manualSearchClusters.delete(clusterId);
    await persistProgress();
}

function loadCardIntoSearchRow(file, row) {
    return withLongTask(() => processCardIntoSearchRow(file, row));
}

async function processCardIntoSearchRow(file, row) {
    try {
        const card = await decodeCardMetadata(file);
        const isPng = file.type === 'image/png' || file.name.toLowerCase().endsWith('.png');
        const hasSmallImage = isPng && file.size <= 4 * 1024 * 1024;
        const fields = ['name', 'greeting', 'description', 'definition'];
        const values = [card.name, card.greeting, card.description, card.definition];
        fields.forEach((field, index) => {
            const input = row.querySelector(`[data-field="${field}"]`);
            if (input) {
                input.value = values[index];
            }
        });
        row.dataset.cardImage = hasSmallImage
            ? await readAsDataUrl(file)
            : '';
        persistProgressSoon();
        toastr.success(`Loaded character card: ${card.name}`);
        if (isPng && !hasSmallImage) {
            toastr.info('Card details loaded; the PNG is too large to attach as an avatar. Choose a smaller image if needed.');
        }
    } catch (error) {
        toastr.error(error.message || 'Could not read character card.');
    }
}

async function confirmMatchesAndSearch() {
    if (!state.sessionId) {
        return;
    }
    // Default keep for confident export matches not overridden
    for (const cluster of state.clusters) {
        if (!state.matchOverrides.has(cluster.clusterId) && cluster.match && !cluster.needsSearch) {
            state.matchOverrides.set(cluster.clusterId, { clusterId: cluster.clusterId, action: 'keep' });
        }
    }
    const overrides = [...state.matchOverrides.values()];
    await apiFetch(`/session/${state.sessionId}/match/overrides`, {
        method: 'POST',
        body: { overrides },
    });
    renderSearchList();
    goToStep('search');
}

async function confirmSearchAndPlan() {
    if (!state.sessionId) {
        return;
    }
    const overrides = [...state.matchOverrides.values()];
    await apiFetch(`/session/${state.sessionId}/match/overrides`, {
        method: 'POST',
        body: { overrides },
    });
    const plan = await apiFetch(`/session/${state.sessionId}/plan`, { method: 'POST', body: {} });
    state.planItems = plan.items || [];
    renderImportList();
    const stats = document.getElementById('migasst_import_stats');
    if (stats && plan.summary) {
        stats.textContent = `${plan.summary.characters} characters · ${plan.summary.chats} chats · ${plan.summary.messages} messages`;
    }
    goToStep('import');
}

function renderImportList() {
    const list = document.getElementById('migasst_import_list');
    if (!list) {
        return;
    }
    const characters = getExistingCharacters()
        .sort((a, b) => String(a.name || a.avatar).localeCompare(String(b.name || b.avatar)));
    list.innerHTML = state.planItems.map((item, i) => `
        <article class="migasst-row" data-cluster-id="${escapeHtml(item.clusterId)}" style="animation-delay:${Math.min(i, 12) * 25}ms">
            <div>
                <p class="migasst-row-title">
                    <span class="migasst-badge">${escapeHtml(item.matchSource)}</span>
                    ${escapeHtml(item.name)}
                </p>
                <p class="migasst-row-meta">${item.chatCount} chats · ${item.messageCount} messages${item.hasDefinition ? ' · has definition' : ''}${item.hasAvatar ? ' · avatar' : ''}</p>
                <p class="migasst-row-preview">${escapeHtml(item.firstMesPreview || '')}</p>
            </div>
            <div class="migasst-row-actions">
                <label class="migasst-import-target-label">Send chats to
                    <select class="migasst-input migasst-import-target" data-action="target-character" aria-label="Choose a SillyTavern character for these chats"${state.importInProgress || state.importedCharacterFiles.has(item.clusterId) ? ' disabled' : ''}>
                        <option value="">Create new: ${escapeHtml(item.name)}</option>
                        ${characters.map((character) => `<option value="${escapeHtml(character.avatar)}"${state.importTargets.get(item.clusterId) === character.avatar ? ' selected' : ''}>Existing: ${escapeHtml(character.name || character.avatar)}</option>`).join('')}
                        ${characters.length ? '' : '<option disabled>No SillyTavern characters are currently available</option>'}
                    </select>
                </label>
                <label class="migasst-check"><input type="checkbox" data-action="toggle-include"${state.importInProgress ? ' disabled' : ''} ${item.include !== false ? 'checked' : ''}> Include</label>
            </div>
        </article>
    `).join('');
}

async function runImport() {
    if (!state.sessionId || state.importInProgress) {
        return;
    }
    if (state.importCompleted) {
        goToStep('profiles');
        return;
    }
    const result = document.getElementById('migasst_import_result');
    const excludeClusterIds = state.planItems
        .filter((item) => {
            const row = document.querySelector(`#migasst_import_list [data-cluster-id="${CSS.escape(item.clusterId)}"] input[type="checkbox"]`);
            return row && !row.checked;
        })
        .map((item) => item.clusterId);

    state.importInProgress = true;
    renderImportList();
    const nextButton = document.getElementById('migasst_next');
    if (nextButton) {
        nextButton.disabled = true;
    }
    setStatus(result, 'Materializing import payloads…');
    try {
        const data = await apiFetch(`/session/${state.sessionId}/import`, {
            method: 'POST',
            body: { excludeClusterIds },
        });
        state.importPrepared = true;
        await persistProgress();

        let imported = 0;
        const failures = [];
        for (const payload of data.payloads || []) {
            if (state.importedClusterIds.has(payload.clusterId)) {
                continue;
            }
            try {
                let avatarUrl = state.importedCharacterFiles.get(payload.clusterId);
                const selectedTarget = state.importTargets.get(payload.clusterId);
                if (selectedTarget) {
                    if (!getExistingCharacters().some((character) => character.avatar === selectedTarget)) {
                        throw new Error('The selected SillyTavern character is no longer available. Choose another destination before importing.');
                    }
                    avatarUrl = selectedTarget;
                } else if (!avatarUrl) {
                    avatarUrl = await importCharacterPayload(payload);
                }
                if (avatarUrl) {
                    state.importedCharacterFiles.set(payload.clusterId, avatarUrl);
                    await persistProgress();
                }
                await importChats(payload, avatarUrl);
                imported += 1;
                state.importedClusterIds.add(payload.clusterId);
                await persistProgress();
            } catch (error) {
                failures.push(`${payload.character?.name || 'Character'}: ${error.message}`);
            }
        }

        setStatus(result, `Prepared ${data.count} package(s). Imported ${imported}${failures.length ? `; ${failures.length} failed: ${failures.join('; ')}` : ''}.`);
        if (failures.length) {
            await persistProgress();
            return;
        }
        state.importCompleted = true;
        await persistProgress();
        goToStep('profiles');
    } catch (error) {
        if (await recoverExpiredSession(error)) {
            return;
        }
        setStatus(result, error.message || 'Import failed.', true);
    } finally {
        state.importInProgress = false;
        if (state.step === 'import') {
            renderImportList();
            if (nextButton) {
                nextButton.disabled = false;
            }
        }
    }
}

async function importCharacterPayload(payload) {
    const form = new FormData();
    let file;
    let fileType;
    if (payload.avatarImage) {
        file = await createCharacterCardPng(payload.avatarImage, payload.character);
        fileType = 'png';
    } else {
        file = new Blob([JSON.stringify(payload.character)], { type: 'application/json' });
        fileType = 'json';
    }
    form.append('avatar', file, `${safeUploadName(payload.character.name)}.${fileType}`);
    form.append('file_type', fileType);
    const res = await fetch('/api/characters/import', {
        method: 'POST',
        headers: await getFreshRequestHeaders({ omitContentType: true }),
        body: form,
        credentials: 'same-origin',
    });
    if (!res.ok) {
        throw new Error(`Character import HTTP ${res.status}`);
    }
    const response = await res.json();
    if (response.error) {
        throw new Error('SillyTavern could not import this character card.');
    }
    if (typeof response.file_name !== 'string' || !response.file_name) {
        throw new Error('SillyTavern did not return the imported character filename.');
    }
    return response.file_name;
}

async function importChats(payload, avatarUrl) {
    const chats = Array.isArray(payload.chats) ? payload.chats : [];
    for (const chat of chats) {
        const chatData = [
            {
                chat_metadata: {},
                user_name: getContext().name1 || 'User',
                character_name: payload.character.name,
            },
            ...chat.messages,
        ];
        const response = await fetch('/api/chats/save', {
            method: 'POST',
            headers: await getFreshRequestHeaders(),
            body: JSON.stringify({
                avatar_url: avatarUrl,
                file_name: chat.fileStem,
                chat: chatData,
            }),
            credentials: 'same-origin',
        });
        if (!response.ok) {
            throw new Error(`Could not save chat "${chat.fileStem}" (HTTP ${response.status}).`);
        }
        const result = await response.json();
        if (!result?.ok) {
            throw new Error(`SillyTavern could not save chat "${chat.fileStem}".`);
        }
    }
}

function canvasToPng(canvas) {
    return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
            if (blob) {
                resolve(blob);
            } else {
                reject(new Error('Could not encode the selected image.'));
            }
        }, 'image/png');
    });
}

async function normalizeImageToPng(imageRef) {
    if (typeof imageRef !== 'string'
        || (!/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(imageRef) && !/^https?:\/\//i.test(imageRef))) {
        throw new Error('Only PNG or JPEG images can be used for avatars.');
    }
    const response = await fetch(imageRef);
    if (!response.ok) {
        throw new Error('Could not read the selected character image.');
    }
    const imageBlob = await response.blob();
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(imageBlob.type) || imageBlob.size > 12 * 1024 * 1024) {
        throw new Error('Character images must be valid images smaller than 12 MB.');
    }
    let bitmap;
    try {
        bitmap = await createImageBitmap(imageBlob);
    } catch {
        throw new Error('The selected file is not a supported image.');
    }
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 24_000_000) {
        bitmap.close();
        throw new Error('Character image dimensions are too large.');
    }
    const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) {
        bitmap.close();
        throw new Error('Could not process the selected image.');
    }
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvasToPng(canvas);
}

function makePngTextChunk(keyword, value) {
    const text = new TextEncoder().encode(`${keyword}\0${value}`);
    const type = new TextEncoder().encode('tEXt');
    const chunk = new Uint8Array(text.length + 12);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, text.length);
    chunk.set(type, 4);
    chunk.set(text, 8);

    let crc = 0xffffffff;
    for (let index = 4; index < text.length + 8; index += 1) {
        crc ^= chunk[index];
        for (let bit = 0; bit < 8; bit += 1) {
            crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
        }
    }
    view.setUint32(text.length + 8, (crc ^ 0xffffffff) >>> 0);
    return chunk;
}

function encodeBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
}

async function createCharacterCardPng(imageRef, character) {
    const image = await normalizeImageToPng(imageRef);
    const imageBytes = new Uint8Array(await image.arrayBuffer());
    const view = new DataView(imageBytes.buffer);
    let offset = 8;
    let endOfImage = -1;
    while (offset + 12 <= imageBytes.length) {
        const length = view.getUint32(offset);
        const type = new TextDecoder().decode(imageBytes.subarray(offset + 4, offset + 8));
        if (offset + length + 12 > imageBytes.length) {
            throw new Error('Processed image has invalid PNG data.');
        }
        if (type === 'IEND') {
            endOfImage = offset;
            break;
        }
        offset += length + 12;
    }
    if (endOfImage < 0) {
        throw new Error('Could not create a valid character card image.');
    }
    const metadata = safeCardPayload(normalizeCardData(character));
    const encoded = encodeBase64(new TextEncoder().encode(JSON.stringify(metadata)));
    const chunk = makePngTextChunk('chara', encoded);
    const combined = new Uint8Array(imageBytes.length + chunk.length);
    combined.set(imageBytes.subarray(0, endOfImage));
    combined.set(chunk, endOfImage);
    combined.set(imageBytes.subarray(endOfImage), endOfImage + chunk.length);
    return new File([combined], `${safeUploadName(metadata.data.name)}.png`, { type: 'image/png' });
}

function makeInitialsAvatar(name) {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const context = canvas.getContext('2d');
    if (!context) {
        throw new Error('Could not create a default persona image.');
    }
    context.fillStyle = '#064789';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#EBF2FA';
    context.font = '600 180px sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    const initials = String(name).trim().split(/\s+/).slice(0, 2).map((part) => part[0] || '').join('').toUpperCase() || '?';
    context.fillText(initials, 256, 256, 420);
    return canvasToPng(canvas);
}

function renderProfileList() {
    const list = document.getElementById('migasst_profile_list');
    if (!list) {
        return;
    }
    list.innerHTML = state.profiles.map((profile) => `
        <article class="migasst-row migasst-profile-row" data-profile-id="${escapeHtml(profile.id)}">
            <div class="migasst-profile-fields">
                <label class="migasst-check"><input type="checkbox" data-field="include" ${profile.include ? 'checked' : ''}> Include this file</label>
                <label class="migasst-profile-type">Import as
                    <select class="migasst-input" data-field="type">
                        <option value="">Choose type</option>
                        <option value="character" ${profile.type === 'character' ? 'selected' : ''}>Character</option>
                        <option value="persona" ${profile.type === 'persona' ? 'selected' : ''}>Persona</option>
                    </select>
                </label>
                <input class="migasst-input" data-field="name" aria-label="Profile name" value="${escapeHtml(profile.card.name)}">
                <textarea class="migasst-textarea" data-field="description" aria-label="Description" placeholder="Description">${escapeHtml(profile.card.description)}</textarea>
                <textarea class="migasst-textarea" data-field="greeting" aria-label="Greeting" placeholder="Greeting">${escapeHtml(profile.card.greeting)}</textarea>
                <textarea class="migasst-textarea" data-field="definition" aria-label="Definition" placeholder="Definition / personality">${escapeHtml(profile.card.definition)}</textarea>
                <label class="migasst-file-picker">Optional picture
                    <input type="file" data-field="image" accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp">
                </label>
                <p class="migasst-row-meta">${escapeHtml(profile.fileName)}${profile.imageDataUrl ? ' · embedded image found' : ''}</p>
            </div>
        </article>
    `).join('');
}

function renderExportProfileList() {
    const list = document.getElementById('migasst_export_profile_list');
    if (!list) {
        return;
    }
    if (!state.characters.length) {
        list.innerHTML = '<div class="migasst-status">No character.json was included in this export. Optional profile import can be skipped.</div>';
        return;
    }
    list.innerHTML = state.characters.map((character) => {
        const selected = state.exportProfileChoices.get(character.key) || '';
        return `
            <article class="migasst-row" data-export-profile="${escapeHtml(character.key)}">
                <div>
                    <p class="migasst-row-title">${escapeHtml(character.name)}</p>
                    <p class="migasst-row-preview">${escapeHtml(character.description || character.greetingPreview || '')}</p>
                </div>
                <label class="migasst-profile-type">Import as
                    <select class="migasst-input" data-action="export-profile-type" aria-label="Import ${escapeHtml(character.name)} as">
                        <option value="">Skip</option>
                        <option value="character"${selected === 'character' ? ' selected' : ''}>Character</option>
                        <option value="persona"${selected === 'persona' ? ' selected' : ''}>Persona</option>
                    </select>
                </label>
            </article>
        `;
    }).join('');
}

function addProfileFiles(files) {
    return withLongTask(() => processProfileFiles(files));
}

async function processProfileFiles(files) {
    const status = document.getElementById('migasst_profile_status');
    let added = 0;
    let totalBytes = state.profiles.reduce((total, profile) => total + (profile.fileSize || 0), 0);
    const errors = [];
    for (const file of files) {
        try {
            if (totalBytes + file.size > 100 * 1024 * 1024) {
                throw new Error('Optional profile files are limited to 100 MB per session.');
            }
            const card = await decodeCardMetadata(file);
            const imageDataUrl = file.type === 'image/png' || file.name.toLowerCase().endsWith('.png')
                ? await readAsDataUrl(file)
                : '';
            state.profiles.push({
                id: `${Date.now()}-${state.profiles.length}`,
                fileName: file.name,
                fileSize: file.size,
                card,
                imageDataUrl,
                include: true,
                type: '',
            });
            totalBytes += file.size;
            added += 1;
        } catch (error) {
            errors.push(`${file.name}: ${error.message}`);
        }
    }
    renderProfileList();
    renderExportProfileList();
    if (added) {
        state.profilesImported = false;
    }
    setStatus(status, `${added} file(s) ready.${errors.length ? ` ${errors.join(' ')}` : ''}`, errors.length > 0);
    await persistProgress();
}

async function importPersona(profile) {
    const avatarBlob = profile.imageDataUrl
        ? await normalizeImageToPng(profile.imageDataUrl)
        : await makeInitialsAvatar(profile.card.name);
    const fileName = `${Date.now()}-${profile.card.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'persona'}.png`;
    const form = new FormData();
    form.append('avatar', new File([avatarBlob], fileName, { type: 'image/png' }));
    form.append('overwrite_name', fileName);
    const response = await fetch('/api/avatars/upload', {
        method: 'POST',
        headers: getRequestHeaders({ omitContentType: true }),
        body: form,
        credentials: 'same-origin',
    });
    if (!response.ok) {
        throw new Error(`Persona avatar upload failed (HTTP ${response.status}).`);
    }
    const result = await response.json();
    if (!result.path) {
        throw new Error('SillyTavern did not return the uploaded persona avatar path.');
    }
    const details = [profile.card.description, profile.card.definition, profile.card.scenario]
        .filter(Boolean)
        .join('\n\n');
    await initPersona(result.path, profile.card.name, details, '');
    await getUserAvatars(true, result.path);
}

async function importProfiles() {
    const result = document.getElementById('migasst_profile_status');
    const selectedFiles = state.profiles.filter((profile) => profile.include && profile.type);
    const selectedExport = state.characters.filter((character) => state.exportProfileChoices.get(character.key));
    if (!selectedFiles.length && !selectedExport.length) {
        finishProfiles('No optional profiles selected. Migration complete.');
        return;
    }
    setStatus(result, 'Importing selected profiles…');
    let imported = 0;
    const failures = [];
    const items = [
        ...selectedExport.map((character) => ({
            id: character.key,
            type: state.exportProfileChoices.get(character.key),
            card: normalizeCardData(character),
            imageDataUrl: '',
            include: true,
        })),
        ...selectedFiles,
    ];
    for (const profile of items) {
        try {
            if (!profile.card.name.trim()) {
                throw new Error('Profile name is required.');
            }
            if (profile.type === 'persona') {
                await importPersona(profile);
            } else {
                const character = safeCardPayload(profile.card);
                await importCharacterPayload({ character, avatarImage: profile.imageDataUrl || null });
            }
            imported += 1;
            profile.include = false;
            if (state.exportProfileChoices.has(profile.id)) {
                state.exportProfileChoices.delete(profile.id);
            }
            await persistProgress();
        } catch (error) {
            failures.push(`${profile.card.name}: ${error.message}`);
        }
    }
    if (failures.length) {
        state.profilesImported = false;
        renderProfileList();
        renderExportProfileList();
        setStatus(result, `Imported ${imported} profile(s). Retry failed items: ${failures.join('; ')}`, true);
        setNextLabel('Retry failed profiles');
    } else {
        renderProfileList();
        renderExportProfileList();
        finishProfiles(`Imported ${imported} profile(s).`);
    }
}

function finishProfiles(message, isError = false) {
    state.profilesImported = true;
    setStatus(document.getElementById('migasst_profile_status'), message, isError);
    setNextLabel('Finish');
    void persistProgress();
}

async function discardSession(askConfirmation = true) {
    if (!state.sessionId && !state.clientKey) {
        closeWizard();
        return;
    }
    if (askConfirmation) {
        const { Popup } = getContext();
        const ok = Popup?.show?.confirm
            ? await Popup.show.confirm('Cancel migration?', 'This deletes the saved progress and temporary migration data. Closing the wizard keeps it available to resume.')
            : window.confirm('Cancel migration and delete its saved progress?');
        if (!ok) {
            return;
        }
    }
    try {
        if (activeUploadController) {
            activeUploadController.abort();
            activeUploadController = null;
        }
        if (state.sessionId) {
            await apiFetch(`/session/${state.sessionId}`, { method: 'DELETE' });
        } else if (state.clientKey) {
            await apiFetch(`/session/client/${state.clientKey}`, { method: 'DELETE' });
        }
    } catch (error) {
        if (error?.code !== 'SESSION_EXPIRED') {
            toastr.error(`Could not cancel migration: ${error.message}`, 'Migration Assistant');
            return;
        }
    }
    const clientKey = state.clientKey;
    state.sessionId = null;
    state.chats = [];
    state.characters = [];
    state.clusters = [];
    state.planItems = [];
    state.searchHits.clear();
    state.searchDrafts.clear();
    state.profiles = [];
    state.profilesImported = false;
    state.importCompleted = false;
    state.importPrepared = false;
    state.importedClusterIds.clear();
    state.importedCharacterFiles.clear();
    state.importTargets.clear();
    state.exportProfileChoices.clear();
    state.manualSearchClusters.clear();
    state.chatOverrides.clear();
    state.matchOverrides.clear();
    state.clientKey = null;
    state.step = 'upload';
    localStorage.removeItem(CLIENT_KEY_STORAGE_KEY);
    if (clientKey) {
        try {
            await deleteProgress(clientKey);
        } catch (error) {
            console.error('[migration-assistant] migration was cancelled but local progress could not be cleared:', error);
            toastr.error('Migration was cancelled, but local progress storage could not be cleared.');
        }
    }
    updateSessionButtons();
    goToStep('upload');
    closeWizard();
}

function onNext() {
    return withLongTask(performNext);
}

async function performNext() {
    try {
        if (state.step === 'upload') {
            if (state.sessionId) {
                goToStep('chats');
            }
            return;
        }
        if (state.step === 'chats') {
            await confirmChatsAndMatch();
            return;
        }
        if (state.step === 'match') {
            await confirmMatchesAndSearch();
            return;
        }
        if (state.step === 'search') {
            await confirmSearchAndPlan();
            return;
        }
        if (state.step === 'import') {
            await runImport();
            return;
        }
        if (state.step === 'profiles') {
            if (state.profilesImported) {
                closeWizard();
            } else {
                await importProfiles();
            }
        }
    } catch (error) {
        if (await recoverExpiredSession(error)) {
            toastr.warning('The previous migration session expired. Re-upload your export to continue.', 'Migration Assistant');
            return;
        }
        toastr.error(error.message || 'Step failed', 'Migration Assistant');
    }
}

function onBack() {
    const idx = STEPS.indexOf(state.step);
    if (idx > 0) {
        goToStep(STEPS[idx - 1]);
    }
}

function bindWizardEvents(root) {
    if (!root) {
        console.error('[migration-assistant] cannot bind wizard events because the wizard markup is missing');
        return;
    }
    root.querySelector('#migasst_close')?.addEventListener('click', () => closeWizard());
    root.querySelector('#migasst_back')?.addEventListener('click', onBack);
    root.querySelector('#migasst_next')?.addEventListener('click', onNext);
    root.querySelector('#migasst_danger')?.addEventListener('click', discardSession);
    root.querySelector('#migasst_import_profiles')?.addEventListener('click', () => {
        void withLongTask(importProfiles);
    });
    root.querySelector('#migasst_profiles_skip')?.addEventListener('click', () => {
        state.exportProfileChoices.clear();
        finishProfiles('Optional profile imports skipped.');
        closeWizard();
    });
    root.querySelectorAll('[data-search-stage]').forEach((tab) => {
        tab.addEventListener('click', () => setSearchSubstage(tab.dataset.searchStage));
    });
    root.querySelector('#migasst_export_profile_list')?.addEventListener('change', (event) => {
        const row = event.target.closest('[data-export-profile]');
        if (!row) {
            return;
        }
        const key = row.dataset.exportProfile;
        if (event.target.value === 'persona' || event.target.value === 'character') {
            state.exportProfileChoices.set(key, event.target.value);
        } else {
            state.exportProfileChoices.delete(key);
        }
        state.profilesImported = false;
        void persistProgress();
    });
    root.querySelector('#migasst_profile_files')?.addEventListener('change', (event) => {
        const files = Array.from(event.target.files || []);
        void addProfileFiles(files);
        event.target.value = '';
    });

    const drop = root.querySelector('#migasst_dropzone');
    const fileInput = root.querySelector('#migasst_file');
    drop?.addEventListener('dragover', (e) => {
        e.preventDefault();
        drop.classList.add('is-dragover');
    });
    drop?.addEventListener('dragleave', () => drop.classList.remove('is-dragover'));
    drop?.addEventListener('drop', (e) => {
        e.preventDefault();
        drop.classList.remove('is-dragover');
        const file = e.dataTransfer?.files?.[0];
        handleUpload(file);
    });
    fileInput?.addEventListener('change', () => handleUpload(fileInput.files?.[0]));

    root.querySelector('#migasst_chat_filter')?.addEventListener('input', () => renderChatList());
    root.querySelector('#migasst_chat_drawer_close')?.addEventListener('click', () => {
        const drawer = root.querySelector('#migasst_chat_drawer');
        if (drawer) {
            drawer.hidden = true;
        }
    });

    root.querySelector('#migasst_chat_list')?.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action]');
        const row = e.target.closest('[data-chat-id]');
        if (!btn || !row) {
            return;
        }
        const chatId = row.getAttribute('data-chat-id');
        if (btn.dataset.action === 'inspect') {
            openChatDrawer(chatId);
        }
        if (btn.dataset.action === 'toggle-skip') {
            const current = state.chatOverrides.get(chatId) || { chatId, roles: [] };
            const chat = state.chats.find((c) => c.chatId === chatId);
            const nextSkip = !(current.skip ?? chat?.skip);
            state.chatOverrides.set(chatId, { ...current, skip: nextSkip });
            if (chat) {
                chat.skip = nextSkip;
            }
            renderChatList();
            persistProgressSoon();
        }
    });

    root.querySelector('#migasst_msg_list')?.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action="flip-role"]');
        const msg = e.target.closest('.migasst-msg');
        if (!btn || !msg) {
            return;
        }
        flipMessageRole(Number(msg.dataset.index));
    });

    root.querySelector('#migasst_match_list')?.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action]');
        const row = e.target.closest('[data-cluster-id]');
        if (!btn || !row) {
            return;
        }
        const clusterId = row.getAttribute('data-cluster-id');
        const cluster = state.clusters.find((c) => c.clusterId === clusterId);
        if (btn.dataset.action === 'skip-cluster') {
            const current = state.matchOverrides.get(clusterId);
            if (current?.action === 'skip') {
                state.matchOverrides.delete(clusterId);
            } else {
                state.matchOverrides.set(clusterId, { clusterId, action: 'skip' });
            }
            renderMatchList();
            persistProgressSoon();
        }
        if (btn.dataset.action === 'keep-match') {
            state.matchOverrides.set(clusterId, { clusterId, action: 'keep' });
            renderMatchList();
            persistProgressSoon();
        }
        if (btn.dataset.action === 'pick-candidate') {
            const candidate = (cluster?.candidates || []).find((c) => c.key === btn.dataset.key);
            if (candidate) {
                state.matchOverrides.set(clusterId, {
                    clusterId,
                    action: 'replace',
                    character: {
                        key: candidate.key,
                        source: 'export',
                        name: candidate.name,
                        greeting: candidate.greetingPreview || cluster.greetingPreview,
                    },
                });
                renderMatchList();
                persistProgressSoon();
            }
        }
    });
    root.querySelector('#migasst_search_list')?.addEventListener('input', () => persistProgressSoon());
    root.querySelector('#migasst_auto_search')?.addEventListener('click', () => {
        void withLongTask(automaticallySearchExportCharacters);
    });
    const flaresolverrInput = root.querySelector('#migasst_flaresolverr_url');
    if (flaresolverrInput) {
        flaresolverrInput.value = extension_settings[MODULE_NAME]?.flaresolverrUrl || '';
        flaresolverrInput.addEventListener('change', saveFlaresolverrUrl);
        flaresolverrInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                void testFlaresolverrConnection();
            }
        });
    }
    root.querySelector('#migasst_flaresolverr_test')?.addEventListener('click', () => {
        void testFlaresolverrConnection();
    });
    root.querySelector('#migasst_search_list')?.addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-action]');
        const row = e.target.closest('[data-cluster-id]');
        if (!btn || !row) {
            return;
        }
        const clusterId = row.getAttribute('data-cluster-id');
        if (btn.dataset.action === 'search-greeting') {
            await withLongTask(() => runClusterSearch(clusterId, 'greeting'));
        }
        if (btn.dataset.action === 'search-query') {
            await withLongTask(() => runClusterSearch(clusterId, 'query'));
        }
        if (btn.dataset.action === 'retry-search') {
            const mode = btn.dataset.mode === 'query' ? 'query' : 'greeting';
            await withLongTask(() => runClusterSearch(clusterId, mode));
        }
        if (btn.dataset.action === 'save-manual') {
            try {
                await withLongTask(() => saveManualCharacter(clusterId, row));
                toastr.success('Manual character saved for this cluster');
                renderSearchList();
                void persistProgress();
            } catch (error) {
                toastr.error(error.message || 'Could not save manual character.');
            }
        }
        if (btn.dataset.action === 'skip-cluster') {
            state.matchOverrides.set(clusterId, { clusterId, action: 'skip' });
            renderSearchList();
            persistProgressSoon();
        }
        if (btn.dataset.action === 'apply-search') {
            const hit = state.searchHits.get(btn.dataset.hitId || '');
            if (!hit) {
                return;
            }
            try {
                const character = { ...hit };
                if (character.imageUrl && !character.imageUrl.startsWith('data:')) {
                    character.imageUrl = await downloadCharacterImage(character.imageUrl);
                }
                state.matchOverrides.set(clusterId, {
                    clusterId,
                    action: 'replace',
                    character,
                });
                state.manualSearchClusters.delete(clusterId);
                toastr.success('Search result applied');
                renderSearchList();
                void persistProgress();
            } catch (error) {
                toastr.error(error.message || 'Could not apply search result.');
            }
        }
    });
    root.querySelector('#migasst_search_list')?.addEventListener('change', (event) => {
        const file = event.target.closest('[data-field="card"]')?.files?.[0];
        const row = event.target.closest('[data-cluster-id]');
        if (file && row) {
            void loadCardIntoSearchRow(file, row);
            event.target.value = '';
        }
    });
    root.querySelector('#migasst_import_list')?.addEventListener('change', (event) => {
        const row = event.target.closest('[data-cluster-id]');
        const item = state.planItems.find((planItem) => planItem.clusterId === row?.dataset.clusterId);
        if (!item) {
            return;
        }
        if (event.target.dataset.action === 'toggle-include') {
            item.include = event.target.checked;
            persistProgressSoon();
        } else if (event.target.dataset.action === 'target-character') {
            const target = event.target.value;
            if (target) {
                state.importTargets.set(item.clusterId, target);
            } else {
                state.importTargets.delete(item.clusterId);
            }
            persistProgressSoon();
        }
    });
    root.querySelector('#migasst_profile_list')?.addEventListener('input', (event) => {
        const field = event.target.dataset.field;
        const row = event.target.closest('[data-profile-id]');
        const profile = state.profiles.find((item) => item.id === row?.dataset.profileId);
        if (!profile || !['name', 'description', 'greeting', 'definition'].includes(field)) {
            return;
        }
        if (field === 'name') {
            profile.card.name = event.target.value.slice(0, 120);
        } else {
            profile.card[field] = event.target.value;
        }
        persistProgressSoon();
    });
    root.querySelector('#migasst_profile_list')?.addEventListener('change', async (event) => {
        const field = event.target.dataset.field;
        const row = event.target.closest('[data-profile-id]');
        const profile = state.profiles.find((item) => item.id === row?.dataset.profileId);
        if (!profile) {
            return;
        }
        if (field === 'type') {
            profile.type = event.target.value;
            if (profile.include && profile.type) {
                state.profilesImported = false;
            }
            persistProgressSoon();
        } else if (field === 'include') {
            profile.include = event.target.checked;
            if (profile.include && profile.type) {
                state.profilesImported = false;
            }
            persistProgressSoon();
        } else if (field === 'image') {
            const imageFile = event.target.files?.[0];
            if (imageFile) {
                await withLongTask(async () => {
                    try {
                        if (imageFile.size > 12 * 1024 * 1024) {
                            throw new Error('Images must be smaller than 12 MB.');
                        }
                        profile.imageDataUrl = await readAsDataUrl(imageFile);
                        await persistProgress();
                    } catch (error) {
                        toastr.error(error.message || 'Could not read profile image.');
                    }
                });
            }
        }
    });
}

async function mountUi() {
    const settingsHost = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!settingsHost) {
        console.warn('[migration-assistant] extensions settings panel not found');
        return;
    }
    if (window[RUNTIME_KEY]) {
        return;
    }
    window[RUNTIME_KEY] = true;

    ensureAssets();
    const $settingsHost = $(settingsHost);
    if (!document.getElementById('migration_assistant_settings')) {
        $settingsHost.append(`
            <div class="migration-assistant-settings" id="migration_assistant_settings" data-theme="dark">
                <div class="inline-drawer">
                    <div class="inline-drawer-toggle inline-drawer-header">
                        <b data-i18n="Migration Assistant">Migration Assistant</b>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content">
                        <div class="migasst-settings-card">
                            <div class="migasst-settings-card-mark" aria-hidden="true"></div>
                            <div class="migasst-settings-card-body">
                                <p class="migasst-settings-kicker">CharacterAI → SillyTavern</p>
                                <p class="migasst-settings-copy" data-i18n="migasst_settings_blurb">
                                    Migrate CharacterAI exports into SillyTavern. Review chat sorting and character matches before anything is imported.
                                </p>
                                <div class="migasst-settings-actions">
                                    <input type="submit" id="migasst_resume_migration" class="menu_button migasst-btn migasst-btn-ghost" hidden
                                        value="Resume Migration" data-i18n="[value]Resume Migration">
                                    <input type="submit" id="migasst_open_wizard" class="menu_button migasst-btn migasst-btn-primary"
                                        value="Begin Migration" data-i18n="[value]Begin Migration">
                                    <label class="migasst-theme-toggle">
                                        <span id="migasst_theme_label">Dark mode</span>
                                        <input type="checkbox" id="migasst_theme_toggle" role="switch" aria-label="Dark mode" checked aria-checked="true">
                                        <span class="migasst-theme-track" aria-hidden="true"></span>
                                    </label>
                                </div>
                                <p class="migasst-settings-copy migasst-resume-hint">
                                    Close the wizard to pause at a review checkpoint. Resume it here, or cancel to delete the saved progress.
                                </p>
                                <div id="migasst_plugin_status" class="migasst-plugin-status" aria-live="polite"></div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        `);
    }
    if (!document.getElementById('migasst_wizard')) {
        try {
            const wizardHtml = await $.get(WIZARD_TEMPLATE_URL);
            $('body').append(wizardHtml);
        } catch (error) {
            delete window[RUNTIME_KEY];
            console.error('[migration-assistant] failed to load wizard.html:', error);
            toastr.error('Migration Assistant could not load its wizard. Confirm wizard.html is installed beside index.js.', 'Migration Assistant');
            return;
        }
    }
    const wizard = document.getElementById('migasst_wizard');
    if (wizard) {
        wizard.hidden = true;
    }

    $settingsHost.on('click', '#migasst_open_wizard', beginNewMigration);
    $settingsHost.on('click', '#migasst_resume_migration', openMigrationWindow);
    $settingsHost.on('input', '#migasst_theme_toggle', (event) => {
        applyTheme(event.target.checked ? 'dark' : 'light');
    });
    window.addEventListener('pagehide', () => {
        if (progressSaveTimer) {
            clearTimeout(progressSaveTimer);
            progressSaveTimer = null;
        }
        void persistProgress();
    });
    initializeTheme();
    bindWizardEvents(document.getElementById('migasst_wizard'));

    const status = document.getElementById('migasst_plugin_status');
    const alive = await probePlugin();
    if (status) {
        status.textContent = alive
            ? 'Server plugin connected.'
            : 'Server plugin not detected. Enable enableServerPlugins and install server-plugin/.';
    }
    if (alive) {
        await restoreSession();
        updateSessionButtons();
    }
    if (consumeBeginMigrationRequest()) {
        openWizard();
    }
}

jQuery(async () => {
    try {
        await mountUi();
        console.log('[migration-assistant] UI extension loaded');
    } catch (error) {
        console.error('[migration-assistant] failed to load', error);
    }
});
