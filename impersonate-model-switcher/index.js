const EXTENSION_ID = 'impersonate-model-switcher';
const STORAGE_KEY = `${EXTENSION_ID}:profile`;
const PROMPT_KEY = `${EXTENSION_ID}:prompt`; // Legacy shared prompt; default for chats without overrides.
const CHAT_PROMPT_PREFIX = `${EXTENSION_ID}:chat-prompt:`;
const DEFAULT_PROMPT = `Write the next roleplay response as {{user}}, not as {{char}}.

Portray {{user}} as a believable, independent person with a consistent personality, recognizable speech, and personal motivations. Show their thoughts, subtle emotional reactions, gestures, and individual mannerisms rather than turning them into a passive observer. Maintain continuity with their established characterization and the current scene.

Do not control {{char}}, narrate {{char}}'s private thoughts, or decide {{char}}'s reactions. Avoid melodrama, repetitive descriptions, and sudden personality changes. Keep the reply around 200–250 words and complete the final sentence naturally.`;
let busy = false;
let pendingOoc = ''; // Session-only: never saved to localStorage or chat history.
let activeChatKey = null;
const SETTINGS_KEY = 'impersonate_model_switcher';
const BACKUP_PREFIX = `${EXTENSION_ID}:backup-v062:`;
const HISTORY_LIMIT = 20;
let displayedChatKey = null;

