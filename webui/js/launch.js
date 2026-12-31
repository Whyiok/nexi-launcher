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
  panelOpen: true,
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

function renderLaunchTask() {
  const panel = $("#launch-panel");
  const chip = $("#status-task");
  const active = launchTask.active;
  const elapsed = active
    ? launchElapsedText(Date.now() - launchTask.startedAt) : "0:00";

  if (panel) {
    panel.classList.toggle("hidden", !active || !launchTask.panelOpen);
  }
  if (chip) {
    chip.classList.toggle("hidden", !active);
    chip.classList.toggle("open", active && launchTask.panelOpen);
    chip.setAttribute("aria-expanded",
      active && launchTask.panelOpen ? "true" : "false");
    const time = $("#status-task-time");
    if (time) time.textContent = elapsed;
  }
  if (!active) return;

  // An older backend does not report launch stages. After a short grace period
  // the panel stops pointing at one step and shows a plain elapsed progress
  // line instead of pretending the launch is still on "Account".
  if (!launchTask.stageReported && !launchTask.fallback
      && Date.now() - launchTask.startedAt > 2500) {
    launchTask.fallback = true;
  }

  const title = $("#launch-panel-title");
  if (title) title.textContent = launchTask.name || "Minecraft";
  const timeEl = $("#launch-panel-time");
  if (timeEl) timeEl.textContent = elapsed;

  const stages = $("#launch-stages");
  if (stages) stages.hidden = launchTask.fallback;
  const current = launchStageIndex(launchTask.stage);
  $$("#launch-stages .launch-stage").forEach((item) => {
    const pos = launchStageIndex(item.dataset.launchStage);
    item.classList.toggle("done", pos < current);
    item.classList.toggle("active", pos === current);
    if (pos === current) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  });

  const detail = $("#launch-panel-detail");
  if (detail) {
    detail.textContent = launchTask.detail
      || (launchTask.fallback ? "Preparing the game…"
        : launchStage(launchTask.stage).detail);
  }
  const cancel = $("#launch-panel-cancel");
  if (cancel) cancel.disabled = typeof playBusy !== "undefined" && playBusy;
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
    // Keep progress in the status bar chip; the launch panel opens only when
    // the user clicks it.
    launchTask.panelOpen = false;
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

function toggleLaunchPanel(open) {
  if (!launchTask.active) return;
  launchTask.panelOpen = open === undefined ? !launchTask.panelOpen : !!open;
  renderLaunchTask();
}

async function openLaunchLogs() {
  const slug = launchTask.slug;
  if (slug && typeof selectProfileSilently === "function") {
    await selectProfileSilently(slug);
  }
  if (typeof setScreen === "function") setScreen("profiles");
  if (typeof setDetailPane === "function") setDetailPane("logs");
}

(function bindLaunchTask() {
  const chip = $("#status-task");
  if (chip) chip.addEventListener("click", () => toggleLaunchPanel());
  const close = $("#launch-panel-close");
  if (close) close.addEventListener("click", () => toggleLaunchPanel(false));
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
  if (logs) logs.addEventListener("click", openLaunchLogs);
})();
