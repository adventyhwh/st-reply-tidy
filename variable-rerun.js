import { containsReplyBoundary, inspectOutput, isUpdateBlock } from './normalizer.js';
import { fixMvuBlock, isSafeMvuPath, mvuTreeConstraints, readMvuPatchArray } from './mvu-fixer.js';
import { RepairError, requestVariablePatch } from './llm-repair.js';

const MVU_KEYS = ['stat_data', 'schema', 'initialized_lorebooks', 'display_data', 'delta_data'];
const messageScope = id => ({ type: 'message', message_id: Number(id) });
const chatScope = { type: 'chat' };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const mvuError = message => new RepairError('variables', message);

function schemaSummary(schema) {
    if (!object(schema)) return null;
    return {
        ...(typeof schema.type === 'string' ? { type: schema.type } : {}),
        ...Object.fromEntries(['required', 'extensible', 'recursiveExtensible'].filter(key => typeof schema[key] === 'boolean')
            .map(key => [key, schema[key]])),
        ...(object(schema.properties) ? { properties: Object.fromEntries(Object.entries(schema.properties)
            .map(([name, node]) => [name, schemaSummary(node)])) } : {}),
        ...(object(schema.elementType) ? { elementType: schemaSummary(schema.elementType) } : {}),
    };
}

function variableBlocks(raw, config) {
    const inspected = inspectOutput(raw, config);
    return {
        offset: raw.indexOf(inspected.text),
        games: inspected.blocks.filter(block => block.kind === 'game'),
        updates: inspected.blocks.filter(isUpdateBlock),
        blocks: inspected.blocks,
    };
}

function sourceBlocks(raw, config) {
    const result = variableBlocks(raw, config);
    if (result.updates.some(block => !block.complete || containsReplyBoundary(block.content))) {
        throw mvuError('原文的变量更新块未闭合或混入其他回复标签，无法安全确认替换边界。');
    }
    return result;
}

function supportedOperation(op) {
    return object(op) && ['add', 'insert', 'replace', 'delta', 'remove', 'move'].includes(op.op)
        && isSafeMvuPath(op.path ?? (op.op === 'move' ? op.to : undefined))
        && (op.op !== 'move' || isSafeMvuPath(op.from));
}

export function spliceVariablePatch(raw, candidate, config = {}) {
    const result = sourceBlocks(raw, config);
    const patch = variableBlocks(candidate, config);
    if (patch.blocks.length !== 1 || patch.updates.length !== 1 || !patch.updates[0].complete) {
        throw mvuError('副 API 必须返回且只返回一个完整的变量补丁块。');
    }
    const fixed = fixMvuBlock(patch.updates[0].content, { ...config, enableMvuFix: true, dropUnknownMvuPaths: true });
    const ops = readMvuPatchArray(fixed.content);
    if (!ops || ops.some(op => !supportedOperation(op))) {
        throw mvuError('副 API 返回的补丁包含无法安全执行的内容或路径。');
    }
    if (!ops.length) {
        return { normalized: raw, changed: false, changes: [], warnings: [...fixed.warnings, '副 API 没有给出可写入的变量操作。'] };
    }
    const update = '<UpdateVariable>' + fixed.content + '</UpdateVariable>';
    let normalized = '';
    if (result.updates.length) {
        let pos = 0;
        for (const [i, block] of result.updates.entries()) {
            normalized += raw.slice(pos, result.offset + block.start) + (i === 0 ? update : '');
            pos = result.offset + block.end;
        }
        normalized += raw.slice(pos);
    } else {
        const game = result.games.at(-1);
        if (!game?.complete) throw mvuError('追加更新补丁前，需要先闭合本轮的 <game> 正文。');
        const pos = result.offset + game.end;
        const right = /^[ \t]*(?:\r?\n|$)/.test(raw.slice(pos)) ? '' : '\n\n';
        normalized = raw.slice(0, pos) + '\n\n' + update + right + raw.slice(pos);
    }
    return {
        normalized,
        update,
        changed: normalized !== raw,
        changes: ['MVU｜' + (result.updates.length ? '替换本轮变量补丁' : '追加本轮变量补丁'), ...fixed.changes],
        warnings: fixed.warnings,
    };
}

export async function rerunVariablePatch(raw, base, settings, config = {}, fetchImpl = globalThis.fetch, controls = {}) {
    const { games, updates } = sourceBlocks(raw, config);
    const game = games.map(block => block.content).join('\n\n');
    if (!game.trim()) throw mvuError('这条回复没有可以补跑的 <game> 正文。');
    if (!updates.length && !games.at(-1)?.complete) {
        throw mvuError('追加更新补丁前，需要先闭合本轮的 <game> 正文。');
    }
    const variables = base?.stat_data;
    if (!object(variables)) throw mvuError('没有找到本轮开始前的 MVU 变量表。');
    const clean = JSON.parse(JSON.stringify(variables, (key, value) => key === '$internal' ? undefined : value));
    const response = await requestVariablePatch({
        stat_data: clean, schema: schemaSummary(base.schema), game,
    }, settings, fetchImpl, controls);
    const rules = mvuTreeConstraints(variables, base.schema);
    rules.mvuRemovedSnapshots = config.mvuConstraints?.mvuRemovedSnapshots ?? config.mvuRemovedSnapshots;
    return spliceVariablePatch(raw, response, { ...config, mvuConstraints: rules });
}

