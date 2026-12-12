import { DEFAULT_PROTECTED_TAGS, extractFormatProfile, inspectOutput, isMissingUpdate, normalizeOutput, updateAlert } from './normalizer.js';
import { validateOutput } from './validator.js';
import { formatRepairError, RepairError, repairWithLlm, testConnection } from './llm-repair.js';
import { cleanFormatProfile } from './format-profile.js';
import { createMvuContextCache, removedMvuPaths } from './mvu-fixer.js';
import { prepareVariableRerun, rerunVariablePatch, restoreVariableRerun } from './variable-rerun.js';
import { bindConnectionSelect, requestSavedConnection, savedConnectionProfiles } from './connection-profiles.js';
import { mountMvuConnectionPicker } from './mvu-connection-picker.js';
import { auxiliaryModes, externalBlock, getRoundCoordinator, messageRound } from './round-coordinator.js';
import { addThinkingSelect } from './thinking.js';
import { installMvuRoundBridge } from './mvu-round-bridge.js';

const ID = 'st-output-normalizer';
const META = 'output_normalizer';
const KEY = `${ID}.apiKey`;
const DEFAULTS = {
    enabled: true,
    autoNormalize: false,
    enableDedup: true,
    enableMvuFix: true,
    enableMvuReviveRemoved: true,
    dropUnknownMvuPaths: false,
    showToast: true,
    rememberApiKey: false,
    apiSource: 'profile',
    apiProfileId: '',
    profileModelOverride: '',
    apiThinking: 'default',
    mvuThinking: 'disabled',
    protectedTags: DEFAULT_PROTECTED_TAGS.join(', '),
    baseUrl: '',
    model: '',
    apiTimeoutSeconds: 120,
    formatProfiles: [],
    activeFormatProfile: '',
};

const context = () => globalThis.SillyTavern.getContext();
const { eventSource, event_types: events, extensionSettings } = context();
const savedSettings = extensionSettings[ID];
const settings = extensionSettings[ID] = { ...DEFAULTS, ...savedSettings };
if (!savedSettings?.apiSource && settings.baseUrl && settings.model) settings.apiSource = 'manual';
const processed = new WeakMap();
const rounds = getRoundCoordinator();
installMvuRoundBridge(context, rounds);
const pendingRender = new WeakMap();
let apiJob;
let progress;
settings.formatProfiles = Array.isArray(settings.formatProfiles) ? settings.formatProfiles.slice(0, 3).flatMap(item => {
    const profile = cleanFormatProfile(item?.profile);
    return profile && typeof item?.id === 'string' ? [{ id: item.id, profile }] : [];
}) : [];
const activeProfile = () => settings.formatProfiles.find(item => item.id === settings.activeFormatProfile)?.profile;
const mvuCache = createMvuContextCache(text => {
    if (!settings.enableMvuFix || !settings.enableMvuReviveRemoved || !/<json_?patch\b/i.test(text) || !/\bremove\b/.test(text)) return [];
    const config = { protectedTags: settings.protectedTags, formatProfile: activeProfile() };
    const mvuTags = new Set(['updatevariable', 'update', ...(config.formatProfile?.mvu.map(([tag]) => tag) ?? [])]);
    return inspectOutput(text, config).blocks.filter(block => mvuTags.has(block.tag))
        .flatMap(block => removedMvuPaths(block.content));
});
let dialog;
let settingsRoot;
let lastSummary = '本次打开后还未清洗';
let lastAlert = '';
let lastError;
let errorToast;
let errorTimer;
let apiKey = '';
try {
    apiKey = settings.rememberApiKey ? String(settings.apiKey ?? '') : sessionStorage.getItem(KEY) ?? '';
} catch {
    // The key can still be used for this page load if browser storage is disabled.
}
if (!settings.rememberApiKey) delete settings.apiKey;

function profileApiSettings(id, modelOverride, level = settings.apiThinking, round) {
    const st = context();
    const profile = savedConnectionProfiles(st).find(item => item.id === id);
    if (!profile) throw new RepairError('config', '请选择仍存在的酒馆连接配置。');
    if (profile.mode !== 'cc') throw new RepairError('config', '请选择聊天补全类型的酒馆连接配置。');
    return {
        apiTimeoutSeconds: settings.apiTimeoutSeconds,
        apiThinking: level,
        model: String(modelOverride ?? '').trim() || profile.model,
        requestProfile: (payload, signal) => requestSavedConnection(st, profile, {
            ...payload, ...(round ? { replytidy_round: { lane: 'replytidy', chatId: round.chatId,
                messageId: round.messageId, swipeId: round.swipeId } } : {}),
        }, signal),
    };
}

function sideApiSettings(round) {
    return settings.apiSource === 'manual' ? { ...settings, apiKey }
        : profileApiSettings(settings.apiProfileId, settings.profileModelOverride, settings.apiThinking, round);
}

function saveApiKey() {
    if (settings.rememberApiKey) settings.apiKey = apiKey;
    else delete settings.apiKey;
    try {
        if (settings.rememberApiKey || !apiKey) sessionStorage.removeItem(KEY);
        else sessionStorage.setItem(KEY, apiKey);
    } catch {
        // Session storage can be unavailable in some browsers.
    }
}

