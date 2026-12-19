"use strict";

/* ------------------------------------------------------------ crash screen */
/* Shown when the game exits on its own. The backend has already read the
   log, named a likely cause and offered repairs; this renders the crash card
   and a compact, reviewable fix plan. Nothing changes until the user ticks
   the rows they want and presses “Apply selected”. */

const crashScreen = { open: false, slug: "", actions: [], busy: false,
                      req: 0 };

function crashNode(id) {
  return document.getElementById(id);
}

function crashFixIcon(action) {
  if (action.kind === "mod") {
    const inner = String((action.change || {}).kind || "");
    if (inner === "disable") return "i-trash";
    if (inner === "enable") return "i-check";
    if (inner === "install") return "i-plus";
    return "i-refresh";
  }
  if (action.kind === "disable_mods"
      || action.kind === "disable_shaderpacks") return "i-trash";
  if (action.kind === "verify_files") return "i-check";
  return "i-refresh";
}

function crashSelectedActions() {
  return (crashScreen.actions || []).filter((action) =>
    action.enabled !== false);
}

function updateCrashApply() {
  const apply = crashNode("btn-crash-fix");
  if (!apply) return;
  const total = (crashScreen.actions || []).length;
  const chosen = crashSelectedActions().length;
  apply.classList.toggle("hidden", !total);
  apply.disabled = crashScreen.busy || !chosen;
  const count = crashNode("crash-fix-count");
  if (count) {
    count.textContent = total
      ? `${chosen} of ${total} selected` : "";
  }
}

function crashFixRow(action) {
  const row = document.createElement("div");
  row.className = "mod-fix-row" + (action.enabled === false ? " off" : "");
  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "mod-fix-check";
  check.checked = action.enabled !== false;
  check.disabled = !!crashScreen.busy;
  check.setAttribute("aria-label", action.label || "Change");
  check.addEventListener("change", () => {
    action.enabled = check.checked;
    row.classList.toggle("off", !action.enabled);
    updateCrashApply();
  });
  row.appendChild(check);

  const holder = document.createElement("span");
  holder.className = "mod-fix-icon"
    + (action.severity === "error" ? " bad"
      : action.severity === "warning" ? " warn" : "");
  holder.appendChild(iconNode(crashFixIcon(action)));
  row.appendChild(holder);

  const text = document.createElement("div");
  text.className = "mod-fix-row-main";
  const label = document.createElement("span");
  label.className = "mod-fix-label";
  label.textContent = action.label || "Change";
  label.title = label.textContent;
  text.appendChild(label);
  if (action.detail) {
    const detail = document.createElement("span");
    detail.className = "mod-fix-detail";
    detail.textContent = action.detail;
    detail.title = action.detail;
    text.appendChild(detail);
  }
  row.appendChild(text);
  return row;
}

function renderCrashPlan(message = "") {
  const list = crashNode("crash-fix-list");
  const manual = crashNode("crash-fix-manual");
  if (!list || !manual) return;
  list.replaceChildren();
  for (const action of crashScreen.actions || []) {
    list.appendChild(crashFixRow(action));
  }
  if (!(crashScreen.actions || []).length) {
    const empty = document.createElement("div");
    empty.className = "mod-fix-empty";
    empty.textContent = message || crashScreen.planMessage
      || "Nothing to fix automatically.";
    list.appendChild(empty);
  }
  const notes = crashScreen.manual || [];
  manual.textContent = notes.length ? notes.join(" ") : "";
  manual.classList.toggle("hidden", !notes.length);
  updateCrashApply();
}

async function loadCrashPlan() {
  const slug = crashScreen.slug;
  const token = ++crashScreen.req;
  crashScreen.actions = [];
  crashScreen.manual = [];
  crashScreen.planMessage = "";
  crashScreen.busy = true;
  const block = crashNode("crash-fix-block");
  if (block) block.classList.remove("hidden");
  const list = crashNode("crash-fix-list");
  if (list) list.replaceChildren();
  const empty = document.createElement("div");
  empty.className = "mod-fix-empty";
  empty.textContent = "Building a fix plan…";
  if (list) list.appendChild(empty);
  const count = crashNode("crash-fix-count");
  if (count) count.textContent = "";
  crashNode("btn-crash-fix").classList.add("hidden");
  crashNode("btn-crash-cancel").classList.add("hidden");
  const manual = crashNode("crash-fix-manual");
  if (manual) manual.classList.add("hidden");
  try {
    const result = await call("crash_plan", slug);
    if (!crashScreen.open || crashScreen.req !== token
        || crashScreen.slug !== slug) return;
    if (!result || !result.ok) {
      crashScreen.actions = [];
      crashScreen.planMessage = (result && result.error)
        || "Could not build a fix plan.";
      renderCrashPlan(crashScreen.planMessage);
    } else {
      crashScreen.actions = result.actions || [];
      crashScreen.manual = result.manual || [];
      if (result.message) crashScreen.planMessage = result.message;
      renderCrashPlan(result.message || "");
    }
  } finally {
    if (crashScreen.req !== token) return;
    crashScreen.busy = false;
    const cancel = crashNode("btn-crash-cancel");
    if (cancel) {
      cancel.classList.toggle("hidden", !(crashScreen.actions || []).length);
    }
    renderCrashPlan();
  }
}

