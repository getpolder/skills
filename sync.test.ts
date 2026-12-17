import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error plain .mjs script without types
import { parseTokens, skillFile, slugify, syncSkills } from './sync.mjs';

const skill = (slug: string, over: Record<string, string> = {}) => ({
    object: 'skill',
    id: `id-${slug}`,
    name: slug,
    slug,
    description: `About ${slug}: yes`,
    instructions: `Do ${slug}.`,
    ...over,
});

let server: Server;
let dir: string;
let skills: ReturnType<typeof skill>[];
let status: number;
let url: string;
// A second workspace, read with its own token.
let other: ReturnType<typeof skill>[];
let otherDown: boolean;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'polder-skills-'));
    skills = [];
    other = [];
    otherDown = false;
    status = 200;
    // Two skills to a page, so the cursor loop is exercised.
    server = createServer((req, res) => {
        const u = new URL(req.url!, 'http://x');
        const q = u.searchParams;
        const auth = req.headers.authorization;
        const ws =
            auth === 'Bearer ptn_ok'
                ? { id: 'int-1', name: 'Acme B.V.', list: skills, slug: undefined }
                : auth === 'Bearer ptn_two' && !otherDown
                  ? { id: 'int-2', name: 'Polder', list: other, slug: 'polder' }
                  : null;
        const code = ws ? status : 401;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        if (code !== 200 || !ws) return res.end(JSON.stringify({ message: 'nope' }));
        if (u.pathname === '/api/v1/users/me')
            return res.end(JSON.stringify({ object: 'user', id: ws.id, type: 'bot', bot: { workspace_name: ws.name, workspace_slug: ws.slug } }));
        const start = Number(q.get('start_cursor') ?? 0);
        const results = ws.list.slice(start, start + 2);
        const more = start + 2 < ws.list.length;
        res.end(JSON.stringify({ results, has_more: more, next_cursor: more ? String(start + 2) : null }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
});

const sync = () => syncSkills({ url, token: 'ptn_ok', dir });

describe('syncSkills', () => {
    it('writes every skill as a SKILL.md, over all pages, and marks the folder as ours', async () => {
        skills = [skill('a'), skill('b'), skill('c')];

        const result = await sync();

        expect(result.written).toEqual(['a', 'b', 'c']);
        expect(await readFile(join(dir, 'c', 'SKILL.md'), 'utf8')).toBe(skillFile(skills[2]));
        expect(await readFile(join(dir, 'c', '.potion'), 'utf8')).toBe('id-c\nint-1\n');
        expect(await readFile(join(dir, 'a', 'SKILL.md'), 'utf8')).toBe('---\nname: a\ndescription: "About a: yes"\n---\n\nDo a.\n');
    });

    it('leaves an unchanged skill alone and rewrites a changed one', async () => {
        skills = [skill('a'), skill('b')];
        await sync();
        skills[1] = skill('b', { instructions: 'New.' });

        const result = await sync();

        expect(result.unchanged).toEqual(['a']);
        expect(result.written).toEqual(['b']);
        expect(await readFile(join(dir, 'b', 'SKILL.md'), 'utf8')).toContain('New.');
    });

    it('removes the folder of a skill that is gone, but never one of your own', async () => {
        skills = [skill('a'), skill('b')];
        await sync();
        await mkdir(join(dir, 'mine'));
        await writeFile(join(dir, 'mine', 'SKILL.md'), 'my own');
        skills = [skill('a')];

        const result = await sync();

        expect(result.removed).toEqual(['b']);
        expect((await readdir(dir)).sort()).toEqual(['a', 'mine']);
    });

    it('skips a skill whose folder is one of your own, and says so', async () => {
        await mkdir(join(dir, 'a'));
        await writeFile(join(dir, 'a', 'SKILL.md'), 'my own');
        skills = [skill('a'), skill('b')];

        const result = await sync();

        expect(result.conflicts).toEqual(['a']);
        expect(result.paths).toEqual([join(dir, 'b')]);
        expect(await readFile(join(dir, 'a', 'SKILL.md'), 'utf8')).toBe('my own');
    });

    it('ignores a slug that is not a plain folder name', async () => {
        skills = [skill('../evil'), skill('ok')];

        await sync();

        expect(await readdir(dir)).toEqual(['ok']);
    });

    it('fails clearly on a bad token or missing settings, leaving the folders as they were', async () => {
        skills = [skill('a')];
        await sync();

        await expect(syncSkills({ url, token: 'wrong', dir })).rejects.toThrow('Polder answered 401: nope');
        await expect(syncSkills({ url: '', token: '', dir })).rejects.toThrow('Set POLDER_SKILLS_URL and POLDER_SKILLS_TOKEN.');
        expect(await readdir(dir)).toEqual(['a']);
    });

    it('removes an old marker without a workspace once every workspace was read', async () => {
        await mkdir(join(dir, 'old'));
        await writeFile(join(dir, 'old', '.potion'), 'id-old\n');
        skills = [skill('a')];

        const result = await sync();

        expect(result.removed).toEqual(['old']);
    });
});

describe('several workspaces', () => {
    const both = (over: Record<string, unknown> = {}) => syncSkills({ url, token: 'ptn_ok, ptn_two', dir, ...over });

    it('writes the skills of every workspace into one folder', async () => {
        skills = [skill('a')];
        other = [skill('b'), skill('c')];

        const result = await both();

        expect(result.written.sort()).toEqual(['a', 'b', 'c']);
        expect(result.workspaces.map((w: { name: string }) => w.name).sort()).toEqual(['Acme B.V.', 'Polder']);
        expect(await readFile(join(dir, 'b', '.potion'), 'utf8')).toBe('id-b\nint-2\n');
    });

    it('keeps the first of two skills with the same slug and reports the other', async () => {
        skills = [skill('a')];
        other = [skill('a', { instructions: 'Other.' })];

        const result = await both();

        expect(await readdir(dir)).toEqual(['a']);
        expect(result.duplicates).toEqual([{ name: 'a', workspace: 'Polder', kept: 'Acme B.V.' }]);
    });

    it('prefixes name and folder with the workspace slug, from the name when the server sends none', async () => {
        skills = [skill('a')];
        other = [skill('a')];

        const result = await both({ prefix: true });

        expect(result.written.sort()).toEqual(['acme-b-v-a', 'polder-a']);
        expect(result.duplicates).toEqual([]);
        expect(await readFile(join(dir, 'polder-a', 'SKILL.md'), 'utf8')).toBe(skillFile(other[0], 'polder-a'));
    });

    it('turning the prefix on replaces the plain folders', async () => {
        skills = [skill('a')];
        await both();

        const result = await both({ prefix: true });

        expect(result.removed).toEqual(['a']);
        expect(await readdir(dir)).toEqual(['acme-b-v-a']);
    });

    it("leaves a workspace's skills alone while it can't be read, and still syncs the others", async () => {
        skills = [skill('a')];
        other = [skill('b')];
        await both();
        otherDown = true;
        skills = [];

        const result = await both();

        expect(result.removed).toEqual(['a']);
        expect(result.failed).toEqual([{ token: '…_two', message: 'Polder answered 401: nope' }]);
        expect(await readdir(dir)).toEqual(['b']);
    });
});

describe('helpers', () => {
    it('reads tokens separated by commas, spaces or newlines', () => {
        expect(parseTokens('ptn_a, ptn_b\nptn_c ptn_a')).toEqual(['ptn_a', 'ptn_b', 'ptn_c']);
    });

    it('makes a slug of a workspace name', () => {
        expect(slugify('Café Één & Co.')).toBe('cafe-een-co');
    });
});
