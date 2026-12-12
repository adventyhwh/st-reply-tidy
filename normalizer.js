import { createMvuRepairState, fixMvuBlock } from './mvu-fixer.js';
import { externalBlock } from './round-coordinator.js';
import { cleanFormatProfile, profileGap } from './format-profile.js';

export const DEFAULT_PROTECTED_TAGS = Object.freeze([
    'UpdateVariable', 'update', 'tableEdit', 'StatusPlaceHolderImpl', 'status',
]);

export const PANEL_TAGS = Object.freeze(['options', 'summary', 'comment']);
export const MVU_THOUGHT_WARNING = '原生 <think> 内含 MVU 指令或示例，改名可能让 MVU 执行这些内容，已保留原文。';
export const MISSING_MVU_WARNING = '本轮未包含变量更新，可点「补跑本轮变量」补录。';
export const MISSING_TABLE_WARNING = '本轮缺少填表指令块 <tableEdit>，请检查表格。';
export const isUpdateBlock = block => block.tag === 'updatevariable' || block.tag === 'update';

export function missingUpdateWarnings(text, blocks, config) {
    const missing = [];
    if (!text.trim()) return missing;
    if (config.hasMvuState && !config.mvuExternal && !blocks.some(block =>
        isUpdateBlock(block) || config.formatProfile?.mvu?.some(([tag]) => tag === block.tag))) {
        missing.push(MISSING_MVU_WARNING);
    }
    if (config.hasTableState && !config.tableIndependent && !blocks.some(block => block.tag === 'tableedit')) {
        missing.push(MISSING_TABLE_WARNING);
    }
    return missing;
}

export function updateAlert(warnings) {
    const mvu = warnings.includes(MISSING_MVU_WARNING);
    const table = warnings.includes(MISSING_TABLE_WARNING);
    if (mvu && table) return '本轮缺少 MVU 变量更新和填表指令';
    if (mvu) return '本轮缺少 MVU 变量更新';
    return table ? '本轮缺少填表指令' : '';
}