function localConfig(id, hash) {
    const st = context();
    const formatProfile = activeProfile();
    const mvu = mvuCache.read(st, id, hash ?? contentHash(messageAt(id)?.mes ?? ''));
    return { ...settings, ...mvu, ...auxiliaryModes(st, globalThis.document), formatProfile };
}

function externalBusy(target) {
    return rounds.busy('mvu', target) || rounds.busy('table', target);
}

function paintStatus() {
    if (!settingsRoot) return;
    const mode = !settings.enabled ? '已关闭' : settings.autoNormalize ? '已开启自动清洗' : '手动清洗';
    const status = settingsRoot.querySelector('[data-son-status]');
    status.textContent = mode + ' · ' + lastSummary;
    status.classList.toggle('son-missing-update', Boolean(lastAlert));
    settingsRoot.querySelector('[data-clean-latest]').disabled = !settings.enabled;
    const repair = settingsRoot.querySelector('[data-repair-latest]');
    repair.disabled = !settings.enabled || Boolean(apiJob);
    repair.textContent = apiJob?.action === 'llm' ? '正在调用副 API…' : '副 API 修复最新一条 AI 回复';
    repair.setAttribute('aria-busy', String(apiJob?.action === 'llm'));
    const variables = settingsRoot.querySelector('[data-rerun-variables]');
    variables.disabled = !settings.enabled || Boolean(apiJob);
    variables.textContent = apiJob?.action === 'variables' ? '正在补跑本轮变量…' : '补跑本轮变量';
    variables.setAttribute('aria-busy', String(apiJob?.action === 'variables'));
    document.body.classList.toggle('son-disabled', !settings.enabled);
}

function paintProgress() {
    if (!apiJob) return;
    if (!progress) {
        progress = document.createElement('div');
        progress.className = 'son-api-progress';
        const status = document.createElement('span');
        status.setAttribute('role', 'status');
        progress.append(status, button('取消', () => {
            if (!apiJob?.saving) apiJob?.controller.abort();
            paintProgress();
        }));
        document.body.append(progress);
    }
    const elapsed = Math.floor((Date.now() - apiJob.started) / 1000);
    progress.firstElementChild.textContent = apiJob.saving ? '正在保存回复…'
        : apiJob.controller.signal.aborted ? '正在取消…'
        : '正在调用副 API… 已耗时 ' + elapsed + 's' + (apiJob.received ? ' · 已接收 ' + apiJob.received + ' 字' : '');
    progress.lastElementChild.disabled = apiJob.saving || apiJob.controller.signal.aborted;
    progress.hidden = false;
}

function reportResult(id, result) {
    const floor = '第 ' + (Number(id) + 1) + ' 楼';
    lastAlert = updateAlert(result.warnings);
    const parts = [];
    if (lastAlert) parts.push(lastAlert);
    if (result.changed) parts.push(result.changes.length + ' 项改动');
    const ordinaryCount = result.warnings.filter(warning => !isMissingUpdate(warning)).length;
    if (ordinaryCount) parts.push(ordinaryCount + ' 条普通警告');
    lastSummary = floor + ' · ' + (parts.join('，') || '原样保留');
    paintStatus();
    if (!settings.showToast || !parts.length) return;
    if (lastAlert) {
        globalThis.toastr?.error?.(lastAlert, floor + ' · 漏写提醒', { escapeHtml: true });
        return;
    }
    const level = result.warnings.length ? 'warning' : 'success';
    const tip = parts.join('，') + (result.warnings.length ? '，可查看诊断' : '');
    globalThis.toastr?.[level]?.(tip, '回复清洗', { escapeHtml: true });
}

function messageAt(id) {
    const message = context().chat[id];
    return message && !message.is_user && !message.is_system && typeof message.mes === 'string'
        ? message : null;
}

function swipeIndex(message) {
    return Number.isInteger(message.swipe_id) ? message.swipe_id : 0;
}

function backupFor(message) {
    const index = swipeIndex(message);
    const swipeBackup = message.swipe_info?.[index]?.extra?.[META];
    const live = message.extra?.[META];
    if (typeof live?.raw === 'string' && (live.swipeIndex === index || live.swipeIndex === undefined)) return live;
    if (typeof swipeBackup?.raw !== 'string') return null;
    // Core can copy the previous swipe's extra into newly generated candidates.
    // A renumbered swipe keeps its backup when the old slot no longer owns it.
    const oldSlot = message.swipe_info?.[swipeBackup.swipeIndex]?.extra?.[META];
    const inherited = swipeBackup.swipeIndex !== index && oldSlot?.timestamp === swipeBackup.timestamp
        && oldSlot?.raw === swipeBackup.raw;
    return inherited ? null : swipeBackup;
}

