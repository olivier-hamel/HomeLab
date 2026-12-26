import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, readdir, open, statfs } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MediaDownloads, downloadIntent } from '../src/lib/media/downloads.ts';
import { MediaError } from '../src/lib/media/core.ts';
import { TorrServer } from '../src/lib/media/torrserver.ts';
import { createMediaApi } from '../src/lib/media/api.ts';
import { FFmpeg } from '../src/lib/media/ffmpeg.ts';
import { inspectPlayback, choosePlayback, lightCompression } from '../src/lib/media/playback-plan.ts';
import { accountSession } from './fixtures/accounts.mjs';

const hash = 'b'.repeat(40);
const file = { id: 2, path: '../Show.S01E02.mp4', size: 10, kind: 'video', sample: false };
const intent = downloadIntent({ query: 'Show S01E02', media: { id: 55, kind: 'tv', title: 'Show', year: '2026', poster: 'https://image.tmdb.org/t/p/w500/show.jpg' }, context: { kind: 'tv', tmdbId: 55, season: 1, episode: 2 } }, file.path);
const waitFor = async (store, id, state) => {
  for (let attempt = 0; attempt < 300; attempt++) {
    const row = store.list('oli').find(row => row.id === id);
    if (row?.state === state) return row;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`Download did not enter ${state}: ${JSON.stringify(store.list('oli'))}`);
};
async function fixture(t, stream, retries = 0, retryDelay = 0) {
  const root = await mkdtemp(join(tmpdir(), 'homelab-media-downloads-'));
  process.env.MEDIA_DOWNLOAD_RESERVE_MIB = '0';
  process.env.MEDIA_DOWNLOAD_RETRIES = String(retries);
  process.env.MEDIA_DOWNLOAD_RETRY_DELAY_MS = String(retryDelay);
  delete process.env.MEDIA_DOWNLOAD_CONCURRENCY;
  const store = new MediaDownloads({ stream }, root);
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  return { store, root };
}
const complete = async () => new Response('abcdefghij', { headers: { 'Content-Length': '10' } });
const waitUntil = async (predicate, message) => {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
};
function controlledTransfers() {
  const active = new Map(), calls = [], aborted = [];
  let maximum = 0;
  return {
    calls, active, aborted,
    get maximum() { return maximum; },
    async stream(_hash, selected, request) {
      const range = request.headers.get('range'), offset = Number(range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0);
      calls.push({ id: selected.id, range });
      const content = 'abcdefghij'.slice(offset), initial = content.slice(0, 4);
      return new Response(new ReadableStream({
        start(controller) {
          active.set(selected.id, () => { controller.enqueue(Buffer.from(content.slice(initial.length))); controller.close(); active.delete(selected.id); });
          maximum = Math.max(maximum, active.size);
          controller.enqueue(Buffer.from(initial));
          request.signal.addEventListener('abort', () => {
            aborted.push(selected.id); active.delete(selected.id); controller.error(new Error('abort'));
          }, { once: true });
        },
      }), range ? { status: 206, headers: { 'Content-Range': `bytes ${offset}-${selected.size - 1}/${selected.size}` } } : undefined);
    },
    finish(id) { assert(active.has(id), `Transfer ${id} must be active`); active.get(id)(); },
  };
}

test('three movies and episodes download simultaneously and queued work starts when any slot frees up', async t => {
  const transfers = controlledTransfers();
  const { store } = await fixture(t, transfers.stream);
  const movie = downloadIntent({ query: 'Movie 2026', media: { id: 56, kind: 'movie', title: 'Movie', year: '2026' }, context: { kind: 'movie', tmdbId: 56 } }, 'Movie.mp4');
  const rows = [];
  for (let id = 1; id <= 5; id++) rows.push(await store.enqueue('oli', hash, { ...file, id, path: id === 1 ? 'Movie.mp4' : `Show.S01E0${id}.mp4` }, id === 1 ? movie : intent));
  await waitUntil(() => transfers.calls.length === 3, 'The first three transfers must start together');
  assert.deepEqual(transfers.calls.map(call => call.id).sort(), [1, 2, 3]);
  assert.deepEqual(rows.map(row => store.get('oli', row.id).state), ['downloading', 'downloading', 'downloading', 'queued', 'queued']);
  transfers.finish(2);
  await waitFor(store, rows[1].id, 'ready');
  await waitUntil(() => transfers.calls.length === 4, 'A completion must start the next queued transfer');
  assert.equal(store.get('oli', rows[4].id).state, 'queued');
  await store.remove('oli', rows[0].id);
  await waitUntil(() => transfers.calls.length === 5, 'Cancellation must free its slot immediately');
  assert.deepEqual(transfers.aborted, [1], 'Other active downloads must remain running');
  for (const id of [3, 4, 5]) transfers.finish(id);
  for (const row of rows.slice(2)) await waitFor(store, row.id, 'ready');
  assert.equal(transfers.maximum, 3);
});

