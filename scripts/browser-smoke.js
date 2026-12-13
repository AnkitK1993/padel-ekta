"use strict";

// Requires Node 22.4+ — this script drives Chrome over CDP using the built-in
// global `WebSocket`, which only became available without a flag in 22.4.
if (typeof WebSocket === "undefined") {
  console.error(
    `This script needs Node 22.4+ (global WebSocket). You are on ${process.version}.`,
  );
  process.exit(1);
}

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const SEED_MATCHES = [
  {
    date: "2026-05-21",
    teamA: ["Ankit", "Rahul"],
    teamB: ["Sahil", "Puneet"],
    scoreA: 6,
    scoreB: 3,
  },
  {
    date: "2026-05-22",
    teamA: ["Ankit", "Sahil"],
    teamB: ["Rahul", "Puneet"],
    scoreA: 4,
    scoreB: 2,
  },
  {
    date: "2026-05-23",
    teamA: ["Ankit", "Rahul"],
    teamB: ["Sahil", "Puneet"],
    scoreA: 6,
    scoreB: 3,
  },
];

const SEED_PLAYERS = {
  1: { id: 1, name: "Ankit" },
  2: { id: 2, name: "Rahul" },
  3: { id: 3, name: "Sahil" },
  4: { id: 4, name: "Puneet" },
};

// ── Analytics output-snapshot fixture ──────────────────────────────────────
// A rich, fixed dataset (5 players, 14 matches, fixed past dates) used with a
// FROZEN clock to make the analytics page deterministic. The snapshot step
// hashes the normalized analytics HTML so a pure relocation of the analytics
// code (the planned code-split) can be proven to change nothing; a mis-wired
// dependency (wrong number / a section throwing) flips the hash.
const SNAP_PLAYERS = {
  1: { id: 1, name: "Ann" }, 2: { id: 2, name: "Bo" }, 3: { id: 3, name: "Cy" },
  4: { id: 4, name: "Di" }, 5: { id: 5, name: "Eve" },
};
const SNAP_ALIASES = { 1: [], 2: [], 3: [], 4: [], 5: [] };
const _sm = (date, a, b, sa, sb) => ({ date, teamA: a, teamB: b, scoreA: sa, scoreB: sb });
const SNAPSHOT_MATCHES = [
  _sm("2026-05-01", ["Ann", "Bo"], ["Cy", "Di"], 6, 3),
  _sm("2026-05-02", ["Ann", "Cy"], ["Bo", "Di"], 4, 6),
  _sm("2026-05-03", ["Ann", "Di"], ["Bo", "Cy"], 6, 1),
  _sm("2026-05-04", ["Eve", "Ann"], ["Cy", "Di"], 6, 4),
  _sm("2026-05-05", ["Bo", "Eve"], ["Ann", "Cy"], 3, 6),
  _sm("2026-05-06", ["Cy", "Eve"], ["Bo", "Di"], 6, 2),
  _sm("2026-05-07", ["Di", "Eve"], ["Ann", "Bo"], 4, 6),
  _sm("2026-05-08", ["Ann", "Bo"], ["Cy", "Eve"], 6, 5),
  _sm("2026-05-09", ["Ann", "Di"], ["Bo", "Eve"], 2, 6),
  _sm("2026-05-10", ["Cy", "Di"], ["Ann", "Eve"], 6, 3),
  _sm("2026-05-11", ["Bo", "Cy"], ["Di", "Eve"], 6, 4),
  _sm("2026-05-12", ["Ann", "Cy"], ["Bo", "Di"], 5, 6),
  _sm("2026-05-13", ["Ann", "Bo"], ["Di", "Eve"], 6, 2),
  _sm("2026-05-14", ["Cy", "Eve"], ["Ann", "Di"], 4, 6),
];
// Update intentionally when analytics OUTPUT legitimately changes. "PENDING"
// makes the first run print the computed hash without failing.
// Settled-state hash (captured after the 600ms render-settle delay below).
// History: 5ae521ac → 4a96a30 → 79551284 → 6e68ae6c → bebf32f0 → 67cb9284 → 819d9db4 → 772a0aa.
// The earlier same-length drift (e.g. 79551284→6e68ae6c on unchanged code) was
// ROOT-CAUSED: the snapshot navigate is same-origin and was INHERITING
// localStorage left by the 600-line main smoke flow above, which runs at REAL
// time (no Date freeze) and leaves theme / ana-pref / last-backup / season state
// behind — any of which perturbs the analytics render. Fixed by localStorage.clear()
// in the fixture setup below, so the snapshot is now a deterministic function of
// the fixture alone. (Ruled out along the way: Math.random — forcing it 0.0 vs
// 0.999 leaves the hash identical; and ELO decay — the freeze pins new Date() to
// 2026-06-15.)
const ANALYTICS_SNAPSHOT_HASH = "2d2a5e78";

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ].filter(Boolean);

  const hit = candidates.find((p) => fs.existsSync(p));
  if (!hit) {
    throw new Error(
      "Chrome/Edge not found. Set CHROME_PATH to run browser smoke tests.",
    );
  }
  return hit;
}

function contentType(filePath) {
  return {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
  }[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let filePath = path.resolve(ROOT, `.${decodeURIComponent(url.pathname)}`);

    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = path.join(filePath, "index.html");
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": contentType(filePath) });
      res.end(data);
    });
  });
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getJson(url, tries = 50) {
  let lastError;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
      lastError = new Error(`HTTP ${res.status} for ${url}`);
    } catch (err) {
      lastError = err;
    }
    await delay(150);
  }
  throw lastError;
}

function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const events = [];

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
      return;
    }
    if (msg.method) events.push(msg);
  });

  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => {
      resolve({
        events,
        send(method, params = {}) {
          const callId = ++id;
          ws.send(JSON.stringify({ id: callId, method, params }));
          return new Promise((resolve, reject) => {
            pending.set(callId, { resolve, reject });
          });
        },
        close() {
          ws.close();
        },
      });
    });
    ws.addEventListener("error", reject, { once: true });
  });
}

