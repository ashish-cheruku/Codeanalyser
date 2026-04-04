'use strict';

const fs  = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os   = require('os');

// ── Language map (code files) ─────────────────────────────────────────────────
const LANG_MAP = {
    '.js':  'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.ts':  'typescript', '.tsx': 'typescript', '.jsx': 'javascript',
    '.py':  'python',     '.pyw': 'python',
    '.java':'java',       '.kt':  'kotlin',
    '.go':  'go',         '.rs':  'rust',
    '.cpp': 'cpp',        '.cxx': 'cpp',       '.cc':  'cpp',
    '.c':   'c',          '.h':   'c',          '.hpp': 'cpp',
    '.cs':  'csharp',     '.rb':  'ruby',       '.php': 'php',
    '.swift':'swift',
    '.html':'html',       '.htm': 'html',
    '.css': 'css',        '.scss':'scss',       '.less':'less',
    '.json':'json',       '.yaml':'yaml',       '.yml': 'yaml',
    '.md':  'markdown',   '.mdx': 'markdown',
    '.sh':  'bash',       '.bash':'bash',       '.zsh': 'bash',
    '.toml':'toml',       '.xml': 'xml',
    '.sql': 'sql',        '.graphql':'graphql', '.gql':'graphql',
    '.vue': 'vue',        '.svelte':'svelte',
    '.tf':  'terraform',
};

// ── Document type map (non-code files) ───────────────────────────────────────
const DOC_MAP = {
    '.pdf':  'pdf',
    '.docx': 'word',
    '.doc':  'word',
    '.xlsx': 'excel',
    '.xls':  'excel',
    '.csv':  'csv',
    '.txt':  'text',
    '.rtf':  'text',
    '.log':  'text',
    '.env':  'text',
};

// All supported extensions
const ALL_SUPPORTED = new Set([...Object.keys(LANG_MAP), ...Object.keys(DOC_MAP)]);

// ── Document parsers ─────────────────────────────────────────────────────────
async function parsePDF(filePath) {
    const { PDFParse } = require('pdf-parse');
    const buffer = fs.readFileSync(filePath);
    const parser = new PDFParse({ data: buffer });
    const result = await parser.getText();
    const text = result.text || '';
    const pages = result.total || 0;
    await parser.destroy().catch(() => {});
    return { text, pages, meta: {} };
}

async function parseWord(filePath) {
    const mammoth = require('mammoth');
    const result = await mammoth.extractRawText({ path: filePath });
    return { text: result.value || '', messages: result.messages || [] };
}

function parseExcel(filePath) {
    const XLSX = require('xlsx');
    const workbook = XLSX.readFile(filePath, { type: 'file' });
    const sheets = [];
    for (const name of workbook.SheetNames) {
        const sheet = workbook.Sheets[name];
        const csv = XLSX.utils.sheet_to_csv(sheet);
        const json = XLSX.utils.sheet_to_json(sheet, { header: 1 });
        sheets.push({ name, csv, rows: json.length, cols: json[0] ? json[0].length : 0 });
    }
    return { sheets, sheetCount: sheets.length };
}

function parseCSV(filePath) {
    const content = fs.readFileSync(filePath, 'utf-8');
    return { text: content, rows: content.split('\n').length };
}

// ── Document chunking ────────────────────────────────────────────────────────
const DOC_CHUNK_CHARS = 2000;  // ~500 tokens per chunk
const DOC_CHUNK_OVERLAP = 200; // overlap between chunks

