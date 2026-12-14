"use strict";

/* -------------------------------------------------------- build versions */

/* Local UI state for the Versions pane. `data` mirrors the last vcs_state
   payload: snapshots, the head id, working-tree changes and the sync folder.
   The backend does the hashing and keeps the content-addressed store. */
const vcs = {
  slug: "", data: null, loading: false, request: 0, busy: false,
  pendingRestore: "", pendingDelete: "",
  compare: [], diff: null, diffLoading: false, diffSeq: 0,
};

let vcsArmTimer = 0;

function vcsDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  try {
    return date.toLocaleString(undefined, {
      year: "numeric", month: "short", day: "numeric",
      hour: "2-digit", minute: "2-digit",
    });
  } catch (_) {
    return date.toISOString().slice(0, 16).replace("T", " ");
  }
}

function vcsFileCount(name) {
  return `${name} file${Number(name) === 1 ? "" : "s"}`;
}

function vcsEmpty() {
  return {
    head: "", snapshots: [], has_snapshots: false,
    folder: S.vcs_folder || "", folder_ok: false,
    changes: { total: 0, counts: { added: 0, modified: 0, removed: 0 },
               files: [], truncated: false },
  };
}

function vcsHeadEntry() {
  const data = vcs.data || vcsEmpty();
  return (data.snapshots || []).find((item) => item.id === data.head) || null;
}

function vcsSnapshotById(snapshotId) {
  const data = vcs.data || vcsEmpty();
  return (data.snapshots || []).find((item) => item.id === snapshotId) || null;
}

/* Comparison always reads older -> newer, even if the user clicked the newer
   version first, so "added" means "added in the newer version". */
function vcsComparePair() {
  const first = vcsSnapshotById(vcs.compare[0]);
  const second = vcsSnapshotById(vcs.compare[1]);
  if (!first || !second) return vcs.compare.slice(0, 2);
  return String(first.created || "") <= String(second.created || "")
    ? [first.id, second.id] : [second.id, first.id];
}

function vcsCountChips(counts) {
  const chips = elem("div", "vcs-counts");
  for (const [kind, label] of [["added", "added"], ["modified", "changed"],
                              ["removed", "removed"]]) {
    const count = Number((counts || {})[kind] || 0);
    if (!count) continue;
    chips.appendChild(elem("span", `vcs-count ${kind}`,
      `${count} ${label}`));
  }
  return chips;
}

async function loadBuildVersions(force = false) {
  if (!S.instance) {
    vcs.slug = "";
    vcs.data = vcsEmpty();
    vcs.loading = false;
    vcs.compare = [];
    vcs.diff = null;
    renderBuildVersions();
    return;
  }
  const slug = S.instance.slug;
  if (vcs.loading && vcs.slug === slug && !force) return;
  const seq = ++vcs.request;
  if (vcs.slug !== slug) {
    vcs.data = vcsEmpty();
    vcs.compare = [];
    vcs.diff = null;
    vcs.diffSeq += 1;
  }
  vcs.slug = slug;
  vcs.loading = true;
  renderBuildVersions();
  const result = await call("vcs_state", slug);
  if (seq !== vcs.request || !S.instance || S.instance.slug !== slug) return;
  vcs.loading = false;
  if (result && result.ok) {
    vcs.data = result;
  } else {
    vcs.data = vcsEmpty();
    if (result && result.error) setStatus(result.error, true);
  }
  renderBuildVersions();
}