test('the configured limit is shared across workers and accounts; shutdown preserves every active transfer for resume', async t => {
  const transfers = controlledTransfers();
  const { store, root } = await fixture(t, transfers.stream);
  process.env.MEDIA_DOWNLOAD_CONCURRENCY = '2';
  const first = await store.enqueue('oli', hash, { ...file, id: 1 }, intent);
  const second = await store.enqueue('max', hash, { ...file, id: 2 }, intent);
  const third = await store.enqueue('oli', hash, { ...file, id: 3 }, intent);
  await waitUntil(() => transfers.calls.length === 2, 'The configured two slots must both be filled');
  const other = new MediaDownloads({ stream: transfers.stream }, root);
  t.after(() => other.close()); other.start();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(transfers.calls.length, 2, 'A second worker must not exceed the server limit or duplicate transfers');
  assert.equal(store.get('oli', third.id).state, 'queued');
  await waitUntil(async () => (await readFile(join(root, 'files', `${first.id}.part`))).length === 4 && (await readFile(join(root, 'files', `${second.id}.part`))).length === 4, 'Both partial files must be written before shutdown');
  await store.close();
  assert.deepEqual(transfers.aborted.sort(), [1, 2]);
  assert.equal(other.get('oli', first.id).state, 'queued');
  assert.equal(other.get('max', second.id).state, 'queued');
  other.retry('oli', first.id);
  await waitUntil(() => transfers.calls.length === 4, 'Both interrupted transfers must resume together');
  assert.deepEqual(transfers.calls.slice(2).sort((a, b) => a.id - b.id), [{ id: 1, range: 'bytes=4-' }, { id: 2, range: 'bytes=4-' }]);
  transfers.finish(1); transfers.finish(2);
  await waitFor(other, first.id, 'ready');
  await waitUntil(() => transfers.calls.length === 5, 'Queued work must start after resumed work');
  assert.equal(other.get('max', second.id).state, 'ready');
  transfers.finish(3); await waitFor(other, third.id, 'ready');
  assert.equal(transfers.maximum, 2);
});

test('one failed download does not interrupt another transfer or block the queue', async t => {
  const transfers = controlledTransfers();
  const { store } = await fixture(t, async (hash, file, request) => {
    if (file.id === 2) throw new MediaError('stream', 'Source unavailable.', 502);
    return transfers.stream(hash, file, request);
  });
  process.env.MEDIA_DOWNLOAD_CONCURRENCY = '2';
  const rows = [];
  for (let id = 1; id <= 3; id++) rows.push(await store.enqueue('oli', hash, { ...file, id }, intent));
  await waitFor(store, rows[1].id, 'error');
  await waitUntil(() => transfers.active.has(3), 'A failed transfer must free its slot');
  assert(transfers.active.has(1), 'The other transfer must continue');
  assert.deepEqual(transfers.aborted, []);
  transfers.finish(1); transfers.finish(3);
  await waitFor(store, rows[0].id, 'ready'); await waitFor(store, rows[2].id, 'ready');
});

test('concurrent downloads reserve aggregate disk space and release it when cancelled', async t => {
  const transfers = controlledTransfers();
  const { store, root } = await fixture(t, transfers.stream);
  const capacity = await statfs(root), size = Math.floor(capacity.bavail * capacity.bsize * 0.6);
  const first = await store.enqueue('oli', hash, { ...file, id: 1, size }, intent);
  await waitUntil(() => transfers.active.has(1), 'The first transfer must reserve its space');
  const second = await store.enqueue('oli', hash, { ...file, id: 2, size }, intent);
  assert.match((await waitFor(store, second.id, 'error')).error, /Espace disque insuffisant/);
  assert.deepEqual(transfers.calls.map(call => call.id), [1], 'Together these transfers exceed the available space');
  const small = await store.enqueue('oli', hash, { ...file, id: 3 }, intent);
  await waitUntil(() => transfers.active.has(3), 'A smaller transfer that fits must still start');
  transfers.finish(3); await waitFor(store, small.id, 'ready');
  await store.remove('oli', first.id);
  store.retry('oli', second.id);
  await waitUntil(() => transfers.active.has(2), 'Cancellation must release the space reservation');
  await store.remove('oli', second.id);
});