function mvuFields(data) {
    return Object.fromEntries(MVU_KEYS.filter(key => Object.hasOwn(data ?? {}, key))
        .map(key => [key, structuredClone(data[key])]));
}

function previousSnapshot(id, mvu) {
    for (let i = Number(id) - 1; i >= 0; i--) {
        const previous = mvu.getMvuData(messageScope(i));
        if (object(previous?.stat_data)) return mvuFields(previous);
    }
    throw mvuError('找不到上一轮的 MVU 快照，无法安全重算本轮。');
}

function requireMvu(mvu, parse = false) {
    if (typeof mvu?.getMvuData !== 'function' || typeof mvu?.replaceMvuData !== 'function'
        || (parse && typeof mvu?.parseMessage !== 'function')) {
        throw mvuError('当前角色没有可用的 MVU 接口。');
    }
}

function isLatest(st, id) {
    return Number(id) === st.chat.findLastIndex(r => r && !r.is_user && !r.is_system);
}

function scopes(mvu, id, mirrorChat) {
    return {
        message: mvuFields(mvu.getMvuData(messageScope(id))),
        ...(mirrorChat ? { chat: mvuFields(mvu.getMvuData(chatScope)) } : {}),
    };
}

function stableTarget(st, id) {
    const chatId = st.getCurrentChatId?.() ?? st.chatId;
    const target = st.chat[Number(id)];
    const swipe = target?.swipe_id ?? 0;
    return () => chatId === (st.getCurrentChatId?.() ?? st.chatId)
        && st.chat[Number(id)] === target && (target?.swipe_id ?? 0) === swipe;
}

function transition(mvu, id, before, after, stable) {
    const ensureTarget = () => {
        if (!stable()) throw new RepairError('stale', 'MVU 写入前聊天或候选回复已切换。');
    };
    const write = async wanted => {
        const put = async (scope, fields) => {
            ensureTarget();
            const data = { ...mvu.getMvuData(scope) };
            for (const key of MVU_KEYS) delete data[key];
            await mvu.replaceMvuData({ ...data, ...structuredClone(fields) }, scope);
        };
        await put(messageScope(id), wanted.message);
        if (wanted.chat) await put(chatScope, wanted.chat);
    };
    return {
        before, after,
        apply: async () => {
            ensureTarget();
            if (!same(before, scopes(mvu, id, Boolean(before.chat)))) {
                throw new RepairError('stale', '等待期间这条回复的 MVU 变量已变化。');
            }
            try {
                await write(after);
            } catch (error) {
                if (!stable()) throw error;
                try { await write(before); }
                catch (rollback) { throw mvuError('MVU 写入及回退都失败：' + error.message + ' / ' + rollback.message); }
                throw error;
            }
        },
        rollback: () => write(before),
    };
}

export function prepareVariableRerun(st, id, mvu = globalThis.Mvu) {
    requireMvu(mvu, true);
    const base = previousSnapshot(id, mvu);
    const stable = stableTarget(st, id);
    const live = scopes(mvu, id, isLatest(st, id));
    const mirror = object(live.chat?.stat_data) && same(live.chat.stat_data, live.message.stat_data ?? base.stat_data);
    const before = mirror ? live : { message: live.message };
    return {
        base,
        async calculate(update) {
            if (!stable() || !same(base, previousSnapshot(id, mvu)) || !same(before, scopes(mvu, id, mirror))) {
                throw new RepairError('stale', '等待期间本轮使用的变量快照已变化。');
            }
            const output = await mvu.parseMessage(update, structuredClone(base));
            const parsed = mvuFields(output ?? base);
            if (!object(parsed.stat_data)) throw mvuError('MVU 未返回可用的本轮变量。');
            if (!stable() || !same(base, previousSnapshot(id, mvu))) {
                throw new RepairError('stale', 'MVU 处理期间上一轮变量已变化。');
            }
            return transition(mvu, id, before, { message: parsed, ...(mirror ? { chat: parsed } : {}) }, stable);
        },
    };
}

export function restoreVariableRerun(st, id, saved, mvu = globalThis.Mvu) {
    requireMvu(mvu);
    const mirror = Boolean(saved.chat) && isLatest(st, id);
    return transition(mvu, id, scopes(mvu, id, mirror), { message: saved.message, ...(mirror ? { chat: saved.chat } : {}) },
        stableTarget(st, id));
}
