import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MVU_THOUGHT_WARNING, normalizeOutput } from '../normalizer.js';
import { validateOutput } from '../validator.js';
import { repairWithLlm, testConnection } from '../llm-repair.js';

test('game 开闭标签独占一行，正文字符原样保留', () => {
    const content = '  夜雨未停。\r\n  她低声说：“等一等。”  ';
    const result = normalizeOutput(`<game>${content}</game>`);
    assert.equal(result.normalized, `<game>\n${content}\n</game>`);
    assert.equal(result.changed, true);
    assert.ok(result.changes.length > 0);
});

test('把夹在面板之间的透传块前移，原相对顺序和内容不变', () => {
    const variable = '<UpdateVariable>\r\n  _\u200c.set("状态文字", 2);\r\n\t</UpdateVariable>';
    const table = '<tableEdit>\n<!-- insertRow(0, {0:"＜game＞\u200b"}) -->\n</tableEdit>';
    const raw = `<game>正文</game><options>A</options>${variable}${table}<summary>摘要</summary><comment>尾注</comment>`;
    assert.equal(normalizeOutput(raw).normalized,
        `<game>\n正文\n</game>\n\n${variable}\n\n${table}\n\n<options>A</options>\n<summary>摘要</summary>\n<comment>尾注</comment>`);
});

test('缺少 options 时，备用面板组前保留一个完整空行', () => {
    const result = normalizeOutput('<game>正文</game>\n<comment>尾注</comment>\n\n<summary>摘要</summary>');
    assert.equal(result.normalized, '<game>\n正文\n</game>\n\n<summary>摘要</summary>\n<comment>尾注</comment>');
    assert.equal(normalizeOutput('<summary>只有摘要</summary>').normalized, '\n\n<summary>只有摘要</summary>');
});

test('details 内嵌 summary 留在 game，顶层 summary 单独排列', () => {
    const details = '<details><summary>内心-角色名</summary><details><summary>回忆</summary>心声</details></details>';
    const result = normalizeOutput(`<game>${details}正文</game><summary>剧情总结</summary>`);
    assert.equal(result.normalized, `<game>\n${details}正文\n</game>\n\n<summary>剧情总结</summary>`);
    assert.deepEqual(validateOutput(result.normalized), []);
});

test('清理标签名零宽字符，原样保留思考和正文内零宽字符', () => {
    const thought = '_\u200c.set("例子", 1)；正文示例 <game>只是示例</game>。';
    const body = '一\u200b二\u200c三\u200d四\ufeff五';
    const result = normalizeOutput(`<\u200bthink_\u200dnya>${thought}</think_nya\ufeff><g\u200bame>${body}</ga\u200cme>`);
    assert.equal(result.normalized, `<think_nya>\n${thought}\n</think_nya><!--</think>-->\n\n<game>\n${body}\n</game>`);
});

test('原生 think 隐藏的 MVU 指令不会因规范别名而暴露', () => {
    const patch = '<UpdateVariable><JSONPatch>[{"op":"replace","path":"/test","value":1}]</JSONPatch></UpdateVariable>';
    for (const raw of [
        `<think>格式示例 ${patch}</think><game>正文</game>`,
        "<think>示例 _.set('test', 1);</think><game>正文</game>",
        `<think>缺失闭合<game>正文</game>${patch}`,
    ]) {
        const result = normalizeOutput(raw);
        assert.equal(result.normalized, raw);
        assert.equal(result.changed, false);
        assert.ok(result.warnings.includes(MVU_THOUGHT_WARNING));
        assert.ok(validateOutput(raw).includes(MVU_THOUGHT_WARNING));
    }
    assert.equal(normalizeOutput(`<think>常规推理</think><game>正文</game>${patch}`).changed, true);
});

test('移除 XML 外围围栏，规范全角括号和标签空格', () => {
    const result = normalizeOutput('```xml\r\n＜  game  ＞这个＜＞仍是正文。＜ / game ＞\r\n```\r\n');
    assert.equal(result.normalized, '<game>\n这个＜＞仍是正文。\n</game>');
    assert.ok(result.changes.includes('移除最外层 Markdown 代码围栏'));
});

