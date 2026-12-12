const INVISIBLE = /[\u200B-\u200D\uFEFF]/g;
const METADATA = new Set(['schema', 'display_data', 'delta_data', 'initialized_lorebooks', '$internal']);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const encode = key => key.replaceAll('~', '~0').replaceAll('/', '~1');
const decode = key => key.replaceAll('~1', '/').replaceAll('~0', '~');
const segments = path => path.slice(1).split('/');
const pointer = parts => '/' + parts.map(encode).join('/');

export function collectMvuPaths(tree, containers) {
    const paths = new Set();
    walkMvuTree(tree, paths, containers);
    return paths;
}

function walkMvuTree(tree, paths, containers) {
    const ancestors = new Set();
    function visit(node, prefix) {
        if (!node || typeof node !== 'object' || ancestors.has(node)) return;
        containers?.add(prefix);
        ancestors.add(node);
        for (const [key, value] of Object.entries(node)) {
            if (key === '$internal') continue;
            const path = prefix + '/' + encode(key);
            paths?.add(path);
            visit(value, path);
        }
        ancestors.delete(node);
    }
    visit(tree, '');
}

export function mvuTreeConstraints(tree, schema) {
    let containers;
    let extensible;
    return {
        mvuPaths: collectMvuPaths(tree),
        get mvuContainers() {
            if (!containers) {
                containers = new Set();
                walkMvuTree(tree, null, containers);
            }
            return containers;
        },
        get mvuExtensiblePaths() {
            return extensible ??= extensiblePaths(schema, tree);
        },
        mvuSchema: schema,
        hasMvuState: Boolean(tree),
    };
}

function snapshotFrom(value) {
    if (!isRecord(value)) return null;
    if (Object.hasOwn(value, 'stat_data')) {
        return isRecord(value.stat_data) && Object.keys(value.stat_data).some(key => key !== '$internal')
            ? { tree: value.stat_data, schema: value.schema } : null;
    }
    return Object.keys(value).length && !Object.keys(value).some(key => METADATA.has(key)) ? { tree: value } : null;
}

function helperSnapshot(helper, messageId) {
    try {
        const supplied = helper?.getVariables?.({ type: 'message', message_id: messageId });
        // Supported TavernHelper APIs are synchronous. Fall back to the stored snapshot
        // when this browser does not expose the helper or exposes an asynchronous shim.
        if (typeof supplied?.then === 'function') Promise.resolve(supplied).catch(() => {});
        else {
            return snapshotFrom(supplied);
        }
    } catch {
        // An uninitialized helper can throw before a chat has opened.
    }
    return null;
}

function rowSnapshot(row) {
    if (!row) return null;
    const swipe = row.swipe_id ?? 0;
    const saved = Array.isArray(row.variables) ? row.variables[swipe] : row.variables;
    const info = row.swipe_info?.[swipe];
    return snapshotFrom(saved) ?? snapshotFrom(info?.variables) ?? snapshotFrom(info?.extra?.variables)
        ?? snapshotFrom(row.extra?.variables) ?? snapshotFrom(row.stat_data) ?? snapshotFrom(row.extra?.stat_data);
}

function metadataSnapshot(context) {
    const metadata = context.chatMetadata ?? context.chat_metadata;
    return snapshotFrom(metadata?.variables) ?? snapshotFrom(metadata?.stat_data);
}

export function readMvuState(context, messageId = context.chat?.length - 1, helper = globalThis.TavernHelper) {
    const active = helperSnapshot(helper, messageId);
    if (active) return active.tree;
    const chat = context.chat ?? [];
    for (let i = Math.min(messageId, chat.length - 1); i >= 0; i--) {
        const snapshot = rowSnapshot(chat[i]);
        if (snapshot) return snapshot.tree;
    }
    return metadataSnapshot(context)?.tree ?? null;
}