function vcsStatusCard() {
  const box = elem("div", "vcs-status-card");
  const data = vcs.data || vcsEmpty();
  const changes = data.changes || vcsEmpty().changes;
  const head = vcsHeadEntry();
  if (vcs.loading && !data.snapshots.length) {
    box.appendChild(elem("span", "vcs-status-text", "Reading this build…"));
    return box;
  }
  if (!data.snapshots.length) {
    box.classList.add("empty");
    box.appendChild(elem("span", "vcs-status-text",
      "No saved versions yet. Save one before changing mods so you can always come back."));
    return box;
  }
  if (!changes.total) {
    box.classList.add("clean");
    box.appendChild(elem("span", "vcs-status-text",
      `Everything matches “${(head && head.message) || "the last version"}”.`));
    return box;
  }
  const headLine = elem("div", "vcs-status-line");
  headLine.appendChild(elem("span", "vcs-status-text",
    `${changes.total} change${changes.total === 1 ? "" : "s"} since “`
    + `${(head && head.message) || "the last version"}”`));
  box.appendChild(headLine);

  const chips = vcsCountChips(changes.counts);
  if (chips.childNodes.length) box.appendChild(chips);

  const list = elem("div", "vcs-change-list");
  for (const file of (changes.files || []).slice(0, 12)) {
    const row = elem("div", "vcs-change");
    row.appendChild(elem("span", `vcs-change-kind ${file.kind}`,
      file.kind === "added" ? "A" : file.kind === "modified" ? "M" : "D"));
    row.appendChild(elem("span", "vcs-change-path", file.path));
    if (file.size) row.appendChild(elem("span", "vcs-change-size",
      fmtSize(file.size)));
    list.appendChild(row);
  }
  if (list.childNodes.length) box.appendChild(list);
  const hidden = Math.max(0, (changes.total || 0) - 12);
  if (hidden) {
    box.appendChild(elem("span", "vcs-status-more",
      `+${hidden} more file${hidden === 1 ? "" : "s"}`));
  }
  return box;
}

function vcsDriveCard() {
  const box = elem("div", "vcs-drive-card");
  const data = vcs.data || vcsEmpty();
  const text = elem("div", "vcs-drive-text");
  text.appendChild(elem("span", "vcs-drive-title", "Google Drive sync"));
  const folder = data.folder || "";
  if (folder) {
    text.appendChild(elem("span", "hint vcs-drive-path",
      data.folder_ok === false ? `${folder} (not available)` : folder));
  } else {
    text.appendChild(elem("span", "hint",
      "Pick your Google Drive folder (Drive for desktop) or any folder that is "
      + "already synced to the cloud. Saved versions are copied there."));
  }
  box.appendChild(text);

  const actions = elem("div", "pane-actions vcs-drive-actions");
  const locked = vcs.busy;
  if (folder) {
    const sync = elem("button", "btn ghost sm", "Upload versions");
    sync.type = "button";
    sync.disabled = locked;
    sync.title = "Copy the saved versions to the sync folder";
    gateControl(sync, data.folder_ok === false
      ? "The sync folder is not available right now."
      : !data.snapshots.length ? "Save a version first." : "");
    sync.addEventListener("click", syncVersions);
    actions.appendChild(sync);

    const pull = elem("button", "btn ghost sm", "Import from Drive");
    pull.type = "button";
    pull.disabled = locked;
    pull.title = "Bring versions saved from another PC into this build";
    gateControl(pull, data.folder_ok === false
      ? "The sync folder is not available right now." : "");
    pull.addEventListener("click", pullVersions);
    actions.appendChild(pull);

    const change = elem("button", "btn ghost sm", "Change folder");
    change.type = "button";
    change.disabled = locked;
    change.addEventListener("click", connectVersionFolder);
    actions.appendChild(change);
  } else {
    const connect = elem("button", "btn ghost sm", "Choose folder");
    connect.type = "button";
    connect.disabled = locked;
    connect.title = "Use a Google Drive or OneDrive folder for version backups";
    connect.addEventListener("click", connectVersionFolder);
    actions.appendChild(connect);
  }
  box.appendChild(actions);
  return box;
}

