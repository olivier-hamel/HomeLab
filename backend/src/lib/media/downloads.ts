import { randomUUID } from "node:crypto";
import { mkdirSync, createReadStream } from "node:fs";
import { open, rename, rm, stat, statfs, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { envNumber, hash, integer, kind, MediaError, query, record, string } from "./core.ts";
import { TorrServer, type TorrentFile } from "./torrserver.ts";

export type DownloadIntent = {
  query: string; label?: string; runtimeMinutes?: number;
  context?: { kind: "movie" | "tv"; tmdbId: number; imdbId?: string; tvdbId?: number; season?: number; episode?: number };
  media?: { id: number; kind: "movie" | "tv"; title: string; year: string; poster: string | null };
  movie?: { id: number; title: string; year: string; poster: string | null };
};
export type DownloadPlaybackState = { playbackPositionSeconds: number; durationSeconds: number; subtitleOffsetSeconds: number; completed: boolean; updatedAt: string };
export type MediaDownload = { id: string; title: string; file: TorrentFile; intent: DownloadIntent; state: "queued" | "downloading" | "ready" | "error" | "deleting"; downloadedBytes: number; totalBytes: number; error: string; createdAt: string; updatedAt: string; playbackState?: DownloadPlaybackState };
type Stored = MediaDownload & { username: string; hash: string; token: string; lease: number; reserved?: boolean };
function identifier(value: string) {
  if (!/^[0-9a-f-]{36}$/.test(value)) throw new MediaError("input", "Téléchargement invalide.", 400);
  return value;
}
export function downloadIntent(value: unknown, fallback: string): DownloadIntent {
  const input = record(value), media = record(input.media ?? input.movie), context = record(input.context ?? input.target);
  const result: DownloadIntent = { query: input.query ? query(input.query) : string(fallback, 250), label: string(input.label || fallback, 300) };
  if (typeof input.runtimeMinutes === "number" && Number.isInteger(input.runtimeMinutes) && input.runtimeMinutes > 0 && input.runtimeMinutes <= 10080) result.runtimeMinutes = input.runtimeMinutes;
  if (media.id && context.tmdbId) {
    const mediaKind = kind(media.kind ?? "movie"), id = integer(media.id, 1, 100_000_000);
    if (kind(context.kind) !== mediaKind || integer(context.tmdbId, 1, 100_000_000) !== id) throw new MediaError("input", "Les informations du titre ne correspondent pas.", 400);
    const poster = string(media.poster, 500);
    result.media = { id, kind: mediaKind, title: string(media.title, 300), year: string(media.year, 4), poster: /^https:\/\/image\.tmdb\.org\/t\/p\/[a-zA-Z0-9._/-]+$/.test(poster) ? poster : null };
    result.context = { kind: mediaKind, tmdbId: id,
      ...(/^tt\d{1,10}$/.test(string(context.imdbId)) ? { imdbId: string(context.imdbId) } : {}),
      ...(context.tvdbId ? { tvdbId: integer(context.tvdbId, 1, 100_000_000) } : {}),
      ...(mediaKind === "tv" && context.season !== undefined ? { season: integer(context.season, 0, 1000) } : {}),
      ...(mediaKind === "tv" && context.episode !== undefined ? { episode: integer(context.episode, 1, 10000) } : {}) };
    // A manually selected episode from a season pack must remain discoverable
    // by its exact episode, even when the original search targeted the season.
    if (mediaKind === "tv") {
      const episode = /\bS(\d{1,3})E(\d{1,4})\b/i.exec(fallback.replaceAll("_", ".")) ?? /\b(\d{1,3})x(\d{1,4})\b/i.exec(fallback);
      if (episode && Number(episode[2]) > 0) {
        result.context.season = Number(episode[1]); result.context.episode = Number(episode[2]);
        result.label = `${result.media.title} S${episode[1].padStart(2, "0")}E${episode[2].padStart(2, "0")}`;
      }
    }
    if (mediaKind === "movie") result.movie = result.media;
  }
  return result;
}
function publicDownload(row: Stored): MediaDownload {
  const { id, title, file, intent, state, downloadedBytes, totalBytes, error, createdAt, updatedAt } = row;
  return { id, title, file, intent, state, downloadedBytes, totalBytes, error, createdAt, updatedAt };
}
function downloadFailure(error: unknown): MediaError {
  if (error instanceof MediaError) return error;
  const code = record(error).code;
  if (code === "ENOSPC" || code === "EDQUOT") return new MediaError("storage", "Espace disque ou quota insuffisant dans le volume des téléchargements. Libère de l’espace puis réessaie.", 507);
  if (["EACCES", "EPERM", "EROFS"].includes(String(code))) return new MediaError("storage", "Impossible d’écrire dans le volume des téléchargements. Vérifie ses permissions.", 507);
  return new MediaError("storage", "Impossible d’enregistrer le fichier dans le volume des téléchargements. Vérifie les journaux du backend.", 500);
}

// Only metadata enters SQLite. Video bytes are streamed to a private durable volume.
// A database lease prevents separate Next.js workers from writing the same file.
export class MediaDownloads {
  private db?: DatabaseSync;
  private timer?: ReturnType<typeof setInterval>;
  private running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private pumping?: Promise<void>;
  private stopping = false;
  private torrents: Pick<TorrServer, "stream">;
  private root: string;
  constructor(torrents: Pick<TorrServer, "stream"> = new TorrServer(), root = process.env.MEDIA_DOWNLOAD_STORAGE_PATH || join(process.cwd(), ".local-data", "media-downloads")) {
    this.torrents = torrents; this.root = root;
  }
  private storage() {
    if (!this.db) {
      mkdirSync(/* turbopackIgnore: true */ join(this.root, "files"), { recursive: true, mode: 0o700 });
      this.db = new DatabaseSync(join(this.root, "downloads.sqlite"));
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS downloads (id TEXT PRIMARY KEY, username TEXT NOT NULL, hash TEXT NOT NULL, file_id INTEGER NOT NULL, state TEXT NOT NULL, lease INTEGER NOT NULL DEFAULT 0, token TEXT NOT NULL DEFAULT '', snapshot TEXT NOT NULL, UNIQUE(username, hash, file_id))");
      this.db.exec("PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS download_playback (download_id TEXT NOT NULL REFERENCES downloads(id) ON DELETE CASCADE, profile TEXT NOT NULL, position REAL NOT NULL DEFAULT 0, duration REAL NOT NULL DEFAULT 0, subtitle_offset REAL NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY(download_id, profile))");
    }
    return this.db;
  }
  private path(id: string, partial = false) { return join(this.root, "files", `${identifier(id)}${partial ? ".part" : ""}`); }
  private read(id: string): Stored | undefined {
    const row = this.storage().prepare("SELECT snapshot, state, lease, token FROM downloads WHERE id = ?").get(identifier(id));
    return row ? { ...JSON.parse(String(row.snapshot)), state: row.state, lease: Number(row.lease), token: String(row.token) } as Stored : undefined;
  }
  get(username: string, id: string): Stored {
    const row = this.read(id);
    if (!row || row.username !== username || row.state === "deleting") throw new MediaError("not_found", "Ce téléchargement n’est plus disponible.", 404);
    return row;
  }
  private playable(username: string, id: string) {
    const row = this.get(username, id);
    if (row.state !== "ready" && !(row.state === "downloading" && row.downloadedBytes > 0)) throw new MediaError("pending", "Ce téléchargement n’est pas encore prêt.", 409);
    return row;
  }
  list(username: string, profile = username): MediaDownload[] {
    return this.storage().prepare("SELECT id FROM downloads WHERE username = ? AND state != 'deleting' ORDER BY rowid DESC").all(username).map(row => ({ ...publicDownload(this.get(username, String(row.id))), playbackState: this.playbackState(username, String(row.id), profile) }));
  }
  playbackState(username: string, id: string, profile = username): DownloadPlaybackState | undefined {
    this.get(username, id);
    const row = this.storage().prepare("SELECT * FROM download_playback WHERE download_id = ? AND profile = ?").get(id, profile);
    return row ? { playbackPositionSeconds: Number(row.position), durationSeconds: Number(row.duration), subtitleOffsetSeconds: Number(row.subtitle_offset), completed: !!row.completed, updatedAt: String(row.updated_at) } : undefined;
  }
  savePlaybackState(username: string, id: string, profile: string, value: unknown) {
    this.playable(username, id);
    const input = record(value), columns: string[] = [], values: (string | number)[] = [];
    if (input.playbackPositionSeconds !== undefined || input.durationSeconds !== undefined) {
      const position = input.playbackPositionSeconds, duration = input.durationSeconds;
      if (typeof position !== "number" || typeof duration !== "number" || !Number.isFinite(position) || !Number.isFinite(duration) || position < 0 || duration <= 0 || duration > 604800 || position > duration) throw new MediaError("input", "Playback progress is outside the video duration.", 400);
      columns.push("position", "duration", "completed"); values.push(position, duration, position / duration >= 0.95 ? 1 : 0);
    }
    if (input.subtitleOffsetSeconds !== undefined) {
      const offset = input.subtitleOffsetSeconds;
      if (typeof offset !== "number" || !Number.isFinite(offset) || Math.abs(offset) > 600) throw new MediaError("input", "Subtitle timing must be within ten minutes.", 400);
      columns.push("subtitle_offset"); values.push(offset);
    }
    if (!columns.length) throw new MediaError("input", "Provide playback progress or subtitle timing.", 400);
    columns.push("updated_at"); values.push(new Date().toISOString());
    // Update only supplied fields so progress and caption adjustments cannot overwrite each other.
    this.storage().prepare(`INSERT INTO download_playback (download_id, profile, ${columns.join(", ")}) VALUES (?, ?, ${columns.map(() => "?").join(", ")}) ON CONFLICT(download_id, profile) DO UPDATE SET ${columns.map(column => `${column} = excluded.${column}`).join(", ")}`).run(id, profile, ...values);
    return this.playbackState(username, id, profile)!;
  }
  start() {
    if (this.timer) return;
    this.stopping = false;
    this.storage();
    this.timer = setInterval(() => { void this.pump().catch(() => {}); }, 5000);
    this.timer.unref();
    void this.pump().catch(() => {});
  }
  async enqueue(username: string, torrentHash: string, file: TorrentFile, intent: DownloadIntent) {
    if (file.kind !== "video" || !Number.isSafeInteger(file.size) || !file.size || file.size < 0) throw new MediaError("input", "Choisis une vidéo dont la taille est connue.", 400);
    const db = this.storage();
    const existing = db.prepare("SELECT id FROM downloads WHERE username = ? AND hash = ? AND file_id = ?").get(username, hash(torrentHash), file.id);
    if (existing) {
      const found = this.read(String(existing.id))!;
      if (found.state === "deleting") throw new MediaError("busy", "La suppression de ce fichier est en cours.", 409);
      return publicDownload(found);
    }
    if (db.prepare("SELECT id FROM downloads WHERE username = ? AND state IN ('queued', 'downloading') LIMIT 20").all(username).length >= 20) throw new MediaError("busy", "La file contient déjà 20 téléchargements. Patiente ou supprime une entrée.", 429);
    const now = new Date().toISOString();
    const row: Stored = { id: randomUUID(), username, hash: hash(torrentHash), title: intent.label || file.path, file, intent, state: "queued", downloadedBytes: 0, totalBytes: file.size, error: "", createdAt: now, updatedAt: now, token: "", lease: 0 };
    const inserted = db.prepare("INSERT OR IGNORE INTO downloads (id, username, hash, file_id, state, snapshot) VALUES (?, ?, ?, ?, ?, ?)").run(row.id, username, row.hash, file.id, row.state, JSON.stringify(row));
    if (!inserted.changes) {
      const duplicate = db.prepare("SELECT id FROM downloads WHERE username = ? AND hash = ? AND file_id = ?").get(username, row.hash, file.id);
      return publicDownload(this.get(username, String(duplicate!.id)));
    }
    this.start();
    void this.pump().catch(() => {});
    return publicDownload(row);
  }
  retry(username: string, id: string) {
    const row = this.get(username, id);
    if (row.state === "error") {
      row.error = ""; row.state = "queued";
      this.storage().prepare("UPDATE downloads SET state = 'queued', snapshot = ?, lease = 0, token = '' WHERE id = ? AND state = 'error'").run(JSON.stringify(row), id);
    }
    this.start(); void this.pump().catch(() => {});
    return publicDownload(this.get(username, id));
  }
  async remove(username: string, id: string) {
    const row = this.get(username, id);
    this.storage().prepare("UPDATE downloads SET state = 'deleting' WHERE id = ? AND username = ?").run(id, username);
    const running = this.running.get(id);
    if (running) { running.controller.abort(); await running.done; }
    else if (row.lease <= Date.now()) await this.erase(id);
    this.start(); void this.pump().catch(() => {});
  }
  private async erase(id: string) {
    await Promise.all([rm(this.path(id), { force: true }), rm(this.path(id, true), { force: true })]);
    this.storage().prepare("DELETE FROM downloads WHERE id = ? AND state = 'deleting'").run(id);
  }
  private pump(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (!this.pumping) this.pumping = this.fillSlots().finally(() => { this.pumping = undefined; });
    return this.pumping;
  }
  private async fillSlots() {
    const db = this.storage();
    // Reap interrupted deletions once a previous worker's lease has expired.
    for (const row of db.prepare("SELECT id FROM downloads WHERE state = 'deleting' AND lease < ?").all(Date.now())) await this.erase(String(row.id));
    const concurrency = envNumber("MEDIA_DOWNLOAD_CONCURRENCY", 3, 1, 10);
    while (!this.stopping && this.running.size < concurrency) {
      const token = randomUUID(), now = Date.now();
      db.exec("BEGIN IMMEDIATE");
      let id: string | undefined;
      try {
        // Share the limit across backend workers, including transfers being cancelled.
        const active = db.prepare("SELECT COUNT(*) AS count FROM downloads WHERE state IN ('downloading', 'deleting') AND lease >= ?").get(now)!;
        if (Number(active.count) < concurrency) {
          const candidate = db.prepare("SELECT id FROM downloads WHERE state = 'queued' OR (state = 'downloading' AND lease < ?) ORDER BY rowid LIMIT 1").get(now);
          if (candidate && !this.running.has(String(candidate.id))) {
            id = String(candidate.id);
            db.prepare("UPDATE downloads SET state = 'downloading', token = ?, lease = ? WHERE id = ?").run(token, now + 60_000, id);
          }
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      if (!id) return;
      const downloadId = id, controller = new AbortController();
      const done = this.download(this.read(downloadId)!, token, controller).finally(() => {
        this.running.delete(downloadId);
        if (!this.stopping) void this.pump().catch(() => {});
      });
      this.running.set(downloadId, { controller, done });
      // A cleanup failure must not create an unhandled rejection or strand other slots.
      void done.catch(() => {});
    }
  }
  private async download(row: Stored, token: string, controller: AbortController) {
    const signal = controller.signal;
    const update = () => {
      row.updatedAt = new Date().toISOString();
      if (row.state !== "downloading") row.reserved = false;
      return this.storage().prepare("UPDATE downloads SET state = ?, snapshot = ?, lease = ? WHERE id = ? AND token = ? AND state = 'downloading'").run(row.state, JSON.stringify(row), row.state === "downloading" ? Date.now() + 60_000 : 0, row.id, token).changes;
    };
    const heartbeat = setInterval(() => { if (!update()) controller.abort(); }, 1000);
    heartbeat.unref();
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      // A rename may have completed just before a worker died. Recover that file.
      const completed = await stat(this.path(row.id)).catch(() => null);
      if (completed?.size === row.totalBytes) { row.downloadedBytes = row.totalBytes; row.state = "ready"; update(); return; }
      handle = await open(this.path(row.id, true), "a+", 0o600);
      const retries = envNumber("MEDIA_DOWNLOAD_RETRIES", 3, 0, 10);
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        try { await this.transfer(row, handle, signal); break; }
        catch (error) {
          signal.throwIfAborted();
          const failure = downloadFailure(error);
          if (attempt >= retries || !["stream_unavailable", "stream_timeout", "stream_interrupted"].includes(failure.code)) throw error;
          row.error = `${failure.message} Reprise automatique ${attempt + 1}/${retries}…`;
          if (!update()) { controller.abort(); signal.throwIfAborted(); }
          await delay(envNumber("MEDIA_DOWNLOAD_RETRY_DELAY_MS", 10_000, 0, 60_000), undefined, { signal });
          row.error = "";
        }
      }
      await handle.sync(); await handle.close(); handle = undefined;
      signal.throwIfAborted();
      if (this.read(row.id)?.state !== "downloading" || this.read(row.id)?.token !== token) return;
      await rename(this.path(row.id, true), this.path(row.id));
      row.state = "ready"; row.error = ""; update();
    } catch (error) {
      const failure = downloadFailure(error);
      row.state = this.stopping ? "queued" : "error";
      row.error = this.stopping ? "" : failure.message;
      const systemCode = record(error).code;
      if (!signal.aborted) console.warn("media.download.failed", { id: row.id, code: failure.code, ...(typeof systemCode === "string" && /^E[A-Z0-9_]{1,39}$/.test(systemCode) ? { systemCode } : {}), downloadedBytes: row.downloadedBytes, totalBytes: row.totalBytes });
      update();
    } finally {
      clearInterval(heartbeat);
      await handle?.close();
      if (this.read(row.id)?.state === "deleting") await this.erase(row.id);
    }
  }
  private async transfer(row: Stored, handle: FileHandle, signal: AbortSignal) {
    row.downloadedBytes = (await handle.stat()).size;
    if (row.downloadedBytes > row.totalBytes) { await handle.truncate(0); row.downloadedBytes = 0; }
    if (row.downloadedBytes === row.totalBytes) return;
    await this.reserveSpace(row, signal);
    const headers = row.downloadedBytes ? { Range: `bytes=${row.downloadedBytes}-` } : undefined;
    let response;
    try {
      response = await this.torrents.stream(row.hash, row.file, new Request("http://localhost/download", { headers, signal }), { idleTimeoutMs: envNumber("MEDIA_DOWNLOAD_IDLE_TIMEOUT_MS", 180_000, 1000, 600_000) });
    } catch (error) {
      if (error instanceof MediaError) throw error;
      throw new MediaError("stream_unavailable", "La connexion avec TorrServer est indisponible. Vérifie le service puis réessaie.", 504);
    }
    const reader = response.body?.getReader();
    try {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
      if (!reader || ![200, 206].includes(response.status) || (response.status === 206 && (!range || Number(range[1]) !== row.downloadedBytes || Number(range[2]) !== row.totalBytes - 1 || Number(range[3]) !== row.totalBytes))) throw new MediaError("download", "Le serveur a retourné un fichier incomplet. Réessaie le téléchargement.", 502);
      if (response.status === 200 && row.downloadedBytes) {
        await handle.truncate(0); row.downloadedBytes = 0;
        await this.reserveSpace(row, signal);
      }
      while (true) {
        signal.throwIfAborted();
        let next;
        try { next = await reader.read(); }
        catch (error) {
          if (error instanceof MediaError) throw error;
          throw new MediaError("stream_interrupted", "La connexion avec TorrServer a été interrompue. Réessaie pour reprendre le fichier.");
        }
        if (next.done) break;
        if (row.downloadedBytes + next.value.length > row.totalBytes) throw new MediaError("download", "La taille reçue ne correspond pas au fichier choisi.", 502);
        let offset = 0;
        while (offset < next.value.length) {
          const written = await handle.write(next.value, offset, next.value.length - offset);
          if (!written.bytesWritten) throw new Error("Empty write");
          offset += written.bytesWritten; row.downloadedBytes += written.bytesWritten;
        }
      }
      if (row.downloadedBytes !== row.totalBytes) throw new MediaError("stream_interrupted", "TorrServer a fermé la connexion avant la fin du fichier. Réessaie pour reprendre le téléchargement.", 502);
    } finally { await reader?.cancel().catch(() => {}); }
  }
  private async reserveSpace(row: Stored, signal: AbortSignal) {
    const capacity = await statfs(this.root);
    signal.throwIfAborted();
    const reserve = envNumber("MEDIA_DOWNLOAD_RESERVE_MIB", 512, 0, 1_048_576) * 1024 * 1024;
    const db = this.storage();
    db.exec("BEGIN IMMEDIATE");
    try {
      // Reserve unwritten bytes atomically so simultaneous transfers cannot each
      // promise themselves the same free space. Older snapshots need no migration.
      const others = db.prepare("SELECT snapshot FROM downloads WHERE id != ? AND state IN ('downloading', 'deleting') AND lease >= ?").all(row.id, Date.now());
      const pending = others.reduce((sum, entry) => {
        const other = JSON.parse(String(entry.snapshot)) as Stored;
        return sum + (other.reserved ? Math.max(0, other.totalBytes - other.downloadedBytes) : 0);
      }, 0);
      if (capacity.bavail * capacity.bsize < pending + row.totalBytes - row.downloadedBytes + reserve) throw new MediaError("storage", "Espace disque insuffisant. Supprime des téléchargements puis réessaie.", 507);
      row.reserved = true;
      const saved = db.prepare("UPDATE downloads SET snapshot = ? WHERE id = ? AND token = ? AND state = 'downloading'").run(JSON.stringify(row), row.id, row.token);
      if (!saved.changes) throw new MediaError("cancelled", "Ce téléchargement a été annulé.", 409);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  status(username: string, id: string, profile = username) {
    const row = this.playable(username, id);
    return { hash: `local:${username}:${row.id}`, title: row.title, state: row.state, files: [row.file], downloaded: row.state === "ready", downloadId: id, playbackState: this.playbackState(username, id, profile), downloadSpeed: null, connectedPeers: null, downloadedBytes: row.downloadedBytes, completedBytes: row.downloadedBytes, preloadBytes: row.downloadedBytes, preloadTarget: row.totalBytes };
  }
  async stream(source: string, file: TorrentFile, request: Request): Promise<Response> {
    const match = /^local:([^:]+):([0-9a-f-]{36})$/.exec(source);
    if (!match) throw new MediaError("input", "Fichier local invalide.", 400);
    const row = this.playable(match[1], match[2]);
    if (row.file.id !== file.id) throw new MediaError("not_found", "Fichier introuvable.", 404);
    // Advertise a stable size and ETag, even for tail index requests during a download.
    const size = row.totalBytes, etag = `"${row.id}"`;
    if (row.state === "ready") {
      let info;
      try { info = await stat(this.path(row.id)); } catch { throw new MediaError("not_found", "Le fichier téléchargé est absent du serveur.", 404); }
      if (info.size !== size) throw new MediaError("download", "Le fichier conservé est incomplet.", 409);
    }
    const extension = /\.([a-z0-9]+)$/i.exec(file.path)?.[1].toLowerCase();
    const mime: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime", avi: "video/x-msvideo", ts: "video/mp2t" };
    const headers = new Headers({ "Content-Type": mime[extension ?? ""] || "application/octet-stream", "Accept-Ranges": "bytes", "Content-Length": String(size), ETag: etag, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline", "Content-Security-Policy": "sandbox; default-src 'none'" });
    let start = 0, end = size - 1, status = 200;
    const rangeHeader = request.headers.get("range"), ifRange = request.headers.get("if-range");
    if (rangeHeader && (!ifRange || ifRange === etag)) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (range && (range[1] || range[2])) {
        if (!range[1]) { start = Math.max(0, size - Number(range[2])); }
        else { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
      } else start = size;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start || (range?.[1] === "" && Number(range[2]) === 0)) {
        headers.set("Content-Range", `bytes */${size}`); headers.set("Content-Length", "0");
        return new Response(null, { status: 416, headers });
      }
      status = 206; headers.set("Content-Range", `bytes ${start}-${end}/${size}`); headers.set("Content-Length", String(end - start + 1));
    }
    if (request.method === "HEAD") return new Response(null, { status, headers });
    if (row.state === "downloading") return new Response(this.progressiveStream(row, start, end, request.signal), { status, headers });
    const input = createReadStream(/* turbopackIgnore: true */ this.path(row.id), { start, end, signal: request.signal });
    return new Response(Readable.toWeb(input) as ReadableStream<Uint8Array>, { status, headers });
  }
  private progressiveStream(row: Stored, start: number, end: number, signal: AbortSignal) {
    // A viewer can disconnect or seek without cancelling the independent writer.
    const viewer = new AbortController();
    const chunks = this.readGrowingFile(row, start, end, viewer.signal);
    const stop = async () => {
      signal.removeEventListener("abort", abort);
      viewer.abort();
      await chunks.return();
    };
    const abort = () => { void stop().catch(() => {}); };
    return new ReadableStream<Uint8Array>({
      start() {
        signal.throwIfAborted();
        signal.addEventListener("abort", abort, { once: true });
      },
      async pull(controller) {
        try {
          const next = await chunks.next();
          signal.throwIfAborted();
          if (next.done) { signal.removeEventListener("abort", abort); controller.close(); }
          else controller.enqueue(next.value);
        } catch (error) { signal.removeEventListener("abort", abort); throw error; }
      },
      cancel: stop,
    }, { highWaterMark: 0 });
  }
  private async *readGrowingFile(row: Stored, start: number, end: number, signal: AbortSignal) {
    // The open descriptor follows the atomic rename. If the rename won the race
    // before the first pull, open the completed file instead.
    const handle = await open(this.path(row.id, true), "r").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return open(this.path(row.id), "r");
    });
    try {
      let position = start, waitingSince = 0, checkAt = 0;
      while (position <= end) {
        signal.throwIfAborted();
        if (Date.now() >= checkAt) {
          this.playable(row.username, row.id);
          checkAt = Date.now() + 1000;
        }
        const { size } = await handle.stat();
        if (position < size) {
          const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end - position + 1, size - position));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
          if (bytesRead) {
            position += bytesRead; waitingSince = 0;
            yield buffer.subarray(0, bytesRead);
          }
          continue;
        }
        // A temporary EOF is normal. Give the writer time to append before
        // falling back to the network. A seek beyond the prefix skips this wait.
        waitingSince ||= Date.now();
        if (position === size && Date.now() - waitingSince < 8000) {
          await delay(250, undefined, { signal });
          continue;
        }
        const last = Math.min(end, position + 4 * 1024 * 1024 - 1);
        // The writer may overtake a stalled seek. Stop that request and resume
        // from the exact next byte on disk, even in the middle of a range.
        const seek = new AbortController();
        const check = setInterval(() => {
          try {
            if (this.playable(row.username, row.id).downloadedBytes > position) seek.abort();
          } catch { seek.abort(); }
        }, 1000);
        try {
          for await (const chunk of this.readMissingRange(row, position, last, AbortSignal.any([signal, seek.signal]))) {
            position += chunk.length;
            yield chunk;
          }
        } catch (error) {
          signal.throwIfAborted();
          this.playable(row.username, row.id);
          if ((await handle.stat()).size <= position) throw error;
        } finally { clearInterval(check); }
        waitingSince = 0;
      }
    } finally { await handle.close(); }
  }
  private async *readMissingRange(row: Stored, start: number, end: number, signal: AbortSignal) {
    // Never append random seeks to the sequential download. Recheck disk after
    // each bounded range so playback switches back as soon as it catches up.
    signal.throwIfAborted();
    const headers = { Range: `bytes=${start}-${end}` };
    const response = await this.torrents.stream(row.hash, row.file, new Request("http://localhost/seek", { headers, signal }));
    const reader = response.body?.getReader();
    const invalid = () => new MediaError("stream_interrupted", "La portion demandée de la vidéo est indisponible.", 502);
    try {
      if (!reader || response.status !== 206 || response.headers.get("content-range") !== `bytes ${start}-${end}/${row.totalBytes}` ||
        (response.headers.has("content-length") && Number(response.headers.get("content-length")) !== end - start + 1)) throw invalid();
      let remaining = end - start + 1;
      while (remaining > 0) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done || value.length > remaining) throw invalid();
        remaining -= value.length;
        yield value;
      }
    } finally { await reader?.cancel().catch(() => {}); }
  }
  async close() {
    this.stopping = true; clearInterval(this.timer); this.timer = undefined;
    await this.pumping?.catch(() => {});
    const active = [...this.running.values()];
    for (const running of active) running.controller.abort();
    await Promise.allSettled(active.map(running => running.done));
    this.db?.close(); this.db = undefined;
  }
}

export const mediaDownloads = new MediaDownloads();
