const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { createWavHeader } = require('../audioUtils');
const { sendToRenderer } = require('./ipc');

// ── VAD tuning ────────────────────────────────────────────────────────────────
const SILENCE_THRESHOLD_MS = 1500;        // ms of silence before triggering
const MIN_BUFFER_BYTES = 24000 * 2 * 0.3; // 0.3s minimum for normal VAD trigger
const FLUSH_MIN_BYTES  = 24000 * 2 * 0.1; // 0.1s minimum to bother flushing on toggle
const RMS_THRESHOLD = 0.008;              // below this = silence
const MIN_REQUEST_INTERVAL_MS = 2000;    // minimum gap between transcriptions
const MAX_CHUNK_SECONDS = 15;            // force-flush after this much continuous speech
const MAX_CHUNK_BYTES = 24000 * 2 * MAX_CHUNK_SECONDS;  // 720,000 bytes
const OVERLAP_SECONDS = 2;              // overlap between forced chunks to avoid cutting words
const OVERLAP_BYTES = 24000 * 2 * OVERLAP_SECONDS;      // 96,000 bytes

// ── State ─────────────────────────────────────────────────────────────────────
let systemAudioEnabled = true;
let micAudioEnabled = false;
let systemAudioProcess = null;
let transcribeCallback = null;

function makeState() {
    return { buffer: Buffer.alloc(0), silenceStart: null, lastTranscription: 0, speechDetected: false };
}

const sysState = makeState();
const micState = makeState();

// ── Helpers ───────────────────────────────────────────────────────────────────
function calcRMS(buffer) {
    const samples = new Int16Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.length / 2));
    if (samples.length === 0) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
        const n = samples[i] / 32768;
        sum += n * n;
    }
    return Math.sqrt(sum / samples.length);
}

// Immediately drain whatever is buffered — called on toggle-off.
// Skips all VAD gates (silence duration, speech flag, interval).
function flushBuffer(state, source) {
    if (state.buffer.length < FLUSH_MIN_BYTES) {
        state.buffer = Buffer.alloc(0);
        state.silenceStart = null;
        state.speechDetected = false;
        return;
    }
    const audioData = state.buffer;
    state.buffer = Buffer.alloc(0);
    state.silenceStart = null;
    state.speechDetected = false;
    state.lastTranscription = Date.now();

    const header = createWavHeader(audioData.length);
    fireTranscription(Buffer.concat([header, audioData]), source);
}

// Force-flush during continuous speech — keeps overlap so words at boundaries aren't cut.
// Unlike flushBuffer (which drains everything on toggle-off), this preserves the tail.
function forceFlush(state, source) {
    if (state.buffer.length < MAX_CHUNK_BYTES) return;

    const audioData = state.buffer;
    const overlap = state.buffer.slice(state.buffer.length - OVERLAP_BYTES);

    state.buffer = overlap;
    state.speechDetected = true;   // keep flag — we're mid-speech
    state.silenceStart = null;
    state.lastTranscription = Date.now();

    const header = createWavHeader(audioData.length);
    fireTranscription(Buffer.concat([header, audioData]), source);
}

async function fireTranscription(wavBuffer, source) {
    if (!transcribeCallback) return;
    try {
        const text = await transcribeCallback(wavBuffer);
        if (text && text.trim()) {
            sendToRenderer('transcription', { text: text.trim(), source });
        }
    } catch (err) {
        console.error(`[Audio] Transcription error (${source}):`, err.message);
        sendToRenderer('status-update', `Transcription error: ${err.message}`);
    }
}