function contentHash(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function storeResult(message, result, source, variableChange) {
    const index = swipeIndex(message);
    const earlier = backupFor(message);
    const raw = earlier?.raw ?? message.mes;
    const originalVariables = earlier?.mvuOriginal ?? variableChange?.before;
    const record = {
        raw,
        ...(message.mes !== raw ? { before: message.mes } : {}),
        ...(originalVariables ? { mvuOriginal: originalVariables } : {}),
        ...(source === 'variables' && variableChange ? { mvuPrevious: variableChange.before } : {}),
        normalizedHash: contentHash(result.normalized),
        changes: result.changes,
        warnings: result.warnings,
        timestamp: new Date().toISOString(),
        source,
        swipeIndex: index,
    };
    message.mes = result.normalized;
    message.extra ??= {};
    message.extra[META] = record;
    if (Array.isArray(message.swipes) && index >= 0 && index < message.swipes.length) {
        message.swipes[index] = result.normalized;
        message.swipe_info ??= [];
        const info = message.swipe_info[index] ??= {
            send_date: message.send_date,
            gen_started: message.gen_started,
            gen_finished: message.gen_finished,
            extra: { ...message.extra },
        };
        info.extra ??= {};
        info.extra[META] = record;
    }
}

function cleanAutomatically(id, type) {
    if (!settings.enabled || !settings.autoNormalize || type === 'first_message') return;
    const message = messageAt(id);
    if (!message) return;
    const target = messageRound(context(), id);
    if (!target || rounds.isSilent(target) || externalBusy(target)) return;
    const modes = auxiliaryModes(context(), globalThis.document);
    const fingerprint = [swipeIndex(message), settings.protectedTags, settings.activeFormatProfile,
        settings.enableDedup, settings.enableMvuFix, settings.enableMvuReviveRemoved, settings.dropUnknownMvuPaths,
        modes.mvuExternal, modes.tableIndependent, modes.hasTableState].join('|');
    const seen = processed.get(message);
    if (seen?.fingerprint === fingerprint && seen.text === message.mes) return;
    const hash = contentHash(message.mes);
    if (backupFor(message)?.normalizedHash === hash) return;
    const release = rounds.acquire('replytidy-auto', target);
    if (!release) return;
    try {
        processed.set(message, { fingerprint, text: message.mes });
        const result = normalizeOutput(message.mes, { ...localConfig(id, hash), preserveExternalUpdates: true });
        reportResult(id, result);
        if (!result.changed) return;
        storeResult(message, result, 'auto');
        processed.set(message, { fingerprint, text: message.mes });
        // Core will display and save this initial message. Auxiliary modes own later writes.
        if (!modes.mvuExternal && !modes.tableIndependent) pendingRender.set(message, { index: swipeIndex(message), text: message.mes });
    } finally { release(); }
}

function refresh(id, message) {
    const st = context();
    const target = messageRound(st, id);
    if (target) rounds.refreshing(target, () => st.updateMessageBlock(id, message));
}

function saveChatConditional() {
    return context().saveChat(); // getContext().saveChat is SillyTavern's saveChatConditional.
}

function showErrorDetails() {
    if (!settingsRoot || !lastError) return;
    const panel = settingsRoot.querySelector('[data-son-error]');
    panel.hidden = false;
    panel.querySelector('[data-son-error-message]').textContent = lastError.message;
    panel.querySelector('[data-son-error-advice]').textContent = lastError.advice;
    const raw = panel.querySelector('[data-son-error-raw]');
    raw.textContent = lastError.raw;
    raw.closest('details').hidden = !lastError.raw;
}

function reportError(action, error) {
    const detail = formatRepairError(error, apiKey.trim());
    lastError = { ...detail, message: action + '：' + detail.message };
    lastSummary = action + '遇到问题，详情见下方';
    paintStatus();
    showErrorDetails();
    if (!globalThis.document?.body) return;
    if (!errorToast) {
        errorToast = document.createElement('div');
        errorToast.className = 'son-error-toast';
        errorToast.setAttribute('role', 'alert');
    }
    errorToast.textContent = lastError.message + ' ' + lastError.advice;
    (dialog?.open ? dialog : document.body).append(errorToast);
    clearTimeout(errorTimer);
    errorTimer = setTimeout(() => errorToast.remove(), 6000);
}

function listenEarly(event, listener) {
    if (typeof eventSource.makeFirst === 'function') eventSource.makeFirst(event, listener);
    else eventSource.on(event, listener);
}

listenEarly(events.MESSAGE_RECEIVED, (id, type) => {
    try {
        cleanAutomatically(id, type);
    } catch (error) {
        reportError('自动清洗', error);
    }
});
listenEarly(events.CHARACTER_MESSAGE_RENDERED, async (id, type) => {
    try {
        const message = messageAt(id);
        const target = messageRound(context(), id);
        const pending = message && pendingRender.get(message);
        if (!pending) return;
        pendingRender.delete(message);
        if (!target || rounds.isSilent(target) || externalBusy(target)) return;
        if (pending.index === swipeIndex(message) && pending.text === message.mes) refresh(id, message);
        await saveChatConditional();
    } catch (error) {
        reportError('自动清洗', error);
    }
});
for (const event of [events.CHAT_CHANGED, events.MESSAGE_SWIPED, events.MESSAGE_EDITED, events.MESSAGE_DELETED]) {
    if (event) eventSource.on?.(event, () => mvuCache.reset());
}

function notify(level, text) {
    if (globalThis.toastr?.[level]) globalThis.toastr[level](text, 'ReplyTidy', { escapeHtml: true });
    else showDialog('ReplyTidy', text);
}

function button(label, action) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'son-action';
    element.textContent = label;
    element.addEventListener('click', action);
    return element;
}

