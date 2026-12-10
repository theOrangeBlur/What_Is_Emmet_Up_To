/**
 * Projects page builder
 * Reads process.md files from project folders and generates projects.html
 *
 * Usage: node build.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PROJECTS_DIR = __dirname;
const OUTPUT_FILE = path.join(PROJECTS_DIR, 'projects.html');

// Chrome/Firefox on Windows and Linux won't play HEVC (h265) <video>, so any
// mp4 that isn't H.264 gets transcoded in place. Runs on every build so newly
// added project videos (e.g. straight off an iPhone, which shoots HEVC by
// default) can't reintroduce the compatibility problem.
function ensureH264(absPath) {
    if (!fs.existsSync(absPath)) return;

    let codec;
    try {
        codec = execFileSync('ffprobe', [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_entries', 'stream=codec_name',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            absPath
        ], { encoding: 'utf-8' }).trim();
    } catch (err) {
        console.warn(`  Warning: could not probe ${absPath} (${err.message})`);
        return;
    }

    if (codec === 'h264') return;

    console.log(`  Re-encoding ${path.basename(absPath)} (${codec} -> h264) for browser compatibility...`);
    const tmpPath = `${absPath}.tmp.mp4`;
    try {
        execFileSync('ffmpeg', [
            '-y', '-i', absPath,
            '-c:v', 'libx264', '-crf', '20', '-preset', 'medium', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '160k',
            '-movflags', '+faststart',
            tmpPath
        ], { stdio: 'ignore' });
        // fs.renameSync onto an existing path reliably EPERMs here because
        // this repo lives inside a OneDrive-synced folder and OneDrive holds
        // a lock that Windows' rename/replace call trips over. Overwriting
        // via copy + unlink uses plain read/write handles instead and isn't
        // affected.
        fs.copyFileSync(tmpPath, absPath);
        fs.unlinkSync(tmpPath);
    } catch (err) {
        console.warn(`  Warning: failed to re-encode ${absPath} (${err.message})`);
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    }
}

// Find all process.md files
function findProjectFiles() {
    const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
    const projects = [];

    for (const entry of entries) {
        if (entry.isDirectory()) {
            const mdPath = path.join(PROJECTS_DIR, entry.name, 'process.md');
            if (fs.existsSync(mdPath)) {
                projects.push({
                    folder: entry.name,
                    mdPath: mdPath
                });
            }
        }
    }
    return projects;
}

// Parse YAML front matter from markdown
function parseFrontMatter(content) {
    // Handle both Unix (\n) and Windows (\r\n) line endings
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!match) return { meta: {}, body: content };

    const yamlStr = match[1];
    const body = match[2];
    const meta = {};

    // Simple YAML parser for our needs (handle \r\n line endings too)
    for (const line of yamlStr.split(/\r?\n/)) {
        const colonIdx = line.indexOf(':');
        if (colonIdx === -1) continue;

        const key = line.slice(0, colonIdx).trim();
        let value = line.slice(colonIdx + 1).trim();

        // Handle arrays like ["tag1", "tag2"]
        if (value.startsWith('[') && value.endsWith(']')) {
            value = value.slice(1, -1)
                .split(',')
                .map(s => s.trim().replace(/^["']|["']$/g, ''));
        } else {
            // Remove quotes
            value = value.replace(/^["']|["']$/g, '');
        }

        meta[key] = value;
    }

    return { meta, body };
}

// Convert markdown to HTML (simple converter)
function markdownToHtml(md, projectFolder) {
    let html = md;

    // Images/videos: ![alt](path) -> <img> or <video> for .mp4
    html = html.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (match, alt, src) => {
        const mediaPath = `${projectFolder}/${src}`;
        if (src.match(/\.mp4$/i)) {
            ensureH264(path.join(PROJECTS_DIR, projectFolder, src));
            return `<video src="${mediaPath}" class="project-image" controls loop playsinline></video>`;
        }
        return `<img src="${mediaPath}" alt="${alt}" class="project-image" loading="lazy">`;
    });

    // Links: [text](url) -> <a>
    html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');

    // Headers
    html = html.replace(/^## (.+)$/gm, '<h3>$1</h3>');
    html = html.replace(/^### (.+)$/gm, '<h4>$1</h4>');

    // Bold and italic
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');

    // Wrap consecutive step_N images in a clickable stepper widget
    html = html.replace(/((?:<img [^>]*src="[^"]*step_\d+[^"]*"[^>]*>\n?)+)/g, (match) => {
        const imgs = match.match(/<img [^>]+>/g) || [];
        if (imgs.length < 2) return match;
        const steppedImgs = imgs.map(img =>
            img.replace('class="project-image"', 'class="project-image step-stepper__img"')
        ).join('\n        ');
        return `<div class="step-stepper">\n    <div class="step-stepper__stage">\n        ${steppedImgs}\n        <div class="step-stepper__hint-overlay">→</div>\n    </div>\n    <div class="step-stepper__controls">\n        <span class="step-stepper__counter">Step 1 / ${imgs.length}</span>\n        <span class="step-stepper__hint">click to advance</span>\n    </div>\n</div>`;
    });

    // Paragraphs - split by double newlines
    const blocks = html.split(/\n\n+/);
    const isMediaLine = line => /^(<img [^>]*>|<video [^>]*><\/video>)$/.test(line);
    html = blocks.map(block => {
        block = block.trim();
        if (!block) return '';
        // Don't wrap structural tags
        if (block.startsWith('<h') || block.startsWith('<ul') || block.startsWith('<ol') || block.startsWith('<div')) {
            return block;
        }

        // Group runs of consecutive img/video lines into a .media-row so they
        // sit side by side; text lines around them become ordinary paragraphs
        const out = [];
        let media = [];
        let text = [];
        const flushMedia = () => {
            if (!media.length) return;
            out.push(`<div class="media-row media-row--${Math.min(media.length, 4)}">${media.join('')}</div>`);
            media = [];
        };
        const flushText = () => {
            if (!text.length) return;
            out.push(`<p>${text.join(' ')}</p>`);
            text = [];
        };
        for (const line of block.split('\n').map(l => l.trim()).filter(Boolean)) {
            if (isMediaLine(line)) {
                flushText();
                media.push(line);
            } else {
                flushMedia();
                text.push(line);
            }
        }
        flushMedia();
        flushText();
        return out.join('\n');
    }).join('\n');

    return html;
}

// Format date for display
function formatDate(dateStr) {
    if (!dateStr) return '';
    // Handle YYYY-MM or YYYY-MM-DD
    const parts = dateStr.split('-');
    if (parts.length === 2) {
        const [year, month] = parts;
        const date = new Date(year, month - 1);
        return date.toLocaleDateString('en-US', { year: 'numeric', month: 'short' });
    } else if (parts.length === 3) {
        const [year, month, day] = parts;
        const date = new Date(year, month - 1, day);
        return date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    }
    return dateStr;
}

// Generate project card HTML
function generateProjectCard(project) {
    const { folder, meta, bodyHtml } = project;
    const tags = Array.isArray(meta.tags) ? meta.tags : [];
    const tagsData = tags.join(',');
    const thumbnailPath = meta.thumbnail ? `${folder}/${meta.thumbnail}` : '';
    const dateRange = meta.start_date
        ? (meta.end_date && meta.end_date !== meta.start_date
            ? `${formatDate(meta.start_date)} - ${formatDate(meta.end_date)}`
            : formatDate(meta.start_date))
        : '';

    const slug = folder.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const status = meta.status || 'completed';
    const statusSlug = status.toLowerCase().replace(/\s+/g, '-');

    return `
        <article class="project-card"
                 id="${slug}"
                 data-tags="${tagsData}"
                 data-status="${status}"
                 data-date="${meta.end_date || meta.last_work_date || meta.start_date || ''}">
            <div class="project-card__preview" onclick="toggleProject('${slug}')">
                ${thumbnailPath ? `<img src="${thumbnailPath}" alt="${meta.title}" class="project-thumbnail" loading="lazy">` : '<div class="project-thumbnail-placeholder"></div>'}
                <div class="project-card__info">
                    <h3>${meta.title || folder}</h3>
                    <div class="project-meta">
                        ${dateRange ? `<span class="date">${dateRange}</span>` : ''}
                        <span class="status-badge status-${statusSlug}">${status}</span>
                    </div>
                    <div class="project-tags">
                        ${tags.map(tag => `<span class="tag">${tag}</span>`).join('')}
                    </div>
                </div>
                <span class="expand-icon">▼</span>
            </div>
            <div class="project-card__details" id="${slug}-details">
                ${bodyHtml}
                <button class="collapse-btn" onclick="toggleProject('${slug}')">▲ Collapse</button>
            </div>
        </article>`;
}

// Generate filter buttons from all tags
function generateTagFilters(projects) {
    const allTags = new Set();
    for (const p of projects) {
        const tags = Array.isArray(p.meta.tags) ? p.meta.tags : [];
        tags.forEach(t => allTags.add(t));
    }

    const HIDDEN_FILTER_TAGS = new Set(['Team']);
    const sortedTags = Array.from(allTags).sort().filter(t => !HIDDEN_FILTER_TAGS.has(t));
    return sortedTags.map(tag =>
        `<button class="tag-filter" data-tag="${tag}">${tag}</button>`
    ).join('\n                    ');
}

// Generate full HTML page
function generatePage(projects) {
    const projectCards = projects
        .sort((a, b) => {
            // Sort by most recent date descending
            const dateA = a.meta.end_date || a.meta.last_work_date || a.meta.start_date || '';
            const dateB = b.meta.end_date || b.meta.last_work_date || b.meta.start_date || '';
            return dateB.localeCompare(dateA);
        })
        .map(generateProjectCard)
        .join('\n');

    const tagFilters = generateTagFilters(projects);
    const today = new Date().toISOString().split('T')[0];

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Projects | Emmet</title>
    <meta name="description" content="Emmet's projects - 3D printing, robotics, and more">
    <link rel="stylesheet" href="./style.css">
    <link href="https://fonts.googleapis.com/css2?family=Space+Mono:wght@400;700&family=Syne:wght@700;800&display=swap" rel="stylesheet">
    <link rel="stylesheet" href="../shared/auth-widget.css">
    <link rel="stylesheet" href="../shared/awards.css">
    <link rel="stylesheet" href="../shared/comments.css?v=20261209">
    <script>
      window.SUPABASE_URL = 'https://nsocmpzeccpoatrfddjf.supabase.co';
      window.SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5zb2NtcHplY2Nwb2F0cmZkZGpmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODEyMTA1NzksImV4cCI6MjA5Njc4NjU3OX0.9seqVuPCI9weANIy3eKDBDH32s6DvrlOcmMbSF8xAsM';
    </script>
    <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js"></script>
    <script src="../shared/auth.js?v=20261119"></script>
    <script src="../shared/auth-widget.js"></script>
    <script src="../shared/people.js?v=20261104"></script>
    <script src="../shared/awards.js?v=20261105b"></script>
    <script src="../shared/unlocks.js"></script>
    <script src="../shared/comments.js?v=20261209"></script>
</head>
<body>
    <nav class="top-nav">
        <a href="../index.html">Take me home, please!</a>
    </nav>

    <header class="page-header">
        <h1>What has Emmet worked on?</h1>
        <p class="intro-text">
            A collection of projects I've built, am building, or dream of building someday.
            Click any project to see the full story with progress photos and notes.
        </p>
    </header>

    <div class="container">
        <section class="projects-section">
            <div class="controls">
                <div class="tag-filters">
                    <button class="tag-filter active" data-tag="all">All</button>
                    ${tagFilters}
                </div>
                <select id="sort-by">
                    <option value="date">Sort by Date</option>
                    <option value="name">Sort by Name</option>
                </select>
            </div>

            <div class="project-list" id="project-list">
${projectCards}
            </div>
        </section>

        <footer class="page-footer">
            <p>Last updated: ${today}</p>
        </footer>

        <!-- Improvements Section -->
        <div class="TODO">
            <h5>Things Emmet is going to work on for this page:</h5>
            <p>
                <ul>
                    <li>Add future, planned projects</li>
                    <li>Find past projects to post
                        <ul>
                            <li>Old <a href="https://vthunt.com" target="_blank">VTHunt</a> projects for sure</li>
                        </ul>
                    </li>
                </ul>
            </p>
        </div>
    </div>

    <script src="./projects.js"></script>
</body>
</html>
`;
}

// Generate latest-project.json for home page preview
function generateLatestProjectJson(projects) {
    const sorted = [...projects].sort((a, b) => {
        const dateA = a.meta.end_date || a.meta.last_work_date || a.meta.start_date || '';
        const dateB = b.meta.end_date || b.meta.last_work_date || b.meta.start_date || '';
        return dateB.localeCompare(dateA);
    });

    if (sorted.length === 0) return;

    const latest = sorted[0];
    const latestDate = latest.meta.end_date || latest.meta.last_work_date || latest.meta.start_date || null;
    const data = {
        title: latest.meta.title || latest.folder,
        thumbnail: latest.meta.thumbnail ? `${latest.folder}/${latest.meta.thumbnail}` : null,
        folder: latest.folder,
        date: latestDate
    };

    const jsonPath = path.join(PROJECTS_DIR, 'latest-project.json');
    fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2), 'utf-8');
    console.log(`Generated: ${jsonPath}`);
}

// Main build function
function build() {
    console.log('Building projects page...');

    const projectFiles = findProjectFiles();
    console.log(`Found ${projectFiles.length} projects`);

    const projects = [];

    for (const pf of projectFiles) {
        console.log(`  Processing: ${pf.folder}`);
        const content = fs.readFileSync(pf.mdPath, 'utf-8').replace(/\r\n/g, '\n');
        const { meta, body } = parseFrontMatter(content);
        const bodyHtml = markdownToHtml(body, pf.folder);

        projects.push({
            folder: pf.folder,
            meta,
            bodyHtml
        });
    }

    const html = generatePage(projects);
    fs.writeFileSync(OUTPUT_FILE, html, 'utf-8');
    console.log(`\nGenerated: ${OUTPUT_FILE}`);

    generateLatestProjectJson(projects);

    // The Lightbulb Factory's carousel is built from the same projects.
    require('../Light_Bulb_Factory/build-portfolio.js').buildPortfolio();
}

module.exports = { parseFrontMatter, formatDate, findProjectFiles, markdownToHtml, PROJECTS_DIR };

if (require.main === module) build();