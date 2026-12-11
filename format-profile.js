const TAG = /^[a-z_][a-z0-9_.:~-]{0,47}$/;
const limit = 32;

export function cleanFormatProfile(input) {
    if (!input || !Array.isArray(input.order)) return null;
    const order = [...new Set(input.order.filter(name => typeof name === 'string' && TAG.test(name)
        && !['__proto__', 'constructor', 'prototype', 'outside', 'protected'].includes(name)))].slice(0, limit);
    if (!order.length) return null;
    const gaps = Array.isArray(input.gaps) ? input.gaps.filter(item => Array.isArray(item) && item.length === 3
        && order.includes(item[0]) && order.includes(item[1]) && Number.isInteger(item[2]) && item[2] >= 0 && item[2] <= 8)
        .slice(0, limit).map(item => [...item]) : [];
    const layout = {};
    for (const name of order) {
        const item = input.layout?.[name];
        if (Array.isArray(item) && item.length === 2 && item.every(x => typeof x === 'boolean')) layout[name] = [...item];
    }
    const nested = Array.isArray(input.nested) ? input.nested.filter(path => typeof path === 'string' && path.length <= 140
        && path.split('>').every(name => TAG.test(name))).slice(0, limit) : [];
    const mvu = Array.isArray(input.mvu) ? input.mvu.filter(item => Array.isArray(item) && item.length === 2
        && order.includes(item[0]) && ['json-patch', 'script'].includes(item[1])).slice(0, limit).map(item => [...item]) : [];
    const selfClosing = Array.isArray(input.selfClosing) ? input.selfClosing.filter(name => order.includes(name)) : [];
    return { order, gaps, layout, nested, mvu, selfClosing };
}

export function profileGap(profile, left, right, fallback = 2) {
    return profile?.gaps.find(([a, b]) => a === left && b === right)?.[2] ?? fallback;
}

export function renderFormatSkeleton(input) {
    const profile = cleanFormatProfile(input);
    if (!profile) return '';
    const placeholder = { think_nya: '[思考内容]', game: '[正文内容]', options: '[选项1]', summary: '[摘要]', comment: '[评语]' };
    return profile.order.map((name, i) => {
        const gap = i ? '\n'.repeat(profileGap(profile, profile.order[i - 1], name)) : '';
        if (profile.selfClosing.includes(name)) return gap + '<' + name + '/>';
        const style = profile.mvu.find(([tag]) => tag === name)?.[1];
        const content = style === 'json-patch' ? '<JSONPatch>[变量操作]</JSONPatch>'
            : style === 'script' ? '[变量脚本]' : (placeholder[name] ?? '[内容]');
        const [leading, trailing] = profile.layout[name] ?? [];
        return gap + '<' + name + '>' + (leading ? '\n' : '') + content + (trailing ? '\n' : '') + '</' + name + '>';
    }).join('');
}