function chunkDocumentText(text, relPath, docType, meta = {}) {
    if (!text || !text.trim()) return [];
    const chunks = [];

    // For short documents, single chunk
    if (text.length <= DOC_CHUNK_CHARS) {
        chunks.push({
            id: `${relPath}:1`,
            path: relPath,
            lang: docType,
            startLine: 1,
            endLine: 1,
            type: 'document',
            name: path.basename(relPath),
            content: `FILE: ${relPath} [${docType.toUpperCase()}]\n\n${text.trim()}`,
        });
        return chunks;
    }

    // Split by paragraphs first, then merge into chunks
    const paragraphs = text.split(/\n\s*\n/).filter(p => p.trim());
    let current = '';
    let chunkIdx = 0;

    for (const para of paragraphs) {
        if (current.length + para.length > DOC_CHUNK_CHARS && current.trim()) {
            chunkIdx++;
            chunks.push({
                id: `${relPath}:chunk-${chunkIdx}`,
                path: relPath,
                lang: docType,
                startLine: chunkIdx,
                endLine: chunkIdx,
                type: 'document',
                name: `${path.basename(relPath)} (part ${chunkIdx})`,
                content: `FILE: ${relPath} [${docType.toUpperCase()}] (part ${chunkIdx})\n\n${current.trim()}`,
            });
            // Keep overlap
            const words = current.split(/\s+/);
            current = words.slice(-Math.floor(DOC_CHUNK_OVERLAP / 5)).join(' ') + '\n\n' + para;
        } else {
            current += (current ? '\n\n' : '') + para;
        }
    }

    // Last chunk
    if (current.trim()) {
        chunkIdx++;
        chunks.push({
            id: `${relPath}:chunk-${chunkIdx}`,
            path: relPath,
            lang: docType,
            startLine: chunkIdx,
            endLine: chunkIdx,
            type: 'document',
            name: `${path.basename(relPath)} (part ${chunkIdx})`,
            content: `FILE: ${relPath} [${docType.toUpperCase()}] (part ${chunkIdx})\n\n${current.trim()}`,
        });
    }

    // Add overview chunk
    const preview = text.slice(0, 500).trim();
    const metaStr = meta.pages ? `Pages: ${meta.pages}` : meta.sheetCount ? `Sheets: ${meta.sheetCount}` : '';
    chunks.unshift({
        id: `${relPath}:overview`,
        path: relPath,
        lang: docType,
        startLine: 1,
        endLine: chunks.length,
        type: 'file-overview',
        name: relPath,
        content: `FILE: ${relPath} [${docType.toUpperCase()}]${metaStr ? ' | ' + metaStr : ''}\n\nPreview:\n${preview}${text.length > 500 ? '\n...' : ''}`,
    });

    return chunks;
}

function chunkExcelData(sheets, relPath) {
    const chunks = [];

    for (const sheet of sheets) {
        const sheetLabel = `${relPath} → Sheet: ${sheet.name}`;

        // If small sheet, single chunk
        if (sheet.csv.length <= DOC_CHUNK_CHARS) {
            chunks.push({
                id: `${relPath}:${sheet.name}`,
                path: relPath,
                lang: 'excel',
                startLine: 1,
                endLine: sheet.rows,
                type: 'spreadsheet',
                name: `${path.basename(relPath)} [${sheet.name}]`,
                content: `SPREADSHEET: ${sheetLabel} (${sheet.rows} rows × ${sheet.cols} cols)\n\n${sheet.csv}`,
            });
        } else {
            // Split CSV by rows into chunks
            const lines = sheet.csv.split('\n');
            const header = lines[0] || '';
            const ROWS_PER_CHUNK = 50;

            for (let i = 1; i < lines.length; i += ROWS_PER_CHUNK) {
                const slice = lines.slice(i, i + ROWS_PER_CHUNK);
                const chunkNum = Math.floor(i / ROWS_PER_CHUNK) + 1;
                chunks.push({
                    id: `${relPath}:${sheet.name}:rows-${i}-${i + slice.length}`,
                    path: relPath,
                    lang: 'excel',
                    startLine: i,
                    endLine: i + slice.length,
                    type: 'spreadsheet',
                    name: `${path.basename(relPath)} [${sheet.name}] rows ${i}-${i + slice.length}`,
                    content: `SPREADSHEET: ${sheetLabel} (rows ${i}-${i + slice.length})\n\nHeader: ${header}\n\n${slice.join('\n')}`,
                });
            }
        }
    }

    // Overview
    const sheetList = sheets.map(s => `  ${s.name}: ${s.rows} rows × ${s.cols} cols`).join('\n');
    chunks.unshift({
        id: `${relPath}:overview`,
        path: relPath,
        lang: 'excel',
        startLine: 1,
        endLine: 1,
        type: 'file-overview',
        name: relPath,
        content: `SPREADSHEET: ${relPath}\nSheets:\n${sheetList}`,
    });

    return chunks;
}

// Directories that are never useful to index
const IGNORE_DIRS = new Set([
    'node_modules', '.git',        '__pycache__',   '.next',
    'dist',         'build',       'coverage',      '.cache',
    'vendor',       'venv',        '.venv',         'env',
    'target',       'out',         '.idea',         '.vscode',
    '.nuxt',        '.output',     'bower_components', '.yarn',
    'Pods',         'DerivedData', '.gradle',       'tmp',
    'temp',         '.turbo',      '.svelte-kit',   'storybook-static',
    '.pytest_cache','htmlcov',     '.mypy_cache',   '.ruff_cache',
    '.tox',         'eggs',        '*.egg-info',    '.eggs',
]);

const MAX_FILE_BYTES    = 500 * 1024;  // skip files > 500 KB
const CHUNK_LINES       = 100;
const CHUNK_OVERLAP     = 20;
const MAX_CHUNKS_FILE   = 50;
const IMPORT_CTX_LINES  = 15;   // import lines to prepend for context
const MAX_DISPLAY_LINES = 60;   // truncate in LLM context above this
const MAX_CTX_CHARS     = 14000; // ~3 500 tokens — keeps cost low, stays accurate
const GEMINI_BATCH      = 100;
const FILE_BATCH        = 20;   // files processed in parallel