function showDialog(title, text = '', menu = false) {
    if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.className = 'son-dialog';
        dialog.setAttribute('aria-labelledby', 'son-dialog-title');
        dialog.addEventListener('click', event => {
            if (event.target !== dialog) return;
            const bounds = dialog.getBoundingClientRect();
            if (event.clientX < bounds.left || event.clientX > bounds.right
                || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
        });
        document.body.append(dialog);
    }
    dialog.classList.toggle('son-menu', menu);
    const heading = document.createElement('h3');
    heading.id = 'son-dialog-title';
    heading.textContent = title;
    const body = document.createElement('div');
    body.className = 'son-dialog-body';
    if (text) {
        const content = document.createElement('pre');
        content.textContent = text;
        body.append(content);
    }
    const close = button('关闭', () => dialog.close());
    close.classList.add('son-close');
    dialog.replaceChildren(heading, body, close);
    if (!dialog.open) dialog.showModal();
    return body;
}

function renderDiagnostics(container, changes, warnings) {
    const missing = warnings.filter(isMissingUpdate);
    const groups = [
        ['排版与标签修复', changes.filter(item => !item.startsWith('去重｜') && !item.startsWith('MVU｜'))],
        ['重复内容清理', changes.filter(item => item.startsWith('去重｜')).map(item => item.slice(3))],
        ['MVU 纠错与隔离', changes.filter(item => item.startsWith('MVU｜')).map(item => item.slice(4))],
        ['提醒与警告', warnings.filter(warning => !isMissingUpdate(warning))],
    ];
    if (missing.length) groups.unshift(['漏写提醒', missing]);
    container.replaceChildren();
    for (const [title, items] of groups) {
        const section = document.createElement('section');
        section.className = 'son-diagnostic';
        if (items === missing) section.classList.add('son-missing-update');
        const heading = document.createElement('h4');
        heading.textContent = title;
        const list = document.createElement('ul');
        for (const text of items.length ? items : ['无']) {
            const entry = document.createElement('li');
            entry.textContent = text;
            list.append(entry);
        }
        section.append(heading, list);
        container.append(section);
    }
}

function renderComparison(container, before, after) {
    const area = document.createElement('section');
    area.className = 'son-diagnostic';
    const heading = document.createElement('h4');
    heading.textContent = '改前 / 改后对比';
    area.append(heading);
    if (before === after) {
        const note = document.createElement('p');
        note.textContent = '当前没有可对比的改动。';
        area.append(note);
    } else {
        let start = 0;
        let commonEnd = 0;
        while (start < before.length && start < after.length && before[start] === after[start]) start++;
        while (commonEnd < before.length - start && commonEnd < after.length - start
            && before.at(-1 - commonEnd) === after.at(-1 - commonEnd)) commonEnd++;
        const preview = text => {
            const first = Math.max(start - 32, 0);
            const last = Math.min(text.length - commonEnd + 32, text.length);
            const clipped = Math.min(last, first + 420);
            return (first ? '…' : '') + text.slice(first, clipped) + (clipped < text.length ? '…' : '');
        };
        const full = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = '展开改前与改后全文';
        full.append(summary);
        for (const [label, text] of [['改前', before], ['改后', after]]) {
            const block = (target, content) => {
                const title = document.createElement('strong');
                title.textContent = label;
                const source = document.createElement('pre');
                source.className = 'son-diff-text';
                source.textContent = content || '（空）';
                target.append(title, source);
            };
            block(area, preview(text));
            block(full, text);
        }
        area.append(full);
    }
    container.append(area);
}

async function confirmManualSave(st, id, expected, variables) {
    const chatId = st.chatId ?? st.getCurrentChatId?.();
    const avatar = st.characters?.[st.characterId]?.avatar;
    if (!chatId || typeof st.getRequestHeaders !== 'function' || (!st.groupId && !avatar)) return;
    const path = st.groupId ? '/api/chats/group/get' : '/api/chats/get';
    const body = st.groupId ? { id: chatId } : { file_name: chatId, avatar_url: avatar };
    let response;
    try {
        response = await fetch(path, {
            method: 'POST', headers: st.getRequestHeaders(), body: JSON.stringify(body),
            signal: AbortSignal.timeout?.(15_000),
        });
        if (response.ok) {
            const rows = await response.json();
            const offset = rows[0]?.chat_metadata !== undefined ? 1 : 0;
            const record = rows[Number(id) + offset];
            const messageData = record?.variables?.[record.swipe_id ?? 0];
            const chatData = rows[0]?.chat_metadata?.variables;
            if (record?.mes === expected && (!variables
                || (JSON.stringify(messageData?.stat_data) === JSON.stringify(variables.message.stat_data)
                    && (!variables.chat || JSON.stringify(chatData?.stat_data) === JSON.stringify(variables.chat.stat_data))))) return;
        }
    } catch (error) {
        throw new RepairError('save', '无法确认酒馆是否保存了这次修改。', { status: response?.status, response: error.message });
    }
    throw new RepairError('save', '从酒馆读回的聊天没有确认这次修改。', { status: response.status });
}

