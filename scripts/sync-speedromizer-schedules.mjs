import { pathToFileURL } from "node:url";

const SCHEDULE_URL = "https://speedromizer.live/schedule";
const INACTIVE_STATUSES = new Set(["removed", "deleted", "rejected", "cancelled"]);

function normalize(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function decode(value) {
  return String(value || "").replace(/&#(\d+);|&#x([\da-f]+);|&(amp|quot|apos|lt|gt|nbsp);/gi,
    (match, decimal, hex, named) => {
      if (decimal || hex) return String.fromCodePoint(parseInt(decimal || hex, decimal ? 10 : 16));
      return { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " }[named.toLowerCase()];
    });
}

function textContent(value) {
  return decode(String(value || "").replace(/<[^>]*>/g, "")).trim();
}

export function parseSchedule(html) {
  const title = textContent(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  if (!/^Speedromizer\s+.+\s+Schedule$/i.test(title)) {
    throw new Error("Unexpected Speedromizer schedule title.");
  }
  const eventName = title.replace(/\s+Schedule$/i, "");
  const runs = [];
  for (const article of html.matchAll(/<article\b[^>]*data-run-id="([^"]+)"[^>]*>([\s\S]*?)<\/article>/gi)) {
    const [, id, body] = article;
    const game = textContent(body.match(/<h3\b[^>]*class="[^"]*\bgame-title\b[^"]*"[^>]*>([\s\S]*?)<\/h3>/i)?.[1]);
    const category = textContent(body.match(/<span\b[^>]*class="[^"]*\brun-category\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1]);
    const start = body.match(/<time\b[^>]*class="[^"]*\bgrid-time-sched-start\b[^"]*"[^>]*datetime="([^"]+)"/i)?.[1];
    const end = body.match(/<time\b[^>]*class="[^"]*\bgrid-time-sched-end\b[^"]*"[^>]*datetime="([^"]+)"/i)?.[1];
    const runners = [...body.matchAll(/<li\b[^>]*class="[^"]*\btalent-plate\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi)]
      .map(([, plate]) => decode(plate.match(/<div\b[^>]*class="[^"]*\btalent-top\b[^"]*"[^>]*title="([^"]+)"/i)?.[1]));
    const startMs = Date.parse(start);
    const endMs = Date.parse(end);
    if (game && category && runners.length && Number.isFinite(startMs) && endMs > startMs) {
      runs.push({ id, game, category, runners, dateIso: new Date(startMs).toISOString(), estimateMinutes: (endMs - startMs) / 60000 });
    }
  }
  if (!runs.length) throw new Error("No Speedromizer runs parsed.");
  return { eventName, runs };
}

export function findMatch(submission, schedule) {
  if (normalize(submission.eventName) !== normalize(schedule.eventName)) return null;
  const matches = schedule.runs.filter(run =>
    normalize(run.game) === normalize(submission.gameName) &&
    normalize(run.category) === normalize(submission.categoryName) &&
    run.runners.some(runner => normalize(runner) === normalize(submission.runnerName)) &&
    (!submission.speedromizerRunId || String(submission.speedromizerRunId) === run.id)
  );
  return matches.length === 1 ? matches[0] : null;
}

function activeSubmission(raw, now) {
  try {
    const url = new URL(raw.scheduleUrl);
    const end = Date.parse(raw.runDateUtcIso || raw.runDateLocal) + (Number(raw.estimateMinutes) || 35) * 60000;
    return url.origin === new URL(SCHEDULE_URL).origin && url.pathname.replace(/\/$/, "") === "/schedule"
      && raw.runnerType !== "other-runner" && normalize(raw.runnerName) === "pbb8"
      && normalize(raw.submissionType) !== "vod-override"
      && !raw.deleted && !raw.isDeleted && !INACTIVE_STATUSES.has(normalize(raw.status))
      && end > now;
  } catch {
    return false;
  }
}

function chicagoLocal(iso) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(iso));
  const date = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${date.year}-${date.month}-${date.day}T${date.hour}:${date.minute}`;
}

async function main() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!projectId || !serviceAccount) throw new Error("Firebase credentials are required.");
  const { cert, initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  initializeApp({ credential: cert(JSON.parse(serviceAccount)), projectId });
  const db = getFirestore();
  const snapshot = await db.collection("runSubmissions").get();
  const now = Date.now();
  const submissions = snapshot.docs.filter(doc => activeSubmission(doc.data(), now));
  const response = await fetch(SCHEDULE_URL, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Speedromizer schedule returned HTTP ${response.status}`);
  const schedule = parseSchedule(await response.text());
  // Discover every appearance across all days, including interviews and commentary.
  for (const run of schedule.runs) {
    if (!run.runners.some(name => normalize(name) === "pbb8") ||
        Date.parse(run.dateIso) + run.estimateMinutes * 60000 <= now) continue;
    const existing = snapshot.docs.filter(doc => {
      const raw = doc.data();
      return normalize(raw.runnerName) === "pbb8" && raw.runnerType !== "other-runner"
        && (String(raw.speedromizerRunId || "") === run.id &&
            normalize(raw.eventName) === normalize(schedule.eventName) ||
            findMatch(raw, schedule)?.id === run.id);
    });
    if (existing.length) continue;
    const stableKey = "speedromizer-" + normalize(schedule.eventName).replace(/[^a-z0-9]+/g, "-") + "-" + run.id;
    const ref = db.collection("runSubmissions").doc(stableKey);
    await db.runTransaction(async tx => {
      if ((await tx.get(ref)).exists) return;
      tx.create(ref, {
        submissionKey: stableKey,
        speedromizerRunId: run.id,
        runnerType: "my-run",
        runnerName: "pbb8",
        eventName: schedule.eventName,
        gameName: run.game,
        categoryName: run.category,
        runDateUtcIso: run.dateIso,
        runDateLocal: chicagoLocal(run.dateIso),
        estimateMinutes: run.estimateMinutes,
        scheduleUrl: SCHEDULE_URL,
        streamUrl: "https://twitch.tv/speedromizer",
        status: "new",
        submittedAtIso: new Date().toISOString(),
        updatedAtIso: new Date().toISOString()
      });
    });
    console.log("Discovered appearance: " + run.game);
  }
  for (const doc of submissions) {
    await db.runTransaction(async tx => {
      const current = await tx.get(doc.ref);
      const raw = current.data();
      if (!raw || !activeSubmission(raw, now)) return;
      const match = findMatch(raw, schedule);
      if (!match || Date.parse(match.dateIso) <= now) {
        console.warn(`No unique future Speedromizer match for ${raw.gameName}; leaving submission unchanged.`);
        return;
      }
      const oldDate = Date.parse(raw.runDateUtcIso || raw.runDateLocal);
      const changed = oldDate !== Date.parse(match.dateIso) || Number(raw.estimateMinutes) !== match.estimateMinutes;
      if (!changed && String(raw.speedromizerRunId || "") === match.id) return;
      tx.update(doc.ref, {
        speedromizerRunId: match.id,
        runDateUtcIso: match.dateIso,
        runDateLocal: chicagoLocal(match.dateIso),
        estimateMinutes: match.estimateMinutes,
        updatedAtIso: new Date().toISOString()
      });
      if (changed) console.log(`Updated ${raw.gameName}: ${new Date(oldDate).toISOString()} -> ${match.dateIso}`);
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
