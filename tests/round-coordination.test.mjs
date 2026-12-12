import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auxiliaryModes, createRoundCoordinator, messageRound, sameRound } from '../round-coordinator.js';
import { installMvuRoundBridge } from '../mvu-round-bridge.js';
import { parseTableReply, tableReplyContent, validateTableTargets } from '../independent-table.js';
import { normalizeOutput, MISSING_MVU_WARNING, MISSING_TABLE_WARNING, updateAlert } from '../normalizer.js';
import { validateOutput } from '../validator.js';
import { requestSavedConnection } from '../connection-profiles.js';
import { testConnection } from '../llm-repair.js';
import { thinkingParameters, THINKING_LEVELS } from '../thinking.js';

const ark = 'https://example.volces.com/api/v3';
const model = 'doubao-seed-2-1-example';

test('收到回复时双漏只弹一次红色，普通警告仍为黄色，独立处理时不报漏写', async t => {
    const handlers = new Map();
    const notices = [];
    const st = {
        eventSource: { on: (event, fn) => handlers.set(event, fn) },
        event_types: { MESSAGE_RECEIVED: 'receive', CHARACTER_MESSAGE_RENDERED: 'render' },
        extensionSettings: { 'st-output-normalizer': { autoNormalize: true }, mvu_settings: {} },
        powerUserSettings: { muyoo_dataTable: { step_by_step: false } },
        chatMetadata: { variables: { stat_data: { 评分: 1 } } },
        chat: [{ mes: '<game>正文' }, { mes: '<game>正文' }, { mes: '<game>\n正文\n</game>' }],
    };
    const toast = level => text => notices.push([level, text]);
    const globals = {
        SillyTavern: { getContext: () => st },
        document: { readyState: 'loading', addEventListener() {}, querySelector: () => null },
        toastr: { error: toast('error'), warning: toast('warning'), success: toast('success') },
    };
    for (const [key, value] of Object.entries(globals)) {
        globalThis[key] = value;
        t.after(() => { delete globalThis[key]; });
    }
    t.after(() => {
        for (const suffix of ['rounds', 'mvu-bridge', 'mvu-transport']) {
            delete globalThis[Symbol.for('st-output-normalizer.' + suffix)];
        }
    });
    await import('../index.js');
    const receive = handlers.get('receive');
    receive(0, 'normal');
    receive(0, 'normal');
    assert.deepEqual(notices, [['error', '本轮缺少 MVU 变量更新和填表指令']]);
    st.extensionSettings.mvu_settings.更新方式 = '额外模型解析';
    st.powerUserSettings.muyoo_dataTable.step_by_step = true;
    receive(1, 'normal');
    receive(2, 'normal');
    assert.deepEqual(notices.map(([level]) => level), ['error', 'warning']);
});

test('漏写按当前两项模式分别标红，同时缺失合并提醒，普通警告不升级', () => {
    const st = { extensionSettings: { mvu_settings: {} }, powerUserSettings: { muyoo_dataTable: {} } };
    const raw = '<game>\n正文\n</game>';
    for (const [mvu, table, expected] of [
        [false, false, '本轮缺少 MVU 变量更新和填表指令'],
        [true, false, '本轮缺少填表指令'],
        [false, true, '本轮缺少 MVU 变量更新'],
        [true, true, ''],
    ]) {
        st.extensionSettings.mvu_settings.更新方式 = mvu ? '额外模型解析' : '随AI输出';
        st.powerUserSettings.muyoo_dataTable.step_by_step = table;
        const cfg = { ...auxiliaryModes(st), hasMvuState: true };
        const result = normalizeOutput(raw, cfg);
        assert.equal(result.changed, false);
        assert.equal(updateAlert(result.warnings), expected);
        assert.equal(updateAlert(validateOutput(raw, cfg)), expected);
    }
    assert.equal(updateAlert(['<game> 未闭合。']), '');
});

