import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeOutput } from '../normalizer.js';
import { bindConnectionSelect } from '../connection-profiles.js';
import { mvuTreeConstraints } from '../mvu-fixer.js';

test('无预设的纯正文、原生思考、代码示例和嵌套 HTML 逐字保留', () => {
    for (const raw of [
        '  普通对话\r\n\r\n 保留段落和空格。\n',
        '<think>普通推理</think>\n最终回答',
        '<think>解释 <game> 是什么</think>\n正文',
        '示例 `<game>内容</game>` 和 `<options>`',
        '<details><summary>展开</summary>说明</details>',
    ]) {
        assert.deepEqual(normalizeOutput(raw), { normalized: raw, changed: false, changes: [], warnings: [] });
    }
    const profile = { order: ['game'] };
    assert.equal(normalizeOutput('正文', { formatProfile: profile }).normalized, '<game>\n正文\n</game>');
    assert.match(normalizeOutput('<think>推理</think>＜g\u200bame＞正文＜/game＞').normalized, /^<think_nya>/);
});

test('只去重或修正变量时只走一遍，结构修复仍检查歧义', () => {
    let passes = 0;
    const config = { get enableDedup() { passes++; return true; } };
    const line = '这是一行长度足够触发去重的重复正文';
    for (const raw of [
        '<game>\n' + line + '\n' + line + '\n</game>',
        '<update><JSONPatch>[{"op":"replace","path":"score","value":1}]</JSONPatch></update>',
    ]) {
        passes = 0;
        const result = normalizeOutput(raw, config);
        assert.equal(result.changed, true);
        assert.equal(passes, 1);
        assert.equal(normalizeOutput(result.normalized).changed, false);
    }
    passes = 0;
    normalizeOutput('开头<game>正文', config);
    assert.equal(passes, 2);
    assert.equal(normalizeOutput('<details></game>').changed, false);
});

test('普通替换不遍历容器和 schema，新增按需计算并复用结果', () => {
    let visits = 0;
    let schemaVisits = 0;
    const tree = { get group() { visits++; return { score: 0 }; } };
    const schema = { type: 'object', get properties() {
        schemaVisits++;
        return { group: { type: 'object', extensible: true } };
    } };
    const rules = mvuTreeConstraints(tree, schema);
    const patch = (op, path) => '<update><JSONPatch>' +
        JSON.stringify([{ op, path, value: 1 }]) + '</JSONPatch></update>';
    assert.equal(normalizeOutput(patch('replace', '/group/score'), rules).changed, false);
    assert.equal(visits, 1);
    assert.equal(schemaVisits, 0);
    assert.equal(normalizeOutput(patch('add', '/group/added'), rules).changed, false);
    assert.equal(visits, 2);
    assert.ok(rules.mvuContainers.has('/group'));
    assert.equal(visits, 2);
    assert.ok(rules.mvuExtensiblePaths.has('/group'));
    const after = schemaVisits;
    assert.ok(rules.mvuExtensiblePaths.has('/group'));
    assert.equal(schemaVisits, after);
});

test('一次点击的 pointerdown 和 focus 只刷新一次连接列表', () => {
    const select = new EventTarget();
    select.dataset = {};
    select.ownerDocument = { createElement: () => ({}) };
    select.replaceChildren = () => {};
    let reads = 0;
    bindConnectionSelect(select, () => { reads++; return {}; }, () => '');
    assert.equal(reads, 1);
    select.dispatchEvent(new Event('pointerdown'));
    select.dispatchEvent(new Event('focus'));
    assert.equal(reads, 2);
});
