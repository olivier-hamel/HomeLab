import type { AccountName } from "./accounts";

export type Kind = "movie" | "tv";
export type Title = { id: number; kind: Kind; title: string; year: string; overview: string; poster: string | null };
export type Details = Title & { runtimeMinutes?: number | null; imdbId: string | null; tvdbId: number | null; rating: number | null; seasons: { number: number; name: string; episodes: number | null }[] };
export type SearchContext = { kind: Kind; imdbId?: string; tvdbId?: number; tmdbId?: number; season?: number; episode?: number };
export type MovieSnapshot = { id: number; title: string; year: string; poster: string | null };
export type MediaSnapshot = MovieSnapshot & { kind: Kind };
export type SearchIntent = { query: string; runtimeMinutes?: number; context?: SearchContext; target?: Pick<SearchContext, "kind" | "tmdbId" | "season" | "episode">; label?: string; movie?: MovieSnapshot; media?: MediaSnapshot };
export type ContinueWatchingMovie = { movieId: number; title: string; year: string; poster: string | null; query: string; context: SearchContext & { kind: "movie"; tmdbId: number }; playbackPositionSeconds: number; durationSeconds: number; updatedAt: string };
export type Source = { id: string; title: string; size: number | null; seeders: number | null; leechers: number | null; peers: number | null; indexer: string; quality: string[]; match: string };
export type Assessment = { id: string; identity: "match" | "uncertain" | "mismatch"; verdict: "good" | "unsure" | "sketchy"; reason: string; review?: string; method: "gemini" | "heuristic" };
export type SourceAdvice = { provider: "gemini" | "heuristic"; model: string | null; warning: string | null; reviewed: number; ranking: Assessment[] };
export type SearchResults = { searchId: string; advice: SourceAdvice; results: Source[]; reports: { indexer: string; query: string; strategy: string; error: string | null }[]; more: boolean; batch: number; warning: string | null };
export type TorrentFile = { id: number; path: string; size: number | null; kind: "video" | "subtitle" | "other"; sample: boolean };
export type DownloadPlaybackState = { playbackPositionSeconds: number; durationSeconds: number; subtitleOffsetSeconds: number; completed: boolean; updatedAt: string };
export type TorrentStatus = { id: string; title: string; state: string; files: TorrentFile[]; downloaded?: boolean; downloadId?: string; playbackState?: DownloadPlaybackState; downloadSpeed: number | null; connectedPeers: number | null; downloadedBytes: number | null; completedBytes: number | null; preloadBytes: number | null; preloadTarget: number | null };
export type MediaDownload = { id: string; title: string; file: TorrentFile; intent: SearchIntent; state: "queued" | "downloading" | "ready" | "error"; downloadedBytes: number; totalBytes: number; error: string; createdAt: string; updatedAt: string; playbackState?: DownloadPlaybackState };
export type PlaybackSource = Source | string | { downloadId: string };
export function canPlayDownload(download: MediaDownload): boolean {
  return download.state === "ready" || (download.state === "downloading" && download.downloadedBytes > 0);
}
export function downloadBuffer(download: MediaDownload) {
  // Byte position only approximates time in variable bitrate files. Before the
  // first playback use the catalogue runtime, then prefer the player's clock.
  const duration = download.playbackState?.durationSeconds || (download.intent.runtimeMinutes ?? 0) * 60;
  const resume = downloadResumePosition(download.playbackState);
  if (duration > 0) {
    const seconds = Math.max(0, Math.floor(duration * download.downloadedBytes / download.totalBytes - resume));
    const target = Math.min(120, Math.ceil(duration - resume));
    return { recommended: seconds >= target, hint: seconds >= target
      ? `Environ ${playbackTimestamp(seconds)} de vidéo en avance`
      : `Environ ${playbackTimestamp(seconds)} en avance · ${playbackTimestamp(target)} conseillées pour éviter les pauses` };
  }
  // No runtime (for example a manual magnet). Show the byte target for
  // two minutes at 6 Mbit/s without implying a measured duration.
  const target = Math.min(download.totalBytes, 90_000_000);
  return { recommended: download.downloadedBytes >= target, hint: download.downloadedBytes >= target
    ? "La lecture peut commencer pendant le téléchargement."
    : `Pour limiter les pauses, attends environ ${bytes(target)} avant de démarrer.` };
}
export function matchingDownload(downloads: MediaDownload[], intent: SearchIntent): MediaDownload | undefined {
  const target = intent.target ?? intent.context;
  if (!target?.tmdbId || (target.kind === "tv" && target.episode === undefined)) return;
  const matching = downloads.filter(download => {
    const saved = download.intent.target ?? download.intent.context;
    return canPlayDownload(download) && saved?.kind === target.kind && saved.tmdbId === target.tmdbId &&
      (target.kind === "movie" || (saved.season === target.season && saved.episode === target.episode));
  });
  return matching.find(download => download.state === "ready") ?? matching.find(download => downloadBuffer(download).recommended) ?? matching[0];
}
export type Selection = { id: string; stream: string; file: TorrentFile };
export type PlaybackOption = { id: string; mode: "direct" | "remux" | "transcode"; mime: string; container: string; video: "copy" | "h264" | "vp9"; audio: "copy" | "aac" | "opus" | "none" };
export type PlaybackInspection = { duration: number | null; video: string; audio: string | null; width?: number; height?: number; frameRate?: number; options: PlaybackOption[] };
export type NativePlaybackSupport = { supported: string[]; lightCompression?: boolean };
export type PreparedPlayback = PlaybackOption & { stream: string; duration: number | null; lightStream?: string; lightUnavailable?: string };

