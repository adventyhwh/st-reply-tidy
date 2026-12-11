import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repairTimeoutSeconds, repairWithLlm } from '../llm-repair.js';
import { extractFormatProfile, normalizeOutput } from '../normalizer.js';
import { renderFormatSkeleton } from '../format-profile.js';
import { validateOutput } from '../validator.js';
import { createMvuContextCache, removedMvuPaths } from '../mvu-fixer.js';

const api = { baseUrl: 'https://example.invalid/v1', model: 'example' };
const jsonReply = content => Response.json({ choices: [{ message: { content } }] });
const patch = ops => '<UpdateVariable>\n<JSONPatch>' + JSON.stringify(ops) + '</JSONPatch>\n</UpdateVariable>';

test('闭合思考内容从副 API 请求剔除，恢复时保留换行和零宽字符', async () => {
    const secret = '\n这是思考秘文 _\u200c.set(真)\n有第二行\n';
    const raw = '<think_nya>' + secret + '</think_nya><game>正文内容</game>';
    const result = await repairWithLlm(raw, api, {}, async (_url, request) => {
        const sent = JSON.parse(request.body).messages[1].content;
        assert.equal(sent, '<think_nya>[[THINK_BODY_PLACEHOLDER]]</think_nya><game>正文内容</game>');
        return jsonReply(sent);
    });
    assert.ok(result.normalized.includes('<think_nya>' + secret + '</think_nya>'));
    assert.doesNotMatch(result.normalized, /PLACEHOLDER/);
    await assert.rejects(repairWithLlm(raw, api, {}, async () => jsonReply('<game>正文内容</game>')), /遗漏或移动了思考占位符/);
});

test('SSE 字节任意切片，正确拼接中文片段和接收进度', async () => {
    const frames = [
        { choices: [{ delta: { content: '<game>汉' } }] },
        { choices: [{ delta: { content: '字</game>' }, finish_reason: 'stop' }] },
    ];
    const wire = ': keep-alive\r\n\r\n' + frames.map(frame => 'data: ' + JSON.stringify(frame) + '\r\n\r\n').join('')
        + 'data: [DONE]\r\n\r\n';
    const bytes = new TextEncoder().encode(wire);
    const progress = [];
    const result = await repairWithLlm('<game>汉字</game>', api, {}, async () => new Response(new ReadableStream({
        start(controller) {
            for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.slice(i, i + 2));
            controller.close();
        },
    }), { headers: { 'Content-Type': 'text/event-stream' } }), { onProgress: count => progress.push(count) });
    assert.equal(result.normalized, '<game>\n汉字\n</game>');
    assert.deepEqual(progress, [7, 15]);
    assert.equal(result.requiresConfirmation, false);
});

test('嵌套的思考标签也被遮住，伪装成 SSE 的普通 JSON 可正常读取', async () => {
    const raw = '<game><details><summary>可见</summary><think_nya>极短隐私</think_nya></details></game>';
    const result = await repairWithLlm(raw, api, {}, async (_url, options) => {
        const text = JSON.parse(options.body).messages[1].content;
        assert.doesNotMatch(text, /极短隐私/);
        assert.match(text, /THINK_BODY_PLACEHOLDER/);
        return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }),
            { headers: { 'Content-Type': 'text/event-stream' } });
    });
    assert.ok(result.normalized.includes('<think_nya>极短隐私</think_nya>'));
});

test('等待默认 120 秒，SSE 读取期间取消时终止请求且没有候选结果', async () => {
    assert.equal(repairTimeoutSeconds(undefined), 120);
    assert.equal(repairTimeoutSeconds('240'), 240);
    const abort = new AbortController();
    let cancelled = false;
    const reply = repairWithLlm('<game>正文</game>', api, {}, async () => new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"<game>"}}]}\n\n'));
        },
        cancel() { cancelled = true; },
    }), { headers: { 'Content-Type': 'text/event-stream' } }), { signal: abort.signal, onProgress: () => abort.abort() });
    await assert.rejects(reply, error => error.code === 'cancelled');
    assert.equal(cancelled, true);
});

test('连续长行、连续句群和四十字隔段复读去重，短句原样保留', () => {
    const longLine = '今天早上我们都会准时到达校门口';
    const lineWithWideSpace = '这是一条 带空格也应该识别的长行文字';
    const sentence = '我们会在第二个路口准时碰头。';
    const pair = '她向前走几步。他跟了上去。';
    const paragraph = '她握住门把手停下来望着眼前那条熟悉的街道看见很久以前留下的灯光已经亮起于是决定在这里稍等片刻';
    const game = [longLine + '\n' + longLine, lineWithWideSpace + '\n' + lineWithWideSpace.replace(' ', '\u3000'),
        paragraph, '嗯。嗯。', paragraph].join('\n\n');
    const raw = '<game>' + game + '</game><summary>' + sentence + sentence + '</summary><comment>' + pair + pair + '</comment>';
    const repaired = normalizeOutput(raw);
    const expected = [longLine, lineWithWideSpace, paragraph, '嗯。嗯。'].join('\n\n');
    assert.equal(repaired.normalized, '<game>\n' + expected + '\n</game>\n\n<summary>' + sentence + '</summary>\n<comment>' + pair + '</comment>');
    assert.equal(repaired.changes.filter(change => change.startsWith('去重｜')).length, 5);
    assert.equal(normalizeOutput(repaired.normalized).changed, false);
    assert.ok(normalizeOutput(raw, { enableDedup: false }).normalized.includes(sentence + sentence));
});