test('补全未闭合块，把标签外段落按原始次序收入 game', () => {
    const result = normalizeOutput('开场。\n\n<game>场内。<options>选择 A<summary>摘要');
    assert.equal(result.normalized, '<game>\n开场。\n\n场内。\n</game>\n\n<options>选择 A</options>\n<summary>摘要</summary>');
    assert.deepEqual(result.warnings, ['<game> 未闭合。', '<options> 未闭合。', '<summary> 未闭合。']);
});

test('完整清洗后的输出严格幂等，思考闭合注释恰好一份', () => {
    const first = normalizeOutput('<report_nya~>思考</report_nya>\n<!--</think>--><!--</think>--><game>正文</game><status /><comment>评语</comment>');
    const second = normalizeOutput(first.normalized);
    assert.equal(second.normalized, first.normalized);
    assert.equal(second.changed, false);
    assert.deepEqual(second.changes, []);
    assert.equal(first.normalized.match(/<!--<\/think>-->/g).length, 1);
});

test('自定义透传块支持双标签、自闭合和带尖括号的引号属性', () => {
    const custom = `<CustomBlock data-value="a > b">\n  Ａ\u200c＜ summary ＞ &lt;tag&gt;\r\n</CustomBlock>`;
    const selfClosing = `<StatusPlaceHolderImpl name='值＞' />`;
    const config = { protectedTags: 'CustomBlock, status' };
    const first = normalizeOutput(`<options>选择</options>${custom}${selfClosing}<game>故事</game>`, config);
    assert.equal(first.normalized, `<game>\n故事\n</game>\n\n${custom}\n\n${selfClosing}\n\n<options>选择</options>`);
    assert.equal(normalizeOutput(first.normalized, config).changed, false);
});

test('思考未闭合时在正文边界补全，透传块未闭合时保持余下字符不变', () => {
    const payload = '原指令\u200c<data><summary>例文</summary>\r\n';
    const result = normalizeOutput(`<think>推理 _\u200c.set(<game>正文</game><update>${payload}`);
    assert.equal(result.normalized, `<think_nya>\n推理 _\u200c.set(\n</think_nya><!--</think>-->\n\n<game>\n正文\n</game>\n\n<update>${payload}</update>`);
    assert.deepEqual(result.warnings, ['<think_nya> 未闭合。', '<update> 未闭合。']);
    assert.equal(normalizeOutput(result.normalized).changed, false);
});

test('保护正文内的 Markdown 代码、HTML 注释和完整的行尾换行', () => {
    const body = '`<summary>行内</summary>`\n\n```html\n<options>示例</options>\n```\n<!--<comment>注释</comment>-->\n\n';
    const result = normalizeOutput(`<game>\n${body}</game><options>真实选项</options>`);
    const protectedBody = body.replace(/<(?=\/?(?:summary|options)>)/g, '<\u200B');
    assert.equal(result.normalized, `<game>\n${protectedBody}</game>\n\n<options>真实选项</options>`);
    assert.equal(normalizeOutput(result.normalized).changed, false);
});

test('comment 中行内代码、不同长度反引号与围栏内的标签字样不拆面板', () => {
    const prose = '提到了 `<summary>` 和 `<options>`，也举了 `` `</comment>` `` 的例子。';
    const fenced = '```html\n<summary>示例</summary><options>示例</options>\n````';
    const comment = '<comment>' + prose + '\n' + fenced + '\n请保留。</comment>';
    const result = normalizeOutput('<game>正文</game><summary>真实摘要</summary>' + comment);
    const shield = text => text.replace(/<(?=(?:\/comment|\/?(?:summary|options))>)/g, '<\u200B');
    assert.equal(result.normalized, '<game>\n正文\n</game>\n\n<summary>真实摘要</summary>\n'
        + '<comment>' + shield(prose + '\n' + fenced) + '\n请保留。</comment>');
    assert.equal(normalizeOutput(result.normalized).changed, false);
    assert.equal(normalizeOutput('<comment>' + fenced + '</comment>').normalized, '\n\n<comment>' + shield(fenced) + '</comment>');
    assert.equal(normalizeOutput('<game>正文</game><comment>' + fenced + '</comment>').normalized,
        '<game>\n正文\n</game>\n\n<comment>' + shield(fenced) + '</comment>');
});