test('只认真实顶层更新块，补齐后红色提醒消失', () => {
    const cfg = { hasMvuState: true, hasTableState: true };
    const raw = '<game>示例 `<tableEdit>`</game><comment>`<update>`</comment>';
    const table = '<tableEdit><!--insertRow(0,{0:"示例"})--></tableEdit>';
    const mvu = '<update>_.set("score", 1)</update>';
    assert.deepEqual(normalizeOutput(raw, cfg).warnings, [MISSING_MVU_WARNING, MISSING_TABLE_WARNING]);
    assert.deepEqual(normalizeOutput(raw + table, cfg).warnings, [MISSING_MVU_WARNING]);
    assert.deepEqual(normalizeOutput(raw + mvu, cfg).warnings, [MISSING_TABLE_WARNING]);
    assert.equal(updateAlert(validateOutput(raw + mvu + table, cfg)), '');
    assert.equal(updateAlert(normalizeOutput('  ', cfg).warnings), '');
});

test('没有启用表格写入或没有可用表时不催填表，无变量树时不催 MVU', () => {
    for (const context of [
        {},
        { powerUserSettings: { muyoo_dataTable: { isExtensionAble: false } } },
        { powerUserSettings: { muyoo_dataTable: { isAiWriteTable: false } } },
        { chatMetadata: { sheets: [{ enable: false }] } },
        { chatMetadata: { sheets: [{ enable: true }] }, extensionSettings: { disabledExtensions: ['third-party/st-memory-enhancement'] } },
    ]) {
        assert.equal(updateAlert(normalizeOutput('<game>正文</game>', auxiliaryModes(context)).warnings), '');
    }
    const active = auxiliaryModes({ chatMetadata: { sheets: [{ enable: true }] } });
    assert.deepEqual(normalizeOutput('正文', active).warnings, [MISSING_TABLE_WARNING]);
});

test('实时切换独立填表及当前角色 MVU 模式，诊断只放宽由后台生成的块', () => {
    const st = { extensionSettings: { mvu_settings: { 更新方式: '随AI输出' } }, powerUserSettings: { muyoo_dataTable: { step_by_step: false } } };
    const sample = { order: ['game', 'updatevariable', 'tableedit', 'summary'], mvu: [['updatevariable', 'json-patch']] };
    const raw = '<game>例文</game>';
    const config = () => ({ ...auxiliaryModes(st), hasMvuState: true, formatProfile: sample });
    assert.ok(validateOutput(raw, config()).some(warning => warning.includes('<tableedit>')));
    assert.ok(normalizeOutput(raw, config()).warnings.includes(MISSING_MVU_WARNING));
    st.extensionSettings.mvu_settings.更新方式 = '额外模型解析';
    Object.assign(st.powerUserSettings.muyoo_dataTable, { step_by_step: true, step_by_step_use_main_api: false });
    assert.deepEqual(validateOutput(raw, config()), ['格式样本要求的 <summary> 缺失。']);
    assert.ok(!normalizeOutput(raw, config()).warnings.includes(MISSING_MVU_WARNING));
    assert.equal(auxiliaryModes(st, { querySelector: () => ({ value: '随AI输出' }) }).mvuExternal, false);
    st.powerUserSettings.muyoo_dataTable.step_by_step = false;
    assert.ok(validateOutput(raw, config()).some(warning => warning.includes('<tableedit>')));
    st.extensionSettings.mvu_settings.更新方式 = '随AI输出';
    assert.ok(normalizeOutput(raw, config()).warnings.includes(MISSING_MVU_WARNING));
});

test('三个独立通道按聊天楼层候选互斥，冷却后可重试，另轮不受影响', async () => {
    let now = 0;
    const gates = createRoundCoordinator(() => now);
    const st = { chatId: 'test', chat: [{ mes: 'a' }, { mes: 'b', swipe_id: 2 }] };
    const target = messageRound(st, 1);
    for (const lane of ['mvu', 'table', 'replytidy']) {
        const release = gates.acquire(lane, target);
        assert.ok(release);
        assert.equal(gates.acquire(lane, target), null);
        let settled = false;
        const pending = gates.settled(lane, target).then(() => { settled = true; });
        assert.ok(!settled);
        const releaseOther = gates.acquire(lane, messageRound(st, 0));
        assert.ok(releaseOther);
        releaseOther();
        release();
        await pending;
        assert.ok(settled);
        assert.equal(gates.acquire(lane, target), null);
    }
    assert.equal(gates.isSilent(target), false);
    gates.refreshing(target, () => assert.equal(gates.isSilent(target), true));
    assert.equal(gates.isSilent(target), false);
    now = 4001;
    assert.ok(gates.acquire('table', target));
    st.chat[1].swipe_id++;
    assert.equal(sameRound(st, target), false);
    assert.ok(gates.acquire('table', messageRound(st, 1)));
});