function safeRead(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}
function safeWrite(key, value) {
    try { localStorage.setItem(key, value); return true; } catch (error) {
        console.warn('[IMS] Local backup unavailable:', error);
        return false;
    }
}
function backupKey(chatKey) { return `${BACKUP_PREFIX}${encodeURIComponent(chatKey)}`; }
function readBackup(chatKey) {
    if (!chatKey) return null;
    try {
        const parsed = JSON.parse(safeRead(backupKey(chatKey)) || 'null');
        return parsed && Array.isArray(parsed.history) ? parsed : null;
    } catch { return null; }
}
function backUpPrompt(chatKey, prompt, { deleted = false } = {}) {
    if (!chatKey || typeof prompt !== 'string') return false;
    const previous = readBackup(chatKey) || { history: [] };
    const last = previous.history.at(-1);
    if (last && last.value === prompt && !!last.deleted === deleted) return true;
    previous.history.push({ value: prompt, deleted, at: new Date().toISOString() });
    previous.history = previous.history.slice(-HISTORY_LIMIT);
    return safeWrite(backupKey(chatKey), JSON.stringify(previous));
}
function restoreBackupIntoSettings(state, chatKey) {
    if (!state || !chatKey || hasOwn(state.chats, chatKey)) return false;
    const backup = readBackup(chatKey);
    const last = backup?.history.at(-1);
    if (!last || last.deleted) return false;
    state.chats[chatKey] = last.value;
    state.migratedChats[chatKey] = true;
    persistSettings();
    return true;
}
function exportPromptArchive() {
    const state = storedSettings();
    const browserBackups = {};
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key?.startsWith(BACKUP_PREFIX) || key?.startsWith(CHAT_PROMPT_PREFIX) || key === PROMPT_KEY) {
                browserBackups[key] = localStorage.getItem(key);
            }
        }
    } catch (error) { console.warn('[IMS] Could not enumerate browser backups', error); }
    const payload = { format: 'ims-prompt-backup', version: 1, exportedAt: new Date().toISOString(),
        settings: state ? JSON.parse(JSON.stringify(state)) : null, browserBackups };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = `impersonate-prompts-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function restoreChatFromHistory() {
    const chatKey = currentChatKey();
    const state = storedSettings();
    if (!chatKey || !state) return;
    migrateLegacyPrompt(state, chatKey);
    const entries = key => {
        const history = (readBackup(key)?.history || []).filter(item => !item.deleted && typeof item.value === 'string');
        const saved = state.chats[key] ?? safeRead(chatStorageKey(key));
        if (typeof saved === 'string' && !history.some(item => item.value === saved)) history.push({ value: saved, at: 'Сохранённый промпт' });
        return history.slice().reverse().map(item => ({ ...item, key }));
    };
    const local = entries(chatKey);
    const other = window.confirm('Показать резервные версии всех чатов? OK — все чаты, Отмена — только текущий.');
    const history = other ? [...local, ...knownPromptKeys(state).filter(k => k !== chatKey).flatMap(entries)] : local;
    if (!history.length) { notify('Резервные версии не найдены.', 'warning'); return; }
    const choices = history.map((item, index) => `${index + 1}. ${item.key} — ${item.at} — ${item.value.slice(0, 75).replace(/\s+/g, ' ')}`);
    const selected = window.prompt(`Выбери номер версии для восстановления:\n${choices.join('\n')}`, '1');
    if (selected === null) return;
    const index = Number(selected);
    if (!Number.isInteger(index) || index < 1 || index > choices.length) return;
    const value = history[index - 1].value;
    if (!window.confirm('Заменить текущий промпт выбранной резервной версией?')) return;
    if (currentChatKey() !== chatKey) return;
    if (hasOwn(state.chats, chatKey)) backUpPrompt(chatKey, state.chats[chatKey]);
    state.chats[chatKey] = value; state.migratedChats[chatKey] = true;
    backUpPrompt(chatKey, value); persistSettings(); displayPrompt();
}


function storedSettings() {
    const ctx = globalThis.SillyTavern?.getContext?.();
    if (!ctx?.extensionSettings || typeof ctx.saveSettingsDebounced !== 'function') return null;
    let state = ctx.extensionSettings[SETTINGS_KEY];
    if (!state || typeof state !== 'object') {
        state = { personas: {}, chats: {}, migratedChats: {}, globalPrompt: null };
        ctx.extensionSettings[SETTINGS_KEY] = state;
    }
    if (!state.personas || typeof state.personas !== 'object') state.personas = {};
    if (!state.chats || typeof state.chats !== 'object') state.chats = {};
    if (!state.migratedChats || typeof state.migratedChats !== 'object') state.migratedChats = {};
    return state;
}

function persistSettings() {
    globalThis.SillyTavern?.getContext?.()?.saveSettingsDebounced?.();
}

function hasOwn(map, key) {
    return key != null && Object.prototype.hasOwnProperty.call(map, key);
}


// Local approximation: actual token count depends on the model's tokenizer.
function estimatePromptTokens(value) {
    if (!value || !value.trim()) return 0;
    const cyrillic = (value.match(/[А-Яа-яЁё]/g) || []).length;
    const other = value.replace(/[А-Яа-яЁё\s]/g, '').length;
    return Math.max(1, Math.ceil(cyrillic / 2.5 + other / 3.8));
}

function updatePromptTokenCount() {
    const input = document.getElementById('ims-prompt');
    const counter = document.getElementById('ims-token-count');
    if (!input || !counter) return;
    counter.textContent = `≈ ${estimatePromptTokens(input.value).toLocaleString('ru-RU')} токенов`;
}


function currentChatKey() {
    const ctx = globalThis.SillyTavern?.getContext?.();
    if (!ctx || ctx.chatId == null || String(ctx.chatId) === '') return null;
    if (ctx.groupId != null && String(ctx.groupId) !== '') return `group:${ctx.groupId}:chat:${ctx.chatId}`;
    const card = ctx.characters?.[ctx.characterId];
    if (!card?.avatar || String(card.chat ?? '') !== String(ctx.chatId)) return null;
    return `avatar:${encodeURIComponent(card.avatar)}:chat:${ctx.chatId}`;
}

function knownPromptKeys(state) {
    const keys = new Set([...Object.keys(state.chats), ...Object.keys(state.migratedChats)]);
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            const prefix = [BACKUP_PREFIX, CHAT_PROMPT_PREFIX].find(p => k?.startsWith(p));
            if (prefix) { try { keys.add(decodeURIComponent(k.slice(prefix.length))); } catch {} }
        }
    } catch {}
    return [...keys];
}

function migrateStableKey(state, key) {
    if (!key?.startsWith('avatar:') || hasOwn(state.chats, key) || state.migratedChats[key] || readBackup(key)) return;
    const ctx = globalThis.SillyTavern?.getContext?.();
    const suffix = `:chat:${ctx.chatId}`;
    // Only auto-migrate an unambiguous legacy chat name. Never overwrite an existing stable key.
    const candidates = knownPromptKeys(state).filter(k => /^character:[^:]+:chat:/.test(k) && k.slice(k.indexOf(':chat:')) === suffix);
    if (candidates.length !== 1) return;
    // A different card with the same chat name must not inherit this data automatically.
    const cards = (ctx.characters || []).filter(c => String(c?.chat ?? '') === String(ctx.chatId));
    if (cards.length !== 1) return;
    const old = candidates[0];
    const backup = readBackup(old);
    if (backup) safeWrite(backupKey(key), JSON.stringify(backup));
    if (hasOwn(state.chats, old)) state.chats[key] = state.chats[old];
    else if (!state.migratedChats[old]) {
        const value = safeRead(chatStorageKey(old));
        if (value !== null) state.chats[key] = value;
    }
    state.migratedChats[key] = true;
    persistSettings();
}

function chatStorageKey(key) {
    return `${CHAT_PROMPT_PREFIX}${encodeURIComponent(key)}`;
}

function migrateLegacyPrompt(state, chatKey) {
    migrateStableKey(state, chatKey);
    let changed = false;
    if (!state.globalPromptReset && (state.globalPrompt === null || state.globalPrompt === undefined)) {
        const oldGlobal = safeRead(PROMPT_KEY);
        if (oldGlobal !== null) { state.globalPrompt = oldGlobal; changed = true; }
    }
    if (chatKey !== null && !state.migratedChats[chatKey] && !hasOwn(state.chats, chatKey)) {
        const oldChat = safeRead(chatStorageKey(chatKey));
        if (oldChat !== null) { state.chats[chatKey] = oldChat; state.migratedChats[chatKey] = true; changed = true; }
    }
    if (changed) persistSettings();
    if (chatKey) {
        restoreBackupIntoSettings(state, chatKey);
        if (hasOwn(state.chats, chatKey)) backUpPrompt(chatKey, state.chats[chatKey]);
    }
}

function defaultPrompt() {
    const state = storedSettings();
    return state?.globalPrompt ?? (state?.globalPromptReset ? DEFAULT_PROMPT : safeRead(PROMPT_KEY) ?? DEFAULT_PROMPT);
}

// A saved chat override takes precedence over the shared fallback.
// Persona-specific prompts from v0.6.0 are intentionally ignored, not deleted.
function resolvePrompt(chatKey) {
    const state = storedSettings();
    if (!state) {
        const old = chatKey == null ? null : safeRead(chatStorageKey(chatKey));
        return { value: old ?? defaultPrompt(), source: old === null ? 'global' : 'chat' };
    }
    migrateLegacyPrompt(state, chatKey);
    if (hasOwn(state.chats, chatKey)) return { value: state.chats[chatKey], source: 'chat' };
    return { value: defaultPrompt(), source: 'global' };
}

function displayPrompt() {
    const input = document.getElementById('ims-prompt');
    if (!input) return;
    const chatKey = currentChatKey();
    const state = storedSettings();
    if (state) migrateLegacyPrompt(state, chatKey);
    const { value, source } = resolvePrompt(chatKey);
    input.value = value;
    displayedChatKey = chatKey;
    input.disabled = !chatKey || !state;
    const status = document.getElementById('ims-prompt-scope');
    if (status) status.textContent = !state
        ? 'Серверное хранилище настроек недоступно. Изменения не будут сохранены.'
        : !chatKey ? 'Открой чат, чтобы изменить его промпт.'
        : source === 'chat' ? 'Сохранён индивидуальный промпт этого чата.'
        : 'Для этого чата ещё нет промпта. Показан общий пример; при редактировании он сохранится для этого чата.';
    const inherit = document.getElementById('ims-inherit-prompt');
    if (inherit) inherit.disabled = !chatKey || !state || source !== 'chat';
    updatePromptTokenCount();
}

function syncChatPrompt(force = false) {
    if (!document.getElementById('ims-prompt')) return;
    const chatKey = currentChatKey();
    if (!chatKey) {
        document.getElementById('ims-prompt').disabled = true;
        return;
    }
    if (!force && chatKey === activeChatKey && displayedChatKey === chatKey) {
        document.getElementById('ims-prompt').disabled = !storedSettings();
        return;
    }
    const changed = chatKey !== activeChatKey;
    activeChatKey = chatKey;
    const state = storedSettings();
    if (state) migrateLegacyPrompt(state, chatKey);
    displayPrompt();
    if (changed) clearOoc();
}

function saveCurrentPrompt(value) {
    const state = storedSettings();
    const chatKey = currentChatKey();
    if (!chatKey || chatKey !== displayedChatKey) {
        syncChatPrompt(true);
        notify('Чат сменился во время редактирования. Проверь промпт нового чата.', 'warning');
        return;
    }
    if (!state || !chatKey) {
        notify('Открой чат и проверь доступность серверных настроек SillyTavern.', 'error');
        return;
    }
    backUpPrompt(chatKey, typeof state.chats[chatKey] === 'string' ? state.chats[chatKey] : value);
    state.chats[chatKey] = value;
    state.migratedChats[chatKey] = true;
    backUpPrompt(chatKey, value);
    persistSettings();
    updatePromptTokenCount();
    const status = document.getElementById('ims-prompt-scope');
    if (status) status.textContent = 'Промпт чата сохранён на сервере.';
    const inherit = document.getElementById('ims-inherit-prompt');
    if (inherit) inherit.disabled = false;
}

function removeCurrentOverride() {
    const state = storedSettings();
    const chatKey = currentChatKey();
    if (!state || !chatKey) return;
    if (hasOwn(state.chats, chatKey)) backUpPrompt(chatKey, state.chats[chatKey]);
    backUpPrompt(chatKey, '', { deleted: true });
    delete state.chats[chatKey];
    // Avoid importing the old browser-specific override back on the next visit.
    state.migratedChats[chatKey] = true;
    persistSettings();
    displayPrompt();
}

function getImpersonationOutput() {
    // Native impersonation normally writes the generated text into the chat input.
    return document.querySelector('#send_textarea')?.value ?? null;
}

function isPostGenerationExtraError(error, previousText) {
    // Browser engines word the same TypeError differently:
    // Chromium: Cannot read properties of undefined (reading 'extra')
    // Safari/WebKit: undefined is not an object (evaluating 'message.extra')
    // Some SillyTavern builds raise this while finalizing /impersonate,
    // after successfully putting the generated text in the composer.
    const message = String(error?.message ?? error ?? '');
    const missingExtra = /Cannot read properties of (?:undefined|null) \(reading ['"]extra['"]\)/i.test(message)
        || /(?:undefined|null) is not an object \(evaluating ['"]message\.extra['"]\)/i.test(message);
    if (!missingExtra) return false;
    const currentText = getImpersonationOutput();
    // Suppress a completion error ONLY when a new, nonempty result really arrived.
    // Otherwise report the error normally so genuine failures remain visible.
    return previousText !== null
        && currentText !== null
        && currentText.trim().length > 0
        && currentText !== previousText;
}

function context() {
    const ctx = globalThis.SillyTavern?.getContext?.();
    if (!ctx?.executeSlashCommandsWithOptions) {
        throw new Error('SillyTavern slash command API is unavailable.');
    }
    return ctx;
}

async function command(text) {
    const result = await context().executeSlashCommandsWithOptions(text, {
        handleExecutionErrors: false,
        handleParserErrors: false,
    });
    if (result?.isError) {
        throw new Error(result.errorMessage || `Command failed: ${text}`);
    }
    return result?.pipe;
}

function profileName(input) {
    return String(input ?? '').trim();
}

function notify(message, type = 'info') {
    if (globalThis.toastr?.[type]) globalThis.toastr[type](message, 'Impersonate Model Switcher');
    else console[type === 'error' ? 'error' : 'log'](`[${EXTENSION_ID}] ${message}`);
}

async function refreshProfiles() {
    const selector = document.getElementById('ims-profile');
    const selected = profileName(localStorage.getItem(STORAGE_KEY));
    try {
        const raw = await command('/profile-list');
        const profiles = JSON.parse(String(raw || '[]'));
        if (!Array.isArray(profiles)) throw new Error('Unexpected profile-list response');
        selector.replaceChildren(new Option('Выберите профиль…', ''));
        for (const item of profiles) {
            const name = typeof item === 'string' ? item : item?.name;
            if (name) selector.add(new Option(name, name));
        }
        selector.value = selected;
        if (!selector.value && selected) {
            selector.add(new Option(`${selected} (нет в списке)`, selected));
            selector.value = selected;
        }
    } catch (error) {
        notify(`Не удалось получить профили: ${error.message}`, 'warning');
    }
}

function combinedPrompt(base, ooc) {
    if (!ooc.trim()) return base;
    const direction = `OOC DIRECTION FOR THIS IMPERSONATION ONLY: ${ooc.trim()} Follow this direction while portraying {{user}}. Do not quote, discuss, or include this OOC instruction in the roleplay output.`;
    return [base, direction].filter(Boolean).join('\n\n');
}

function clearOoc() {
    pendingOoc = '';
    const field = document.getElementById('ims-ooc-text');
    if (field) field.value = '';
    updateOocUI();
}

function updateOocUI() {
    const button = document.getElementById('ims-quick-ooc');
    if (button) {
        button.classList.toggle('ims-ooc-active', Boolean(pendingOoc.trim()));
        button.title = pendingOoc.trim() ? 'OOC-инструкция подготовлена (изменить)' : 'OOC для следующего перевоплощения';
    }
    const status = document.getElementById('ims-ooc-status');
    if (status) status.textContent = pendingOoc.trim() ? 'OOC будет применён к следующей генерации.' : 'OOC не задан.';
}

function commandPrompt(prompt) {
    // Keep the optional slash-command argument on one line and escape pipe delimiters.
    // ST macro placeholders such as {{user}} and {{char}} are left intact.
    return String(prompt || '').replace(/\s+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').trim();
}

async function impersonate() {
    if (busy) return;
    syncChatPrompt();
    const target = profileName(document.getElementById('ims-profile').value);
    const generationChat = currentChatKey();
    if (!generationChat) { notify('Дождись загрузки чата.', 'warning'); return; }
    const prompt = resolvePrompt(generationChat).value.trim();
    const ooc = pendingOoc.trim();
    if (!target) {
        notify('Сначала выберите профиль для перевоплощения.', 'warning');
        return;
    }

    busy = true;
    setBusyUI(true);
    let original = '';
    let switched = false;
    let generationStarted = false;
    let previousText = null;
    try {
        original = profileName(await command('/profile'));
        if (!original) throw new Error('Не удалось определить текущий профиль. Выберите его в Connection Profiles.');
        if (original !== target) {
            // Quote profile names so spaces remain part of the name.
            await command(`/profile ${JSON.stringify(target)}`);
            switched = true;
        }
        // await=true keeps the alternate profile active until generation finishes.
        if (currentChatKey() !== generationChat) throw new Error('Чат изменился до начала генерации.');
        previousText = getImpersonationOutput();
        generationStarted = true;
        const effectivePrompt = combinedPrompt(prompt, ooc);
        await command(`/impersonate await=true${effectivePrompt ? ` ${commandPrompt(effectivePrompt)}` : ''}`);
        if (ooc) clearOoc();
    } catch (error) {
        if (generationStarted && isPostGenerationExtraError(error, previousText)) {
            // Some SillyTavern versions throw while finalizing a completed /impersonate.
            // Do not misreport a completed response as a failed generation.
            console.warn(`[${EXTENSION_ID}] Generated text was delivered; SillyTavern raised a non-fatal completion error:`, error);
            if (ooc) clearOoc();
        } else {
            notify(`Ошибка генерации: ${error.message}`, 'error');
            console.error(`[${EXTENSION_ID}]`, error);
        }
    } finally {
        if (switched) {
            try {
                await command(`/profile ${JSON.stringify(original)}`);
            } catch (error) {
                notify(`Не удалось вернуть профиль «${original}». Переключите его вручную! ${error.message}`, 'error');
            }
        }
        busy = false;
        setBusyUI(false);
    }
}

function setBusyUI(isBusy) {
    const settingsButton = document.getElementById('ims-generate');
    if (settingsButton) {
        settingsButton.disabled = isBusy;
        settingsButton.textContent = isBusy ? 'Генерация…' : 'Перевоплотиться';
    }
    const toolbarButton = document.getElementById('ims-quick-impersonate');
    if (toolbarButton) {
        toolbarButton.setAttribute('aria-disabled', String(isBusy));
        toolbarButton.classList.toggle('ims-busy', isBusy);
        toolbarButton.title = isBusy ? 'Идёт перевоплощение…' : 'Перевоплотиться через выбранную модель';
    }
}

function closeOocDialog() {
    const popup = document.getElementById('ims-ooc-popup');
    if (!popup) return;
    if (popup.open && typeof popup.close === 'function') popup.close();
    else popup.removeAttribute('open');
}

function toggleOocDialog() {
    const popup = document.getElementById('ims-ooc-popup');
    if (!popup) return;
    if (popup.open) { closeOocDialog(); return; }
    if (typeof popup.showModal === 'function') popup.showModal();
    else popup.setAttribute('open', '');
    // Avoid forcing the virtual keyboard open before the dialog is visible.
}

// Mobile: tapping the native Send button opens a compact, vertical action menu.
// The actual Send action is forwarded to SillyTavern's existing button, not reimplemented.
let bypassSendMenu = false;
function closeMobileActions() {
    const menu = document.getElementById('ims-mobile-actions');
    if (menu) menu.hidden = true;
    document.getElementById('send_but')?.setAttribute('aria-expanded', 'false');
}
function positionMobileActions() {
    const menu = document.getElementById('ims-mobile-actions');
    const send = document.getElementById('send_but');
    if (!menu || menu.hidden || !send) return;
    const bounds = send.getBoundingClientRect();
    const visible = window.visualViewport;
    const topLimit = visible?.offsetTop || 0;
    const bottomLimit = topLimit + (visible?.height || window.innerHeight);
    // Keep the whole menu inside the visible viewport, including with the keyboard open.
    const menuHeight = menu.offsetHeight || 138;
    const menuWidth = menu.offsetWidth || 48;
    const top = Math.max(topLimit + 6, Math.min(bounds.top - menuHeight - 6, bottomLimit - menuHeight - 6));
    const left = Math.max(6, Math.min(bounds.right - menuWidth, window.innerWidth - menuWidth - 6));
    menu.style.top = `${top}px`;
    menu.style.left = `${left}px`;
}
function syncMobileActions() {
    const impersonateButton = document.getElementById('ims-quick-impersonate');
    const oocButton = document.getElementById('ims-quick-ooc');
    if (!impersonateButton || !oocButton) return;
    const mobile = window.matchMedia('(max-width: 600px)').matches;
    let menu = document.getElementById('ims-mobile-actions');
    if (mobile) {
        if (!menu) {
            menu = document.createElement('div');
            menu.id = 'ims-mobile-actions';
            menu.hidden = true;
            menu.setAttribute('role', 'group');
            menu.setAttribute('aria-label', 'Действия с сообщением');
            const sendAction = document.createElement('button');
            sendAction.type = 'button';
            sendAction.id = 'ims-mobile-send';
            sendAction.className = 'fa-solid fa-paper-plane interactable';
            sendAction.title = 'Отправить сообщение';
            sendAction.setAttribute('aria-label', 'Отправить сообщение');
            sendAction.addEventListener('click', () => {
                closeMobileActions();
                const nativeSend = document.getElementById('send_but');
                if (!nativeSend) return;
                bypassSendMenu = true;
                try { nativeSend.click(); } finally { bypassSendMenu = false; }
            });
            menu.append(sendAction);
            document.body.append(menu);
        }
        // Order: Send, Impersonate, OOC.
        menu.append(impersonateButton, oocButton);
    } else {
        closeMobileActions();
        const toolbar = document.getElementById('rightSendForm') || document.getElementById('leftSendForm');
        if (toolbar && impersonateButton.parentElement !== toolbar) {
            const sendButton = toolbar.querySelector('#send_but');
            if (sendButton) toolbar.insertBefore(impersonateButton, sendButton);
            else toolbar.append(impersonateButton);
            impersonateButton.after(oocButton);
        }
        menu?.remove();
    }
}
function handleMobileSendClick(event) {
    if (bypassSendMenu || !window.matchMedia('(max-width: 600px)').matches) return;
    const nativeSend = event.target?.closest?.('#send_but');
    if (!nativeSend) return;
    // Stop the original send handler, including delegated handlers, until Send is selected.
    event.preventDefault();
    event.stopImmediatePropagation();
    const menu = document.getElementById('ims-mobile-actions');
    if (!menu) return;
    const opening = menu.hidden;
    menu.hidden = !opening;
    nativeSend.setAttribute('aria-expanded', String(opening));
    nativeSend.setAttribute('aria-haspopup', 'true');
    if (opening) positionMobileActions();
}
function handleOutsideMobileMenu(event) {
    const menu = document.getElementById('ims-mobile-actions');
    if (!menu || menu.hidden) return;
    if (event.target?.closest?.('#ims-mobile-actions, #send_but')) return;
    closeMobileActions();
}

function addToolbarButton() {
    if (document.getElementById('ims-quick-impersonate')) return;
    const toolbar = document.getElementById('rightSendForm') || document.getElementById('leftSendForm');
    if (!toolbar) return;
    const button = document.createElement('div');
    button.id = 'ims-quick-impersonate';
    button.className = 'fa-solid fa-user-pen interactable';
    button.title = 'Перевоплотиться через выбранную модель';
    button.setAttribute('role', 'button');
    button.setAttribute('tabindex', '0');
    button.setAttribute('aria-label', 'Перевоплотиться через выбранную модель');
    button.addEventListener('click', () => { closeMobileActions(); impersonate(); });
    button.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            impersonate();
        }
    });
    const oocButton = document.createElement('div');
    oocButton.id = 'ims-quick-ooc';
    oocButton.className = 'fa-solid fa-comment-dots interactable';
    oocButton.title = 'OOC для следующего перевоплощения';
    oocButton.setAttribute('role', 'button');
    oocButton.setAttribute('tabindex', '0');
    oocButton.setAttribute('aria-label', 'Настроить одноразовый OOC');
    const toggle = toggleOocDialog;
    oocButton.addEventListener('click', () => { closeMobileActions(); toggle(); });
    oocButton.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); }
    });
    const sendButton = toolbar.querySelector('#send_but');
    if (sendButton) toolbar.insertBefore(button, sendButton);
    else toolbar.appendChild(button);
    toolbar.insertBefore(oocButton, button.nextSibling);
    updateOocUI();
    syncMobileActions();
}

function init() {
    if (document.getElementById('ims-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'ims-panel';
    panel.className = 'inline-drawer';
    panel.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>Impersonate Model Switcher</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content" style="display:none">
        <label for="ims-profile">Профиль для перевоплощения</label>
        <div class="ims-controls">
            <select id="ims-profile" class="text_pole"></select>
            <button id="ims-refresh" class="menu_button" title="Обновить список профилей">↻</button>
        </div>
        <label for="ims-prompt">Промпт перевоплощения</label>
        <div id="ims-prompt-scope" class="ims-note" aria-live="polite"></div>
        <textarea id="ims-prompt" class="text_pole" rows="9" spellcheck="false" placeholder="Характер, манера речи, поведение вашего персонажа…"></textarea>
        <div class="ims-token-row"><span id="ims-token-count" aria-live="off">≈ 0 токенов</span><span class="ims-token-hint">Приблизительно, зависит от модели</span></div>
        <div class="ims-prompt-actions">
            <button id="ims-reset-prompt" class="menu_button" type="button">Вернуть пример</button>
            <button id="ims-clear-prompt" class="menu_button" type="button">Очистить</button>
            <button id="ims-history" class="menu_button" type="button">История промпта</button>
            <button id="ims-export" class="menu_button" type="button">Экспорт промптов JSON</button>
        </div>
        </div>
    `;
    const mount = document.getElementById('extensions_settings2')
        || document.getElementById('extensions_settings')
        || document.querySelector('#extensions_settings .inline-drawer-content');
    if (!mount) {
        console.warn(`[${EXTENSION_ID}] Extension settings container not found.`);
        return;
    }
    mount.append(panel);
    const popup = document.createElement('dialog');
    popup.id = 'ims-ooc-popup';
    popup.innerHTML = `
        <div class="ims-ooc-heading"><strong>OOC — следующая генерация</strong><button id="ims-ooc-close" type="button" class="menu_button" aria-label="Закрыть OOC">×</button></div>
        <textarea id="ims-ooc-text" class="text_pole" rows="4" placeholder="Например: Женя старается скрыть волнение, но отвечает Николаю колкостью."></textarea>
        <div id="ims-ooc-status" class="ims-ooc-hint">OOC не задан.</div>
        <div class="ims-ooc-actions"><button id="ims-ooc-clear" class="menu_button" type="button">Очистить</button><button id="ims-ooc-save" class="menu_button" type="button">Применить</button></div>
    `;
    document.body.append(popup);
    const oocInput = document.getElementById('ims-ooc-text');
    oocInput.addEventListener('input', () => { pendingOoc = oocInput.value; updateOocUI(); });
    document.getElementById('ims-ooc-clear').addEventListener('click', clearOoc);
    document.getElementById('ims-ooc-save').addEventListener('click', () => { pendingOoc = oocInput.value; updateOocUI(); closeOocDialog(); });
    document.getElementById('ims-ooc-close').addEventListener('click', () => { closeOocDialog(); });
    popup.addEventListener('click', event => { if (event.target === popup) closeOocDialog(); });
    document.getElementById('ims-profile').addEventListener('change', event => {
        localStorage.setItem(STORAGE_KEY, event.target.value);
    });
    const promptInput = document.getElementById('ims-prompt');
    displayPrompt();
    syncChatPrompt();
    promptInput.addEventListener('input', () => saveCurrentPrompt(promptInput.value));
    document.getElementById('ims-reset-prompt').addEventListener('click', () => {
        syncChatPrompt();
        if (!currentChatKey() || currentChatKey() !== displayedChatKey) return;
        promptInput.value = DEFAULT_PROMPT;
        saveCurrentPrompt(DEFAULT_PROMPT);
    });
    document.getElementById('ims-clear-prompt').addEventListener('click', () => {
        syncChatPrompt();
        if (!currentChatKey() || currentChatKey() !== displayedChatKey) return;
        promptInput.value = '';
        saveCurrentPrompt('');
    });
    document.getElementById('ims-history').addEventListener('click', restoreChatFromHistory);
    document.getElementById('ims-export').addEventListener('click', exportPromptArchive);
    updatePromptTokenCount();
    // Chat changes may happen without rerendering the extensions settings panel.
    // A lightweight check also covers SillyTavern versions with different event names.
    setInterval(syncChatPrompt, 700);
    const ctx = globalThis.SillyTavern?.getContext?.();
    for (const type of ['CHAT_CHANGED']) {
        const event = ctx?.eventTypes?.[type];
        if (event && ctx?.eventSource?.on) ctx.eventSource.on(event, () => syncChatPrompt());
    }
    document.getElementById('ims-refresh').addEventListener('click', refreshProfiles);
    refreshProfiles();
    addToolbarButton();
    window.addEventListener('resize', () => { syncMobileActions(); closeMobileActions(); });
    window.visualViewport?.addEventListener('resize', closeMobileActions);
    window.visualViewport?.addEventListener('scroll', closeMobileActions);
    // Capture the native send click before SillyTavern processes it on mobile.
    document.addEventListener('click', handleMobileSendClick, true);
    document.addEventListener('click', handleOutsideMobileMenu);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeMobileActions();
    });
    document.addEventListener('scroll', event => {
        if (event.target?.closest?.('#chat, #chat_display, .chat')) closeMobileActions();
    }, { passive: true, capture: true });
    // Some UI layouts render the send toolbar after extensions initialize.
    if (!document.getElementById('ims-quick-impersonate')) {
        const observer = new MutationObserver(() => {
            addToolbarButton();
            if (document.getElementById('ims-quick-impersonate')) observer.disconnect();
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