export type MediaProfileId = string;
export type MediaProfile = { id: string; name: string; color: string };
const mediaProfileStorageKey = "homelab:media-profile";
let homeLabUsername: string | null = null;
let profiles: MediaProfile[] = [];
let selectedMediaProfile: string | null = null;

export function mediaProfilesFor(accounts: AccountName[]): MediaProfile[] {
  const colors = ["orange", "sky", "emerald"];
  return accounts.map((account, index) => ({ id: account.username, name: account.display_name,
    color: account.username === "oli" ? "sky" : account.username === "max" ? "emerald" : colors[index % colors.length] }));
}
export function configureMediaAccount(username: string | null, accounts: AccountName[]) {
  if (homeLabUsername !== username) selectedMediaProfile = null;
  homeLabUsername = username;
  profiles = mediaProfilesFor(accounts);
}
export function loadMediaProfile(): MediaProfileId | null {
  if (!homeLabUsername) return null;
  if (profiles.some(profile => profile.id === selectedMediaProfile)) return selectedMediaProfile;
  try {
    const saved = localStorage.getItem(`${mediaProfileStorageKey}:${homeLabUsername}`);
    if (profiles.some(profile => profile.id === saved)) return saved;
  } catch { /* Use the connected account if storage is unavailable. */ }
  return profiles.some(profile => profile.id === homeLabUsername) ? homeLabUsername : null;
}
export function saveMediaProfile(profile: MediaProfileId) {
  if (!homeLabUsername || !profiles.some(item => item.id === profile)) return;
  selectedMediaProfile = profile;
  try { localStorage.setItem(`${mediaProfileStorageKey}:${homeLabUsername}`, profile); } catch { /* The in-memory selection still works. */ }
}
export function activeMediaProfile(): MediaProfileId {
  const profile = loadMediaProfile();
  if (!profile) throw new Error("Connecte-toi à HomeLab pour accéder aux films.");
  return profile;
}

export type PlaybackTarget = "browser" | "android-tv";
export function supportedPlayback(options: PlaybackOption[], canPlayType: (mime: string) => string, target: PlaybackTarget = "browser"): string[] {
  return options.filter(option => {
    if (canPlayType(option.mime) === "") return false;
    // Fire OS WebView can report support for a codec even when MediaCodec only
    // decodes its audio track. Prefer a conservative stream for the APK so a
    // nominally supported HEVC/10-bit/high-level source cannot play as black video.
    return target === "browser" || (option.container === "mp4" && option.video === "h264" && ["aac", "none"].includes(option.audio));
  }).map(option => option.id);
}
export async function preparePlayback(id: string, signal: AbortSignal, canPlayType: (mime: string) => string, target: PlaybackTarget = "browser", nativeSupport?: (inspection: PlaybackInspection) => Promise<NativePlaybackSupport | null>): Promise<PreparedPlayback> {
  const inspection = await mediaApi<PlaybackInspection>("inspect", signal, { id });
  const nativeOptions = nativeSupport ? await nativeSupport(inspection) : null;
  if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
  // Old APKs have no capability method. Keep their conservative stream until upgraded.
  const supported = nativeOptions?.supported ?? supportedPlayback(inspection.options, canPlayType, target);
  return mediaApi<PreparedPlayback>("prepare", signal, {
    id, supported: inspection.options.filter(option => supported.includes(option.id)).map(option => option.id),
    ...(target === "android-tv" && nativeOptions?.lightCompression ? { includeLightCompression: true } : {}),
  });
}

