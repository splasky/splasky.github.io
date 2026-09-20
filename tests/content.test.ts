import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { aboutPath, assetResolver, parseVideoUrl, postPath, readAbout, readPosts, readThoughts, renderPost, rewriteLink, safeFile, thoughtPath, type Post } from '../scripts/content.ts';
import { validateSite } from '../scripts/validate.ts';
import { buildFeed } from '../scripts/feed.ts';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'splasky-test-'));
  const source = path.join(root, 'source');
  const output = path.join(root, 'output');
  await mkdir(path.join(source, 'content/blog'), { recursive: true });
  await mkdir(output);
  return { root, source, output, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('articles: add, edit, delete, Unicode IDs and invalid metadata', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.source, 'content/blog/中文 # &.md');
    await writeFile(file, '---\ntitle: First\ndate: 2026-01-01\n---\nHello');
    assert.equal((await readPosts(f.source))[0].title, 'First');
    assert.equal(postPath('中文 # &'), '/splasky/blog/%E4%B8%AD%E6%96%87%20%23%20%26/');
    await writeFile(file, '---\ntitle: Revised\ndate: 2026-01-01\n---\nChanged');
    assert.equal((await readPosts(f.source))[0].title, 'Revised');
    await writeFile(file, '---\ntitle: Bad\ndate: not-a-date\n---\n');
    await assert.rejects(readPosts(f.source), /title\/date/);
    await rm(file);
    assert.deepEqual(await readPosts(f.source), []);
  } finally { await f.cleanup(); }
});

test('rewrites only navigation, with Unicode, query and fragments', () => {
  const ids = new Set(['中文', 'a']);
  assert.equal(rewriteLink('https://tinymind-alpha.vercel.app/splasky/blog/中文?q=1#section', 'a', ids), `${postPath('中文')}?q=1#section`);
  assert.equal(rewriteLink('./中文.md#section', 'a', ids), `${postPath('中文')}#section`);
  assert.equal(rewriteLink('https://tinymind.me/splasky/blog', 'a', ids), '/');
  assert.equal(rewriteLink('https://tinymind-alpha.vercel.app/splasky/thoughts#thought-123', 'a', ids), '/splasky/thoughts/#thought-123');
  assert.equal(rewriteLink('https://tinymind-alpha.vercel.app/splasky/about', 'a', ids), aboutPath);
  assert.equal(rewriteLink('https://example.com/', 'a', ids), 'https://example.com/');
  assert.throws(() => rewriteLink('/splasky/blog/missing', 'a', ids), /Broken article/);
  assert.throws(() => rewriteLink('https://tinymind-alpha.vercel.app/login', 'a', ids), /Unmapped/);
});

test('about: missing and markdown source are handled', async () => {
  const f = await fixture();
  try {
    assert.equal(await readAbout(f.source), null);
    await writeFile(path.join(f.source, 'content/about.md'), '# About\n\nHello');
    const about = await readAbout(f.source);
    assert.equal(about?.title, 'About splasky');
    assert.equal(about?.markdown, '# About\n\nHello');
  } finally { await f.cleanup(); }
});

test('thoughts: missing/empty source, newest first, edits, deletion and malformed entries', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.source, 'content/thoughts.json');
    assert.deepEqual(await readThoughts(f.source), []);
    const older = { id: '1', content: '舊短文', timestamp: '2026-01-01T00:00:00Z' };
    const newer = { id: '2', content: 'New **thought**', timestamp: '2026-02-01T00:00:00Z', image: '/assets/image.png' };
    await writeFile(file, JSON.stringify([older, newer]));
    const entries = await readThoughts(f.source);
    assert.deepEqual(entries.map(entry => entry.id), ['2', '1']);
    assert.equal(entries[0].attachment, '/assets/image.png');
    assert.equal(thoughtPath('2'), '/splasky/thoughts/#thought-2');
    await writeFile(file, JSON.stringify([{ ...newer, content: 'Edited' }]));
    assert.deepEqual((await readThoughts(f.source)).map(entry => entry.markdown), ['Edited']);
    await writeFile(file, JSON.stringify([older, older]));
    await assert.rejects(readThoughts(f.source), /Duplicate/);
    await writeFile(file, JSON.stringify([{ ...older, timestamp: 'bad' }]));
    await assert.rejects(readThoughts(f.source), /Invalid thought/);
    await writeFile(file, '{}');
    await assert.rejects(readThoughts(f.source), /array/);
    await writeFile(file, 'broken json');
    await assert.rejects(readThoughts(f.source), SyntaxError);
    await writeFile(file, '[]');
    assert.deepEqual(await readThoughts(f.source), []);
  } finally { await f.cleanup(); }
});