async function applyManual(id, message, result, source, variableChange) {
    const st = context();
    const target = messageRound(st, id);
    if (!target || externalBusy(target)) throw new RepairError('stale', '本轮正在执行 MVU 或独立填表，请等它完成后再修改。');
    const original = message.mes;
    const extra = message.extra;
    const backup = extra?.[META];
    const index = swipeIndex(message);
    const hasSwipe = Array.isArray(message.swipes) && index >= 0 && index < message.swipes.length;
    const previousSwipe = hasSwipe ? message.swipes[index] : undefined;
    const previousInfo = message.swipe_info;
    const info = previousInfo?.[index];
    const infoExtra = info?.extra;
    const swipeBackup = infoExtra?.[META];
    storeResult(message, result, source, variableChange);
    pendingRender.delete(message);
    let rendered = false;
    let variableApplied = false;
    try {
        if (variableChange) {
            await variableChange.apply();
            variableApplied = true;
            mvuCache.reset();
        }
        refresh(id, message);
        rendered = true;
        if (await saveChatConditional() === false) throw new Error('酒馆未能保存这次修改。');
    } catch (error) {
        if (swipeIndex(message) !== index || message.mes !== result.normalized) throw error;
        message.mes = original;
        message.extra = extra;
        if (extra && backup !== undefined) extra[META] = backup;
        else if (extra) delete extra[META];
        if (hasSwipe) {
            message.swipes[index] = previousSwipe;
            message.swipe_info = previousInfo;
            if (previousInfo && info === undefined) delete previousInfo[index];
            if (info) info.extra = infoExtra;
            if (infoExtra && swipeBackup !== undefined) infoExtra[META] = swipeBackup;
            else if (infoExtra) delete infoExtra[META];
        }
        if (variableApplied) {
            try {
                await variableChange.rollback();
                mvuCache.reset();
            } catch (rollbackError) {
                throw new RepairError('save', '保存失败，MVU 变量也未能恢复。', {
                    response: error.message + '\n' + rollbackError.message,
                });
            }
        }
        if (rendered && messageAt(id) === message && swipeIndex(message) === index) {
            try {
                refresh(id, message);
            } catch (renderError) {
                throw new RepairError('save', '保存失败，页面也未能恢复显示。', { response: error.message + '\n' + renderError.message });
            }
        }
        throw error;
    }
    await confirmManualSave(st, id, result.normalized, variableChange?.after);
    reportResult(id, result);
}

const ACTION_LABELS = {
    local: '本地清洗', llm: '副 API 修复', restore: '还原原文', undo: '撤销修改', diagnostics: '查看改动对比',
    sample: '保存格式样本',
    variables: '补跑本轮变量',
};

async function perform(action, id, message) {
    try {
        await runAction(action, id, message);
    } catch (error) {
        reportError(ACTION_LABELS[action], error);
    }
}

async function runAction(action, id, message) {
    if (['diagnostics', 'sample'].includes(action)) return runActionOnce(action, id, message);
    const target = messageRound(context(), id);
    if (!target || target.row !== message) return;
    if (externalBusy(target)) throw new RepairError('stale', '本轮正在执行 MVU 或独立填表，请等它完成后再修改。');
    const release = rounds.acquire('replytidy', target);
    if (!release) return;
    try { return await runActionOnce(action, id, message, target); }
    finally { release(); }
}

