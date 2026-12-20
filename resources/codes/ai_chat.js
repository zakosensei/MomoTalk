/* ==================================================================
 * MomoTalk AI 模块（resources/codes/ai_chat.js）
 * ------------------------------------------------------------------
 * 由 index.html 以 <script src="./resources/codes/ai_chat.js"></script>
 * 在主脚本之前加载，因此本文件顶层 **只定义 window.MomoAI**，
 * 不访问 DOM、也不调用 T()/escapeHtml()/showModal() 等主脚本里的全局函数。
 *
 * 主脚本 boot() 末尾会调用 window.MomoAI.init(adapter)，此时：
 *   - DOM 已经就绪（#ai-key-card / #ai-chat-card 两个设置容器已存在）
 *   - CONFIG 已经读入（T() 可用）
 *
 * 聊天相关操作全部通过 adapter 完成：
 *   getEntry()            当前聊天条目 {id, studentId, type?, members?, name?, speakerId?} 或 null
 *   getChatId()           当前 chatId 字符串或 null
 *   getStudent()          当前主学生对象或 null
 *   isGroup()             是否群聊
 *   getMembers()          群聊返回成员学生对象数组；单聊返回 [getStudent()] 或 []
 *   getSpeakerId()        群聊当前「我方」学生 id（学生身份时）或 null
 *   getHistory()          [{role:'sensei'|'student', name, text}]，按时间顺序（**需要 adapter 提供**）
 *   addReply({sid, text}) 向当前聊天插入一条学生信息盒子（sid 为群聊发言人学生 id，单聊可省略）
 *   setTyping(on, label?) 显示/隐藏「正在输入…」
 *   toast(msg)
 *   showModal(title, html, actions) / closeModal()
 *   t(k, v, f) / esc(s)
 *
 * 暴露给测试的钩子在 window.MomoAI.__test 上（见文件末尾）。
 * ================================================================== */