function extensiblePaths(schema, tree) {
    const paths = new Set();
    function visit(node, value, prefix) {
        if (node?.type === 'array' && Array.isArray(value)) {
            value.forEach((child, index) => visit(node.elementType, child, prefix + '/' + index));
        }
        if (node?.type !== 'object' || !isRecord(value)) return;
        if (node.extensible === true) paths.add(prefix);
        for (const [key, child] of Object.entries(node.properties ?? {})) {
            if (key !== '$internal' && Object.hasOwn(value, key)) visit(child, value[key], prefix + '/' + encode(key));
        }
    }
    visit(schema, tree, '');
    return paths;
}

function atPath(tree, path) {
    let value = tree;
    for (const key of segments(path).map(decode)) {
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
        value = value[key];
    }
    return value;
}

export function removedMvuPaths(content) {
    const paths = [];
    for (const match of content.matchAll(PATCH_REGIONS)) {
        if (!match[2]) continue;
        try {
            const ops = JSON.parse(maskTrailingCommas(stripFence(match[3])));
            for (const op of Array.isArray(ops) ? ops : [ops]) {
                if (op?.op === 'remove' && typeof op.path === 'string' && /^\/.+/.test(op.path)) paths.push(op.path);
            }
        } catch {
            // Only a parseable, explicit remove is evidence for later revival.
        }
    }
    return paths;
}

export function createMvuContextCache(findRemovals, helper = () => globalThis.TavernHelper) {
    let active;
    let last;
    const fresh = () => ({ index: -1, snapshot: null, removed: new Map(), pending: new Map() });
    return {
        reset() { active = undefined; last = undefined; },
        read(context, messageId, fingerprint) {
            const chat = context.chat ?? [];
            const id = Number(messageId ?? chat.length - 1);
            const chatId = context.chatId ?? context.getCurrentChatId?.();
            const row = chat[id];
            const swipe = row?.swipe_id ?? 0;
            if (!active || active.chat !== chat || active.chatId !== chatId
                || chat.length < active.length || (active.index >= 0 && active.anchor !== chat[active.index])) {
                active = { ...fresh(), chat, chatId };
                last = undefined;
            }
            if (last?.id === id && last.row === row && last.swipe === swipe && last.fingerprint === fingerprint) return last.value;
            active.length = chat.length;
            const history = id - 1 < active.index ? fresh() : active;
            for (let i = history.index + 1; i < id; i++) {
                const entry = chat[i];
                const snapshot = rowSnapshot(entry);
                if (history.snapshot && entry && !entry.is_user && !entry.is_system && typeof entry.mes === 'string') {
                    for (const path of findRemovals(entry.mes)) {
                        const value = atPath(history.snapshot.tree, path);
                        if (isRecord(value)) history.pending.set(path, structuredClone(value));
                    }
                }
                if (!snapshot) continue;
                const { tree } = snapshot;
                for (const [path, value] of history.pending) {
                    if (atPath(tree, path) === undefined) history.removed.set(path, value);
                }
                history.pending.clear();
                for (const path of history.removed.keys()) {
                    if (atPath(tree, path) !== undefined) history.removed.delete(path);
                }
                history.snapshot = { tree, schema: snapshot.schema ?? history.snapshot?.schema };
            }
            history.index = id - 1;
            history.anchor = chat[history.index];
            const helperLive = helperSnapshot(helper(), id);
            const saved = rowSnapshot(row);
            const latest = helperLive ?? saved ?? history.snapshot ?? metadataSnapshot(context);
            const schema = latest?.schema ?? saved?.schema ?? history.snapshot?.schema;
            const value = mvuTreeConstraints(latest?.tree, schema);
            value.mvuRemovedSnapshots = new Map([...history.removed].filter(([key]) => !value.mvuPaths.has(key)));
            last = { id, row, swipe, fingerprint, value };
            return value;
        },
    };
}