function vcsCompareCard() {
  if (!vcs.compare.length) return null;
  const box = elem("div", "vcs-compare-card");
  const head = elem("div", "vcs-compare-head");
  const close = elem("button", "btn ghost sm", "Close");
  close.type = "button";
  close.title = "Stop comparing versions";
  close.addEventListener("click", () => {
    vcs.compare = [];
    vcs.diff = null;
    vcs.diffSeq += 1;
    renderBuildVersions();
  });

  const first = vcsSnapshotById(vcs.compare[0]);
  if (!vcs.compare[1]) {
    head.appendChild(elem("span", "vcs-compare-title",
      `“${(first && first.message) || "Version"}” selected`));
    head.appendChild(close);
    box.appendChild(head);
    box.appendChild(elem("span", "vcs-compare-text",
      "Select a second version to see what changed between them."));
    return box;
  }

  const [baseId, targetId] = vcsComparePair();
  const base = vcsSnapshotById(baseId);
  const target = vcsSnapshotById(targetId);
  head.appendChild(elem("span", "vcs-compare-title",
    `${(base && base.message) || "Version"} → ${(target && target.message) || "Version"}`));
  head.appendChild(close);
  box.appendChild(head);

  if (vcs.diffLoading) {
    box.appendChild(elem("span", "vcs-compare-text", "Comparing…"));
    return box;
  }
  if (!vcs.diff || !vcs.diff.ok) {
    box.appendChild(elem("span", "vcs-compare-error",
      (vcs.diff && vcs.diff.error) || "Could not compare these versions."));
    return box;
  }

  const diff = vcs.diff.diff || {};
  if (!diff.total) {
    box.appendChild(elem("span", "vcs-compare-text",
      "These versions are identical."));
    return box;
  }
  const chips = vcsCountChips(diff.counts);
  if (chips.childNodes.length) box.appendChild(chips);

  const list = elem("div", "vcs-change-list");
  for (const file of (diff.files || []).slice(0, 20)) {
    const row = elem("div", "vcs-change");
    row.appendChild(elem("span", `vcs-change-kind ${file.kind}`,
      file.kind === "added" ? "A" : file.kind === "modified" ? "M" : "D"));
    row.appendChild(elem("span", "vcs-change-path", file.path));
    if (file.size) row.appendChild(elem("span", "vcs-change-size",
      fmtSize(file.size)));
    list.appendChild(row);
  }
  if (list.childNodes.length) box.appendChild(list);
  const hidden = Math.max(0, (diff.total || 0) - 20);
  if (hidden) {
    box.appendChild(elem("span", "vcs-status-more",
      `+${hidden} more file${hidden === 1 ? "" : "s"}`));
  }
  return box;
}

function vcsSnapshotRow(snapshot, head) {
  const row = elem("div", "vcs-snapshot" + (snapshot.id === head ? " head" : ""));
  const main = elem("div", "vcs-snapshot-main");
  const title = elem("div", "vcs-snapshot-title");
  title.appendChild(elem("span", "vcs-snapshot-message", snapshot.message));
  if (snapshot.id === head) title.appendChild(elem("span", "vcs-badge", "base"));
  main.appendChild(title);
  // Separate text nodes let the translator localise "N files" even when the
  // date and size sit next to it in the same line.
  const meta = [vcsDate(snapshot.created),
                vcsFileCount(snapshot.files),
                snapshot.bytes ? fmtSize(snapshot.bytes) : ""].filter(Boolean);
  const metaLine = elem("span", "vcs-snapshot-meta");
  meta.forEach((part, index) => {
    if (index) metaLine.appendChild(document.createTextNode(" · "));
    metaLine.appendChild(document.createTextNode(part));
  });
  main.appendChild(metaLine);
  const delta = [];
  if (snapshot.added) delta.push(`+${snapshot.added}`);
  if (snapshot.modified) delta.push(`~${snapshot.modified}`);
  if (snapshot.removed) delta.push(`−${snapshot.removed}`);
  if (delta.length) {
    main.appendChild(elem("span", "vcs-snapshot-delta", delta.join("  ")));
  }
  row.appendChild(main);

  const actions = elem("div", "pane-actions vcs-snapshot-actions");
  const comparing = vcs.compare.includes(snapshot.id);
  const compare = elem("button", `btn ${comparing ? "primary" : "ghost"} sm`,
    comparing ? "Selected" : "Compare");
  compare.type = "button";
  compare.disabled = vcs.busy;
  compare.title = comparing
    ? "Remove this version from the comparison"
    : "Compare this version with another one";
  compare.addEventListener("click", () => toggleCompareVersion(snapshot.id));
  actions.appendChild(compare);

  const restore = elem("button", "btn ghost sm",
    vcs.pendingRestore === snapshot.id ? "Restore now?" : "Restore");
  restore.type = "button";
  restore.disabled = vcs.busy;
  restore.title = "Put the mods, configs and profile settings back to this version";
  restore.addEventListener("click", () => restoreVersion(snapshot.id));
  actions.appendChild(restore);

  const remove = elem("button", "btn danger sm",
    vcs.pendingDelete === snapshot.id ? "Delete now?" : "Delete");
  remove.type = "button";
  remove.disabled = vcs.busy;
  remove.title = "Remove this saved version";
  remove.addEventListener("click", () => deleteVersion(snapshot.id));
  actions.appendChild(remove);
  row.appendChild(actions);
  return row;
}

