import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ArrowLeft, LoaderCircle, RotateCcw } from "lucide-react";
import { Button } from "../ui/button";
import Playback from "./Playback";
import { useTvFocus } from "../useTvNavigation";
import { automaticSources, loadDismissedSources, matchingDownload, mediaApi, saveDismissedSources, sourceFingerprint, type Assessment, type MediaDownload, type SearchIntent, type SearchResults, type Source, type SourceAdvice } from "../../lib/media";
import { hasNativeVideoPlayer, nativePlayerStatus, onNativePlayerRequest } from "../../native";

export default function AutoPlayback({ intent, close, resumeAt = 0, downloadOnly = false, onQueued }: { intent: SearchIntent; close: () => void; resumeAt?: number; downloadOnly?: boolean; onQueued?: () => void }) {
  const panel = useRef<HTMLElement>(null);
  useTvFocus(panel);
  const [chosen, setChosen] = useState<{ source: Source; assessment?: Assessment; key: number } | null>(null);
  const [local, setLocal] = useState<{ downloadId: string } | null>(null);
  const [message, setMessage] = useState("Finding the best version for you…");
  const [error, setError] = useState("");
  const [english, setEnglish] = useState(false);
  const [review, setReview] = useState<Pick<SourceAdvice, "provider" | "warning"> | null>(null);
  const active = useRef<AbortController | null>(null);
  const dismissed = useRef(loadDismissedSources());
  const queue = useRef<Source[]>([]);
  const assessments = useRef(new Map<string, Assessment>());
  const nextBatch = useRef(1);
  const fetchedAt = useRef(0);
  const attempts = useRef(0);
  const current = useRef<Source | null>(null);
  const sequence = useRef(0);
  const [nextPosition, setNextPosition] = useState(resumeAt);
  const [nativeSession] = useState(() => `${Date.now()}-${Math.random()}`);
  const qualityInfo = chosen?.assessment?.method === "gemini"
    ? `Quality review: ${chosen.assessment.verdict === "good" ? "Good choice" : chosen.assessment.verdict === "sketchy" ? "Caution" : "Uncertain"}\n\n${chosen.source.quality.length ? chosen.source.quality.join(" · ") : "Quality not identified"} · ${chosen.source.seeders === null ? "Unknown seeders" : `${chosen.source.seeders.toLocaleString()} seeders`}\n\n${chosen.assessment.review ?? chosen.assessment.reason}`
    : undefined;

  const next = async (failed = false, manual = false, preferSaved = true) => {
    if (active.current) return;
    if (manual) attempts.current = 0;
    if (failed && current.current) {
      dismissed.current.add(sourceFingerprint(current.current));
      saveDismissedSources(dismissed.current);
    }
    current.current = null;
    setChosen(null); setError("");
    setMessage(failed ? "Trying another version…" : "Finding the best version for you…");
    if (attempts.current >= 5) { setError("Torrent unavailable. Retry or choose another source."); return; }
    const controller = new AbortController(); active.current = controller;
    try {
      if (!downloadOnly && !attempts.current && preferSaved) {
        const saved = await mediaApi<{ downloads: MediaDownload[] }>("downloads", AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])).catch(() => ({ downloads: [] }));
        controller.signal.throwIfAborted();
        const available = matchingDownload(saved.downloads, intent);
        if (available) { setLocal({ downloadId: available.id }); return; }
      }
      // Source handles expire after ten minutes. Refresh them before switching late in a film.
      if (Date.now() - fetchedAt.current > 8 * 60_000) { queue.current = []; nextBatch.current = 1; }
      let candidate: Source | undefined;
      let batches = 0;
      while (!candidate) {
        candidate = queue.current.shift();
        if (candidate && dismissed.current.has(sourceFingerprint(candidate))) { candidate = undefined; continue; }
        if (candidate) break;
        if (!nextBatch.current || batches >= 3) throw new Error("No more matching versions are available right now. Try again later or choose another title.");
        const result = await mediaApi<SearchResults>("search", AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]), { ...intent, batch: nextBatch.current });
        controller.signal.throwIfAborted();
        let advice = result.advice;
        if (result.results.length) {
          setMessage("Scanning for the best torrent available…");
          try { advice = await mediaApi<SourceAdvice>("recommend", AbortSignal.any([controller.signal, AbortSignal.timeout(65_000)]), { searchId: result.searchId }); }
          catch (error) {
            controller.signal.throwIfAborted();
            advice = { ...advice, warning: error instanceof Error && error.name !== "TimeoutError" ? `${error.message} Using basic matching for this search.` : "The AI review timed out. Using basic matching for this search." };
          }
        }
        controller.signal.throwIfAborted();
        setReview({ provider: advice.provider, warning: advice.warning });
        for (const assessment of advice.ranking) assessments.current.set(assessment.id, assessment);
        queue.current = automaticSources(result.results, advice, dismissed.current);
        fetchedAt.current = Date.now();
        nextBatch.current = result.more && result.batch < 20 ? result.batch + 1 : 0;
        batches++;
      }
      controller.signal.throwIfAborted();
      current.current = candidate;
      attempts.current++;
      setChosen({ source: candidate, assessment: assessments.current.get(candidate.id), key: ++sequence.current });
    } catch {
      if (!controller.signal.aborted) setError(nextBatch.current ? "We couldn't find a playable version. Try again in a moment." : "No more matching versions are available right now. Try again later or choose another title.");
    } finally { if (active.current === controller) active.current = null; }
  };
  const begin = useEffectEvent(() => { void next(); });
  const nativeRequest = useEffectEvent((action: string) => {
    if (action === "close") close();
    if (action === "next") {
      if (!nextBatch.current && !queue.current.length) nextBatch.current = 1;
      void next(true, true);
    }
  });
  useEffect(() => {
    if (!hasNativeVideoPlayer() || downloadOnly) return;
    let disposed = false;
    const listener = onNativePlayerRequest(request => { if (!disposed) nativeRequest(request.action); });
    return () => { disposed = true; void listener.then(handle => handle.remove()).catch(() => {}); };
  }, [downloadOnly]);
  useEffect(() => {
    if (hasNativeVideoPlayer() && !downloadOnly && !local) void nativePlayerStatus(error || (chosen ? "Getting the next video ready…" : message), !!error);
  }, [chosen, message, error, downloadOnly, local]);
  useEffect(() => {
    // The request owns loading state and cancellation for this mounted viewing session.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    begin();
    return () => { active.current?.abort(); active.current = null; };
  }, []);

  return <section ref={panel} aria-label="Watch title" className="simple-watch space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-4">
      <Button variant="ghost" data-tv-back="" onClick={close}><ArrowLeft />Back to browse</Button>
      {review && review.provider !== "gemini" && <p role="status" className="max-w-lg text-xs text-neutral-400">{review.warning || "Selected with basic matching"}</p>}
    </div>
    <div className="space-y-3">
      <h2 className="text-2xl font-semibold text-white sm:text-3xl">{intent.label || intent.query}</h2>
      {downloadOnly && <p className="text-sm text-neutral-400">Recherche d’une version à conserver sur le serveur. Le téléchargement continuera après la fermeture de cette page.</p>}
    </div>
    {local ? <Playback source={local} search={intent} close={close} simple resumeAt={resumeAt > 0 ? resumeAt : undefined} englishEnabled={english} onEnglishChange={setEnglish} onNext={position => { if (position !== undefined) setNextPosition(position); setLocal(null); void next(false, true, false); }} /> : chosen ? <Playback key={chosen.key} source={chosen.source} search={intent} close={close} downloadOnly={downloadOnly} onQueued={onQueued} nativeSession={nativeSession} qualityInfo={qualityInfo} simple resumeAt={nextPosition} onFailure={position => { if (position !== undefined) setNextPosition(position); void next(true); }} onNext={position => { if (position !== undefined) setNextPosition(position); void next(true, true); }} englishEnabled={english} onEnglishChange={setEnglish} /> : <div className="simple-watch-pending">
      {error ? <><p role="alert" className="max-w-md text-center text-neutral-300">{error}</p><Button className="bg-orange-600 text-white hover:bg-orange-700" onClick={() => { if (!nextBatch.current && !queue.current.length) nextBatch.current = 1; void next(false, true); }}><RotateCcw />Try again</Button></> : <><LoaderCircle className="h-10 w-10 animate-spin text-orange-400" aria-hidden="true" /><p role="status" className="text-neutral-200">{message}</p><p className="text-sm text-neutral-400">This can take a moment. We'll start when it's ready.</p></>}
      <Button variant="ghost" onClick={close}>{error ? "Choose another title" : "Cancel"}</Button>
    </div>}
  </section>;
}