test('格式样本仅存规则，识别自定义标签并按样本顺序、空行和嵌套规则校准', async () => {
    const sample = '<summary>剧情秘文甲</summary>\n<custom-log>对白秘文乙</custom-log>\n\n\n'
        + '<game>\n正文秘文丙<details><summary>内心秘文丁</summary></details>\n</game>\n'
        + patch([{ op: 'replace', path: '/私人路径', value: '变量秘文戊' }]);
    const profile = extractFormatProfile(sample);
    const stored = JSON.stringify(profile);
    for (const secret of ['秘文', '私人路径']) assert.ok(!stored.includes(secret));
    assert.deepEqual(profile.order, ['summary', 'custom-log', 'game', 'updatevariable']);
    assert.deepEqual(profile.nested, ['details', 'details>summary']);
    assert.deepEqual(profile.mvu, [['updatevariable', 'json-patch']]);
    const cfg = { formatProfile: profile };
    const next = '<game>正文<details><summary>内心</summary></details></game><custom-log>说明</custom-log><summary>短摘要</summary>'
        + patch([]);
    const result = normalizeOutput(next, cfg);
    assert.equal(result.normalized, '<summary>短摘要</summary>\n<custom-log>说明</custom-log>\n\n\n'
        + '<game>\n正文<details><summary>内心</summary></details>\n</game>\n' + patch([]));
    assert.deepEqual(validateOutput(result.normalized, cfg), []);
    assert.ok(validateOutput('<game>正文</game>', cfg).some(line => line.includes('custom-log') && line.includes('缺失')));
    assert.match(renderFormatSkeleton(profile), /<custom-log>\[内容\]<\/custom-log>/);
    await repairWithLlm(next, api, cfg, async (_url, option) => {
        const prompt = JSON.parse(option.body).messages[0].content;
        assert.match(prompt, /<custom-log>\[内容\]/);
        assert.doesNotMatch(prompt, /秘文|私人路径/);
        return jsonReply(next);
    });
});

test('真实删除历史只为曾存在的节点补建一次，路径缓存复用且按新楼层增量刷新', () => {
    const root = '/现场节点/节点甲';
    const unknown = '/现场节点/节点乙/状态文字';
    const snapshot = { 状态文字: '离场前', 积分: 23, 细节: { 类别: '普通' } };
    const existing = { stat_data: { 现场节点: { 节点甲: snapshot } } };
    const absent = { stat_data: { 现场节点: {} } };
    let firstReads = 0;
    let calls = 0;
    const chat = [
        { mes: '', get variables() { firstReads++; return existing; } },
        { mes: patch([{ op: 'remove', path: root }]), variables: absent },
        { mes: '' },
    ];
    const cache = createMvuContextCache(row => { calls++; return removedMvuPaths(row); }, () => null);
    const ctx = { chatId: 'demo', chat };
    const config = cache.read(ctx, 2, 'current');
    const visits = firstReads;
    assert.equal(cache.read(ctx, 2, 'current'), config);
    assert.equal(firstReads, visits);
    chat.push({ mes: '' });
    cache.read(ctx, 3, 'next');
    assert.equal(firstReads, visits);
    assert.equal(calls, 2);
    const update = [
        { op: 'replace', path: root + '/状态文字', value: '返场' },
        { op: 'delta', path: root + '/积分', value: 2 },
        { op: 'replace', path: unknown, value: '无' },
    ];
    const raw = '<game>正文</game>' + patch(update);
    const result = normalizeOutput(raw, config);
    const emitted = JSON.parse(/<JSONPatch>([\s\S]*?)<\/JSONPatch>/.exec(result.normalized)[1]);
    assert.deepEqual(emitted, [{ op: 'add', path: root, value: snapshot }, ...update]);
    assert.ok(result.changes.some(item => item.includes('离场前快照') && item.includes(root)));
    assert.ok(result.warnings.some(item => item.includes('节点乙') && item.includes('不存在')));
    assert.equal(normalizeOutput(result.normalized, config).changed, false);
    assert.doesNotMatch(normalizeOutput(raw, { ...config, enableMvuReviveRemoved: false }).normalized, /"op":"add"/);
    assert.doesNotMatch(normalizeOutput(raw, { ...config, mvuPaths: [] }).normalized, /"op":"add"/);
});
