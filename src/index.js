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

let mainWindow = null;

app.whenReady().then(() => {
    mainWindow = createWindow();
    setMainWindow(mainWindow);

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

    // Debug log from renderer
    ipcMain.on('log', (_, msg) => console.log('[R]', msg));
}
