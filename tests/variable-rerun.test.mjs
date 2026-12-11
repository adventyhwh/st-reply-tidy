import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixMvuBlock, mvuTreeConstraints } from '../mvu-fixer.js';
import { MISSING_MVU_WARNING, normalizeOutput } from '../normalizer.js';
import { validateOutput } from '../validator.js';
import { prepareVariableRerun, rerunVariablePatch, restoreVariableRerun, spliceVariablePatch } from '../variable-rerun.js';

const root = '/现场节点';
const delta = (value, path = '/分数') => ({ op: 'delta', path, value });
const patch = ops => '<UpdateVariable><JSONPatch>' + JSON.stringify(ops) + '</JSONPatch></UpdateVariable>';
const settings = { baseUrl: 'https://example.invalid/v1', model: 'example' };

test('思考和点评里的任意代码标签隔离，实际更新块和真实嵌套原样保留', () => {
    const spellings = ['<Analyze>', '</Analyze>', '<UpdateVariable>', '<options>', '<my-card field="x > y"/>', '</game>'];
    const sample = spellings.map(tag => '`' + tag + '`').join(' / ');
    const fenced = '```xml\n<other-ns:status a="yes"> 序言 </other-ns:status>\n```';
    const nested = '<details><summary>真实摘要</summary>内心</details>';
    const payload = patch([{ op: 'add', path: '/p', value: '`<keep-value/>`' }]);
    const raw = '<think_nya>' + sample + '</think_nya><game>' + nested + '</game>' + payload
        + '<comment>' + sample + '\n' + fenced + '\n</comment>';
    const result = normalizeOutput(raw);
    for (const original of spellings) {
        assert.equal(result.normalized.split('<\u200B' + original.slice(1)).length, 3);
    }
    assert.match(result.normalized, /<\u200Bother-ns:status/);
    assert.ok(result.normalized.includes(nested));
    assert.ok(result.normalized.includes(payload));
    assert.equal(normalizeOutput(result.normalized).changed, false);
});

test('父容器存在且无明确冲突时新增节点放行，后续操作识别本批新增字段', () => {
    const newPath = root + '/新入场节点';
    const create = { op: 'add', path: newPath, value: { 分数: 0 } };
    const next = delta(2, newPath + '/分数');
    const valid = '<JSONPatch>' + JSON.stringify([create, next]) + '</JSONPatch>';
    const tree = { 现场节点: {}, 固定值: 1 };
    for (const schema of [undefined, { type: 'object', properties: { 现场节点: { type: 'object' } } }]) {
        const config = { ...mvuTreeConstraints(tree, schema), dropUnknownMvuPaths: true };
        assert.deepEqual(fixMvuBlock(valid, config), { content: valid, changes: [], warnings: [] });
    }
    const closed = { type: 'object', properties: { 现场节点: { type: 'object', extensible: false, properties: {} } } };
    const conflict = fixMvuBlock(valid, mvuTreeConstraints(tree, closed));
    assert.doesNotMatch(conflict.content, /"op":"add"/);
    assert.match(conflict.warnings[0], /schema 禁止新增/);
});

test('仅替换真实顶层变量块，其他块及原来的分隔符逐字一致', () => {
    const prefix = '\r\n<think_nya>单独思考</think_nya><!--</think>-->\r\n'
        + '<game>\r\n原有文字 \u200c 。 `<UpdateVariable>`\r\n</game>\r\n';
    const middle = '\r\n<StatusPlaceHolderImpl/>\n\n  ';
    const tail = '\r\n<options> A  B </options>\n<summary> 照旧 </summary>\r\n<comment> 不变 </comment>\n';
    const original = prefix + patch([delta(1)]) + middle + patch([delta(2)]) + tail;
    const replacement = patch([delta(7)]);
    const result = spliceVariablePatch(original, replacement, mvuTreeConstraints({ 分数: 0 }));
    assert.equal(result.normalized, prefix + replacement + middle + tail);
    assert.equal(result.update, replacement);
});

test('变量块缺失时在正文末尾追加，保持现有正文和尾部面板的原始字节', () => {
    const before = '<game>一段没有重新排版的正文</game>';
    const after = '\r\n<summary>\r\n　摘要原样\r\n</summary><comment>点评</comment>';
    const update = patch([delta(3)]);
    const result = spliceVariablePatch(before + after, update, mvuTreeConstraints({ 分数: 5 }));
    assert.equal(result.normalized, before + '\n\n' + update + after);
    assert.throws(() => spliceVariablePatch(before + '<UpdateVariable>不完整<summary>保留</summary>', update),
        /未闭合/);
    assert.throws(() => spliceVariablePatch(before + '<UpdateVariable>不完整<options>保留</options>' + update, update),
        /无法安全确认替换边界/);
    assert.throws(() => spliceVariablePatch(before, update + '<comment>偷偷添加</comment>'),
        /只返回一个完整/);
});