(function () {
    'use strict';

    /* ================= 常量 ================= */

    // 存储键（按需求固定，不写进 running_datas.json）
    const KEYS_STORAGE_KEY = 'momotalk_ai_keys_v1';
    const PREFS_STORAGE_KEY = 'momotalk_ai_prefs_v1';

    // 学生提示词配置（模板文件，可能暂时不是合法 JSON）
    const AGENTS_URL = './resources/datas/AI_settings/agents.json';

    const REQUEST_TIMEOUT_MS = 45000;      // 普通请求 / 拉取模型 / 检查连接统一 45s
    const DEFAULT_CONTEXT_LENGTH = 2000;   // 上下文长度（token）默认值
    const DEFAULT_REPLY_DELAY = 800;       // 回复速度（ms）默认值
    const MIN_CONTEXT_LENGTH = 200;
    const MAX_CONTEXT_LENGTH = 10000;
    const CONTEXT_STEP = 100;
    const MIN_REPLY_DELAY = 100;
    const MAX_REPLY_DELAY = 5000;
    const REPLY_DELAY_STEP = 50;
    const CHAT_MAX_TOKENS = 800;
    const TEST_MAX_TOKENS = 64;
    const MAX_REPLIES_PER_ROUND = 8;       // 防止模型一次返回过多回复刷屏

    // 内置默认 header：说明这是 MomoTalk 聊天模拟器，并要求严格输出 JSON
    const DEFAULT_HEADER = [
        '你正在模拟即时通讯软件 MomoTalk 中的聊天，扮演《蔚蓝档案》（Blue Archive）里的学生角色。',
        '请严格以角色身份、语气和世界观回复，不要透露自己是 AI、语言模型或程序；回复要像真实的手机聊天一样简短自然，避免长篇大论；感情基调积极向上，不涉及政治、色情、暴力等敏感内容。',
        '',
        '【输出格式】只输出一个 JSON 对象，不要输出 JSON 之外的任何文字，也不要用 markdown 代码块包裹。格式：',
        '{"replies":[{"name":"角色名","text":"回复内容"}]}',
        '其中 name 必须是参与者的角色名；由你自己决定这一轮回复几位、以谁的身份回复（单聊固定为该学生；群聊可以是一位或多位学生）。'
    ].join('\n');

    // 用户填写了合法的 agents.json、但 header 里没写输出格式时，补一条格式要求
    const FORMAT_RULE = '【输出格式】只输出一个 JSON 对象，不要输出 JSON 之外的任何文字：{"replies":[{"name":"角色名","text":"回复内容"}]}';

    /* ================= 运行时状态 ================= */

    let adapter = null;            // 由 init(adapter) 注入
    let inited = false;            // init 是否已执行（重复 init 幂等）
    let busy = false;              // 是否有 AI 请求流程正在执行
    let lastRequest = null;        // 最近一次实际发出的网络请求
    let noKeyWarned = false;       // 「无 Key」提示是否已经提示过（加 Key 后重置）

    // agents.json 的加载状态：{ ok, header, students:[{name,baseId,agent}], loaded, error }
    let agentsState = { ok: false, header: DEFAULT_HEADER, students: [], loaded: false, error: '' };
    let agentsPromise = null;      // 去重：agents.json 只请求一次

    // AI Key 卡片交互状态
    let uiMode = 'normal';         // normal | delete | batch | sort
    let selectedIds = {};          // 批量删除模式下已勾选的 Key id 集合
    let dragState = null;          // 拖动排序过程中的临时状态

    /* ================= 通用小工具 ================= */

    /**
     * i18n 包装：优先走 adapter.t（主脚本里就是 T(key, vars, fallback)），
     * 再退化到全局 T，最后用中文默认值 fallback。
     */
    function t(k, v, f) {
        if (adapter && typeof adapter.t === 'function') {
            try { return adapter.t(k, v, f); } catch (e) { /* 忽略，走下面兜底 */ }
        }
        if (typeof T === 'function') {
            try { return T(k, v, f); } catch (e) { /* 忽略，走下面兜底 */ }
        }
        return f || k;
    }

    /** HTML 转义：优先 adapter.esc / 全局 escapeHtml，最后用内置实现 */
    function esc(s) {
        if (adapter && typeof adapter.esc === 'function') {
            try { return adapter.esc(s); } catch (e) { /* 忽略，走下面兜底 */ }
        }
        if (typeof escapeHtml === 'function') {
            try { return escapeHtml(s); } catch (e) { /* 忽略，走下面兜底 */ }
        }
        return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    /** 调用 adapter 上的方法，任何异常都不向外抛（避免拖垮聊天流程） */
    function adapterCall(name, arg1, arg2) {
        if (!adapter || typeof adapter[name] !== 'function') return undefined;
        try {
            return adapter[name](arg1, arg2);
        } catch (e) {
            console.error('[MomoAI] adapter.' + name + ' 调用失败：', e);
            return undefined;
        }
    }

    function safeToast(msg) {
        if (!msg) return;
        if (adapter && typeof adapter.toast === 'function') {
            try { adapter.toast(msg); return; } catch (e) { /* 继续兜底 */ }
        }
        if (typeof showToast === 'function') {
            try { showToast(msg); return; } catch (e) { /* 继续兜底 */ }
        }
        console.log('[MomoAI] ' + msg);
    }

    function safeShowModal(title, bodyHtml, actions) {
        if (adapter && typeof adapter.showModal === 'function') {
            try { return adapter.showModal(title, bodyHtml, actions); } catch (e) { console.error('[MomoAI] 打开弹窗失败：', e); }
        }
        if (typeof showModal === 'function') {
            try { return showModal(title, bodyHtml, actions); } catch (e) { console.error('[MomoAI] 打开弹窗失败：', e); }
        }
        return null;
    }

    function safeCloseModal() {
        if (adapter && typeof adapter.closeModal === 'function') {
            try { return adapter.closeModal(); } catch (e) { /* 忽略 */ }
        }
        if (typeof closeModal === 'function') {
            try { return closeModal(); } catch (e) { /* 忽略 */ }
        }
        return null;
    }

    function safeSetText(id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text == null ? '' : String(text);
    }

    function safeSetValue(id, value) {
        const el = document.getElementById(id);
        if (el) el.value = String(value);
    }

    function sleep(ms) {
        const wait = Math.max(0, Number(ms) || 0);
        return new Promise(resolve => setTimeout(resolve, wait));
    }

    function genKeyId() {
        return 'k_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    }

    function isValidHttpUrl(u) {
        return /^https?:\/\/[^\s]+$/i.test(String(u == null ? '' : u).trim());
    }

    function trimTrailingSlash(s) {
        return String(s == null ? '' : s).trim().replace(/\/+$/, '');
    }

    /* ================= AI Key / 偏好存储 ================= */

    /** 规范化单条 Key 记录；缺 endpoint / apiKey 的视为无效并丢弃 */
    function normalizeKeyRecord(raw) {
        if (!raw || typeof raw !== 'object') return null;
        const endpoint = trimTrailingSlash(raw.endpoint);
        const apiKey = String(raw.apiKey == null ? '' : raw.apiKey).trim();
        if (!endpoint || !apiKey) return null;
        return {
            id: (raw.id != null && String(raw.id).trim()) ? String(raw.id) : genKeyId(),
            note: String(raw.note == null ? '' : raw.note).trim().slice(0, 10),
            endpoint: endpoint,
            apiKey: apiKey,
            model: String(raw.model == null ? '' : raw.model).trim(),
            createdAt: Number(raw.createdAt) || Date.now()
        };
    }

    /** 读取 Key 列表（数组顺序即优先级，靠前优先） */
    function loadKeys() {
        let raw = null;
        try { raw = localStorage.getItem(KEYS_STORAGE_KEY); } catch (e) { return []; }
        if (!raw) return [];
        try {
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) return [];
            return arr.map(normalizeKeyRecord).filter(Boolean);
        } catch (e) {
            console.error('[MomoAI] 读取 AI Key 失败：', e);
            return [];
        }
    }

    function getKeys() {
        return loadKeys();
    }

    /** 保存 Key 列表；失败时给 toast 并返回 false */
    function saveKeys(list) {
        const arr = (Array.isArray(list) ? list : []).map(normalizeKeyRecord).filter(Boolean);
        try {
            localStorage.setItem(KEYS_STORAGE_KEY, JSON.stringify(arr));
            return true;
        } catch (e) {
            console.error('[MomoAI] 保存 AI Key 失败：', e);
            safeToast(t('aiKeySaveFail', null, '保存 AI Key 失败，本地存储空间可能不足'));
            return false;
        }
    }

    /** 测试钩子 / 外部写入：保存并刷新 UI */
    function setKeys(list) {
        const ok = saveKeys(list);
        noKeyWarned = false;
        if (inited) renderKeyList();
        return ok;
    }

    function clampContextLength(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return DEFAULT_CONTEXT_LENGTH;
        return Math.max(MIN_CONTEXT_LENGTH, Math.min(MAX_CONTEXT_LENGTH, Math.round(n)));
    }

    function clampReplyDelay(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return DEFAULT_REPLY_DELAY;
        return Math.max(MIN_REPLY_DELAY, Math.min(MAX_REPLY_DELAY, Math.round(n)));
    }

    /** 读取 AI Chat 偏好（上下文长度 / 回复速度），带默认值与范围夹取 */
    function loadPrefs() {
        const prefs = { contextLength: DEFAULT_CONTEXT_LENGTH, replyDelay: DEFAULT_REPLY_DELAY };
        let raw = null;
        try { raw = localStorage.getItem(PREFS_STORAGE_KEY); } catch (e) { return prefs; }
        if (!raw) return prefs;
        try {
            const obj = JSON.parse(raw);
            if (obj && typeof obj === 'object') {
                if (obj.contextLength != null) prefs.contextLength = clampContextLength(obj.contextLength);
                if (obj.replyDelay != null) prefs.replyDelay = clampReplyDelay(obj.replyDelay);
            }
        } catch (e) {
            console.error('[MomoAI] 读取 AI Chat 设置失败：', e);
        }
        return prefs;
    }

    function getPrefs() {
        return loadPrefs();
    }

    function savePrefs(prefs) {
        const data = {
            contextLength: clampContextLength(prefs && prefs.contextLength),
            replyDelay: clampReplyDelay(prefs && prefs.replyDelay)
        };
        try {
            localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(data));
            return true;
        } catch (e) {
            console.error('[MomoAI] 保存 AI Chat 设置失败：', e);
            safeToast(t('aiPrefsSaveFail', null, '保存 AI Chat 设置失败，本地存储空间可能不足'));
            return false;
        }
    }

    /** 局部更新偏好，返回合并后的完整偏好 */
    function setPrefs(patch) {
        const current = loadPrefs();
        const p = patch || {};
        if (p.contextLength != null) current.contextLength = clampContextLength(p.contextLength);
        if (p.replyDelay != null) current.replyDelay = clampReplyDelay(p.replyDelay);
        savePrefs(current);
        if (inited) syncPrefControls();
        return current;
    }

    /* ================= 端点归一化 ================= */

    /**
     * 把用户填的「模型接口」归一化成候选 chat/completions 地址数组：
     *   - 末尾斜杠 / 首尾空白都去掉
     *   - 已经是 .../chat/completions → 直接用
     *   - .../v1 → .../v1/chat/completions
     *   - 其它 → [base/v1/chat/completions, base/chat/completions]（依次尝试，404/405 换下一个）
     */
    function normalizeEndpoint(raw) {
        const base = trimTrailingSlash(raw);
        if (!base) return [];
        const lower = base.toLowerCase();
        if (lower.endsWith('/chat/completions')) return [base];
        if (lower.endsWith('/v1')) return [base + '/chat/completions'];
        return [base + '/v1/chat/completions', base + '/chat/completions'];
    }

    /**
     * models 地址候选：
     *   - 已填 .../chat/completions → 去掉这一段再拼 /models
     *   - .../v1 → .../v1/models
     *   - 其它 → [base/models, base/v1/models]
     */
    function normalizeModelsEndpoint(raw) {
        let base = trimTrailingSlash(raw);
        if (!base) return [];
        const lower = base.toLowerCase();
        const suffix = '/chat/completions';
        if (lower.endsWith(suffix)) base = base.slice(0, base.length - suffix.length);
        if (base.toLowerCase().endsWith('/v1')) return [base + '/models'];
        return [base + '/models', base + '/v1/models'];
    }

    /** 按字符估算 token：中文等非 ASCII 1 字符≈1 token，ASCII 4 字符≈1 token */
    function estimateTokens(text) {
        if (text == null) return 0;
        const s = String(text);
        if (!s) return 0;
        let ascii = 0;
        let other = 0;
        for (let i = 0; i < s.length; i++) {
            if (s.charCodeAt(i) < 128) ascii++;
            else other++;
        }
        return Math.ceil(ascii / 4) + other;
    }

    /* ================= 回复解析 ================= */

    function stripCodeFence(text) {
        const s = String(text == null ? '' : text).trim();
        // 容忍 ```json ... ``` / ``` ... ``` 包裹
        const m = s.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
        if (m && m[1]) return m[1].trim();
        return s;
    }

    function tryParseJson(text) {
        if (!text) return null;
        try { return JSON.parse(text); } catch (e) { /* 继续尝试截取 */ }
        const firstBrace = text.indexOf('{');
        const lastBrace = text.lastIndexOf('}');
        if (firstBrace >= 0 && lastBrace > firstBrace) {
            try { return JSON.parse(text.slice(firstBrace, lastBrace + 1)); } catch (e) { /* 继续 */ }
        }
        const firstBracket = text.indexOf('[');
        const lastBracket = text.lastIndexOf(']');
        if (firstBracket >= 0 && lastBracket > firstBracket) {
            try { return JSON.parse(text.slice(firstBracket, lastBracket + 1)); } catch (e) { /* 继续 */ }
        }
        return null;
    }

    function normalizeReplyItem(item) {
        if (item == null) return null;
        if (typeof item === 'string') {
            const text = item.trim();
            return text ? { name: '', text: text } : null;
        }
        if (typeof item !== 'object') return null;
        let name = item.name != null ? item.name : (item.role != null ? item.role : '');
        let text = item.text;
        if (text == null) text = item.content;
        if (text == null) text = item.message;
        if (text != null && typeof text === 'object') text = '';
        name = String(name == null ? '' : name).trim();
        text = String(text == null ? '' : text).trim();
        if (!text) return null;
        return { name: name, text: text };
    }

    /**
     * 解析模型返回内容 → [{name, text}]
     * 容忍：markdown 代码块、{replies:[...]}、直接数组、单个对象、纯文本回退。
     */
    function parseReplies(raw) {
        if (raw == null) return [];
        const text = stripCodeFence(raw);
        if (!text) return [];
        const data = tryParseJson(text);
        const list = [];

        const pushList = arr => {
            if (!Array.isArray(arr)) return;
            arr.forEach(item => {
                const reply = normalizeReplyItem(item);
                if (reply) list.push(reply);
            });
        };

        if (Array.isArray(data)) {
            pushList(data);
        } else if (data && typeof data === 'object') {
            if (Array.isArray(data.replies)) pushList(data.replies);
            else if (Array.isArray(data.reply)) pushList(data.reply);
            else if (Array.isArray(data.messages)) pushList(data.messages);
            else {
                const single = normalizeReplyItem(data);
                if (single) list.push(single);
            }
            // 合法 JSON（哪怕没有可识别字段）就不再当纯文本兜底，避免把 JSON 原样发出去
            return list;
        } else if (typeof data === 'string') {
            return data.trim() ? [{ name: '', text: data.trim() }] : [];
        }

        if (list.length) return list;
        // 完全不是 JSON：纯文本回退为一条无名回复
        return [{ name: '', text: text }];
    }

    /* ================= agents.json 解析 ================= */

    /**
     * 解析 agents.json 文本（纯函数，供测试直接调用）。
     * 返回 { ok, header, students:[{name, baseId, agent}], error }
     * 当前仓库里的模板含 ${student.name} 占位符，不是合法 JSON → ok=false 并回退内置 header。
     */
    function parseAgentsFile(text) {
        const fallback = { ok: false, header: DEFAULT_HEADER, students: [], error: '' };
        if (text == null) { fallback.error = '内容为空'; return fallback; }
        const raw = String(text).replace(/^\uFEFF/, '').trim();
        if (!raw) { fallback.error = '内容为空'; return fallback; }

        let data = null;
        try {
            data = JSON.parse(raw);
        } catch (err) {
            fallback.error = (err && err.message) ? err.message : 'JSON 解析失败';
            return fallback;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            fallback.error = '格式不是对象';
            return fallback;
        }

        const header = (typeof data.header === 'string' && data.header.trim()) ? data.header.trim() : '';
        const rawStudents = Array.isArray(data.studengts)
            ? data.studengts
            : (Array.isArray(data.students) ? data.students : []);
        const students = [];
        rawStudents.forEach(item => {
            if (!item || typeof item !== 'object') return;
            const name = String(item.name == null ? '' : item.name).trim();
            let baseId = item.baseId;
            if (baseId == null) baseId = item.id;
            const numId = Number(baseId);
            let agent = item.agent;
            if (agent == null) agent = item.prompt;
            agent = String(agent == null ? '' : agent).trim();
            if (!name && !agent) return;
            students.push({
                name: name,
                baseId: Number.isFinite(numId) ? numId : baseId,
                agent: agent
            });
        });

        if (!header && !students.length) {
            fallback.error = '缺少 header 与 studengts';
            return fallback;
        }
        return { ok: true, header: header || DEFAULT_HEADER, students: students, error: '' };
    }

    function normalizeName(s) {
        return String(s == null ? '' : s)
            .replace(/（[^）]*）|\([^)]*\)/g, '')
            .replace(/\s+/g, '')
            .toLowerCase();
    }

    function baseDisplayName(stu) {
        if (!stu) return '';
        return String(stu.displayName || '').replace(/（[^）]*）|\([^)]*\)/g, '').trim();
    }

    function introSummary(stu) {
        if (!stu) return '';
        let s = String(stu.introduction == null ? '' : stu.introduction);
        s = s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        if (!s) return '';
        if (s.length > 400) s = s.slice(0, 400) + '…';
        return s;
    }

    /** 在 agents 列表里按 baseId / 角色名查找该学生的设定文本 */
    function findAgentText(stu, agentList) {
        if (!stu) return '';
        const list = Array.isArray(agentList) ? agentList : [];
        if (!list.length) return '';
        const baseId = Number(stu.baseId != null ? stu.baseId : stu.id);
        const names = [stu.displayName, stu.shortName, stu.name]
            .filter(Boolean)
            .map(normalizeName)
            .filter(Boolean);

        for (let i = 0; i < list.length; i++) {
            const a = list[i];
            if (!a || a.baseId == null || String(a.baseId).trim() === '') continue;
            if (Number(a.baseId) === baseId) return String(a.agent || '').trim();
        }
        for (let i = 0; i < list.length; i++) {
            const a = list[i];
            if (!a) continue;
            const an = normalizeName(a.name);
            if (an && names.indexOf(an) >= 0) return String(a.agent || '').trim();
        }
        for (let i = 0; i < list.length; i++) {
            const a = list[i];
            if (!a) continue;
            const an = normalizeName(a.name);
            if (!an) continue;
            for (let j = 0; j < names.length; j++) {
                const n = names[j];
                if (n && (n.indexOf(an) >= 0 || an.indexOf(n) >= 0)) return String(a.agent || '').trim();
            }
        }
        return '';
    }

    function updateAgentsHint() {
        const el = document.getElementById('ai-agents-hint');
        if (!el) return;
        // 加载完成且解析失败时才提示（初始加载中先不提示）
        el.style.display = (agentsState.loaded && !agentsState.ok) ? '' : 'none';
    }

    /** 异步读取 agents.json（只读，不写）；失败/非法 JSON 时回退内置 header */
    function ensureAgentsLoaded() {
        if (agentsPromise) return agentsPromise;
        if (typeof window.fetch !== 'function') {
            agentsState = { ok: false, header: DEFAULT_HEADER, students: [], loaded: true, error: 'fetch 不可用' };
            updateAgentsHint();
            return Promise.resolve(agentsState);
        }
        agentsPromise = (async function () {
            try {
                const res = await window.fetch.call(window, AGENTS_URL);
                if (!responseIsOk(res)) throw new Error('HTTP ' + (responseStatus(res) || '?'));
                const text = await readResponseText(res);
                const parsed = parseAgentsFile(text);
                agentsState = {
                    ok: parsed.ok,
                    header: parsed.header || DEFAULT_HEADER,
                    students: parsed.students || [],
                    loaded: true,
                    error: parsed.error || ''
                };
            } catch (err) {
                agentsState = {
                    ok: false,
                    header: DEFAULT_HEADER,
                    students: [],
                    loaded: true,
                    error: (err && err.message) ? err.message : String(err)
                };
            }
            updateAgentsHint();
            return agentsState;
        })();
        return agentsPromise;
    }

    /* ================= 提示词 / messages 构建 ================= */

    function buildSystemPrompt(members, isGroup, opts) {
        const o = opts || {};
        let header = '';
        if (o.header != null && String(o.header).trim()) header = String(o.header).trim();
        else if (agentsState.header && String(agentsState.header).trim()) header = agentsState.header.trim();
        else header = DEFAULT_HEADER;

        let sys = header;
        // 用户自定义 header 若没写输出格式，补一条，保证 parseReplies 能稳定解析
        if (!/replies|回复格式|JSON/i.test(sys)) sys += '\n\n' + FORMAT_RULE;

        const agentList = Array.isArray(o.agents) ? o.agents : (agentsState.students || []);
        const sections = [];
        (members || []).forEach(stu => {
            if (!stu || typeof stu !== 'object') return;
            const name = String(stu.displayName || stu.shortName || stu.name || '学生');
            const rawBaseId = stu.baseId != null ? stu.baseId : stu.id;
            const baseId = Number(rawBaseId);
            const agentText = findAgentText(stu, agentList)
                || introSummary(stu)
                || '（暂无详细设定，请按角色名自行把握说话风格）';
            sections.push(
                '【参与者】' + name + '（baseId：' + (Number.isFinite(baseId) ? baseId : '未知') + '）\n' +
                '角色设定：' + agentText
            );
        });
        if (sections.length) sys += '\n\n' + sections.join('\n\n');

        if (isGroup) {
            sys += '\n\n【群聊】这是多人聊天，另一位成员是「老师」。你可以让一位或多位在场学生回复；name 必须使用上面列出的角色名之一。';
        } else {
            sys += '\n\n【单聊】请以该学生的身份回复「老师」。';
        }
        return sys;
    }

    function sanitizeHistory(history) {
        if (!Array.isArray(history)) return [];
        const out = [];
        history.forEach(item => {
            if (!item || typeof item !== 'object') return;
            const role = (item.role === 'sensei' || item.role === 'teacher' || item.role === 'user') ? 'sensei' : 'student';
            let text = item.text;
            if (text == null) text = item.content;
            text = String(text == null ? '' : text).replace(/\r/g, '').trim();
            if (!text) return;
            out.push({
                role: role,
                name: String(item.name == null ? '' : item.name).trim(),
                text: text
            });
        });
        return out;
    }

    /**
     * 构建最终发给模型的 messages（纯函数，供测试直接调用）。
     * opts:
     *   header        覆盖系统 header（默认用 agents.json / 内置）
     *   agents        覆盖 agents 列表 [{name,baseId,agent}]
     *   members       参与者学生对象数组（默认 adapter.getMembers()）
     *   isGroup       是否群聊（默认 adapter.isGroup()）
     *   history       历史 [{role,name,text}]（默认 adapter.getHistory()）
     *   contextLength 上下文长度上限（默认读 prefs）
     * 返回 [{role:'system',content}, ...]；历史从最新往旧累加，超出上限的旧消息被丢弃。
     */
    function buildMessages(opts) {
        const o = opts || {};
        const isGroup = o.isGroup != null ? !!o.isGroup : !!adapterCall('isGroup');

        let members = Array.isArray(o.members) ? o.members.slice() : adapterCall('getMembers');
        if (!Array.isArray(members)) members = [];
        if (!members.length) {
            const stu = adapterCall('getStudent');
            if (stu) members = [stu];
        }
        members = members.filter(m => m && typeof m === 'object');

        let history = Array.isArray(o.history) ? o.history.slice() : adapterCall('getHistory');
        history = sanitizeHistory(history);

        const contextLength = clampContextLength(
            o.contextLength != null ? o.contextLength : loadPrefs().contextLength
        );
        const system = buildSystemPrompt(members, isGroup, o);
        const systemTokens = estimateTokens(system);

        let budget = contextLength - systemTokens;
        if (budget < 0) budget = 0;

        // 从最新往旧累加；超出预算就丢弃更早的消息
        const picked = [];
        let used = 0;
        for (let i = history.length - 1; i >= 0; i--) {
            const item = history[i];
            const cost = estimateTokens(item.text);
            if (used + cost > budget) break;
            used += cost;
            picked.push(item);
        }
        picked.reverse();

        const messages = [{ role: 'system', content: system }];
        picked.forEach(item => {
            if (isGroup) {
                const prefix = item.role === 'sensei' ? '老师' : (item.name || '学生');
                messages.push({
                    role: item.role === 'sensei' ? 'user' : 'assistant',
                    content: prefix + '：' + item.text
                });
            } else {
                messages.push({
                    role: item.role === 'sensei' ? 'user' : 'assistant',
                    content: item.text
                });
            }
        });
        return messages;
    }

    /* ================= 网络请求基础设施 ================= */

    function createAIError(kind, message) {
        const err = new Error(message || 'AI 请求失败');
        err.kind = kind || 'unknown';
        return err;
    }

    function responseStatus(res) {
        if (!res) return 0;
        const n = Number(res.status);
        return Number.isFinite(n) ? n : 0;
    }

    function responseIsOk(res) {
        if (!res) return false;
        if (typeof res.ok === 'boolean') return res.ok;
        const status = responseStatus(res);
        if (!status) return true;   // 测试里可能的简易假响应（没有 status）按成功处理
        return status >= 200 && status < 300;
    }

    async function readResponseText(res) {
        if (!res) return '';
        try {
            if (typeof res.text === 'function') return await res.text();
        } catch (e) { /* 继续兜底 */ }
        if (typeof res.bodyText === 'string') return res.bodyText;
        if (res.body != null) {
            if (typeof res.body === 'string') return res.body;
            try { return JSON.stringify(res.body); } catch (e) { /* 忽略 */ }
        }
        return '';
    }

    async function readResponseJson(res) {
        if (!res) return null;
        try {
            if (typeof res.json === 'function') return await res.json();
        } catch (e) { /* 继续兜底 */ }
        const text = await readResponseText(res);
        if (!text) return null;
        try { return JSON.parse(text); } catch (e) { return null; }
    }

    /**
     * 单次 fetch（动态读取 window.fetch，测试可替换）。
     * 带 AbortController 超时。
     */
    async function fetchOnce(url, options, timeoutMs) {
        const fetchFn = window.fetch;   // 每次都读最新的，绝不缓存
        if (typeof fetchFn !== 'function') throw createAIError('network', '当前环境不支持 fetch');

        const opts = Object.assign({}, options || {});
        let controller = null;
        let timer = null;
        if (typeof AbortController === 'function') {
            controller = new AbortController();
            opts.signal = controller.signal;
            timer = setTimeout(() => {
                try { controller.abort(); } catch (e) { /* 忽略 */ }
            }, timeoutMs || REQUEST_TIMEOUT_MS);
        }
        try {
            return await fetchFn.call(window, url, opts);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    function classifyFetchError(err) {
        if (!err) return 'network';
        const name = String(err.name || '');
        const code = String(err.code || '');
        const message = String(err.message || '');
        if (name === 'AbortError' || code === 'ABORT_ERR' || /aborted|timeout/i.test(message)) return 'timeout';
        return 'network';
    }

    function canUseProxy() {
        try {
            return typeof location !== 'undefined' && /^https?:$/.test(location.protocol);
        } catch (e) {
            return false;
        }
    }

    function buildProxyUrl(targetUrl) {
        return location.origin + '/proxy?url=' + encodeURIComponent(targetUrl);
    }

    /** 记录「最近一次实际发出的请求」，测试用它断言 fallback 顺序 */
    function setLastRequest(url, method, body, viaProxy, keyId, targetUrl) {
        lastRequest = {
            url: String(url == null ? '' : url),
            method: method || 'GET',
            body: body == null ? null : body,
            viaProxy: !!viaProxy,
            keyId: keyId == null ? null : String(keyId),
            targetUrl: targetUrl == null ? String(url == null ? '' : url) : String(targetUrl)
        };
    }

    function errorMessage(err) {
        if (!err) return '未知错误';
        if (err.kind === 'timeout') return t('aiTimeout', null, '请求超时（45 秒）');
        if (err.kind === 'network') return err.message || '网络错误';
        if (err.kind === 'http') return err.message || 'HTTP 错误';
        return err.message || String(err);
    }

    /**
     * 依次尝试候选地址做请求：
     *   - 直连成功 → 返回
     *   - 直连 404/405 → 换下一个候选
     *   - 直连 CORS / 网络错误（TypeError 等）→ 同源 /proxy?url= 再试一次；代理也失败 → 该 Key 失败
     *   - 其它 HTTP 错误（401/403/429/500…）→ 该 Key 失败
     */
    async function requestWithFallback(candidates, method, headers, payload, keyId, timeoutMs) {
        const list = (Array.isArray(candidates) ? candidates : []).filter(Boolean);
        if (!list.length) {
            return { ok: false, error: createAIError('endpoint', t('aiEndpointInvalid', null, '接口地址需要以 http:// 或 https:// 开头')) };
        }
        let lastError = null;

        for (let i = 0; i < list.length; i++) {
            const target = list[i];
            const options = { method: method || 'GET', headers: headers || {} };
            if (payload != null && options.method !== 'GET' && options.method !== 'HEAD') {
                options.body = JSON.stringify(payload);
            }

            let res = null;
            let actualUrl = target;
            let viaProxy = false;

            try {
                setLastRequest(target, options.method, payload, false, keyId, target);
                res = await fetchOnce(target, options, timeoutMs);
            } catch (err) {
                const kind = classifyFetchError(err);
                if (kind === 'timeout') {
                    return { ok: false, error: createAIError('timeout', t('aiTimeout', null, '请求超时（45 秒）')) };
                }
                if (canUseProxy()) {
                    try {
                        actualUrl = buildProxyUrl(target);
                        viaProxy = true;
                        setLastRequest(actualUrl, options.method, payload, true, keyId, target);
                        res = await fetchOnce(actualUrl, options, timeoutMs);
                    } catch (err2) {
                        const kind2 = classifyFetchError(err2);
                        const msg = kind2 === 'timeout'
                            ? t('aiTimeout', null, '请求超时（45 秒）')
                            : t('aiNetworkFail', { msg: (err2 && err2.message) ? err2.message : String(err2) }, '网络错误：{msg}');
                        return { ok: false, error: createAIError(kind2, msg) };
                    }
                } else {
                    const msg = t('aiNetworkFail', { msg: (err && err.message) ? err.message : String(err) }, '网络错误：{msg}');
                    return { ok: false, error: createAIError('network', msg) };
                }
            }

            const status = responseStatus(res);
            if (responseIsOk(res)) {
                return { ok: true, res: res, url: actualUrl, viaProxy: viaProxy, status: status };
            }
            if (status === 404 || status === 405) {
                lastError = createAIError('http', 'HTTP ' + status);
                continue;   // 路径不对，换下一个候选地址
            }
            return { ok: false, error: createAIError('http', 'HTTP ' + status), status: status };
        }
        return { ok: false, error: lastError || createAIError('http', 'HTTP 404') };
    }

    function extractContent(data) {
        if (!data) return null;
        if (Array.isArray(data.choices) && data.choices.length) {
            const choice = data.choices[0];
            if (choice) {
                if (choice.message && typeof choice.message.content === 'string') return choice.message.content;
                if (typeof choice.message === 'string') return choice.message;
                if (typeof choice.text === 'string') return choice.text;
            }
        }
        if (typeof data.content === 'string') return data.content;
        if (typeof data.output_text === 'string') return data.output_text;
        return null;
    }

    function parseModelList(data) {
        const out = [];
        const seen = {};
        const push = value => {
            const id = String(value == null ? '' : value).trim();
            if (!id || seen[id]) return;
            seen[id] = true;
            out.push(id);
        };
        if (Array.isArray(data)) {
            data.forEach(item => {
                if (typeof item === 'string') push(item);
                else if (item && typeof item === 'object') push(item.id != null ? item.id : item.name);
            });
        } else if (data && typeof data === 'object') {
            let list = [];
            if (Array.isArray(data.data)) list = data.data;
            else if (Array.isArray(data.models)) list = data.models;
            else if (Array.isArray(data.model)) list = data.model;
            list.forEach(item => {
                if (typeof item === 'string') push(item);
                else if (item && typeof item === 'object') push(item.id != null ? item.id : item.name);
            });
        }
        out.sort((a, b) => a.localeCompare(b));
        return out;
    }

    function keyLabel(key, index) {
        const note = key && key.note ? String(key.note).trim() : '';
        return note || ('Key ' + (index + 1));
    }

    /* ================= 业务请求 ================= */

    /** 按 Key 列表顺序（数组顺序即优先级）发起 chat/completions 请求 */
    async function requestChatMessages(messages, opts) {
        const o = opts || {};
        const keys = loadKeys();
        if (!keys.length) {
            throw createAIError('nokey', t('aiNoKey', null, '还没有可用的 AI Key，请先在「更多 → 通用设置」中添加'));
        }
        const errors = [];
        let fallbackToasted = false;
        const temperature = o.temperature != null ? o.temperature : 0.8;
        const maxTokens = o.maxTokens != null ? o.maxTokens : CHAT_MAX_TOKENS;

        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (i > 0 && !fallbackToasted) {
                fallbackToasted = true;
                safeToast(t('aiKeyFallback', null, 'Key 不可用，尝试下一个'));
            }
            if (!isValidHttpUrl(key.endpoint)) {
                errors.push(keyLabel(key, i) + '：' + t('aiEndpointInvalid', null, '接口地址需要以 http:// 或 https:// 开头'));
                continue;
            }
            if (!key.model) {
                errors.push(keyLabel(key, i) + '：' + t('aiModelRequired', null, '请填写模型名称'));
                continue;
            }

            const payload = {
                model: key.model,
                messages: messages,
                temperature: temperature,
                max_tokens: maxTokens,
                stream: false
            };
            const headers = {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + key.apiKey
            };
            const result = await requestWithFallback(
                normalizeEndpoint(key.endpoint), 'POST', headers, payload, key.id, REQUEST_TIMEOUT_MS
            );

            if (result.ok) {
                const data = await readResponseJson(result.res);
                const content = extractContent(data);
                if (content != null && String(content).trim() !== '') {
                    return { content: String(content), keyId: key.id, data: data };
                }
                errors.push(keyLabel(key, i) + '：' + t('aiBadResponse', null, '模型响应格式不正确'));
                continue;
            }
            errors.push(keyLabel(key, i) + '：' + errorMessage(result.error));
        }

        const detail = errors.length
            ? errors.join('；')
            : t('aiNoKey', null, '还没有可用的 AI Key，请先在「更多 → 通用设置」中添加');
        throw createAIError('apifail', t('aiAllKeysFailed', { msg: detail }, 'AI 请求失败：{msg}'));
    }

    /** 拉取模型列表（使用表单当前值，不要求先保存） */
    async function fetchModelsForEndpoint(endpoint, apiKey) {
        if (!isValidHttpUrl(endpoint)) {
            throw createAIError('endpoint', t('aiEndpointInvalid', null, '接口地址需要以 http:// 或 https:// 开头'));
        }
        if (!apiKey) {
            throw createAIError('apikey', t('aiKeyRequired', null, '请填写 AI Key'));
        }
        const headers = { 'Authorization': 'Bearer ' + apiKey };
        const result = await requestWithFallback(
            normalizeModelsEndpoint(endpoint), 'GET', headers, null, null, REQUEST_TIMEOUT_MS
        );
        if (!result.ok) {
            throw createAIError(result.error.kind, t('aiKeyPullFail', { msg: errorMessage(result.error) }, '拉取模型失败：{msg}'));
        }
        const data = await readResponseJson(result.res);
        const models = parseModelList(data);
        if (!models.length) {
            throw createAIError('models', t('aiKeyPullEmpty', null, '没有拉到可用模型，请检查接口和 Key'));
        }
        return models;
    }

    /** 检查连接：发一条「你好」，返回模型回复内容 */
    async function checkConnectionValues(endpoint, apiKey, model) {
        if (!isValidHttpUrl(endpoint)) {
            throw createAIError('endpoint', t('aiEndpointInvalid', null, '接口地址需要以 http:// 或 https:// 开头'));
        }
        if (!apiKey) {
            throw createAIError('apikey', t('aiKeyRequired', null, '请填写 AI Key'));
        }
        if (!model) {
            throw createAIError('model', t('aiModelRequired', null, '请填写模型名称'));
        }
        const payload = {
            model: model,
            messages: [{ role: 'user', content: '你好' }],
            temperature: 0.8,
            max_tokens: TEST_MAX_TOKENS,
            stream: false
        };
        const headers = {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + apiKey
        };
        const result = await requestWithFallback(
            normalizeEndpoint(endpoint), 'POST', headers, payload, null, REQUEST_TIMEOUT_MS
        );
        if (!result.ok) {
            throw createAIError(result.error.kind, t('aiKeyTestFail', { msg: errorMessage(result.error) }, '连接失败：{msg}'));
        }
        const data = await readResponseJson(result.res);
        const content = extractContent(data);
        if (content == null) {
            throw createAIError('bad', t('aiKeyTestFail', { msg: t('aiBadResponse', null, '模型响应格式不正确') }, '连接失败：{msg}'));
        }
        return String(content);
    }

    /* ================= 设置卡片：AI Key ================= */

    function keyCardHtml() {
        return [
            '<div class="ai-card-head">',
            '    <div class="ai-card-title">' + esc(t('aiKeyTitle', null, 'AI Key设置')) + '</div>',
            '    <div class="ai-card-actions">',
            '        <button type="button" class="ai-btn" id="ai-key-add">' + esc(t('aiKeyAdd', null, '添加')) + '</button>',
            '        <button type="button" class="ai-btn" id="ai-key-delete">' + esc(t('aiKeyDelete', null, '删除')) + '</button>',
            '        <button type="button" class="ai-btn" id="ai-key-batch-delete">' + esc(t('aiKeyBatchDelete', null, '批量删除')) + '</button>',
            '        <button type="button" class="ai-btn" id="ai-key-sort">' + esc(t('aiKeySort', null, '排序')) + '</button>',
            '    </div>',
            '</div>',
            '<div id="ai-key-list" class="ai-list"></div>',
            '<div id="ai-key-sort-hint" class="ai-hint" style="display:none;"></div>',
            '<div class="ai-privacy">' + esc(t('aiKeyPrivacy', null,
                '您在本网站添加的所有Key不上传，保存在本地，仅在调用模型时使用。请勿转发Key或任何带有Key的图片、文件等信息')) + '</div>'
        ].join('\n');
    }

    function batchBarHtml(keys) {
        const selectedCount = keys.filter(k => !!selectedIds[k.id]).length;
        const allSelected = keys.length > 0 && selectedCount === keys.length;
        return [
            '<div class="ai-select-bar">',
            '    <label class="ai-select-all">',
            '        <input type="checkbox" class="ai-check" id="ai-key-select-all"' + (allSelected ? ' checked' : '') + '>',
            '        ' + esc(t('aiKeySelectAll', null, '全选')),
            '    </label>',
            '    <button type="button" class="ai-btn danger" id="ai-key-delete-selected"' + (selectedCount ? '' : ' disabled') + '>' +
                    esc(t('aiKeyDeleteSelected', { n: selectedCount }, '删除选中（{n}）')) + '</button>',
            '    <button type="button" class="ai-btn" id="ai-key-cancel-batch">' + esc(t('aiKeyCancel', null, '取消')) + '</button>',
            '</div>'
        ].join('\n');
    }

    function keyListHtml(keys) {
        if (!keys.length) {
            return '<div class="ai-empty">' + esc(t('aiKeyEmpty', null, '还没有添加 AI Key')) +
                '<br>' + esc(t('aiKeyEmptyHint', null, '点击右上角「添加」填入模型接口和 Key')) + '</div>';
        }
        const rows = keys.map((key, index) => {
            const note = key.note || t('aiKeyUntitled', { n: index + 1 }, 'Key {n}');
            const model = key.model || t('aiKeyModelEmpty', null, '未填写模型');
            const endpoint = key.endpoint || '';
            const active = !!selectedIds[key.id];
            const handle = uiMode === 'sort'
                ? '<div class="ai-drag-handle" data-id="' + esc(key.id) + '" title="' + esc(t('aiKeyDragHint', null, '拖动排序')) + '">⋮⋮</div>'
                : '';
            const check = uiMode === 'batch'
                ? '<input type="checkbox" class="ai-check" data-id="' + esc(key.id) + '"' + (active ? ' checked' : '') + '>'
                : '';
            const del = uiMode === 'delete'
                ? '<button type="button" class="ai-row-delete" data-id="' + esc(key.id) + '" title="' + esc(t('aiKeyDelete', null, '删除')) + '">×</button>'
                : '';
            return '<div class="ai-row" data-id="' + esc(key.id) + '">' + handle + check +
                '<div class="ai-row-main">' +
                    '<div class="ai-row-title">' +
                        '<span class="ai-row-note">' + esc(note) + '</span>' +
                        '<span class="ai-row-model">' + esc(model) + '</span>' +
                    '</div>' +
                    '<div class="ai-row-endpoint">' + esc(endpoint) + '</div>' +
                '</div>' + del + '</div>';
        }).join('');
        return rows + (uiMode === 'batch' ? batchBarHtml(keys) : '');
    }

    function updateModeButtons() {
        const buttons = {
            'ai-key-delete': 'delete',
            'ai-key-batch-delete': 'batch',
            'ai-key-sort': 'sort'
        };
        Object.keys(buttons).forEach(id => {
            const btn = document.getElementById(id);
            if (btn) btn.classList.toggle('active', uiMode === buttons[id]);
        });
        const hint = document.getElementById('ai-key-sort-hint');
        if (hint) {
            if (uiMode === 'sort') {
                hint.style.display = '';
                hint.textContent = t('aiKeySortHint', null, '拖动左侧手柄调整顺序，靠前的 Key 优先使用');
            } else {
                hint.style.display = 'none';
                hint.textContent = '';
            }
        }
    }

    function renderKeyList() {
        const list = document.getElementById('ai-key-list');
        if (!list) return;
        const keys = loadKeys();
        // 清掉已经不存在的选中项
        Object.keys(selectedIds).forEach(id => {
            if (!keys.some(k => k.id === id)) delete selectedIds[id];
        });
        list.innerHTML = keyListHtml(keys);
        bindKeyListEvents();
        updateModeButtons();
    }

    function setUiMode(mode) {
        if (mode === 'batch' || mode === 'delete' || mode === 'sort') {
            uiMode = (uiMode === mode) ? 'normal' : mode;
        } else {
            uiMode = 'normal';
        }
        selectedIds = {};
        if (dragState) endDrag();
        renderKeyList();
    }

    function toggleBatchSelected(id, force) {
        const keys = loadKeys();
        if (!keys.some(k => k.id === id)) return;
        const on = force != null ? !!force : !selectedIds[id];
        if (on) selectedIds[id] = true;
        else delete selectedIds[id];
        renderKeyList();
    }

    function setAllSelected(on) {
        const keys = loadKeys();
        selectedIds = {};
        if (on) keys.forEach(k => { selectedIds[k.id] = true; });
        renderKeyList();
    }

    function findKeyIndexById(id) {
        const keys = loadKeys();
        for (let i = 0; i < keys.length; i++) {
            if (keys[i].id === id) return i;
        }
        return -1;
    }

    function confirmDeleteKeys(ids) {
        const keys = loadKeys();
        const valid = (Array.isArray(ids) ? ids : []).filter(id => keys.some(k => k.id === id));
        if (!valid.length) return;
        const n = valid.length;
        const confirmText = n === 1
            ? t('aiKeyDeleteConfirmOne', null, '确定删除这个 Key 吗？')
            : t('aiKeyDeleteConfirm', { n: n }, '确定删除选中的 {n} 个 Key 吗？');
        const body = '<div class="ai-confirm-text">' + esc(confirmText) + '</div>';
        safeShowModal(t('aiKeyDeleteTitle', null, '删除 AI Key'), body, [
            { text: t('aiKeyCancel', null, '取消'), class: 'cancel', onClick: safeCloseModal },
            {
                text: t('aiKeyDelete', null, '删除'), class: 'danger',
                onClick: () => {
                    safeCloseModal();
                    deleteKeysByIds(valid);
                }
            }
        ]);
    }

    function deleteKeysByIds(ids) {
        const keys = loadKeys();
        const remain = keys.filter(k => ids.indexOf(k.id) < 0);
        const removed = keys.length - remain.length;
        if (!removed) return;
        if (!saveKeys(remain)) return;
        ids.forEach(id => { delete selectedIds[id]; });
        if (!remain.length) uiMode = 'normal';
        renderKeyList();
        safeToast(t('aiKeyDeleted', { n: removed }, '已删除 {n} 个 Key'));
    }

    function deleteSelectedKeys() {
        const keys = loadKeys();
        const ids = keys.filter(k => !!selectedIds[k.id]).map(k => k.id);
        if (!ids.length) {
            safeToast(t('aiKeySelectFirst', null, '请先勾选要删除的 Key'));
            return;
        }
        confirmDeleteKeys(ids);
    }

    /* ---------- 拖动排序（pointer 事件） ---------- */

    function onDragStart(ev) {
        if (uiMode !== 'sort') return;
        if (ev.button != null && ev.button !== 0 && ev.pointerType === 'mouse') return;
        const handle = ev.currentTarget;
        const row = handle && handle.closest ? handle.closest('.ai-row') : null;
        const list = document.getElementById('ai-key-list');
        if (!row || !list) return;
        ev.preventDefault();
        dragState = { row: row, list: list, pointerId: ev.pointerId };
        row.classList.add('dragging');
        try {
            if (handle.setPointerCapture && ev.pointerId != null) handle.setPointerCapture(ev.pointerId);
        } catch (e) { /* 某些环境不支持 pointer capture，忽略 */ }
        document.addEventListener('pointermove', onDragMove, { passive: false });
        document.addEventListener('pointerup', onDragEnd, true);
        document.addEventListener('pointercancel', onDragEnd, true);
    }

    function onDragMove(ev) {
        if (!dragState) return;
        ev.preventDefault();
        const row = dragState.row;
        const list = dragState.list;
        if (!row || !list) return;
        const rows = Array.prototype.slice.call(list.querySelectorAll('.ai-row')).filter(el => el !== row);
        let before = null;
        for (let i = 0; i < rows.length; i++) {
            const rect = rows[i].getBoundingClientRect();
            if (ev.clientY < rect.top + rect.height / 2) {
                before = rows[i];
                break;
            }
        }
        if (before) list.insertBefore(row, before);
        else list.appendChild(row);
    }

    function endDrag() {
        if (!dragState) return;
        const state = dragState;
        dragState = null;
        if (state.row) state.row.classList.remove('dragging');
        document.removeEventListener('pointermove', onDragMove);
        document.removeEventListener('pointerup', onDragEnd, true);
        document.removeEventListener('pointercancel', onDragEnd, true);

        const list = document.getElementById('ai-key-list');
        if (!list) return;
        const keys = loadKeys();
        const byId = {};
        keys.forEach(k => { byId[k.id] = k; });
        const order = Array.prototype.slice.call(list.querySelectorAll('.ai-row'))
            .map(row => row.getAttribute('data-id'))
            .filter(id => byId[id]);
        if (order.length !== keys.length) return;
        const next = order.map(id => byId[id]);
        let changed = false;
        for (let i = 0; i < keys.length; i++) {
            if (keys[i].id !== next[i].id) { changed = true; break; }
        }
        if (!changed) return;
        saveKeys(next);
        renderKeyList();
    }

    function onDragEnd() {
        endDrag();
    }

    /* ---------- 卡片 / 列表事件绑定 ---------- */

    function bindKeyListEvents() {
        const list = document.getElementById('ai-key-list');
        if (!list) return;

        list.querySelectorAll('.ai-row').forEach(row => {
            const id = row.getAttribute('data-id');
            row.addEventListener('click', ev => {
                const target = ev.target;
                if (target && target.closest && (
                    target.closest('.ai-check') ||
                    target.closest('.ai-row-delete') ||
                    target.closest('.ai-drag-handle')
                )) return;
                if (uiMode === 'batch') { toggleBatchSelected(id); return; }
                if (uiMode === 'delete' || uiMode === 'sort') return;
                const index = findKeyIndexById(id);
                if (index >= 0) openKeyEditor(index);
            });
        });

        list.querySelectorAll('.ai-check').forEach(cb => {
            cb.addEventListener('change', () => {
                toggleBatchSelected(cb.getAttribute('data-id'), cb.checked);
            });
        });

        list.querySelectorAll('.ai-row-delete').forEach(btn => {
            btn.addEventListener('click', ev => {
                ev.stopPropagation();
                confirmDeleteKeys([btn.getAttribute('data-id')]);
            });
        });

        list.querySelectorAll('.ai-drag-handle').forEach(handle => {
            handle.addEventListener('pointerdown', onDragStart);
        });

        const selectAll = document.getElementById('ai-key-select-all');
        if (selectAll) selectAll.addEventListener('change', () => setAllSelected(selectAll.checked));

        const deleteSelected = document.getElementById('ai-key-delete-selected');
        if (deleteSelected) deleteSelected.addEventListener('click', deleteSelectedKeys);

        const cancelBatch = document.getElementById('ai-key-cancel-batch');
        if (cancelBatch) cancelBatch.addEventListener('click', () => setUiMode('normal'));
    }

    function bindKeyCardHead() {
        const addBtn = document.getElementById('ai-key-add');
        if (addBtn) addBtn.addEventListener('click', () => openKeyEditor(-1));

        const deleteBtn = document.getElementById('ai-key-delete');
        if (deleteBtn) deleteBtn.addEventListener('click', () => setUiMode('delete'));

        const batchBtn = document.getElementById('ai-key-batch-delete');
        if (batchBtn) batchBtn.addEventListener('click', () => setUiMode('batch'));

        const sortBtn = document.getElementById('ai-key-sort');
        if (sortBtn) sortBtn.addEventListener('click', () => setUiMode('sort'));
    }

    /* ================= Key 编辑弹窗 ================= */

    function showEditorResult(message, ok) {
        const el = document.getElementById('ai-key-test-result');
        if (!el) return;
        el.textContent = message == null ? '' : String(message);
        el.className = 'ai-test-result' + (ok === true ? ' ok' : (ok === false ? ' fail' : ''));
    }

    function openKeyEditor(index) {
        const keys = loadKeys();
        const editing = (index >= 0 && keys[index]) ? keys[index] : null;
        const title = editing
            ? t('aiKeyEditTitle', null, '编辑 AI Key')
            : t('aiKeyAddTitle', null, '添加 AI Key');

        const html = [
            '<div class="ai-form">',
            '    <label class="ai-form-label" for="ai-key-note">' + esc(t('aiKeyNoteLabel', null, '备注（选填）')) + '</label>',
            '    <input type="text" class="modal-input" id="ai-key-note" maxlength="10" autocomplete="off"',
            '           value="' + esc(editing ? editing.note : '') + '"',
            '           placeholder="' + esc(t('aiKeyNotePlaceholder', null, '例如：常用 Key')) + '">',
            '    <label class="ai-form-label" for="ai-key-endpoint">' + esc(t('aiKeyEndpointLabel', null, '模型接口')) + '</label>',
            '    <input type="text" class="modal-input" id="ai-key-endpoint" autocomplete="off" spellcheck="false"',
            '           value="' + esc(editing ? editing.endpoint : '') + '"',
            '           placeholder="' + esc(t('aiKeyEndpointPlaceholder', null, 'https://api.example.com/v1')) + '">',
            '    <label class="ai-form-label" for="ai-key-apikey">' + esc(t('aiKeyApiKeyLabel', null, 'AI Key')) + '</label>',
            '    <input type="password" class="modal-input" id="ai-key-apikey" autocomplete="new-password" spellcheck="false"',
            '           value="' + esc(editing ? editing.apiKey : '') + '"',
            '           placeholder="' + esc(t('aiKeyApiKeyPlaceholder', null, 'sk-...')) + '">',
            '    <label class="ai-form-label" for="ai-key-model-input">' + esc(t('aiKeyModelLabel', null, '模型')) + '</label>',
            '    <div class="ai-inline-row">',
            '        <input type="text" class="modal-input ai-grow" id="ai-key-model-input" autocomplete="off" spellcheck="false"',
            '               value="' + esc(editing ? editing.model : '') + '"',
            '               placeholder="' + esc(t('aiKeyModelPlaceholder', null, '模型名称，可点右侧「拉取」')) + '">',
            '        <button type="button" class="ai-inline-btn" id="ai-key-models-btn">' + esc(t('aiKeyPull', null, '拉取')) + '</button>',
            '    </div>',
            '    <select class="modal-input ai-model-select" id="ai-key-model-select"></select>',
            '    <div class="ai-inline-row ai-test-row">',
            '        <button type="button" class="ai-inline-btn" id="ai-key-test-btn">' + esc(t('aiKeyTest', null, '检查连接')) + '</button>',
            '    </div>',
            '    <div class="ai-test-result" id="ai-key-test-result"></div>',
            '</div>'
        ].join('\n');

        safeShowModal(title, html, [
            { text: t('aiKeyCancel', null, '取消'), class: 'cancel', onClick: safeCloseModal },
            { text: t('aiKeySave', null, '保存'), class: 'confirm', onClick: () => saveKeyFromEditor(index) }
        ]);
        bindEditorEvents();
    }

    function bindEditorEvents() {
        const endpointEl = document.getElementById('ai-key-endpoint');
        const apiKeyEl = document.getElementById('ai-key-apikey');
        const modelEl = document.getElementById('ai-key-model-input');
        const selectEl = document.getElementById('ai-key-model-select');
        const pullBtn = document.getElementById('ai-key-models-btn');
        const testBtn = document.getElementById('ai-key-test-btn');

        const getEndpoint = () => (endpointEl ? endpointEl.value : '');
        const getApiKey = () => (apiKeyEl ? apiKeyEl.value : '');
        const getModel = () => (modelEl ? modelEl.value.trim() : '');

        if (selectEl) {
            selectEl.addEventListener('change', () => {
                if (selectEl.value && modelEl) modelEl.value = selectEl.value;
            });
        }

        if (pullBtn) {
            pullBtn.addEventListener('click', async () => {
                const endpoint = getEndpoint();
                const apiKey = getApiKey();
                if (!endpoint.trim() || !apiKey.trim()) {
                    showEditorResult(t('aiKeyPullNeed', null, '请先填写模型接口和 AI Key'), false);
                    return;
                }
                if (!isValidHttpUrl(endpoint)) {
                    showEditorResult(t('aiEndpointInvalid', null, '接口地址需要以 http:// 或 https:// 开头'), false);
                    return;
                }
                const oldText = pullBtn.textContent;
                pullBtn.disabled = true;
                pullBtn.textContent = t('aiKeyPulling', null, '拉取中…');
                showEditorResult(t('aiKeyPulling', null, '拉取中…'), null);
                try {
                    const models = await fetchModelsForEndpoint(endpoint, apiKey);
                    if (selectEl) {
                        if (!models.length) {
                            selectEl.innerHTML = '';
                            selectEl.style.display = 'none';
                            showEditorResult(t('aiKeyPullEmpty', null, '没有拉到可用模型，请检查接口和 Key'), false);
                        } else {
                            selectEl.innerHTML = models.map(m =>
                                '<option value="' + esc(m) + '">' + esc(m) + '</option>').join('');
                            // 注意：CSS 里 .ai-model-select 默认 display:none，这里必须显式给 block，
                            // 用 '' 只会清掉内联样式、回落到样式表的 none，下拉框永远不会出现。
                            selectEl.style.display = 'block';
                            if (modelEl && !modelEl.value.trim()) modelEl.value = models[0];
                            showEditorResult(t('aiKeyPullDone', { n: models.length }, '已拉取 {n} 个模型，可在下拉框中选择'), true);
                        }
                    } else {
                        showEditorResult(t('aiKeyPullDone', { n: models.length }, '已拉取 {n} 个模型，可在下拉框中选择'), true);
                    }
                } catch (err) {
                    showEditorResult(err && err.message ? err.message : String(err), false);
                } finally {
                    pullBtn.disabled = false;
                    pullBtn.textContent = oldText;
                }
            });
        }

        if (testBtn) {
            testBtn.addEventListener('click', async () => {
                const endpoint = getEndpoint();
                const apiKey = getApiKey();
                const model = getModel();
                if (!endpoint.trim() || !apiKey.trim()) {
                    showEditorResult(t('aiKeyPullNeed', null, '请先填写模型接口和 AI Key'), false);
                    return;
                }
                if (!model) {
                    showEditorResult(t('aiModelRequired', null, '请填写模型名称'), false);
                    return;
                }
                const oldText = testBtn.textContent;
                testBtn.disabled = true;
                testBtn.textContent = t('aiKeyTesting', null, '检查中…');
                showEditorResult(t('aiKeyTesting', null, '检查中…'), null);
                try {
                    const content = await checkConnectionValues(endpoint, apiKey, model);
                    const shown = content && content.trim()
                        ? content.trim()
                        : t('aiKeyTestEmpty', null, '（模型没有返回内容）');
                    showEditorResult(t('aiKeyTestOk', { msg: shown }, '连接成功，模型回复：{msg}'), true);
                } catch (err) {
                    showEditorResult(err && err.message ? err.message : String(err), false);
                } finally {
                    testBtn.disabled = false;
                    testBtn.textContent = oldText;
                }
            });
        }
    }

    function saveKeyFromEditor(index) {
        const getValue = id => {
            const el = document.getElementById(id);
            return el ? el.value : '';
        };
        const note = String(getValue('ai-key-note') || '').trim().slice(0, 10);
        const endpoint = trimTrailingSlash(getValue('ai-key-endpoint'));
        const apiKey = String(getValue('ai-key-apikey') || '').trim();
        let model = String(getValue('ai-key-model-input') || '').trim();

        const selectEl = document.getElementById('ai-key-model-select');
        if (!model && selectEl && selectEl.style.display !== 'none' && selectEl.value) {
            model = selectEl.value;
        }

        if (!endpoint || !apiKey || !model) {
            showEditorResult(t('aiKeyFillRequired', null, '请填写模型接口、AI Key 和模型'), false);
            return;
        }
        if (!isValidHttpUrl(endpoint)) {
            showEditorResult(t('aiEndpointInvalid', null, '接口地址需要以 http:// 或 https:// 开头'), false);
            return;
        }

        const keys = loadKeys();
        if (index >= 0 && keys[index]) {
            keys[index] = Object.assign({}, keys[index], {
                note: note,
                endpoint: endpoint,
                apiKey: apiKey,
                model: model
            });
        } else {
            keys.push({
                id: genKeyId(),
                note: note,
                endpoint: endpoint,
                apiKey: apiKey,
                model: model,
                createdAt: Date.now()
            });
        }
        if (!saveKeys(keys)) {
            showEditorResult(t('aiKeySaveFail', null, '保存 AI Key 失败，本地存储空间可能不足'), false);
            return;
        }
        noKeyWarned = false;
        safeCloseModal();
        renderSettings();
        safeToast(t('aiKeySaved', null, '已保存 AI Key'));
    }

    /* ================= 设置卡片：AI Chat ================= */

    function chatCardHtml() {
        const prefs = loadPrefs();
        return [
            '<div class="ai-card-head">',
            '    <div class="ai-card-title">' + esc(t('aiChatTitle', null, 'AI Chat 设置')) + '</div>',
            '</div>',
            '<div class="ai-field">',
            '    <div class="setting-row">',
            '        <span class="setting-label">' + esc(t('aiContextLabel', null, '上下文长度')) + '</span>',
            '        <span class="setting-value" id="ai-context-value">' + prefs.contextLength + '</span>',
            '    </div>',
            '    <input type="range" class="setting-range" id="ai-context-range" min="' + MIN_CONTEXT_LENGTH +
                    '" max="' + MAX_CONTEXT_LENGTH + '" step="' + CONTEXT_STEP + '" value="' + prefs.contextLength + '">',
            '    <div class="ai-inline-row">',
            '        <input type="number" class="ai-number" id="ai-context-input" min="' + MIN_CONTEXT_LENGTH +
                        '" max="' + MAX_CONTEXT_LENGTH + '" step="' + CONTEXT_STEP + '" inputmode="numeric" value="' + prefs.contextLength + '">',
            '        <span class="ai-unit">token</span>',
            '    </div>',
            '    <div class="setting-hint">' + esc(t('aiContextHint', null, '影响Token消耗和AI记忆长度')) + '</div>',
            '</div>',
            '<div class="ai-field">',
            '    <div class="setting-row">',
            '        <span class="setting-label">' + esc(t('aiReplySpeedLabel', null, '回复速度')) + '</span>',
            '        <span class="setting-value" id="ai-speed-value">' + prefs.replyDelay + 'ms</span>',
            '    </div>',
            '    <input type="range" class="setting-range" id="ai-speed-range" min="' + MIN_REPLY_DELAY +
                    '" max="' + MAX_REPLY_DELAY + '" step="' + REPLY_DELAY_STEP + '" value="' + prefs.replyDelay + '">',
            '    <div class="ai-inline-row">',
            '        <input type="number" class="ai-number" id="ai-speed-input" min="' + MIN_REPLY_DELAY +
                        '" max="' + MAX_REPLY_DELAY + '" step="' + REPLY_DELAY_STEP + '" inputmode="numeric" value="' + prefs.replyDelay + '">',
            '        <span class="ai-unit">ms</span>',
            '    </div>',
            '    <div class="setting-hint">' + esc(t('aiReplySpeedHint', null, '用户发消息后等待该毫秒数再请求 AI；等待期间可继续追加信息，追加后重新计时')) + '</div>',
            '</div>',
            '<div class="ai-hint warn" id="ai-agents-hint" style="display:none;">' +
                esc(t('aiAgentsMissing', null, 'agents.json 尚未填写，当前使用默认设定')) + '</div>'
        ].join('\n');
    }

    function syncPrefControls() {
        const prefs = loadPrefs();
        safeSetValue('ai-context-range', prefs.contextLength);
        safeSetValue('ai-context-input', prefs.contextLength);
        safeSetValue('ai-speed-range', prefs.replyDelay);
        safeSetValue('ai-speed-input', prefs.replyDelay);
        safeSetText('ai-context-value', String(prefs.contextLength));
        safeSetText('ai-speed-value', prefs.replyDelay + 'ms');
    }

    function bindChatCard() {
        const ctxRange = document.getElementById('ai-context-range');
        const ctxInput = document.getElementById('ai-context-input');
        const speedRange = document.getElementById('ai-speed-range');
        const speedInput = document.getElementById('ai-speed-input');

        if (ctxRange) {
            ctxRange.addEventListener('input', () => {
                setPrefs({ contextLength: ctxRange.value });
            });
        }
        if (ctxInput) {
            ctxInput.addEventListener('change', () => {
                setPrefs({ contextLength: ctxInput.value });
                syncPrefControls();
            });
            ctxInput.addEventListener('keydown', ev => {
                if (ev.key === 'Enter') { ev.preventDefault(); ctxInput.blur(); }
            });
        }
        if (speedRange) {
            speedRange.addEventListener('input', () => {
                setPrefs({ replyDelay: speedRange.value });
            });
        }
        if (speedInput) {
            speedInput.addEventListener('change', () => {
                setPrefs({ replyDelay: speedInput.value });
                syncPrefControls();
            });
            speedInput.addEventListener('keydown', ev => {
                if (ev.key === 'Enter') { ev.preventDefault(); speedInput.blur(); }
            });
        }
        syncPrefControls();
    }

    /* ================= 设置 UI：对外入口 ================= */

    /** 把两个设置卡片渲染进 #ai-key-card / #ai-chat-card（可重复调用，幂等） */
    function renderSettings() {
        const keyCard = document.getElementById('ai-key-card');
        const chatCard = document.getElementById('ai-chat-card');
        if (keyCard) {
            keyCard.innerHTML = keyCardHtml();
            bindKeyCardHead();
            renderKeyList();
        }
        if (chatCard) {
            chatCard.innerHTML = chatCardHtml();
            bindChatCard();
        }
        updateAgentsHint();
    }

    /** 刷新设置 UI（偏好控件 + Key 列表 + agents 提示）；卡片还没渲染时补渲染 */
    function updateSettingsUI() {
        const keyCard = document.getElementById('ai-key-card');
        const chatCard = document.getElementById('ai-chat-card');
        if (!keyCard && !chatCard) return;
        if (!document.getElementById('ai-key-list') && !document.getElementById('ai-context-range')) {
            renderSettings();
            return;
        }
        syncPrefControls();
        if (document.getElementById('ai-key-list')) renderKeyList();
        updateAgentsHint();
    }

    /* ================= 聊天：AI 回复判定 ================= */

    /**
     * 判断一个学生对象是否支持 AI：
     *   - 市民机器人（displayName 含「市民」）不支持
     *   - displayName 以 ? 开头 / 全为 ?（例如 ???）不支持
     *   - 非学生 / 非扮演对象（baseId 330 市民机器人、399 启示录的天使、409 扭来扭去、439 老师）不支持
     *   - 自定义学生（custom === true）支持
     *   - 其余官方学生支持
     */
    function canUseAI(student) {
        if (!student || typeof student !== 'object') return false;
        // 群聊合成学生不是真实学生（群聊可用性由成员判定）
        if (student.group === true) return false;
        // 自定义学生由用户创建，始终支持（即使名字里带特殊字符）
        if (student.custom === true) return true;

        const name = String(
            student.displayName != null ? student.displayName
                : (student.name != null ? student.name : '')
        ).trim();
        if (!name) return false;
        if (name.indexOf('市民') >= 0) return false;
        // 「???」「？？？」这类占位角色不支持（全角/半角问号都算）
        const compact = name.replace(/\s+/g, '').replace(/？/g, '?');
        if (/^\?+$/.test(compact)) return false;
        if (compact.charAt(0) === '?') return false;

        const baseId = Number(student.baseId != null ? student.baseId : student.id);
        // 非学生 / 非 AI 扮演对象：市民机器人(330)、启示录的天使(399)、扭来扭去(409)、老师(439，玩家本人)
        if (baseId === 330 || baseId === 399 || baseId === 409 || baseId === 439) return false;
        return true;
    }

    /** 当前聊天是否支持 AI（群聊：至少 1 个成员支持） */
    function chatCanUseAI() {
        if (!adapter) return false;
        const entry = adapterCall('getEntry');
        if (!entry) return false;
        const isGroup = !!adapterCall('isGroup');
        let members = adapterCall('getMembers');
        if (!Array.isArray(members)) members = [];
        if (isGroup) return members.some(canUseAI);
        const stu = adapterCall('getStudent') || (members.length ? members[0] : null);
        return canUseAI(stu);
    }

    /** 本轮可以参与 AI 回复的学生：筛选支持 AI 的成员，群聊里排除当前「我方」发言人 */
    function collectReplyCandidates(isGroup, members, excludeId) {
        const list = (Array.isArray(members) ? members : []).filter(canUseAI);
        if (!isGroup) return list.slice(0, 1);
        const ex = Number(excludeId);
        const rest = list.filter(m => !(Number.isFinite(ex) && ex > 0 && Number(m.id) === ex));
        return rest;
    }

    /** 群聊里按模型返回的 name 匹配学生（匹配不到时退回第一位候选） */
    function pickReplySpeaker(name, candidates) {
        const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
        if (!list.length) return null;
        const target = normalizeName(name);
        if (target) {
            let hit = list.find(m => normalizeName(m.displayName) === target);
            if (!hit) hit = list.find(m => normalizeName(m.shortName) === target);
            if (!hit) {
                hit = list.find(m => {
                    const dn = normalizeName(m.displayName);
                    return dn && (dn.indexOf(target) >= 0 || target.indexOf(dn) >= 0);
                });
            }
            if (!hit) {
                hit = list.find(m => {
                    const bn = normalizeName(baseDisplayName(m));
                    return bn && target.indexOf(bn) >= 0;
                });
            }
            if (hit) return hit;
        }
        return list[0];
    }

    function warnNoKey() {
        if (noKeyWarned) return;
        noKeyWarned = true;
        safeToast(t('aiNoKey', null, '还没有可用的 AI Key，请先在「更多 → 通用设置」中添加'));
    }

    /* ================= 聊天：用户发消息后的 AI 流程 ================= */

    /* ---- 等待计时：等待期是留给用户追加信息的时间，期间不显示打字动画 ---- */
    let waitTimer = null;       // 「回复速度」计时器
    let waitChatId = '';        // 计时结束后应回复的会话
    let waitExpired = false;    // 计时已到期，但上一轮请求仍在进行

    /**
     * 用户发出一条消息后调用（index.html 的 commitSendText 里触发；「发送」与「追加」都会调用）：
     *   判空 → 是否支持 AI → 是否有 Key → 重置等待计时（不显示打字动画）
     *   等待期内再次发送/追加：清除旧计时并重新开始
     *   计时结束：显示「正在输入」→ 构建上下文 → 请求 → setTyping(false) → 逐条 addReply
     */
    function onUserMessage(opts) {
        const options = opts || {};
        if (!adapter) return;

        const entry = adapterCall('getEntry');
        if (!entry) return;
        const chatId = String(options.chatId != null ? options.chatId : (adapterCall('getChatId') || ''));
        if (!chatId) return;
        if (!chatCanUseAI()) return;

        const keys = loadKeys();
        if (!keys.length) { warnNoKey(); return; }

        const prefs = loadPrefs();
        // 追加信息：重新计算等待时间
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
        waitChatId = chatId;
        waitExpired = false;
        waitTimer = setTimeout(() => {
            waitTimer = null;
            if (busy) { waitExpired = true; return; }   // 上一轮还在请求：结束后再开始本轮
            runScheduledRound();
        }, prefs.replyDelay);
    }

    /** 等待时间结束：开始请求 AI（此时才显示「正在输入」） */
    async function runScheduledRound() {
        if (busy) { waitExpired = true; return; }
        const chatId = waitChatId;
        if (!chatId) return;
        // 等待期间聊天被关闭 / 切换：放弃本轮
        if (String(adapterCall('getChatId') || '') !== chatId || !adapterCall('getEntry')) {
            waitChatId = '';
            waitExpired = false;
            return;
        }

        busy = true;
        waitExpired = false;
        let typingShown = false;
        let round = null;
        const hideTyping = () => {
            if (!typingShown) return;
            typingShown = false;
            adapterCall('setTyping', false);
        };

        try {
            // 等待时间已结束，现在是等 AI 回复：显示打字动画
            adapterCall('setTyping', true);
            typingShown = true;

            const prefs = loadPrefs();
            const isGroup = !!adapterCall('isGroup');
            let members = adapterCall('getMembers');
            if (!Array.isArray(members) || !members.length) {
                const stu = adapterCall('getStudent');
                members = stu ? [stu] : [];
            }
            const speakerId = Number(adapterCall('getSpeakerId'));
            const candidates = collectReplyCandidates(isGroup, members, isGroup ? speakerId : null);
            if (!candidates.length) { hideTyping(); return; }

            const history = sanitizeHistory(adapterCall('getHistory'));
            const messages = buildMessages({
                members: candidates,
                isGroup: isGroup,
                history: history,
                contextLength: prefs.contextLength
            });
            round = {
                chatId: chatId,
                isGroup: isGroup,
                candidates: candidates,
                messages: messages,
                maxTokens: CHAT_MAX_TOKENS
            };

            const result = await requestChatMessages(messages, { maxTokens: CHAT_MAX_TOKENS });
            hideTyping();
            // 回复按原会话落位（用户已切走时由 addReplyToChat 写入并标记未读）
            insertRoundReplies(round, result.content);
        } catch (err) {
            hideTyping();
            // 发送失败：网络类错误进入「待重发列表」，网络恢复后自动重试；用户可随时取消
            if (round && isRetryableError(err) && enqueueRound(round, err)) return;
            safeToast(err && err.message ? err.message : t('aiRequestFail', null, 'AI 请求失败'));
        } finally {
            hideTyping();
            busy = false;
            // 计时器在上一轮请求期间到期：上一轮结束后立即开始本轮（新一轮仍会先显示打字动画）
            if (waitExpired && !waitTimer && waitChatId) {
                waitExpired = false;
                runScheduledRound();
            }
        }
    }

    /* ================= 发送失败重试队列（网络恢复后自动重发，可取消） ================= */

    const RETRY_MAX = 20;
    const RETRY_INTERVAL_MS = 15000;
    let retryQueue = [];       // [{id, chatId, title, isGroup, candidates, messages, maxTokens, attempts, lastError, createdAt}]
    let retryTimer = null;
    let retrying = false;

    /** 只有「可能因为网络恢复而成功」的错误才自动重试 */
    function isRetryableError(err) {
        if (!err) return false;
        const kind = err.kind;
        const msg = String(err.message == null ? '' : err.message);
        if (kind === 'network' || kind === 'timeout') return true;
        if (kind === 'apifail' || kind === 'http') {
            // 429 / 5xx 属于临时性故障；401/403/400 等重试也不会成功
            return /\b(429|5\d\d)\b/.test(msg) || /超时|timeout|网络/.test(msg);
        }
        return false;
    }

    function chatTitleOf(chatId) {
        try {
            const v = adapterCall('getChatTitle', chatId);
            if (v) return String(v);
        } catch (e) { /* ignore */ }
        return String(chatId == null ? '' : chatId);
    }

    function insertRoundReplies(round, content) {
        const replies = parseReplies(content).slice(0, MAX_REPLIES_PER_ROUND);
        if (!replies.length) {
            safeToast(t('aiEmptyReply', null, 'AI 没有返回有效回复'));
            return 0;
        }
        const currentChat = String(adapterCall('getChatId') || '');
        let inserted = 0;
        replies.forEach(reply => {
            const text = String(reply && reply.text != null ? reply.text : '').trim();
            if (!text) return;
            let sid = null;
            if (round.isGroup) {
                const speaker = pickReplySpeaker(reply.name, round.candidates);
                if (speaker) sid = Number(speaker.id);
            }
            if (currentChat === round.chatId) {
                adapterCall('addReply', { sid: sid, text: text });
            } else if (typeof adapter.addReplyToChat === 'function') {
                // 用户已经切到别的会话：回复仍要落回原会话，并提示未读
                adapterCall('addReplyToChat', round.chatId, { sid: sid, text: text });
            }
            inserted++;
        });
        return inserted;
    }

    function enqueueRound(round, err) {
        if (!round || !round.chatId) return false;
        const item = {
            id: 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
            chatId: round.chatId,
            title: chatTitleOf(round.chatId),
            isGroup: !!round.isGroup,
            candidates: (round.candidates || []).map(c => ({
                id: c.id, displayName: c.displayName, shortName: c.shortName
            })),
            messages: round.messages,
            maxTokens: round.maxTokens,
            attempts: 1,
            lastError: errorMessage(err),
            createdAt: Date.now()
        };
        retryQueue.unshift(item);
        if (retryQueue.length > RETRY_MAX) retryQueue.length = RETRY_MAX;
        renderRetryPanel();
        safeToast(t('aiRetryQueued', null, '发送失败，已加入待重发列表（可取消）'));
        return true;
    }

    function removeQueueItem(id) {
        const before = retryQueue.length;
        retryQueue = retryQueue.filter(x => x.id !== id);
        if (retryQueue.length !== before) renderRetryPanel();
    }

    function cancelRetryItem(id) {
        removeQueueItem(id);
        safeToast(t('aiRetryCanceled', null, '已取消发送'));
    }

    function renderRetryPanel() {
        let el = document.getElementById('ai-retry-panel');
        if (!retryQueue.length) {
            if (el) el.remove();
            return;
        }
        if (!el) {
            el = document.createElement('div');
            el.id = 'ai-retry-panel';
            el.className = 'ai-retry-panel';
            document.body.appendChild(el);
        }
        const items = retryQueue.map(item => {
            const label = t('aiRetryItem', { title: item.title }, '「{title}」的回复待重发');
            return '<div class="ai-retry-item" data-id="' + esc(item.id) + '">' +
                '<div class="ai-retry-text">' + esc(label) +
                '<div class="ai-retry-reason">' + esc(item.lastError || '') + '</div>' +
                '</div>' +
                '<div class="ai-retry-actions">' +
                '<button type="button" class="ai-retry-btn" data-action="retry">' + esc(t('aiRetryRetry', null, '重试')) + '</button>' +
                '<button type="button" class="ai-retry-btn danger" data-action="cancel">' + esc(t('aiRetryCancel', null, '取消')) + '</button>' +
                '</div>' +
                '</div>';
        }).join('');
        el.innerHTML = '<div class="ai-retry-head">' + esc(t('aiRetryTitle', { n: retryQueue.length }, '待重发（{n}）')) + '</div>' + items;
        // 事件只绑一次（面板复用）
        if (!el.dataset.bound) {
            el.dataset.bound = '1';
            el.addEventListener('click', e => {
                const btn = e.target && e.target.closest ? e.target.closest('.ai-retry-btn') : null;
                if (!btn) return;
                const row = btn.closest('.ai-retry-item');
                const id = row ? row.dataset.id : '';
                if (!id) return;
                if (btn.dataset.action === 'cancel') cancelRetryItem(id);
                else if (btn.dataset.action === 'retry') flushQueue(true);
            });
        }
    }

    /** 依次重试队列里的项目；force=true 表示用户手动点「重试」 */
    async function flushQueue(force) {
        if (retrying || !retryQueue.length) return { done: 0, left: retryQueue.length };
        if (!force && typeof navigator !== 'undefined' && navigator.onLine === false) {
            return { done: 0, left: retryQueue.length };
        }
        retrying = true;
        let done = 0;
        try {
            const snapshot = retryQueue.slice();
            for (const item of snapshot) {
                if (!retryQueue.some(x => x.id === item.id)) continue;   // 期间被取消
                try {
                    const result = await requestChatMessages(item.messages, { maxTokens: item.maxTokens || CHAT_MAX_TOKENS });
                    removeQueueItem(item.id);
                    insertRoundReplies({
                        chatId: item.chatId,
                        isGroup: item.isGroup,
                        candidates: item.candidates
                    }, result.content);
                    done++;
                    safeToast(t('aiRetryDone', null, '重发成功'));
                } catch (err) {
                    item.attempts = (item.attempts || 0) + 1;
                    item.lastError = errorMessage(err);
                    if (!isRetryableError(err)) {
                        removeQueueItem(item.id);
                        safeToast(t('aiRetryDropped', { msg: item.lastError }, '重发失败，已移出列表：{msg}'));
                    } else {
                        renderRetryPanel();
                    }
                }
            }
        } finally {
            retrying = false;
            renderRetryPanel();
        }
        return { done: done, left: retryQueue.length };
    }

    function ensureRetryTimer() {
        if (retryTimer) return;
        if (typeof window !== 'undefined' && window.addEventListener) {
            window.addEventListener('online', () => { flushQueue(false); });
        }
        retryTimer = setInterval(() => {
            if (retryQueue.length && !retrying) flushQueue(false);
        }, RETRY_INTERVAL_MS);
    }

    /* ================= 初始化 / 对外 API ================= */

    /** 初始化（可重复调用，幂等）：保存 adapter、渲染设置卡片、异步加载 agents.json */
    function init(nextAdapter) {
        if (nextAdapter && typeof nextAdapter === 'object') adapter = nextAdapter;
        inited = true;
        renderSettings();
        ensureRetryTimer();
        ensureAgentsLoaded();
        return window.MomoAI;
    }

    /** 重新加载 agents.json（调试 / 设置页刷新用） */
    function reloadAgents() {
        agentsPromise = null;
        agentsState = { ok: false, header: DEFAULT_HEADER, students: [], loaded: false, error: '' };
        updateAgentsHint();
        return ensureAgentsLoaded();
    }

    function getLastRequest() {
        if (!lastRequest) return null;
        return {
            url: lastRequest.url,
            method: lastRequest.method,
            body: lastRequest.body,
            viaProxy: lastRequest.viaProxy,
            keyId: lastRequest.keyId,
            targetUrl: lastRequest.targetUrl
        };
    }

    window.MomoAI = {
        version: '1.1.0',
        init: init,
        renderSettings: renderSettings,
        updateSettingsUI: updateSettingsUI,
        onUserMessage: onUserMessage,
        isBusy: () => busy,
        getLastRequest: getLastRequest,
        getKeys: getKeys,
        setKeys: setKeys,
        getPrefs: getPrefs,
        setPrefs: setPrefs,
        reloadAgents: reloadAgents,
        // 发送失败重试队列
        getPendingQueue: () => retryQueue.map(x => ({
            id: x.id, chatId: x.chatId, title: x.title, attempts: x.attempts, lastError: x.lastError
        })),
        flushPendingQueue: () => flushQueue(true),
        cancelPending: id => cancelRetryItem(id),
        __test: {
            getKeys: getKeys,
            setKeys: setKeys,
            getPrefs: getPrefs,
            setPrefs: setPrefs,
            normalizeEndpoint: normalizeEndpoint,
            normalizeModelsEndpoint: normalizeModelsEndpoint,
            estimateTokens: estimateTokens,
            parseReplies: parseReplies,
            buildMessages: buildMessages,
            canUseAI: canUseAI,
            parseAgentsFile: parseAgentsFile,
            getLastRequest: getLastRequest,
            defaultHeader: () => DEFAULT_HEADER,
            getPendingQueue: () => retryQueue.map(x => ({
                id: x.id, chatId: x.chatId, title: x.title, attempts: x.attempts, lastError: x.lastError
            })),
            flushPendingQueue: () => flushQueue(true),
            cancelPending: id => cancelRetryItem(id),
            isRetryableError: isRetryableError,
            // 等待计时状态（测试用）：waiting=等待用户追加信息中；busy=正在请求 AI；expired=计时已到但上轮未结束
            getRoundState: () => ({
                busy: busy,
                waiting: !!waitTimer,
                waitChatId: waitChatId,
                waitExpired: waitExpired
            }),
            getAgentsState: () => ({
                ok: agentsState.ok,
                header: agentsState.header,
                students: agentsState.students.slice(),
                loaded: agentsState.loaded,
                error: agentsState.error
            }),
            resetLastRequest: () => { lastRequest = null; }
        }
    };
})();
