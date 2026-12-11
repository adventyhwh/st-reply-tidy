import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatRepairError, RepairError, repairWithLlm, testConnection } from '../llm-repair.js';

const settings = { baseUrl: 'https://example.invalid/v1', model: 'example', apiKey: 'private-fixture-key' };

test('副 API HTTP 错误包含中文原因、状态及脱敏响应', async () => {
    const cases = [[401, /API Key/], [403, /权限/], [404, /核对地址/], [429, /额度/], [503, /服务端出错/]];
    for (const [status, explanation] of cases) {
        await assert.rejects(testConnection(settings, async () =>
            new Response('failed Bearer private-fixture-key, echo private-fixture-key', { status })), error => {
            const formatted = formatRepairError(error, settings.apiKey);
            assert.match(formatted.message, new RegExp('HTTP ' + status));
            assert.match(formatted.advice, explanation);
            assert.match(formatted.raw, new RegExp('HTTP ' + status));
            assert.match(formatted.raw, /已隐藏/);
            assert.doesNotMatch(formatted.raw, /private-fixture-key/);
            return true;
        });
    }
});

test('副 API 区分配置缺失、非 JSON、空内容、网络与超时', async () => {
    await assert.rejects(testConnection({ ...settings, baseUrl: '' }), error =>
        error.code === 'config' && /高级设置/.test(formatRepairError(error).advice));
    const cases = [
        [() => new Response('<html>login</html>'), 'json', /聊天补全接口/, /login/],
        [() => Response.json({ choices: [{ message: { content: '   ' } }] }), 'empty', /兼容性/, /choices/],
        [() => { throw new TypeError('Failed to fetch'); }, 'network', /CORS/, /Failed to fetch/],
        [() => { throw new DOMException('Read timed out', 'TimeoutError'); }, 'timeout', /等待时限/, /Read timed out/],
    ];
    for (const [fetchImpl, code, advice, raw] of cases) {
        await assert.rejects(testConnection(settings, fetchImpl), error => {
            const detail = formatRepairError(error);
            assert.equal(error.code, code);
            assert.match(detail.advice, advice);
            assert.match(detail.raw, raw);
            return true;
        });
    }
});

test('正文缩水结果需要确认，错误详情给出查看对比的说明', async () => {
    const result = await repairWithLlm('<game>一二三四五六七八</game>', settings, {}, async () =>
        Response.json({ choices: [{ message: { content: '<game>一二</game>' }, finish_reason: 'stop' }] }));
    assert.equal(result.protection, 'shrink');
    assert.equal(result.requiresConfirmation, true);
    const formatted = formatRepairError(new RepairError('shrink', '正文缩水超过 25%', { response: result.warnings.join('\n') }));
    assert.match(formatted.advice, /改前和改后/);
    assert.match(formatted.raw, /由 8 字符缩至 2 字符/);
});