test('只屏蔽代码里的面板标记，原生面板正则可完整读到后续文本', () => {
    const thought = '<think_nya>举例 `<options>`</think_nya>';
    const raw = thought + '<game>正文 `</comment>`</game>'
        + '<options><option>1. 第一条</option></options><summary>提及 `<comment>`</summary>'
        + '<comment>提及 `<options>`、`</options>`、`</comment>`，这句不能被截断。</comment>';
    const { normalized, changes } = normalizeOutput(raw);
    assert.match(normalized, /`<\u200Boptions>`、`<\u200B\/options>`、`<\u200B\/comment>`/);
    assert.match(normalized, /<comment>[\s\S]*?这句不能被截断。<\/comment>$/);
    assert.equal((normalized.match(/<options>/g) ?? []).length, 1);
    assert.ok(changes.some(item => item.includes('防误触发分隔符')));
    assert.equal(normalizeOutput(normalized).changed, false);

    const payload = '<UpdateVariable><JSONPatch>[{"op":"replace","path":"/p","value":"`<options>`"}]</JSONPatch></UpdateVariable>';
    assert.ok(normalizeOutput('<game><details><summary>状态</summary>' + payload + '</details></game>').normalized.includes(payload));
});

test('思考和正文的 MVU 行内示例与真实更新块互不干扰', () => {
    const examples = ['UpdateVariable', 'Analyze', 'JSONPatch', '/analyze', 'StatusPlaceHolderImpl/'];
    const sample = examples.map(name => '`<' + name + '>`').join(' ');
    const patch = '<UpdateVariable><Analyze>说明</Analyze><JSONPatch>'
        + '[{"op":"replace","path":"/p","value":"`<JSONPatch>`"}]</JSONPatch></UpdateVariable>';
    const input = '<think_nya>' + sample + '</think_nya><game>这只是个例子 ' + sample + '</game>' + patch;
    const { normalized } = normalizeOutput(input);
    for (const name of examples) {
        assert.equal(normalized.split('`<\u200B' + name + '>`').length, 3);
    }
    assert.ok(normalized.includes(patch));
    assert.equal(normalizeOutput(normalized).changed, false);
    assert.ok(normalizeOutput(input, { enableMvuFix: false }).normalized.includes(sample));
});

test('三组不同 options 合成一组，保留首次出现的选项和首次顺序', () => {
    const reply = '<game>正文</game><options><option>1. 问候</option><option>2. 暂停</option></options>'
        + '<options><option>1. 暂停</option><option>2. 继续</option></options>'
        + '<options><option>7. 继续</option><option>8. 问候</option><option>9. 告别</option></options>';
    const { normalized } = normalizeOutput(reply);
    assert.equal((normalized.match(/<options>/g) ?? []).length, 1);
    assert.deepEqual(Array.from(normalized.matchAll(/<option>([^<]+)<\/option>/g), match => match[1]),
        ['1. 问候', '2. 暂停', '2. 继续', '9. 告别']);
});

test('整块与选项条目分别去重，保留第一份与有差异的透传块', () => {
    const panel = '<option>1. 保持沉默</option>\n<option>2. 保持沉默</option>\n<option>3. 开口问候</option>';
    const update = '<UpdateVariable><JSONPatch>[]</JSONPatch></UpdateVariable>';
    const raw = '<game>正文</game><options>' + panel + '</options><options> \n' + panel + ' </options>'
        + update + update + '<status type="a"/><status type="b"/>';
    const result = normalizeOutput(raw);
    assert.equal(result.normalized.match(/<options>/g).length, 1);
    assert.equal(result.normalized.match(/<option>/g).length, 2);
    assert.ok(result.normalized.includes('<option>1. 保持沉默</option>'));
    assert.ok(result.normalized.includes('<status type="a"/>\n\n<status type="b"/>'));
    assert.equal(result.normalized.match(/<UpdateVariable>/g).length, 1);
    assert.equal(result.changes.filter(x => x.startsWith('去重｜')).length, 3);
    assert.equal(normalizeOutput(result.normalized).changed, false);
    assert.equal(normalizeOutput(raw, { enableDedup: false }).normalized.match(/<option>/g).length, 6);
});