// Search tuning
const TOP_K_DEFAULT     = 5;    // fewer chunks = lower cost, still accurate
const MIN_INJECT_SCORE  = 0.5;  // BM25 top score below this → skip injection entirely
const SKIP_SEMANTIC_THR = 3.5;  // BM25 top score above this → skip Gemini call (already confident)

const GEMINI_BATCH_URL = 'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents';
const GEMINI_QUERY_URL = 'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent';

// ── Module state ──────────────────────────────────────────────────────────────
let idx = null;
// idx shape: { chunks, bm25, embeddings, folderPath, folderName, fileCount, chunkCount }

// LRU cache for query embeddings — avoids re-calling Gemini for repeated/similar queries
const _embedCache = new Map(); // query → float[]
const EMBED_CACHE_MAX = 50;
function cacheEmbedding(query, vec) {
    if (_embedCache.size >= EMBED_CACHE_MAX) _embedCache.delete(_embedCache.keys().next().value);
    _embedCache.set(query, vec);
}
async function cachedEmbedQuery(text, apiKey) {
    if (_embedCache.has(text)) return _embedCache.get(text);
    const vec = await embedQuery(text, apiKey);
    if (vec) cacheEmbedding(text, vec);
    return vec;
}

// ── Config dir (same as storage.js) ──────────────────────────────────────────
function getConfigDir() {
    const p = os.platform();
    if (p === 'win32')  return path.join(os.homedir(), 'AppData', 'Roaming', 'codeanalyser-config');
    if (p === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'codeanalyser-config');
    return path.join(os.homedir(), '.config', 'codeanalyser-config');
}

// ── Directory walker ──────────────────────────────────────────────────────────
function walkDir(dir, files = []) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (_) { return files; }
    for (const e of entries) {
        if (IGNORE_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory())   walkDir(full, files);
        else if (e.isFile()) {
            const ext = path.extname(e.name).toLowerCase();
            if (ALL_SUPPORTED.has(ext)) files.push(full);
        }
    }
    return files;
}

// ── Tokenizer ─────────────────────────────────────────────────────────────────
// Code-aware: splits camelCase, snake_case, handles $identifiers
function tokenize(text) {
    const arr = [];
    const raw = String(text).split(/[^\w$]+/);
    for (const word of raw) {
        if (!word || word.length < 2) continue;
        // Keep original lowercased form (for exact matches like "useState")
        arr.push(word.toLowerCase());
        // camelCase → split: getUserById → get user by id
        const camel = word
            .replace(/([a-z$])([A-Z])/g,   '$1 $2')
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .toLowerCase().split(/\s+/);
        for (const part of camel) {
            for (const sub of part.split(/[_\-]+/)) {
                if (sub.length > 1 && sub !== word.toLowerCase()) arr.push(sub);
            }
        }
    }
    return arr.filter(t => t.length > 1 && t.length < 50);
}

// ── BM25 (Okapi BM25) ─────────────────────────────────────────────────────────
class BM25 {
    constructor(k1 = 1.5, b = 0.75) {
        this.k1 = k1; this.b = b;
        this.docs  = [];  // [{ tf: Map<term,count>, len }]
        this.df    = {};  // term → doc count
        this.N     = 0;
        this.avgdl = 0;
    }

    add(tokens) {
        const tf = {};
        for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
        for (const t of Object.keys(tf)) this.df[t] = (this.df[t] || 0) + 1;
        this.avgdl = (this.avgdl * this.N + tokens.length) / (this.N + 1);
        this.N++;
        this.docs.push({ tf, len: tokens.length });
    }

    score(docIdx, qTokens) {
        const { tf, len } = this.docs[docIdx];
        const norm = this.k1 * (1 - this.b + this.b * len / (this.avgdl || 1));
        let s = 0;
        for (const qt of qTokens) {
            const df = this.df[qt];
            if (!df) continue;
            const idf = Math.log((this.N - df + 0.5) / (df + 0.5) + 1);
            const f   = tf[qt] || 0;
            s += idf * f * (this.k1 + 1) / (f + norm);
        }
        return s;
    }

    search(qTokens, topK = 25) {
        return this.docs
            .map((_, i) => [i, this.score(i, qTokens)])
            .filter(x => x[1] > 0)
            .sort((a, b) => b[1] - a[1])
            .slice(0, topK)
            .map(x => x[0]);
    }
}

// ── Chunking ──────────────────────────────────────────────────────────────────