test('MVU 入口忽略缺少生成类型的重绘和双重事件，实际请求携带楼层和思考强度', async () => {
    const host = {};
    const st = { chatId: 'simulated', chat: [{ mes: '<game>正文</game>', swipe_id: 3 }], extensionSettings: {
        mvu_settings: { 更新方式: '额外模型解析', 额外模型解析配置: { 模型来源: '自定义', 密钥: 'replytidy-profile:fake' } },
        'st-output-normalizer': { mvuThinking: 'low' },
    } };
    const gates = createRoundCoordinator();
    installMvuRoundBridge(() => st, gates, host);
    const listeners = new Map();
    const frame = {
        tavern_events: { MESSAGE_RECEIVED: 'received', CHARACTER_MESSAGE_RENDERED: 'rendered' },
        eventOn: (event, callback) => listeners.set(event, callback), eventRemoveListener: event => listeners.delete(event),
        getButtonEvent: name => name, addEventListener() {},
    };
    host[Symbol.for('st-output-normalizer.mvu-bridge')](frame);
    let count = 0;
    let finish;
    frame.eventOn('received', async () => {
        count++;
        const outgoing = { proxy_password: 'replytidy-profile:fake' };
        const send = host[Symbol.for('st-output-normalizer.mvu-transport')];
        send(outgoing);
        assert.deepEqual(outgoing.replytidy_round, { lane: 'mvu', chatId: 'simulated', messageId: 0, swipeId: 3 });
        assert.equal(outgoing.replytidy_thinking, 'low');
        assert.throws(() => send({ proxy_password: 'replytidy-profile:fake' }), /已发出/);
        await new Promise(resolve => { finish = resolve; });
    });
    const handler = listeners.get('received');
    await handler(0);
    const target = messageRound(st, 0);
    await gates.refreshing(target, () => handler(0, 'normal'));
    const first = handler(0, 'normal');
    await handler(0, 'normal');
    assert.equal(count, 1);
    finish();
    await first;
    await handler(0, 'normal');
    assert.equal(count, 1);
});

test('MVU 非阻塞请求的锁保持到真正的生成重绘完成', async () => {
    const host = {};
    const st = { chatId: 'simulated', chat: [{ mes: 'a' }], extensionSettings: { mvu_settings: { 更新方式: '额外模型解析' } } };
    const gates = createRoundCoordinator();
    installMvuRoundBridge(() => st, gates, host);
    const listeners = new Map();
    const frame = { tavern_events: { MESSAGE_RECEIVED: 'received', CHARACTER_MESSAGE_RENDERED: 'rendered' },
        eventOn: (event, callback) => listeners.set(event, callback), eventRemoveListener: event => listeners.delete(event),
        getButtonEvent: name => name, addEventListener() {} };
    host[Symbol.for('st-output-normalizer.mvu-bridge')](frame);
    let finishes = 0;
    frame.eventOn('received', () => frame.eventOn('rendered', () => { finishes++; }));
    await listeners.get('received')(0, 'normal');
    assert.ok(gates.busy('mvu', messageRound(st, 0)));
    await listeners.get('rendered')(0);
    assert.equal(finishes, 0);
    await listeners.get('rendered')(0, 'normal');
    assert.equal(finishes, 1);
    assert.ok(!gates.busy('mvu', messageRound(st, 0)));
});

