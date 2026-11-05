import { createHash, randomUUID } from "node:crypto";
import { type Collection } from "mongodb";
import { database } from "../database.ts";
import { CalendarEventStore } from "./store.ts";
import { planNotifications, type NtfyNotification } from "./notification-plan.ts";

export type NtfyConfig = { username: string; server: string; topic: string; token: string; reminderMinutes: number };
export function ntfyConfig(env = process.env): NtfyConfig | null {
  const username = env.TEMPO_NTFY_USERNAME?.trim(), topic = env.NTFY_TOPIC?.trim();
  if (!username && !topic) return null;
  if (!username || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(username) || !topic || !/^[a-zA-Z0-9_-]{1,64}$/.test(topic)) throw new Error("Configure TEMPO_NTFY_USERNAME et NTFY_TOPIC.");
  const server = new URL(env.NTFY_SERVER_URL?.trim() || "https://ntfy.sh");
  if (!["https:", "http:"].includes(server.protocol) || server.username || server.password || server.search || server.hash || server.pathname !== "/") throw new Error("NTFY_SERVER_URL doit être l’origine du serveur ntfy.");
  const reminderMinutes = Number(env.TEMPO_NTFY_REMINDER_MINUTES?.trim() || "60");
  if (!Number.isInteger(reminderMinutes) || reminderMinutes < 1 || reminderMinutes > 1440) throw new Error("TEMPO_NTFY_REMINDER_MINUTES doit être entre 1 et 1440.");
  return { username, topic, server: server.origin, token: env.NTFY_TOKEN?.trim() || "", reminderMinutes };
}

type Receipt = { id: string; username: string; token: string; leaseUntil: Date; sentAt: Date | null;
  expiresAt: Date; nextPart: number; parts: NtfyNotification[] };
let collectionPromise: Promise<Collection<Receipt>> | null = null;
async function receiptCollection() {
  collectionPromise ??= (async () => {
    const collection = (await database()).collection<Receipt>("calendar_ntfy_receipts");
    await collection.createIndex({ id: 1 }, { unique: true });
    await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    return collection;
  })().catch(error => { collectionPromise = null; throw error; });
  return collectionPromise;
}

export async function publishNtfy(config: NtfyConfig, notification: NtfyNotification, fetcher: typeof fetch = fetch) {
  const response = await fetcher(config.server, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}) },
    body: JSON.stringify({ topic: config.topic, title: notification.title, message: notification.message, tags: notification.tags, priority: 3 }) });
  // Never include response bodies, private topic URLs or agenda text in logs.
  if (!response.ok) { await response.body?.cancel(); throw new Error(`ntfy HTTP ${response.status}`); }
  await response.body?.cancel();
}

export class TempoNotifications {
  private events: Pick<CalendarEventStore, "list">;
  private collection: typeof receiptCollection;
  private publish: typeof publishNtfy;
  constructor(events: Pick<CalendarEventStore, "list"> = new CalendarEventStore(), collection = receiptCollection, publish = publishNtfy) {
    this.events = events; this.collection = collection; this.publish = publish;
  }
  async tick(config: NtfyConfig, now = new Date()) {
    const plans = planNotifications(await this.events.list(config.username), now, config.reminderMinutes);
    const collection = await this.collection();
    const destination = createHash("sha256").update(`${config.username}\n${config.server}\n${config.topic}`).digest("hex");
    let sent = 0;
    for (const plan of plans) {
      const id = `${destination}:${plan.key}`;
      try {
        await collection.updateOne({ id }, { $setOnInsert: { id, username: config.username, token: "", leaseUntil: new Date(0), sentAt: null,
          expiresAt: new Date(now.getTime() + 30 * 86_400_000), nextPart: 0, parts: plan.messages } }, { upsert: true });
      } catch (error) { if ((error as { code?: number }).code !== 11000) throw error; }
      const token = randomUUID();
      const receipt = await collection.findOneAndUpdate({ id, sentAt: null, leaseUntil: { $lte: now } },
        { $set: { token, leaseUntil: new Date(now.getTime() + 60_000) } }, { returnDocument: "after" });
      if (!receipt) continue;
      try {
        for (let index = receipt.nextPart; index < receipt.parts.length; index++) {
          // Renew before every part, so a large agenda cannot outlive its lease.
          const owned = await collection.updateOne({ id, token }, { $set: { leaseUntil: new Date(Math.max(Date.now(), now.getTime()) + 60_000) } });
          if (!owned.matchedCount) throw new Error("Notification lease lost");
          // Revalidate the original morning list after outages: omit removed or
          // completed entries, refresh edits, and leave new items for tomorrow.
          const part = receipt.parts[index];
          const current = plan.key.startsWith("reminder:") ? plan.messages[0]
            : part.itemKey ? plan.messages.find(message => message.itemKey === part.itemKey) : plan.messages.find(message => !message.itemKey);
          if (current) { await this.publish(config, current); sent++; }
          await collection.updateOne({ id, token }, { $set: { nextPart: index + 1 } });
        }
        await collection.updateOne({ id, token }, { $set: { sentAt: now, leaseUntil: new Date(0) } });
      } catch {
        await collection.updateOne({ id, token }, { $set: { leaseUntil: new Date(0), token: "" } });
        console.error("[tempo-ntfy] Envoi échoué; nouvelle tentative au prochain passage.");
      }
    }
    return sent;
  }
}

let scheduler: ReturnType<typeof setInterval> | undefined;
export function startTempoNotificationScheduler() {
  if (scheduler) return;
  const notifications = new TempoNotifications(); let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const config = ntfyConfig();
      if (config && process.env.MONGODB_URI) await notifications.tick(config);
    } catch { console.error("[tempo-ntfy] Notifications indisponibles; vérifie la configuration et MongoDB."); }
    finally { running = false; }
  };
  scheduler = setInterval(() => { void tick(); }, 30_000); scheduler.unref();
  const initial = setTimeout(() => { void tick(); }, 15_000); initial.unref();
}