// Extract leading import/header block for context enrichment
function extractImportBlock(lines, lang) {
    const pats = {
        javascript: /^(import |const .+ = require|\/\/|\/\*)/,
        typescript: /^(import |const .+ = require|\/\/|\/\*)/,
        python:     /^(import |from .+ import|#)/,
        java:       /^(import |package |\/\/)/,
        go:         /^(import |package |\/\/)/,
        rust:       /^(use |mod |\/\/|pub use)/,
        cpp:        /^(#include|using |namespace |\/\/)/,
    };
    const pat = pats[lang];
    if (!pat) return '';
    const collected = [];
    let pastImports = false;
    for (let i = 0; i < Math.min(IMPORT_CTX_LINES, lines.length); i++) {
        const t = lines[i].trim();
        if (!t) { collected.push(''); continue; }
        if (pat.test(lines[i])) { collected.push(lines[i]); pastImports = true; }
        else if (pastImports)   break;
    }
    return collected.join('\n').trim();
}

// JS/TS: top-level functions, classes, arrow fns — with brace counting
function parseJSChunks(lines, relPath, lang, importCtx) {
    const chunks = [];
    const fnRe      = /^(export\s+)?(default\s+)?(async\s+)?function[\s*]+(\w+)?/;
    const classRe   = /^(export\s+)?(abstract\s+)?(default\s+)?class\s+(\w+)?/;
    const arrowRe   = /^(export\s+)?(const|let|var)\s+(\w+)\s*=\s*(async\s*)?\(/;
    const constFnRe = /^(export\s+)?(const|let|var)\s+(\w+)\s*=\s*(async\s+)?function/;
    const exportRe  = /^(module\.exports|exports)\s*[=.]/;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let name, type = 'function', m;

        if      ((m = line.match(classRe)))   { name = m[4]; type = 'class'; }
        else if ((m = line.match(fnRe)))      name = m[4] || 'default';
        else if ((m = line.match(arrowRe)))   name = m[3];
        else if ((m = line.match(constFnRe))) name = m[3];
        else if ((m = line.match(exportRe)))  { name = 'exports'; type = 'module'; }
        else continue;

        // Brace-count to find the closing }
        let depth = 0, opened = false, end = i;
        for (let j = i; j < Math.min(i + 350, lines.length); j++) {
            for (const ch of lines[j]) {
                if (ch === '{') { depth++; opened = true; }
                else if (ch === '}' && --depth <= 0 && opened) { end = j; break; }
            }
            if (opened && depth <= 0) break;
            else end = j;
        }
        if (end <= i) continue;

        const body = lines.slice(i, end + 1).join('\n');
        const content = importCtx
            ? `// [imports]\n${importCtx}\n// [/imports]\n\n${body}`
            : body;

        chunks.push({ path: relPath, lang, startLine: i + 1, endLine: end + 1, type, name: name || 'anonymous', content });
        i = end;
    }
    return chunks;
}

// Python: top-level def/class — indentation-based, includes decorators
function parsePythonChunks(lines, relPath, importCtx) {
    const chunks = [];
    const defRe = /^(async\s+)?(def|class)\s+(\w+)/;

    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(defRe);
        if (!m) continue;

        // Walk back to include any decorators
        let start = i;
        while (start > 0 && lines[start - 1].trimStart().startsWith('@')) start--;

        const type = m[2] === 'class' ? 'class' : 'function';
        const name = m[3];
        let end = i;

        for (let j = i + 1; j < lines.length; j++) {
            const t = lines[j].trim();
            if (!t) continue;
            // Back at col-0 = new top-level item
            if (lines[j][0] !== ' ' && lines[j][0] !== '\t') { end = j - 1; break; }
            end = j;
        }

        const body = lines.slice(start, end + 1).join('\n');
        const content = importCtx
            ? `# [imports]\n${importCtx}\n# [/imports]\n\n${body}`
            : body;

        chunks.push({ path: relPath, lang: 'python', startLine: start + 1, endLine: end + 1, type, name, content });
        i = end;
    }
    return chunks;
}

// Fallback: sliding window for all other languages
function slidingWindowChunks(lines, relPath, lang) {
    const chunks = [];
    const step = CHUNK_LINES - CHUNK_OVERLAP;
    for (let i = 0; i < lines.length && chunks.length < MAX_CHUNKS_FILE; i += step) {
        const end = Math.min(i + CHUNK_LINES - 1, lines.length - 1);
        const content = lines.slice(i, end + 1).join('\n');
        if (content.trim()) chunks.push({ path: relPath, lang, startLine: i + 1, endLine: end + 1, type: 'block', name: null, content });
    }
    return chunks;
}

// File overview chunk — one per file, always included
// Gives the model a map of what's in each file even when the file isn't retrieved
function makeOverviewChunk(relPath, lang, lines, semanticChunks) {
    const symbols = semanticChunks
        .filter(c => c.name && c.type !== 'block')
        .map(c => `  ${c.type.padEnd(8)} ${c.name} (line ${c.startLine})`)
        .join('\n');
    const header = lines.slice(0, Math.min(25, lines.length)).join('\n').trim();
    const content = `FILE: ${relPath}\n\n${header}\n\n/* Symbols:\n${symbols || '  (none detected)'}\n*/`;
    return { path: relPath, lang, startLine: 1, endLine: lines.length, type: 'file-overview', name: relPath, content };
}

async function chunkFile(filePath, rootDir) {
    const ext = path.extname(filePath).toLowerCase();
    const relPath = path.relative(rootDir, filePath);
    const docType = DOC_MAP[ext];

    // ── Document files (PDF, Word, Excel, CSV) ──────────────────────────────
    if (docType) {
        try {
            const stat = fs.statSync(filePath);
            if (stat.size > 20 * 1024 * 1024) return []; // 20MB cap for documents

            if (docType === 'pdf') {
                const { text, pages } = await parsePDF(filePath);
                return chunkDocumentText(text, relPath, 'pdf', { pages });
            }
            if (docType === 'word') {
                const { text } = await parseWord(filePath);
                return chunkDocumentText(text, relPath, 'word');
            }
            if (docType === 'excel') {
                const { sheets, sheetCount } = parseExcel(filePath);
                return chunkExcelData(sheets, relPath);
            }
            if (docType === 'csv') {
                const { text } = parseCSV(filePath);
                return chunkDocumentText(text, relPath, 'csv');
            }
            if (docType === 'text') {
                const text = await fsp.readFile(filePath, 'utf-8');
                return chunkDocumentText(text, relPath, 'text');
            }
        } catch (err) {
            console.error(`[codebase] Failed to parse ${relPath}:`, err.message);
            return [];
        }
    }

    // ── Code files (existing logic) ─────────────────────────────────────────
    let content, lines;
    try {
        const stat = fs.statSync(filePath);
        if (stat.size > MAX_FILE_BYTES) return [];
        content = await fsp.readFile(filePath, 'utf-8');
        if (!content.trim()) return [];
        lines = content.split('\n');
    } catch (_) { return []; }

    const lang     = LANG_MAP[ext] || 'text';
    const importCtx = extractImportBlock(lines, lang);

    let semantic = [];
    if (lang === 'javascript' || lang === 'typescript')
        semantic = parseJSChunks(lines, relPath, lang, importCtx);
    else if (lang === 'python')
        semantic = parsePythonChunks(lines, relPath, importCtx);

    // Assign IDs
    for (const c of semantic) c.id = `${c.path}:${c.startLine}-${c.endLine}`;

    const overview = makeOverviewChunk(relPath, lang, lines, semantic);
    overview.id = `${relPath}:overview`;

    const body = semantic.length >= 2
        ? semantic.slice(0, MAX_CHUNKS_FILE - 1)
        : slidingWindowChunks(lines, relPath, lang).slice(0, MAX_CHUNKS_FILE - 1);

    // Assign IDs to sliding-window chunks too
    for (const c of body) if (!c.id) c.id = `${c.path}:${c.startLine}-${c.endLine}`;

    return [overview, ...body].filter(c => c.content.trim());
}

// ── Embeddings (Gemini text-embedding-004) ───────────────────────────────────

function cosineSim(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return (na && nb) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

async function embedBatch(texts, apiKey) {
    const requests = texts.map(t => ({
        model: 'models/text-embedding-004',
        content: { parts: [{ text: t.slice(0, 8000) }] },
        taskType: 'RETRIEVAL_DOCUMENT',
    }));
    const res = await fetch(`${GEMINI_BATCH_URL}?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requests }),
    });
    if (!res.ok) { const e = await res.text().catch(() => ''); throw new Error(`Gemini ${res.status}: ${e}`); }
    const data = await res.json();
    return (data.embeddings || []).map(e => e.values || null);
}

async function embedQuery(text, apiKey) {
    const res = await fetch(`${GEMINI_QUERY_URL}?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: 'models/text-embedding-004',
            content: { parts: [{ text }] },
            taskType: 'RETRIEVAL_QUERY',
        }),
    });
    if (!res.ok) throw new Error(`Gemini query ${res.status}`);
    const data = await res.json();
    return data.embedding?.values || null;
}