async function runActionOnce(action, id, message, target) {
    if (!settings.enabled || messageAt(id) !== message) return;
    const record = backupFor(message);
    if (action === 'sample') {
        if (settings.formatProfiles.length >= 3) throw new RepairError('sample', '已经保存 3 条格式样本。');
        const profile = extractFormatProfile(record?.raw ?? message.mes);
        if (!profile) throw new RepairError('sample', '这条回复没有找到可以保存的成对标签。');
        const id = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
        const item = { id, profile };
        settings.formatProfiles.push(item);
        settings.activeFormatProfile = item.id;
        saveProfiles();
        notify('success', '已启用格式样本。');
        return;
    }
    if (action === 'diagnostics') {
        const config = localConfig(id);
        const retained = (record?.warnings ?? []).filter(warning => {
            // 漏写只看当前回复和当前模式，补跑后不沿用旧记录里的红色提醒。
            if (isMissingUpdate(warning)) return false;
            const missing = /(?:缺失 <([^>]+)>|<([^>]+)> 缺失)/.exec(warning);
            return !missing || !externalBlock(missing[1] ?? missing[2], config);
        });
        const warnings = new Set([
            ...retained, ...validateOutput(message.mes, config),
            ...normalizeOutput(message.mes, config).warnings,
        ]);
        const view = showDialog('改动对比与诊断');
        renderDiagnostics(view, record?.changes ?? [], [...warnings]);
        const modes = [config.mvuExternal && 'MVU 额外模型解析模式', config.tableIndependent && (config.tableExternal ? '独立填表外部 API 模式' : '独立填表模式')].filter(Boolean);
        if (modes.length) {
            const status = document.createElement('p');
            status.setAttribute('role', 'status');
            status.textContent = '已自动适配：' + modes.join(' · ');
            view.prepend(status);
        }
        const currentText = message.mes;
        const currentSwipe = swipeIndex(message);
        renderComparison(view, record?.before ?? record?.raw ?? currentText, currentText);
        const undo = button('撤销本次修改（还原原文）', () => {
            dialog.close();
            if (message.mes !== currentText || swipeIndex(message) !== currentSwipe) {
                reportError('撤销修改', new RepairError('stale', '这条回复已有后续变化。'));
                return;
            }
            void perform('undo', id, message);
        });
        undo.classList.add('son-undo');
        undo.disabled = !record || ['restore', 'undo'].includes(record.source)
            || record.normalizedHash !== contentHash(currentText)
            || (currentText === (record.before ?? record.raw) && !record.mvuPrevious);
        view.append(undo);
        return;
    }

    if (action === 'restore' || action === 'undo') {
        const original = action === 'undo' ? (record?.before ?? record?.raw) : record?.raw;
        const saved = action === 'undo' ? record?.mvuPrevious : record?.mvuOriginal;
        if (original === undefined || (message.mes === original && !saved)) return;
        const variableChange = saved ? restoreVariableRerun(context(), id, saved) : undefined;
        const description = action === 'undo' ? '已恢复到上次修改之前' : '已还原原文';
        await applyManual(id, message, { normalized: original, changed: true, changes: [description], warnings: [] }, action, variableChange);
        return;
    }

    if (action === 'local') {
        const result = normalizeOutput(message.mes, localConfig(id));
        if (!result.changed) {
            reportResult(id, result);
            return;
        }
        await applyManual(id, message, result, 'local');
        return;
    }

    if (apiJob) return;
    const raw = message.mes;
    const index = swipeIndex(message);
    const chatId = context().getCurrentChatId();
    const current = () => settings.enabled && context().getCurrentChatId() === chatId
        && messageAt(id) === message && swipeIndex(message) === index && message.mes === raw;
    const job = { action, controller: new AbortController(), started: Date.now(), received: 0 };
    apiJob = job;
    paintStatus();
    paintProgress();
    const timer = setInterval(paintProgress, 250);
    try {
        const controls = {
            signal: job.controller.signal,
            onProgress: count => { job.received = count; },
        };
        const config = localConfig(id);
        const rerun = action === 'variables' ? prepareVariableRerun(context(), id) : null;
        const api = sideApiSettings(target);
        const result = rerun
            ? await rerunVariablePatch(raw, rerun.base, api, config, globalThis.fetch, controls)
            : await repairWithLlm(raw, api, config, globalThis.fetch, controls);
        if (job.controller.signal.aborted) throw new RepairError('cancelled', '已取消副 API 修复。');
        if (!current()) throw new RepairError('stale', '副 API 返回时回复已经切换。');
        if (rerun && result.update) {
            const changes = await rerun.calculate(result.update);
            if (job.controller.signal.aborted) throw new RepairError('cancelled', '已取消补跑本轮变量。');
            if (!current()) throw new RepairError('stale', 'MVU 返回时回复已经切换。');
            job.saving = true;
            paintProgress();
            await applyManual(id, message, { ...result, changed: true }, 'variables', changes);
            return;
        }
        if (!result.changed) return reportResult(id, result);
        if (result.requiresConfirmation) {
            const preview = showDialog('检查副 API 的候选结果');
            renderDiagnostics(preview, result.changes, result.warnings);
            renderComparison(preview, raw, result.normalized);
            const apply = button('确认应用这份结果', async () => {
                dialog.close();
                try {
                    if (!current()) throw new RepairError('stale', '当前回复已经变化。');
                    await applyManual(id, message, result, 'llm');
                } catch (error) {
                    reportError('副 API 修复', error);
                }
            });
            preview.append(apply);
            if (result.protection) {
                reportError('副 API 修复', new RepairError('shrink', result.protection === 'shrink'
                    ? '正文缩水超过 25%，已拦截自动覆盖。' : '接口提示输出截断，已拦截自动覆盖。',
                { response: result.warnings.join('\n') }));
            }
            return;
        }
        job.saving = true;
        paintProgress();
        await applyManual(id, message, result, 'llm');
    } catch (error) {
        if (error.code !== 'cancelled') throw error;
        lastSummary = '已取消' + ACTION_LABELS[action] + '，回复原样保留';
    } finally {
        clearInterval(timer);
        apiJob = undefined;
        if (progress) progress.hidden = true;
        paintStatus();
    }
}