test('正文只去掉相邻的完全相同长段，保留短句、隔段重复和代码内重复', () => {
    const long = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰';
    const short = long.slice(1);
    const example = '```txt\n' + long + '\n\n' + long + '\n```';
    const raw = '<game>' + [long, long, long, short, short, long, example].join('\n\n') + '</game>';
    const result = normalizeOutput(raw);
    assert.equal(result.normalized, '<game>\n' + [long, short, short, long, example].join('\n\n') + '\n</game>');
    assert.equal(result.changes.filter(x => x.includes('正文复读')).length, 2);
    assert.equal(normalizeOutput(result.normalized).changed, false);
});

test('未闭合的正文围栏和思考注释仍可补齐外层标签并保持幂等', () => {
    const brokenGame = '<game>\n```html\n<update>围栏示例</update>';
    const brokenThought = '<think>推理 <!-- 未结束的注释';
    for (const input of [brokenGame, brokenThought]) {
        const result = normalizeOutput(input);
        assert.ok(result.warnings.some(warning => /未闭合/.test(warning)));
        assert.equal(normalizeOutput(result.normalized).changed, false);
    }
    assert.equal(normalizeOutput(brokenGame).normalized, `${brokenGame}\n</game>`);
    assert.equal(normalizeOutput(brokenThought).normalized, '<think_nya>\n推理 <!-- 未结束的注释\n</think_nya><!--</think>-->');
});

test('思考块和透传块中的成对同名标签留在各自原始负载内', () => {
    const example = '举例 <think>嵌套思考</think>，然后继续。';
    const protectedBlock = '<update>\n<update>示例</update>\n保持原样\n</update>';
    const result = normalizeOutput(`<think_nya>${example}</think_nya><game>正文</game>${protectedBlock}`);
    assert.equal(result.normalized, `<think_nya>\n${example}\n</think_nya><!--</think>-->\n\n<game>\n正文\n</game>\n\n${protectedBlock}`);
    assert.equal(normalizeOutput(result.normalized).changed, false);
});

test('无法稳定识别的嵌套保留原文并报告歧义', () => {
    const raw = '<details></game>';
    const result = normalizeOutput(raw);
    assert.equal(result.normalized, raw);
    assert.equal(result.changed, false);
    assert.ok(result.warnings.some(warning => warning.includes('存在歧义')));
});

test('诊断返回缺失、未闭合和面板排序警告', () => {
    const warnings = validateOutput('<summary>摘要</summary><status /><options>选择', { expectedBlocks: ['comment'] });
    for (const pattern of [/缺失 <game>/, /缺失 <comment>/, /<options> 未闭合/, /尾部面板顺序异常/, /尾部面板必须连续/]) {
        assert.ok(warnings.some(warning => pattern.test(warning)), `缺少诊断 ${pattern}`);
    }
});

const api = { baseUrl: 'https://example.invalid/v1/', apiKey: 'test-key', model: 'test-model' };
const completion = (content, finishReason = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason: finishReason }] });

test('副 API 不会绕过原生 think 的 MVU 指令保护', async () => {
    const raw = "<think>示例 _.set('test', 1);</think><game>正文</game>";
    let requests = 0;
    await assert.rejects(repairWithLlm(raw, api, {}, async () => {
        requests++;
        return completion(raw.replaceAll('think', 'think_nya'));
    }), /原生 <think>/);
    assert.equal(requests, 0);
});

test('副 API 使用兼容请求，修复结果再本地清洗并标记正文缩水', async () => {
    const raw = '<game>一二三四五六七八</game>';
    const result = await repairWithLlm(raw, api, {}, async (url, request) => {
        assert.equal(url, 'https://example.invalid/v1/chat/completions');
        assert.equal(request.headers.Authorization, 'Bearer test-key');
        const body = JSON.parse(request.body);
        assert.equal(body.model, 'test-model');
        assert.equal(body.temperature, 0);
        assert.equal(body.stream, true);
        assert.equal(body.messages[0].role, 'system');
        assert.match(body.messages[0].content, /严禁删改/);
        assert.deepEqual(body.messages[1], { role: 'user', content: raw });
        return completion('＜game＞一二三四五＜/game＞');
    });
    assert.equal(result.normalized, '<game>\n一二三四五\n</game>');
    assert.equal(result.requiresConfirmation, true);
    assert.ok(result.warnings.some(warning => warning.includes('超过 25%')));
});

