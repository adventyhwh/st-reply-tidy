export function parseTableReply(raw, parseJson = JSON.parse) {
    const blocks = [...String(raw).matchAll(/<\s*tableEdit\s*>([\s\S]*?)<\/\s*tableEdit\s*>/gi)];
    if (blocks.length !== 1) throw new Error('模型须返回一个完整的 <tableEdit> 指令块。');
    let text = blocks[0][1].trim();
    if (text.startsWith('<!--') && text.endsWith('-->')) text = text.slice(4, -3);
    const commands = [];
    let position = 0;
    while (position < text.length) {
        const space = /^[\s;]+/.exec(text.slice(position));
        if (space) position += space[0].length;
        if (position === text.length) break;
        const failure = reason => { throw new Error('第 ' + (commands.length + 1) + ' 条填表指令' + reason + '。'); };
        const head = /^(update|insert|delete)Row\s*\(/.exec(text.slice(position));
        if (!head) failure('的操作名或括号有误');
        const start = position + head[0].length;
        let quote = '';
        let end = start;
        let cursor = start;
        let parameters = '';
        for (; end < text.length; end++) {
            const char = text[end];
            if (quote) {
                if (char === '\\') end++;
                else if (char === quote) quote = '';
            } else if (char === '\'' || char === '"') quote = char;
            else if (char === ')') break;
            else if (char === '{' || char === ',') {
                // 插件自带示例使用 JS 数字列名 {0: ...}，JSON5 也要求数字键带引号。
                const key = /^(\s*)(\d+)(?=\s*:)/.exec(text.slice(end + 1));
                if (key) {
                    parameters += text.slice(cursor, end + 1) + key[1] + '"' + key[2] + '"';
                    end += key[0].length;
                    cursor = end + 1;
                }
            }
        }
        if (end >= text.length) failure('未闭合');
        let args;
        parameters += text.slice(cursor, end);
        try { args = parseJson('[' + parameters + ']'); }
        catch { failure('的参数无法解析'); }
        const type = head[1];
        const [tableIndex, second, third] = args;
        const rowIndex = type === 'insert' ? undefined : second;
        const data = type === 'insert' ? second : third;
        if (!Number.isInteger(tableIndex) || tableIndex < 0
            || (type !== 'insert' && (!Number.isInteger(rowIndex) || rowIndex < 0))
            || args.length !== (type === 'update' ? 3 : 2)) failure('缺少有效的表号、行号或数据');
        if (type !== 'delete' && (!data || typeof data !== 'object' || Array.isArray(data)
            || !Object.keys(data).length || Object.keys(data).some(key => !/^\d+$/.test(key)))) failure('缺少有效的列数据');
        commands.push({ type, action: { tableIndex, rowIndex, data } });
        position = end + 1;
    }
    return commands;
}

export function validateTableTargets(commands, sheets) {
    const rows = sheets.map(sheet => sheet.getRowCount() - 1);
    for (const { type, action } of commands) {
        const { tableIndex, rowIndex, data } = action;
        const sheet = sheets[tableIndex];
        if (!sheet) throw new Error('模型引用了不存在或未启用的表格 ' + tableIndex + '。');
        if (data && Object.keys(data).some(key => Number(key) >= sheet.hashSheet[0].length - 1)) {
            throw new Error('模型引用了表格 ' + tableIndex + ' 中不存在的列。');
        }
        if (type === 'insert') rows[tableIndex]++;
        else if (type === 'update') {
            if (rowIndex > rows[tableIndex]) throw new Error('模型引用了表格 ' + tableIndex + ' 中不存在的行。');
            if (rowIndex === rows[tableIndex]) rows[tableIndex]++;
        } else {
            if (rowIndex >= rows[tableIndex]) throw new Error('模型请求删除表格 ' + tableIndex + ' 中不存在的行。');
            rows[tableIndex]--;
        }
    }
}

export function tableReplyContent(data) {
    if (data?.error) throw new Error(data.error.message || '填表接口返回错误。');
    const choice = data?.choices?.[0];
    if (choice?.finish_reason === 'length') throw new Error('填表结果被截断。可降低思考强度后重试。');
    if (choice?.finish_reason === 'content_filter') throw new Error('上游内容过滤中止了填表。');
    const message = choice?.message;
    if (typeof message?.content !== 'string' || !message.content.trim()) {
        if (message?.reasoning_content) throw new Error('模型只返回思考，未返回填表正文。可关闭思考后重试。');
        throw new Error('填表接口没有返回正文。');
    }
    return message.content;
}