function openMenu(id) {
    const message = messageAt(id);
    if (!settings.enabled || !message) return;
    const menu = showDialog('消息格式操作', '', true);
    const record = backupFor(message);
    const entries = [
        ['local', '本地重洗'], ['llm', '副 API 修复本轮'],
        ['variables', '补跑本轮变量'],
        ['diagnostics', '查看改动对比与诊断'], ['restore', '还原原文'],
        ['sample', '设为格式样本'],
    ];
    for (const [action, label] of entries) {
        const control = button(label, () => {
            dialog.close();
            void perform(action, id, message);
        });
        control.disabled = (action === 'restore' && (!record || (message.mes === record.raw && !record.mvuPrevious)))
            || (['llm', 'variables'].includes(action) && Boolean(apiJob));
        menu.append(control);
    }
    menu.querySelector('button')?.focus();
}

function addMessageButton(row) {
    if (!messageAt(row.getAttribute('mesid'))) return;
    const bar = row.querySelector('.extraMesButtons');
    if (!bar || bar.querySelector('.son-message-button')) return;
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'son-message-button';
    control.title = '清洗这条回复';
    control.setAttribute('aria-label', control.title);
    control.setAttribute('aria-haspopup', 'dialog');
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-wand-magic-sparkles';
    icon.setAttribute('aria-hidden', 'true');
    control.append(icon);
    bar.append(control);
    if (!row.querySelector('.son-message-quick')) {
        // The native action bar is normally collapsed on touch screens.
        const quick = document.createElement('button');
        quick.type = 'button';
        quick.textContent = '清洗';
        quick.className = 'son-action son-message-quick';
        quick.setAttribute('aria-haspopup', 'dialog');
        bar.before(quick);
    }
}

function mountMessageButtons() {
    const chat = document.getElementById('chat');
    if (!chat) return;
    const selector = '.mes[mesid]';
    chat.querySelectorAll(selector).forEach(addMessageButton);
    chat.addEventListener('click', event => {
        const control = event.target.closest?.('.son-message-button, .son-message-quick');
        const row = control?.closest(selector);
        if (!row) return;
        event.stopPropagation();
        openMenu(row.getAttribute('mesid'));
    });
    const pending = new Set();
    let scheduled = false;
    new MutationObserver(records => {
        for (const record of records) {
            if (record.target.closest?.('.mes_text, .mes_reasoning')) continue;
            for (const node of record.addedNodes) {
                if (!(node instanceof Element)) continue;
                if (node.matches(selector)) pending.add(node);
                else if (node.matches('.extraMesButtons')) {
                    const row = node.closest(selector);
                    if (row) pending.add(row);
                } else if (record.target === chat) {
                    node.querySelectorAll(selector).forEach(row => pending.add(row));
                }
            }
        }
        if (scheduled || !pending.size) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            for (const row of pending) if (chat.contains(row)) addMessageButton(row);
            pending.clear();
        });
    }).observe(chat, { childList: true, subtree: true });
}

function formatSamples() {
    const list = settingsRoot?.querySelector('[data-format-samples]');
    if (!list) return;
    list.replaceChildren();
    if (!settings.formatProfiles.length) {
        list.textContent = '还没有样本。可从一条 AI 回复的清洗菜单中添加。';
        return;
    }
    for (const [index, { id, profile }] of settings.formatProfiles.entries()) {
        const row = document.createElement('section');
        row.className = 'son-format-sample';
        const title = document.createElement('strong');
        title.textContent = '样本 ' + (index + 1) + (settings.activeFormatProfile === id ? ' · 使用中' : '');
        const summary = document.createElement('small');
        summary.textContent = profile.order.map(name => '<' + name + '>').join(' → ');
        const details = document.createElement('details');
        const heading = document.createElement('summary');
        heading.textContent = '查看结构规则';
        const view = document.createElement('pre');
        view.className = 'son-diff-text';
        view.textContent = JSON.stringify(profile, null, 2);
        details.append(heading, view);
        const select = button(settings.activeFormatProfile === id ? '停用' : '启用', () => {
            settings.activeFormatProfile = settings.activeFormatProfile === id ? '' : id;
            saveProfiles();
        });
        const remove = button('删除', () => {
            settings.formatProfiles = settings.formatProfiles.filter(item => item.id !== id);
            if (settings.activeFormatProfile === id) settings.activeFormatProfile = '';
            saveProfiles();
        });
        row.append(title, summary, details, select, remove);
        list.append(row);
    }
}

function saveProfiles() {
    mvuCache.reset();
    formatSamples();
    context().saveSettingsDebounced();
}