test('mirrors repo images and renders math, code, tables and reference images without scripts', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.source, 'assets/images'), { recursive: true });
    await writeFile(path.join(f.source, 'assets/images/test.png'), 'image-fixture');
    const post: Post = { id: 'a', title: 'A', date: '2026-01-01T00:00:00Z', html: '', description: '', markdown: `![image][pic]\n\n[pic]: https://raw.githubusercontent.com/splasky/tinymind-blog/main/assets/images/test.png\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n$x^2$\n\n\`\`\`js\nconst x = 1;\n\`\`\`\n\n<script>alert(1)</script>\n\n[unsafe](javascript:alert)\n\n\`https://tinymind-alpha.vercel.app/splasky/blog\`` };
    await renderPost(post, new Set(['a']), assetResolver(f.source, f.output));
    assert.match(post.html, /src="\/assets\/content\//);
    assert.match(post.html, /<table>/);
    assert.match(post.html, /class="katex"/);
    assert.match(post.html, /hljs/);
    assert.doesNotMatch(post.html, /<script|href="javascript:/);
    assert.match(post.html, /https:\/\/tinymind-alpha.vercel.app/); // Preserve literal code examples.
    assert.equal(await readFile(path.join(f.output, post.image!), 'utf8'), 'image-fixture');
    await assert.rejects(assetResolver(f.source, f.output)('/assets/missing.png', 'a'), /ENOENT/);
  } finally { await f.cleanup(); }
});

test('parses supported video URLs and only renders standalone embeds when enabled', async () => {
  const cid = 'bafybeigdyrztabcdefghijklmnopqrstuvwx';
  assert.equal(parseVideoUrl('https://youtu.be/dQw4w9WgXcQ')?.embedUrl, 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
  assert.equal(parseVideoUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')?.kind, 'youtube');
  assert.equal(parseVideoUrl('https://drive.google.com/file/d/abc_123456/view')?.embedUrl, 'https://drive.google.com/file/d/abc_123456/preview');
  assert.equal(parseVideoUrl(`ipfs://${cid}/video.mp4`)?.embedUrl, `https://ipfs.io/ipfs/${cid}/video.mp4`);
  assert.equal(parseVideoUrl(`https://evil.example/ipfs/${cid}/video.mp4`), null);
  assert.equal(parseVideoUrl('https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ'), null);
  const f = await fixture();
  try {
    const post: Post = { id: 'video', title: 'Video', date: '2026-01-01T00:00:00Z', html: '', description: '', markdown: `
[video embedded test](https://youtu.be/dQw4w9WgXcQ?si=test)

[Drive video](https://drive.google.com/file/d/abc_123456/view)

[IPFS video](ipfs://${cid}/video.mp4)

Watch [this video](https://youtu.be/dQw4w9WgXcQ)

<iframe src="https://evil.example"></iframe>` };
    await renderPost(post, new Set(['video']), assetResolver(f.source, f.output), true);
    assert.match(post.html, /class="video-embed"/);
    assert.doesNotMatch(post.html, /video-embed-label|video-embed-original|在原始來源開啟/);
    assert.match(post.html, /data-video-kind="youtube"/);
    assert.match(post.html, /data-video-kind="gdrive"/);
    assert.match(post.html, /data-video-kind="ipfs"/);
    assert.match(post.html, /aria-label="載入 YouTube 影片"/);
    assert.match(post.html, /aria-label="載入 Google Drive 影片"/);
    assert.match(post.html, /aria-label="載入 IPFS 影片"/);
    assert.match(post.html, /Watch <a href="https:\/\/youtu\.be\/dQw4w9WgXcQ">this video<\/a>/);
    assert.doesNotMatch(post.html, /<iframe/);
    assert.equal(post.hasVideoEmbeds, true);
    const about = { ...post, markdown: 'https://youtu.be/dQw4w9WgXcQ', html: '' };
    await renderPost(about, new Set(['video']), assetResolver(f.source, f.output), false);
    assert.doesNotMatch(about.html, /video-embed/);
    assert.equal(about.hasVideoEmbeds, false);
  } finally { await f.cleanup(); }
});

test('rejects asset traversal and symlinks outside article checkout', async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.root, 'private'), 'not-an-asset');
    await symlink(path.join(f.root, 'private'), path.join(f.source, 'linked'));
    await assert.rejects(safeFile(f.source, '../private'), /escapes/);
    await assert.rejects(safeFile(f.source, 'linked'), /escapes/);
  } finally { await f.cleanup(); }
});

