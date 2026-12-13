// tests-consistency.mjs — keeps "one rating service" true.
//
// Two layers:
//   1. STATIC: no screen may reach around src/domain/rating-service.js. The
//      bug class this prevents is a module quietly computing another engine (or a
//      1000-centred default) while the rest of the app shows another system —
//      the same player showing two different numbers on two screens.
//   2. ENGINE: for every scoring system, the number a History card shows (the
//      timeline's last value) equals the leaderboard number (the rating map),
//      every match has a delta for every player, and the printed forms are
//      stable. scripts/consistency-check.js covers the same invariants in a
//      real browser, on what is actually printed.
//
// Run: node tests/tests-consistency.mjs   (also part of `npm test`)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  rating,
  setActiveSystem,
  setASS3Params,
  scopeFor,
  invalidate,
  SCORING_SYSTEMS,
  NEXT_PARAMS,
} from "../src/domain/rating-service.js";
import { labEPFull, labFormDeltas, labFormFull } from "../src/domain/scoring-lab.js";
import { state } from "../src/domain/state.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0,
  fail = 0;
function ok(name, cond, detail) {
  if (cond) {
    process.stdout.write(`  \x1b[32m✓\x1b[0m ${name}\n`);
    pass++;
  } else {
    process.stdout.write(`  \x1b[31m✗\x1b[0m ${name}\n    \x1b[33m${detail || ""}\x1b[0m\n`);
    fail++;
  }
}

// ── 1. static guards ─────────────────────────────────────────────────────
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".github", "tests", "scripts", "docs", "icons"]);
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out);
    } else if (e.name.endsWith(".js")) out.push(path.join(dir, e.name));
  }
  return out;
}
const rel = (f) => path.relative(ROOT, f).split(path.sep).join("/");
const files = walk(ROOT).map((f) => ({ file: rel(f), text: fs.readFileSync(f, "utf8") }));

// Strip comments so prose that mentions an engine doesn't count as a call.
const code = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

const ENGINE_FILES = new Set(["ep.js", "glicko2.js", "openskill.js", "fairshare.js"]);
// Modules allowed to talk to an engine directly:
//  - the rating service itself (the single dispatcher),
//  - the engines (they build on each other and on their own helpers).
const ENGINE_OK = new Set([
  "src/domain/rating-service.js",
  ...[...ENGINE_FILES].map((f) => `src/domain/${f}`),
]);

console.log("\n\x1b[36m── static: nothing reaches around the rating service ────\x1b[0m");

const badImports = [];
for (const { file, text } of files) {
  if (ENGINE_OK.has(file)) continue;
  const re = /import\s+[^;]*?from\s+["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(code(text)))) {
    if (ENGINE_FILES.has(path.basename(m[1]))) badImports.push(`${file} imports ${m[1]}`);
  }
}
ok(
  "only the rating service imports a scoring engine",
  badImports.length === 0,
  badImports.join("\n    "),
);