async function buildEmbeddings(chunks, apiKey, onProgress) {
    // Embedding text: path + type + name + truncated content
    const texts = chunks.map(c =>
        `${c.path}\n${c.type} ${c.name || ''}\n${c.content.slice(0, 2000)}`
    );
    const embeddings = new Array(chunks.length).fill(null);
    for (let i = 0; i < texts.length; i += GEMINI_BATCH) {
        const batch = texts.slice(i, i + GEMINI_BATCH);
        try {
            const vecs = await embedBatch(batch, apiKey);
            for (let j = 0; j < vecs.length; j++) embeddings[i + j] = vecs[j];
        } catch (err) {
            console.error('[codebase] Embedding batch failed:', err.message);
            // Continue — BM25 still works
        }
        if (onProgress) onProgress(Math.min(i + GEMINI_BATCH, texts.length), texts.length, 'embedding');
    }
    return embeddings;
}

// ── Hybrid search: BM25 + symbol boost + semantic — fused with RRF ────────────

function reciprocalRankFusion(rankLists, k = 60) {
    const scores = {};
    for (const list of rankLists) {
        list.forEach((docIdx, rank) => {
            scores[docIdx] = (scores[docIdx] || 0) + 1 / (k + rank + 1);
        });
    }
    return Object.entries(scores)
        .sort((a, b) => b[1] - a[1])
        .map(([i]) => Number(i));
}