test('mirrors Vercel image bytes; fails on unavailable origin instead of publishing a remote URL', async () => {
  const f = await fixture();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('png', { headers: { 'content-type': 'image/png' } });
    const src = await assetResolver(f.source, f.output)('https://test.vercel.app/image', 'a');
    assert.match(src, /^\/assets\/content\/.+\.png$/);
    globalThis.fetch = async () => new Response('missing', { status: 404 });
    await assert.rejects(assetResolver(f.source, f.output)('https://test.vercel.app/missing', 'a'), /404/);
  } finally { globalThis.fetch = original; await f.cleanup(); }
});

test('output validation rejects Vercel resources and broken links but permits literal prose', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.output, 'index.html');
    await writeFile(file, '<p>https://example.vercel.app</p>');
    await validateSite(f.output);
    await writeFile(file, '<img src="https://example.vercel.app/a.png">');
    await assert.rejects(validateSite(f.output), /Vercel dependency/);
    await writeFile(file, '<a href="/missing/">Missing</a>');
    await assert.rejects(validateSite(f.output), /Broken local link/);
    await writeFile(file, '<script src="/a.js"></script>');
    await assert.rejects(validateSite(f.output), /Unexpected script/);
    await mkdir(path.join(f.output, 'assets'));
    await writeFile(path.join(f.output, 'assets/disqus.js'), '');
    await writeFile(file, '<script src="/assets/disqus.js"></script>');
    await validateSite(f.output);
    await writeFile(file, '<script src="https://collect.hychang.online/script.js" data-website-id="wrong"></script>');
    await assert.rejects(validateSite(f.output), /Invalid tracking script/);
    await writeFile(file, '<script defer src="https://collect.hychang.online/script.js" data-website-id="bcb4e176-02b9-4b8b-9363-c1c7259e13e8"></script>\n<script defer src="https://collect.hychang.online/recorder.js" data-website-id="bcb4e176-02b9-4b8b-9363-c1c7259e13e8"></script>');
    await validateSite(f.output);
  } finally { await f.cleanup(); }
});

test('RSS combines Blog and Thoughts, categorizes entries, and updates its latest date', () => {
  const post = { id: 'article', title: 'A & B', date: '2026-01-01T00:00:00.000Z', markdown: '', html: '', description: 'Article <summary>' } as Post;
  const thought = { id: '123', title: 'Thought', date: '2026-02-01T00:00:00.000Z', markdown: '', html: '', description: 'Short & sweet' } as Post & { attachment?: string };
  const feed = buildFeed([post], [thought]);
  assert.equal((feed.match(/<item>/g) ?? []).length, 2);
  assert.match(feed, /<category>Blog<\/category>/);
  assert.match(feed, /<category>Thought<\/category>/);
  assert.match(feed, /A &amp; B/);
  assert.match(feed, /Short &amp; sweet/);
  assert.match(feed, /\/splasky\/thoughts\/#thought-123/);
  assert.match(feed, /<lastBuildDate>Sun, 01 Feb 2026/);
  const updated = buildFeed([post], [{ ...thought, date: '2026-03-01T00:00:00.000Z' }]);
  assert.notEqual(updated, feed);
  assert.match(updated, /<lastBuildDate>Sun, 01 Mar 2026/);
});
