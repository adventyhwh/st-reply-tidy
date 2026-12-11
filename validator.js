import { gameNestedTags, inspectOutput, isUpdateBlock, MISSING_MVU_WARNING, outputBlockKey, PANEL_TAGS } from './normalizer.js';
import { cleanFormatProfile, profileGap } from './format-profile.js';

function validateProfile(inspected, profile, expected, warnings) {
    const { blocks, text } = inspected;
    const present = new Set(blocks.map(outputBlockKey));
    for (const name of new Set([...profile.order, ...expected])) {
        if (!present.has(name)) warnings.add('格式样本要求的 <' + name + '> 缺失。');
    }
    let previous;
    let rank = -1;
    for (const block of blocks) {
        const key = outputBlockKey(block);
        if (key === 'outside') {
            warnings.add('存在顶层标签之外的正文。');
            continue;
        }
        const index = profile.order.indexOf(key);
        if (index >= 0 && index < rank) warnings.add('顶层块顺序与当前格式样本不一致。');
        rank = Math.max(index, rank);
        if (previous) {
            const gap = profileGap(profile, outputBlockKey(previous), key, -1);
            const space = text.slice(previous.end, block.start);
            if (gap >= 0 && (!/^[ \t\r\n]*$/.test(space) || (space.match(/\r\n|\r|\n/g) ?? []).length !== gap)) {
                warnings.add('<' + outputBlockKey(previous) + '> 与 <' + key + '> 之间的换行与样本不一致。');
            }
        }
        previous = block;
        const layout = profile.layout[key];
        if (layout && !profile.selfClosing.includes(key)
            && (layout[0] !== /^[\r\n]/.test(block.content) || layout[1] !== /[\r\n]$/.test(block.content))) {
            warnings.add('<' + key + '> 标签独占行方式与样本不一致。');
        }
        if (key === 'game') {
            for (const path of gameNestedTags(block.content)) {
                if (!profile.nested.includes(path)) warnings.add('正文中出现样本未包含的嵌套标签：' + path + '。');
            }
        }
    }
}

export function validateOutput(text, config = {}) {
    const profile = cleanFormatProfile(config.formatProfile);
    if (profile) config = { ...config, formatProfile: profile };
    const inspected = inspectOutput(text, config);
    const warnings = new Set(inspected.warnings);
    const { blocks } = inspected;
    if (config.hasMvuState && text.trim() && !blocks.some(isUpdateBlock)) {
        warnings.add(MISSING_MVU_WARNING);
    }
    const expected = Array.isArray(config.expectedBlocks) ? config.expectedBlocks : [];
    if (profile) {
        validateProfile(inspected, profile, expected, warnings);
        return [...warnings];
    }
    for (const kind of new Set(['game', ...expected])) {
        if (!blocks.some(block => block.kind === kind)) warnings.add(`缺失 <${kind}>。`);
    }

    if (blocks.some(block => block.kind === 'outside')) warnings.add('存在顶层标签之外的正文。');

    const order = ['think_nya', 'game', 'protected', ...PANEL_TAGS];
    let previousRank = -1;
    let previousPanelIndex = -1;
    const seen = new Set();
    for (const [index, block] of blocks.entries()) {
        const rank = order.indexOf(block.kind);
        if (rank === -1) continue;
        if (rank < previousRank) warnings.add('顶层结构顺序异常，应先放思考、正文和透传块，再放尾部面板。');
        previousRank = Math.max(rank, previousRank);

        if (block.kind !== 'protected' && seen.has(block.kind)) warnings.add(`存在重复的 <${block.kind}> 块。`);
        seen.add(block.kind);
        if (block.kind === 'game' && (!block.content.startsWith('\n') || !block.content.endsWith('\n'))) {
            warnings.add('<game> 和 </game> 应各自独占一行。');
        }

        if (!PANEL_TAGS.includes(block.kind)) continue;
        if (previousPanelIndex !== -1) {
            const previous = blocks[previousPanelIndex];
            if (PANEL_TAGS.indexOf(previous.kind) > PANEL_TAGS.indexOf(block.kind)) {
                warnings.add('尾部面板顺序异常，应为 <options>、<summary>、<comment>。');
            }
            if (previousPanelIndex !== index - 1 || inspected.text.slice(previous.end, block.start) !== '\n') {
                warnings.add('尾部面板必须连续排列，块之间使用单个换行。');
            }
        } else if (index > 0 && inspected.text.slice(blocks[index - 1].end, block.start) !== '\n\n') {
            warnings.add('尾部面板组前应有一个完整空行。');
        }
        previousPanelIndex = index;
    }
    return [...warnings];
}