async function waitFor(client, expression, label, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await client.send("Runtime.evaluate", {
      returnByValue: true,
      expression,
    });
    if (result.result.value) return;
    await delay(150);
  }
  // Dump any JS console errors to help diagnose timeout cause
  const errors = await client.send("Runtime.evaluate", {
    returnByValue: true,
    expression: `window.__smokeErrors||[]`,
  }).catch(() => ({ result: { value: [] } }));
  if (errors.result.value?.length) console.error("JS errors:", errors.result.value);
  const domErr = await client.send("Runtime.evaluate", {
    returnByValue: true,
    expression: `document.querySelector(".splash")?.textContent||""`,
  }).catch(() => ({ result: { value: "" } }));
  console.error(`Splash state: "${domErr.result.value}"`);
  throw new Error(`Timed out waiting for ${label}`);
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", {
    awaitPromise: true,
    returnByValue: true,
    expression,
  });
  if (result.exceptionDetails) {
    const d = result.exceptionDetails;
    const detail = d.exception?.description || d.exception?.value || d.text || "Browser evaluation failed";
    throw new Error(detail);
  }
  return result.result.value;
}

// Firestore can't reach its backend in the offline test harness — that's by
// design (the app runs forced-offline), so its connection/unavailable logs are
// environmental noise, not app bugs. Everything else is a real error.
function _isBenignNoise(text) {
  return (
    (/firestore/i.test(text) &&
      /(could not reach|unavailable|offline|backend|connection failed)/i.test(text)) ||
    // Forced-offline harness: external fetches (Firestore transport, gstatic
    // Firebase SDK, CDN fonts/libs) fail to load. Chrome surfaces these as
    // error-level network logs. They are environmental, not app bugs — but they
    // arrive nondeterministically and were intermittently failing the Chrome CI
    // steps (flaky red builds that pass on re-run). Suppress resource-load noise.
    /failed to load resource/i.test(text) ||
    /net::ERR_(FAILED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|CONNECTION_(REFUSED|CLOSED)|ABORTED|TIMED_OUT|BLOCKED_BY_CLIENT)/i.test(text) ||
    // Chrome blocks navigator.vibrate() outside a real user gesture and logs
    // it as an "Intervention" — milestone/confetti celebrations call it
    // wrapped in try/catch (harmless if blocked), but the synthetic add-match
    // step in this script isn't a real tap, so it can legitimately fire here.
    /blocked call to navigator\.vibrate/i.test(text)
  );
}
function _eventText(event) {
  if (event.method === "Runtime.exceptionThrown")
    return event.params?.exceptionDetails?.exception?.description ||
      event.params?.exceptionDetails?.text || "";
  if (event.method === "Runtime.consoleAPICalled")
    return (event.params?.args || []).map((a) => a.value || a.description || "").join(" ");
  if (event.method === "Log.entryAdded") return event.params?.entry?.text || "";
  return "";
}

