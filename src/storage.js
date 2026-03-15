const fs = require('fs');
const path = require('path');
const os = require('os');

function getConfigDir() {
    const p = os.platform();
    if (p === 'win32') return path.join(os.homedir(), 'AppData', 'Roaming', 'codeanalyser-config');
    if (p === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'codeanalyser-config');
    return path.join(os.homedir(), '.config', 'codeanalyser-config');
}

function ensureDir() {
    const dir = getConfigDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function readFile(filename, defaultValue) {
    try {
        const filePath = path.join(ensureDir(), filename);
        if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {}
    return defaultValue;
}

function writeFile(filename, data) {
    fs.writeFileSync(path.join(ensureDir(), filename), JSON.stringify(data, null, 2));
}

const DEFAULT_CREDENTIALS = {
    groqApiKey: '',
    openRouterApiKey: '',
    geminiApiKey: '',
    openAiApiKey: '',
    anthropicApiKey: '',
};

const DEFAULT_SETTINGS = {
    provider: 'groq',
    groqModel: 'llama-3.3-70b-versatile',
    openRouterModel: 'anthropic/claude-3.5-sonnet',
    systemPrompt: 'You are an expert software engineer and code analyst. Answer questions precisely and accurately based on the code and context provided. If you are not sure about something, say so — do not guess or hallucinate function names, APIs, or behaviour. When referencing code, cite the exact file path and line numbers. Keep answers concise and direct.',
    autoRespond: true,
};

const storage = {
    getCredentials: () => ({ ...DEFAULT_CREDENTIALS, ...readFile('credentials.json', {}) }),
    setCredentials: (creds) => writeFile('credentials.json', { ...DEFAULT_CREDENTIALS, ...creds }),

    getSettings: () => ({ ...DEFAULT_SETTINGS, ...readFile('settings.json', {}) }),
    setSettings: (s) => writeFile('settings.json', { ...DEFAULT_SETTINGS, ...s }),
    updateSetting: (key, value) => {
        const current = storage.getSettings();
        current[key] = value;
        writeFile('settings.json', current);
    },

    getNotesSessions: () => readFile('notes-sessions.json', []),
    saveNotesSession: (session) => {
        const sessions = readFile('notes-sessions.json', []);
        const idx = sessions.findIndex(s => s.id === session.id);
        if (idx >= 0) {
            sessions[idx] = session;
        } else {
            sessions.unshift(session);
        }
        writeFile('notes-sessions.json', sessions.slice(0, 20)); // keep last 20 sessions
    },
};

module.exports = storage;
