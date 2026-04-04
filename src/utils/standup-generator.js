'use strict';

const db = require('./db');
const gitCollector = require('./git-collector');
const ai = require('./ai');
const storage = require('../storage');

// ── Work block detection ─────────────────────────────────────────────────────
// Groups commits by repo + branch within 2-hour gaps
function groupIntoWorkBlocks(commits) {
    if (!commits.length) return [];

    const TWO_HOURS = 2 * 60 * 60 * 1000;
    const sorted = [...commits].sort((a, b) => new Date(a.committed_at) - new Date(b.committed_at));

    const blocks = [];
    let current = null;

    for (const commit of sorted) {
        const t = new Date(commit.committed_at).getTime();
        const key = `${commit.repo_name}::${commit.branch}`;

        if (current && current.key === key && (t - current.lastTime) < TWO_HOURS) {
            // Extend current block
            current.commits.push(commit);
            current.lastTime = t;
            current.endedAt = commit.committed_at;
            current.insertions += commit.insertions || 0;
            current.deletions += commit.deletions || 0;
        } else {
            // Start new block
            if (current) blocks.push(current);
            current = {
                key,
                repo: commit.repo_name,
                branch: commit.branch,
                commits: [commit],
                startedAt: commit.committed_at,
                endedAt: commit.committed_at,
                lastTime: t,
                insertions: commit.insertions || 0,
                deletions: commit.deletions || 0,
            };
        }
    }
    if (current) blocks.push(current);

    return blocks.map(b => ({
        repo: b.repo,
        branch: b.branch,
        commitCount: b.commits.length,
        startedAt: b.startedAt,
        endedAt: b.endedAt,
        insertions: b.insertions,
        deletions: b.deletions,
        messages: b.commits.map(c => c.message),
        files: [...new Set(b.commits.flatMap(c => []))], // will be enriched
    }));
}

// ── Enrich blocks with file data ─────────────────────────────────────────────
async function enrichBlocksWithFiles(blocks, commits) {
    const commitIds = commits.map(c => c.id);
    if (!commitIds.length) return blocks;

    const files = await db.getCommitFilesForCommits(commitIds);
    const filesByCommit = {};
    for (const f of files) {
        if (!filesByCommit[f.commit_id]) filesByCommit[f.commit_id] = [];
        filesByCommit[f.commit_id].push(f);
    }

    // Map files into blocks
    for (const block of blocks) {
        const blockCommits = commits.filter(c =>
            c.repo_name === block.repo && c.branch === block.branch
        );
        const blockFiles = new Set();
        for (const c of blockCommits) {
            const cf = filesByCommit[c.id] || [];
            cf.forEach(f => blockFiles.add(f.file_path));
        }
        block.files = Array.from(blockFiles);
        block.fileCount = block.files.length;
    }
    return blocks;
}

// ── Get today's activity ─────────────────────────────────────────────────────
async function getTodayActivity() {
    const window = db.getStandupWindow();
    const commits = await db.getCommitsForWindow(window.from, window.to);
    const blocks = groupIntoWorkBlocks(commits);
    const enriched = await enrichBlocksWithFiles(blocks, commits);
    const uncommitted = gitCollector.getUncommittedWork();
    const stats = await db.getDayStats(window.from, window.to);

    return {
        window,
        commits: commits.map(c => ({
            repo: c.repo_name,
            hash: c.hash,
            branch: c.branch,
            message: c.message,
            author: c.author,
            committedAt: c.committed_at,
            insertions: c.insertions,
            deletions: c.deletions,
        })),
        blocks: enriched,
        uncommitted,
        stats,
        repoNames: [...new Set(commits.map(c => c.repo_name))],
        summary: {
            totalCommits: commits.length,
            totalRepos: new Set(commits.map(c => c.repo_name)).size,
            totalInsertions: commits.reduce((s, c) => s + (c.insertions || 0), 0),
            totalDeletions: commits.reduce((s, c) => s + (c.deletions || 0), 0),
        },
    };
}

