#!/usr/bin/env node
// Writes a Polder workspace's skills (COD-207) as SKILL.md files for a local
// agent such as Pi, Claude Code or Codex. Polder is the source: a skill changed
// here overwrites the copy on disk, and one removed here is removed there.
//
//   POLDER_SKILLS_URL=https://docs.polder.work POLDER_SKILLS_TOKEN=ptn_… node sync.mjs [--dir ~/.agents/skills] [--prefix]
//
// The token is an integration's secret with the "Read skills" capability. An
// integration belongs to one workspace; for more workspaces, give more tokens
// separated by commas or spaces. With --prefix (or POLDER_SKILLS_PREFIX=1) each
// skill is named after its workspace too, as `<workspace>-<skill>`, so two
// workspaces can each have a skill with the same slug.
// Only folders this script made (they hold a `.potion` file) are ever changed
// or removed; a skill of your own with the same name is left alone and reported.
// POTION_URL and POTION_TOKEN still work as the old names.
// Also used by the Pi extension next to it (index.ts) and the Claude Code plugin hook. It lives in the extension's
// folder because Pi does not follow a symlinked extension to files outside it.
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const MARKER = '.potion';
// The same shape Polder makes slugs in; checked because the server decides the folder name.
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The text of a skill's SKILL.md: Agent Skills frontmatter, then the instructions. */
export function skillFile(skill, name = skill.slug) {
    // JSON strings are valid YAML double-quoted strings, so colons and newlines in the description are safe.
    return `---\nname: ${name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.instructions.trim()}\n`;
}