export async function mediaApi<T>(path: string, signal: AbortSignal, body?: unknown): Promise<T> {
  const profile = activeMediaProfile();
  const response = await fetch(`/api/media/${path}`, { signal, credentials: "same-origin", cache: "no-store", headers: { "X-Media-Profile": profile, ...(body === undefined ? {} : { "Content-Type": "application/json", "X-Media-Request": "1" }) }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  const data = await response.json().catch(() => { throw new Error("The media API returned an unreadable response. Check the dashboard proxy."); });
  if ((response.status === 401 && data.code === "account_session") || data.code === "password_change") window.dispatchEvent(new Event("homelab:session-expired"));
  if (!response.ok) throw new Error(data.error || `Media request failed (HTTP ${response.status}).`);
  return data as T;
}
export async function savePlaybackProgress(intent: SearchIntent, playbackPositionSeconds: number, durationSeconds: number): Promise<void> {
  if (!intent.movie || !Number.isFinite(playbackPositionSeconds) || !Number.isFinite(durationSeconds) || playbackPositionSeconds < 5 || durationSeconds <= 0) return;
  const response = await fetch("/api/media/progress", { method: "POST", credentials: "same-origin", cache: "no-store", keepalive: true, headers: { "Content-Type": "application/json", "X-Media-Request": "1", "X-Media-Profile": activeMediaProfile() }, body: JSON.stringify({ movie: intent.movie, intent, playbackPositionSeconds, durationSeconds }) });
  if (!response.ok) throw new Error("Playback progress could not be saved.");
  window.dispatchEvent(new CustomEvent("homelab:continue-watching-changed"));
}
export async function saveDownloadPlaybackState(downloadId: string, state: Partial<Pick<DownloadPlaybackState, "playbackPositionSeconds" | "durationSeconds" | "subtitleOffsetSeconds">>): Promise<void> {
  const response = await fetch("/api/media/downloads/progress", { method: "POST", credentials: "same-origin", cache: "no-store", keepalive: true, headers: { "Content-Type": "application/json", "X-Media-Request": "1", "X-Media-Profile": activeMediaProfile() }, body: JSON.stringify({ downloadId, ...state }) });
  if (!response.ok) throw new Error("Download playback settings could not be saved.");
  window.dispatchEvent(new Event("homelab:downloads-changed"));
}
export function downloadResumePosition(state?: DownloadPlaybackState): number {
  return state && !state.completed && Number.isFinite(state.playbackPositionSeconds) && state.playbackPositionSeconds > 0 && state.playbackPositionSeconds < state.durationSeconds ? state.playbackPositionSeconds : 0;
}
export function playbackTimestamp(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600), minutes = Math.floor(whole / 60) % 60;
  const rest = String(whole % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}
function subtitleOffsetKey(file: Pick<TorrentFile, "path" | "size">) {
  return `homelab:subtitle-timing:v1:${JSON.stringify([activeMediaProfile(), file.path, file.size])}`;
}
export function loadSubtitleOffset(file: Pick<TorrentFile, "path" | "size">): number {
  try {
    const value = Number(localStorage.getItem(subtitleOffsetKey(file)) ?? 0);
    return Number.isFinite(value) && Math.abs(value) <= 600 ? value : 0;
  } catch { return 0; }
}
export function saveSubtitleOffset(file: Pick<TorrentFile, "path" | "size">, offset: number): void {
  if (!Number.isFinite(offset) || Math.abs(offset) > 600) return;
  try { localStorage.setItem(subtitleOffsetKey(file), String(offset)); } catch { /* Playback still works without browser storage. */ }
}
export async function recordWatchHistory(playbackId: string, intent: SearchIntent): Promise<void> {
  if (!intent.media) return;
  await mediaApi("history", AbortSignal.timeout(15_000), { id: playbackId, media: intent.media, query: intent.query, context: intent.context, target: intent.target });
}
export function sourceIntent(title: Details, season?: number, episode?: number, runtimeMinutes = title.runtimeMinutes): SearchIntent {
  const suffix = season === undefined ? title.kind === "movie" ? title.year : "" : `S${String(season).padStart(2, "0")}${episode === undefined ? "" : `E${String(episode).padStart(2, "0")}`}`;
  const target = { kind: title.kind, tmdbId: title.id, ...(season === undefined ? {} : { season }), ...(episode === undefined ? {} : { episode }) };
  const media = { id: title.id, kind: title.kind, title: title.title, year: title.year, poster: title.poster };
  return { ...(runtimeMinutes ? { runtimeMinutes } : {}), query: `${title.title} ${suffix}`.trim(), label: `${title.title} ${suffix}`.trim(), target, context: { ...target, ...(title.imdbId ? { imdbId: title.imdbId } : {}), ...(title.tvdbId ? { tvdbId: title.tvdbId } : {}) }, media, ...(title.kind === "movie" ? { movie: media } : {}) };
}
export function sourceSearchIntent(intent: SearchIntent, query: string, useIds: boolean): SearchIntent {
  return { query, ...(query === intent.query ? { ...(intent.runtimeMinutes ? { runtimeMinutes: intent.runtimeMinutes } : {}), target: intent.target, movie: intent.movie, media: intent.media, ...(useIds ? { context: intent.context } : {}) } : {}) };
}
export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "Unknown";
  if (value === 0) return "0 B";
  const unit = Math.max(0, Math.min(4, Math.floor(Math.log(value) / Math.log(1024))));
  return `${(value / 1024 ** unit).toFixed(unit ? 1 : 0)} ${["B", "KiB", "MiB", "GiB", "TiB"][unit]}`;
}
export function sortSources(results: Source[], sort: string): Source[] {
  return [...results].sort((a, b) => {
    if (sort === "title") return a.title.localeCompare(b.title);
    const av = sort === "size" ? a.size : a.seeders;
    const bv = sort === "size" ? b.size : b.seeders;
    if (av === null) return bv === null ? 0 : 1;
    if (bv === null) return -1;
    return bv - av;
  });
}

// Stable across refreshed searches, whose opaque source IDs may change.
export function sourceFingerprint(source: Source): string {
  return JSON.stringify([source.title.trim().toLowerCase(), source.size]);
}
export function recommendedSources(results: Source[], advice: SourceAdvice | null, dismissed: Set<string>, sort: string): Source[] {
  const visible = results.filter(source => !dismissed.has(sourceFingerprint(source)));
  const ranks = new Map(advice?.ranking.map((item, index) => [item.id, index]));
  const matches = new Set(advice?.ranking.filter(item => item.identity === "match").map(item => item.id));
  const ranked = [...visible].sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity));
  if (sort === "recommended") return ranked;
  const best = ranked.find(source => matches.has(source.id));
  if (!best) return sortSources(visible, sort);
  // Keep the recommendation visible on page one even with a manual sort.
  return [best, ...sortSources(visible.filter(source => source.id !== best.id), sort)];
}
const dismissedKey = "homelab:failed-media-sources:v1";
export function loadDismissedSources(): Set<string> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(dismissedKey) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length <= 1100).slice(-200) : []);
  } catch { return new Set(); }
}
export function saveDismissedSources(dismissed: Set<string>): void {
  try { sessionStorage.setItem(dismissedKey, JSON.stringify([...dismissed].slice(-200))); } catch { /* In-memory dismissal works when browser storage is unavailable. */ }
}