// Languages considered real source code (not documentation/config)
const CODE_LANGS = new Set([
    'javascript','typescript','python','java','go','rust','cpp','c',
    'csharp','ruby','php','swift','kotlin','vue','svelte','bash','sql','graphql',
]);

// BM25 weight per chunk — penalise broad/doc chunks so source code dominates
function chunkWeight(c) {
    if (c.type === 'file-overview') return 0.35; // broad summaries, not specific code
    if (c.type === 'document')      return 0.85; // document content — important for Q&A
    if (c.type === 'spreadsheet')   return 0.80; // spreadsheet data — important for Q&A
    if (!CODE_LANGS.has(c.lang))    return 0.45; // markdown, yaml, json, toml, etc.
    return 1.0;
}

async function search(query, topK = TOP_K_DEFAULT, geminiApiKey = null) {
    if (!idx) return [];
    const { chunks, bm25, embeddings } = idx;

    const qTokens = tokenize(query);
    const qLower  = query.toLowerCase();
    const rankLists = [];

    // 1. BM25 with chunk-type weighting
    //    file-overview and documentation chunks score lower than real source code
    const bm25Scored = chunks.map((c, i) => [i, bm25.score(i, qTokens) * chunkWeight(c)]);
    const topBM25Score = bm25Scored.reduce((m, x) => Math.max(m, x[1]), 0);

    // Hard gate: if the best-scoring chunk barely matches, this query isn't about the codebase
    if (topBM25Score < MIN_INJECT_SCORE) return [];

    // Relative threshold: drop chunks scoring less than 20% of the top scorer
    // This eliminates weak tail matches that would dilute the context
    const relMin = topBM25Score * 0.20;
    const bm25Ranks = bm25Scored
        .filter(x => x[1] >= relMin)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 25)
        .map(x => x[0]);
    rankLists.push(bm25Ranks);

    // 2. Symbol & path exact-match boost (separate rank list)
    const symbolRanks = chunks
        .map((c, i) => {
            let score = 0;
            if (c.name && c.name.toLowerCase().includes(qLower))  score += 3;
            if (c.path.toLowerCase().includes(qLower))             score += 1;
            for (const qt of qTokens) {
                if (c.name && c.name.toLowerCase().includes(qt)) score += 0.5;
                if (c.path.toLowerCase().includes(qt))           score += 0.2;
            }
            return { i, score };
        })
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map(x => x.i);
    if (symbolRanks.length) rankLists.push(symbolRanks);

    // 3. Semantic embedding search — skip if BM25 is already highly confident
    const useSemantics = geminiApiKey && embeddings && embeddings.some(Boolean) && topBM25Score < SKIP_SEMANTIC_THR;
    if (useSemantics) {
        try {
            const qVec = await cachedEmbedQuery(query, geminiApiKey);
            if (qVec) {
                const cosineRanks = embeddings
                    .map((e, i) => ({ i, s: cosineSim(qVec, e) * chunkWeight(chunks[i]) }))
                    .filter(x => x.s > 0.20)
                    .sort((a, b) => b.s - a.s)
                    .slice(0, 25)
                    .map(x => x.i);
                if (cosineRanks.length) rankLists.push(cosineRanks);
            }
        } catch (err) {
            console.error('[codebase] Semantic search failed:', err.message);
        }
    }

    // RRF fusion across all rank lists
    const fused = reciprocalRankFusion(rankLists);

    // De-duplicate, collect top-k
    const seen = new Set();
    const result = [];
    for (const i of fused) {
        if (seen.has(i)) continue;
        seen.add(i);
        result.push(chunks[i]);
        if (result.length >= topK) break;
    }

    // Final sort: actual source code files before documentation/config
    result.sort((a, b) => {
        const ac = CODE_LANGS.has(a.lang) && a.type !== 'file-overview' ? 0 : 1;
        const bc = CODE_LANGS.has(b.lang) && b.type !== 'file-overview' ? 0 : 1;
        return ac - bc;
    });

    return result;
}

