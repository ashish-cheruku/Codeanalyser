const { sendToRenderer } = require('./ipc');
const storage  = require('../storage');
const codebase = require('./codebase');

const GROQ_CHAT_URL  = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_AUDIO_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENAI_URL     = 'https://api.openai.com/v1/chat/completions';
const ANTHROPIC_URL  = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VER  = '2023-06-01';

const MODEL_FAST   = 'llama-3.3-70b-versatile';
const MODEL_CLAUDE = 'claude-sonnet-4-6';
const MODEL_GPT    = 'gpt-5.4';

let conversationHistory = [];

function clearHistory() {
    conversationHistory = [];
}

// ── Transcription (Groq Whisper — unchanged) ──────────────────────────────────
async function transcribeAudio(wavBuffer) {
    const creds  = storage.getCredentials();
    const apiKey = (creds.groqApiKey || process.env.GROQ_API_KEY || '').trim();
    if (!apiKey) throw new Error('No Groq API key configured. Add it in Settings.');

    const blob = new Blob([wavBuffer], { type: 'audio/wav' });
    const form = new FormData();
    form.append('file', blob, 'audio.wav');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'text');

    const res = await fetch(GROQ_AUDIO_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
    });

    if (!res.ok) {
        const text = await res.text().catch(() => res.statusText);
        throw new Error(`Groq Whisper ${res.status}: ${text}`);
    }

    return (await res.text()).trim();
}

// ── OpenAI-compatible streaming (Groq + OpenAI + OpenRouter) ─────────────────
async function streamOpenAICompat({ apiUrl, apiKey, extraHeaders = {}, model, messages }) {
    const headers = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...extraHeaders,
    };

    const res = await fetch(apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages, stream: true, max_tokens: 8192, temperature: 0.3 }),
    });

    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message || `API ${res.status}: ${res.statusText}`);
    }

    let fullText = '';
    let isFirst  = true;
    let buf      = '';
    const decoder = new TextDecoder();

    for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') break;
            let parsed; try { parsed = JSON.parse(data); } catch (_) { continue; }
            const delta = parsed.choices?.[0]?.delta?.content;
            if (!delta) continue;
            fullText += delta;
            sendToRenderer(isFirst ? 'ai-response-start' : 'ai-response-chunk', fullText);
            isFirst = false;
        }
    }

    sendToRenderer('ai-response-end', fullText);
    return fullText;
}

// ── Anthropic streaming ───────────────────────────────────────────────────────
async function streamAnthropic({ apiKey, model, systemPrompt, messages }) {
    const res = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VER,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model,
            system: systemPrompt,
            messages,
            stream: true,
            max_tokens: 8192,
        }),
    });

    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message || `Anthropic ${res.status}: ${res.statusText}`);
    }

    let fullText = '';
    let isFirst  = true;
    let buf      = '';
    const decoder = new TextDecoder();

    for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            let parsed; try { parsed = JSON.parse(raw); } catch (_) { continue; }
            if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') {
                const delta = parsed.delta.text;
                if (!delta) continue;
                fullText += delta;
                sendToRenderer(isFirst ? 'ai-response-start' : 'ai-response-chunk', fullText);
                isFirst = false;
            }
        }
    }

    sendToRenderer('ai-response-end', fullText);
    return fullText;
}

const DEFAULT_SYSTEM_PROMPT =
    'You are an expert software engineer and code analyst. ' +
    'Answer questions precisely and accurately based on the code and context provided. ' +
    'If you are not sure about something, say so — do not guess or hallucinate function names, ' +
    'APIs, or behaviour. When referencing code, cite the exact file path and line numbers. ' +
    'Keep answers concise and direct.';

// ── Build context-enriched system prompt ─────────────────────────────────────
async function buildSystemPrompt(userMessage) {
    const settings = storage.getSettings();
    const creds    = storage.getCredentials();
    let sysPrompt  = settings.systemPrompt || DEFAULT_SYSTEM_PROMPT;

    const cbStats = codebase.getIndexStats();
    if (cbStats) {
        const geminiApiKey = (creds.geminiApiKey || '').trim() || null;

        // Only use recent *user* messages to enrich the search query — never
        // assistant replies, which can pull in unrelated code from prior answers.
        const recentUserCtx = conversationHistory
            .filter(m => m.role === 'user')
            .slice(-2)
            .map(m => m.content)
            .join(' ')
            .slice(0, 200);
        const query = recentUserCtx ? `${userMessage} ${recentUserCtx}` : userMessage;

        const chunks = await codebase.search(query, 5, geminiApiKey);
        if (chunks.length > 0) {
            const ctx  = codebase.formatContext(chunks);
            const mode = cbStats.hasEmbeddings ? 'BM25 + semantic' : 'BM25';
            sysPrompt  = `${sysPrompt}\n\nCodebase: **${cbStats.folderName}** (${cbStats.fileCount} files, ${mode}). Answer using the retrieved code below. Cite file paths and line numbers.\n\n${ctx}`;
        }
    }
    return sysPrompt;
}