const ENGINE_CALL =
  /(?<![\w.$])(computeEP|computeEPFull|computeEPTimeline|computeMatchEPDeltas|computeEPUpsets|computeEPProjection|computeGlicko2|computeGlicko2Full|computeMatchGlicko2Deltas|computeOpenSkill|computeOpenSkillFull|computeMatchOpenSkillDeltas|computeFairShare|computeMatchFairShareDeltas)\s*\(/;
const badCalls = [];
for (const { file, text } of files) {
  if (ENGINE_OK.has(file)) continue;
  code(text)
    .split("\n")
    .forEach((line, i) => {
      if (ENGINE_CALL.test(line)) badCalls.push(`${file}:${i + 1}  ${line.trim().slice(0, 90)}`);
    });
}
ok("no scoring-engine function is called outside the rating service", badCalls.length === 0, badCalls.join("\n    "));

const srImports = files.filter(
  ({ file, text }) =>
    !["src/domain/stats.js", "src/domain/rating-service.js"].includes(file) &&
    /(?<![\w.$])ratingToSr\b/.test(code(text)),
);
ok(
  "ratingToSr (the 1000-centred SR formula) is only used by stats.js and the service",
  srImports.length === 0,
  srImports.map((f) => f.file).join(", "),
);

const strayState = files.filter(({ file, text }) => {
  const c = code(text);
  return (
    /\b(?:let|var|const)\s+_scoringSystem\b/.test(c) ||
    (file !== "src/domain/rating-service.js" && /\bsetActiveSystem\s*\(/.test(c) && file !== "app.js")
  );
});
ok(
  "the active system has one owner: no second copy, and only app.js sets it",
  strayState.length === 0,
  strayState.map((f) => f.file).join(", "),
);

// Every rating.<x> the code uses must exist on the service (catches typos and
// calls to a method that was renamed or removed — a TypeError on first use).
const used = new Map();
for (const { file, text } of files) {
  if (file === "src/domain/rating-service.js") continue;
  const re = /(?<![\w.$])rating\.(\w+)/g;
  let m;
  const c = code(text);
  while ((m = re.exec(c))) {
    if (!used.has(m[1])) used.set(m[1], []);
    used.get(m[1]).push(file);
  }
}
const missing = [...used.keys()].filter((k) => !(k in rating));
ok(
  `every rating.* method the app calls exists (${used.size} distinct)`,
  missing.length === 0,
  missing.map((k) => `${k} (${[...new Set(used.get(k))].join(", ")})`).join("; "),
);

// A swallowed error hides real bugs inside the same try: every catch must
// either handle the error, log it (noteError) or say why it can be ignored.
const silentCatches = [];
for (const { file, text } of files) {
  text.split("\n").forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line)) return; // prose in a comment
    if (/catch\s*(\(\s*\w*\s*\))?\s*\{\s*\}/.test(line)) silentCatches.push(`${file}:${i + 1}`);
  });
}
ok("no empty catch blocks (log with noteError, or comment why it's safe)", silentCatches.length === 0, silentCatches.join(", "));

// ── 2. engine-level invariants ───────────────────────────────────────────
// A small deterministic league: two seasons, 6 players, mixed margins.
function league() {
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const names = ["Ann", "Ben", "Cy", "Di", "Ed", "Flo"];
  const skill = { Ann: 1.2, Ben: 0.8, Cy: 0.2, Di: 0, Ed: -0.5, Flo: -1 };
  const out = [];
  for (let d = 0; d < 60; d++) {
    const date = new Date(Date.UTC(2025, d < 30 ? 2 : 5, 1 + (d % 30))).toISOString().slice(0, 10);
    for (let k = 0; k < 2; k++) {
      const pool = [...names].sort(() => rnd() - 0.5).slice(0, 4);
      const A = [pool[0], pool[1]];
      const B = [pool[2], pool[3]];
      const s = (t) => t.reduce((x, p) => x + skill[p], 0);
      const aWins = rnd() < 1 / (1 + Math.exp(-(s(A) - s(B))));
      const lo = Math.floor(rnd() * 4);
      out.push({ date, teamA: A, teamB: B, scoreA: aWins ? 4 : lo, scoreB: aWins ? lo : 4 });
    }
  }
  return out;
}
const matches = league();
state.matches = matches;
state.players = {};
state.seasons = [
  { id: "s1", name: "S1", start: "2025-03-01", end: "2025-03-31" },
  { id: "s2", name: "S2", start: "2025-06-01", end: null },
];
const players = [...new Set(matches.flatMap((m) => [...m.teamA, ...m.teamB]))];