function renderBuildVersions() {
  const list = $("#vcs-list");
  const status = $("#vcs-status");
  const drive = $("#vcs-drive");
  const compareBox = $("#vcs-compare");
  if (!list || !status || !drive) return;
  clearTimeout(vcsArmTimer);

  list.replaceChildren();
  status.replaceChildren();
  drive.replaceChildren();
  if (compareBox) compareBox.replaceChildren();

  // Missing preconditions gate a control with an explanation instead of
  // greying it out; only a running task may disable it outright.
  const save = $("#btn-vcs-save");
  const input = $("#vcs-message");
  const refresh = $("#btn-vcs-refresh");
  if (save) {
    save.disabled = vcs.busy;
    gateControl(save, !S.instance ? "Select a build first." : "");
  }
  if (input) input.disabled = vcs.busy;
  if (refresh) {
    refresh.disabled = vcs.busy || vcs.loading;
    gateControl(refresh, !S.instance ? "Select a build first." : "");
  }

  if (!S.instance) {
    status.appendChild(vcsStatusCard());
    drive.appendChild(vcsDriveCard());
    const empty = elem("div", "pane-empty", "Select a build to see its versions.");
    list.appendChild(empty);
    return;
  }

  const data = vcs.data || vcsEmpty();
  status.appendChild(vcsStatusCard());
  drive.appendChild(vcsDriveCard());
  const compareCard = vcsCompareCard();
  if (compareCard && compareBox) compareBox.appendChild(compareCard);

  if (!data.snapshots.length) {
    list.appendChild(elem("div", "pane-empty",
      "Saved versions will appear here, newest first."));
  } else {
    for (const snapshot of data.snapshots) {
      list.appendChild(vcsSnapshotRow(snapshot, data.head));
    }
  }

  if (vcs.pendingRestore || vcs.pendingDelete) {
    vcsArmTimer = setTimeout(() => {
      vcs.pendingRestore = "";
      vcs.pendingDelete = "";
      renderBuildVersions();
    }, 5000);
  }
  const sub = $("#pane-versions-sub");
  if (sub) {
    sub.textContent = data.snapshots.length
      ? `${data.snapshots.length} saved version`
        + `${data.snapshots.length === 1 ? "" : "s"} — restore any of them at any time.`
      : "Save this build's mods and configs, then roll back at any time.";
  }
}

function applyVcsResult(result, fallback) {
  if (result && result.vcs) {
    vcs.data = result.vcs;
    vcs.slug = result.vcs.slug || vcs.slug;
  }
  renderBuildVersions();
  if (result && result.ok) {
    setStatus(result.message || fallback);
    return true;
  }
  if (result && result.cancelled) return false;
  setStatus((result && result.error) || fallback, true);
  return false;
}

async function loadVersionDiff() {
  if (vcs.compare.length !== 2) return;
  const [baseId, targetId] = vcsComparePair();
  const seq = ++vcs.diffSeq;
  vcs.diffLoading = true;
  vcs.diff = null;
  renderBuildVersions();
  let result;
  try {
    result = await call("vcs_diff", baseId, targetId);
  } finally {
    if (seq === vcs.diffSeq) vcs.diffLoading = false;
  }
  if (seq !== vcs.diffSeq) return;
  vcs.diff = result && result.ok
    ? result
    : { ok: false,
        error: (result && result.error) || "Could not compare these versions." };
  renderBuildVersions();
}

async function toggleCompareVersion(snapshotId) {
  if (!S.instance || vcs.busy || !snapshotId) return;
  const at = vcs.compare.indexOf(snapshotId);
  if (at >= 0) {
    vcs.compare.splice(at, 1);
  } else {
    vcs.compare.push(snapshotId);
    // More than two versions cannot be shown as one diff; the oldest
    // selection drops out so the next click always starts a new pair.
    if (vcs.compare.length > 2) vcs.compare.shift();
  }
  vcs.diff = null;
  vcs.diffSeq += 1;
  if (vcs.compare.length === 2) {
    await loadVersionDiff();
    return;
  }
  vcs.diffLoading = false;
  renderBuildVersions();
}