test('副 API 仅接收本轮正文、回合前 MVU 表和 schema 摘要，修正后保留其他块', async () => {
    const raw = '<think_nya>私有思考</think_nya><game>唯一允许发送的文本</game>'
        + patch([delta(2)]) + '<summary>私有总结</summary><options>私有选项</options>';
    const base = {
        stat_data: { 分数: 5, $internal: { debug: '私有内部信息' } },
        initialized_lorebooks: { hidden: '私有世界书元数据' },
        schema: { type: 'object', template: { 提示: '私有模板' }, properties: { 分数: { type: 'number' } } },
    };
    const result = await rerunVariablePatch(raw, base, settings, {}, async (_url, request) => {
        const sent = JSON.parse(request.body);
        assert.equal(sent.stream, true);
        assert.doesNotMatch(request.body, /私有/);
        assert.deepEqual(JSON.parse(sent.messages[1].content), {
            stat_data: { 分数: 5 },
            schema: { type: 'object', properties: { 分数: { type: 'number' } } },
            game: '唯一允许发送的文本',
        });
        return Response.json({ choices: [{ message: { content: patch([delta(4, '分数/')]) } }] });
    });
    assert.equal(result.normalized, raw.replace(patch([delta(2)]), patch([delta(4)])));
});

test('有变量表且完全没有实际更新块时给出补录提醒', () => {
    const cfg = mvuTreeConstraints({ 分数: 1 });
    const raw = '<game>正文提到 `<UpdateVariable>` 而且没有一条变量操作。</game>';
    assert.ok(validateOutput(raw, cfg).includes(MISSING_MVU_WARNING));
    assert.ok(normalizeOutput(raw, cfg).warnings.includes(MISSING_MVU_WARNING));
    assert.ok(!validateOutput(raw + '<update></update>', cfg).includes(MISSING_MVU_WARNING));
    assert.ok(!validateOutput(raw).includes(MISSING_MVU_WARNING));
});

function runtime() {
    const data = new Map([
        [0, { stat_data: { 分数: 10 }, source: '之前楼层' }],
        [1, { stat_data: { 分数: 12 }, source: '本楼脚本变量' }],
        ['chat', { stat_data: { 分数: 12 }, source: '聊天脚本变量' }],
    ]);
    const chat = [{ mes: '前一楼' }, { mes: '本楼', swipe_id: 0 }];
    const key = scope => scope.message_id ?? 'chat';
    const engine = {
        getMvuData: scope => structuredClone(data.get(key(scope)) ?? {}),
        replaceMvuData: async (value, scope) => { data.set(key(scope), structuredClone(value)); },
        parseMessage: async (block, old) => {
            const ops = JSON.parse(/<JSONPatch>([\s\S]*)<\/JSONPatch>/.exec(block)[1]);
            old.stat_data.分数 += ops[0].value;
            return old;
        },
    };
    return { st: { chat, chatId: 'fixture' }, data, engine };
}

test('从上一轮快照重算、镜像写入和撤销，重复点击不会重复叠加 delta', async () => {
    const { st, data, engine } = runtime();
    const first = prepareVariableRerun(st, 1, engine);
    const change = await first.calculate(patch([delta(3)]));
    await change.apply();
    assert.deepEqual(data.get(1), { stat_data: { 分数: 13 }, source: '本楼脚本变量' });
    assert.deepEqual(data.get('chat'), { stat_data: { 分数: 13 }, source: '聊天脚本变量' });
    const second = await prepareVariableRerun(st, 1, engine).calculate(patch([delta(3)]));
    await second.apply();
    assert.equal(data.get(1).stat_data.分数, 13);
    await restoreVariableRerun(st, 1, change.before, engine).apply();
    assert.equal(data.get(1).stat_data.分数, 12);
    assert.equal(data.get('chat').stat_data.分数, 12);
    assert.equal(data.get(0).stat_data.分数, 10);
});

test('补跑旧楼层只改该楼层，候选切换后拒绝写入', async () => {
    const { st, data, engine } = runtime();
    st.chat.push({ mes: '后续楼层' });
    const plan = await prepareVariableRerun(st, 1, engine).calculate(patch([delta(4)]));
    await plan.apply();
    assert.equal(data.get(1).stat_data.分数, 14);
    assert.equal(data.get('chat').stat_data.分数, 12);
    const stale = await prepareVariableRerun(st, 1, engine).calculate(patch([delta(5)]));
    st.chat[1].swipe_id = 1;
    await assert.rejects(stale.apply(), /候选回复已切换/);
    assert.equal(data.get(1).stat_data.分数, 14);
});