test('a growing file supports local ranges, waits at EOF, and finishes on the same connection after rename', async t => {
  const transfers = controlledTransfers();
  const { store } = await fixture(t, transfers.stream);
  const row = await store.enqueue('oli', hash, file, intent);
  await waitUntil(() => transfers.active.has(file.id), 'Transfer did not start');
  assert.throws(() => store.status('oli', row.id), /pas encore prêt/);
  await waitUntil(() => store.get('oli', row.id).downloadedBytes === 4, 'Partial bytes must be advertised');
  const status = store.status('oli', row.id);
  assert.equal(status.downloaded, false);
  assert.equal(status.downloadedBytes, 4);
  assert.equal(status.preloadTarget, 10);
  assert.throws(() => store.status('max', row.id), /disponible/);
  const local = (headers = {}, method = 'GET', signal) => store.stream(status.hash, file, new Request('http://dashboard.test/video', { headers, method, signal }));
  const head = await local({}, 'HEAD');
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal((await local({ Range: 'bytes=10-' })).status, 416);
  assert.equal(await (await local({ Range: 'bytes=1-2' })).text(), 'bc');
  const delayed = await local({ Range: 'bytes=7-' });
  const abort = new AbortController();
  const cancelled = (await local({ Range: 'bytes=4-' }, 'GET', abort.signal)).text();
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(transfers.aborted, []);
  const response = await local({ Range: 'bytes=1-' });
  assert.equal(response.headers.get('content-range'), 'bytes 1-9/10');
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'bcd');
  let ended = false;
  const reading = reader.read().then(result => { ended = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert(!ended, 'A temporary EOF must not end playback');
  store.savePlaybackState('oli', row.id, 'max', { playbackPositionSeconds: 12, durationSeconds: 180, subtitleOffsetSeconds: 0.5 });
  assert.equal(store.status('oli', row.id).playbackState, undefined);
  transfers.finish(file.id);
  await waitFor(store, row.id, 'ready');
  assert.equal(Buffer.from((await reading).value).toString(), 'efghij');
  assert.equal((await reader.read()).done, true);
  assert.equal(await delayed.text(), 'hij', 'Opening the body after rename must still work');
  assert.equal((await local({}, 'HEAD')).headers.get('etag'), head.headers.get('etag'));
  assert.equal(store.status('oli', row.id, 'max').playbackState.playbackPositionSeconds, 12);
  assert.equal(transfers.calls.length, 1);
});

test('seeking past a download uses validated ranges without changing the saved prefix or cancelling the writer', async t => {
  const transfers = controlledTransfers(), seeks = [];
  const { store, root } = await fixture(t, async (id, selected, request) => {
    if (!request.headers.has('range')) return transfers.stream(id, selected, request);
    assert.equal(id, hash);
    assert.equal(request.headers.get('cookie'), null);
    seeks.push(request.headers.get('range'));
    if (seeks.length === 1) return new Response('hij', { status: 206, headers: { 'Content-Range': 'bytes 7-9/10' } });
    if (seeks.length === 2) return complete();
    if (seeks.length === 3) return new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 0-2/10' } });
    if (seeks.length === 4) return new Response('h', { status: 206, headers: { 'Content-Range': 'bytes 7-9/10' } });
    const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('h')); }, cancel() { seeks.push('cancel'); } });
    return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 7-9/10' } });
  });
  const row = await store.enqueue('oli', hash, file, intent);
  await waitUntil(() => store.get('oli', row.id).downloadedBytes === 4, 'Missing partial download');
  const local = store.status('oli', row.id).hash;
  const tail = () => store.stream(local, file, new Request('http://dashboard/video', { headers: { Range: 'bytes=-3', Cookie: 'private' } }));
  assert.equal(await (await tail()).text(), 'hij');
  for (let i = 0; i < 3; i++) await assert.rejects((await tail()).text(), /indisponible/);
  const reader = (await tail()).body.getReader();
  await reader.read(); await reader.cancel();
  assert.deepEqual(seeks, [...Array(5).fill('bytes=7-9'), 'cancel']);
  assert.deepEqual(transfers.aborted, []);
  assert.equal(await readFile(join(root, 'files', row.id + '.part'), 'utf8'), 'abcd');
  assert.equal(store.get('oli', row.id).downloadedBytes, 4);
  const waiting = (await store.stream(local, file, new Request('http://dashboard/video', { headers: { Range: 'bytes=4-' } }))).text();
  await new Promise(resolve => setTimeout(resolve, 50));
  await store.remove('oli', row.id);
  await assert.rejects(waiting, /disponible/);
  assert.deepEqual(transfers.aborted, [file.id]);
});