test('填表只解析正文，不把思考当命令，并报告截断及结构错误', () => {
    const content = '<tableEdit><!--\ninsertRow(0, {"0":"文本（含括号）",\n"1":"带\\"引号"});\n--></tableEdit>';
    const raw = { choices: [{ finish_reason: 'stop', message: { content, reasoning_content: 'deleteRow(0, 0)' } }] };
    const commands = parseTableReply(tableReplyContent(raw));
    assert.deepEqual(commands.map(cmd => cmd.type), ['insert']);
    validateTableTargets(commands, [{ getRowCount: () => 1, hashSheet: [['', '', '']] }]);
    assert.throws(() => validateTableTargets(commands, []), /不存在或未启用/);
    assert.equal(parseTableReply('<tableEdit><!-- --></tableEdit>').length, 0);
    assert.throws(() => parseTableReply('普通正文'), /完整/);
    assert.throws(() => parseTableReply('<tableEdit>updateRow(0, 0, {"0":"a"})\nfoo()</tableEdit>'), /第 2 条/);
    assert.throws(() => tableReplyContent({ choices: [{ finish_reason: 'length', message: { content } }] }), /截断/);
    assert.throws(() => tableReplyContent({ choices: [{ message: { content: '', reasoning_content: 'thinking' } }] }), /只返回思考/);
});

test('兼容独立填表模板与方舟返回的无引号数字列名', () => {
    const raw = '<tableEdit>\n<!-- updateRow(0, 0, {0:"阴天"}) -->\n</tableEdit>';
    const [edit] = parseTableReply(raw);
    assert.deepEqual(edit, { type: 'update', action: { tableIndex: 0, rowIndex: 0, data: { 0: '阴天' } } });
});

test('混排数字列名和字符串列名，保留单元格里的冒号、括号和转义引号', () => {
    const value = '时间, 12:30；示例 {0:"晴天"}、) 及反斜杠\\';
    const raw = '<tableEdit><!--insertRow(1, { 0 : ' + JSON.stringify(value)
        + ', "1": 0,\n 12:"夜间"});deleteRow(2, 1)--></tableEdit>';
    const [insert, remove] = parseTableReply(raw);
    assert.deepEqual(insert.action.data, { 0: value, 1: 0, 12: '夜间' });
    assert.equal(remove.action.rowIndex, 1);
});

test('列名兼容不放行越界列、非法语句或不完整的后续指令', () => {
    const batch = '<tableEdit>updateRow(0,0,{9:"雨"})</tableEdit>';
    const sheets = [{ getRowCount: () => 2, hashSheet: [['', '']] }];
    assert.throws(() => validateTableTargets(parseTableReply(batch), sheets), /不存在的列/);
    assert.throws(() => parseTableReply('<tableEdit>insertRow(0,{0:"雨"})\nupdateRow(0,0,{1:})</tableEdit>'), /第 2 条/);
    assert.throws(() => parseTableReply('<tableEdit>updateRow(0,0,{0:foo()})</tableEdit>'), /无法解析/);
});

test('方舟六档按实测字段映射，未知提供商沿用自身默认', () => {
    assert.deepEqual(Object.values(THINKING_LEVELS), ['跟随默认', '关闭', '最低', '低', '中', '高']);
    assert.deepEqual(thinkingParameters('default', ark, model), {});
    assert.deepEqual(thinkingParameters('disabled', ark, model), { thinking: { type: 'disabled' } });
    for (const level of ['minimal', 'low', 'medium', 'high']) {
        assert.deepEqual(thinkingParameters(level, ark, model), { thinking: { type: 'enabled' }, reasoning_effort: level });
    }
    assert.deepEqual(thinkingParameters('high', 'https://example.invalid/', model), {});
});

test('ReplyTidy 与填表的保存配置请求把档位和楼层交给原生转发', async () => {
    const profile = { mode: 'cc', api: 'custom', id: 'example' };
    const st = { getRequestHeaders: () => ({}) };
    const sent = [];
    const fetch = async (path, request) => {
        if (path.endsWith('/replytidy-profile')) return Response.json({ profile_bound: true });
        sent.push(JSON.parse(request.body));
        return Response.json({ choices: [{ message: { content: 'OK' } }] });
    };
    await testConnection({ model, apiThinking: 'medium', requestProfile: (data, signal) => requestSavedConnection(st, profile, data, signal, fetch) });
    const round = { lane: 'table', chatId: 'fixture', messageId: 6, swipeId: 1 };
    await requestSavedConnection(st, profile, { model, replytidy_thinking: 'disabled', replytidy_round: round }, undefined, fetch);
    assert.equal(sent[0].replytidy_thinking, 'medium');
    assert.equal(sent[1].replytidy_thinking, 'disabled');
    assert.deepEqual(sent[1].replytidy_round, round);
});