let _diagCount = 0;
function processChunk(chunk, state, source) {
    const now = Date.now();
    const rms = calcRMS(chunk);
    const isSilence = rms < RMS_THRESHOLD;

    // Diagnostic: log RMS every ~2 seconds so we can confirm audio is arriving
    _diagCount++;
    if (_diagCount % 40 === 0) {
        console.log(`[Audio] ${source} rms=${rms.toFixed(4)} bufBytes=${state.buffer.length} speechDetected=${state.speechDetected}`);
        sendToRenderer('audio-level', { source, rms });
    }

    if (!isSilence) {
        state.speechDetected = true;
        state.silenceStart = null;
    }

    state.buffer = Buffer.concat([state.buffer, chunk]);

    if (isSilence) {
        if (!state.silenceStart) state.silenceStart = now;
        const silenceDuration = now - state.silenceStart;

        if (
            silenceDuration >= SILENCE_THRESHOLD_MS &&
            state.buffer.length >= MIN_BUFFER_BYTES &&
            state.speechDetected &&
            now - state.lastTranscription >= MIN_REQUEST_INTERVAL_MS
        ) {
            const audioData = state.buffer;
            state.buffer = Buffer.alloc(0);
            state.silenceStart = null;
            state.speechDetected = false;
            state.lastTranscription = now;

            const header = createWavHeader(audioData.length);
            const wav = Buffer.concat([header, audioData]);
            fireTranscription(wav, source);
        }
    }

    // Force-flush if buffer exceeds MAX_CHUNK_SECONDS during continuous speech
    if (state.buffer.length >= MAX_CHUNK_BYTES && state.speechDetected) {
        forceFlush(state, source);
    }
}

// ── System Audio (macOS via SystemAudioDump) ──────────────────────────────────
function findSystemAudioBinary() {
    const candidates = [
        path.join(__dirname, '../../../src/assets/SystemAudioDump'), // dev: parent StealthSuite assets
        path.join(__dirname, '../assets/SystemAudioDump'),           // dev: local assets
        path.join(process.resourcesPath || '', 'SystemAudioDump'),   // packaged
    ];
    return candidates.find(p => fs.existsSync(p)) || null;
}

function startSystemAudio() {
    if (systemAudioProcess) return;

    if (process.platform !== 'darwin') {
        sendToRenderer('status-update', 'System audio via SystemAudioDump is macOS only');
        return;
    }

    const binary = findSystemAudioBinary();
    if (!binary) {
        console.warn('[Audio] SystemAudioDump binary not found');
        sendToRenderer('status-update', 'SystemAudioDump not found – system audio unavailable');
        return;
    }

    console.log('[Audio] Starting SystemAudioDump:', binary);
    systemAudioProcess = spawn(binary, [], { stdio: ['ignore', 'pipe', 'pipe'] });

    systemAudioProcess.stdout.on('data', chunk => {
        if (!systemAudioEnabled) return;
        processChunk(chunk, sysState, 'system');
    });

    systemAudioProcess.stderr.on('data', d => {
        const msg = d.toString().trim();
        if (msg) console.log('[SystemAudioDump]', msg);
    });

    systemAudioProcess.on('exit', code => {
        console.log('[Audio] SystemAudioDump exited:', code);
        systemAudioProcess = null;
        if (systemAudioEnabled) {
            sendToRenderer('status-update', 'System audio stopped');
            sendToRenderer('audio-state', { system: false, mic: micAudioEnabled });
        }
    });

    systemAudioProcess.on('error', err => {
        console.error('[Audio] SystemAudioDump error:', err.message);
        systemAudioProcess = null;
        sendToRenderer('status-update', `System audio error: ${err.message}`);
    });
}

function stopSystemAudio() {
    if (systemAudioProcess) {
        systemAudioProcess.kill();
        systemAudioProcess = null;
    }
}

// ── Mic Audio (PCM chunks from renderer) ─────────────────────────────────────
function handleMicChunk(chunk) {
    if (!micAudioEnabled) return;
    processChunk(chunk, micState, 'mic');
}

// ── Controls ──────────────────────────────────────────────────────────────────
function setSystemAudioEnabled(enabled) {
    systemAudioEnabled = enabled;
    if (enabled) {
        startSystemAudio();
    } else {
        // Flush any buffered audio before stopping — so nothing is lost
        flushBuffer(sysState, 'system');
        stopSystemAudio();
    }
    sendToRenderer('audio-state', { system: enabled, mic: micAudioEnabled });
}

function setMicAudioEnabled(enabled) {
    micAudioEnabled = enabled;
    if (!enabled) flushBuffer(micState, 'mic');
    sendToRenderer('audio-state', { system: systemAudioEnabled, mic: enabled });
}

function setTranscribeCallback(fn) {
    transcribeCallback = fn;
}

function getAudioState() {
    return { system: systemAudioEnabled, mic: micAudioEnabled };
}

module.exports = {
    startSystemAudio,
    stopSystemAudio,
    handleMicChunk,
    setSystemAudioEnabled,
    setMicAudioEnabled,
    setTranscribeCallback,
    getAudioState,
};
