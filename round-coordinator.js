const coordinatorKey = Symbol.for('st-output-normalizer.rounds');

export function messageRound(context, id) {
    const index = Number(id);
    const row = context.chat?.[index];
    if (!Number.isInteger(index) || index < 0 || !row || row.is_user || row.is_system) return null;
    const chatId = context.getCurrentChatId?.() ?? context.chatId ?? '';
    const swipeId = Number.isInteger(row.swipe_id) ? row.swipe_id : 0;
    return { chatId: String(chatId), messageId: index, swipeId, row, key: JSON.stringify([String(chatId), index, swipeId]) };
}

export function sameRound(context, target) {
    const current = messageRound(context, target.messageId);
    return current?.key === target.key && current.row === target.row;
}

export function createRoundCoordinator(now = Date.now) {
    const entries = new Map();
    const silent = new Map();
    const entryKey = (lane, key) => `${lane}/${key}`;
    return {
        acquire(lane, target, cooldown = 4000) {
            const key = entryKey(lane, target.key);
            const point = now();
            for (const [id, old] of entries) if (!old.active && old.until <= point) entries.delete(id);
            if (entries.has(key)) return null;
            let resolve;
            const done = new Promise(release => { resolve = release; });
            const entry = { active: true, until: 0, done, target };
            entries.set(key, entry);
            return () => {
                if (!entry.active) return;
                entry.active = false;
                entry.until = now() + cooldown;
                resolve();
            };
        },
        busy(lane, target) { return Boolean(entries.get(entryKey(lane, target.key))?.active); },
        activeTarget(lane, chatId) {
            for (const [key, entry] of entries) {
                if (entry.active && key.startsWith(`${lane}/`) && entry.target.chatId === String(chatId)) return entry.target;
            }
            return null;
        },
        settled(lane, target) { return entries.get(entryKey(lane, target.key))?.done ?? Promise.resolve(); },
        isSilent(target) { return silent.has(target.key); },
        refreshing(target, update) {
            silent.set(target.key, (silent.get(target.key) ?? 0) + 1);
            const release = () => {
                const remaining = (silent.get(target.key) ?? 1) - 1;
                if (remaining) silent.set(target.key, remaining);
                else silent.delete(target.key);
            };
            try {
                const result = update();
                if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release);
                release();
                return result;
            } catch (error) {
                release();
                throw error;
            }
        },
    };
}

export function getRoundCoordinator(host = globalThis) {
    return host[coordinatorKey] ??= createRoundCoordinator();
}

export function auxiliaryModes(context, root) {
    const ext = context.extensionSettings ?? {};
    const mvu = ext.mvu_settings ?? {};
    const override = root?.querySelector?.('.mvu-character-override__fieldset select:has(option[value="额外模型解析"])')?.value;
    const mvuMode = ['随AI输出', '额外模型解析'].includes(override) ? override : mvu.更新方式;
    const table = context.powerUserSettings?.muyoo_dataTable ?? ext.muyoo_dataTable;
    const sheets = context.chatMetadata?.sheets ?? context.chat_metadata?.sheets;
    const enabled = !ext.disabledExtensions?.some(name => name === 'third-party/st-memory-enhancement' || name === 'st-memory-enhancement')
        && table?.isExtensionAble !== false && table?.isAiWriteTable !== false;
    const tableIndependent = enabled && table?.step_by_step === true;
    const hasTableState = enabled && (Array.isArray(sheets)
        ? sheets.some(sheet => sheet?.enable && sheet.sendToContext !== false)
        : Boolean(table));
    return {
        mvuExternal: mvuMode === '额外模型解析',
        hasTableState,
        tableIndependent,
        tableExternal: tableIndependent && table.step_by_step_use_main_api === false,
    };
}

export function externalBlock(name, config) {
    const tag = String(name).toLowerCase();
    return Boolean((config.mvuExternal && (['updatevariable', 'update'].includes(tag) || config.formatProfile?.mvu?.some(([id]) => id === tag)))
        || (config.tableIndependent && tag === 'tableedit'));
}