export function createMvuRepairState(config) {
    const rules = config.mvuConstraints ?? config;
    let containers;
    let extensible;
    return {
        live: new Set(rules.mvuPaths ?? []),
        get containers() {
            if (containers === undefined) {
                const source = rules.mvuContainers;
                containers = source ? new Set(source) : null;
            }
            return containers;
        },
        schema: rules.mvuSchema,
        get extensible() {
            return extensible ??= new Set(rules.mvuExtensiblePaths ?? []);
        },
        removed: config.enableMvuReviveRemoved === false ? new Map() : new Map(rules.mvuRemovedSnapshots ?? config.mvuRemovedSnapshots ?? []),
    };
}

function registerAddedNode(state, path, value) {
    state.live.add(path);
    const containers = state.containers ? new Set() : undefined;
    for (const child of collectMvuPaths(value, containers)) state.live.add(path + child);
    if (state.containers) {
        for (const child of containers) state.containers.add(path + child);
    }
    state.candidates = null;
}

function parentOf(path) {
    return path.slice(0, path.lastIndexOf('/'));
}

function allowsAddPath(path, state) {
    const parent = parentOf(path);
    return Boolean(path && (state.containers ? state.containers.has(parent)
        : parent ? state.live.has(parent) : state.live.size || state.extensible.has('')));
}

function schemaAt(schema, path) {
    for (const key of path ? segments(path).map(decode) : []) {
        schema = schema?.type === 'array' ? schema.elementType
            : Object.hasOwn(schema?.properties ?? {}, key) ? schema.properties[key] : undefined;
    }
    return schema;
}

function addConflict(operation, path, state) {
    const parentPath = parentOf(path);
    const parent = schemaAt(state.schema, parentPath);
    const field = schemaAt(state.schema, path);
    if (['null', 'string', 'number', 'boolean'].includes(parent?.type)) return '父节点的 schema 不是容器';
    if (parent?.type === 'object' && parent.extensible === false && parent.recursiveExtensible !== true
        && !field && !state.live.has(path)) return '父节点的 schema 禁止新增此字段';
    const valueType = Array.isArray(operation.value) ? 'array' : operation.value === null ? 'null' : typeof operation.value;
    if (['array', 'object', 'null', 'string', 'number', 'boolean'].includes(field?.type)
        && field.type !== valueType) return '新增值的类型与 schema 不符';
    return '';
}

export function isSafeMvuPath(path) {
    return typeof path === 'string' && /^\/(?:[^~/\uFFFD\u200B-\u200D\uFEFF]|~[01])+(?:\/(?:[^~/\uFFFD\u200B-\u200D\uFEFF]|~[01])+)*$/.test(path)
        && !segments(path).map(decode).some(key => ['$internal', '__proto__', 'constructor', 'prototype'].includes(key));
}

function reviveNode(operation, state, explicitAdds) {
    if (!['replace', 'delta'].includes(operation.op)) return null;
    const target = cleanPointer(operation.path);
    for (let path = parentOf(target); path; path = parentOf(path)) {
        if (state.live.has(path) || !state.removed.has(path) || explicitAdds.has(path)) continue;
        const parent = parentOf(path);
        if (!parent || !state.live.has(parent)) continue;
        const snapshot = state.removed.get(path);
        if (atPath(snapshot, target.slice(path.length)) === undefined) continue;
        registerAddedNode(state, path, snapshot);
        return { op: 'add', path, value: snapshot };
    }
    return null;
}

function cleanPointer(path) {
    const trimmed = path.replace(INVISIBLE, '').trim();
    if (!trimmed) return '';
    return '/' + trimmed.split('/').map(part => part.trim()).filter(Boolean).join('/');
}