test('a stalled seek returns to disk mid-range if the download finishes first', async t => {
  const transfers = controlledTransfers();
  let stopped = false;
  const { store } = await fixture(t, async (id, selected, request) => {
    if (!request.headers.has('range')) return transfers.stream(id, selected, request);
    assert.equal(request.headers.get('range'), 'bytes=6-9');
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from('gh'));
      request.signal.addEventListener('abort', () => { stopped = true; controller.error(request.signal.reason); }, { once: true });
    } });
    return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 6-9/10' } });
  });
  const row = await store.enqueue('oli', hash, file, intent);
  await waitUntil(() => store.get('oli', row.id).downloadedBytes > 0, 'Missing partial download');
  const request = new Request('http://dashboard/video', { headers: { Range: 'bytes=6-' }, signal: AbortSignal.timeout(5000) });
  const reader = (await store.stream(store.status('oli', row.id).hash, file, request)).body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'gh');
  const rest = reader.read();
  transfers.finish(file.id);
  await waitFor(store, row.id, 'ready');
  assert.equal(Buffer.from((await rest).value).toString(), 'ij');
  assert.equal((await reader.read()).done, true);
  assert(stopped);
});

test('FFmpeg can probe an MP4 with an unsaved tail index and apply light compression during a download', { skip: process.env.MEDIA_FFMPEG_TESTS !== '1' }, async t => {
  const execute = promisify(execFile);
  let writer, source, split;
  const ranges = [];
  const { store, root } = await fixture(t, async (_hash, _file, request) => {
    const range = request.headers.get('range');
    if (!range) return new Response(new ReadableStream({ start(controller) {
      writer = controller;
      controller.enqueue(source.subarray(0, split));
      request.signal.addEventListener('abort', () => controller.error(request.signal.reason), { once: true });
    } }));
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range);
    ranges.push(Number(from));
    return new Response(source.subarray(Number(from), Number(to) + 1), { status: 206, headers: { 'Content-Range': `bytes ${from}-${to}/${source.length}` } });
  });
  const path = join(root, 'tail.mp4');
  await execute(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-t', '6', '-c:v', 'libx264', '-threads', '1', '-g', '24', '-pix_fmt', 'yuv420p', path]);
  source = await readFile(path);
  split = Math.floor(source.length * 0.65);
  assert(source.indexOf('moov') > split);
  const selected = { ...file, path: 'tail.mp4', size: source.length };
  const row = await store.enqueue('oli', hash, selected, intent);
  await waitUntil(() => store.get('oli', row.id).downloadedBytes === split, 'First portion should be on disk');
  const local = store.status('oli', row.id).hash;
  const converter = new FFmpeg(store), signal = AbortSignal.timeout(20000);
  const probe = await converter.probe(local, selected, signal);
  assert.equal(probe.duration, 6);
  assert(ranges.some(offset => offset > split), 'ffprobe must fetch the missing tail');
  const inspection = inspectPlayback(probe);
  const option = lightCompression(probe, inspection, inspection.options.map(item => item.id));
  assert.equal(typeof option, 'object');
  const response = await converter.stream(local, selected, probe, option, new Request('http://localhost/converted', { signal }), 0);
  assert.equal(store.get('oli', row.id).state, 'downloading');
  writer.enqueue(source.subarray(split)); writer.close();
  const converted = Buffer.from(await response.arrayBuffer());
  assert.equal(converted.toString('ascii', 4, 8), 'ftyp');
  await waitFor(store, row.id, 'ready');
  assert.deepEqual(await readFile(join(root, 'files', row.id)), source);
});

