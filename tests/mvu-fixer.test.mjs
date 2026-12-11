import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectMvuPaths, createMvuContextCache, fixMvuBlock, readMvuState } from '../mvu-fixer.js';
import { normalizeOutput } from '../normalizer.js';

const tree = {
    现场节点: { 节点甲: { 备注: '' } },
    示例甲: { 测试分组: { 状态标记: '相识' } },
};
const config = { mvuPaths: collectMvuPaths(tree) };
const patch = (path, value = '9.007199254740993e15') => '{"op":"replace","path":' + JSON.stringify(path) + ',"value":' + value + '}';
const wrapper = text => '<JSONPatch>[' + text + ']</JSONPatch>';
const reply = text => '<game>\n正文\n</game>\n\n<UpdateVariable>' + text + '</UpdateVariable>';

test('少一个字和替换字符路径只在同层存在唯一匹配时修复', () => {
    for (const raw of ['/场节点/节点甲/备注', '/�场节点/节点甲/备注']) {
        const input = reply(wrapper(patch(raw)));
        const result = normalizeOutput(input, config);
        assert.equal(result.normalized, input.replace(raw, '/现场节点/节点甲/备注'));
        assert.ok(result.changes.some(x => x.includes(raw) && x.includes(' → ')));
        assert.equal(normalizeOutput(result.normalized, config).changed, false);
    }
    const ambiguous = { mvuPaths: ['/现场节点/节点甲/备注', '/会场节点/节点甲/备注'] };
    const raw = wrapper(patch('/场节点/节点甲/备注'));
    assert.equal(fixMvuBlock(raw, ambiguous).content, raw);
    assert.match(fixMvuBlock(raw, ambiguous).warnings[0], /有歧义/);
});

test('漏层只补同一角色的唯一候选，保留歧义操作即使启用跳过未知路径', () => {
    const raw = wrapper(patch('/示例甲/状态标记'));
    const result = fixMvuBlock(raw, config);
    assert.equal(result.content, raw.replace('/示例甲/状态标记', '/示例甲/测试分组/状态标记'));
    const ambiguous = { dropUnknownMvuPaths: true, mvuPaths: [...config.mvuPaths, '/示例甲/另一分组/状态标记'] };
    const rejected = fixMvuBlock(raw, ambiguous);
    assert.equal(rejected.content, raw);
    assert.match(rejected.warnings[0], /有歧义/);
});

test('幻觉字段默认保留，开关开启后仅移除未知操作', () => {
    const unknown = patch('/示例甲/未登记字段', '"保持原值"');
    const known = patch('/示例甲/测试分组/状态标记', '{"number":9007199254740993,"text":"\\u0041"}');
    for (const parts of [[unknown, known], [known, unknown]]) {
        const input = wrapper(parts.join(','));
        assert.equal(fixMvuBlock(input, config).content, input);
        assert.match(fixMvuBlock(input, config).warnings[0], /变量路径不存在.*未登记字段/);
        const dropped = fixMvuBlock(input, { ...config, dropUnknownMvuPaths: true });
        assert.equal(dropped.content, wrapper(known));
        assert.match(dropped.changes[0], /移除未知路径操作/);
    }
    assert.equal(fixMvuBlock(wrapper(unknown), { ...config, dropUnknownMvuPaths: true }).content, wrapper(''));
});

test('无状态时只清理围栏、末尾逗号和路径格式，所有值字面量保持', () => {
    const value = '{"path":" // 不是路径字段 / ","n":-0,"mix":["\\u0041",9007199254740993,"</UpdateVariable>"]}';
    const raw = '```json\n[' + patch('  示\u200c例甲//状态标记/  ', value) + ',]\n```';
    const result = normalizeOutput(reply(raw), { dropUnknownMvuPaths: true });
    assert.ok(result.normalized.includes(wrapper(patch('/示例甲/状态标记', value))));
    assert.deepEqual(result.warnings, []);
    assert.equal(normalizeOutput(result.normalized, { dropUnknownMvuPaths: true }).changed, false);
    assert.equal(normalizeOutput(reply(raw), { enableMvuFix: false }).normalized, reply(raw));
});

test('旧式 set 和 assign 使用 MVU 的点路径写法，保持参数和分析示例', () => {
    const example = "<Analyze>示例 _.set('示例甲.状态标记', '示例');</Analyze>";
    const legacy = example + "\n_.set('示例甲.状态标记', {a:[1, 2], text:'保持 (值)'});\n_.assign('/示例甲/未登记字段', '原值');";
    const fixed = fixMvuBlock(legacy, config);
    assert.equal(fixed.content, legacy.replace("\n_.set('示例甲.状态标记',", '\n_.set("示例甲.测试分组.状态标记",'));
    assert.match(fixed.warnings[0], /变量路径不存在/);
    const dropped = fixMvuBlock(legacy, { ...config, dropUnknownMvuPaths: true });
    assert.equal(dropped.content, fixed.content.replace("_.assign('/示例甲/未登记字段', '原值');", ''));
});