function resemblesDamagedKey(damaged, candidate) {
    if (damaged === candidate) return false;
    const a = Array.from(damaged);
    const b = Array.from(candidate);
    if (a.includes('\uFFFD')) {
        return a.length === b.length && a.every((letter, i) => letter === '\uFFFD' || letter === b[i]);
    }
    // Some outputs omit the damaged character entirely. Allow precisely one
    // missing character in one segment, with all other segments exact.
    return a.length >= 2 && b.length === a.length + 1
        && b.some((_, i) => b.slice(0, i).concat(b.slice(i + 1)).join('') === damaged);
}

function missingMiddle(source, candidate) {
    if (source.length < 2 || candidate.length <= source.length
        || source[0] !== candidate[0] || source.at(-1) !== candidate.at(-1)) return false;
    let index = 1;
    for (const part of candidate.slice(1, -1)) {
        if (index < source.length - 1 && part === source[index]) index++;
    }
    return index === source.length - 1;
}

function resolvePath(original, paths, candidates, changes, warnings, dropUnknown) {
    if (paths.has(original)) return { path: original, drop: false };
    const basics = cleanPointer(original);
    let next = basics;
    if (basics && paths.size && !paths.has(basics)) {
        const source = segments(basics).map(decode);
        const matches = candidates.filter(({ parts }) => {
            if (missingMiddle(source, parts)) return true;
            if (parts.length !== source.length) return false;
            const different = parts.flatMap((part, i) => part === source[i] ? [] : [i]);
            return different.length === 1 && resemblesDamagedKey(source[different[0]], parts[different[0]]);
        });
        if (matches.length === 1) next = matches[0].path;
        else if (matches.length > 1) {
            warnings.add('MVU 变量路径有歧义，保留「' + original + '」，候选为 ' + matches.map(x => '「' + x.path + '」').join('、') + '。');
            return { path: original, drop: false, unresolved: true };
        } else {
            const reason = candidates.some(({ parts }) => parts[0] === source[0])
                ? '该节点下没有这个字段' : '没有这个角色或顶层节点';
            warnings.add('MVU 变量路径不存在「' + original + '」：' + reason + '。');
            if (dropUnknown) changes.push('MVU｜移除未知路径操作「' + original + '」 → 跳过');
            return { path: original, drop: dropUnknown, unresolved: true };
        }
    }
    if (original !== next) changes.push('MVU｜路径「' + original + '」 → 「' + next + '」');
    return { path: next, drop: false };
}

function stripFence(text) {
    const match = /^(\s*)(`{3,}|~{3,})[ \t]*(?:[\w-]+)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*(`{3,}|~{3,})[ \t]*(\s*)$/.exec(text);
    if (!match || match[2][0] !== match[4][0] || match[4].length < match[2].length) return text;
    // A second fenced block means the first fence does not enclose the payload.
    if (new RegExp('^ *' + match[2] + match[2][0] + '*[ \\t]*\\r?$', 'm').test(match[3])) return text;
    return match[1] + match[3] + match[5];
}

function applyEdits(text, edits) {
    let result = text;
    for (const { start, end, replacement } of edits.sort((a, b) => b.start - a.start)) {
        result = result.slice(0, start) + replacement + result.slice(end);
    }
    return result;
}

function endOfValue(tokens, index) {
    if (!['{', '['].includes(tokens[index][0])) return index + 1;
    let depth = 0;
    do {
        const symbol = tokens[index++][0];
        if (symbol === '[' || symbol === '{') depth++;
        if (symbol === ']' || symbol === '}') depth--;
    } while (depth > 0);
    return index;
}

function looksLikeOperation(value) {
    return isRecord(value) && ['op', 'path', 'from', 'to'].some(key => Object.hasOwn(value, key));
}

function operationProblem(value) {
    if (!isRecord(value)) return '操作必须是对象';
    if (typeof value.op !== 'string' || !value.op.trim()) return '缺少有效的 op';
    const move = value.op === 'move';
    if (typeof value.path !== 'string' && !(move && typeof value.to === 'string')) return '缺少有效的 path';
    if ((move || value.op === 'copy') && typeof value.from !== 'string') return '缺少有效的 from';
    if (['replace', 'delta', 'add', 'insert', 'test'].includes(value.op) && !Object.hasOwn(value, 'value')) {
        return '缺少要写入的 value';
    }
    return '';
}

