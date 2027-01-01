"use strict";

/* ----------------------------------------------------------- launch task */

/* The launch panel turns the wait between Play and the game window into a
   short sequence the player can follow: account, Java, game files, start.
   The backend reports each stage with a `launch_stage` event; the panel also
   keeps an elapsed timer so a slow stage never looks frozen. */

const LAUNCH_STAGES = [
  { key: "account", label: "Account", detail: "Checking your account…" },
  { key: "java", label: "Java", detail: "Checking the Java runtime…" },
  { key: "files", label: "Game files", detail: "Preparing game files…" },
  { key: "start", label: "Start game", detail: "Starting Minecraft…" },
];

const launchTask = {
  active: false,
  slug: "",
  name: "",
  stage: "account",
  detail: "",
  startedAt: 0,
  timer: 0,
  stageReported: false,
  fallback: false,
};

function launchStage(key) {
  return LAUNCH_STAGES.find((item) => item.key === key) || LAUNCH_STAGES[0];
}

function launchStageIndex(key) {
  const index = LAUNCH_STAGES.findIndex((item) => item.key === key);
  return index < 0 ? 0 : index;
}

function launchProfileName(slug) {
  const list = typeof S !== "undefined" && Array.isArray(S.instances)
    ? S.instances : [];
  const inst = list.find((item) => item.slug === slug)
    || (typeof S !== "undefined" && S.instance && S.instance.slug === slug
      ? S.instance : null);
  return (inst && inst.name) || "Minecraft";
}