test('downloads are durable, account-scoped, deduplicated and seekable without TorrServer', async t => {
  let calls = 0;
  const { store, root } = await fixture(t, async () => { calls++; return complete(); });
  const row = await store.enqueue('oli', hash, file, intent);
  await waitFor(store, row.id, 'ready');
  assert.equal((await store.enqueue('oli', hash, file, intent)).id, row.id);
  assert.equal(calls, 1);
  assert.deepEqual(store.list('max'), []);
  assert.throws(() => store.get('max', row.id), /disponible/);
  assert.equal(JSON.stringify(store.list('oli')).includes(hash), false);
  assert.deepEqual(await readdir(join(root, 'files')), [row.id], 'untrusted torrent paths never become filesystem paths');
  await store.close();
  const restored = new MediaDownloads({ stream() { assert.fail('ready playback must never reach TorrServer'); } }, root);
  t.after(() => restored.close());
  const status = restored.status('oli', row.id);
  assert.equal(status.downloaded, true);
  const local = async (headers = {}, method = 'GET') => restored.stream(status.hash, file, new Request('http://dashboard.test/video', { headers, method }));
  assert.equal(await (await local()).text(), 'abcdefghij');
  let response = await local({ Range: 'bytes=2-5' });
  assert.equal(response.status, 206); assert.equal(response.headers.get('content-range'), 'bytes 2-5/10'); assert.equal(await response.text(), 'cdef');
  response = await local({ Range: 'bytes=-3' }); assert.equal(await response.text(), 'hij');
  response = await local({ Range: 'bytes=8-999' }); assert.equal(await response.text(), 'ij');
  for (const Range of ['bytes=20-', 'bytes=5-2', 'bytes=-0', 'bytes=0-1,3-4', 'garbage', 'bytes=999999999999999999999-']) {
    response = await local({ Range }); assert.equal(response.status, 416); assert.equal(response.headers.get('content-range'), 'bytes */10'); assert.equal(await response.text(), '');
  }
  response = await local({ Range: 'bytes=3-5', 'If-Range': '"stale"' }); assert.equal(response.status, 200); assert.equal(await response.text(), 'abcdefghij');
  response = await local({ Range: 'bytes=2-5' }, 'HEAD'); assert.equal(response.status, 206); assert.equal(response.headers.get('content-length'), '4'); assert.equal(await response.text(), '');
  await restored.remove('oli', row.id);
  assert.deepEqual(restored.list('oli'), []); assert.deepEqual(await readdir(join(root, 'files')), []);
  await assert.rejects(() => local(), /disponible/);
});

test('movie and episode watch positions and subtitle timing survive restart, stay profile-scoped, and clear on deletion', async t => {
  const { store, root } = await fixture(t, complete);
  const movie = await store.enqueue('oli', hash, { ...file, id: 3, path: 'Movie.mp4' }, downloadIntent({ query: 'Movie' }, 'Movie.mp4'));
  const episode = await store.enqueue('oli', hash, file, intent);
  await waitFor(store, movie.id, 'ready'); await waitFor(store, episode.id, 'ready');
  store.savePlaybackState('oli', movie.id, 'oli', { playbackPositionSeconds: 1300.25, durationSeconds: 7200 });
  store.savePlaybackState('oli', episode.id, 'oli', { playbackPositionSeconds: 600, durationSeconds: 2400 });
  store.savePlaybackState('oli', movie.id, 'oli', { subtitleOffsetSeconds: -1.5 });
  store.savePlaybackState('oli', movie.id, 'max', { playbackPositionSeconds: 250, durationSeconds: 7200, subtitleOffsetSeconds: 2 });
  assert.throws(() => store.savePlaybackState('max', movie.id, 'max', { subtitleOffsetSeconds: 0 }), /disponible/);
  await store.close();
  const restored = new MediaDownloads({ stream() { assert.fail('resume must use local bytes'); } }, root);
  t.after(() => restored.close());
  const state = restored.status('oli', movie.id).playbackState;
  assert.equal(state.playbackPositionSeconds, 1300.25); assert.equal(state.subtitleOffsetSeconds, -1.5);
  assert.equal(restored.list('oli').find(row => row.id === episode.id).playbackState.playbackPositionSeconds, 600);
  assert.equal(restored.status('oli', movie.id, 'max').playbackState.subtitleOffsetSeconds, 2);
  restored.savePlaybackState('oli', movie.id, 'oli', { playbackPositionSeconds: 1400, durationSeconds: 7200 });
  assert.equal(restored.playbackState('oli', movie.id).subtitleOffsetSeconds, -1.5, 'Progress saves retain timing');
  restored.savePlaybackState('oli', movie.id, 'oli', { subtitleOffsetSeconds: 0 });
  assert.equal(restored.playbackState('oli', movie.id).playbackPositionSeconds, 1400, 'Resetting timing retains progress');
  restored.savePlaybackState('oli', episode.id, 'oli', { playbackPositionSeconds: 2400, durationSeconds: 2400 });
  assert.equal(restored.playbackState('oli', episode.id).completed, true);
  restored.savePlaybackState('oli', episode.id, 'oli', { playbackPositionSeconds: 1, durationSeconds: 2400 });
  assert.equal(restored.playbackState('oli', episode.id).completed, false, 'Watching again clears completion');
  for (const value of [{}, { subtitleOffsetSeconds: null }, { subtitleOffsetSeconds: '1' }, { subtitleOffsetSeconds: 601 }, { subtitleOffsetSeconds: Infinity }, { playbackPositionSeconds: -1, durationSeconds: 7200 }, { playbackPositionSeconds: 7201, durationSeconds: 7200 }, { playbackPositionSeconds: 12 }, { playbackPositionSeconds: 12, durationSeconds: 0 }]) assert.throws(() => restored.savePlaybackState('oli', movie.id, 'oli', value));
  await restored.remove('oli', movie.id);
  const db = new DatabaseSync(join(root, 'downloads.sqlite'));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM download_playback WHERE download_id = ?').get(movie.id).count, 0);
  db.close();
});

