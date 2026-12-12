import { auxiliaryModes, messageRound, sameRound } from './round-coordinator.js';

const bridgeKey = Symbol.for('st-output-normalizer.mvu-bridge');
const transportKey = Symbol.for('st-output-normalizer.mvu-transport');

export function installMvuRoundBridge(context, rounds, host = globalThis) {
    const jobs = new Map();
    const extraMode = () => auxiliaryModes(context(), host.document).mvuExternal;

    host[transportKey] = body => {
        const st = context();
        const target = rounds.activeTarget('mvu', st.getCurrentChatId?.() ?? st.chatId ?? '');
        const job = target && jobs.get(target.key);
        if (!job || !sameRound(st, target)) return;
        const settings = st.extensionSettings?.mvu_settings?.额外模型解析配置;
        if (settings?.模型来源 !== '自定义' || typeof body?.proxy_password !== 'string' || body.proxy_password !== settings.密钥) return;
        if (job.sent) throw new Error('该楼层的 MVU 额外模型请求已发出。');
        job.sent = true;
        body.replytidy_round = { lane: 'mvu', chatId: target.chatId, messageId: target.messageId, swipeId: target.swipeId };
        body.replytidy_thinking = st.extensionSettings?.['st-output-normalizer']?.mvuThinking ?? 'disabled';
    };

    host[bridgeKey] = frame => {
        const on = frame.eventOn;
        const remove = frame.eventRemoveListener;
        const events = frame.tavern_events;
        if (!on || !events || !remove) return;
        const wrapped = new WeakMap();
        let job;
        const manual = () => ['重试额外模型解析', '增量校正额外模型解析'].map(name => frame.getButtonEvent?.(name));

        frame.eventOn = (event, listener) => {
            let handle;
            if (event === events.MESSAGE_RECEIVED || manual().includes(event)) {
                const fromGeneration = event === events.MESSAGE_RECEIVED;
                handle = async (...args) => {
                    if (!extraMode()) return listener(...args);
                    const st = context();
                    const id = fromGeneration ? args[0] : st.chat.findLastIndex(row => !row.is_user && !row.is_system);
                    if (fromGeneration && (!args[1] || args[1] === 'first_message')) return;
                    const target = messageRound(st, id);
                    if (!target || rounds.isSilent(target) || job) return;
                    const release = rounds.acquire('mvu', target);
                    if (!release) return;
                    const active = { target, waiting: false, sent: false };
                    active.finish = () => {
                        clearTimeout(active.expiry);
                        if (jobs.get(target.key) === active) jobs.delete(target.key);
                        if (job === active) job = undefined;
                        release();
                    };
                    active.expiry = setTimeout(active.finish, 180000);
                    job = active;
                    jobs.set(target.key, active);
                    try { return await listener(...args); }
                    catch (error) { active.finish(); throw error; }
                    finally { if (!active.waiting) active.finish(); }
                };
            } else if (event === events.CHARACTER_MESSAGE_RENDERED && job) {
                const active = job;
                active.waiting = true;
                handle = async (id, type, ...args) => {
                    if (Number(id) !== active.target.messageId || !type || rounds.isSilent(active.target)) return;
                    try { return await listener(id, type, ...args); }
                    finally { active.finish(); }
                };
            }
            if (!handle) return on(event, listener);
            wrapped.set(listener, handle);
            return on(event, handle);
        };
        frame.eventRemoveListener = (event, listener) => remove(event, wrapped.get(listener) ?? listener);
        frame.addEventListener('pagehide', () => job?.finish(), { once: true });
    };
}