for (const sys of SCORING_SYSTEMS) {
  console.log(`\n\x1b[36m── engine: ${sys} ───────────────────────────────────────\x1b[0m`);
  setActiveSystem(sys);
  const map = rating.map(matches);
  const tl = rating.timeline(matches);
  const deltas = rating.deltas(matches);

  ok(`${sys}: rating.system() reports the active system`, rating.system() === sys);
  ok(
    `${sys}: every player has a finite rating`,
    players.every((p) => Number.isFinite(map[p])),
  );
  ok(
    `${sys}: History's last value for each player == the leaderboard rating`,
    players.every((p) => {
      const h = tl.history[p];
      return h && h.length && Math.abs(h[h.length - 1].elo - map[p]) < 1e-9;
    }),
    players
      .filter((p) => Math.abs(tl.history[p].at(-1).elo - map[p]) >= 1e-9)
      .map((p) => `${p}: timeline ${tl.history[p].at(-1).elo} vs map ${map[p]}`)
      .join("; "),
  );
  ok(
    `${sys}: peak >= last value >= low for every player`,
    players.every((p) => {
      const last = tl.history[p].at(-1).elo;
      return tl.peaks[p] >= last - 1e-9 && tl.lows[p] <= last + 1e-9;
    }),
  );
  ok(
    `${sys}: every match has a finite delta for each of its four players`,
    matches.every((m) => {
      const e = deltas.get(m);
      return e && [...m.teamA, ...m.teamB].every((p) => Number.isFinite(e.playerDeltas[p]));
    }),
  );
  ok(
    `${sys}: History entries line up one-per-match-played`,
    players.every((p) => {
      const played = matches.filter((m) => [...m.teamA, ...m.teamB].includes(p)).length;
      return tl.history[p].length === played;
    }),
  );
  ok(
    `${sys}: fmt prints ${rating.isZeroBased() ? "2 decimals" : "whole numbers"}`,
    rating.isZeroBased() ? rating.fmt(1.005) === "1.00" || rating.fmt(1.005) === "1.01" : rating.fmt(1000.4) === "1000",
  );
  ok(
    `${sys}: def() is the baseline an unrated player reads as`,
    rating.def() === (rating.isZeroBased() ? 0 : 1000),
  );
  ok(
    `${sys}: stats() carry an SR for every player on the 0-10 band's scale`,
    rating.stats(matches).every((p) => Number.isFinite(p.sr)),
  );
  // Points at stake: the predicted change for a match about to be played is
  // exactly what the leaderboard shows once that match is saved, for every
  // player, for both outcomes.
  {
    const [A1, A2, B1, B2] = ["Ann", "Cy", "Ben", "Flo"];
    const date = "2025-06-30";
    const stake = rating.atStake([A1, A2], [B1, B2], { date, winScore: 4, loseScore: 2 });
    const check = (aWon) => {
      const real = { id: `stake-${aWon}`, date, teamA: [A1, A2], teamB: [B1, B2], scoreA: aWon ? 4 : 2, scoreB: aWon ? 2 : 4 };
      const scopeBefore = scopeFor(real);
      const before = rating.map(scopeBefore);
      matches.push(real);
      invalidate();
      const after = rating.map(scopeFor(real));
      const raw = rating.deltas(scopeFor(real)).get(real)?.playerDeltas || {};
      matches.pop();
      invalidate();
      return [A1, A2, B1, B2].every((p) => {
        const won = [A1, A2].includes(p) === aWon;
        const pred = won ? stake.players[p].win : stake.players[p].loss;
        const changeOk = Math.abs(after[p] - (before[p] ?? rating.def()) - pred.change) < 1e-9;
        const ptsOk = !["ep", "ass3"].includes(sys) || pred.pts === raw[p];
        return changeOk && ptsOk;
      });
    };
    ok(`${sys}: points at stake == the real change once the match is saved (A wins)`, stake.rated && check(true));
    ok(`${sys}: points at stake == the real change once the match is saved (B wins)`, stake.rated && check(false));
  }
  if (sys === "ep") {
    const counts = {};
    matches.forEach((m) => [...m.teamA, ...m.teamB].forEach((p) => (counts[p] = (counts[p] || 0) + 1)));
    ok(
      "ep: gamesUntilVeteran = 50 minus career games (never below 0)",
      players.every((p) => rating.gamesUntilVeteran(p) === Math.max(0, rating.maturityGames() - counts[p])),
      JSON.stringify(players.map((p) => [p, counts[p], rating.gamesUntilVeteran(p)])),
    );
    ok("ep: someone with no games needs the full 50", rating.gamesUntilVeteran("Nobody Yet") === rating.maturityGames());
    ok("glicko2 has no newcomer rule", rating.gamesUntilVeteran("Ann", "glicko2") === null);
    const m0 = matches[matches.length - 1];
    const e = rating.entry(m0);
    ok(`ep: entry() gives win chance and an award breakdown`, e && Number.isFinite(e.expA) && e.breakdown);
  } else if (sys === "next") {
    const m0 = matches[matches.length - 1];
    {
      const sk = (m) => scopeFor(m) && (state.seasons.find((sn) => m.date >= sn.start && (!sn.end || m.date <= sn.end))?.id ?? "__none__");
      const lab = labFormFull(labFormDeltas(matches, matches, { seasonKey: sk, assParams: NEXT_PARAMS.ass }), { half: NEXT_PARAMS.half, k: NEXT_PARAMS.k });
      const full = rating.full(matches);
      ok("next: the Summary board matches the weighted ASS reference", Object.keys(full).every((p) => Math.abs(full[p].score - lab[p].score) < 1e-9));
    }
    const e = rating.entry(m0);
    ok("next: entry() gives the match's ASS points, win chance and breakdown", e && Number.isFinite(e.expA) && e.breakdown && JSON.stringify(e.playerDeltas) === JSON.stringify(rating.deltas(matches).get(m0).playerDeltas));
  } else if (sys === "fair" || sys === "fairgap") {
    const m0 = matches[matches.length - 1];
    const e = rating.entry(m0);
    const fromWindow = rating.deltas(scopeFor(m0)).get(m0);
    ok(`${sys}: entry() gives the match's points and what it was judged on`, e && e.matchup && JSON.stringify(e.playerDeltas) === JSON.stringify(fromWindow.playerDeltas));
    ok(`${sys}: keeps the 50-game newcomer rule`, rating.gamesUntilVeteran("Nobody Yet") === rating.maturityGames());
    if (sys === "fairgap") {
      const gr = [...rating.deltas(matches).values()].map((x) => x.matchup).filter((x) => x && x.kind !== "newcomer");
      ok("fairgap: veteran from 10 career games", rating.maturityGames("fairgap") === 10 && rating.maturityGames("ep") === 50);
      ok("fairgap: balanced up to a team gap of 15, fully stacked from 30", gr.every((x) => Math.abs(x.stack - Math.max(0, Math.min(1, (x.gap - 15) / 15))) < 1e-9));
      ok("fairgap: previous-season ASS (last 40 games) until 10 games in the season, then the season's", gr.every((x) => Object.keys(x.assFrom).every((p) => (x.seasonGames[p] < 10 ? ["previous", "season"] : ["season"]).includes(x.assFrom[p]))));
    }
  } else if (sys === "ass3") {
    const m0 = matches[matches.length - 1];
    const e = rating.entry(m0);
    const fromWindow = rating.deltas(scopeFor(m0)).get(m0);
    ok("ass3: entry() and the scored season use identical match points", e && fromWindow && JSON.stringify(e.playerDeltas) === JSON.stringify(fromWindow.playerDeltas));
    ok("ass3: maturity follows the saved ASS Live setting", rating.maturityGames() === 50);
  } else {
    ok(`${sys}: entry() is null (no EP detail)`, rating.entry(matches[0]) === null);
  }
}
console.log("\n\x1b[36m── ASS S3 saved settings ─────────────────────────────────\x1b[0m");
setASS3Params({});
setActiveSystem("ass3");
invalidate();
{
  const date = new Date();
  const today = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  setASS3Params({ reduceRating: true, reductionDays: 60 });
  ok("ass3: enabled rating reduction keys cached ratings to today's date", rating.reductionDateKey("ass3") === today);
  ok("ass3: disabled rating reduction does not add a date cache key", rating.reductionDateKey("ass3", {}) === "");
  setASS3Params({});
}
const defaultS3Entry = rating.entry(matches[0], "ass3");
setASS3Params({ winBase: 140, assRankGate: true, assRankMinGames: 1000, assRankMinGamesCustom: true });
const configuredS3Entry = rating.entry(matches[0], "ass3");
const configuredS3Stats = rating.stats(matches, rating.map(matches, "ass3"), "ass3");
const firstS3Player = (matches[0].scoreA > matches[0].scoreB ? matches[0].teamA : matches[0].teamB)[0];
ok("ass3: saved live award settings change the match points", defaultS3Entry && configuredS3Entry && defaultS3Entry.playerDeltas[firstS3Player] !== configuredS3Entry.playerDeltas[firstS3Player]);
ok("ass3: the configured minimum-games gate leaves under-threshold players unranked", configuredS3Stats.length > 0 && configuredS3Stats.every((p) => p.rankEligible === false));
setASS3Params({ scale: 3, shrinkage: 5 });
ok("ass3: custom shrinkage and scale feed the points score", rating.scoreFor(100, 5, "ass3") === 30);
setASS3Params({});
console.log("\n\x1b[36m── season-priced views (points systems) ──────────────────\x1b[0m");
{
  const params = { gapPoints: true, gapBalanced: 15, gapFull: 30, shrinkage: 50, reduceRating: true, reductionDays: 60 };
  const mixed = [
    ...matches.filter((m) => m.date === "2025-03-05"),
    ...matches.filter((m) => m.date === "2025-06-05"),
  ];
  setASS3Params(params);
  const lab = rating.labSeasonDeltas(mixed, params);
  const summary = rating.seasonDeltas(mixed, "ass3");
  ok("ass3: Scoring Lab prices every match like the Summary season board", mixed.every((m) => JSON.stringify(lab.get(m)?.playerDeltas) === JSON.stringify(summary.get(m)?.playerDeltas)));
  const labFull = labEPFull(lab, params);
  const summaryFull = rating.seasonFull(mixed, "ass3");
  ok("ass3: Scoring Lab PTS and score match Summary across seasons", Object.keys(summaryFull).every((p) => labFull[p]?.ep === summaryFull[p].ep && Math.abs(labFull[p].score - summaryFull[p].score) < 1e-9));
  const reducedMap = rating.map(matches, "ass3");
  const reducedTimeline = rating.timeline(matches, "ass3");
  ok("ass3: reduction keeps the latest timeline score equal to the Summary rating", players.every((p) => Math.abs(reducedTimeline.history[p].at(-1).elo - reducedMap[p]) < 1e-9));
  setASS3Params({});
}
for (const sys of ["ep", "ass3", "fairgap"]) {
  setActiveSystem(sys);
  invalidate();
  // A "day" view inside S2 and a cross-season pick.
  const day = matches.filter((m) => m.date === "2025-06-05");
  const mixed = [...matches.filter((m) => m.date === "2025-03-05"), ...day];
  const sd = rating.seasonDeltas(mixed);
  ok(`${sys}: a period view's match points = the match's own (overlay) points`, mixed.every((m) => JSON.stringify(sd.get(m).playerDeltas) === JSON.stringify(rating.entry(m).playerDeltas)));
  const s2 = matches.filter((m) => m.date >= "2025-06-01");
  const a = rating.seasonFull(s2), b = rating.full(s2);
  ok(`${sys}: over a whole season, season-priced = the season board`, Object.keys(b).every((p) => a[p].ep === b[p].ep && Math.abs(a[p].score - b[p].score) < 1e-9));
  const fd = rating.seasonFull(day);
  ok(`${sys}: a day board adds up those match points`, Object.keys(fd).every((p) => fd[p].ep === day.reduce((t, m) => t + (sd.get(m).playerDeltas[p] || 0), 0)));
}
setASS3Params({});
setActiveSystem("ep");

console.log(
  `\n\x1b[1mConsistency: ${pass}/${pass + fail} passed\x1b[0m  (${fail} failed)\n`,
);
process.exit(fail ? 1 : 0);