test('truncated transfers stay unplayable and retry resumes from actual bytes on disk', async t => {
  const ranges = [];
  const { store, root } = await fixture(t, async (_hash, _file, request) => {
    const range = request.headers.get('range'); ranges.push(range);
    return range ? new Response('efghij', { status: 206, headers: { 'Content-Range': 'bytes 4-9/10' } }) : new Response('abcd');
  });
  const row = await store.enqueue('oli', hash, file, intent);
  await waitFor(store, row.id, 'error');
  assert.throws(() => store.status('oli', row.id), /pas encore prêt/);
  assert.equal((await readFile(join(root, 'files', `${row.id}.part`))).toString(), 'abcd');
  store.retry('oli', row.id); await waitFor(store, row.id, 'ready');
  assert.deepEqual(ranges, [null, 'bytes=4-']);
  assert.equal((await readFile(join(root, 'files', row.id))).toString(), 'abcdefghij');
});

test('a disconnected HTTP body automatically resumes from the bytes written to disk', async t => {
  const ranges = [];
  const server = createServer((request, response) => {
    ranges.push(request.headers.range ?? null);
    if (ranges.length === 1) {
      response.writeHead(200, { 'Content-Length': '10', 'Content-Type': 'video/mp4' });
      response.write('abcd');
      setTimeout(() => response.destroy(), 30);
    } else {
      response.writeHead(206, { 'Content-Length': '6', 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 4-9/10' });
      response.end('efghij');
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  process.env.TORRSERVER_BASE_URL = 'http://torrserver.test';
  const torrents = new TorrServer((_url, init) => fetch(`http://127.0.0.1:${server.address().port}/stream`, init));
  const { store, root } = await fixture(t, torrents.stream.bind(torrents), 3);
  const row = await store.enqueue('oli', hash, file, intent);
  await waitFor(store, row.id, 'ready');
  assert.deepEqual(ranges, [null, 'bytes=4-']);
  assert.equal((await readFile(join(root, 'files', row.id))).toString(), 'abcdefghij');
  assert.equal(store.list('oli')[0].error, '');
});

test('truncated responses get bounded automatic retries and retain their partial bytes', async t => {
  const ranges = [];
  const { store, root } = await fixture(t, async (_hash, _file, request) => {
    ranges.push(request.headers.get('range'));
    return ranges.length === 1 ? new Response('abcd') : new Response('', { status: 206, headers: { 'Content-Range': 'bytes 4-9/10' } });
  }, 3);
  const row = await store.enqueue('oli', hash, file, intent);
  const failed = await waitFor(store, row.id, 'error');
  assert.deepEqual(ranges, [null, 'bytes=4-', 'bytes=4-', 'bytes=4-']);
  assert.equal(failed.downloadedBytes, 4);
  assert.match(failed.error, /TorrServer a fermé la connexion/);
  assert.doesNotMatch(failed.error, /disque/);
  assert.equal((await readFile(join(root, 'files', `${row.id}.part`))).toString(), 'abcd');
});

test('deleting during an automatic retry delay aborts the wait and removes partial bytes', async t => {
  let calls = 0;
  const { store, root } = await fixture(t, async () => { calls++; return new Response('abcd'); }, 3, 60_000);
  const row = await store.enqueue('oli', hash, file, intent);
  for (let i = 0; i < 100 && !store.get('oli', row.id).error.includes('Reprise automatique'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(store.get('oli', row.id).error, /Reprise automatique 1\/3/);
  await store.remove('oli', row.id);
  assert.equal(calls, 1);
  assert.deepEqual(store.list('oli'), []);
  assert.deepEqual(await readdir(join(root, 'files')), []);
});

test('disk write failures are distinct from network errors and are never retried', async t => {
  let calls = 0;
  const { store, root } = await fixture(t, async () => { calls++; return complete(); }, 3);
  const probe = await open(join(root, 'probe'), 'w');
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  t.mock.method(prototype, 'write', async () => { throw Object.assign(new Error('private disk path'), { code: 'ENOSPC' }); });
  const row = await store.enqueue('oli', hash, file, intent);
  const failed = await waitFor(store, row.id, 'error');
  assert.match(failed.error, /Espace disque ou quota insuffisant/);
  assert.doesNotMatch(failed.error, /private disk path|TorrServer/);
  assert.equal(calls, 1);
});

test('permanent source errors do not trigger automatic retries', async t => {
  let calls = 0;
  const { store } = await fixture(t, async () => { calls++; throw new MediaError('stream', 'TorrServer returned HTTP 401.', 502); }, 3);
  const row = await store.enqueue('oli', hash, file, intent);
  assert.match((await waitFor(store, row.id, 'error')).error, /401/);
  assert.equal(calls, 1);
});

test('an upstream ignoring resume ranges restarts safely and invalid ranges never commit a ready file', async t => {
  let count = 0;
  const { store, root } = await fixture(t, async () => {
    count++;
    if (count === 1) return new Response('abcd');
    if (count === 2) return new Response('incorrect', { status: 206, headers: { 'Content-Range': 'bytes 0-8/10' } });
    return complete();
  });
  const row = await store.enqueue('oli', hash, file, intent); await waitFor(store, row.id, 'error');
  store.retry('oli', row.id); await waitFor(store, row.id, 'error');
  assert.equal((await readFile(join(root, 'files', `${row.id}.part`))).toString(), 'abcd');
  store.retry('oli', row.id); await waitFor(store, row.id, 'ready');
  assert.equal((await readFile(join(root, 'files', row.id))).toString(), 'abcdefghij');
});

test('active deletion cancels the transfer and removes partial bytes; another worker respects the lease', async t => {
  let calls = 0, cancelled = false;
  const { store, root } = await fixture(t, async (_hash, _file, request) => {
    calls++;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('abc'));
        request.signal.addEventListener('abort', () => { cancelled = true; controller.error(new Error('abort')); }, { once: true });
      },
    }));
  });
  const first = await store.enqueue('oli', hash, file, intent);
  await waitFor(store, first.id, 'downloading');
  for (let i = 0; i < 100 && !calls; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const secondWorker = new MediaDownloads({ stream() { assert.fail('another worker already holds a download lease'); } }, root);
  secondWorker.start();
  await new Promise(resolve => setTimeout(resolve, 30));
  await secondWorker.close();
  await store.remove('oli', first.id);
  assert.equal(cancelled, true); assert.deepEqual(store.list('oli'), []); assert.deepEqual(await readdir(join(root, 'files')), []);
});

test('expired worker leases and rename-before-crash recovery preserve completed downloads', async t => {
  let calls = 0;
  const { store, root } = await fixture(t, async () => { calls++; return complete(); });
  const row = await store.enqueue('oli', hash, file, intent); await waitFor(store, row.id, 'ready'); await store.close();
  const db = new DatabaseSync(join(root, 'downloads.sqlite'));
  db.prepare("UPDATE downloads SET state = 'downloading', lease = 1, token = 'dead-worker' WHERE id = ?").run(row.id); db.close();
  const recovered = new MediaDownloads({ stream() { assert.fail('the complete local file already exists'); } }, root);
  t.after(() => recovered.close()); recovered.start();
  await waitFor(recovered, row.id, 'ready'); assert.equal(calls, 1);
});

test('invalid files and mismatched catalogue metadata cannot enter the queue', async t => {
  const { store } = await fixture(t, complete);
  for (const changes of [{ kind: 'subtitle' }, { size: null }, { size: 0 }, { size: -1 }]) await assert.rejects(() => store.enqueue('oli', hash, { ...file, ...changes }, intent));
  assert.throws(() => downloadIntent({ media: { id: 1, kind: 'movie' }, context: { tmdbId: 2, kind: 'movie' } }, 'film'), /correspondent/);
  assert.throws(() => store.get('oli', '../../secret'));
  const fromPack = downloadIntent({ query: 'Show S01', media: intent.media, context: { kind: 'tv', tmdbId: 55, season: 1 } }, 'Show_S02E03.mp4');
  assert.equal(fromPack.context.season, 2); assert.equal(fromPack.context.episode, 3); assert.equal(fromPack.label, 'Show S02E03');
});

test('disk capacity is checked before starting the transfer and the failure remains manageable', async t => {
  const { store } = await fixture(t, () => { assert.fail('insufficient space must prevent torrent reading'); });
  const row = await store.enqueue('oli', hash, { ...file, size: Number.MAX_SAFE_INTEGER }, intent);
  const failed = await waitFor(store, row.id, 'error'); assert.match(failed.error, /Espace disque insuffisant/);
  await store.remove('oli', row.id); assert.deepEqual(store.list('oli'), []);
});

test('real FFmpeg probes and remuxes downloaded MKV bytes without torrent access', { skip: process.env.MEDIA_FFMPEG_TESTS !== '1' }, async t => {
  const execute = promisify(execFile);
  const { store, root } = await fixture(t, async () => new Response(await readFile(join(root, 'fixture.mkv'))));
  await execute(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=12', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', join(root, 'fixture.mkv')]);
  const source = await readFile(join(root, 'fixture.mkv'));
  const localFile = { ...file, path: 'fixture.mkv', size: source.length };
  const row = await store.enqueue('oli', hash, localFile, intent); await waitFor(store, row.id, 'ready');
  const converter = new FFmpeg(store), signal = AbortSignal.timeout(15000);
  const local = store.status('oli', row.id).hash;
  const probe = await converter.probe(local, localFile, signal);
  const inspection = inspectPlayback(probe);
  const option = choosePlayback(inspection, inspection.options.filter(option => option.container === 'mp4').map(option => option.id));
  assert.equal(option.mode, 'remux'); assert.equal(option.video, 'copy');
  const response = await converter.stream(local, localFile, probe, option, new Request('http://localhost/converted', { signal }), 0);
  const converted = Buffer.from(await response.arrayBuffer());
  assert(converted.length > 1000); assert.equal(converted.toString('ascii', 4, 8), 'ftyp');
});

test('authenticated API queues a selected file, persists its source, then plays locally after a new session', async t => {
  Object.assign(process.env, { MEDIA_TRUSTED_NETWORK: 'true', MEDIA_ALLOWED_ORIGINS: 'http://downloads.test', MEDIA_SESSION_SECRET: 'download-test-secret-with-at-least-32-characters', TORRSERVER_BASE_URL: 'http://torrserver.test' });
  const persisted = [];
  const status = { hash, title: 'Show', stat: 3, file_stats: [{ id: file.id, path: file.path, length: file.size }] };
  const upstream = async (_url, init) => { const body = JSON.parse(init.body); if (body.action === 'add') persisted.push(body.save_to_db); return Response.json(status); };
  const { store } = await fixture(t, complete);
  let account = accountSession;
  const api = createMediaApi(upstream, { probe() { throw new Error('unused'); }, stream() { throw new Error('unused'); } }, async () => account, store);
  let cookie = (await api(new Request('http://downloads.test/api/media/status'))).headers.get('set-cookie').split(';')[0];
  const call = (path, body, extra = {}) => api(new Request(`http://downloads.test/api/media/${path}`, { ...extra, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { Cookie: cookie, Origin: 'http://downloads.test', ...(body ? { 'X-Media-Request': '1', 'Content-Type': 'application/json' } : {}), ...extra.headers } }));
  let response = await call('downloads', { id: 'unknown' }); assert.equal(response.status, 410);
  const torrent = await (await call('playback', { magnet: `magnet:?xt=urn:btih:${hash}` })).json();
  const selected = await (await call('select', { id: torrent.id, fileId: file.id })).json();
  response = await call('downloads', { id: selected.id, intent }); assert.equal(response.status, 202);
  const row = (await response.json()).download;
  await waitFor(store, row.id, 'ready'); assert.deepEqual(persisted, [false, true]);
  cookie = (await api(new Request('http://downloads.test/api/media/status'))).headers.get('set-cookie').split(';')[0];
  const local = await (await call('downloads/playback', { downloadId: row.id })).json();
  assert.equal(local.downloaded, true); assert.equal(local.hash, undefined);
  assert.equal(local.downloadId, row.id);
  response = await call('downloads/progress', { downloadId: row.id, playbackPositionSeconds: 321.5, durationSeconds: 2400, subtitleOffsetSeconds: 1.5 });
  assert.equal(response.status, 200);
  const reopened = await (await call('downloads/playback', { downloadId: row.id })).json();
  assert.notEqual(reopened.id, local.id);
  assert.equal(reopened.playbackState.playbackPositionSeconds, 321.5);
  assert.equal(reopened.playbackState.subtitleOffsetSeconds, 1.5);
  assert.equal((await (await call('downloads')).json()).downloads[0].playbackState.playbackPositionSeconds, 321.5);
  response = await call('downloads/playback', { downloadId: row.id }, { headers: { 'X-Media-Profile': 'max' } });
  assert.equal((await response.json()).playbackState, undefined);
  response = await call(`stream/${local.id}`, undefined, { headers: { Range: 'bytes=1-3' } }); assert.equal(response.status, 206); assert.equal(await response.text(), 'bcd');
  account = { ...accountSession, user: { ...accountSession.user, username: 'max' } };
  assert.deepEqual((await (await call('downloads')).json()).downloads, []);
  assert.equal((await call('downloads/remove', { downloadId: row.id })).status, 404);
  assert.equal((await call('downloads/progress', { downloadId: row.id, subtitleOffsetSeconds: 0 })).status, 404);
  account = accountSession;
  assert.equal((await call('downloads/remove', { downloadId: row.id })).status, 200);
  assert.equal((await call(`stream/${local.id}`)).status, 404);
});