function maskTrailingCommas(text, onComma) {
    return text.replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g, (match, offset) => {
        if (match !== ',') return match;
        onComma?.(offset);
        return ' ';
    });
}

// Decode JSON solely to validate structure. All edits are made to source ranges,
// including for large numbers, nested values and strings with unusual escapes.
function repairPatch(input, resolve, changes, warnings, state, explicit = false) {
    let text = stripFence(input);
    const unfenced = text !== input;
    let trailing = [];
    let syntax = maskTrailingCommas(text, offset => trailing.push(offset));
    let parsed;
    try {
        parsed = JSON.parse(syntax);
    } catch {
        return null;
    }
    const single = isRecord(parsed) && (explicit || looksLikeOperation(parsed));
    if (!single && !(Array.isArray(parsed) && (explicit || !parsed.length || parsed.some(looksLikeOperation)))) return null;
    if (unfenced) changes.push('MVU｜外层代码围栏 → 可读取的 JSON Patch');
    if (trailing.length) changes.push('MVU｜清理末尾多余逗号（' + trailing.length + ' 处）');
    if (single) {
        text = '[' + text + ']';
        syntax = '[' + syntax + ']';
        trailing = trailing.map(offset => offset + 1);
        parsed = [parsed];
        changes.push('MVU｜单条 JSON Patch 对象 → 操作数组');
    }
    const tokens = Array.from(syntax.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g));
    const explicitAdds = new Set(parsed.filter(item => ['add', 'insert'].includes(item?.op) && typeof item.path === 'string')
        .map(item => cleanPointer(item.path)));
    const surviving = [];
    let cursor = tokens[0].index + 1;
    let index = 1;
    for (const [operationIndex, operation] of parsed.entries()) {
        const opening = index;
        const end = endOfValue(tokens, index);
        const next = tokens[end];
        const start = cursor;
        const first = tokens[index];
        const last = tokens[end - 1];
        const raw = text.slice(first.index, last.index + last[0].length);
        cursor = next.index + (next[0] === ',' ? 1 : 0);
        index = end + (next[0] === ',' ? 1 : 0);

        const problem = operationProblem(operation);
        if (problem) {
            changes.push('MVU｜隔离第 ' + (operationIndex + 1) + ' 条指令（' + problem + '）\n' + raw + '\n→ 已从本批次移除');
            warnings.add('MVU 第 ' + (operationIndex + 1) + ' 条指令' + problem + '，已隔离。');
            continue;
        }
        const add = reviveNode(operation, state, explicitAdds);
        if (add) {
            surviving.push(JSON.stringify(add));
            changes.push('MVU｜已根据离场前快照自动补建 ' + add.path);
        }
        let acceptedAdd;
        if (['add', 'insert'].includes(operation.op)) {
            const exactPath = operation.path;
            const parent = parentOf(exactPath);
            const addPath = state.live.has(exactPath) ? exactPath : cleanPointer(exactPath);
            const newChild = operation.op === 'add' ? allowsAddPath(addPath, state)
                : state.extensible.has(parent) && (!parent || state.live.has(parent));
            if (isSafeMvuPath(addPath) && (newChild || (operation.op === 'add' && state.live.has(parentOf(addPath))))) {
                const conflict = addConflict(operation, addPath, state);
                if (conflict) {
                    changes.push('MVU｜隔离第 ' + (operationIndex + 1) + ' 条指令（' + conflict + '）\n' + raw + '\n→ 已从本批次移除');
                    warnings.add('MVU 第 ' + (operationIndex + 1) + ' 条指令「' + addPath + '」' + conflict + '，已隔离。');
                    continue;
                }
                if (newChild) {
                    acceptedAdd = addPath;
                    registerAddedNode(state, addPath, operation.value);
                }
            } else {
                const oldPath = cleanPointer(exactPath);
                if (oldPath && state.removed.has(oldPath) && (!parentOf(oldPath) || state.live.has(parentOf(oldPath)))) {
                    registerAddedNode(state, oldPath, operation.value);
                }
            }
        }
        const edits = trailing.filter(offset => start <= offset && offset < next.index)
            .map(offset => ({ start: offset - start, end: offset - start + 1, replacement: '' }));
        const fields = new Map();
        // Field ranges belong to the top-level operation object, not its value.
        for (let field = opening + 1; field < end - 1;) {
            const key = JSON.parse(tokens[field][0]);
            const valueAt = field + 2;
            fields.set(key, tokens[valueAt]);
            field = endOfValue(tokens, valueAt) + 1;
        }
        let drop = false;
        const pathKeys = operation.op === 'move' ? ['path', 'to', 'from']
            : operation.op === 'copy' ? ['path', 'from'] : ['path'];
        for (const field of pathKeys) {
            const token = fields.get(field);
            if (!token || !token[0].startsWith('"')) continue;
            const original = JSON.parse(token[0]);
            const result = field === 'path' && acceptedAdd ? { path: acceptedAdd, drop: false } : resolve(original);
            drop ||= result.drop;
            if (result.path !== original) {
                if (acceptedAdd) changes.push('MVU｜路径「' + original + '」 → 「' + result.path + '」');
                edits.push({ start: token.index - start, end: token.index + token[0].length - start, replacement: JSON.stringify(result.path) });
            }
        }
        if (drop) changes.push('MVU｜不存在的路径所在指令\n' + raw + '\n→ 已从本批次移除');
        else surviving.push(applyEdits(text.slice(start, next.index), edits));
    }
    if (tokens.length === 2) return applyEdits(text, trailing.map(start => ({ start, end: start + 1, replacement: '' })));
    return text.slice(0, tokens[0].index + 1) + surviving.join(',') + text.slice(tokens.at(-1).index);
}