async function saveVersion() {
  if (!S.instance || vcs.busy) return;
  const input = $("#vcs-message");
  const message = input ? String(input.value || "").trim() : "";
  vcs.busy = true;
  vcs.pendingRestore = "";
  vcs.pendingDelete = "";
  renderBuildVersions();
  setStatus("Saving this build's files and settings…");
  let result;
  try {
    result = await call("vcs_snapshot", message);
  } finally {
    vcs.busy = false;
  }
  if (result && result.ok && input) input.value = "";
  applyVcsResult(result, "Version saved.");
}

async function restoreVersion(snapshotId) {
  if (!S.instance || vcs.busy || !snapshotId) return;
  if (vcs.pendingRestore !== snapshotId) {
    vcs.pendingRestore = snapshotId;
    vcs.pendingDelete = "";
    renderBuildVersions();
    return;
  }
  vcs.pendingRestore = "";
  vcs.busy = true;
  renderBuildVersions();
  setStatus("Restoring the selected version…");
  let result;
  try {
    result = await call("vcs_restore", snapshotId);
  } finally {
    vcs.busy = false;
  }
  if (result && result.ok) {
    if (result.state && typeof applyState === "function") {
      applyState(result.state);
    } else if (typeof refreshState === "function") {
      await refreshState();
    }
    // The files on disk changed; drop the cached contents so every pane
    // re-reads the restored mods and configs.
    detail.contents = null;
    if (typeof loadProfileContents === "function") loadProfileContents(true, true);
  }
  applyVcsResult(result, "Version restored.");
}

async function deleteVersion(snapshotId) {
  if (!S.instance || vcs.busy || !snapshotId) return;
  if (vcs.pendingDelete !== snapshotId) {
    vcs.pendingDelete = snapshotId;
    vcs.pendingRestore = "";
    renderBuildVersions();
    return;
  }
  vcs.pendingDelete = "";
  vcs.busy = true;
  renderBuildVersions();
  let result;
  try {
    result = await call("vcs_delete", snapshotId);
  } finally {
    vcs.busy = false;
  }
  if (result && result.ok) {
    vcs.compare = vcs.compare.filter((id) => id !== snapshotId);
    vcs.diff = null;
    vcs.diffSeq += 1;
  }
  applyVcsResult(result, "Version deleted.");
}

async function connectVersionFolder() {
  if (vcs.busy) return;
  vcs.busy = true;
  renderBuildVersions();
  let result;
  try {
    result = await call("vcs_connect");
  } finally {
    vcs.busy = false;
  }
  if (result && result.ok && result.state && typeof applyState === "function") {
    applyState(result.state);
  }
  applyVcsResult(result, "Sync folder connected.");
}

async function syncVersions() {
  if (!S.instance || vcs.busy) return;
  vcs.busy = true;
  renderBuildVersions();
  setStatus("Uploading saved versions…");
  let result;
  try {
    result = await call("vcs_sync", S.instance.slug || "");
  } finally {
    vcs.busy = false;
  }
  applyVcsResult(result, "Versions uploaded.");
}

async function pullVersions() {
  if (!S.instance || vcs.busy) return;
  vcs.busy = true;
  renderBuildVersions();
  setStatus("Importing versions from the sync folder…");
  let result;
  try {
    result = await call("vcs_pull", S.instance.slug || "");
  } finally {
    vcs.busy = false;
  }
  applyVcsResult(result, "Versions imported.");
}

function initVersions() {
  const save = $("#btn-vcs-save");
  if (!save || save.dataset.wired) return;
  save.dataset.wired = "1";
  save.addEventListener("click", saveVersion);
  const refresh = $("#btn-vcs-refresh");
  if (refresh) refresh.addEventListener("click", () => loadBuildVersions(true));
  const input = $("#vcs-message");
  if (input) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveVersion();
      }
    });
  }
}

initVersions();
