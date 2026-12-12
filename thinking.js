export const THINKING_LEVELS = Object.freeze({ default: '跟随默认', disabled: '关闭', minimal: '最低', low: '低', medium: '中', high: '高' });

export function thinkingParameters(level, baseUrl, model) {
    if (!Object.hasOwn(THINKING_LEVELS, level) || level === 'default') return {};
    let host;
    try { host = new URL(baseUrl).hostname; } catch { return {}; }
    if (!/(^|\.)volces\.com$/i.test(host) || !/^doubao-seed-(?:2[-.]1|evolving)/i.test(String(model))) return {};
    if (level === 'disabled') return { thinking: { type: 'disabled' } };
    return { thinking: { type: 'enabled' }, reasoning_effort: level };
}

export function addThinkingSelect(container, value, save) {
    const doc = container.ownerDocument;
    const label = doc.createElement('label');
    label.className = 'son-thinking-setting';
    label.textContent = '思考强度';
    const select = doc.createElement('select');
    select.className = 'text_pole';
    for (const [key, text] of Object.entries(THINKING_LEVELS)) {
        const option = doc.createElement('option');
        option.value = key;
        option.textContent = text;
        select.append(option);
    }
    select.value = Object.hasOwn(THINKING_LEVELS, value) ? value : 'default';
    select.addEventListener('change', () => save(select.value));
    label.append(select);
    container.append(label);
    return select;
}