export function automaticSources(results: Source[], advice: SourceAdvice, dismissed: Set<string>): Source[] {
  // When Gemini succeeds, automatic playback must choose a source it actually
  // reviewed. Unreviewed rows remain available in Advanced mode.
  const matches = new Set(advice.ranking.filter(item => item.identity === "match" && (advice.provider !== "gemini" || item.method === "gemini")).map(item => item.id));
  const seen = new Set<string>();
  return recommendedSources(results, advice, dismissed, "recommended").filter(source => {
    const fingerprint = sourceFingerprint(source);
    if (!matches.has(source.id) || seen.has(fingerprint)) return false;
    seen.add(fingerprint);
    return true;
  });
}

export function episodeInFilename(path: string): { season: number; episode: number } | null {
  const match = /\bS(\d{1,3})E(\d{1,4})\b/i.exec(path.replaceAll("_", ".")) ?? /\b(\d{1,3})x(\d{1,4})\b/i.exec(path);
  return match ? { season: Number(match[1]), episode: Number(match[2]) } : null;
}

export function mainVideo(files: TorrentFile[], intent?: SearchIntent): TorrentFile | null {
  const target = intent?.target ?? intent?.context;
  const videos = files.filter(file => {
    if (file.kind !== "video" || file.sample || /(?:^|[/\\ ._-])(?:sample|trailer|featurette|extras?)(?:[/\\ ._-]|$)/i.test(file.path)) return false;
    if (target?.kind === "tv" && target.episode !== undefined) {
      const episode = episodeInFilename(file.path);
      return episode?.episode === target.episode && (target.season === undefined || episode.season === target.season);
    }
    return true;
  });
  return videos.sort((a, b) => (b.size ?? -1) - (a.size ?? -1))[0] ?? null;
}
