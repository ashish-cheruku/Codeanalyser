if (require('electron-squirrel-startup')) process.exit(0);

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

// ── EPIPE protection ──────────────────────────────────────────────────────────
const _log = console.log.bind(console);
const _err = console.error.bind(console);
console.log = (...a) => { try { _log(...a); } catch (_) {} };
console.error = (...a) => { try { _err(...a); } catch (_) {} };
if (process.stdout) process.stdout.on('error', () => {});
if (process.stderr) process.stderr.on('error', () => {});
process.on('uncaughtException', err => {
    if (err?.code === 'EPIPE' || err?.message?.includes('EPIPE')) return;
    console.error('Uncaught:', err);
});

const { app, ipcMain, BrowserWindow, globalShortcut, dialog } = require('electron');
const { createWindow, setStealthMode } = require('./utils/window');
const { setMainWindow, sendToRenderer } = require('./utils/ipc');
const audio = require('./utils/audio');
const ai = require('./utils/ai');
const storage  = require('./storage');
const codebase = require('./utils/codebase');
const db = require('./utils/db');
const gitCollector = require('./utils/git-collector');
const standupGenerator = require('./utils/standup-generator');

let mainWindow = null;

app.whenReady().then(() => {
    mainWindow = createWindow();
    setMainWindow(mainWindow);

    // Initialize DB schema and start git polling (non-blocking — don't hold up IPC registration)
    db.initSchema()
        .then(() => {
            console.log('[App] DB connected and schema ready');
            gitCollector.startPolling();
        })
        .catch(err => {
            console.error('[App] DB init failed:', err.message);
        });

    // Wire up transcription → AI pipeline
    audio.setTranscribeCallback(ai.transcribeAudio);

    mainWindow.webContents.on('did-finish-load', async () => {
        // Auto-start system audio on macOS
        if (process.platform === 'darwin') {
            audio.startSystemAudio();
        }
        // Send initial state to renderer
        sendToRenderer('audio-state', audio.getAudioState());
        // Restore saved codebase index from disk
        try {
            const stats = await codebase.loadSavedIndex();
            if (stats) sendToRenderer('codebase-loaded', stats);
        } catch (_) {}
    });

    // Cmd+Shift+\ — toggle system audio on/off
    globalShortcut.register('CommandOrControl+Shift+\\', () => {
        const state = audio.getAudioState();
        const next = !state.system;
        audio.setSystemAudioEnabled(next);
        if (next) audio.startSystemAudio();
    });

    setupIpc();
});

app.on('window-all-closed', () => {
    audio.stopSystemAudio();
    if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
    globalShortcut.unregisterAll();
    audio.stopSystemAudio();
    gitCollector.stopPolling();
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow();
        setMainWindow(mainWindow);
        audio.startSystemAudio();
    }
});