function browserErrors(events) {
  return events.filter((event) => {
    const isErr =
      event.method === "Runtime.exceptionThrown" ||
      (event.method === "Runtime.consoleAPICalled" && event.params?.type === "error") ||
      (event.method === "Log.entryAdded" && event.params?.entry?.level === "error");
    if (!isErr) return false;
    return !_isBenignNoise(_eventText(event));
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const browserPath = findBrowser();
  const server = createServer();
  const appPort = await listen(server);
  const debugPort = 9333 + Math.floor(Math.random() * 500);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "padel-smoke-"));
  const chrome = spawn(
    browserPath,
    [
      "--headless=new",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "--disable-gpu",
      // Required on CI runners: the Chrome sandbox can't initialise in the
      // GitHub Actions environment, and /dev/shm is too small for the default
      // shared-memory backing. Harmless for an ephemeral localhost test browser.
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let client;
  try {
    const targets = await getJson(`http://127.0.0.1:${debugPort}/json/list`);
    const page = targets.find((t) => t.type === "page") || targets[0];
    client = await connectCdp(page.webSocketDebuggerUrl);
    await client.send("Runtime.enable");
    await client.send("Page.enable");
    await client.send("Log.enable");
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__smokeErrors = [];
        window.addEventListener("error", e => window.__smokeErrors.push(e.message));
        window.addEventListener("unhandledrejection", e => window.__smokeErrors.push(String(e.reason)));
        localStorage.setItem("padel_forced_offline", "1");
        localStorage.setItem("padel_lab_custom", JSON.stringify({
          assDeadGamesToggle: 0,
          assShrinkage: 10,
          assRankGate: 0,
          assRankMinGames: 60,
          assRankMinGamesCustom: false,
          v: 9
        }));
        localStorage.setItem("padel_cache_v5", JSON.stringify({
          ts: Date.now(),
          matches: ${JSON.stringify(SEED_MATCHES)},
          players: ${JSON.stringify(SEED_PLAYERS)},
          playerAliasMap: { 1: [], 2: [], 3: [], 4: [] },
          nextPlayerId: 5
        }));
      `,
    });

    await client.send("Page.navigate", {
      url: `http://127.0.0.1:${appPort}/index.html`,
    });

    await waitFor(
      client,
      `document.body.classList.contains("splash-done") && document.querySelectorAll("#board .pc").length >= 4`,
      "offline cached startup",
    );
    const startup = await evaluate(client, `(() => ({
      activePage: document.querySelector(".page.active")?.id,
      splashDisplay: getComputedStyle(document.getElementById("app-splash")).display,
      boardCards: document.querySelectorAll("#board .pc").length
    }))()`);
    assert(startup.activePage === "pg-home", "Expected Detailed page on startup");
    assert(startup.splashDisplay === "none", "Expected splash to be dismissed");
    assert(startup.boardCards >= 4, "Expected cached players to render");

    await evaluate(client, `switchMainTab("compact", true);`);
    await waitFor(
      client,
      `document.querySelector(".page.active")?.id === "pg-compact"`,
      "Summary tab",
    );
    await evaluate(client, `
      document.getElementById("cmpSel").value = "all";
      onCmpFilter();
    `);
    await waitFor(
      client,
      `document.querySelectorAll("#cmpBody tr").length >= 4`,
      "Summary all-time rows",
    );

    await evaluate(client, `switchMainTab("history", true);`);
    await waitFor(
      client,
      `document.querySelector(".page.active")?.id === "pg-history"`,
      "History tab",
    );
    await evaluate(client, `
      document.getElementById("histDateFilter").value = "all";
      setHistoryDateFilter("all");
    `);
    await waitFor(
      client,
      `document.getElementById("modern-match-list").innerText.toLowerCase().includes("ankit")`,
      "History match list",
    );
    // "Pick a Day" must reveal the date input (regressed: .dr-wrap is display:none
    // by default and the day picker wasn't being made visible).
    const dayPicker = await evaluate(client, `(() => {
      setHistoryDateFilter("day");
      const dp = document.getElementById("matchDayPicker");
      return { visible: getComputedStyle(dp).display !== "none",
               inputVisible: !!document.getElementById("matchDayInput")?.offsetParent };
    })();`);
    assert(dayPicker.visible && dayPicker.inputVisible, "Pick-a-Day date input did not become visible");
    await evaluate(client, `setHistoryDateFilter("all");`);
    // Windowing fail-safe: with a tiny seed (< window) no "show older" button
    // appears, and invoking _histShowMore re-renders without error (wiring check).
    const win = await evaluate(client, `(() => {
      const before = document.querySelectorAll("#modern-match-list .match-card").length;
      const btnBefore = !!document.querySelector(".hist-show-more");
      let threw = false;
      try { window._histShowMore(); } catch (e) { threw = true; }
      const after = document.querySelectorAll("#modern-match-list .match-card").length;
      return { before, btnBefore, threw, after };
    })()`);
    assert(win.before > 0, "History feed rendered match cards");
    assert(
      !win.btnBefore,
      "No 'show older' button when matches fit in one window (fail-safe)",
    );
    assert(!win.threw, "_histShowMore() runs without error");
    assert(
      win.after > 0,
      "Feed still renders cards after a show-more re-render",
    );

    await evaluate(client, `switchMainTab("analytics", true);`);
    await waitFor(
      client,
      `document.querySelector(".page.active")?.id === "pg-analytics" &&
        document.querySelectorAll("#analytics-page-content .ana-sec").length > 0`,
      "Analytics lazy tab",
    );
    const hasStatsPlayerWheel = await evaluate(
      client,
      `Boolean(document.querySelector(".stats-player-wheel"))`,
    );
    assert(!hasStatsPlayerWheel, "Statistics should not render the player wheel");
    await evaluate(client, `toggleAnaSection("scoringlab");`);
    await waitFor(
      client,
      `document.querySelector("#scoring-lab-box details.lab-slider-section")`,
      "ASS Live scoring controls",
    );
    const collapsedLabSections = await evaluate(client, `(() => {
      const sections = [...document.querySelectorAll("#scoring-lab-box details.lab-slider-section")];
      return {
        count: sections.length,
        allCollapsed: sections.length > 0 && sections.every((section) => !section.open),
        reducing: sections.find((section) => section.dataset.labSection === "REDUCING RATING") || null,
      };
    })()`);
    assert(collapsedLabSections.count > 0 && collapsedLabSections.allCollapsed, "ASS Live slider sections should start collapsed");
    assert(collapsedLabSections.reducing, "Expected the REDUCING RATING section");
    const updatedDefaults = await evaluate(client, `(() => ({
      deadGamesEnabled: document.querySelector('#scoring-lab-box [data-lab-section="ASS calculation"] input[aria-label="Customize initial dead games"]')?.checked,
      deadGames: document.querySelector("#scoring-lab-box #lab-in-assShrinkage")?.value,
      rankGateEnabled: document.querySelector('#scoring-lab-box [data-lab-section="Ranking eligibility"] input[aria-label="Hide rank below minimum games"]')?.checked,
      rankMinGames: document.querySelector("#scoring-lab-box #lab-in-assRankMinGames")?.value,
      rankMinGamesDefault: document.querySelector("#scoring-lab-box #lab-in-assRankMinGames")?.closest("label")?.querySelector(".lab-slider-r span:nth-child(2)")?.textContent,
    }))()`);
    assert(updatedDefaults.deadGamesEnabled && updatedDefaults.deadGames === "50" && updatedDefaults.rankGateEnabled, "Legacy default ASS Live settings should migrate to 50 dead games and enabled rank eligibility");
    assert(updatedDefaults.rankMinGames === "60" && updatedDefaults.rankMinGamesDefault === "default 60", "Minimum games to receive a rank should default to fixed 60, not the player average");
    const liveMatchBorders = await evaluate(client, `(() => {
      const balanced = [...document.querySelectorAll("#scoring-lab-results .lab-row")]
        .find((row) => !row.querySelector(".ass-rank-stronger"));
      const stronger = document.querySelector("#scoring-lab-results .lab-team.ass-rank-stronger");
      const oldLabels = document.querySelectorAll("#scoring-lab-results .ass-rank-status, #scoring-lab-results .ass-rank-team-role");
      const balancedStyle = balanced && getComputedStyle(balanced);
      const strongerStyle = stronger && getComputedStyle(stronger);
      return {
        noBalancedBorder: !balanced || balancedStyle.borderTopWidth === "0px",
        strongerRedBorder: !!stronger && strongerStyle.borderTopStyle === "solid" &&
          strongerStyle.borderRadius !== "0px" && strongerStyle.borderTopColor.includes("248, 113, 113"),
        labelsRemoved: oldLabels.length === 0,
      };
    })()`);
    assert(
      liveMatchBorders.noBalancedBorder && liveMatchBorders.strongerRedBorder && liveMatchBorders.labelsRemoved,
      `ASS Live should outline only stronger teams in red, without labels: ${JSON.stringify(liveMatchBorders)}`,
    );
    for (const [system, label] of [["ep", "ASS"], ["ass3", "ASS S3"]]) {
      await evaluate(client, `window._setScoringSystem("${system}");`);
      await waitFor(
        client,
        `document.querySelector("#cmpMatches .cmr-team.ass-rank-stronger")`,
        `${label} match classifications in Summary`,
      );
      const summaryMatchBorders = await evaluate(client, `(() => {
        const balanced = [...document.querySelectorAll("#cmpMatches .smr-inner")]
          .find((row) => !row.querySelector(".ass-rank-stronger"));
        const stronger = document.querySelector("#cmpMatches .cmr-team.ass-rank-stronger");
        const oldLabels = document.querySelectorAll("#cmpMatches .ass-rank-status, #cmpMatches .ass-rank-team-role");
        const balancedStyle = balanced && getComputedStyle(balanced);
        const strongerStyle = stronger && getComputedStyle(stronger);
        return {
          noBalancedBorder: !balanced || balancedStyle.borderTopWidth === "0px",
          strongerRedBorder: !!stronger && strongerStyle.borderTopStyle === "solid" &&
            strongerStyle.borderRadius !== "0px" && strongerStyle.borderTopColor.includes("248, 113, 113"),
          labelsRemoved: oldLabels.length === 0,
        };
      })()`);
      assert(
        summaryMatchBorders.noBalancedBorder && summaryMatchBorders.strongerRedBorder && summaryMatchBorders.labelsRemoved,
        `${label} Summary should outline only stronger teams in red, without labels: ${JSON.stringify(summaryMatchBorders)}`,
      );
    }
    await evaluate(client, `window._setScoringSystem("ep");`);
    await evaluate(client, `document.querySelector('#scoring-lab-box [data-lab-section="REDUCING RATING"] summary').click();`);
    await evaluate(client, `document.querySelector('#scoring-lab-box [data-lab-section="REDUCING RATING"] .lab-switch').click();`);
    await waitFor(
      client,
      `document.querySelector('#scoring-lab-box [data-lab-section="REDUCING RATING"] #lab-in-assReduceDays')`,
      "Rating reduction interval slider",
    );
    const reductionControls = await evaluate(client, `(() => {
      const section = document.querySelector('#scoring-lab-box [data-lab-section="REDUCING RATING"]');
      const days = section?.querySelector("#lab-in-assReduceDays");
      return { open: !!section?.open, min: days?.min, max: days?.max, value: days?.value };
    })()`);
    assert(reductionControls.open && reductionControls.min === "0" && reductionControls.max === "120" && reductionControls.value === "60", "Rating reduction should expose a 0–120 day slider defaulted to 60");

    // ── Analytics interactive-handler safety net ───────────────────────────
    // The snapshot guard covers rendered OUTPUT; this covers INTERACTIVITY,
    // which nothing else tests. (a) Every function an analytics onclick/onchange
    // attribute calls MUST exist on window — the #1 breakage mode when relocating
    // handlers into a lazily-imported module (a missed window re-export).
    const anaHandlers = await evaluate(client, `(() => {
      const root = document.getElementById("analytics-page-content");
      const names = new Set();
      const re = /(?:^|[^.\\w$])([A-Za-z_$][\\w$]*)\\s*\\(/g;
      root.querySelectorAll("*").forEach((el) => {
        ["onclick", "onchange", "oninput"].forEach((a) => {
          const v = el.getAttribute(a);
          if (!v) return;
          let m;
          while ((m = re.exec(v))) names.add(m[1]);
        });
      });
      const kw = new Set(["if","for","while","return","typeof","function","new","else","switch","catch","void"]);
      const missing = [...names].filter((n) => !kw.has(n) && typeof window[n] !== "function");
      return { total: names.size, missing };
    })()`);
    assert(
      anaHandlers.missing.length === 0,
      "Analytics onclick handler(s) not on window: " +
        JSON.stringify(anaHandlers.missing) +
        " (audited " + anaHandlers.total + ")",
    );
    console.log("ANALYTICS HANDLERS: " + anaHandlers.total + " distinct onclick fns, all on window");

    // (b) Invoking core interactive handlers must not throw — catches a handler
    // wired to an app-local dep that wasn't injected into the module.
    const anaInteract = await evaluate(client, `(() => {
      const errs = [];
      const t = (d, fn) => { try { fn(); } catch (e) { errs.push(d + ": " + (e && e.message)); } };
      t("anaFilterCategory(records)", () => anaFilterCategory("records", true));
      t("anaFilterCategory(all)", () => anaFilterCategory("all", true));
      t("toggleAnaHideEmpty x2", () => { toggleAnaHideEmpty(); toggleAnaHideEmpty(); });
      if (typeof renderDigestCard === "function") t("renderDigestCard", () => renderDigestCard("lastweek"));
      if (typeof _pairMatrixSetPeriod === "function") t("_pairMatrixSetPeriod", () => _pairMatrixSetPeriod("week"));
      if (typeof _pairMatrixSetMode === "function") t("_pairMatrixSetMode", () => _pairMatrixSetMode("pct"));
      if (typeof _h2hSetSort === "function") t("_h2hSetSort", () => _h2hSetSort("wins"));
      return errs;
    })()`);
    assert(
      anaInteract.length === 0,
      "Analytics interactive handler(s) threw: " + JSON.stringify(anaInteract),
    );

    await evaluate(client, `
      window.isAdmin = true;
      openLiveMode();
    `);
    await waitFor(
      client,
      `document.querySelector(".page.active")?.id === "pg-live" &&
        document.getElementById("live-score-a").textContent === "0"`,
      "Live session lazy route",
    );

    await evaluate(client, `
      window.isAdmin = true;
      switchMainTab("add", true);
    `);
    await waitFor(
      client,
      `document.querySelector(".page.active")?.id === "pg-add"`,
      "Add tab",
    );
    await evaluate(client, `
      const ta = document.getElementById("matchTA");
      ta.value = "28/05/2026\\nAnkit Rahul vs Sahil Puneet 6-1";
      previewMatchImport();
      addMatches();
    `);
    await waitFor(
      client,
      `JSON.parse(localStorage.getItem("padel_cache_v5")).matches.length === 4`,
      "Add-match cache update",
    );
    const addState = await evaluate(client, `(() => {
      const cache = JSON.parse(localStorage.getItem("padel_cache_v5"));
      return {
        matchCount: cache.matches.length,
        okText: document.getElementById("mOk").textContent,
        inputValue: document.getElementById("matchTA").value
      };
    })()`);
    assert(addState.matchCount === 4, "Expected add-match flow to save one match");
    assert(addState.okText.includes("Added 1 match"), "Expected add success text");
    assert(
      !addState.inputValue.includes("6-1"),
      "Expected submitted match line to be cleared after add",
    );

    // ── SEASONS: global date-range scoping ──────────────────
    // Admin creates a season whose range contains none of the seeded matches,
    // selects it (home empties out — the empty-state render is synchronous),
    // then switches back to ALL SEASONS (home repopulates via the async card
    // cascade) — proving the activeMatches() season filter is global.
    const seasonPick = await evaluate(client, `(() => {
      window.isAdmin = true;
      openSeasonSheet();
      openSeasonEditor();
      document.getElementById("season-edit-name").value = "Empty Range";
      document.getElementById("season-edit-start").value = "2020-01-01";
      document.getElementById("season-edit-end").value = "2020-12-31";
      saveSeasonFromEditor();
      const list = JSON.parse(localStorage.getItem("padel_seasons") || "[]");
      const sid = list[0] && list[0].id;
      setSeason(sid); renderHome();
      return {
        len: list.length,
        sid,
        emptyCount: document.querySelectorAll("#board .pc").length,
        hamLabel: document.getElementById("season-hmenu-btn").textContent,
        activeLs: localStorage.getItem("padel_active_season"),
      };
    })()`);
    assert(seasonPick.len === 1, "Expected one persisted season");
    assert(
      seasonPick.emptyCount === 0,
      `Expected empty-range season to clear the leaderboard, got ${seasonPick.emptyCount}`,
    );
    assert(
      seasonPick.hamLabel.includes("Empty Range"),
      "Expected hamburger label to reflect the active season",
    );
    assert(
      seasonPick.activeLs === seasonPick.sid,
      "Expected active season id persisted to localStorage",
    );

    await evaluate(client, `setSeason("all"); renderHome();`);
    await waitFor(
      client,
      `document.querySelectorAll("#board .pc").length >= 4`,
      "ALL SEASONS restores the full leaderboard",
    );

    // Entering a populated season must reset the "today"-defaulted Compact &
    // History sub-filters to "all", so the whole season range is shown (not an
    // empty "today" view). Seeded matches are all in May 2026.
    const reset = await evaluate(client, `(() => {
      window.isAdmin = true;
      // Force the sub-filters to "today" first (would render empty for the season).
      const cmpSel = document.getElementById("cmpSel");
      if (cmpSel) { cmpSel.value = "today"; onCmpFilter(); }
      setHistoryDateFilter("today");
      openSeasonSheet();
      openSeasonEditor();
      document.getElementById("season-edit-name").value = "May 2026";
      document.getElementById("season-edit-start").value = "2026-05-01";
      document.getElementById("season-edit-end").value = "2026-05-31";
      saveSeasonFromEditor();
      const may = JSON.parse(localStorage.getItem("padel_seasons") || "[]")
        .find(s => s.name === "May 2026");
      setSeason(may.id);
      const closed = (() => { closeSeasonSheet(); return true; })();
      return {
        cmpVal: document.getElementById("cmpSel").value,
        histVal: document.getElementById("histDateFilter").value,
      };
    })()`);
    assert(
      reset.cmpVal === "all",
      `Expected Compact filter reset to "all" on season select, got "${reset.cmpVal}"`,
    );
    assert(
      reset.histVal === "all",
      `Expected History filter reset to "all" on season select, got "${reset.histVal}"`,
    );

    await evaluate(client, `setSeason("all"); closeSeasonSheet();`);

    // Home's season quick-switch pill row must be a second, equivalent entry
    // point to the same setSeason() global the hamburger sheet uses — tap the
    // "May 2026" pill directly (no sheet involved) and assert parity: the
    // leaderboard filters, the hamburger label updates, and the choice persists.
    const homePillPick = await evaluate(client, `(() => {
      switchMainTab("home"); // pill only re-renders on click when Home is the active page
      const findPill = () => Array.from(document.querySelectorAll("#homeSeasonRow button"))
        .find((b) => b.textContent.trim() === "May 2026");
      const pill = findPill();
      if (!pill) return { found: false };
      pill.click(); // fires setSeason(id) -> commit() -> re-renders Home, replacing this row
      const pillAfter = findPill(); // re-query: the click replaced the row's DOM
      return {
        found: true,
        hamLabel: document.getElementById("season-hmenu-btn").textContent,
        activeLs: localStorage.getItem("padel_active_season"),
        pillActive: !!pillAfter && pillAfter.classList.contains("active"),
      };
    })()`);
    assert(homePillPick.found, "Expected a Home season pill for 'May 2026'");
    assert(
      homePillPick.hamLabel.includes("May 2026"),
      `Expected hamburger label to follow the Home pill tap, got "${homePillPick.hamLabel}"`,
    );
    assert(
      !!homePillPick.activeLs && homePillPick.pillActive,
      `Expected the tapped pill's season id persisted and the pill marked active, got ${JSON.stringify(homePillPick)}`,
    );
    await evaluate(client, `setSeason("all"); renderHome();`);
    await waitFor(
      client,
      `document.querySelectorAll("#board .pc").length >= 4`,
      "ALL SEASONS (via Home pill reset) restores the full leaderboard",
    );

    // Season rollover banner: at this point "Empty Range" (ended 2020) and
    // "May 2026" (ended 2026-05-31) both exist and nothing covers today, so
    // an admin opening the Seasons sheet should see a nudge naming the most
    // recently ended one. Non-admins must not see it at all.
    const rollover = await evaluate(client, `(() => {
      window.isAdmin = false;
      openSeasonSheet();
      const hiddenForNonAdmin = document.getElementById("season-rollover-banner").style.display === "none";
      window.isAdmin = true;
      openSeasonSheet();
      const banner = document.getElementById("season-rollover-banner");
      const visibleForAdmin = banner.style.display !== "none";
      const text = banner.textContent;
      const may = JSON.parse(localStorage.getItem("padel_seasons") || "[]")
        .find(s => s.name === "May 2026");
      dismissSeasonRollover(may.id);
      const dismissedLs = localStorage.getItem("padel_rollover_dismissed");
      openSeasonSheet(); // re-render with the dismissal applied
      const hiddenAfterDismiss = document.getElementById("season-rollover-banner").style.display === "none";
      try { localStorage.removeItem("padel_rollover_dismissed"); } catch (e) {}
      closeSeasonSheet();
      return { hiddenForNonAdmin, visibleForAdmin, text, dismissedLs, hiddenAfterDismiss };
    })()`);
    assert(rollover.hiddenForNonAdmin, "Expected the rollover banner hidden for non-admins");
    assert(
      rollover.visibleForAdmin && rollover.text.includes("May 2026"),
      `Expected the rollover banner visible for admins, naming the last-ended season, got "${rollover.text}"`,
    );
    assert(!!rollover.dismissedLs, "Expected dismissal to persist a season id to localStorage");
    assert(rollover.hiddenAfterDismiss, "Expected the banner hidden after dismissing that season");

    // Season Awards Reveal: archive "May 2026" (all seeded matches live there),
    // open the celebratory reveal, and assert the shown Champion is exactly
    // archivedSnapshot.standings[0] — i.e. the reveal reads the frozen
    // snapshot rather than recomputing anything itself.
    const reveal = await evaluate(client, `(() => {
      window.isAdmin = true;
      const may = JSON.parse(localStorage.getItem("padel_seasons") || "[]")
        .find(s => s.name === "May 2026");
      archiveSeason(may.id);
      const seasons = JSON.parse(localStorage.getItem("padel_seasons") || "[]");
      const archived = seasons.find(s => s.id === may.id);
      openSeasonAwardsReveal(may.id);
      const modal = document.getElementById("season-reveal-modal");
      const champName = document.querySelector("#season-reveal-body .reveal-name")?.textContent;
      seasonRevealNext(); // MVP slide (or whatever comes next)
      const dotsCount = document.querySelectorAll("#season-reveal-dots .reveal-dot").length;
      closeSeasonReveal();
      const closedOk = document.getElementById("season-reveal-modal") === null;
      return {
        archived: !!archived?.archived,
        champFromSnapshot: archived?.archivedSnapshot?.standings?.[0]?.name,
        modalOpened: !!modal,
        champShown: champName,
        dotsCount,
        closedOk,
      };
    })()`);
    assert(reveal.archived, "Expected archiveSeason() to mark the season archived");
    assert(reveal.modalOpened, "Expected openSeasonAwardsReveal() to open the modal");
    assert(
      reveal.champShown === reveal.champFromSnapshot,
      `Expected the reveal's Champion slide to match archivedSnapshot.standings[0], got "${reveal.champShown}" vs "${reveal.champFromSnapshot}"`,
    );
    assert(reveal.dotsCount > 1, "Expected multiple reveal slides (dots) for a season with awards");
    assert(reveal.closedOk, "Expected closeSeasonReveal() to remove the modal");
    await evaluate(client, `closeSeasonSheet();`);

    // Player Detail: Season History + cross-season "vs opponent" split chips.
    // Two seasons now exist ("Empty Range" 2020, no matches; "May 2026", all
    // seeded matches) — Ankit's trajectory should show exactly 1 row (the
    // season he actually played), and the vs-opponents split should render
    // without throwing even though no opponent has 2+ season buckets yet.
    const playerDetail = await evaluate(client, `(() => {
      setSeason("all");
      openPlayerDetail("Ankit");
      const trajRows = document.querySelectorAll("#player-detail-modal .pd-season-traj-row").length;
      const opened = !!document.getElementById("player-detail-modal");
      document.getElementById("player-detail-modal")?.remove();
      return { trajRows, opened };
    })()`);
    assert(playerDetail.opened, "Expected openPlayerDetail() to open the modal");
    assert(
      playerDetail.trajRows === 1,
      `Expected exactly 1 Season History row (Ankit only played in May 2026), got ${playerDetail.trajRows}`,
    );

    // Season Risers & Fallers Analytics card: with "Empty Range" (2020, no
    // matches) and "May 2026" (all seeded matches) as the two seasons, no
    // player played both, so it should render the "no players in common"
    // empty message rather than throw or show stale/incorrect movers.
    // renderAnalyticsFeature() is a lazy dynamic import — switchMainTab returns
    // before the async .then() actually (re-)renders the page, so the DOM must
    // be polled rather than read immediately after switching tabs (the earlier
    // failure here was reading stale DOM from the very first, pre-seasons
    // Analytics render).
    await evaluate(client, `switchMainTab("analytics", true);`);
    await waitFor(
      client,
      // Wait for a render that actually knows about both seasons (not just
      // any render — the section existed even before seasons did).
      `document.querySelectorAll("#analytics-page-content .summary-strip .ss-chip").length >= 4`,
      "Analytics re-rendered with both seasons known",
    );
    const riserFaller = await evaluate(client, `(() => {
      // Collapsed sections insert their body only when opened — open them all.
      document.querySelectorAll(".ana-sec.collapsed").forEach((s) => toggleAnaSection(s.dataset.key));
      const body = document.querySelector('.ana-sec[data-key="seasonmovers"] .ana-sec-body, .ana-part[data-part="seasonmovers"]');
      return { found: !!body, text: body ? body.textContent : "" };
    })()`);
    assert(riserFaller.found, "Expected the Season Risers & Fallers section to render");
    assert(
      /no players played both/i.test(riserFaller.text),
      `Expected the empty-overlap message (no player played both seasons), got "${riserFaller.text}" (seasonCount=${riserFaller.seasonCount}, liveSeasonNames=${JSON.stringify(riserFaller.liveSeasonNames)})`,
    );

    // #6 memo correctness: an exclusion toggle changes the active-match set
    // WITHOUT bumping _dataVersion, so the activeMatches() memo must invalidate
    // off its exclusion key. Puneet is in every seeded match → excluding him
    // empties the Summary table; re-including restores it. (renderCompact fills
    // the populated table via an async cascade, so each step uses waitFor.)
    await evaluate(client, `switchMainTab("compact", true);`);
    await evaluate(client, `
      const sel = document.getElementById("cmpSel");
      if (sel) { sel.value = "all"; onCmpFilter(); }
    `);
    await waitFor(
      client,
      `document.querySelectorAll("#cmpBody tr").length >= 4`,
      "Summary populated before exclusion",
    );
    // Tapping a Summary match row must open the match-intro overlay (regressed
    // once when openMatchIntro threw a ReferenceError before reaching .active).
    const tapOpensOverlay = await evaluate(client, `(() => {
      const row = document.querySelector("#cmpMatches .smr-inner");
      if (!row) return false;
      row.click();
      return document.getElementById("match-intro-overlay").classList.contains("active");
    })();`);
    assert(tapOpensOverlay, "Tapping a Summary match did not open the match-intro overlay");
    await evaluate(client, `closeMatchIntro && closeMatchIntro();`);
    // Column layout: no horizontal scroll, table always fills 100% width and
    // must not overflow its container.
    const colLayout = await evaluate(client, `(() => {
      const scroll = document.querySelector("#pg-compact .cmp-scroll");
      const table = document.querySelector("#pg-compact table.cmp");
      const cs = (el) => el ? getComputedStyle(el) : null;
      // offsetWidth reflects the table's actual rendered layout width.
      // scrollWidth on TABLE elements reports Chrome's natural content size
      // (ignores table-layout constraints), so offsetWidth is the correct check.
      const allColsNoOverflow = table && scroll
        ? table.offsetWidth <= scroll.clientWidth + 2 : false;
      return {
        scrollX: scroll ? cs(scroll).overflowX : "",
        allColsNoOverflow,
      };
    })()`);
    assert(
      colLayout.scrollX === "hidden",
      `Expected .cmp-scroll overflow-x hidden, got "${colLayout.scrollX}"`,
    );
    assert(
      colLayout.allColsNoOverflow,
      "Expected table to fit within container with all columns shown",
    );

    await evaluate(client, `toggleExcludePlayer("Puneet");`);
    await waitFor(
      client,
      `document.querySelector("#cmpBody td[colspan]") !== null`,
      "exclusion empties the Summary table (memo invalidated)",
    );
    await evaluate(client, `toggleExcludePlayer("Puneet");`);
    await waitFor(
      client,
      `document.querySelectorAll("#cmpBody tr").length >= 4`,
      "re-including restores the Summary table (memo invalidated)",
    );

    // #5: auto-select jumps to the ongoing season (range contains today). Start
    // it TODAY so it's unambiguously the latest-starting ongoing season (wins
    // ties over the earlier "May 2026" season regardless of the VM clock).
    const auto = await evaluate(client, `(() => {
      window.isAdmin = true;
      const today = new Date().toISOString().slice(0, 10);
      openSeasonSheet();
      openSeasonEditor();
      document.getElementById("season-edit-name").value = "Ongoing";
      document.getElementById("season-edit-start").value = today;
      document.getElementById("season-edit-end").value = "";
      saveSeasonFromEditor();
      const ongoing = JSON.parse(localStorage.getItem("padel_seasons") || "[]")
        .find(s => s.name === "Ongoing");
      setSeasonAuto(true);
      const out = {
        autoLs: localStorage.getItem("padel_season_auto"),
        activeLs: localStorage.getItem("padel_active_season"),
        label: document.getElementById("season-hmenu-btn").textContent,
        ongoingId: ongoing && ongoing.id,
      };
      // cleanup: disable auto, back to ALL
      setSeasonAuto(false);
      setSeason("all");
      try { localStorage.removeItem("padel_season_auto"); } catch (e) {}
      closeSeasonSheet();
      return out;
    })()`);
    assert(auto.autoLs === "1", "Expected auto-season preference persisted");
    assert(
      auto.label.includes("Ongoing"),
      `Expected auto-select to jump to the ongoing season, label was "${auto.label}"`,
    );
    assert(
      auto.activeLs === auto.ongoingId,
      "Expected active season to equal the ongoing season id",
    );

    // #2: with user-defined Seasons present, the "Season Awards" section is
    // bucketed by those seasons (the seeded May matches land in the "May 2026"
    // season card), not auto monthly buckets.
    await evaluate(client, `switchMainTab("home", true);`);
    await evaluate(client, `switchMainTab("analytics", true);`);
    await waitFor(
      client,
      `!!document.querySelector('.ana-sec[data-key="seasonmode"]')`,
      "Analytics rendered the Season Awards section",
    );
    const awards = await evaluate(client, `(() => {
      // Collapsed sections insert their body only when opened — open them all.
      document.querySelectorAll(".ana-sec.collapsed").forEach((s) => toggleAnaSection(s.dataset.key));
      const html = document.getElementById("analytics-page-content").innerHTML;
      // A section is present either as its own card or as a pill inside a
      // combined card (.ana-part[data-part=key]).
      const hasSec = (key) => !!document.querySelector('.ana-sec[data-key="' + key + '"], .ana-part[data-part="' + key + '"]');
      return {
        hasMay: html.includes("May 2026"),
        hasRecap: html.includes("Monthly Recap"),
        hasOldMonthly: html.includes("Monthly Awards"),
        hasFeared: html.includes("MOST FEARED"),
        subtabCount: document.querySelectorAll(".ana-subtab").length,
        hasAntiPodium: hasSec("antipodium"),
        hasDayOfWeek: hasSec("dowvolume") && hasSec("dowwinpct") && hasSec("dowmatrix"),
        // Statistics page split: every former sub-tab now renders as its own
        // top-level section (no more bundling several topics into one card).
        hasSeasonCompare: hasSec("seasoncompare"),
        hasAssPeakLow: hasSec("asspeaklow"),
        hasRivalMatrix: hasSec("rivalmatrix"),
        hasStreakLb: hasSec("streaklb"),
        hasPowerRank: hasSec("powerrank"),
        hasLbReplay: hasSec("lbreplay"),
        hasCarry: hasSec("carry"),
        // Underdog Leaderboard runs on ASS's own logic.
        hasUnderdogBoard: hasSec("underdogboard"),
        hasPairSynergy: hasSec("pairsynergy"),
        hasPairedH2H: hasSec("pairedh2h"),
        hasSessions: hasSec("sessions"),
        hasPersonalBests: hasSec("personalbests"),
        // Partner/Opponent grid renders and its period/mode toggles are wired.
        partnerGrid: (() => {
          const sec = document.querySelector('.ana-sec[data-key="partnergrid"]');
          if (!sec || !document.getElementById("pair-matrix-box")) return false;
          if (typeof window._pairMatrixSetMode !== "function") return false;
          window._pairMatrixSetMode({}, "pct"); // exercise the re-render path
          return !!document.getElementById("pair-matrix-box");
        })(),
        hasHideEmpty: !!document.querySelector(".ana-he-chip"),
        // Whole cards, or parts inside a combined card, with nothing to show yet.
        emptyCount: document.querySelectorAll(".ana-sec.is-empty, .ana-part.is-empty").length,
      };
    })()`);
    assert(awards.hasHideEmpty, "Expected Hide-empty toggle present");
    assert(
      awards.emptyCount > 0,
      "Expected some sections flagged empty with sparse seed data",
    );
    for (const k of [
      "hasSeasonCompare",
      "hasAssPeakLow",
      "hasRivalMatrix",
      "hasStreakLb",
      "hasPowerRank",
      "hasLbReplay",
      "hasCarry",
      "hasUnderdogBoard",
      "hasPairSynergy",
      "hasPairedH2H",
      "hasSessions",
      "hasPersonalBests",
      "partnerGrid",
    ])
      assert(awards[k], `Expected standalone analytics section present: ${k}`);
    assert(
      awards.subtabCount === 0,
      `Expected the Statistics page to be fully flattened (no merged sub-tabs left), got ${awards.subtabCount}`,
    );
    assert(
      awards.hasAntiPodium,
      "Expected standalone 'Anti-Podium Tracker' section present",
    );
    assert(awards.hasDayOfWeek, "Expected a 'Day-of-Week' section present");
    assert(
      awards.hasMay,
      "Expected a 'May 2026' season card in Season Awards",
    );
    assert(
      !awards.hasRecap,
      "Expected the auto 'Monthly Recap' fallback to be replaced by Season Awards",
    );
    assert(
      !awards.hasOldMonthly,
      "Expected the legacy standalone 'Monthly Awards' title to be gone",
    );
    assert(
      awards.hasFeared,
      "Expected awards (e.g. MOST FEARED) inside the season card",
    );

    // Season scoping: selecting a season is reflected by the active pill in
    // the Statistics page's own season-switch row.
    await evaluate(client, `(() => {
      const may = JSON.parse(localStorage.getItem("padel_seasons") || "[]").find(s => s.name === "May 2026");
      setSeason(may.id);
    })()`);
    await evaluate(client, `switchMainTab("home", true);`);
    await evaluate(client, `switchMainTab("analytics", true);`);
    await waitFor(
      client,
      `[...document.querySelectorAll("#analytics-page-content .summary-strip .ss-chip.on")].some((c) => /May 2026/i.test(c.textContent))`,
      "active season pill reflects the selected season in analytics",
    );
    await evaluate(client, `setSeason("all"); switchMainTab("home", true);`);

    // ── Smooth Mode: player cards must stay VISIBLE ──
    // (regression: smooth-mode used `animation:none`, which strips the
    //  cardSlideUp forwards-fill and reverts .pc to its opacity:0 base.)
    await evaluate(client, `switchMainTab("home", true);`);
    await waitFor(
      client,
      `document.querySelectorAll("#board .pc").length >= 4`,
      "home cards present",
    );
    const sm = await evaluate(client, `(() => {
      toggleSmoothMode(true);
      const card = document.querySelector("#board .pc");
      const op = getComputedStyle(card).opacity;
      const h = card.offsetHeight;
      toggleSmoothMode(false);
      return { op, h };
    })()`);
    assert(
      sm.op === "1" && sm.h > 0,
      `Smooth mode: cards must stay visible (opacity=${sm.op}, h=${sm.h})`,
    );

    // ── Battery Saver toggle ──────────────────────────────────
    const bs = await evaluate(client, `(() => {
      toggleBatterySaver(true);
      const on = document.body.classList.contains("battery-saver");
      const lsOn = localStorage.getItem("padel_battery_saver");
      toggleBatterySaver(false);
      const off = document.body.classList.contains("battery-saver");
      const lsOff = localStorage.getItem("padel_battery_saver");
      return { on, lsOn, off, lsOff };
    })()`);
    assert(bs.on === true && bs.lsOn === "1", "Battery Saver should enable + persist '1'");
    assert(bs.off === false && bs.lsOff === "0", "Battery Saver should disable + persist '0'");

    // Battery Saver must survive a full reload (sticky persisted setting).
    await evaluate(client, `toggleBatterySaver(true);`);
    await client.send("Page.reload");
    await waitFor(
      client,
      `document.body.classList.contains("splash-done")`,
      "reload startup",
    );
    const bsReload = await evaluate(client, `(() => ({
      ls: localStorage.getItem("padel_battery_saver"),
      cls: document.body.classList.contains("battery-saver"),
    }))()`);
    assert(
      bsReload.ls === "1" && bsReload.cls === true,
      `Battery Saver must persist across reload (got ${JSON.stringify(bsReload)})`,
    );

    // ── ANALYTICS OUTPUT SNAPSHOT (code-split regression guard) ──────────────
    // Reload with the rich fixture + a frozen clock, render analytics, and hash
    // the normalized HTML. This is the safety net for relocating the analytics
    // subsystem: a pure move must keep this hash identical.
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        (function(){
          // Freeze "today" so date-relative output is deterministic, while
          // keeping new Date(arg)/parse working (the app parses match dates).
          var FIXED = Date.parse("2026-06-15T12:00:00");
          var RD = Date;
          function FD(){ return arguments.length ? new RD(...arguments) : new RD(FIXED); }
          FD.now = function(){ return FIXED; };
          FD.parse = RD.parse; FD.UTC = RD.UTC; FD.prototype = RD.prototype;
          window.Date = FD;
        })();
        // Isolate the snapshot from the 600-line main smoke flow that ran before
        // it on this same origin: that flow executes at REAL time (no freeze) and
        // leaves behind theme/ana-pref/last-backup/season state in localStorage,
        // any of which can perturb the analytics render — the root of the
        // same-length hash drift. Start from a clean slate, then set only the
        // fixture keys, so the render is a deterministic function of the fixture.
        localStorage.clear();
        localStorage.setItem("padel_forced_offline","1");
        localStorage.setItem("padel_battery_saver","0");
        localStorage.setItem("padel_cache_v5", JSON.stringify({
          ts: Date.now(), matches: ${JSON.stringify(SNAPSHOT_MATCHES)},
          players: ${JSON.stringify(SNAP_PLAYERS)},
          playerAliasMap: ${JSON.stringify(SNAP_ALIASES)}, nextPlayerId: 6
        }));
      `,
    });
    await client.send("Page.navigate", { url: `http://127.0.0.1:${appPort}/index.html` });
    await waitFor(
      client,
      `document.body.classList.contains("splash-done")`,
      "snapshot fixture startup",
    );
    await evaluate(client, `switchMainTab("analytics", true);`);
    await waitFor(
      client,
      `document.querySelectorAll("#analytics-page-content .ana-sec").length > 5`,
      "snapshot analytics render",
    );
    // Let async sub-renders (charts / count-ups) settle before hashing — without
    // this the hash can be captured mid-render and flake.
    await delay(600);
    const snap = await evaluate(client, `(() => {
      let h = document.getElementById("analytics-page-content").innerHTML;
      // Strip non-semantic volatility: generated ids, svg id-refs, anim delays.
      h = h.replace(/\\sid="[^"]*"/g, "")
           .replace(/url\\(#[^)]*\\)/g, "url(#)")
           .replace(/animation-delay:[^;"']*/g, "");
      let hash = 0x811c9dc5;            // FNV-1a 32-bit
      for (let i = 0; i < h.length; i++) { hash ^= h.charCodeAt(i); hash = (hash * 0x01000193) >>> 0; }
      return { hash: hash.toString(16), len: h.length,
               secs: document.querySelectorAll("#analytics-page-content .ana-sec").length,
               unavailable: (h.match(/Section unavailable/g) || []).length };
    })()`);
    console.log("ANALYTICS SNAPSHOT:", JSON.stringify(snap));
    assert(
      snap.unavailable === 0,
      `Analytics snapshot: ${snap.unavailable} section(s) threw ("Section unavailable")`,
    );
    assert(
      ANALYTICS_SNAPSHOT_HASH === "PENDING" || snap.hash === ANALYTICS_SNAPSHOT_HASH,
      `Analytics output changed: got ${snap.hash} (len ${snap.len}), expected ${ANALYTICS_SNAPSHOT_HASH}. If intentional, update ANALYTICS_SNAPSHOT_HASH; otherwise a refactor altered rendered values.`,
    );

    const errors = browserErrors(client.events);
    assert(
      errors.length === 0,
      `Browser console/runtime errors:\n${JSON.stringify(errors.slice(0, 5), null, 2)}`,
    );

    console.log(
      "Browser smoke passed: offline startup, tab switching, lazy Analytics/Live, add-match flow, seasons filter, analytics snapshot.",
    );
  } finally {
    if (client) client.close();
    chrome.kill();
    server.close();
  }
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