// ── Main sendMessage — chatMode: 'fast' | 'claude' | 'gpt' | undefined ────────
async function sendMessage(userMessage, chatMode = 'fast') {
    const settings = storage.getSettings();
    const creds    = storage.getCredentials();

    const sysPrompt  = await buildSystemPrompt(userMessage);
    const history    = conversationHistory.slice(-12);
    const userMsgObj = { role: 'user', content: userMessage };

    let fullText = '';

    if (chatMode === 'claude') {
        const apiKey = (creds.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '').trim();
        if (!apiKey) throw new Error('No Anthropic API key configured. Add it in Settings.');
        sendToRenderer('ai-model-used', MODEL_CLAUDE);
        fullText = await streamAnthropic({
            apiKey,
            model: MODEL_CLAUDE,
            systemPrompt: sysPrompt,
            messages: [...history, userMsgObj],
        });

    } else if (chatMode === 'gpt') {
        const apiKey = (creds.openAiApiKey || process.env.OPENAI_API_KEY || '').trim();
        if (!apiKey) throw new Error('No OpenAI API key configured. Add it in Settings.');
        sendToRenderer('ai-model-used', MODEL_GPT);
        fullText = await streamOpenAICompat({
            apiUrl: OPENAI_URL,
            apiKey,
            model: MODEL_GPT,
            messages: [{ role: 'system', content: sysPrompt }, ...history, userMsgObj],
        });

    } else if (settings.provider === 'openrouter' && chatMode === 'fast') {
        // openrouter still respects "fast" chip (uses their routing)
        const apiKey = (creds.openRouterApiKey || process.env.OPENROUTER_API_KEY || '').trim();
        if (!apiKey) throw new Error('No OpenRouter API key configured. Add it in Settings.');
        const model = settings.openRouterModel || 'anthropic/claude-3.5-sonnet';
        sendToRenderer('ai-model-used', model);
        fullText = await streamOpenAICompat({
            apiUrl: OPENROUTER_URL,
            apiKey,
            model,
            messages: [{ role: 'system', content: sysPrompt }, ...history, userMsgObj],
            extraHeaders: {
                'HTTP-Referer': 'https://github.com/ashish-cheruku/CodeAnalyser',
                'X-Title': 'CodeAnalyser',
            },
        });

    } else {
        // Default: Groq fast
        const apiKey = (creds.groqApiKey || process.env.GROQ_API_KEY || '').trim();
        if (!apiKey) throw new Error('No Groq API key configured. Add it in Settings.');
        const model = settings.groqModel || MODEL_FAST;
        sendToRenderer('ai-model-used', model);
        fullText = await streamOpenAICompat({
            apiUrl: GROQ_CHAT_URL,
            apiKey,
            model,
            messages: [{ role: 'system', content: sysPrompt }, ...history, userMsgObj],
        });
    }

    if (fullText) {
        conversationHistory.push({ role: 'user',      content: userMessage });
        conversationHistory.push({ role: 'assistant', content: fullText });
    }

    return fullText;
}

// ── Non-streaming calls (Notes AI) ────────────────────────────────────────────
async function callGroqOnce(systemPrompt, userText) {
    const creds  = storage.getCredentials();
    const apiKey = (creds.groqApiKey || process.env.GROQ_API_KEY || '').trim();
    if (!apiKey) throw new Error('No Groq API key configured. Add it in Settings.');
    const settings = storage.getSettings();
    const model  = settings.groqModel || MODEL_FAST;

    const res = await fetch(GROQ_CHAT_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model,
            messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userText }],
            stream: false,
            max_tokens: 4096,
            temperature: 0.3,
        }),
    });

    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message || `Groq ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    return (data.choices?.[0]?.message?.content || '').trim();
}

async function callAnthropicOnce(systemPrompt, userText) {
    const creds  = storage.getCredentials();
    const apiKey = (creds.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '').trim();
    if (!apiKey) throw new Error('No Anthropic API key configured. Add it in Settings.');

    const res = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VER,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model: MODEL_CLAUDE,
            system: systemPrompt,
            messages: [{ role: 'user', content: userText }],
            stream: false,
            max_tokens: 4096,
        }),
    });

    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message || `Anthropic ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    return (data.content?.[0]?.text || '').trim();
}

async function callOpenAIOnce(systemPrompt, userText) {
    const creds  = storage.getCredentials();
    const apiKey = (creds.openAiApiKey || process.env.OPENAI_API_KEY || '').trim();
    if (!apiKey) throw new Error('No OpenAI API key configured. Add it in Settings.');

    const res = await fetch(OPENAI_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model: MODEL_GPT,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user',   content: userText },
            ],
            stream: false,
            max_tokens: 4096,
            temperature: 0.3,
        }),
    });

    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message || `OpenAI ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    return (data.choices?.[0]?.message?.content || '').trim();
}

// Notes: Summarize — model follows chatMode
async function summarizeNotes(notesText, chatMode = 'claude') {
    const truncated = notesText.length > 12000 ? notesText.slice(0, 12000) + '\n\n[...truncated]' : notesText;
    const sys  = 'You are an expert meeting note summarizer. Create a clear, well-structured summary using markdown. Include: key topics discussed, main decisions made, important insights, and any notable quotes. Be concise but comprehensive.';
    const user = `Summarize these notes:\n\n${truncated}`;
    if (chatMode === 'gpt')    return callOpenAIOnce(sys, user);
    if (chatMode === 'fast')   return callGroqOnce(sys, user);
    return callAnthropicOnce(sys, user); // 'claude' default
}

// Notes: Action Items — model follows chatMode
async function extractActionItems(notesText, chatMode = 'gpt') {
    const truncated = notesText.length > 12000 ? notesText.slice(0, 12000) + '\n\n[...truncated]' : notesText;
    const sys  = 'You are an expert at identifying action items from meeting notes. Extract all actionable tasks, commitments, and follow-ups. Format as a markdown checklist using "- [ ] " for each item. Include who is responsible and deadlines if mentioned. Group related items under headings if there are many.';
    const user = `Extract action items from these notes:\n\n${truncated}`;
    if (chatMode === 'claude') return callAnthropicOnce(sys, user);
    if (chatMode === 'fast')   return callGroqOnce(sys, user);
    return callOpenAIOnce(sys, user); // 'gpt' default
}

module.exports = { transcribeAudio, sendMessage, clearHistory, summarizeNotes, extractActionItems };