// ── IPC Handlers ──────────────────────────────────────────────────────────────
function setupIpc() {
    // ── Audio controls ────────────────────────────────────────────────────────
    ipcMain.handle('audio:toggle-system', async (_, enabled) => {
        audio.setSystemAudioEnabled(enabled);
        return { success: true };
    });

    ipcMain.handle('audio:toggle-mic', async (_, enabled) => {
        audio.setMicAudioEnabled(enabled);
        return { success: true };
    });

    ipcMain.handle('audio:get-state', async () => audio.getAudioState());

    // Receive mic PCM chunks from renderer
    ipcMain.on('audio:mic-chunk', (_, buffer) => {
        audio.handleMicChunk(Buffer.from(buffer));
    });

    // ── When renderer gets transcription, optionally auto-send to AI ──────────
    ipcMain.on('ai:respond-to-transcription', async (_, payload) => {
        const text     = typeof payload === 'string' ? payload : (payload?.text     || '');
        const chatMode = typeof payload === 'object'  ? (payload?.chatMode || 'fast') : 'fast';
        try {
            sendToRenderer('status-update', 'Thinking...');
            await ai.sendMessage(text, chatMode);
            sendToRenderer('status-update', 'Listening...');
        } catch (err) {
            sendToRenderer('ai-error', err.message);
            sendToRenderer('status-update', `Error: ${err.message}`);
        }
    });

    // ── Manual AI message ─────────────────────────────────────────────────────
    ipcMain.handle('ai:send', async (_, payload) => {
        const text     = typeof payload === 'string' ? payload : (payload?.text     || '');
        const chatMode = typeof payload === 'object'  ? (payload?.chatMode || 'fast') : 'fast';
        try {
            sendToRenderer('status-update', 'Thinking...');
            await ai.sendMessage(text, chatMode);
            sendToRenderer('status-update', 'Listening...');
            return { success: true };
        } catch (err) {
            sendToRenderer('ai-error', err.message);
            sendToRenderer('status-update', `Error: ${err.message}`);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('ai:clear-history', async () => {
        ai.clearHistory();
        return { success: true };
    });

    // ── Storage ───────────────────────────────────────────────────────────────
    ipcMain.handle('storage:get-credentials', async () => storage.getCredentials());
    ipcMain.handle('storage:set-credentials', async (_, creds) => {
        storage.setCredentials(creds);
        return { success: true };
    });

    ipcMain.handle('storage:get-settings', async () => storage.getSettings());
    ipcMain.handle('storage:set-settings', async (_, s) => {
        storage.setSettings(s);
        return { success: true };
    });
    ipcMain.handle('storage:update-setting', async (_, key, value) => {
        storage.updateSetting(key, value);
        return { success: true };
    });

    // ── Window ────────────────────────────────────────────────────────────────
    ipcMain.handle('window:minimize', async () => {
        mainWindow?.minimize();
    });
    ipcMain.handle('window:close', async () => {
        audio.stopSystemAudio();
        app.quit();
    });
    ipcMain.handle('window:toggle-stealth', async (_, enabled) => {
        setStealthMode(mainWindow, enabled);
        return { success: true, stealth: enabled };
    });
    ipcMain.on('window:drag-start', () => {});

    // ── Codebase ──────────────────────────────────────────────────────────────
    ipcMain.handle('codebase:select-folder', async () => {
        const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            properties: ['openDirectory'],
            title: 'Select Code Folder to Analyze',
        });
        if (canceled) return { canceled: true };

        const creds = storage.getCredentials();
        const geminiApiKey = (creds.geminiApiKey || '').trim() || null;

        try {
            const stats = await codebase.ingestFolder(
                filePaths[0],
                { geminiApiKey },
                (done, total, phase) => {
                    const label = phase === 'embedding'
                        ? `Embedding ${done}/${total} chunks...`
                        : `Indexing ${done}/${total} files...`;
                    sendToRenderer('codebase-progress', { done, total, phase, label });
                }
            );
            sendToRenderer('codebase-loaded', stats);
            return { success: true, ...stats };
        } catch (err) {
            sendToRenderer('codebase-loaded', null);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('codebase:select-files', async () => {
        const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            properties: ['openFile', 'multiSelections'],
            title: 'Select Files to Analyze',
            filters: [
                { name: 'All Supported', extensions: ['pdf','docx','doc','xlsx','xls','csv','txt','js','ts','tsx','jsx','py','java','go','rs','cpp','c','h','cs','rb','php','swift','kt','html','css','json','yaml','yml','md','sh','sql','xml','toml','vue','svelte'] },
                { name: 'Documents', extensions: ['pdf','docx','doc','xlsx','xls','csv','txt'] },
                { name: 'Code', extensions: ['js','ts','tsx','jsx','py','java','go','rs','cpp','c','h','cs','rb','php','swift','kt'] },
                { name: 'All Files', extensions: ['*'] },
            ],
        });
        if (canceled) return { canceled: true };

        const creds = storage.getCredentials();
        const geminiApiKey = (creds.geminiApiKey || '').trim() || null;

        try {
            const stats = await codebase.ingestFiles(
                filePaths,
                { geminiApiKey },
                (done, total, phase) => {
                    const label = phase === 'embedding'
                        ? `Embedding ${done}/${total} chunks...`
                        : `Processing ${done}/${total} files...`;
                    sendToRenderer('codebase-progress', { done, total, phase, label });
                }
            );
            sendToRenderer('codebase-loaded', stats);
            return { success: true, ...stats };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('codebase:clear', async () => {
        codebase.clearIndex();
        sendToRenderer('codebase-loaded', null);
        return { success: true };
    });

    // ── Notes ─────────────────────────────────────────────────────────────────
    ipcMain.handle('notes:summarize', async (_, payload) => {
        const text     = typeof payload === 'string' ? payload : payload.text;
        const chatMode = typeof payload === 'object'  ? (payload.chatMode || 'claude') : 'claude';
        try {
            return await ai.summarizeNotes(text, chatMode);
        } catch (err) {
            throw new Error(err.message);
        }
    });

    ipcMain.handle('notes:extract-actions', async (_, payload) => {
        const text     = typeof payload === 'string' ? payload : payload.text;
        const chatMode = typeof payload === 'object'  ? (payload.chatMode || 'gpt') : 'gpt';
        try {
            return await ai.extractActionItems(text, chatMode);
        } catch (err) {
            throw new Error(err.message);
        }
    });

    ipcMain.handle('notes:save-session', async (_, session) => {
        storage.saveNotesSession(session);
        return { success: true };
    });

    ipcMain.handle('notes:load-sessions', async () => {
        return storage.getNotesSessions();
    });

    ipcMain.handle('notes:download', async (_, { content, filename }) => {
        const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            defaultPath: filename,
            filters: [
                { name: 'Markdown', extensions: ['md'] },
                { name: 'Text', extensions: ['txt'] },
            ],
        });
        if (canceled || !filePath) return { canceled: true };
        const fs = require('fs');
        fs.writeFileSync(filePath, content, 'utf8');
        return { success: true, filePath };
    });

    // ── Standup ───────────────────────────────────────────────────────────────
    ipcMain.handle('standup:get-today', async () => {
        try {
            return await standupGenerator.getTodayActivity();
        } catch (err) {
            console.error('[Standup] get-today error:', err.message);
            return { commits: [], blocks: [], uncommitted: [], stats: [], repoNames: [], summary: { totalCommits: 0, totalRepos: 0, totalInsertions: 0, totalDeletions: 0 }, window: db.getStandupWindow() };
        }
    });

    ipcMain.handle('standup:generate', async (_, chatMode) => {
        try {
            const result = await standupGenerator.generateReport(chatMode || 'claude');
            return result;
        } catch (err) {
            console.error('[Standup] generate error:', err.message);
            throw new Error(err.message);
        }
    });

    ipcMain.handle('standup:get-history', async (_, limit) => {
        try {
            return await standupGenerator.getHistory(limit || 30);
        } catch (err) {
            console.error('[Standup] history error:', err.message);
            return [];
        }
    });

    ipcMain.handle('standup:get-report', async (_, dateStr) => {
        try {
            return await standupGenerator.getReportForDate(dateStr);
        } catch (err) {
            console.error('[Standup] get-report error:', err.message);
            return null;
        }
    });

    ipcMain.handle('standup:save-qa', async (_, { reportDate, question, answer, source }) => {
        try {
            await standupGenerator.saveQA(reportDate, question, answer, source);
            return { success: true };
        } catch (err) {
            console.error('[Standup] save-qa error:', err.message);
            return { success: false };
        }
    });

    ipcMain.handle('standup:collect-now', async () => {
        try {
            const count = await gitCollector.collectAll();
            return { success: true, newCommits: count };
        } catch (err) {
            console.error('[Standup] collect-now error:', err.message);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('standup:get-context', async () => {
        try {
            return await standupGenerator.buildStandupContext();
        } catch (err) {
            console.error('[Standup] get-context error:', err.message);
            return '';
        }
    });

    // Debug log from renderer
    ipcMain.on('log', (_, msg) => console.log('[R]', msg));
}