export const isMissingUpdate = warning => warning === MISSING_MVU_WARNING || warning === MISSING_TABLE_WARNING;
const THINK_ALIASES = new Set(['think_nya', 'report_nya~', 'report_nya', 'think']);
const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
    'param', 'source', 'track', 'wbr',
]);
const SENTINEL = '<!--</think>-->';
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g;
const MVU_DIRECTIVE = /<\s*json_?patch\b|_\.(?:set|insert|assign|remove|unset|delete|add)\(/i;
const LAYOUT_ONLY = /^[ \t\r\n]*$/;
const LINE_END = /(?:\r\n|\r|\n)$/;

function regularKind(name) {
    if (THINK_ALIASES.has(name)) return 'think_nya';
    if (name === 'game' || PANEL_TAGS.includes(name)) return name;
    return null;
}

function protectedNames(config) {
    const custom = Array.isArray(config?.protectedTags)
        ? config.protectedTags : String(config?.protectedTags ?? '').split(',');
    return new Set([...DEFAULT_PROTECTED_TAGS, ...custom, ...(config?.formatProfile?.order ?? [])]
        .map(name => String(name).trim().toLowerCase())
        .filter(name => /^[a-z_][\w:.~-]*$/.test(name) && !regularKind(name) && name !== 'details'));
}

function fenceAt(text, start, run, previous) {
    const lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
    if (run.length < 3) return null;
    const afterBlock = previous?.key && !previous.closing && !previous.selfClosing
        && previous.end >= lineStart && /^[ \t]*$/.test(text.slice(previous.end, start));
    if (!afterBlock && !/^ {0,3}$/.test(text.slice(lineStart, start))) return null;
    const lineEnd = text.indexOf('\n', start + run.length);
    const info = text.slice(start + run.length, lineEnd === -1 ? undefined : lineEnd).trim();
    if (run[0] === '`' && info.includes('`')) return null;

    const closingTail = afterBlock ? '(?=</[a-z_]|\\r?$)' : '\\r?$';
    const closer = new RegExp(`^ {0,3}${run[0]}{${run.length},}[ \\t]*${closingTail}`, 'gim');
    closer.lastIndex = lineEnd === -1 ? text.length : lineEnd + 1;
    const closing = lineEnd === -1 ? null : closer.exec(text);
    return { info, contentStart: lineEnd + 1, closing, end: closing ? closer.lastIndex : text.length };
}

// Clean the lexical representation of tag syntax. Every token still carries its
// original slice so nested markup, prose and opaque payloads can pass through.
function scanTags(text, fences, inlineCode) {
    const tokens = [];
    const starts = /<!--(?:(?!<!--)[\s\S])*?-->|<!--|<!\[CDATA\[[\s\S]*?\]\]>|<!\[CDATA\[|[<＜"']|`+|~{3,}/g;
    const tag = /[<＜][\s\u200B-\u200D]*(\/[\s\u200B-\u200D]*)?([a-z_][\w:.~\u200B-\u200D\uFEFF-]*)(?=[\s\/>＞])((?:[^"'＜<>＞]|"[^"]*"|'[^']*')*)[>＞]/iy;
    const quoted = /"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'/y;
    let mvuValues = false;

    for (let found; (found = starts.exec(text));) {
        const { index: start, 0: marker } = found;
        if (marker === '"' || marker === "'") {
            if (mvuValues) {
                quoted.lastIndex = start;
                if (quoted.exec(text)) starts.lastIndex = quoted.lastIndex;
            }
            continue;
        }
        if (marker.startsWith('<!--') || marker.startsWith('<![')) {
            if (marker === '<!--' || marker === '<![CDATA[') {
                tokens.push({ start, unterminated: true });
            } else if (/^<!--\s*<\/think>\s*-->$/i.test(marker)) {
                tokens.push({ start, end: starts.lastIndex, raw: marker, sentinel: true });
            }
            continue;
        }

        if (marker[0] === '`' || marker[0] === '~') {
            const fence = fenceAt(text, start, marker, tokens.at(-1));
            if (fence?.closing) {
                fences?.push([start, fence.end]);
                starts.lastIndex = fence.end;
            } else if (fence) {
                tokens.push({ start, unterminated: true });
            } else if (marker[0] === '`') {
                let preceding = start;
                while (preceding > 0 && text[preceding - 1] === '\\') preceding--;
                if ((start - preceding) % 2) continue;
                const ticks = /`+/g;
                ticks.lastIndex = starts.lastIndex;
                for (let run; (run = ticks.exec(text));) {
                    if (run[0].length !== marker.length) continue;
                    inlineCode?.push([start, ticks.lastIndex]);
                    starts.lastIndex = ticks.lastIndex;
                    break;
                }
            }
            continue;
        }

        tag.lastIndex = start;
        const match = tag.exec(text);
        if (!match) continue;
        const [raw, slash, decoratedName, tail] = match;
        const name = decoratedName.replace(ZERO_WIDTH, '');
        const key = name.toLowerCase();
        const closing = Boolean(slash);
        const selfClosing = !closing && /\/[\s\u200B-\u200D]*$/.test(tail);
        const middle = selfClosing ? tail.replace(/\/[\s\u200B-\u200D]*$/, '/')
            : /^[\s\u200B-\u200D]*$/.test(tail) ? '' : tail;
        const clean = `<${closing ? '/' : ''}${name}${middle}>`;
        tokens.push({ start, end: tag.lastIndex, name, key, closing, selfClosing, clean, raw });
        if (key === 'jsonpatch' || key === 'json_patch') mvuValues = !closing && !selfClosing;
        if (key === 'updatevariable' || key === 'update') {
            mvuValues = !closing && !selfClosing && /^\s*(?:[\[{]|_\.(?:set|assign)\()/.test(text.slice(tag.lastIndex));
        }
        starts.lastIndex = tag.lastIndex;
    }
    return tokens;
}

export function containsReplyBoundary(text) {
    return scanTags(text).some(token => regularKind(token.key) || isUpdateBlock({ tag: token.key }));
}

function stripOuterFence(text, protectedTags) {
    const opener = /^[ \t\r\n]*(`{3,}|~{3,})/.exec(text);
    if (!opener) return text;
    const run = opener[1];
    const fence = fenceAt(text, opener[0].length - run.length, run);
    if (!fence?.closing || !/^(?:xml|html)?$/i.test(fence.info) || !LAYOUT_ONLY.test(text.slice(fence.end))) return text;
    const body = text.slice(fence.contentStart, fence.closing.index);
    const first = scanTags(body)[0];
    if (!first || first.closing || !LAYOUT_ONLY.test(body.slice(0, first.start))) return text;
    return regularKind(first.key) || protectedTags.has(first.key) ? body : text;
}

function outsideBody(text) {
    return text.replace(/^(?:[ \t]*(?:\r\n|\r|\n))+|(?:(?:\r\n|\r|\n)[ \t]*)+$/g, '');
}

function framedBody(text) {
    return text.replace(/^(?:\r\n|\r|\n)/, '').replace(LINE_END, '');
}

function closingIndex(tokens, openingIndex, matches) {
    let depth = 0;
    let lastClose = -1;
    for (let i = openingIndex + 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (!matches(token)) continue;
        if (token.closing) {
            if (depth === 0) return i;
            lastClose = i;
            depth--;
        } else if (!token.selfClosing) {
            depth++;
        }
    }
    return lastClose;
}

function hasLaterClose(tokens, index, key) {
    for (let i = index + 1; i < tokens.length; i++) {
        if (tokens[i].closing && tokens[i].key === key) return true;
    }
    return false;
}

export function closedThoughtBodies(raw, config = {}, aliases = false) {
    const opaque = protectedNames(config);
    const text = stripOuterFence(raw, opaque);
    const offset = raw.indexOf(text);
    const tokens = scanTags(text);
    const thoughts = [];
    const thought = token => aliases ? THINK_ALIASES.has(token.key) : token.key === 'think_nya';
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.closing || token.selfClosing) continue;
        if (opaque.has(token.key)) {
            const close = closingIndex(tokens, i, next => next.key === token.key);
            if (close < 0) break;
            i = close;
        } else if (thought(token)) {
            let depth = 1;
            for (let j = i + 1; j < tokens.length; j++) {
                const next = tokens[j];
                if (!thought(next) || next.selfClosing) continue;
                depth += next.closing ? -1 : 1;
                if (depth) continue;
                thoughts.push({ start: offset + token.end, end: offset + next.start });
                i = j;
                break;
            }
        }
    }
    return thoughts;
}

export function inspectOutput(rawText, config = {}) {
    const protectedTags = protectedNames(config);
    const text = stripOuterFence(rawText, protectedTags);
    const tokens = scanTags(text);
    const changes = new Set();
    const warnings = new Set();
    const blocks = [];
    const nested = [];
    let hasPreset = Boolean(config.formatProfile);
    let structuralRepair = text !== rawText;
    let active = null;
    let cursor = 0;

    if (text !== rawText) changes.add('移除最外层 Markdown 代码围栏');

    function trackTag(token, canonical) {
        if (token.raw !== canonical) changes.add('规范顶层标签写法');
    }

    function noteUnclosed(kind) {
        structuralRepair = true;
        warnings.add(`<${kind}> 未闭合。`);
        changes.add(`补全 </${kind}>`);
    }

    function finish(end, close = null) {
        if (active) {
            const { kind, token } = active;
            blocks.push({ kind, content: text.slice(token.end, end), complete: Boolean(close),
                start: token.start, end: close?.end ?? end });
            if (close) trackTag(close, `</${kind}>`);
            else noteUnclosed(kind);
        } else {
            const content = outsideBody(text.slice(cursor, end));
            if (!LAYOUT_ONLY.test(content)) blocks.push({ kind: 'outside', content, start: cursor, end });
        }
        active = null;
        nested.length = 0;
        cursor = close?.end ?? end;
    }

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.unterminated) {
            // Keep a broken comment or code fence opaque within its containing block,
            // while allowing the block's own closing delimiter to remain recognizable.
            nested.push(null);
            continue;
        }
        if (token.sentinel) {
            if (!active && !nested.length) {
                finish(token.start);
                cursor = token.end;
                changes.add('移除游离的思考闭合注释');
            }
            continue;
        }

        const kind = regularKind(token.key) ?? (protectedTags.has(token.key) ? 'protected' : null);
        if (!hasPreset && kind && token.key !== 'think'
            && (!nested.length || (token.closing && !nested.includes(token.key)))) hasPreset = true;
        const profileNested = active?.kind === 'game' && kind && kind !== 'game' && !token.closing
            && !nested.length && config.formatProfile?.nested?.includes(token.key)
            && hasLaterClose(tokens, i, 'game');
        // An explicit end of the active block can recover an unfinished inner HTML tag.
        if (token.closing && active?.kind === kind && kind && (!nested.includes(token.key)
            || !hasLaterClose(tokens, i, token.key))) {
            finish(token.start, token);
            continue;
        }

        if (!kind || nested.length || profileNested) {
            if (token.closing) {
                const match = nested.lastIndexOf(token.key);
                if (match !== -1) nested.length = match;
            } else if (!token.selfClosing && !VOID_TAGS.has(token.key)) {
                nested.push(token.key);
            }
            continue;
        }

        if (token.closing) {
            // A mismatched close inside a live block is retained as part of its content.
            if (active) continue;
            finish(token.start);
            cursor = token.end;
            warnings.add(`发现游离闭合标签 ${token.raw}。`);
            changes.add('移除游离闭合标签');
            continue;
        }

        finish(token.start);
        trackTag(token, kind === 'protected' ? token.clean : `<${kind}>`);

        if (kind === 'think_nya' || kind === 'protected') {
            const closeIndex = token.selfClosing ? -1 : closingIndex(tokens, i, candidate => kind === 'protected'
                ? candidate.key === token.key : THINK_ALIASES.has(candidate.key));
            const close = tokens[closeIndex];
            // Preserve the existing recovery for a broken thought containing an unterminated comment.
            if (token.key === 'think' && (close ? close.key !== 'think' : tokens[i + 1]?.unterminated)) hasPreset = true;
            // A missing protected closer is ambiguous. Keep the entire remaining payload opaque.
            const nextGame = kind === 'think_nya' && !close && !token.selfClosing
                ? tokens.findIndex((candidate, index) => index > i && candidate.key === 'game' && !candidate.closing)
                : -1;
            const end = close?.start ?? (token.selfClosing ? token.end : tokens[nextGame]?.start ?? text.length);
            const content = text.slice(token.end, end);
            cursor = close?.end ?? end;
            if (!close && !token.selfClosing) noteUnclosed(kind === 'protected' ? token.name : kind);

            if (kind === 'protected') {
                const closing = close?.clean ?? (token.selfClosing ? '' : `</${token.name}>`);
                if (close) trackTag(close, closing);
                blocks.push({ kind, tag: token.key, open: token.clean, close: closing, content,
                    complete: Boolean(close) || token.selfClosing,
                    markup: token.clean + content + closing, start: token.start, end: cursor });
            } else {
                if (close) trackTag(close, '</think_nya>');
                // MVU masks native <think>, but not <think_nya>. An unmatched
                // native opener may also mask commands after an inferred close.
                if (token.key === 'think' && /^<\s*think\b/i.test(token.raw)) {
                    const hidden = /^<\/\s*think\b/i.test(close?.raw ?? '') ? content : text.slice(token.end);
                    if (MVU_DIRECTIVE.test(hidden)) warnings.add(MVU_THOUGHT_WARNING);
                }
                const next = closeIndex >= 0 ? closeIndex + 1 : i + 1;
                let after = next;
                while (tokens[after]?.sentinel && LAYOUT_ONLY.test(text.slice(cursor, tokens[after].start))) {
                    cursor = tokens[after++].end;
                }
                if (after !== next + 1 || text.slice(close?.end ?? end, cursor) !== SENTINEL) {
                    changes.add('对齐思考闭合注释');
                }
                blocks.push({ kind, content, start: token.start, end: cursor });
                if (after > next) {
                    i = after - 1;
                    continue;
                }
            }

            if (close) i = closeIndex;
            else if (nextGame >= 0) i = nextGame - 1;
            else if (!token.selfClosing) break;
        } else if (token.selfClosing) {
            blocks.push({ kind, content: '', start: token.start, end: token.end });
            cursor = token.end;
            changes.add(`展开自闭合 <${kind}/>`);
        } else {
            active = { kind, token };
            cursor = token.end;
        }
    }
    finish(text.length);
    return { text, blocks, changes: [...changes], warnings: [...warnings], hasPreset, structuralRepair };
}

const trimPayload = text => text.replace(/^[^\S\uFEFF]+|[^\S\uFEFF]+$/g, '');
const lengthWithoutSpaces = text => Array.from(text.replace(/\s/g, '')).length;
const HTML_TAGS = new Set('a abbr address article aside b blockquote button caption code dd del details div dl dt em figure figcaption footer form h1 h2 h3 h4 h5 h6 header i label li main nav ol p pre q s section small span strong sub sup table tbody td textarea th thead tr u ul'.split(' '));

export function gameNestedTags(text) {
    const stack = [];
    const names = new Set();
    for (const token of scanTags(text)) {
        if (!token.key) continue;
        if (token.closing) {
            const index = stack.lastIndexOf(token.key);
            if (index >= 0) stack.length = index;
        } else {
            names.add([...stack, token.key].join('>'));
            if (!token.selfClosing && !VOID_TAGS.has(token.key)) stack.push(token.key);
        }
    }
    return [...names];
}

export const outputBlockKey = block => block.kind === 'protected' ? block.tag : block.kind;

export function extractFormatProfile(sample) {
    const tokens = scanTags(sample);
    const stack = [];
    const known = new Set();
    const nested = new Set();
    for (const token of tokens) {
        if (!token.key) continue;
        const name = regularKind(token.key) ?? token.key;
        if (token.closing) {
            const i = stack.findLastIndex(open => open.name === name);
            if (i < 0) continue;
            const opening = stack[i].token;
            stack.length = i;
            if (i !== 0 || HTML_TAGS.has(name)) continue;
            known.add(name);
            if (name === 'game') {
                for (const key of gameNestedTags(sample.slice(opening.end, token.start))) nested.add(key);
            }
        } else if (token.selfClosing || VOID_TAGS.has(name)) {
            if (!stack.length && !VOID_TAGS.has(name) && !HTML_TAGS.has(name)) known.add(name);
        } else {
            stack.push({ token, name });
        }
    }
    const draft = cleanFormatProfile({ order: [...known], nested: [...nested] });
    if (!draft) return null;
    const { blocks, text } = inspectOutput(sample, { formatProfile: draft });
    const order = [];
    const gaps = [];
    const layout = Object.create(null);
    const mvu = [];
    const selfClosing = [];
    let previous;
    for (const block of blocks) {
        const key = outputBlockKey(block);
        if (key === 'outside' || !known.has(key)) continue;
        if (!order.includes(key)) {
            order.push(key);
            layout[key] = [/^(?:\r\n|\r|\n)/.test(block.content), LINE_END.test(block.content)];
            if (block.open && !block.close) selfClosing.push(key);
            if (block.kind === 'protected') {
                if (/<\s*json_?patch\b/i.test(block.content)) mvu.push([key, 'json-patch']);
                else if (/_\.(?:set|assign)\(/.test(block.content)) mvu.push([key, 'script']);
            }
        }
        if (previous && !gaps.some(([left, right]) => left === outputBlockKey(previous) && right === key)) {
            const space = text.slice(previous.end, block.start);
            if (LAYOUT_ONLY.test(space)) gaps.push([outputBlockKey(previous), key, Math.min(8, (space.match(/\r\n|\r|\n/g) ?? []).length)]);
        }
        previous = block;
    }
    return cleanFormatProfile({ order, gaps, layout, nested: [...nested], mvu, selfClosing });
}

function shieldCodeTags(text, changes, config) {
    if (!text.includes('`') && !text.includes('~~~')) return text;
    const spans = [];
    const tokens = scanTags(text, spans, spans);
    if (!spans.length) return text;

    // A real protected block can appear inside a detail or other nested HTML.
    // Its contents still belong to the preset or MVU, not the panel renderer.
    const protectedTags = protectedNames(config);
    const opaque = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.closing || token.selfClosing || !protectedTags.has(token.key)) continue;
        const close = closingIndex(tokens, i, candidate => candidate.key === token.key);
        opaque.push([token.start, tokens[close]?.end ?? text.length]);
        if (close < 0) break;
        i = close;
    }
    let result = '';
    let cursor = 0;
    const edits = new Set();
    const codeTags = config.enableMvuFix === false
        ? /<\/?(?:options|summary|comment)(?=[\s/>])[^<>]*>/gi
        : /<\/?\s*[a-z_][\w.:\u200B-\u200D\uFEFF~-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
    for (const [start, end] of spans) {
        if (opaque.some(([left, right]) => start < right && end > left)) continue;
        result += text.slice(cursor, start) + text.slice(start, end).replace(
            codeTags,
            tag => {
                const safe = '<\u200B' + tag.slice(1);
                edits.add(tag + ' → ' + safe);
                return safe;
            },
        );
        cursor = end;
    }
    for (const change of edits) changes.push('代码中的标签字样加了防误触发分隔符：' + change);
    return result + text.slice(cursor);
}

function dedupeBlocks(blocks, changes) {
    const seen = new Set();
    return blocks.filter(block => {
        if (block.kind === 'outside') return true;
        const key = JSON.stringify([block.kind, block.open, block.close, trimPayload(block.content)]);
        if (seen.has(key)) {
            changes.push('去重｜重复 <' + (block.tag ?? block.kind) + '>「' + trimPayload(block.content) + '」 → 保留首块');
            return false;
        }
        seen.add(key);
        return true;
    });
}

function dedupeOptions(text, changes) {
    const tokens = scanTags(text);
    const seen = new Set();
    const stack = [];
    let result = '';
    let cursor = 0;
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.unterminated) stack.push(null);
        if (!token.key || token.selfClosing || VOID_TAGS.has(token.key)) continue;
        if (token.closing) {
            const nested = stack.lastIndexOf(token.key);
            if (nested >= 0) stack.length = nested;
        } else if (!stack.length && token.key === 'option') {
            const end = closingIndex(tokens, i, candidate => candidate.key === 'option');
            if (end < 0) break;
            const label = text.slice(token.end, tokens[end].start);
            const key = trimPayload(label).replace(/^\d+[.．、)]\s*/, '');
            if (key && seen.has(key)) {
                result += text.slice(cursor, token.start);
                cursor = tokens[end].end;
                changes.push('去重｜重复选项「' + trimPayload(label) + '」 → 保留第一条');
            } else {
                seen.add(key);
            }
            i = end;
        } else {
            stack.push(token.key);
        }
    }
    return result + text.slice(cursor);
}

function dedupeSentences(text, changes) {
    const chunks = text.match(/[^。！？!?]*[。！？!?]+|[^。！？!?]+$/gu) ?? [];
    const kept = [];
    const key = chunk => trimPayload(chunk);
    for (let i = 0; i < chunks.length;) {
        const chunk = chunks[i];
        const next = chunks[i + 1];
        const pair = kept.length >= 2 && next !== undefined
            && key(kept.at(-2)) === key(chunk) && key(kept.at(-1)) === key(next)
            && (key(chunk) !== key(next) || lengthWithoutSpaces(chunk) >= 12)
            && lengthWithoutSpaces(chunk + next) >= 12;
        const one = kept.length > 0 && key(kept.at(-1)) === key(chunk) && lengthWithoutSpaces(chunk) >= 12;
        if (pair || one) {
            const removed = pair ? chunk + next : chunk;
            changes.push('去重｜重复句' + (pair ? '群' : '') + '「' + removed + '」 → 保留首份');
            i += pair ? 2 : 1;
        } else {
            kept.push(chunk);
            i++;
        }
    }
    return kept.join('');
}

function dedupeLines(text, changes) {
    const lines = text.split(/(\r?\n)/);
    const lineKey = line => trimPayload(line).replace(/\u3000/g, ' ');
    let kept = lines[0];
    let previous = lineKey(kept);
    for (let i = 1; i < lines.length; i += 2) {
        const line = lines[i + 1];
        const current = lineKey(line);
        if (current === previous && lengthWithoutSpaces(current) >= 12) {
            changes.push('去重｜重复行「' + line + '」 → 保留第一行');
        } else {
            kept += lines[i] + line;
        }
        previous = current;
    }
    return kept;
}

function dedupeProse(text, changes, game) {
    const parts = text.split(/(\r?\n(?:[ \t]*\r?\n)+)/);
    const opaque = [];
    scanTags(text, opaque, opaque);
    const seen = new Set();
    let result = '';
    let offset = 0;
    let previous;
    for (let i = 0; i < parts.length; i += 2) {
        const original = parts[i];
        const protectedText = opaque.some(([start, end]) => start < offset + original.length && end > offset)
            || /<[/!a-z_]/i.test(original);
        offset += original.length + (parts[i + 1]?.length ?? 0);
        const paragraph = protectedText ? original : dedupeSentences(dedupeLines(original, changes), changes);
        const key = trimPayload(paragraph);
        const length = lengthWithoutSpaces(key);
        const consecutive = paragraph === previous && length >= 15;
        const laterCopy = length >= 40 && seen.has(key);
        if (game && !protectedText && (consecutive || laterCopy)) {
            changes.push('去重｜正文复读「' + paragraph + '」 → 保留第一段');
        } else {
            result += (i ? parts[i - 1] : '') + paragraph;
        }
        if (!protectedText && length >= 40) seen.add(key);
        previous = protectedText ? undefined : paragraph;
    }
    return result;
}

function normalizePass(rawText, config, verify) {
    const { blocks, changes, warnings, hasPreset, structuralRepair } = inspectOutput(rawText, config);
    warnings.push(...missingUpdateWarnings(rawText, blocks, config));
    if (!hasPreset || warnings.includes(MVU_THOUGHT_WARNING)) {
        return { normalized: rawText, changed: false, changes: [], warnings };
    }
    const dedup = config.enableDedup !== false;
    let cleaned = blocks.map(block => block.kind === 'protected' ? block
        : { ...block, content: shieldCodeTags(block.content, changes, config) });
    if (dedup) cleaned = dedupeBlocks(cleaned, changes);
    if (config.enableMvuFix !== false) {
        let mvuConfig;
        let repaired = false;
        cleaned = cleaned.map(block => {
            const isMvu = isUpdateBlock(block)
                || config.formatProfile?.mvu.some(([tag]) => tag === block.tag);
            if (!isMvu || !block.close || (config.preserveExternalUpdates && externalBlock(block.tag, config))) return block;
            mvuConfig ??= { mvuRepairState: createMvuRepairState(config), dropUnknownMvuPaths: config.dropUnknownMvuPaths };
            const fix = fixMvuBlock(block.content, mvuConfig);
            changes.push(...fix.changes);
            warnings.push(...fix.warnings);
            if (fix.content === block.content) return block;
            repaired = true;
            return { ...block, content: fix.content, markup: block.open + fix.content + block.close };
        });
        if (dedup && repaired) cleaned = dedupeBlocks(cleaned, changes);
    }
    const groups = new Map();
    for (const block of cleaned) {
        const kind = block.kind === 'outside' ? 'game' : block.kind;
        if (!groups.has(kind)) groups.set(kind, []);
        groups.get(kind).push(block);
    }

    const sections = [];
    const layout = config.formatProfile?.layout ?? {};
    function wrap(key, content, defaults = [false, false], open = '<' + key + '>', close = '</' + key + '>') {
        const [leading, trailing] = layout[key] ?? defaults;
        return open + (leading ? '\n' : '') + content + (trailing ? '\n' : '') + close;
    }
    for (const kind of ['think_nya', 'game']) {
        const parts = groups.get(kind);
        if (!parts) continue;
        let content = parts.map(block => block.kind === 'outside' ? block.content : framedBody(block.content)).join('\n\n');
        if (dedup && kind === 'game') content = dedupeProse(content, changes, true);
        if (parts.length > 1) content = shieldCodeTags(content, changes, config);
        sections.push({ key: kind, text: wrap(kind, content, [true, true]) + (kind === 'think_nya' ? SENTINEL : '') });
    }
    for (const block of groups.get('protected') ?? []) {
        const key = block.tag;
        const text = layout[key] && block.close
            ? wrap(key, framedBody(block.content), undefined, block.open, block.close) : block.markup;
        sections.push({ key, text });
    }

    for (const kind of PANEL_TAGS) {
        const parts = groups.get(kind);
        if (!parts) continue;
        let content = parts.map(block => layout[kind] ? framedBody(block.content) : block.content).join('\n\n');
        if (dedup && kind === 'options') content = dedupeOptions(content, changes);
        if (dedup && kind !== 'options') content = dedupeProse(content, changes, false);
        if (parts.length > 1) content = shieldCodeTags(content, changes, config);
        sections.push({ key: kind, text: wrap(kind, content) });
    }
    const profile = config.formatProfile;
    if (profile) {
        const rank = key => {
            const index = profile.order.indexOf(key);
            return index < 0 ? profile.order.length : index;
        };
        sections.sort((a, b) => rank(a.key) - rank(b.key));
    }
    const first = sections[0]?.key;
    let normalized = !profile && (first === 'summary' || first === 'comment') ? '\n\n' : '';
    for (const [i, section] of sections.entries()) {
        if (i) {
            const previous = sections[i - 1].key;
            const fallback = PANEL_TAGS.includes(previous) && PANEL_TAGS.includes(section.key) ? 1 : 2;
            normalized += '\n'.repeat(profileGap(profile, previous, section.key, fallback));
        }
        normalized += section.text;
    }
    const uniqueWarnings = [...new Set(warnings)];
    if (normalized === rawText) return { normalized, changed: false, changes: [], warnings: uniqueWarnings };

    const outside = blocks.some(block => block.kind === 'outside');
    if (outside) changes.push('将标签外正文收入 <game>');
    for (const [kind, parts] of groups) {
        if (kind !== 'protected' && parts.filter(block => block.kind === kind).length > 1) changes.push(`合并重复的 <${kind}>`);
    }
    changes.push('对齐顶层块顺序与换行');
    // Only structural edits can change which block owns a delimiter on the next parse.
    if (verify && (structuralRepair || outside || sections.length !== cleaned.length
        || sections.some((section, index) => section.key !== outputBlockKey(cleaned[index])))) {
        if (normalizePass(normalized, config, false).changed) {
            uniqueWarnings.push('标签嵌套存在歧义，已保留原文。');
            return { normalized: rawText, changed: false, changes: [], warnings: uniqueWarnings };
        }
    }
    return { normalized, changed: true, changes, warnings: uniqueWarnings };
}

export function normalizeOutput(rawText, config = {}) {
    if (config.formatProfile) config = { ...config, formatProfile: cleanFormatProfile(config.formatProfile) };
    if (!config.formatProfile && !/[<＜]/.test(rawText)) {
        return { normalized: rawText, changed: false, changes: [], warnings: missingUpdateWarnings(rawText, [], config) };
    }
    return normalizePass(rawText, config, true);
}
