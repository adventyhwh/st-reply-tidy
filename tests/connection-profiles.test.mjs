import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyProfileReference, requestSavedConnection, savedConnectionProfiles } from '../connection-profiles.js';
import { repairWithLlm, testConnection } from '../llm-repair.js';
import { rerunVariablePatch } from '../variable-rerun.js';

const profile = { id: 'saved-id', name: '测试连接', mode: 'cc', api: 'custom', 'api-url': 'https://example.invalid/v3', model: 'old', 'secret-id': 'vault-id' };
const st = {
    extensionSettings: { connectionManager: { profiles: [profile] } },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'fixture' }),
};

test('每次取得实时连接列表，停用连接管理器时不给出旧配置', () => {
    assert.deepEqual(savedConnectionProfiles(st), [profile]);
    assert.deepEqual(savedConnectionProfiles({ extensionSettings: { ...st.extensionSettings, disabledExtensions: ['connection-manager'] } }), []);
    assert.equal(legacyProfileReference(profile.id), 'replytidy-profile:saved-id');
});

test('测试连接用酒馆后端发送短探针，模型覆盖生效且不在浏览器传送密钥或真实上游地址', async () => {
    const calls = [];
    await testConnection({ model: 'override', requestProfile: (payload, signal) => requestSavedConnection(st, profile, payload, signal, async (path, init) => {
        calls.push({ path, payload: JSON.parse(init.body), signal: init.signal, headers: init.headers });
        if (path.endsWith('/replytidy-profile')) return Response.json({ profile_bound: true });
        return Response.json({ choices: [{ message: { content: 'OK' } }] });
    }) });
    assert.equal(calls[0].payload.profile_id, profile.id);
    assert.deepEqual(calls[1].payload, { model: 'override', messages: [{ role: 'user', content: '仅回复 OK。' }],
        temperature: 0, stream: false, max_tokens: 64, replytidy_profile_id: profile.id });
    assert.equal(calls[1].headers['X-CSRF-Token'], 'fixture');
    assert.equal(calls[1].signal, calls[0].signal);
});

test('旧后端的非活动密钥禁止发送，避免借用主对话的密钥', async () => {
    const calls = [];
    await assert.rejects(requestSavedConnection(st, profile, { model: 'fixture' }, undefined, async path => {
        calls.push(path);
        if (path.endsWith('/replytidy-profile')) return new Response(null, { status: 404 });
        return Response.json({ api_key_custom: [{ id: 'different', active: true }] });
    }), /不能单独使用/);
    assert.equal(calls.length, 2);
});

test('连接配置的 SSE 维修保留进度，普通 JSON 可以补跑变量', async () => {
    const progress = [];
    const settings = { model: 'fixture', requestProfile: async (payload, signal) => {
        assert.equal(signal.aborted, false);
        assert.equal(payload.stream, true);
        if (payload.messages[0].content.startsWith('你负责')) {
            return Response.json({ choices: [{ message: { content: '<UpdateVariable><JSONPatch>[{"op":"replace","path":"/x","value":2}]</JSONPatch></UpdateVariable>' } }] });
        }
        return new Response('data: {"choices":[{"delta":{"content":"<game>合成正文"}}]}\n\ndata: {"choices":[{"delta":{"content":"</game>"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } });
    } };
    const raw = '<game>合成正文</game>';
    const format = await repairWithLlm(raw, settings, {}, undefined, { onProgress: count => progress.push(count) });
    assert.equal(format.normalized, '<game>\n合成正文\n</game>');
    assert.equal(progress.length, 2);
    const rerun = await rerunVariablePatch(raw, { stat_data: { x: 0 } }, settings);
    assert.ok(rerun.normalized.startsWith(raw + '\n\n<UpdateVariable>'));
    assert.match(rerun.update, /"value":2/);
});

test('连接配置的探针可以取消，原生代理错误状态仍可诊断', async () => {
    const controller = new AbortController();
    const running = testConnection({ model: 'fixture', requestProfile: (_, signal) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) }, undefined, { signal: controller.signal });
    controller.abort();
    await assert.rejects(running, { code: 'cancelled' });
    await assert.rejects(testConnection({ model: 'fixture', requestProfile: async () => Response.json({ error: 'fixture' }, { status: 429 }) }),
        { code: 'http', status: 429 });
});