// ── Context formatter ─────────────────────────────────────────────────────────
// Import block markers injected during chunking — strip duplicates when multiple
// chunks from the same file appear in the same context window.
const IMPORT_STRIP_RE = /(?:\/\/|#) \[imports\][\s\S]*?(?:\/\/|#) \[\/imports\]\n\n/;

function formatContext(chunks) {
    if (!chunks.length) return '';
    let totalChars = 0;
    const parts = [];
    const seenImportsForFile = new Set(); // deduplicate import blocks per file

    for (const c of chunks) {
        let body = c.content;

        // Strip repeated import block if we already showed it for this file
        if (seenImportsForFile.has(c.path)) {
            body = body.replace(IMPORT_STRIP_RE, '');
        } else {
            seenImportsForFile.add(c.path);
        }

        const lines = body.split('\n');
        let display;
        if (lines.length <= MAX_DISPLAY_LINES) {
            display = body;
        } else {
            // First 45 lines + last 10 — keep signature + key logic + return value
            const first = lines.slice(0, 45).join('\n');
            const last  = lines.slice(-10).join('\n');
            display = `${first}\n\n// ... (${lines.length - 55} lines omitted) ...\n\n${last}`;
        }

        const label = (c.name && c.type !== 'file-overview')
            ? `${c.path} — ${c.type} \`${c.name}\` (lines ${c.startLine}–${c.endLine})`
            : `${c.path} (lines ${c.startLine}–${c.endLine})`;

        const block = `### ${label}\n\`\`\`${c.lang}\n${display}\n\`\`\``;
        if (totalChars + block.length > MAX_CTX_CHARS) break;
        parts.push(block);
        totalChars += block.length;
    }

    const hasEmbeddings = !!(idx && idx.embeddings && idx.embeddings.some(Boolean));
    const mode = hasEmbeddings ? 'BM25 + semantic' : 'BM25';
    return `## Retrieved Code (${parts.length} chunks, ${mode})\n\n${parts.join('\n\n')}`;
}

// ── Persistence ───────────────────────────────────────────────────────────────
const INDEX_FILE = () => path.join(getConfigDir(), 'codebase-index.json');
const EMBED_FILE = () => path.join(getConfigDir(), 'codebase-embeddings.json');

async function saveIndex() {
    if (!idx) return;
    const dir = getConfigDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const payload = {
        folderPath: idx.folderPath, folderName: idx.folderName,
        fileCount:  idx.fileCount,  chunkCount: idx.chunkCount,
        savedAt: Date.now(),
        chunks: idx.chunks.map(({ id, path: p, lang, startLine, endLine, type, name, content }) =>
            ({ id, path: p, lang, startLine, endLine, type, name, content })),
    };
    await fsp.writeFile(INDEX_FILE(), JSON.stringify(payload));
    if (idx.embeddings) await fsp.writeFile(EMBED_FILE(), JSON.stringify(idx.embeddings));
}

async function loadSavedIndex() {
    try {
        const raw   = await fsp.readFile(INDEX_FILE(), 'utf-8');
        const saved = JSON.parse(raw);
        if (!fs.existsSync(saved.folderPath)) return null; // folder was deleted/moved

        const bm25 = buildBM25Index(saved.chunks);
        let embeddings = null;
        try { embeddings = JSON.parse(await fsp.readFile(EMBED_FILE(), 'utf-8')); } catch (_) {}

        idx = { chunks: saved.chunks, bm25, embeddings, ...pick(saved, ['folderPath','folderName','fileCount','chunkCount']) };
        return { folderName: idx.folderName, fileCount: idx.fileCount, chunkCount: idx.chunkCount, hasEmbeddings: !!(embeddings && embeddings.some(Boolean)) };
    } catch (_) { return null; }
}

function pick(obj, keys) { return Object.fromEntries(keys.map(k => [k, obj[k]])); }

function buildBM25Index(chunks) {
    const bm25 = new BM25();
    for (const c of chunks) bm25.add(tokenize(`${c.content} ${c.name || ''} ${c.path}`));
    return bm25;
}

// ── Main ingestion ────────────────────────────────────────────────────────────
async function ingestFolder(folderPath, { geminiApiKey = null } = {}, onProgress = null) {
    const files = walkDir(folderPath);
    const allChunks = [];

    // Phase 1: chunk all files (in parallel batches for speed)
    for (let i = 0; i < files.length; i += FILE_BATCH) {
        const batch = files.slice(i, i + FILE_BATCH);
        const results = await Promise.all(batch.map(f => chunkFile(f, folderPath)));
        for (const cs of results) allChunks.push(...cs);
        if (onProgress) onProgress(Math.min(i + FILE_BATCH, files.length), files.length, 'indexing');
    }

    // Phase 2: build BM25 index
    const bm25 = buildBM25Index(allChunks);

    // Phase 3: generate embeddings if Gemini key is available
    let embeddings = null;
    if (geminiApiKey) {
        if (onProgress) onProgress(0, allChunks.length, 'embedding');
        embeddings = await buildEmbeddings(allChunks, geminiApiKey, onProgress);
    }

    idx = {
        chunks: allChunks, bm25, embeddings,
        folderPath, folderName: path.basename(folderPath),
        fileCount: files.length, chunkCount: allChunks.length,
    };

    // Persist in background (don't await — don't block caller)
    saveIndex().catch(err => console.error('[codebase] Save failed:', err.message));

    return { folderName: idx.folderName, fileCount: idx.fileCount, chunkCount: idx.chunkCount, hasEmbeddings: !!embeddings };
}

function clearIndex() {
    idx = null;
    try { fs.unlinkSync(INDEX_FILE()); } catch (_) {}
    try { fs.unlinkSync(EMBED_FILE()); } catch (_) {}
}

function getIndexStats() {
    if (!idx) return null;
    return {
        folderName:    idx.folderName,
        fileCount:     idx.fileCount,
        chunkCount:    idx.chunkCount,
        hasEmbeddings: !!(idx.embeddings && idx.embeddings.some(Boolean)),
    };
}

// ── Ingest individual files (adds to existing index) ────────────────────────
async function ingestFiles(filePaths, { geminiApiKey = null } = {}, onProgress = null) {
    const newChunks = [];
    const rootDir = filePaths.length === 1
        ? path.dirname(filePaths[0])
        : findCommonParent(filePaths);

    for (let i = 0; i < filePaths.length; i++) {
        const fp = filePaths[i];
        const ext = path.extname(fp).toLowerCase();
        if (!ALL_SUPPORTED.has(ext)) {
            console.log(`[codebase] Skipping unsupported: ${fp}`);
            continue;
        }
        const chunks = await chunkFile(fp, rootDir);
        newChunks.push(...chunks);
        if (onProgress) onProgress(i + 1, filePaths.length, 'indexing');
    }

    if (!newChunks.length) return { folderName: 'files', fileCount: 0, chunkCount: 0, hasEmbeddings: false };

    // Merge with existing index or create new
    const allChunks = idx ? [...idx.chunks, ...newChunks] : newChunks;
    const bm25 = buildBM25Index(allChunks);

    // Build embeddings for new chunks only, merge with existing
    let embeddings = idx ? (idx.embeddings || []) : [];
    if (geminiApiKey) {
        if (onProgress) onProgress(0, newChunks.length, 'embedding');
        const newEmbeddings = await buildEmbeddings(newChunks, geminiApiKey, onProgress);
        embeddings = [...embeddings, ...newEmbeddings];
    } else {
        embeddings = [...embeddings, ...new Array(newChunks.length).fill(null)];
    }

    const fileCount = (idx ? idx.fileCount : 0) + filePaths.length;
    const folderName = idx ? idx.folderName : path.basename(rootDir);

    idx = {
        chunks: allChunks, bm25, embeddings,
        folderPath: idx ? idx.folderPath : rootDir,
        folderName: folderName + (idx ? '' : ' (files)'),
        fileCount, chunkCount: allChunks.length,
    };

    saveIndex().catch(err => console.error('[codebase] Save failed:', err.message));

    return {
        folderName: idx.folderName,
        fileCount: idx.fileCount,
        chunkCount: idx.chunkCount,
        hasEmbeddings: !!(embeddings && embeddings.some(Boolean)),
        addedFiles: filePaths.length,
        addedChunks: newChunks.length,
    };
}

function findCommonParent(paths) {
    if (!paths.length) return '.';
    const parts = paths[0].split(path.sep);
    let common = parts.length;
    for (let i = 1; i < paths.length; i++) {
        const p = paths[i].split(path.sep);
        let j = 0;
        while (j < common && j < p.length && parts[j] === p[j]) j++;
        common = j;
    }
    return parts.slice(0, common).join(path.sep) || '.';
}

module.exports = { ingestFolder, ingestFiles, loadSavedIndex, search, formatContext, clearIndex, getIndexStats };
