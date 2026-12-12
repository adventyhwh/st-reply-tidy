export function savedConnectionProfiles(context) {
    if (context.extensionSettings?.disabledExtensions?.includes('connection-manager')) return [];
    const profiles = context.extensionSettings?.connectionManager?.profiles;
    return (Array.isArray(profiles) ? profiles : []).filter(profile => profile?.id && profile?.name);
}

function fillConnectionSelect(select, context, selectedId, placeholder = '请选择已保存配置') {
    const profiles = savedConnectionProfiles(context);
    const options = [[placeholder, ''], ...profiles.map(profile => [profile.name, profile.id])];
    const next = JSON.stringify(options);
    if (select.dataset.options !== next) {
        select.replaceChildren(...options.map(([name, id]) => {
            const option = select.ownerDocument.createElement('option');
            option.value = id;
            option.textContent = name;
            return option;
        }));
        select.dataset.options = next;
    }
    select.value = selectedId || '';
}

export function bindConnectionSelect(select, getContext, getSelected, placeholder) {
    const refresh = () => fillConnectionSelect(select, getContext(), getSelected(), placeholder);
    // Refresh before the native picker opens. A pointer click can also deliver focus.
    let lastRefresh = -Infinity;
    const onOpen = () => {
        const now = performance.now();
        if (now - lastRefresh < 150) return;
        lastRefresh = now;
        refresh();
    };
    select.addEventListener('focus', onOpen);
    select.addEventListener('pointerdown', onOpen);
    refresh();
    return refresh;
}

export function addSavedConnectionPicker(anchor, { context, currentId, onSelect, manualLabel }) {
    const doc = anchor.ownerDocument;
    const label = doc.createElement('label');
    label.className = 'son-connection-picker';
    label.textContent = '从酒馆已保存 API 配置选择';
    const select = doc.createElement('select');
    select.className = 'text_pole';
    const status = doc.createElement('small');
    status.setAttribute('role', 'status');
    label.append(select, status);
    anchor.before(label);
    const refresh = bindConnectionSelect(select, context, currentId, manualLabel);
    select.addEventListener('change', async () => {
        const id = select.value;
        const profile = savedConnectionProfiles(context()).find(item => item.id === id);
        select.disabled = true;
        status.textContent = '';
        try {
            if (id) {
                if (!profile || profile.mode !== 'cc' || profile.api !== 'custom') {
                    throw new Error('请选择自定义聊天补全配置。');
                }
                if (!await verifyConnectionBinding(context(), id, AbortSignal.timeout(10000))) {
                    throw new Error('当前酒馆未启用已保存配置的精确密钥绑定。');
                }
            }
            await onSelect(profile);
            if (profile) status.textContent = '已选择 ' + profile.name + '，密钥由酒馆服务端提供。';
        } catch (error) {
            status.textContent = error.message;
        } finally {
            refresh();
            select.disabled = false;
        }
    });
    return label;
}

const nativeEndpoint = '/api/backends/chat-completions';

import { thinkingParameters } from './thinking.js';

export function legacyProfileReference(id) {
    return `replytidy-profile:${id}`;
}

async function verifyConnectionBinding(context, id, signal, fetchImpl = globalThis.fetch) {
    const response = await fetchImpl(nativeEndpoint + '/replytidy-profile', {
        method: 'POST', headers: context.getRequestHeaders(), credentials: 'same-origin',
        signal, body: JSON.stringify({ profile_id: id }),
    });
    if (response.status === 404) return false;
    const data = await response.json();
    if (!response.ok || !data.profile_bound) throw new Error(data.error?.message || '无法读取该连接配置的绑定。');
    return true;
}

export async function requestSavedConnection(context, profile, payload, signal, fetchImpl = globalThis.fetch) {
    if (profile.mode !== 'cc') throw new Error('请选择聊天补全配置。');
    const post = (path, body) => fetchImpl(nativeEndpoint + path, {
        method: 'POST', headers: context.getRequestHeaders(), credentials: 'same-origin',
        signal, body: JSON.stringify(body),
    });
    if (profile.api === 'custom') {
        const { replytidy_thinking: thinking, replytidy_round: round, ...request } = payload;
        // SillyTavern 1.16's original request service silently uses the active key.
        // Verify that the server can bind the exact saved key before sending chat data.
        if (await verifyConnectionBinding(context, profile.id, signal, fetchImpl)) {
            return post('/generate', { ...request, ...(thinking ? { replytidy_thinking: thinking } : {}),
                ...(round ? { replytidy_round: round } : {}), replytidy_profile_id: profile.id });
        }
        const secrets = await fetchImpl('/api/secrets/read', {
            method: 'POST', headers: context.getRequestHeaders(), credentials: 'same-origin', signal, body: '{}',
        });
        const entries = secrets.ok ? (await secrets.json()).api_key_custom : null;
        const active = Array.isArray(entries) ? entries.find(entry => entry.active) : null;
        if (!secrets.ok || !Array.isArray(entries) || (active?.id ?? '') !== (profile['secret-id'] || '')) {
            throw new Error('当前酒馆不能单独使用这份配置的密钥。请选择手动填写，或在主连接中启用同一份配置。');
        }
        const params = thinkingParameters(thinking, profile['api-url'], request.model);
        return post('/generate', { ...request, chat_completion_source: 'custom', custom_url: profile['api-url'],
            ...(Object.keys(params).length ? { custom_include_body: JSON.stringify(params) } : {}) });
    }

    throw new Error('当前版本只支持复用自定义 OpenAI 兼容连接。此配置可改用手动填写。');
}