// ── Build standup context for Q&A ────────────────────────────────────────────
async function buildStandupContext() {
    const activity = await getTodayActivity();

    let context = `## Today's Development Activity\n\n`;
    context += `**Window:** ${new Date(activity.window.from).toLocaleString()} → ${new Date(activity.window.to).toLocaleString()}\n`;
    context += `**Total:** ${activity.summary.totalCommits} commits across ${activity.summary.totalRepos} repos (+${activity.summary.totalInsertions}/-${activity.summary.totalDeletions} lines)\n\n`;

    if (activity.blocks.length) {
        context += `### Work Blocks\n\n`;
        for (const block of activity.blocks) {
            const time = new Date(block.startedAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
            context += `**${block.repo}** (${block.branch}) — ${time} — ${block.commitCount} commits\n`;
            context += `Files: ${block.files.slice(0, 10).join(', ')}${block.files.length > 10 ? ` (+${block.files.length - 10} more)` : ''}\n`;
            context += `Commits:\n`;
            for (const msg of block.messages) {
                context += `- ${msg}\n`;
            }
            context += `\n`;
        }
    }

    if (activity.uncommitted.length) {
        context += `### Uncommitted Work (in progress)\n\n`;
        for (const item of activity.uncommitted) {
            context += `**${item.repo}** (${item.branch}): ${item.files.join(', ')}\n`;
        }
        context += `\n`;
    }

    return context;
}

// ── Generate standup report via AI ───────────────────────────────────────────
async function generateReport(chatMode = 'claude') {
    // First collect latest git data
    await gitCollector.collectAll();

    const activity = await getTodayActivity();

    if (activity.commits.length === 0 && activity.uncommitted.length === 0) {
        return {
            markdown: '## Daily Standup\n\nNo development activity detected for this standup window.',
            activity,
        };
    }

    const context = await buildStandupContext();
    const prompt = `Write a standup report from my git activity. Write it like I'm speaking to my team — natural, conversational English, first person ("I fixed...", "I worked on...").

Structure it as:

## What I Did Today
Group by repo. Don't just list commit messages — summarize what I actually accomplished and WHY. A teammate should read this and immediately understand the value of the work. If there was a root cause or interesting technical decision, mention it briefly.

## Technical Details
Only include this if there were meaningful code changes worth calling out — specific files, patterns, or decisions. Skip this section entirely if the work was straightforward. Use bullet points, keep it scannable.

## In Progress
Anything uncommitted or still being worked on.

## Blockers
If none, just say "None right now."

Important: sound like a real person, not a bot. No corporate fluff. Be specific and honest.

Here is my activity data:

${context}`;

    const creds = storage.getCredentials();
    let markdown;

    try {
        if (chatMode === 'claude' && creds.anthropicApiKey) {
            markdown = await ai.summarizeNotes(prompt, 'claude');
        } else if (chatMode === 'gpt' && creds.openAiApiKey) {
            markdown = await ai.summarizeNotes(prompt, 'gpt');
        } else {
            markdown = await ai.summarizeNotes(prompt, 'fast');
        }
    } catch (err) {
        console.error('[Standup] AI generation failed:', err.message);
        markdown = buildFallbackReport(activity);
    }

    // Store in DB
    const reportDate = new Date().toISOString().slice(0, 10);
    await db.saveStandupReport({
        reportDate,
        standupWindow: activity.window,
        rawData: activity,
        markdown,
        model: chatMode,
    });

    return { markdown, activity };
}

// ── Fallback report (no AI) ──────────────────────────────────────────────────
function buildFallbackReport(activity) {
    let md = `## Daily Standup — ${new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}\n\n`;
    md += `### Activity Summary\n`;
    md += `- ${activity.summary.totalCommits} commits across ${activity.summary.totalRepos} repos\n`;
    md += `- +${activity.summary.totalInsertions} / -${activity.summary.totalDeletions} lines\n\n`;

    if (activity.blocks.length) {
        md += `### Work Blocks\n\n`;
        for (const block of activity.blocks) {
            md += `**${block.repo}** (${block.branch}) — ${block.commitCount} commits\n`;
            for (const msg of block.messages) {
                md += `- ${msg}\n`;
            }
            md += `\n`;
        }
    }

    if (activity.uncommitted.length) {
        md += `### In Progress\n\n`;
        for (const item of activity.uncommitted) {
            md += `- **${item.repo}** (${item.branch}): ${item.files.length} uncommitted files\n`;
        }
    }

    return md;
}

// ── History ──────────────────────────────────────────────────────────────────
async function getHistory(limit = 30) {
    return await db.getStandupHistory(limit);
}

async function getReportForDate(dateStr) {
    return await db.getStandupReportFull(dateStr);
}

async function saveQA(reportDate, question, answer, source) {
    await db.appendQA(reportDate, question, answer, source);
}

module.exports = {
    getTodayActivity,
    buildStandupContext,
    generateReport,
    getHistory,
    getReportForDate,
    saveQA,
};
