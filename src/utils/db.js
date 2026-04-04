'use strict';

const postgres = require('postgres');

const CONNECTION_STRING = 'postgresql://neondb_owner:npg_2pEtPNMZeU6s@ep-plain-brook-am3kp0ea-pooler.c-5.us-east-1.aws.neon.tech/neondb?sslmode=require';

let sql = null;

function getConnection() {
    if (!sql) {
        sql = postgres(CONNECTION_STRING, {
            ssl: 'require',
            max: 5,
            idle_timeout: 30,
            connect_timeout: 10,
        });
    }
    return sql;
}

// ── Schema creation ──────────────────────────────────────────────────────────
async function initSchema() {
    const db = getConnection();

    await db`
        CREATE TABLE IF NOT EXISTS repos (
            id          SERIAL PRIMARY KEY,
            name        TEXT NOT NULL UNIQUE,
            path        TEXT NOT NULL,
            remote_url  TEXT,
            created_at  TIMESTAMPTZ DEFAULT now()
        )
    `;

    await db`
        CREATE TABLE IF NOT EXISTS commits (
            id              SERIAL PRIMARY KEY,
            repo_id         INT NOT NULL REFERENCES repos(id),
            hash            TEXT NOT NULL,
            branch          TEXT NOT NULL,
            message         TEXT NOT NULL,
            author          TEXT NOT NULL,
            committed_at    TIMESTAMPTZ NOT NULL,
            insertions      INT DEFAULT 0,
            deletions       INT DEFAULT 0,
            created_at      TIMESTAMPTZ DEFAULT now(),
            UNIQUE(repo_id, hash)
        )
    `;

    await db`
        CREATE TABLE IF NOT EXISTS commit_files (
            id          SERIAL PRIMARY KEY,
            commit_id   INT NOT NULL REFERENCES commits(id) ON DELETE CASCADE,
            file_path   TEXT NOT NULL,
            status      TEXT NOT NULL,
            insertions  INT DEFAULT 0,
            deletions   INT DEFAULT 0
        )
    `;

    await db`
        CREATE TABLE IF NOT EXISTS standup_reports (
            id              SERIAL PRIMARY KEY,
            report_date     DATE NOT NULL UNIQUE,
            standup_window  JSONB,
            raw_data        JSONB NOT NULL,
            markdown        TEXT NOT NULL,
            qa_history      JSONB DEFAULT '[]'::jsonb,
            model_used      TEXT,
            created_at      TIMESTAMPTZ DEFAULT now(),
            edited_at       TIMESTAMPTZ
        )
    `;

    // Indexes
    await db`CREATE INDEX IF NOT EXISTS idx_commits_date ON commits(committed_at)`;
    await db`CREATE INDEX IF NOT EXISTS idx_commits_repo ON commits(repo_id, committed_at)`;
    await db`CREATE INDEX IF NOT EXISTS idx_commit_files_commit ON commit_files(commit_id)`;
    await db`CREATE INDEX IF NOT EXISTS idx_standup_date ON standup_reports(report_date)`;

    console.log('[DB] Schema initialized');
}

// ── Repo helpers ─────────────────────────────────────────────────────────────
async function upsertRepo(name, repoPath, remoteUrl) {
    const db = getConnection();
    const [row] = await db`
        INSERT INTO repos (name, path, remote_url)
        VALUES (${name}, ${repoPath}, ${remoteUrl || null})
        ON CONFLICT (name) DO UPDATE SET path = ${repoPath}, remote_url = COALESCE(${remoteUrl || null}, repos.remote_url)
        RETURNING id
    `;
    return row.id;
}

async function getRepoId(name) {
    const db = getConnection();
    const [row] = await db`SELECT id FROM repos WHERE name = ${name}`;
    return row ? row.id : null;
}

// ── Commit helpers ───────────────────────────────────────────────────────────
async function insertCommit(repoId, { hash, branch, message, author, committedAt, insertions, deletions }) {
    const db = getConnection();
    try {
        const [row] = await db`
            INSERT INTO commits (repo_id, hash, branch, message, author, committed_at, insertions, deletions)
            VALUES (${repoId}, ${hash}, ${branch}, ${message}, ${author}, ${committedAt}, ${insertions || 0}, ${deletions || 0})
            ON CONFLICT (repo_id, hash) DO NOTHING
            RETURNING id
        `;
        return row ? row.id : null;
    } catch (err) {
        if (err.code === '23505') return null; // duplicate
        throw err;
    }
}