function crashStatus(text, error = false) {
  const status = crashNode("crash-status");
  if (!status) return;
  status.textContent = text || "";
  status.classList.toggle("hidden", !text);
  status.classList.toggle("error", !!error);
}

async function applyCrashFix() {
  if (crashScreen.busy) return;
  const chosen = crashSelectedActions();
  if (!chosen.length) return;
  const slug = crashScreen.slug;
  crashScreen.busy = true;
  // Close the crash card the moment the user confirms: downloading a mod or
  // re-checking files can take minutes and must not keep the error window on
  // screen. The outcome is reported by the status bar and a notice.
  hideCrashScreen();
  setStatus("Applying the selected fixes…");
  const working = typeof showNotice === "function"
    ? showNotice("Applying the selected fixes…", {
      title: "Applying fixes…", icon: "i-refresh", duration: 600000,
    })
    : null;
  if (working) working.classList.add("notice-busy");
  let result;
  try {
    result = await call("crash_apply", chosen, slug);
  } finally {
    crashScreen.busy = false;
    if (working && working.isConnected) working.remove();
  }
  if (!result) return;
  if (result.ok) {
    const message = result.message || "Fixed. Start the game again.";
    setStatus(message);
    if (typeof showNotice === "function") {
      showNotice(message, { title: "Fixes applied" });
    }
    if (typeof refreshState === "function") refreshState();
    if (typeof loadProfileContents === "function"
        && S.instance && S.instance.slug === slug) {
      loadProfileContents(true, true);
    }
    return;
  }
  const failed = result.message || result.error
    || "The fix could not be applied.";
  setStatus(failed, true);
  if (typeof showErrorToast === "function") showErrorToast(failed, "Fix failed");
}

function showCrashScreen(ev) {
  const root = crashNode("crash-screen");
  if (!root) return;
  const crash = ev && ev.crash && typeof ev.crash === "object" ? ev.crash : {};
  crashScreen.open = true;
  crashScreen.slug = ev.slug || (S.instance ? S.instance.slug : "");
  crashScreen.actions = [];
  crashScreen.manual = [];
  crashScreen.req += 1;

  crashNode("crash-title").textContent =
    crash.title || "Minecraft closed unexpectedly";
  crashNode("crash-summary").textContent = crash.summary || ev.message ||
    "The game exited before it could show a clear error.";
  crashNode("crash-why").textContent = crash.why || "";
  crashNode("crash-why-block").classList.toggle("hidden", !crash.why);

  const steps = Array.isArray(crash.steps) ? crash.steps : [];
  const list = crashNode("crash-steps");
  list.textContent = "";
  for (const step of steps) {
    const item = document.createElement("li");
    item.textContent = String(step);
    list.appendChild(item);
  }
  crashNode("crash-steps-block").classList.toggle("hidden", !steps.length);

  crashNode("crash-log").textContent = String(crash.log || "").trim() ||
    "The game stopped before writing anything to the log.";
  const report = crashNode("crash-report-path");
  report.textContent = crash.report_name
    ? `Crash report: ${crash.report_name}`
    : "No crash report was written for this session.";
  crashNode("crash-details").open = false;

  crashStatus("");
  crashNode("crash-fix-block").classList.remove("hidden");
  root.classList.remove("hidden");
  document.body.classList.add("crash-open");
  crashNode("btn-crash-close").focus();
  loadCrashPlan();
}

function hideCrashScreen() {
  const root = crashNode("crash-screen");
  if (!root) return;
  root.classList.add("hidden");
  document.body.classList.remove("crash-open");
  crashScreen.open = false;
  crashScreen.req += 1;
  crashScreen.actions = [];
}

function bindCrashScreen() {
  const close = () => hideCrashScreen();
  for (const id of ["btn-crash-close", "btn-crash-close-2"]) {
    const node = crashNode(id);
    if (node) node.addEventListener("click", close);
  }
  const apply = crashNode("btn-crash-fix");
  if (apply) apply.addEventListener("click", applyCrashFix);
  const cancel = crashNode("btn-crash-cancel");
  if (cancel) {
    cancel.addEventListener("click", () => {
      const block = crashNode("crash-fix-block");
      if (block) block.classList.add("hidden");
      crashNode("btn-crash-close").focus();
    });
  }
  const folder = crashNode("btn-crash-logs");
  if (folder) {
    folder.addEventListener("click", () => call("open_instance", "logs"));
  }
  const share = crashNode("btn-crash-share");
  if (share) {
    share.addEventListener("click", () =>
      shareLogOnMclogs("game", share, crashScreen.slug));
  }
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && crashScreen.open) hideCrashScreen();
  });
}