/** A workspace name as a slug, for a server that does not send the workspace's own slug yet. */
export function slugify(name) {
    return String(name ?? '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

/** The tokens in a setting such as "ptn_a, ptn_b": commas, spaces and newlines all separate. */
export function parseTokens(value) {
    return [...new Set(String(value ?? '').split(/[\s,]+/).filter(Boolean))];
}

const truthy = (value) => /^(1|true|yes|on)$/i.test(String(value ?? '').trim());

async function get(url, token, path) {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/v1${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(`Polder answered ${res.status}${body.message ? `: ${body.message}` : ''}`);
    }
    return res.json();
}

/**
 * Which workspace a token belongs to. `key` is what the `.potion` marker records, so a sync
 * only ever removes folders of a workspace it just read; the integration's id stays the same
 * when the workspace is renamed.
 */
async function fetchWorkspace(url, token) {
    const me = await get(url, token, '/users/me');
    const name = me.bot?.workspace_name ?? me.name ?? '';
    return { key: String(me.id), name, slug: me.bot?.workspace_slug ?? slugify(name) };
}

async function fetchSkills(url, token) {
    const skills = [];
    let cursor = null;
    do {
        const query = new URLSearchParams({ page_size: '100', ...(cursor ? { start_cursor: cursor } : {}) });
        const page = await get(url, token, `/skills?${query}`);
        skills.push(...page.results);
        cursor = page.has_more ? page.next_cursor : null;
    } while (cursor);

    return skills;
}

const exists = (path) =>
    access(path).then(
        () => true,
        () => false,
    );

const readMarker = (folder) =>
    readFile(join(folder, MARKER), 'utf8').then(
        (text) => ({ workspace: text.split('\n')[1] || null }),
        () => null,
    );

/**
 * @param {{url?: string, token?: string | string[], dir?: string, prefix?: boolean}} options
 * @returns {Promise<{written: string[], unchanged: string[], removed: string[], conflicts: string[],
 *   duplicates: {name: string, workspace: string, kept: string}[], failed: {token: string, message: string}[],
 *   workspaces: {name: string, slug: string, skills: number}[], paths: string[]}>}
 *   `paths` are the skill folders that now hold a skill from Polder. Throws only when no workspace could be read.
 */
export async function syncSkills({
    url = process.env.POLDER_SKILLS_URL || process.env.POTION_URL,
    token = process.env.POLDER_SKILLS_TOKEN || process.env.POTION_TOKEN,
    dir = process.env.POLDER_SKILLS_DIR || process.env.POTION_SKILLS_DIR || join(homedir(), '.agents', 'skills'),
    prefix = truthy(process.env.POLDER_SKILLS_PREFIX),
} = {}) {
    const tokens = Array.isArray(token) ? token.filter(Boolean) : parseTokens(token);
    if (!url || tokens.length === 0) throw new Error('Set POLDER_SKILLS_URL and POLDER_SKILLS_TOKEN.');

    const result = { written: [], unchanged: [], removed: [], conflicts: [], duplicates: [], failed: [], workspaces: [], paths: [] };

    // Read every workspace first: one that can't be reached must not cost the others their skills.
    const sources = [];
    await Promise.all(
        tokens.map(async (t, i) => {
            try {
                const workspace = await fetchWorkspace(url, t);
                sources[i] = { workspace, skills: await fetchSkills(url, t) };
            } catch (error) {
                result.failed.push({ token: `…${t.slice(-4)}`, message: error instanceof Error ? error.message : String(error) });
            }
        }),
    );
    const read = sources.filter(Boolean);
    if (read.length === 0) throw new Error(result.failed.map((f) => f.message).join('; '));

    await mkdir(dir, { recursive: true });
    const names = new Map(); // folder name → the workspace that has it this run
    const synced = new Set(); // keys of the workspaces whose skills were written this run

    for (const { workspace, skills } of read) {
        if (prefix && !SLUG.test(workspace.slug)) {
            result.failed.push({ token: workspace.name, message: `no usable workspace slug to prefix with ("${workspace.slug}")` });
            continue;
        }
        result.workspaces.push({ name: workspace.name, slug: workspace.slug, skills: skills.length });
        synced.add(workspace.key);

        for (const skill of skills) {
            if (!SLUG.test(skill.slug)) continue;
            const name = prefix ? `${workspace.slug}-${skill.slug}` : skill.slug;
            if (names.has(name)) {
                result.duplicates.push({ name, workspace: workspace.name, kept: names.get(name).name });
                continue;
            }
            names.set(name, workspace);

            const folder = join(dir, name);
            const file = join(folder, 'SKILL.md');
            const content = skillFile(skill, name);
            const marker = `${skill.id}\n${workspace.key}\n`;

            if ((await exists(folder)) && !(await exists(join(folder, MARKER)))) {
                result.conflicts.push(name);
                continue;
            }
            result.paths.push(folder);
            const same =
                (await readFile(file, 'utf8').catch(() => null)) === content &&
                (await readFile(join(folder, MARKER), 'utf8').catch(() => null)) === marker;
            if (same) {
                result.unchanged.push(name);
                continue;
            }
            await mkdir(folder, { recursive: true });
            // Write beside it and rename, so an agent reading at that moment never sees half a file.
            await writeFile(`${file}.tmp`, content);
            await rename(`${file}.tmp`, file);
            await writeFile(join(folder, MARKER), marker);
            result.written.push(name);
        }
    }

    // A folder we made for a skill that is gone from Polder. When a workspace could not be read,
    // only folders of the workspaces that were read are touched; an old marker without a workspace
    // is removed only after a sync in which every workspace was read.
    const complete = result.failed.length === 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || names.has(entry.name)) continue;
        const marker = await readMarker(join(dir, entry.name));
        if (!marker) continue;
        if (complete || (marker.workspace && synced.has(marker.workspace))) {
            await rm(join(dir, entry.name), { recursive: true });
            result.removed.push(entry.name);
        }
    }

    return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const flag = process.argv.indexOf('--dir');
    const options = flag > 0 ? { dir: process.argv[flag + 1] } : {};
    if (process.argv.includes('--prefix')) options.prefix = true;
    syncSkills(options).then(
        (r) => {
            const from = r.workspaces.length > 1 ? ` from ${r.workspaces.map((w) => w.name).join(', ')}` : '';
            console.log(`Skills${from}: ${r.written.length} written, ${r.unchanged.length} unchanged, ${r.removed.length} removed.`);
            for (const slug of r.conflicts) console.warn(`Skipped "${slug}": a skill of your own already has that folder name.`);
            for (const d of r.duplicates)
                console.warn(`Skipped "${d.name}" from ${d.workspace}: ${d.kept} has a skill by that name. Set POLDER_SKILLS_PREFIX=1 to keep both.`);
            for (const f of r.failed) console.error(`Workspace ${f.token} not synced: ${f.message}`);
            if (r.failed.length > 0) process.exitCode = 1;
        },
        (error) => {
            console.error(`Skills not synced: ${error.message}`);
            process.exit(1);
        },
    );
}