async function mountSettings() {
    const panel = document.querySelector('#extensions_settings2, #extensions_settings');
    if (!panel) throw new Error('找不到酒馆扩展设置面板。');
    const response = await fetch(new URL('./settings.html', import.meta.url));
    if (!response.ok) throw new Error(`无法加载扩展设置页面（HTTP ${response.status}）。`);
    const template = document.createElement('template');
    template.innerHTML = await response.text();
    const root = template.content.querySelector('.son-settings');
    panel.append(root);
    settingsRoot = root;
    paintStatus();
    showErrorDetails();
    formatSamples();
    const profileSelect = root.querySelector('[data-setting="apiProfileId"]');
    const refreshProfiles = bindConnectionSelect(profileSelect, context, () => settings.apiProfileId);
    mountMvuConnectionPicker(context, (id, model) => testConnection(profileApiSettings(id, model, settings.mvuThinking)),
        () => settings.mvuThinking, value => { settings.mvuThinking = value; context().saveSettingsDebounced(); });
    addThinkingSelect(root.querySelector('[data-api-thinking]'), settings.apiThinking, value => {
        settings.apiThinking = value;
        context().saveSettingsDebounced();
    });
    const renderApiSource = () => {
        const manual = settings.apiSource === 'manual';
        for (const row of root.querySelectorAll('[data-manual-api]')) row.hidden = !manual;
        for (const row of root.querySelectorAll('[data-profile-api]')) row.hidden = manual;
        refreshProfiles();
        const profile = savedConnectionProfiles(context()).find(item => item.id === settings.apiProfileId);
        root.querySelector('[data-setting="profileModelOverride"]').placeholder = profile?.model || '留空使用配置中的模型';
    };
    for (const input of root.querySelectorAll('[data-setting]')) {
        const key = input.dataset.setting;
        if (input.type === 'checkbox') input.checked = settings[key];
        else input.value = key === 'apiKey' ? apiKey : settings[key];

        input.addEventListener('input', () => {
            if (key === 'apiKey') {
                apiKey = input.value;
                saveApiKey();
                if (settings.rememberApiKey) context().saveSettingsDebounced();
                return;
            }
            settings[key] = input.type === 'checkbox' ? input.checked : input.value;
            if (key === 'apiProfileId') {
                settings.profileModelOverride = '';
                root.querySelector('[data-setting="profileModelOverride"]').value = '';
            }
            if (key === 'apiProfileId' || key === 'apiSource') renderApiSource();
            if (key === 'rememberApiKey') saveApiKey();
            if (['protectedTags', 'enableMvuFix', 'enableMvuReviveRemoved'].includes(key)) mvuCache.reset();
            paintStatus();
            context().saveSettingsDebounced();
        });
    }
    renderApiSource();

    const latest = async action => {
        const { chat } = context();
        try {
            for (let id = chat.length - 1; id >= 0; id--) {
                const message = messageAt(id);
                if (message) return await runAction(action, id, message);
            }
            throw new RepairError('no_reply', '这个聊天还没有 AI 回复可以处理。');
        } catch (error) {
            reportError(ACTION_LABELS[action], error);
        }
    };
    root.querySelector('[data-clean-latest]').addEventListener('click', () => void latest('local'));
    root.querySelector('[data-repair-latest]').addEventListener('click', () => void latest('llm'));
    root.querySelector('[data-rerun-variables]').addEventListener('click', () => void latest('variables'));

    const test = root.querySelector('[data-test-api]');
    const cancelTest = root.querySelector('[data-cancel-api-test]');
    const status = root.querySelector('[data-api-status]');
    test.addEventListener('click', async () => {
        const controller = new AbortController();
        test.disabled = true;
        cancelTest.hidden = false;
        cancelTest.onclick = () => controller.abort();
        status.textContent = '正在测试连接…';
        try {
            await testConnection(sideApiSettings(), globalThis.fetch, { signal: controller.signal });
            status.textContent = '连接成功，模型已返回文本。';
        } catch (error) {
            status.textContent = controller.signal.aborted ? '已取消测试。' : formatRepairError(error, apiKey.trim()).message;
            if (!controller.signal.aborted) reportError('测试连接', error);
        } finally {
            test.disabled = false;
            cancelTest.hidden = true;
            cancelTest.onclick = null;
        }
    });

    const sandboxPaths = root.querySelector('[data-sandbox-paths]');
    const sandboxStatus = root.querySelector('[data-sandbox-status]');
    root.querySelector('[data-load-paths]').addEventListener('click', () => {
        const { chat } = context();
        const paths = localConfig(chat.length - 1).mvuPaths ?? new Set();
        sandboxPaths.value = Array.from(paths).join('\n');
        sandboxStatus.textContent = paths.size ? '已载入 ' + paths.size + ' 条路径' : '当前聊天还没有可读取的 MVU 路径';
    });
    root.querySelector('[data-run-sandbox]').addEventListener('click', () => {
        try {
            const raw = root.querySelector('[data-sandbox-input]').value;
            const mvuPaths = sandboxPaths.value.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('/'));
            const config = { ...settings, ...auxiliaryModes(context(), document),
                formatProfile: activeProfile(), mvuPaths, hasMvuState: mvuPaths.length > 0 };
            const result = normalizeOutput(raw, config);
            root.querySelector('[data-sandbox-result]').value = result.normalized;
            const warnings = new Set([...result.warnings, ...validateOutput(raw, config)]);
            const view = root.querySelector('[data-sandbox-log]');
            renderDiagnostics(view, result.changes, [...warnings]);
            if (result.changed) renderComparison(view, raw, result.normalized);
        } catch (error) {
            reportError('沙盒清洗', error);
        }
    });
}

function initializeUi() {
    document.body.classList.toggle('son-disabled', !settings.enabled);
    mountMessageButtons();
    void mountSettings().catch(error => reportError('打开扩展设置', error));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initializeUi, { once: true });
else initializeUi();
