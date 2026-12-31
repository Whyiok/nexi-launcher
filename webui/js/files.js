"use strict";

/* File browser for the selected profile. Folders are navigated in place; text
   files (JSON, logs, configs) open in an in-launcher viewer and can be edited,
   renamed or moved to the launcher trash. Every change can be undone with the
   Undo button or Ctrl+Z. */

const filesView = {
  slug: "",
  path: "",
  entries: [],
  size: 0,
  loading: false,
  error: "",
  truncated: false,
  file: null,
  editing: false,
  search: null,
  undo: { count: 0, label: "" },
  redo: { count: 0, label: "" },
  request: 0,
};

let filesMenu = null;
let filesMenuEntry = null;
let filesDialog = null;
let filesImportTarget = null;

function formatFileSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  if (size < 1024 * 1024 * 1024 * 1024) {
    return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${(size / (1024 * 1024 * 1024 * 1024)).toFixed(2)} TB`;
}

function fileKindLabel(entry) {
  if (entry.dir) return "Folder";
  const name = String(entry.name || "");
  const dot = name.lastIndexOf(".");
  const suffix = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (entry.kind === "image") return suffix ? suffix.toUpperCase() : "Image";
  if (entry.kind === "text") {
    if (suffix === "json" || suffix === "json5") return "JSON";
    if (suffix === "log") return "Log";
    if (suffix === "md") return "Markdown";
    return "Text";
  }
  return suffix ? suffix.toUpperCase() : "File";
}

function filesCrumbList(path) {
  const parts = String(path || "").split("/").filter(Boolean);
  const crumbs = [{
    label: S.instance ? S.instance.name : "Profile",
    path: "",
  }];
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function renderCrumbButtons(host, crumbs) {
  host.replaceChildren();
  crumbs.forEach((crumb, index) => {
    if (index > 0) {
      const sep = elem("span", "files-crumb-sep", "›");
      sep.setAttribute("aria-hidden", "true");
      host.appendChild(sep);
    }
    const button = elem("button", "files-crumb", crumb.label);
    button.type = "button";
    button.dataset.filesPath = crumb.path;
    if (index === crumbs.length - 1) {
      button.classList.add("current");
      button.setAttribute("aria-current", "location");
    }
    host.appendChild(button);
  });
}

function renderFilesCrumbs(host) {
  renderCrumbButtons(host, filesCrumbList(filesView.path));
}

function filesSubText() {
  if (filesView.loading) return "Reading…";
  if (filesView.error) return filesView.error;
  const count = filesView.entries.length;
  const folders = filesView.entries.filter((entry) => entry.dir).length;
  const files = count - folders;
  const parts = [];
  if (folders) parts.push(`${folders} folder${folders === 1 ? "" : "s"}`);
  parts.push(`${files} file${files === 1 ? "" : "s"}`);
  return (filesView.path ? filesView.path : "Profile folder")
    + ` — ${parts.join(", ")} — ${formatFileSize(filesView.size)}`
    + (filesView.truncated ? " — first 800 shown" : "");
}

function applyFilesHistory(info) {
  if (!info) return;
  filesView.undo = { count: Number(info.count) || 0,
                     label: info.label || "" };
  filesView.redo = { count: Number(info.redo_count) || 0,
                     label: info.redo_label || "" };
}

function syncFilesUndo() {
  const undo = $("#btn-files-undo");
  if (undo) {
    const count = filesView.undo ? filesView.undo.count : 0;
    undo.disabled = !count;
    undo.title = count
      ? `Undo ${filesView.undo.label || "the last change"} (Ctrl+Z)`
      : "Nothing to undo";
  }
  const redo = $("#btn-files-redo");
  if (redo) {
    const count = filesView.redo ? filesView.redo.count : 0;
    redo.disabled = !count;
    redo.title = count
      ? `Redo ${filesView.redo.label || "the last change"} (Ctrl+Shift+Z)`
      : "Nothing to redo";
  }
}

function markFilesChange(label) {
  filesView.undo.count += 1;
  filesView.undo.label = label;
  // A new change makes any undone step unreachable, like a text editor.
  filesView.redo.count = 0;
  filesView.redo.label = "";
}

function renderFiles() {
  const crumbs = $("#files-crumbs");
  const list = $("#files-list");
  const viewer = $("#file-viewer");
  if (!crumbs || !list || !viewer) return;

  renderFilesCrumbs(crumbs);
  const file = filesView.file;
  viewer.classList.toggle("hidden", !file);
  list.classList.toggle("hidden", !!file);

  const sub = $("#pane-files-sub");
  if (sub) sub.textContent = filesSubText();
  syncFilesUndo();

  if (file) {
    renderFileViewer(file);
    return;
  }

  list.replaceChildren();
  if (filesView.search) {
    renderFilesSearch(list);
    return;
  }
  if (filesView.loading) {
    list.appendChild(elem("div", "pane-empty", "Reading the profile folder…"));
    return;
  }
  if (filesView.error) {
    list.appendChild(elem("div", "pane-empty", filesView.error));
    return;
  }
  if (!filesView.entries.length) {
    list.appendChild(elem("div", "pane-empty", "This folder is empty."));
    return;
  }
  for (const entry of filesView.entries) {
    const row = elem("button", "file-row");
    row.type = "button";
    row.dataset.path = entry.path;
    row.dataset.dir = entry.dir ? "1" : "0";
    row.appendChild(iconNode(entry.dir ? "i-folder" : "i-file"));
    const text = elem("div", "file-row-text");
    text.appendChild(elem("span", "file-row-name", entry.name));
    text.appendChild(elem("span", "file-row-meta",
      entry.dir ? `Folder — ${formatFileSize(entry.size)}` : `${fileKindLabel(entry)} · ${formatFileSize(entry.size)}`));
    row.appendChild(text);
    row.appendChild(elem("span", "file-row-open",
      entry.dir ? "Open" : (entry.kind === "text" ? "View" : "Open externally")));
    list.appendChild(row);
  }
}

function renderFilesSearch(list) {
  const search = filesView.search;
  if (!search) return;
  if (search.loading) {
    list.appendChild(elem("div", "pane-empty",
      `Searching for “${search.query}”…`));
    return;
  }
  if (search.error) {
    list.appendChild(elem("div", "pane-empty", search.error));
    return;
  }
  if (!search.items.length) {
    list.appendChild(elem("div", "pane-empty",
      `Nothing matches “${search.query}”.`));
    return;
  }
  for (const entry of search.items) {
    const row = elem("button", "file-row");
    row.type = "button";
    row.dataset.path = entry.path;
    row.dataset.dir = entry.dir ? "1" : "0";
    row.appendChild(iconNode(entry.dir ? "i-folder" : "i-file"));
    const text = elem("div", "file-row-text");
    text.appendChild(elem("span", "file-row-name", entry.name));
    const where = entry.path.includes("/")
      ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "profile root";
    text.appendChild(elem("span", "file-row-meta",
      entry.snippet ? `${where} · ${entry.snippet}` : where));
    row.appendChild(text);
    row.appendChild(elem("span", "file-row-open",
      entry.dir ? "Open" : (entry.kind === "text" ? "View" : "Open externally")));
    list.appendChild(row);
  }
  if (search.truncated) {
    list.appendChild(elem("div", "pane-empty",
      "Showing the first results — narrow the search to see more."));
  }
}

async function searchProfileFiles(query) {
  const text = String(query || "").trim();
  if (text.length < 2) {
    filesView.search = null;
    renderFiles();
    return;
  }
  filesView.search = { query: text, items: [], loading: true, error: "" };
  filesView.file = null;
  filesView.editing = false;
  renderFiles();
  const result = await filesCall("profile_files_search", text, filesView.path);
  if (!filesView.search || filesView.search.query !== text) return;
  filesView.search.loading = false;
  if (!result.ok) {
    filesView.search.error = result.error || "Could not search the profile.";
  } else {
    filesView.search.items = Array.isArray(result.items) ? result.items : [];
    filesView.search.truncated = !!result.truncated;
  }
  renderFiles();
}

function clearFilesSearch() {
  filesView.search = null;
  const input = $("#files-search-input");
  if (input) input.value = "";
  renderFiles();
}

/* Copy picked files from the computer into the folder open in the Files tab. */
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || "");
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function importPickedFiles(files, folder = filesView.path) {
  const picked = Array.from(files || []);
  if (!picked.length) return;
  if (!S.instance) {
    setStatus("Select a profile first.", true);
    return;
  }
  const limit = 128 * 1024 * 1024;
  const failed = [];
  let added = 0;
  for (const file of picked) {
    if (file.size > limit) {
      failed.push(`${file.name}: larger than 128 MB`);
      continue;
    }
    let data = "";
    try {
      data = await readFileAsBase64(file);
    } catch (error) {
      failed.push(`${file.name}: could not be read`);
      continue;
    }
    const result = await filesCall("profile_file_import", folder, file.name,
                                   data);
    if (result.ok) added += 1;
    else failed.push(`${file.name}: ${result.error || "failed"}`);
  }
  await afterFilesChange();
  if (failed.length) {
    setStatus(`Added ${added} file(s). ${failed[0]}`, true);
  } else {
    setStatus(`Added ${added} file(s).`);
  }
}

function renderFileViewer(file) {
  const crumbs = $("#file-viewer-crumbs");
  const meta = $("#file-viewer-meta");
  const body = $("#file-viewer-body");
  const editor = $("#file-editor");
  const copy = $("#btn-file-copy");
  const external = $("#btn-file-open-external");
  const edit = $("#btn-file-edit");
  const save = $("#btn-file-save");
  const cancel = $("#btn-file-cancel");
  if (!crumbs || !meta || !body) return;

  const editable = !file.loading && !file.error && file.kind === "text";
  // The full path as breadcrumbs: build, folders, then the file itself.
  renderCrumbButtons(crumbs, filesCrumbList(file.path));
  meta.textContent = file.loading
    ? "Reading…"
    : (file.error ? "Not readable"
      : `${formatFileSize(file.size)}${filesView.editing ? " · editing" : " · text"}`);
  body.classList.toggle("error", !!file.error);
  body.textContent = file.loading
    ? "Reading…"
    : (file.error || file.text || "");
  body.classList.toggle("hidden", filesView.editing);
  if (editor) {
    editor.classList.toggle("hidden", !filesView.editing);
    if (filesView.editing && editor.value !== file.text) {
      editor.value = file.text || "";
    }
    editor.readOnly = !!file.loading;
  }
  if (copy) copy.disabled = file.loading || !!file.error || !file.text;
  if (external) external.disabled = false;
  if (edit) edit.hidden = !editable || filesView.editing;
  if (save) save.hidden = !filesView.editing;
  if (cancel) cancel.hidden = !filesView.editing;
}

async function loadFiles(path, force = false) {
  if (!S.instance) {
    filesView.entries = [];
    filesView.size = 0;
    filesView.error = "Select a profile first.";
    filesView.loading = false;
    filesView.file = null;
    renderFiles();
    return;
  }
  const request = ++filesView.request;
  filesView.loading = true;
  filesView.error = "";
  filesView.file = null;
  filesView.editing = false;
  renderFiles();

  let result = null;
  try {
    result = await call("profile_files", path || "");
  } catch (error) {
    result = { ok: false, error: String(error) };
  }
  if (request !== filesView.request) return;
  filesView.loading = false;
  if (!result || !result.ok) {
    filesView.error = (result && result.error)
      || "Could not read the profile folder.";
    filesView.entries = [];
    filesView.size = 0;
    renderFiles();
    return;
  }
  filesView.path = result.path || "";
  filesView.entries = Array.isArray(result.entries) ? result.entries : [];
  filesView.size = Number(result.size) || 0;
  filesView.truncated = !!result.truncated;
  if (result.undo) applyFilesHistory(result.undo);
  renderFiles();
}

function openFilesPane(force = false) {
  if (!S.instance) {
    filesView.slug = "";
    filesView.path = "";
    filesView.entries = [];
    filesView.size = 0;
    filesView.error = "Select a profile first.";
    filesView.loading = false;
    filesView.file = null;
    filesView.editing = false;
    renderFiles();
    return;
  }
  if (filesView.slug !== S.instance.slug) {
    filesView.slug = S.instance.slug;
    filesView.path = "";
    filesView.size = 0;
    filesView.file = null;
    filesView.editing = false;
  }
  loadFiles(filesView.path, force);
}

async function readProfileFile(entry) {
  const request = ++filesView.request;
  filesView.editing = false;
  filesView.file = {
    name: entry.name,
    path: entry.path,
    size: entry.size,
    kind: entry.kind,
    text: "",
    error: "",
    loading: true,
  };
  renderFiles();
  let result = null;
  try {
    result = await call("profile_file_read", entry.path);
  } catch (error) {
    result = { ok: false, error: String(error) };
  }
  if (request !== filesView.request || !filesView.file) return;
  filesView.file.loading = false;
  if (!result || !result.ok) {
    filesView.file.error = (result && result.error)
      || "Could not read this file.";
  } else {
    filesView.file.text = String(result.text || "");
    filesView.file.size = Number(result.size) || filesView.file.size;
  }
  renderFiles();
}

function openProfileEntry(entry) {
  if (!entry) return;
  if (entry.dir) {
    filesView.file = null;
    filesView.editing = false;
    filesView.search = null;
    const input = $("#files-search-input");
    if (input) input.value = "";
    loadFiles(entry.path);
    return;
  }
  if (entry.kind === "text") {
    readProfileFile(entry);
    return;
  }
  openProfileFileExternal(entry.path);
}

async function openProfileFileExternal(path) {
  let result = null;
  try {
    result = await call("profile_file_open", path || "");
  } catch (error) {
    result = { ok: false, error: String(error) };
  }
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not open the file.", true);
  }
}

async function copyViewedFile() {
  const file = filesView.file;
  if (!file || !file.text) return;
  await copyFilesText(file.text, `Copied ${file.name} to the clipboard.`);
}

async function copyFilesText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    setStatus(message);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    setStatus(ok ? message : "Could not copy to the clipboard.", !ok);
  }
}

/* ------------------------------------------------------------- dialog --- */

function filesDialogOpen({ title, text = "", input = null, ok = "Save",
                           danger = false, onOk }) {
  if (!filesDialog) filesDialog = $("#files-dialog");
  if (!filesDialog) return;
  const titleNode = $("#files-dialog-title");
  const textNode = $("#files-dialog-text");
  const inputNode = $("#files-dialog-input");
  const okBtn = $("#files-dialog-ok");
  if (!titleNode || !textNode || !inputNode || !okBtn) return;

  titleNode.textContent = title;
  textNode.textContent = text;
  textNode.classList.toggle("hidden", !text);
  inputNode.classList.toggle("hidden", input === null);
  inputNode.value = input === null ? "" : input;
  okBtn.textContent = ok;
  okBtn.classList.toggle("danger", !!danger);
  filesDialog.dataset.mode = "dialog";
  filesDialog.classList.remove("hidden");
  filesDialog._onOk = onOk || null;

  if (input !== null) {
    inputNode.focus();
    const dot = input.lastIndexOf(".");
    if (dot > 0) inputNode.setSelectionRange(0, dot);
    else inputNode.select();
  } else {
    okBtn.focus();
  }
}

function filesDialogClose() {
  if (!filesDialog) filesDialog = $("#files-dialog");
  if (!filesDialog) return;
  filesDialog.classList.add("hidden");
  filesDialog._onOk = null;
}

function filesDialogConfirm() {
  if (!filesDialog) return;
  const handler = filesDialog._onOk;
  if (typeof handler === "function") handler();
}

/* --------------------------------------------------------- context menu - */

function ensureFilesMenu() {
  if (filesMenu) return filesMenu;
  filesMenu = document.createElement("div");
  filesMenu.className = "ctx-menu";
  filesMenu.id = "files-menu";
  filesMenu.setAttribute("role", "menu");
  document.body.appendChild(filesMenu);
  return filesMenu;
}

function hideFilesMenu() {
  filesMenuEntry = null;
  if (filesMenu) filesMenu.classList.remove("open");
}

function filesMenuItem({ label, icon, danger, disabled, onClick }) {
  const button = elem("button", "ctx-item", null);
  button.type = "button";
  button.setAttribute("role", "menuitem");
  if (danger) button.classList.add("danger");
  button.disabled = !!disabled;
  if (icon) button.appendChild(iconNode(icon));
  button.appendChild(elem("span", null, label));
  button.addEventListener("click", () => {
    hideFilesMenu();
    onClick();
  });
  return button;
}

function showFilesMenu(x, y, entry) {
  const menu = ensureFilesMenu();
  filesMenuEntry = entry || null;
  menu.replaceChildren();

  if (entry) {
    if (entry.dir) {
      menu.appendChild(filesMenuItem({
        label: "Open", icon: "i-folder",
        onClick: () => openProfileEntry(entry),
      }));
      menu.appendChild(filesMenuItem({
        label: "New folder here", icon: "i-folder",
        onClick: () => createFolder(entry.path),
      }));
      menu.appendChild(filesMenuItem({
        label: "New file here", icon: "i-file",
        onClick: () => createFile(entry.path),
      }));
      menu.appendChild(filesMenuItem({
        label: "Add files here…", icon: "i-import",
        onClick: () => {
          filesImportTarget = entry.path;
          const input = $("#files-add-input");
          if (input) input.click();
        },
      }));
    } else {
      menu.appendChild(filesMenuItem({
        label: entry.kind === "text" ? "Open" : "Open externally",
        icon: "i-file",
        onClick: () => openProfileEntry(entry),
      }));
      if (entry.kind === "text") {
        menu.appendChild(filesMenuItem({
          label: "Edit", icon: "i-file",
          onClick: () => {
            readProfileFile(entry).then(() => {
              if (filesView.file) startEditingFile();
            });
          },
        }));
      }
    }
    menu.appendChild(elem("div", "ctx-sep"));
    menu.appendChild(filesMenuItem({
      label: "Rename…", icon: "i-edit",
      onClick: () => renameEntry(entry),
    }));
    menu.appendChild(filesMenuItem({
      label: "Copy path", icon: "i-copy",
      onClick: () => copyFilesText(entry.path,
        `Copied ${entry.path} to the clipboard.`),
    }));
    menu.appendChild(filesMenuItem({
      label: "Open in Explorer", icon: "i-folder",
      onClick: () => openProfileFileExternal(entry.path),
    }));
    menu.appendChild(elem("div", "ctx-sep"));
    menu.appendChild(filesMenuItem({
      label: "Delete", icon: "i-trash", danger: true,
      onClick: () => deleteEntry(entry),
    }));
  } else {
    menu.appendChild(filesMenuItem({
      label: "New folder", icon: "i-folder",
      onClick: () => createFolder(filesView.path),
    }));
    menu.appendChild(filesMenuItem({
      label: "New file", icon: "i-file",
      onClick: () => createFile(filesView.path),
    }));
    menu.appendChild(filesMenuItem({
      label: "Add files here…", icon: "i-import",
      onClick: () => {
        filesImportTarget = filesView.path;
        const input = $("#files-add-input");
        if (input) input.click();
      },
    }));
    menu.appendChild(elem("div", "ctx-sep"));
    menu.appendChild(filesMenuItem({
      label: "Refresh", icon: "i-refresh",
      onClick: () => openFilesPane(true),
    }));
    menu.appendChild(filesMenuItem({
      label: "Undo", icon: "i-undo",
      disabled: !filesView.undo.count,
      onClick: undoFilesChange,
    }));
    menu.appendChild(filesMenuItem({
      label: "Redo", icon: "i-redo",
      disabled: !filesView.redo.count,
      onClick: redoFilesChange,
    }));
  }

  menu.classList.add("open");
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

/* ------------------------------------------------------------ actions --- */

async function filesCall(method, ...args) {
  let result = null;
  try {
    result = await call(method, ...args);
  } catch (error) {
    result = { ok: false, error: String(error) };
  }
  return result || { ok: false, error: "The launcher did not respond." };
}

async function afterFilesChange({ closeViewer = false, path = null } = {}) {
  if (closeViewer) {
    filesView.file = null;
    filesView.editing = false;
  }
  await loadFiles(path === null ? filesView.path : path);
}

function startEditingFile() {
  if (!filesView.file || filesView.file.error) return;
  filesView.editing = true;
  renderFiles();
  const editor = $("#file-editor");
  if (editor) editor.focus();
}

function cancelEditingFile() {
  filesView.editing = false;
  renderFiles();
}

async function saveEditingFile() {
  const file = filesView.file;
  const editor = $("#file-editor");
  if (!file || !editor) return;
  if (editor.value === file.text) {
    filesView.editing = false;
    renderFiles();
    return;
  }
  const result = await filesCall("profile_file_write", file.path, editor.value);
  if (!result.ok) {
    setStatus(result.error || "Could not save the file.", true);
    return;
  }
  file.text = editor.value;
  file.size = Number(result.size) || file.text.length;
  filesView.editing = false;
  markFilesChange(`edit ${file.name}`);
  renderFiles();
  setStatus(`Saved ${file.name}.`);
}

async function undoFilesChange() {
  if (!filesView.undo.count) {
    setStatus("Nothing to undo.");
    return;
  }
  const result = await filesCall("profile_file_undo");
  if (!result.ok) {
    setStatus(result.error || "Could not undo the last change.", true);
    return;
  }
  applyFilesHistory(result.undo);
  setStatus(result.message || "Undone.");
  // The current folder may have been the one that was renamed or removed.
  await afterFilesChange({ closeViewer: false });
}

async function redoFilesChange() {
  if (!filesView.redo.count) {
    setStatus("Nothing to redo.");
    return;
  }
  const result = await filesCall("profile_file_redo");
  if (!result.ok) {
    setStatus(result.error || "Could not redo the last change.", true);
    return;
  }
  applyFilesHistory(result.undo);
  setStatus(result.message || "Redone.");
  await afterFilesChange({ closeViewer: false });
}

function renameEntry(entry) {
  filesDialogOpen({
    title: "Rename",
    text: entry.dir ? "Rename this folder." : "Rename this file.",
    input: entry.name,
    ok: "Rename",
    onOk: async () => {
      const input = $("#files-dialog-input");
      const name = input ? input.value.trim() : "";
      if (!name || name === entry.name) {
        filesDialogClose();
        return;
      }
      filesDialogClose();
      const result = await filesCall("profile_file_rename", entry.path, name);
      if (!result.ok) {
        setStatus(result.error || "Could not rename the item.", true);
        return;
      }
      markFilesChange(`rename ${name}`);
      setStatus(`Renamed to ${name}.`);
      await afterFilesChange({
        closeViewer: filesView.file && filesView.file.path === entry.path,
      });
    },
  });
}

function deleteEntry(entry) {
  filesDialogOpen({
    title: entry.dir ? "Delete folder?" : "Delete file?",
    text: `“${entry.name}” will be moved to the launcher trash. `
      + "You can restore it with Undo.",
    ok: "Delete",
    danger: true,
    onOk: async () => {
      filesDialogClose();
      const result = await filesCall("profile_file_delete", entry.path);
      if (!result.ok) {
        setStatus(result.error || "Could not delete the item.", true);
        return;
      }
      markFilesChange(`delete ${entry.name}`);
      setStatus(`Deleted ${entry.name}. Press Ctrl+Z to undo.`);
      await afterFilesChange({
        closeViewer: filesView.file && filesView.file.path === entry.path,
      });
    },
  });
}

function createFolder(parentPath) {
  filesDialogOpen({
    title: "New folder",
    input: "New folder",
    ok: "Create",
    onOk: async () => {
      const input = $("#files-dialog-input");
      const name = input ? input.value.trim() : "";
      filesDialogClose();
      if (!name) return;
      const result = await filesCall("profile_file_mkdir", parentPath, name);
      if (!result.ok) {
        setStatus(result.error || "Could not create the folder.", true);
        return;
      }
      markFilesChange(`create ${name}`);
      setStatus(`Created ${name}.`);
      await afterFilesChange({ closeViewer: true, path: parentPath });
    },
  });
}

function createFile(parentPath) {
  filesDialogOpen({
    title: "New file",
    text: "Create an empty text file (for example options.txt).",
    input: "new-file.txt",
    ok: "Create",
    onOk: async () => {
      const input = $("#files-dialog-input");
      const name = input ? input.value.trim() : "";
      filesDialogClose();
      if (!name) return;
      const result = await filesCall("profile_file_create", parentPath, name);
      if (!result.ok) {
        setStatus(result.error || "Could not create the file.", true);
        return;
      }
      markFilesChange(`create ${name}`);
      setStatus(`Created ${name}.`);
      await afterFilesChange({ closeViewer: true, path: parentPath });
    },
  });
}

/* --------------------------------------------------------------- trash --- */

async function renderFilesTrash() {
  const host = $("#files-trash-list");
  if (!host) return;
  host.replaceChildren();
  const result = await filesCall("profile_trash");
  if (!result.ok) {
    host.appendChild(elem("p", "files-dialog-text", result.error
      || "Could not read the trash."));
    return;
  }
  const items = Array.isArray(result.items) ? result.items : [];
  if (!items.length) {
    host.appendChild(elem("p", "files-dialog-text",
      "The trash is empty. Deleted files stay here for 7 days."));
    return;
  }
  for (const item of items) {
    const row = elem("div", "files-trash-row");
    const text = elem("div", "files-trash-text");
    const name = elem("span", "files-trash-name", item.name || "?");
    if (item.is_dir) {
      const tag = elem("span", "files-trash-tag", "folder");
      name.appendChild(tag);
    }
    const meta = elem("span", "hint",
      `${item.path || item.name} · deleted ${formatTrashDate(item.deleted)}`);
    text.append(name, meta);
    row.appendChild(text);
    if (item.restorable !== false) {
      const restore = elem("button", "btn ghost sm", "Restore");
      restore.type = "button";
      restore.addEventListener("click", () => restoreTrashItem(item));
      row.appendChild(restore);
    } else {
      row.appendChild(elem("span", "hint", "other profile"));
    }
    host.appendChild(row);
  }
}

function formatTrashDate(value) {
  const date = new Date((Number(value) || 0) * 1000);
  if (Number.isNaN(date.getTime())) return "recently";
  return date.toLocaleDateString(undefined,
    { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

async function openFilesTrash() {
  const panel = $("#files-trash");
  if (!panel) return;
  panel.classList.remove("hidden");
  await renderFilesTrash();
}

function closeFilesTrash() {
  const panel = $("#files-trash");
  if (panel) panel.classList.add("hidden");
}

async function restoreTrashItem(item) {
  const result = await filesCall("profile_trash_restore", item.id);
  if (!result.ok) {
    setStatus(result.error || "Could not restore that file.", true);
    return;
  }
  setStatus(`Restored ${item.name}.`);
  await renderFilesTrash();
  await loadFiles(filesView.path, true);
}

async function emptyFilesTrash() {
  const result = await filesCall("profile_trash_empty");
  if (!result.ok) {
    setStatus(result.error || "Could not empty the trash.", true);
    return;
  }
  setStatus("Trash emptied.");
  await renderFilesTrash();
}

/* --------------------------------------------------------------- bind --- */

function filesPaneActive() {
  return typeof screen !== "undefined" && screen === "profiles"
    && typeof detail !== "undefined" && detail.pane === "files";
}

function bindFiles() {
  const list = $("#files-list");
  const crumbs = $("#files-crumbs");
  if (!list || !crumbs) return;

  list.addEventListener("click", (event) => {
    const row = event.target.closest(".file-row");
    if (!row) return;
    const source = filesView.search ? filesView.search.items : filesView.entries;
    const entry = source.find((item) => item.path === row.dataset.path);
    openProfileEntry(entry);
  });
  list.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const row = event.target.closest(".file-row");
    const source = filesView.search ? filesView.search.items : filesView.entries;
    const entry = row
      ? source.find((item) => item.path === row.dataset.path)
      : null;
    showFilesMenu(event.clientX, event.clientY, entry || null);
  });

  crumbs.addEventListener("click", (event) => {
    const button = event.target.closest("[data-files-path]");
    if (!button || button.classList.contains("current")) return;
    filesView.file = null;
    filesView.editing = false;
    filesView.search = null;
    const input = $("#files-search-input");
    if (input) input.value = "";
    loadFiles(button.dataset.filesPath || "");
  });

  const searchInput = $("#files-search-input");
  if (searchInput) {
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        searchProfileFiles(searchInput.value);
      } else if (event.key === "Escape") {
        searchInput.value = "";
        filesView.search = null;
        renderFiles();
      }
    });
    searchInput.addEventListener("input", () => {
      const clear = $("#btn-files-search-clear");
      if (clear) clear.classList.toggle("hidden", !searchInput.value);
    });
  }
  const searchClear = $("#btn-files-search-clear");
  if (searchClear) {
    searchClear.addEventListener("click", () => {
      const input = $("#files-search-input");
      if (input) input.value = "";
      searchClear.classList.add("hidden");
      clearFilesSearch();
    });
  }

  const refresh = $("#btn-files-refresh");
  if (refresh) refresh.addEventListener("click", () => openFilesPane(true));
  const folder = $("#btn-files-open-folder");
  if (folder) {
    folder.addEventListener("click", () => openProfileFileExternal(filesView.path));
  }
  const undo = $("#btn-files-undo");
  if (undo) undo.addEventListener("click", undoFilesChange);
  const redo = $("#btn-files-redo");
  if (redo) redo.addEventListener("click", redoFilesChange);
  const newFolder = $("#btn-files-new-folder");
  if (newFolder) {
    newFolder.addEventListener("click", () => createFolder(filesView.path));
  }
  const addBtn = $("#btn-files-add");
  const addInput = $("#files-add-input");
  if (addBtn && addInput) {
    addBtn.addEventListener("click", () => {
      filesImportTarget = null;
      addInput.click();
    });
    addInput.addEventListener("change", () => {
      const folder = filesImportTarget === null
        ? filesView.path : filesImportTarget;
      filesImportTarget = null;
      importPickedFiles(addInput.files, folder);
      addInput.value = "";
    });
  }
  const trashBtn = $("#btn-files-trash");
  if (trashBtn) trashBtn.addEventListener("click", openFilesTrash);
  const trashClose = $("#btn-files-trash-close");
  if (trashClose) trashClose.addEventListener("click", closeFilesTrash);
  const trashEmpty = $("#btn-files-trash-empty");
  if (trashEmpty) trashEmpty.addEventListener("click", emptyFilesTrash);
  const trashPanel = $("#files-trash");
  if (trashPanel) {
    trashPanel.addEventListener("click", (event) => {
      if (event.target === trashPanel) closeFilesTrash();
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const panel = $("#files-trash");
    if (panel && !panel.classList.contains("hidden")) closeFilesTrash();
  });

  const viewerCrumbs = $("#file-viewer-crumbs");
  if (viewerCrumbs) {
    viewerCrumbs.addEventListener("click", (event) => {
      const button = event.target.closest("[data-files-path]");
      if (!button || button.classList.contains("current")) return;
      filesView.file = null;
      filesView.editing = false;
      filesView.search = null;
      const input = $("#files-search-input");
      if (input) input.value = "";
      loadFiles(button.dataset.filesPath || "");
    });
  }
  const copy = $("#btn-file-copy");
  if (copy) copy.addEventListener("click", copyViewedFile);
  const external = $("#btn-file-open-external");
  if (external) {
    external.addEventListener("click", () => {
      if (filesView.file) openProfileFileExternal(filesView.file.path);
    });
  }
  const edit = $("#btn-file-edit");
  if (edit) edit.addEventListener("click", startEditingFile);
  const save = $("#btn-file-save");
  if (save) save.addEventListener("click", saveEditingFile);
  const cancel = $("#btn-file-cancel");
  if (cancel) cancel.addEventListener("click", cancelEditingFile);

  const dialogOk = $("#files-dialog-ok");
  if (dialogOk) dialogOk.addEventListener("click", filesDialogConfirm);
  const dialogCancel = $("#files-dialog-cancel");
  if (dialogCancel) dialogCancel.addEventListener("click", filesDialogClose);
  const dialogInput = $("#files-dialog-input");
  if (dialogInput) {
    dialogInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        filesDialogConfirm();
      }
    });
  }
  const dialog = $("#files-dialog");
  if (dialog) {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) filesDialogClose();
    });
  }

  document.addEventListener("mousedown", (event) => {
    if (!filesMenu || !filesMenu.classList.contains("open")) return;
    if (filesMenu.contains(event.target)) return;
    hideFilesMenu();
  });
  window.addEventListener("resize", hideFilesMenu);
  window.addEventListener("blur", hideFilesMenu);

  document.addEventListener("keydown", (event) => {
    if (!filesPaneActive()) return;
    if (event.key === "Escape") {
      if (filesMenu && filesMenu.classList.contains("open")) {
        hideFilesMenu();
        event.preventDefault();
        return;
      }
      const dialog = $("#files-dialog");
      if (dialog && !dialog.classList.contains("hidden")) {
        filesDialogClose();
        event.preventDefault();
        return;
      }
      if (filesView.editing) {
        cancelEditingFile();
        event.preventDefault();
        return;
      }
    }
    const mod = event.ctrlKey || event.metaKey;
    if (!mod) return;
    const target = event.target;
    const typing = target && (target.tagName === "INPUT"
      || target.tagName === "TEXTAREA" || target.isContentEditable);

    if (event.code === "KeyZ" && !event.shiftKey && !typing) {
      event.preventDefault();
      undoFilesChange();
      return;
    }
    if ((event.code === "KeyZ" && event.shiftKey && !typing)
        || (event.code === "KeyY" && !typing)) {
      event.preventDefault();
      redoFilesChange();
      return;
    }
    if (event.code === "KeyS" && filesView.editing) {
      event.preventDefault();
      saveEditingFile();
      return;
    }
    if (event.code === "KeyA" && !typing && filesView.file
        && !filesView.editing) {
      const body = $("#file-viewer-body");
      if (body) {
        event.preventDefault();
        const range = document.createRange();
        range.selectNodeContents(body);
        const selection = window.getSelection();
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
    }
  });
}
