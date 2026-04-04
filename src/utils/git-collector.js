'use strict';

const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const db = require('./db');

// ── Configuration ────────────────────────────────────────────────────────────
const WORKSPACE_ROOT = path.join(require('os').homedir(), 'Desktop', 'CompanyInsights');
const POLL_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

// Repos to track (directory name → display name)
const TRACKED_REPOS = [
    { dir: 'company-insights-web-app',  name: 'company-insights-web-app' },
    { dir: 'company-insights-backend',  name: 'company-insights-backend' },
    { dir: 'RAGPipelineTuner',          name: 'RAGPipelineTuner' },
    { dir: 'CodeAnalyser',             name: 'CodeAnalyser' },
    { dir: 'widget',                    name: 'widget' },
    { dir: 'rag-pipeline-tuner-saas',   name: 'rag-pipeline-tuner-saas' },
];

let pollTimer = null;
let isCollecting = false;

// ── Git helpers ──────────────────────────────────────────────────────────────
function git(repoPath, args) {
    try {
        return execSync(`git ${args}`, {
            cwd: repoPath,
            encoding: 'utf8',
            timeout: 15000,
            stdio: ['pipe', 'pipe', 'pipe'],
        }).trim();
    } catch (err) {
        return '';
    }
}

function getRemoteUrl(repoPath) {
    return git(repoPath, 'remote get-url origin');
}

function getCurrentBranch(repoPath) {
    return git(repoPath, 'branch --show-current') || 'HEAD';
}

function getRecentCommits(repoPath, since) {
    const sinceArg = since ? `--since="${since}"` : '--since="24 hours ago"';
    const raw = git(repoPath, `log ${sinceArg} --format="%H|%s|%an|%aI" --all`);
    if (!raw) return [];

    return raw.split('\n').filter(Boolean).map(line => {
        const [hash, message, author, date] = line.split('|');
        return { hash, message: message || '', author: author || '', committedAt: date };
    });
}

function getCommitBranch(repoPath, hash) {
    // Find which branch contains this commit
    const branches = git(repoPath, `branch --contains ${hash} --format="%(refname:short)"`);
    if (!branches) return getCurrentBranch(repoPath);
    // Return first non-HEAD branch, or fall back to current
    const list = branches.split('\n').filter(b => b && b !== 'HEAD');
    return list[0] || getCurrentBranch(repoPath);
}

function getCommitStats(repoPath, hash) {
    const raw = git(repoPath, `diff-tree --no-commit-id --numstat -r ${hash}`);
    if (!raw) return { insertions: 0, deletions: 0, files: [] };

    let totalIns = 0, totalDel = 0;
    const files = [];

    raw.split('\n').filter(Boolean).forEach(line => {
        const [ins, del, filePath] = line.split('\t');
        const insertions = ins === '-' ? 0 : parseInt(ins, 10) || 0;
        const deletions = del === '-' ? 0 : parseInt(del, 10) || 0;
        totalIns += insertions;
        totalDel += deletions;
        files.push({ filePath, insertions, deletions, status: 'modified' });
    });

    return { insertions: totalIns, deletions: totalDel, files };
}

function getCommitFileStatuses(repoPath, hash) {
    const raw = git(repoPath, `diff-tree --no-commit-id --name-status -r ${hash}`);
    if (!raw) return {};

    const statuses = {};
    raw.split('\n').filter(Boolean).forEach(line => {
        const parts = line.split('\t');
        const status = parts[0];
        const filePath = parts[parts.length - 1]; // handle renames
        const statusMap = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied' };
        statuses[filePath] = statusMap[status.charAt(0)] || 'modified';
    });
    return statuses;
}

function getUncommittedFiles(repoPath) {
    const raw = git(repoPath, 'diff --name-only');
    const staged = git(repoPath, 'diff --cached --name-only');
    const all = new Set([
        ...raw.split('\n').filter(Boolean),
        ...staged.split('\n').filter(Boolean),
    ]);
    return Array.from(all);
}

// ── Main collection function ─────────────────────────────────────────────────
async function collectAll() {
    if (isCollecting) return;
    isCollecting = true;

    console.log('[GitCollector] Starting collection...');
    let totalNewCommits = 0;

    for (const repo of TRACKED_REPOS) {
        const repoPath = path.join(WORKSPACE_ROOT, repo.dir);
        if (!fs.existsSync(path.join(repoPath, '.git'))) {
            // Check if it's inside a subdirectory (e.g., rag-pipeline-tuner-saas/backend)
            continue;
        }

        try {
            const remoteUrl = getRemoteUrl(repoPath);
            const repoId = await db.upsertRepo(repo.name, repoPath, remoteUrl);

            // Get last known commit time for this repo
            const lastCommit = await db.getLastCommitTime(repoId);
            const since = lastCommit
                ? new Date(lastCommit).toISOString()
                : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(); // default: last 7 days

            const commits = getRecentCommits(repoPath, since);

            for (const commit of commits) {
                const branch = getCommitBranch(repoPath, commit.hash);
                const stats = getCommitStats(repoPath, commit.hash);
                const fileStatuses = getCommitFileStatuses(repoPath, commit.hash);

                const commitId = await db.insertCommit(repoId, {
                    hash: commit.hash,
                    branch,
                    message: commit.message,
                    author: commit.author,
                    committedAt: commit.committedAt,
                    insertions: stats.insertions,
                    deletions: stats.deletions,
                });

                if (commitId && stats.files.length) {
                    const filesWithStatus = stats.files.map(f => ({
                        ...f,
                        status: fileStatuses[f.filePath] || f.status,
                    }));
                    await db.insertCommitFiles(commitId, filesWithStatus);
                    totalNewCommits++;
                }
            }
        } catch (err) {
            console.error(`[GitCollector] Error processing ${repo.name}:`, err.message);
        }
    }

    console.log(`[GitCollector] Done. ${totalNewCommits} new commits stored.`);
    isCollecting = false;
    return totalNewCommits;
}

// ── Get uncommitted work across all repos ────────────────────────────────────
function getUncommittedWork() {
    const results = [];
    for (const repo of TRACKED_REPOS) {
        const repoPath = path.join(WORKSPACE_ROOT, repo.dir);
        if (!fs.existsSync(path.join(repoPath, '.git'))) continue;

        const files = getUncommittedFiles(repoPath);
        const branch = getCurrentBranch(repoPath);
        if (files.length) {
            results.push({ repo: repo.name, branch, files });
        }
    }
    return results;
}

// ── Polling ──────────────────────────────────────────────────────────────────
function startPolling() {
    if (pollTimer) return;
    console.log('[GitCollector] Starting polling every 15 minutes');

    // Collect immediately on start
    collectAll().catch(err => console.error('[GitCollector] Initial collection error:', err.message));

    pollTimer = setInterval(() => {
        collectAll().catch(err => console.error('[GitCollector] Poll error:', err.message));
    }, POLL_INTERVAL_MS);
}

function stopPolling() {
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
        console.log('[GitCollector] Polling stopped');
    }
}

module.exports = {
    collectAll,
    getUncommittedWork,
    startPolling,
    stopPolling,
    TRACKED_REPOS,
    WORKSPACE_ROOT,
};