async function insertCommitFiles(commitId, files) {
    if (!commitId || !files.length) return;
    const db = getConnection();
    await db`
        INSERT INTO commit_files ${db(files.map(f => ({
            commit_id: commitId,
            file_path: f.filePath,
            status: f.status,
            insertions: f.insertions || 0,
            deletions: f.deletions || 0,
        })))}
    `;
}

async function getLastCommitTime(repoId) {
    const db = getConnection();
    const [row] = await db`
        SELECT MAX(committed_at) as last_commit FROM commits WHERE repo_id = ${repoId}
    `;
    return row?.last_commit || null;
}

// ── Standup queries (9PM-9PM window) ─────────────────────────────────────────
function getStandupWindow(date) {
    // Standup window: previous day 9PM → today 9PM
    const d = date ? new Date(date) : new Date();
    const to = new Date(d);
    to.setHours(21, 0, 0, 0); // today 9 PM

    const from = new Date(to);
    from.setDate(from.getDate() - 1); // yesterday 9 PM

    // If current time is before 9 PM, the window is yesterday 9PM → today 9PM
    // If current time is after 9 PM, the window is today 9PM → tomorrow 9PM
    const now = new Date();
    if (now >= to) {
        from.setDate(from.getDate() + 1);
        to.setDate(to.getDate() + 1);
    }

    return { from: from.toISOString(), to: to.toISOString() };
}

async function getCommitsForWindow(windowFrom, windowTo) {
    const db = getConnection();
    return await db`
        SELECT c.*, r.name as repo_name
        FROM commits c
        JOIN repos r ON r.id = c.repo_id
        WHERE c.committed_at >= ${windowFrom}
          AND c.committed_at < ${windowTo}
        ORDER BY c.committed_at ASC
    `;
}

async function getCommitFilesForCommits(commitIds) {
    if (!commitIds.length) return [];
    const db = getConnection();
    return await db`
        SELECT * FROM commit_files WHERE commit_id = ANY(${commitIds})
    `;
}

// ── Standup report CRUD ──────────────────────────────────────────────────────
async function saveStandupReport({ reportDate, standupWindow, rawData, markdown, model }) {
    const db = getConnection();
    const [row] = await db`
        INSERT INTO standup_reports (report_date, standup_window, raw_data, markdown, model_used)
        VALUES (${reportDate}, ${standupWindow}, ${rawData}, ${markdown}, ${model || null})
        ON CONFLICT (report_date) DO UPDATE SET
            raw_data = ${rawData},
            markdown = ${markdown},
            model_used = ${model || null},
            edited_at = now()
        RETURNING id
    `;
    return row.id;
}

async function appendQA(reportDate, question, answer, source) {
    const db = getConnection();
    await db`
        UPDATE standup_reports
        SET qa_history = COALESCE(qa_history, '[]'::jsonb) || ${JSON.stringify([{
            question, answer, source, timestamp: new Date().toISOString()
        }])}::jsonb
        WHERE report_date = ${reportDate}
    `;
}

async function getStandupReport(reportDate) {
    const db = getConnection();
    const [row] = await db`
        SELECT * FROM standup_reports WHERE report_date = ${reportDate}
    `;
    return row || null;
}

async function getStandupHistory(limit = 30) {
    const db = getConnection();
    return await db`
        SELECT report_date,
               raw_data->'summary' as summary,
               jsonb_array_length(COALESCE(raw_data->'commits', '[]'::jsonb)) as commit_count,
               raw_data->'repoNames' as repo_names,
               model_used,
               created_at
        FROM standup_reports
        ORDER BY report_date DESC
        LIMIT ${limit}
    `;
}

async function getStandupReportFull(reportDate) {
    const db = getConnection();
    const [row] = await db`
        SELECT * FROM standup_reports WHERE report_date = ${reportDate}
    `;
    return row || null;
}

// ── Aggregate queries ────────────────────────────────────────────────────────
async function getDayStats(windowFrom, windowTo) {
    const db = getConnection();
    const commits = await db`
        SELECT r.name as repo_name, COUNT(c.id) as commit_count,
               SUM(c.insertions) as total_insertions, SUM(c.deletions) as total_deletions
        FROM commits c JOIN repos r ON r.id = c.repo_id
        WHERE c.committed_at >= ${windowFrom} AND c.committed_at < ${windowTo}
        GROUP BY r.name
        ORDER BY commit_count DESC
    `;
    return commits;
}

module.exports = {
    getConnection,
    initSchema,
    upsertRepo,
    getRepoId,
    insertCommit,
    insertCommitFiles,
    getLastCommitTime,
    getStandupWindow,
    getCommitsForWindow,
    getCommitFilesForCommits,
    saveStandupReport,
    appendQA,
    getStandupReport,
    getStandupHistory,
    getStandupReportFull,
    getDayStats,
};
