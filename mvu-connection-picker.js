import { addSavedConnectionPicker, legacyProfileReference } from './connection-profiles.js';
import { addThinkingSelect } from './thinking.js';

const endpointSelector = '.mvu-field-grid input[placeholder="http://localhost:1234/v1"]';
const referencePrefix = legacyProfileReference('');

function updateField(field, text) {
    field.value = text;
    field.dispatchEvent(new Event('input', { bubbles: true }));
}

export function mountMvuConnectionPicker(context, testConnection, getThinking, setThinking) {
    const root = document.querySelector('#extensions_settings2');
    if (!root) return;
    let mountedGrid;
    let picker;
    const mount = () => {
        const endpoint = root.querySelector(endpointSelector);
        const grid = endpoint?.closest('.mvu-field-grid');
        if (grid === mountedGrid) return;
        picker?.remove();
        mountedGrid = grid;
        if (!grid) return;
        const key = grid.querySelector('input[type="password"]');
        const model = grid.querySelector('.mvu-model-select input[type="text"]');
        if (!key || !model) return;
        const currentId = () => key.value.startsWith(referencePrefix) ? key.value.slice(referencePrefix.length) : '';
        picker = addSavedConnectionPicker(grid, {
            context, currentId, manualLabel: '手动填写外部 API',
            onSelect(profile) {
                if (profile) {
                    updateField(endpoint, profile['api-url']);
                    updateField(key, legacyProfileReference(profile.id));
                    updateField(model, profile.model || '');
                } else if (currentId()) {
                    updateField(key, '');
                }
            },
        });
        picker.dataset.mvuSavedConnection = '';
        addThinkingSelect(picker, getThinking(), setThinking);
        const test = document.createElement('button');
        test.type = 'button';
        test.className = 'menu_button';
        test.textContent = '测试此连接配置';
        const result = document.createElement('small');
        result.setAttribute('role', 'status');
        test.addEventListener('click', async () => {
            test.disabled = true;
            result.textContent = '正在测试…';
            try {
                await testConnection(currentId(), model.value);
                result.textContent = '连接成功。';
            } catch (error) {
                result.textContent = error.message;
            } finally {
                test.disabled = false;
            }
        });
        picker.append(test, result);
    };
    const observer = new MutationObserver(mount);
    observer.observe(root, { subtree: true, childList: true });
    mount();
}