function readQuoted(literal) {
    if (literal[0] === '"') {
        try { return JSON.parse(literal); } catch { return null; }
    }
    return literal.slice(1, -1).replace(/\\(?:u([a-f0-9]{4})|x([a-f0-9]{2})|(['"\\/]))/gi,
        (_, unicode, hex, character) => character ?? String.fromCharCode(parseInt(unicode ?? hex, 16)));
}

function legacyParts(path) {
    const fields = /(?:^|\.)([^.\[\]]+)|\[(\d+|"[^"\\]*"|'[^'\\]*')\]/gy;
    const parts = [];
    for (let match; (match = fields.exec(path));) {
        parts.push(match[1] ?? match[2].replace(/^['"]|['"]$/g, ''));
        if (fields.lastIndex === path.length) return parts;
    }
    return null;
}

function legacyLiteral(parts) {
    if (parts.every(part => part.length > 0 && !/[.\[\]"'\\\s]/.test(part))) return JSON.stringify(parts.join('.'));
    // MVU's legacy argument parser does not reliably unescape exotic keys.
    return null;
}

function repairLegacy(text, resolve, changes, warnings) {
    const markers = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|_\.(?:set|assign)\(/g;
    const values = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|[()]/g;
    const argument = /\s*("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')\s*,/y;
    const edits = [];
    for (let m; (m = markers.exec(text));) {
        if (!m[0].startsWith('_.')) continue;
        const argsAt = markers.lastIndex;
        argument.lastIndex = argsAt;
        const first = argument.exec(text);
        if (!first) continue;
        let depth = 1;
        values.lastIndex = argument.lastIndex;
        for (let token; depth && (token = values.exec(text));) {
            if (token[0] === '(') depth++;
            if (token[0] === ')') depth--;
        }
        if (depth || text[values.lastIndex] !== ';') continue;
        markers.lastIndex = values.lastIndex + 1;

        const literal = first[1];
        const raw = readQuoted(literal);
        if (!raw) continue;
        const cleaned = raw.replace(INVISIBLE, '').trim();
        const parts = cleaned.includes('/') && !/[\[\]]/.test(cleaned) ? null : legacyParts(cleaned);
        if (!parts && !cleaned.includes('/')) continue;
        const lookup = parts ? pointer(parts) : cleaned;
        const result = resolve(lookup);
        if (result.drop) {
            edits.push({ start: m.index, end: markers.lastIndex, replacement: '' });
        } else if (result.path && (result.path !== lookup || cleaned !== raw || !parts) && !result.unresolved) {
            const next = legacyLiteral(segments(cleanPointer(result.path)).map(decode));
            const start = argsAt + first[0].indexOf(literal);
            if (!next) warnings.add('MVU 旧式指令无法安全表示路径「' + result.path + '」，已保留原文。');
            else {
                edits.push({ start, end: start + literal.length, replacement: next });
                if (result.path === lookup) changes.push('MVU｜旧式路径「' + raw + '」 → ' + next);
            }
        }
    }
    return applyEdits(text, edits);
}

// Skip examples and comments. A closing-tag spelling inside a JSON string is data.
const PATCH_REGIONS = /<!--[\s\S]*?(?:-->|$)|<\s*(analyze|analysis|think|thinking|reasoning|think_nya)\b[^>]*>(?:[\s\S]*?<\/\s*\1\s*>|[\s\S]*$)|(<\s*json_?patch\s*>)((?:"(?:\\[\s\S]|[^"\\])*"|[^"<]|<(?!\/\s*json_?patch\s*>))*)(<\/\s*json_?patch\s*>)|<\s*json_?patch\s*>[\s\S]*$/gi;

export function readMvuPatchArray(content) {
    const text = content.trim();
    const match = text.matchAll(PATCH_REGIONS).next().value;
    if (!match?.[2] || match[0] !== text) return null;
    try {
        const value = JSON.parse(stripFence(match[3]));
        return Array.isArray(value) ? value : null;
    } catch {
        return null;
    }
}

export function fixMvuBlock(content, config = {}) {
    const changes = [];
    const warnings = new Set();
    if (config.enableMvuFix === false) return { content, changes, warnings: [] };
    const state = config.mvuRepairState ?? createMvuRepairState(config);
    const resolve = path => {
        const candidates = state.live.has(path) ? [] : (state.candidates ??= Array.from(state.live,
            item => ({ path: item, parts: segments(item).map(decode) })));
        return resolvePath(path, state.live, candidates, changes, warnings, config.dropUnknownMvuPaths === true);
    };
    const text = stripFence(content);
    const barePatch = /^\s*[\[{]/.test(text) ? repairPatch(text, resolve, changes, warnings, state) : null;
    if (barePatch !== null) {
        if (text !== content) changes.push('MVU｜外层代码围栏 → 变量更新文本');
        changes.push('MVU｜裸 JSON Patch → <JSONPatch> 块');
        return { content: '<JSONPatch>' + barePatch + '</JSONPatch>', changes, warnings: [...warnings] };
    }

    let result = '';
    let cursor = 0;
    for (const match of text.matchAll(PATCH_REGIONS)) {
        result += repairLegacy(text.slice(cursor, match.index), resolve, changes, warnings);
        const patch = match[2] ? repairPatch(match[3], resolve, changes, warnings, state, true) : null;
        result += patch === null ? match[0] : match[2] + patch + match[4];
        cursor = match.index + match[0].length;
    }
    result += repairLegacy(text.slice(cursor), resolve, changes, warnings);
    if (text !== content) changes.push('MVU｜外层代码围栏 → 变量更新文本');
    return { content: result, changes, warnings: [...warnings] };
}