test('副 API 禁止替换或重排透传块，恰好缩水 25% 不标记为超过 25%', async () => {
    const raw = '<game>一二三四</game><UpdateVariable>_\u200c.set("A", 1)</UpdateVariable>';
    await assert.rejects(repairWithLlm(raw, api, {}, async () => completion(raw.replace('"A", 1', '"A", 2'))), /改动了透传块/);
    const result = await repairWithLlm(raw, api, {}, async () => completion(raw.replace('四', '')));
    assert.ok(result.warnings.every(warning => !warning.includes('超过 25%')));
    assert.equal(result.requiresConfirmation, true); // 块内正文发生变化，需用户同意。
});

test('连接测试只发送短探针，支持完整 completions URL', async () => {
    const settings = { ...api, baseUrl: 'https://example.invalid/proxy/v1/chat/completions' };
    let sent = 0;
    await testConnection(settings, async (url, request) => {
        sent++;
        assert.equal(url, settings.baseUrl);
        assert.deepEqual(JSON.parse(request.body).messages, [{ role: 'user', content: '仅回复 OK。' }]);
        return completion('OK');
    });
    assert.equal(sent, 1);
});

test('回复完成事件先清洗再显示，避免重复保存且分别备份候选原文', async t => {
    const first = '<game>首个回复</game>';
    const second = '<game>替代回复</game>';
    const user = { is_user: true, mes: '<game>用户输入</game>' };
    const message = { mes: first, extra: {}, swipe_id: 0, swipes: [first, second], swipe_info: [{ extra: {} }, { extra: {} }] };
    const callbacks = new Map();
    const refreshes = [];
    let saves = 0;
    const st = {
        chat: [user, message],
        extensionSettings: { 'st-output-normalizer': { autoNormalize: true } },
        eventSource: { makeFirst: (event, listener) => callbacks.set(event, listener) },
        event_types: { MESSAGE_RECEIVED: 'received', CHARACTER_MESSAGE_RENDERED: 'rendered' },
        updateMessageBlock: (id, current) => refreshes.push([id, current.mes]),
        saveChat: async () => { saves++; },
    };
    for (const [name, value] of Object.entries({
        SillyTavern: { getContext: () => st },
        document: { readyState: 'loading', addEventListener() {} },
    })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, value });
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, name, previous);
            else delete globalThis[name];
        });
    }

    await import('../index.js');
    callbacks.get('received')(0, 'normal');
    assert.equal(user.mes, '<game>用户输入</game>');
    callbacks.get('received')(1, 'normal');
    assert.equal(message.mes, '<game>\n首个回复\n</game>');
    assert.equal(message.swipes[0], message.mes);
    assert.equal(message.extra.output_normalizer.raw, first);
    assert.equal(message.swipes[1], second);
    await callbacks.get('rendered')(1, 'normal');
    await callbacks.get('rendered')(1, 'normal');
    assert.deepEqual(refreshes, [[1, message.mes]]);
    assert.equal(saves, 1);
    message.mes += '\n新状态栏由另一扩展写入';
    await callbacks.get('rendered')(1, 'normal');
    assert.equal(saves, 1);
    assert.match(message.mes, /由另一扩展写入/);

    message.swipe_id = 1;
    message.mes = second;
    message.swipe_info[1].extra = structuredClone(message.extra); // 模拟核心复制上一候选的 extra。
    callbacks.get('received')(1, 'swipe');
    await callbacks.get('rendered')(1, 'swipe');
    assert.equal(saves, 2);
    assert.equal(message.extra.output_normalizer.raw, second);
    assert.equal(message.swipe_info[0].extra.output_normalizer.raw, first);
    assert.equal(message.swipe_info[1].extra.output_normalizer.raw, second);
    assert.equal(message.swipes[1], '<game>\n替代回复\n</game>');
});