function launchElapsedText(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}:${String(minutes % 60).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/* ------------------------------------------------ launcher activity chip */

/* The right side of the status bar reports what the launcher is doing right
   now: ready, a background download/install, a launch in progress, or the
   game that is currently running. Hovering (or focusing) the chip unfolds its
   details right above it; nothing is opened by just clicking the chip. */

const LAUNCHER_BUSY_LABELS = {
  create: "Creating build",
  loaders: "Installing loader",
  mods: "Downloading mods",
  packs: "Downloading resources",
  import: "Importing files",
  modpack: "Installing modpack",
  shared: "Syncing builds",
  update: "Downloading update",
  verify: "Checking files",
};

let launcherBusyTask = "";
let launcherBusyLabel = "";
let launcherProgress = null;
let launcherActivityTimer = 0;
const launcherRunStart = new Map();
const launchPanelUi = { open: false, closeTimer: 0 };

/* Busy events carry an optional detail label ("Downloading Sodium.jar"). */
function noteLauncherBusy(task, label) {
  const next = task || "";
  if (next !== launcherBusyTask) {
    launcherBusyTask = next;
    launcherBusyLabel = "";
    launcherProgress = null;
  }
  if (label) launcherBusyLabel = String(label);
  if (!next) {
    launcherBusyLabel = "";
    launcherProgress = null;
  }
}

function noteLauncherProgress(done, total) {
  if (!launcherBusyTask) return;
  launcherProgress = { done: Number(done) || 0, total: Number(total) || 0 };
}

function launcherRunningInfo() {
  const slugs = typeof runningSlugs === "function" ? runningSlugs() : [];
  const now = Date.now();
  for (const slug of slugs) {
    if (!launcherRunStart.has(slug)) launcherRunStart.set(slug, now);
  }
  for (const slug of [...launcherRunStart.keys()]) {
    if (!slugs.includes(slug)) launcherRunStart.delete(slug);
  }
  if (!slugs.length) return null;
  const starts = slugs.map((slug) => launcherRunStart.get(slug));
  return {
    count: slugs.length,
    slug: slugs[0],
    elapsed: now - Math.min(...starts),
  };
}

function launcherActivityView() {
  if (launchTask.active) {
    return {
      state: "launching",
      label: "Launching",
      time: launchElapsedText(Date.now() - launchTask.startedAt),
      eyebrow: "Launching",
      title: launchTask.name || "Minecraft",
      detail: launchTask.detail
        || (launchTask.fallback ? "Preparing the game…"
          : launchStage(launchTask.stage).detail),
      stages: !launchTask.fallback,
      stage: launchTask.stage,
      progress: null,
      canLogs: true,
      canCancel: true,
      logsSlug: launchTask.slug,
    };
  }
  const busy = (typeof S !== "undefined" && S.busy) || "";
  if (busy) {
    const base = LAUNCHER_BUSY_LABELS[busy] || "Working…";
    const detailLabel = launcherBusyLabel || base;
    const progress = launcherProgress;
    const ratio = progress && progress.total > 0
      ? Math.max(0, Math.min(1, progress.done / progress.total)) : null;
    const percent = ratio === null ? "" : `${Math.round(ratio * 100)}%`;
    const profile = (typeof S !== "undefined" && S.instance && S.instance.name)
      ? S.instance.name : "Minecraft";
    return {
      state: "busy",
      label: base,
      percent,
      eyebrow: base,
      title: launcherBusyLabel && launcherBusyLabel !== base
        ? launcherBusyLabel : profile,
      detail: "You can keep using the launcher while this finishes.",
      stages: false,
      stage: "account",
      progress: ratio,
      canLogs: false,
      canCancel: false,
      logsSlug: "",
    };
  }
  const running = launcherRunningInfo();
  if (running) {
    return {
      state: "running",
      label: "Game running",
      time: launchElapsedText(running.elapsed),
      eyebrow: "Game running",
      title: launchProfileName(running.slug),
      detail: "Minecraft is running.",
      stages: false,
      stage: "start",
      progress: null,
      canLogs: true,
      canCancel: false,
      logsSlug: running.slug,
    };
  }
  return {
    state: "idle",
    label: "Ready",
    eyebrow: "Launcher status",
    title: "Minecraft",
    detail: "",
    stages: false,
    stage: "account",
    progress: null,
    canLogs: false,
    canCancel: false,
    logsSlug: "",
  };
}

function renderLauncherPanel(panel, view) {
  panel.dataset.state = view.state;
  // Line the card up with the right edge of the chip.
  const chip = $("#status-task");
  const bar = panel.offsetParent || panel.parentElement;
  if (chip && bar) {
    const chipRect = chip.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    panel.style.right = `${Math.max(8, Math.round(barRect.right - chipRect.right))}px`;
  }
  const eyebrow = $("#launch-panel-eyebrow");
  if (eyebrow) eyebrow.textContent = view.eyebrow || view.label;
  const timeEl = $("#launch-panel-time");
  if (timeEl) {
    const timeText = view.time || view.percent || "";
    timeEl.textContent = timeText;
    timeEl.hidden = !timeText;
  }
  const title = $("#launch-panel-title");
  if (title) title.textContent = view.title || "Minecraft";
  const stages = $("#launch-stages");
  if (stages) stages.hidden = !view.stages;
  if (view.stages) {
    const current = launchStageIndex(view.stage);
    $$("#launch-stages .launch-stage").forEach((item) => {
      const pos = launchStageIndex(item.dataset.launchStage);
      item.classList.toggle("done", pos < current);
      item.classList.toggle("active", pos === current);
      if (pos === current) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    });
  }
  const progress = $("#launch-panel-progress");
  if (progress) {
    const hasBar = typeof view.progress === "number";
    progress.classList.toggle("hidden", !hasBar);
    const barEl = $("#launch-panel-progress-bar");
    if (barEl) {
      barEl.style.width = hasBar ? `${Math.round(view.progress * 100)}%` : "0%";
    }
  }
  const detail = $("#launch-panel-detail");
  if (detail) detail.textContent = view.detail || "";
  const actions = $("#launch-panel-actions");
  if (actions) actions.classList.toggle("hidden", !view.canLogs && !view.canCancel);
  const logs = $("#launch-panel-logs");
  if (logs) logs.classList.toggle("hidden", !view.canLogs);
  const cancel = $("#launch-panel-cancel");
  if (cancel) {
    cancel.classList.toggle("hidden", !view.canCancel);
    cancel.disabled = typeof playBusy !== "undefined" && playBusy;
  }
}

function renderLauncherActivity() {
  const chip = $("#status-task");
  const panel = $("#launch-panel");
  if (!chip && !panel) return;
  const busy = (typeof S !== "undefined" && S.busy) || "";
  noteLauncherBusy(busy, "");
  // An older backend does not report launch stages. After a short grace period
  // the panel stops pointing at one step and shows a plain elapsed line instead
  // of pretending the launch is still on "Account".
  if (launchTask.active && !launchTask.stageReported && !launchTask.fallback
      && Date.now() - launchTask.startedAt > 2500) {
    launchTask.fallback = true;
  }
  const view = launcherActivityView();
  if (view.state === "idle") {
    window.clearTimeout(launchPanelUi.closeTimer);
    launchPanelUi.closeTimer = 0;
    launchPanelUi.open = false;
  }
  const panelVisible = launchPanelUi.open && view.state !== "idle";
  if (chip) {
    chip.dataset.state = view.state;
    chip.classList.toggle("open", panelVisible);
    const label = $("#status-task-label");
    if (label) label.textContent = view.label;
    const percent = $("#status-task-percent");
    if (percent) {
      percent.textContent = view.percent || "";
      percent.hidden = !view.percent;
    }
    const time = $("#status-task-time");
    if (time) {
      time.textContent = view.time || "";
      time.hidden = !view.time;
    }
    const titles = {
      launching: "Launch details",
      busy: "Download details",
      running: "Game details",
      idle: "Launcher status",
    };
    const title = titles[view.state] || "Launcher status";
    chip.title = title;
    chip.setAttribute("aria-label", title);
    chip.setAttribute("aria-expanded", panelVisible ? "true" : "false");
  }
  if (panel) {
    panel.classList.toggle("hidden", !panelVisible);
    if (panelVisible) renderLauncherPanel(panel, view);
  }
  // Tick the elapsed timer while the game is running; a launch already has
  // its own timer that re-renders this chip.
  const ticking = view.state === "running";
  if (ticking && !launcherActivityTimer) {
    launcherActivityTimer = window.setInterval(renderLauncherActivity, 500);
  } else if (!ticking && launcherActivityTimer) {
    window.clearInterval(launcherActivityTimer);
    launcherActivityTimer = 0;
  }
}

function openLaunchPanel() {
  window.clearTimeout(launchPanelUi.closeTimer);
  launchPanelUi.closeTimer = 0;
  if (launchPanelUi.open) return;
  if (launcherActivityView().state === "idle") return;
  launchPanelUi.open = true;
  renderLauncherActivity();
}

function closeLaunchPanel() {
  window.clearTimeout(launchPanelUi.closeTimer);
  launchPanelUi.closeTimer = 0;
  if (!launchPanelUi.open) return;
  launchPanelUi.open = false;
  renderLauncherActivity();
}

/* Leaving the chip or the card keeps the card open briefly so the pointer can
   travel from one to the other. */
function scheduleLaunchPanelClose() {
  window.clearTimeout(launchPanelUi.closeTimer);
  launchPanelUi.closeTimer = window.setTimeout(() => {
    launchPanelUi.closeTimer = 0;
    launchPanelUi.open = false;
    renderLauncherActivity();
  }, 220);
}

function toggleLaunchPanel(open) {
  if (open === false) closeLaunchPanel();
  else openLaunchPanel();
}

function renderLaunchTask() {
  renderLauncherActivity();
}

function startLaunchTask(slug) {
  if (!slug) return;
  if (!launchTask.active || launchTask.slug !== slug) {
    launchTask.active = true;
    launchTask.slug = slug;
    launchTask.name = launchProfileName(slug);
    launchTask.stage = "account";
    launchTask.detail = "";
    launchTask.startedAt = Date.now();
    launchTask.stageReported = false;
    launchTask.fallback = false;
  }
  if (!launchTask.timer) {
    launchTask.timer = window.setInterval(renderLaunchTask, 500);
  }
  renderLaunchTask();
}

/* A backend `launch_stage` event moved the launch to another step. */
function setLaunchStage(slug, stage) {
  if (!slug) return;
  if (!launchTask.active || launchTask.slug !== slug) startLaunchTask(slug);
  if (launchTask.slug !== slug) return;
  if (!LAUNCH_STAGES.some((item) => item.key === stage)) return;
  launchTask.stageReported = true;
  launchTask.fallback = false;
  if (launchTask.stage === stage) {
    renderLaunchTask();
    return;
  }
  launchTask.stage = stage;
  launchTask.detail = "";
  renderLaunchTask();
}

/* A plain status message describes what is happening inside the current step. */
function launchTaskMessage(text) {
  const value = String(text || "").trim();
  if (!launchTask.active || !value) return;
  launchTask.detail = value;
  renderLaunchTask();
}

function finishLaunchTask(slug) {
  if (!launchTask.active) return;
  if (slug && launchTask.slug && slug !== launchTask.slug) return;
  launchTask.active = false;
  launchTask.slug = "";
  launchTask.detail = "";
  if (launchTask.timer) {
    window.clearInterval(launchTask.timer);
    launchTask.timer = 0;
  }
  renderLaunchTask();
}

async function openLaunchLogs(slugArg) {
  const slug = slugArg || launchTask.slug;
  if (slug && typeof selectProfileSilently === "function") {
    await selectProfileSilently(slug);
  }
  if (typeof setScreen === "function") setScreen("profiles");
  if (typeof setDetailPane === "function") setDetailPane("logs");
}

(function bindLaunchTask() {
  const chip = $("#status-task");
  const panel = $("#launch-panel");
  if (chip) {
    chip.addEventListener("pointerenter", openLaunchPanel);
    chip.addEventListener("pointerleave", scheduleLaunchPanelClose);
    chip.addEventListener("focus", openLaunchPanel);
    // A click opens the card on touch screens but never jumps anywhere; the
    // buttons inside the card do the actual actions.
    chip.addEventListener("click", openLaunchPanel);
  }
  if (panel) {
    panel.addEventListener("pointerenter", () => {
      window.clearTimeout(launchPanelUi.closeTimer);
      launchPanelUi.closeTimer = 0;
    });
    panel.addEventListener("pointerleave", scheduleLaunchPanelClose);
  }
  const close = $("#launch-panel-close");
  if (close) close.addEventListener("click", closeLaunchPanel);
  const cancel = $("#launch-panel-cancel");
  if (cancel) {
    cancel.addEventListener("click", async () => {
      const slug = launchTask.slug;
      if (!slug || typeof cancelLaunch !== "function") return;
      cancel.disabled = true;
      await cancelLaunch(slug);
      renderLaunchTask();
    });
  }
  const logs = $("#launch-panel-logs");
  if (logs) {
    logs.addEventListener("click", () => {
      const slug = launcherActivityView().logsSlug || launchTask.slug;
      closeLaunchPanel();
      openLaunchLogs(slug);
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !launchPanelUi.open) return;
    event.preventDefault();
    closeLaunchPanel();
  });
  renderLauncherActivity();
})();