test('精确合法路径原样放行并保留 JSON Pointer 转义键、数组下标', () => {
    const paths = collectMvuPaths({ 'a/b~': [{ ' a ': 7 }], $internal: { temp: true } });
    assert.deepEqual([...paths], ['/a~1b~0', '/a~1b~0/0', '/a~1b~0/0/ a ']);
    const raw = wrapper(patch('/a~1b~0/0/ a '));
    assert.deepEqual(fixMvuBlock(raw, { mvuPaths: paths }), { content: raw, warnings: [], changes: [] });
});

test('读取 helper 优先，再退到当前候选变量、历史楼层和聊天元数据', () => {
    const context = {
        chat: [{ variables: [{ stat_data: { old: true } }] }, { swipe_id: 1, variables: [
            { stat_data: { inactive: true } }, { stat_data: tree },
        ] }, {}],
        chatMetadata: { variables: { stat_data: { fallback: true } } },
    };
    const helper = { getVariables: ({ message_id }) => ({ stat_data: { id: message_id } }) };
    assert.deepEqual(readMvuState(context, 2, helper), { id: 2 });
    assert.equal(readMvuState(context, 2, null), tree);
    assert.deepEqual(readMvuState(context, 0, null), { old: true });
    assert.deepEqual(readMvuState({ chat: [], chatMetadata: context.chatMetadata }, -1, null), { fallback: true });
    assert.equal(readMvuState({ chat: [] }, -1, null), null);
});

test('根据当前候选的 schema 放行首次登场，支持同批更新新增字段', () => {
    const path = '/现场节点/节点丁';
    const add = JSON.stringify({ op: 'add', path, value: { 积分: 0 } });
    const delta = JSON.stringify({ op: 'delta', path: path + '/积分', value: 1 });
    const malformed = JSON.stringify({ op: 'add', path: '/现场节点/节�', value: {} });
    const closed = JSON.stringify({ op: 'add', path: '/固定分组/随意新增', value: {} });
    const stat_data = { 现场节点: { 节点甲: {} }, 固定分组: {} };
    const schema = {
        type: 'object',
        properties: {
            现场节点: { type: 'object', extensible: true },
            固定分组: { type: 'object', extensible: false },
        },
    };
    const chat = [{ swipe_id: 1, variables: [{ stat_data }, { stat_data, schema }] }, {}];
    const helper = () => ({ getVariables: () => ({ stat_data }) });
    const context = createMvuContextCache(() => [], helper).read({ chat }, 1, 'new');
    const input = wrapper([add, delta, malformed, closed].join(','));
    const result = fixMvuBlock(input, { ...context, dropUnknownMvuPaths: true });
    assert.equal(result.content, wrapper([add, delta].join(',')));
    assert.deepEqual([...context.mvuExtensiblePaths], ['/现场节点']);
    assert.equal(result.warnings.length, 2);
});

test('同批缺 path 的 delta、缺 op 和缺 value 单独隔离，保留其他指令的原写法', () => {
    const a = '{"op":"replace","path":"/示例甲/测试分组/状态标记","value":"\\u76f8\\u8bc6"}';
    const b = '{"op":"remove","path":"/现场节点/节点甲/备注"}';
    const errors = ['{"op":"delta","value":9007199254740993,}', '{"path":"/p","value":null}', '{"op":"add","path":"/a"}'];
    const raw = reply(wrapper([a, ...errors, b].join(',')));
    const output = normalizeOutput(raw, config);
    assert.equal(output.normalized, reply(wrapper([a, b].join(','))));
    for (const bad of errors) assert.ok(output.changes.some(change => change.includes('隔离') && change.includes(bad)));
    assert.match(output.warnings[0], /第 2 条指令缺少有效的 path/);
    assert.equal(normalizeOutput(output.normalized, config).changed, false);
    assert.equal(normalizeOutput(raw, { enableMvuFix: false }).normalized, raw);
});

test('没有变量树时依然隔离残缺操作，未知角色与已知角色缺字段分别提示', () => {
    const bad = '{"op":"delta","value":-0}';
    const good = patch('/节点乙/状态文字', '"保留"');
    assert.equal(normalizeOutput(reply(wrapper(good + ',' + bad))).normalized, reply(wrapper(good)));
    const unknown = [good, patch('/节点丙/状态文字'), patch('/示例甲/未登记字段')];
    const base = normalizeOutput(reply(wrapper(unknown.join(','))), config);
    assert.equal(base.normalized, reply(wrapper(unknown.join(','))));
    assert.match(base.warnings[0], /节点乙.*没有这个角色或顶层节点/);
    assert.match(base.warnings[1], /节点丙.*没有这个角色或顶层节点/);
    assert.match(base.warnings[2], /示例甲\/未登记字段.*该节点下没有这个字段/);
    const dropped = normalizeOutput(base.normalized, { ...config, dropUnknownMvuPaths: true });
    assert.equal(dropped.normalized, reply(wrapper('')));
    for (const line of unknown) assert.ok(dropped.changes.some(change => change.includes(line)));
});
