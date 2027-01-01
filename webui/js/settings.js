"use strict";

/* ------------------------------------------------------ settings sections */

/* ------------------------------------------------ settings: build templates */

let settingsTemplates = [];
let settingsTemplatesLoaded = false;
let templateRenameId = "";
let templateSaveFor = "";

function setTemplateStatus(text, isError = false) {
  const node = $("#template-status");
  if (!node) return;
  node.textContent = text || "";
  node.classList.toggle("error", !!isError);
}

function loadSettingsTemplates() {
  call("build_templates").then((result) => {
    settingsTemplates = result.templates || [];
    settingsTemplatesLoaded = true;
    templates.list = settingsTemplates;
    templates.loaded = true;
    renderSettingsTemplates();
  });
}

function renderSettingsTemplates() {
  const list = $("#settings-template-list");
  if (!list) return;
  const saveName = $("#template-save-name");
  const saveInput = $("#template-save-input");
  const saveBtn = $("#btn-template-save");
  if (saveName) {
    saveName.textContent = S.instance
      ? (S.instance.name || "Selected build")
      : "No build selected";
  }
  if (saveBtn) saveBtn.disabled = !S.instance;
  if (saveInput) {
    saveInput.disabled = !S.instance;
    if (S.instance) {
      const slug = S.instance.slug || "";
      if (templateSaveFor !== slug && document.activeElement !== saveInput) {
        saveInput.value = S.instance.name || "";
      }
      templateSaveFor = slug;
    } else {
      templateSaveFor = "";
    }
  }
  const count = $("#templates-count");
  if (count) count.textContent = String(settingsTemplates.length);
  list.replaceChildren();
  if (!settingsTemplatesLoaded) {
    list.appendChild(elem("div", "empty-row", "Loading templates…"));
    return;
  }
  if (!settingsTemplates.length) {
    list.appendChild(elem("div", "empty-row",
      "No templates yet — save a build above to create one."));
    return;
  }
  for (const tpl of settingsTemplates) {
    const row = elem("div", "template-row settings-template-row");
    const info = elem("div", "template-info");
    const actions = elem("div", "template-actions");
    if (templateRenameId === tpl.id) {
      const input = elem("input", "input template-name-input");
      input.value = tpl.name || "";
      input.maxLength = 48;
      input.spellcheck = false;
      const save = () => renameSettingsTemplate(tpl.id, input.value);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          save();
        } else if (event.key === "Escape") {
          templateRenameId = "";
          renderSettingsTemplates();
        }
      });
      info.appendChild(input);
      const ok = templateIconButton("Save", "i-check", "btn ghost sm");
      ok.addEventListener("click", save);
      const cancel = templateIconButton("Cancel", "i-x", "btn ghost sm");
      cancel.addEventListener("click", () => {
        templateRenameId = "";
        renderSettingsTemplates();
      });
      actions.append(ok, cancel);
      row.append(info, actions);
      list.appendChild(row);
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
      continue;
    }
    info.appendChild(elem("span", "template-name", tpl.name || "Template"));
    info.appendChild(elem("span", "template-meta", templateSide(tpl)));
    const edit = templateIconButton("Edit", "i-edit", "btn ghost sm");
    edit.title = "Add mods, resource packs, options.txt and other files";
    edit.addEventListener("click", () => openTemplateEditor(tpl.id));
    const use = templateIconButton("Use", "i-play", "btn ghost sm template-use");
    use.title = "Start a new profile from this template";
    use.addEventListener("click", () => useSettingsTemplate(tpl.id));
    const rename = templateIconButton("Rename", "i-file", "btn ghost sm");
    rename.title = "Rename this template";
    rename.addEventListener("click", () => {
      templateRenameId = tpl.id;
      renderSettingsTemplates();
    });
    const del = templateIconButton("Delete", "i-trash", "btn ghost sm");
    del.title = "Delete this template";
    del.addEventListener("click", async () => {
      const result = await call("delete_build_template", tpl.id);
      setTemplateStatus(result.ok
        ? (result.message || "Template removed.")
        : (result.error || "Could not delete the template."), !result.ok);
      if (result.ok) {
        templateRenameId = "";
        if (templateEditorId === tpl.id) closeTemplateEditor();
        loadSettingsTemplates();
      }
    });
    actions.append(edit, use, rename, del);
    if (templateEditorId === tpl.id) row.classList.add("editing");
    row.append(info, actions);
    list.appendChild(row);
  }
}

function useSettingsTemplate(id) {
  if (!id) return;
  if (typeof resetCreateMode === "function") resetCreateMode();
  if (typeof chooseTemplate === "function") chooseTemplate(id);
  if (typeof setScreen === "function") setScreen("create");
  if (typeof screenStatus === "function") {
    screenStatus("create",
      "Template picked - enter a profile name and press «Create profile».");
  }
}

/* ------------------------------------------- settings: template editor */

let templateEditorId = "";
let templateEditorData = null;
let templateDefaultsTimer = 0;

const TEMPLATE_SECTION_LABELS = {
  mods: "Mods",
  resourcepacks: "Resource packs",
  shaderpacks: "Shader packs",
  config: "Configs",
};
const TEMPLATE_SECTION_ICONS = {
  mods: "i-mods",
  resourcepacks: "i-layers",
  shaderpacks: "i-spark",
  config: "i-file",
};
const TEMPLATE_LOADERS = [
  ["any", "Any loader"],
  ["fabric", "Fabric"],
  ["neoforge", "NeoForge"],
  ["forge", "Forge"],
  ["quilt", "Quilt"],
  ["vanilla", "Vanilla"],
];
const TEMPLATE_BROWSER_KINDS = [
  ["mod", "Mods", "i-mods"],
  ["resourcepack", "Resource packs", "i-layers"],
  ["shader", "Shader packs", "i-spark"],
];

function templateIconButton(label, iconId, cls = "btn ghost sm") {
  const button = elem("button", cls);
  button.type = "button";
  button.innerHTML = `<svg class="icon"><use href="#${iconId}"/></svg>`;
  button.appendChild(document.createTextNode(label));
  return button;
}

/* Compact icon-only button; the full action name shows in the shared hover
   tip (data-tip), so no per-button tooltip node is needed. */
function templateToolButton(label, iconId, cls = "btn ghost sm") {
  const button = templateIconButton("", iconId, `${cls} template-tool`);
  button.dataset.tip = label;
  return button;
}

function templateSectionTitle(iconId, text) {
  const title = elem("span", "template-section-title");
  title.innerHTML = `<svg class="icon"><use href="#${iconId}"/></svg>`;
  title.appendChild(document.createTextNode(text));
  return title;
}

/* Opens the regular Mods page, but pointed at this template's folder. */
function openTemplateModsPage(kind) {
  const data = templateEditorData;
  if (!templateEditorId || !data) return;
  const meta = data.meta || {};
  modsTemplate = {
    id: templateEditorId,
    name: meta.name || "Template",
    base: meta.base || "",
    loader: meta.loader || "any",
    path: data.path || "",
  };
  mods.profile = `tpl:${templateEditorId}`;
  mods.kind = kind || "mod";
  mods.key = "";
  mods.loader = ["fabric", "quilt", "forge", "neoforge"]
    .includes(String(meta.loader || "").toLowerCase())
    ? String(meta.loader).toLowerCase() : "any";
  mods.game = meta.base || "";
  if (typeof setScreen === "function") setScreen("mods");
}

/* Returns from the Mods page to the template editor that opened it. */
function returnToTemplateBrowser() {
  const tpl = typeof modsTemplateTarget === "function"
    ? modsTemplateTarget() : null;
  if (!tpl) return;
  templateEditorId = tpl.id;
  if (typeof setSettingsTab === "function") setSettingsTab("game", true);
  if (typeof setScreen === "function") setScreen("settings");
  if (typeof openTemplateEditor === "function") openTemplateEditor(tpl.id);
}

async function createSettingsTemplate() {
  const input = $("#template-new-input");
  const name = input ? input.value.trim() : "";
  if (!name) {
    setTemplateStatus("Enter a template name.", true);
    if (input) input.focus();
    return;
  }
  const result = await call("create_build_template", name);
  if (!result || !result.ok) {
    setTemplateStatus((result && result.error)
      || "Could not create the template.", true);
    return;
  }
  if (input) input.value = "";
  setTemplateStatus(result.message || "Template created.", false);
  loadSettingsTemplates();
  const id = result.template && result.template.id;
  if (id) openTemplateEditor(id);
}

function closeTemplateEditor() {
  templateEditorId = "";
  templateEditorData = null;
  renderTemplateEditor();
  renderSettingsTemplates();
}

async function openTemplateEditor(id) {
  templateEditorId = id || "";
  if (!templateEditorId) {
    templateEditorData = null;
    renderTemplateEditor();
    return;
  }
  const result = await call("build_template_details", templateEditorId);
  if (templateEditorId !== id) return;
  if (!result || !result.ok) {
    setTemplateStatus((result && result.error)
      || "Could not open the template.", true);
    templateEditorId = "";
    templateEditorData = null;
    renderTemplateEditor();
    renderSettingsTemplates();
    return;
  }
  templateEditorData = result;
  renderTemplateEditor();
  renderSettingsTemplates();
  const box = $("#template-editor");
  if (box && box.scrollIntoView) {
    box.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

async function templateEditorAction(method, extraArgs = [], options = {}) {
  if (!templateEditorId) return;
  const id = templateEditorId;
  const args = [id, ...extraArgs];
  if (method === "template_save_options") args.push(options.text || "");
  let result;
  try {
    result = await call(method, ...args);
  } catch (error) {
    result = { ok: false, error: String(error) };
  }
  if (templateEditorId !== id) return;
  if (result && result.cancelled) return;
  if (!result || !result.ok) {
    setTemplateStatus((result && result.error) || "Action failed.", true);
    return;
  }
  setTemplateStatus(result.message || "Done.", false);
  loadSettingsTemplates();
  openTemplateEditor(id);
}

function templateRangeField(label, id, min, max, step, value) {
  const field = elem("div", "mini-field range-field");
  const labelNode = elem("span", "field-label", `${label} `);
  const valueNode = elem("span", "range-value");
  valueNode.id = `${id}-value`;
  labelNode.appendChild(valueNode);
  const input = elem("input");
  input.type = "range";
  input.id = id;
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.setAttribute("aria-label", label);
  input.addEventListener("input", renderTemplateDefaultsValues);
  input.addEventListener("change", queueTemplateDefaultsSave);
  field.append(labelNode, input);
  return field;
}

function templateSelectField(label, id, options, value) {
  const field = elem("label", "mini-field");
  field.appendChild(elem("span", "field-label", label));
  const select = elem("select", "input");
  select.id = id;
  for (const [optionValue, optionLabel] of options) {
    const option = elem("option", "", optionLabel);
    option.value = String(optionValue);
    select.appendChild(option);
  }
  select.value = String(value);
  select.addEventListener("change", queueTemplateDefaultsSave);
  field.appendChild(select);
  if (typeof upgradeSelect === "function") upgradeSelect(select);
  return field;
}

function renderTemplateDefaultsValues() {
  const fov = $("#tpl-default-fov");
  const distance = $("#tpl-default-distance");
  const brightness = $("#tpl-default-brightness");
  const sensitivity = $("#tpl-default-sensitivity");
  for (const input of [fov, distance, brightness, sensitivity]) {
    updateRangeFill(input);
  }
  if (fov && $("#tpl-default-fov-value")) {
    $("#tpl-default-fov-value").textContent = `${fov.value}°`;
  }
  if (distance && $("#tpl-default-distance-value")) {
    $("#tpl-default-distance-value").textContent = distance.value;
  }
  if (brightness && $("#tpl-default-brightness-value")) {
    $("#tpl-default-brightness-value").textContent = `${brightness.value}%`;
  }
  if (sensitivity && $("#tpl-default-sensitivity-value")) {
    $("#tpl-default-sensitivity-value").textContent = `${sensitivity.value}%`;
  }
}

function fillTemplateDefaults(values) {
  const data = normalizeGameDefaults(values);
  const fields = {
    "#tpl-default-gui-scale": data.gui_scale,
    "#tpl-default-particles": data.particles,
    "#tpl-default-fps": data.fps_limit,
    "#tpl-default-fov": data.fov,
    "#tpl-default-distance": data.render_distance,
    "#tpl-default-brightness": data.brightness,
    "#tpl-default-sensitivity": data.mouse_sensitivity,
    "#tpl-default-language": data.language,
  };
  for (const [selector, value] of Object.entries(fields)) {
    const input = $(selector);
    if (!input) continue;
    input.value = String(value);
    updateRangeFill(input);
  }
  renderTemplateDefaultsValues();
}

function readTemplateDefaults() {
  const value = (selector, fallback) => {
    const input = $(selector);
    return input ? input.value : fallback;
  };
  return normalizeGameDefaults({
    gui_scale: value("#tpl-default-gui-scale", 0),
    particles: value("#tpl-default-particles", 0),
    fps_limit: value("#tpl-default-fps", 260),
    fov: value("#tpl-default-fov", 70),
    render_distance: value("#tpl-default-distance", 12),
    brightness: value("#tpl-default-brightness", 50),
    mouse_sensitivity: value("#tpl-default-sensitivity", 100),
    language: value("#tpl-default-language", "en_us"),
  });
}

function queueTemplateDefaultsSave() {
  if (!templateEditorId) return;
  clearTimeout(templateDefaultsTimer);
  templateDefaultsTimer = setTimeout(saveTemplateDefaults, 350);
}

async function saveTemplateDefaults() {
  clearTimeout(templateDefaultsTimer);
  const id = templateEditorId;
  if (!id) return;
  const result = await call("template_save_defaults", id, readTemplateDefaults());
  if (templateEditorId !== id) return;
  if (!result || !result.ok) {
    setTemplateStatus((result && result.error)
      || "Could not save options.txt.", true);
    return;
  }
  if (templateEditorData && result.defaults) {
    templateEditorData.defaults = result.defaults;
  }
  setTemplateStatus(result.message || "options.txt saved in the template.", false);
}

async function saveTemplateMeta() {
  const id = templateEditorId;
  if (!id) return;
  const baseInput = $("#template-base-input");
  const loaderInput = $("#template-loader-select");
  const base = baseInput ? baseInput.value.trim() : "";
  const loader = loaderInput ? loaderInput.value : "any";
  const result = await call("template_set_meta", id, base, loader);
  if (templateEditorId !== id) return;
  if (!result || !result.ok) {
    setTemplateStatus((result && result.error)
      || "Could not save template version.", true);
    return;
  }
  if (templateEditorData && result.template) {
    templateEditorData.meta = { ...(templateEditorData.meta || {}), ...result.template };
  }
  setTemplateStatus(result.message || "Template version and loader saved.", false);
  loadSettingsTemplates();
}

function renderTemplateEditor() {
  const box = $("#template-editor");
  if (!box) return;
  const data = templateEditorData;
  if (!templateEditorId || !data || !data.ok) {
    box.classList.add("hidden");
    box.replaceChildren();
    return;
  }
  box.classList.remove("hidden");
  box.replaceChildren();
  const meta = data.meta || {};

  const head = elem("div", "template-editor-head");
  const title = elem("div", "template-info");
  title.appendChild(elem("span", "template-name", meta.name || "Template"));
  title.appendChild(elem("span", "template-meta",
    "Template contents — files and options here are copied into every new "
    + "build that uses this template."));
  const headActions = elem("div", "template-actions");
  const openBtn = templateToolButton("Open folder", "i-folder");
  openBtn.addEventListener("click", () => call("template_open_folder", templateEditorId));
  const closeBtn = templateToolButton("Close", "i-x");
  closeBtn.addEventListener("click", closeTemplateEditor);
  headActions.append(closeBtn, openBtn);
  head.append(title, headActions);
  box.appendChild(head);

  /* Version and loader decide which Modrinth files are offered. */
  const targetSection = elem("div", "template-section");
  const targetHead = elem("div", "template-section-head");
  targetHead.appendChild(templateSectionTitle("i-builds",
    "Minecraft version & loader"));
  targetSection.appendChild(targetHead);
  const targetRow = elem("div", "template-target-row");
  const baseField = elem("label", "mini-field");
  baseField.appendChild(elem("span", "field-label", "MINECRAFT VERSION"));
  const baseInput = elem("input", "input");
  baseInput.id = "template-base-input";
  baseInput.value = meta.base || "";
  baseInput.placeholder = "Any version (e.g. 1.21.1)";
  baseInput.spellcheck = false;
  baseInput.addEventListener("change", saveTemplateMeta);
  baseInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      saveTemplateMeta();
    }
  });
  baseField.appendChild(baseInput);
  const loaderField = elem("label", "mini-field");
  loaderField.appendChild(elem("span", "field-label", "MOD LOADER"));
  const loaderSelect = elem("select", "input");
  loaderSelect.id = "template-loader-select";
  for (const [value, label] of TEMPLATE_LOADERS) {
    const option = elem("option", "", label);
    option.value = value;
    loaderSelect.appendChild(option);
  }
  const currentLoader = String(meta.loader || "any").toLowerCase();
  loaderSelect.value = TEMPLATE_LOADERS.some(([value]) => value === currentLoader)
    ? currentLoader : "any";
  loaderSelect.addEventListener("change", saveTemplateMeta);
  loaderField.appendChild(loaderSelect);
  if (typeof upgradeSelect === "function") upgradeSelect(loaderSelect);
  targetRow.append(baseField, loaderField);
  targetSection.appendChild(targetRow);
  targetSection.appendChild(elem("div", "hint",
    "Used for Modrinth browsing from the sections below. Leave the version "
    + "empty to search any Minecraft version."));
  box.appendChild(targetSection);

  for (const kind of ["mods", "resourcepacks", "shaderpacks", "config"]) {
    const files = (data.files && data.files[kind]) || [];
    const section = elem("div", "template-section");
    const sectionHead = elem("div", "template-section-head");
    sectionHead.appendChild(templateSectionTitle(TEMPLATE_SECTION_ICONS[kind],
      `${TEMPLATE_SECTION_LABELS[kind]} · ${files.length}`));
    const buttons = elem("div", "template-section-actions");
    const addButton = (label, iconId, handler) => {
      const button = templateToolButton(label, iconId);
      button.addEventListener("click", handler);
      buttons.appendChild(button);
    };
    if (kind === "mods") {
      addButton("Download mods…", "i-mods",
        () => openTemplateModsPage("mod"));
      addButton("Add .jar…", "i-import",
        () => templateEditorAction("template_add_mod"));
    } else if (kind === "config") {
      addButton("Add file…", "i-import",
        () => templateEditorAction("template_add_config"));
    } else {
      addButton(kind === "resourcepacks"
        ? "Download resource packs…" : "Download shader packs…",
        kind === "resourcepacks" ? "i-image" : "i-layers",
        () => openTemplateModsPage(kind === "resourcepacks"
          ? "resourcepack" : "shader"));
      addButton("Add .zip…", "i-import",
        () => templateEditorAction("template_add_pack", [kind]));
      addButton("Add folder…", "i-folder",
        () => templateEditorAction("template_add_pack_folder", [kind]));
    }
    sectionHead.appendChild(buttons);
    section.appendChild(sectionHead);
    if (!files.length) {
      section.appendChild(elem("div", "template-empty", "Nothing here yet."));
    } else {
      const fileList = elem("div", "template-file-list");
      for (const name of files) {
        const chip = elem("span", "template-file-chip");
        chip.appendChild(elem("span", "template-file-name", name));
        const remove = elem("button", "template-file-remove");
        remove.type = "button";
        remove.innerHTML = '<svg class="icon"><use href="#i-x"/></svg>';
        remove.title = `Remove ${name}`;
        remove.setAttribute("aria-label", `Remove ${name}`);
        remove.addEventListener("click",
          () => templateEditorAction("template_remove_entry", [kind, name]));
        chip.appendChild(remove);
        fileList.appendChild(chip);
      }
      section.appendChild(fileList);
    }
    box.appendChild(section);
  }

  /* options.txt sliders, same controls as the old Game defaults card. */
  const optionsSection = elem("div", "template-section");
  const optionsHead = elem("div", "template-section-head");
  optionsHead.appendChild(templateSectionTitle("i-gear",
    "options.txt settings" + (data.options_exists ? "" : " · not added yet")));
  const optionsButtons = elem("div", "template-section-actions");
  const importBtn = templateToolButton("Import options.txt…", "i-import");
  importBtn.addEventListener("click",
    () => templateEditorAction("template_import_options"));
  const removeBtn = templateToolButton("Remove options.txt", "i-trash");
  removeBtn.disabled = !data.options_exists;
  removeBtn.addEventListener("click",
    () => templateEditorAction("template_remove_entry", ["options", ""]));
  optionsButtons.append(importBtn, removeBtn);
  optionsHead.appendChild(optionsButtons);
  optionsSection.appendChild(optionsHead);

  const grid = elem("div", "defaults-grid template-defaults-grid");
  grid.append(
    templateSelectField("GUI SCALE", "tpl-default-gui-scale", [
      [0, "Auto"], [1, "1x"], [2, "2x"], [3, "3x"], [4, "4x"],
    ], 0),
    templateSelectField("PARTICLES", "tpl-default-particles", [
      [0, "All"], [1, "Decreased"], [2, "Minimal"],
    ], 0),
    templateSelectField("FPS LIMIT", "tpl-default-fps", [
      [260, "Unlimited"], [60, "60"], [120, "120"], [144, "144"], [240, "240"],
    ], 260),
    templateRangeField("FOV", "tpl-default-fov", 30, 110, 5, 70),
    templateRangeField("RENDER DISTANCE", "tpl-default-distance", 2, 32, 1, 12),
    templateRangeField("BRIGHTNESS", "tpl-default-brightness", 0, 100, 1, 50),
    templateRangeField("MOUSE SENSITIVITY", "tpl-default-sensitivity", 0, 200, 1, 100),
    templateSelectField("GAME LANGUAGE", "tpl-default-language", [
      ["en_us", "English"], ["ru_ru", "Русский"],
    ], "en_us"),
  );
  optionsSection.appendChild(grid);
  optionsSection.appendChild(elem("p", "hint",
    "Changes are saved into the template's options.txt automatically and "
    + "copied into every new build made from this template."));
  box.appendChild(optionsSection);
  fillTemplateDefaults(data.defaults);
}

async function renameSettingsTemplate(id, raw) {
  const name = (raw || "").trim();
  if (!name) {
    setTemplateStatus("Enter a template name.", true);
    return;
  }
  const result = await call("rename_build_template", id, name);
  if (!result.ok) {
    setTemplateStatus(result.error || "Could not rename the template.", true);
    return;
  }
  templateRenameId = "";
  setTemplateStatus(result.message || "Renamed.", false);
  loadSettingsTemplates();
}

async function saveSettingsTemplate() {
  if (!S.instance) {
    setTemplateStatus("Select a build on the Builds page first.", true);
    return;
  }
  const input = $("#template-save-input");
  const name = (input ? input.value.trim() : "") || S.instance.name || "";
  if (!name) return;
  const button = $("#btn-template-save");
  if (button) button.disabled = true;
  let result;
  try {
    result = await call("save_build_template", name);
  } finally {
    if (button) button.disabled = !S.instance;
  }
  setTemplateStatus(result.message || result.error || "Done.", !result.ok);
  if (result.ok) loadSettingsTemplates();
}

/* -------------------------------------- settings: build folders & template */

function setInstanceTemplateStatus(text, isError = false) {
  const node = $("#instance-template-status");
  if (!node) return;
  node.textContent = text || "";
  node.classList.toggle("error", !!isError);
}

function setInstanceDirsStatus(text, isError = false) {
  const node = $("#instance-dirs-status");
  if (!node) return;
  node.textContent = text || "";
  node.classList.toggle("error", !!isError);
}

function fillInstanceTemplateInput() {
  const input = $("#instance-template-input");
  if (!input) return;
  const value = S.instance_template_dir || "";
  if (document.activeElement !== input) input.value = value;
  const pill = $("#instance-template-pill");
  if (pill) {
    pill.textContent = value ? "active" : "not set";
    pill.classList.toggle("on", !!value);
  }
  const applyBtn = $("#btn-apply-instance-template");
  if (applyBtn) {
    applyBtn.disabled = !value || !S.instance;
    applyBtn.title = !value
      ? "Choose a template folder first."
      : (!S.instance ? "Select a build first." : "");
  }
  const clearBtn = $("#btn-clear-instance-template");
  if (clearBtn) clearBtn.classList.toggle("hidden", !value);
}

async function saveInstanceTemplateDir(raw) {
  const path = (raw || "").trim();
  const result = await call("set_instance_template_dir", path);
  if (!result || !result.ok) {
    setInstanceTemplateStatus((result && result.error)
      || "Could not save the template folder.", true);
    return;
  }
  setInstanceTemplateStatus(result.message || "Saved.", false);
  if (result.state) applyState(result.state);
  else await refreshState();
  fillInstanceTemplateInput();
}

async function pickInstanceTemplateDir() {
  const result = await call("pick_instance_template_dir");
  if (!result || !result.ok) {
    if (result && result.cancelled) return;
    setInstanceTemplateStatus((result && result.error)
      || "Could not pick the folder.", true);
    return;
  }
  setInstanceTemplateStatus(result.message || "Saved.", false);
  if (result.state) applyState(result.state);
  else await refreshState();
  fillInstanceTemplateInput();
}

async function applyInstanceTemplateToBuild() {
  if (!S.instance) {
    setInstanceTemplateStatus("Select a build on the Builds page first.", true);
    return;
  }
  if (!S.instance_template_dir) {
    setInstanceTemplateStatus("Choose a template folder first.", true);
    return;
  }
  const button = $("#btn-apply-instance-template");
  if (button) button.disabled = true;
  setInstanceTemplateStatus("Copying template files…", false);
  let result;
  try {
    result = await call("apply_instance_template_to_build");
  } finally {
    fillInstanceTemplateInput();
  }
  if (!result || !result.ok) {
    setInstanceTemplateStatus((result && result.error)
      || "Could not apply the template folder.", true);
    return;
  }
  setInstanceTemplateStatus(result.message || "Template folder applied.", false);
}

function renderInstanceDirs() {
  const list = $("#instance-dirs-list");
  if (!list) return;
  const primary = (S.paths && S.paths.instances) || "";
  const extra = Array.isArray(S.instance_dirs) ? S.instance_dirs : [];
  const count = $("#instance-dirs-count");
  if (count) count.textContent = String((primary ? 1 : 0) + extra.length);
  list.replaceChildren();
  const addRow = (path, isDefault) => {
    const row = elem("div", "template-row settings-template-row");
    const info = elem("div", "template-info");
    info.appendChild(elem("span", "template-name", path));
    info.appendChild(elem("span", "template-meta", isDefault
      ? "Default folder — new builds are created here"
      : "Extra build folder"));
    const actions = elem("div", "template-actions");
    if (!isDefault) {
      const del = elem("button", "btn ghost sm", "Remove");
      del.type = "button";
      del.addEventListener("click", () => removeInstanceDir(path));
      actions.appendChild(del);
    }
    row.append(info, actions);
    list.appendChild(row);
  };
  if (primary) addRow(primary, true);
  for (const path of extra) addRow(path, false);
  if (!primary && !extra.length) {
    list.appendChild(elem("div", "empty-row", "No build folders yet."));
  }
}

async function removeInstanceDir(path) {
  const result = await call("remove_instance_dir", path);
  if (!result || !result.ok) {
    setInstanceDirsStatus((result && result.error)
      || "Could not remove the folder.", true);
    return;
  }
  setInstanceDirsStatus(result.message || "Removed.");
  if (result.state) applyState(result.state);
  else await refreshState();
  renderInstanceDirs();
}

async function pickInstanceDir() {
  const result = await call("pick_instance_dir");
  if (!result || !result.ok) {
    if (result && result.cancelled) return;
    setInstanceDirsStatus((result && result.error)
      || "Could not add the folder.", true);
    return;
  }
  setInstanceDirsStatus(result.message || "Folder added.");
  if (result.state) applyState(result.state);
  else await refreshState();
  renderInstanceDirs();
}

function bindInstanceFolderControls() {
  const input = $("#instance-template-input");
  if (input) {
    const save = () => saveInstanceTemplateDir(input.value);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        save();
      } else if (event.key === "Escape") {
        fillInstanceTemplateInput();
        input.blur();
      }
    });
    input.addEventListener("blur", () => save());
  }
  const pick = $("#btn-pick-instance-template");
  if (pick) pick.addEventListener("click", pickInstanceTemplateDir);
  const clear = $("#btn-clear-instance-template");
  if (clear) {
    clear.addEventListener("click", () => {
      const field = $("#instance-template-input");
      if (field) field.value = "";
      saveInstanceTemplateDir("");
    });
  }
  const applyTemplate = $("#btn-apply-instance-template");
  if (applyTemplate) {
    applyTemplate.addEventListener("click", applyInstanceTemplateToBuild);
  }
  const newTemplate = $("#btn-template-new");
  if (newTemplate) {
    newTemplate.addEventListener("click", createSettingsTemplate);
  }
  const newTemplateInput = $("#template-new-input");
  if (newTemplateInput) {
    newTemplateInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        createSettingsTemplate();
      }
    });
  }
  const add = $("#btn-add-instance-dir");
  if (add) add.addEventListener("click", pickInstanceDir);
}

let settingsTab = "account";
/* The Logs section keeps its own small rail for each log source. */
let logsTab = "launcher";

/* Cache signatures to skip redundant DOM rebuilds. */
let settingsSignature = "";
let backgroundSignature = "";
let themeSignature = "";

function setSettingsTab(name, instant = false) {
  const bar = $("#settings-tabs");
  if (!bar) return;
  const tabs = [...bar.querySelectorAll(":scope > [data-settings-tab]")];
  const names = tabs.map((tab) => tab.dataset.settingsTab);
  const target = names.includes(name) ? name : (names[0] || "account");
  settingsTab = target;
  if (screen === "settings" && typeof renderTabs === "function") {
    renderTabs();
  }
  for (const tab of tabs) {
    const on = tab.dataset.settingsTab === target;
    tab.classList.toggle("on", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
    tab.tabIndex = on ? 0 : -1;
  }
  $$(".settings-pane").forEach((pane) => {
    pane.classList.toggle("active", pane.dataset.settingsPane === target);
  });
  updateSegFill(bar, instant);
  if (screen === "settings" && target === "account"
      && typeof fillAccount === "function") fillAccount();
  // Fills inside the pane could not be measured while it was hidden, so
  // re-measure every segmented control once the new pane is on screen. The
  // settings rail is skipped: it was measured above and must keep sliding.
  requestAnimationFrame(() => {
    if (typeof updateAllSegFills === "function") {
      updateAllSegFills(true, "#settings-tabs");
    }
  });
  // Logs only tail while their own section is on screen.
  if (typeof stopLogsTimer === "function" && target !== "logs") {
    stopLogsTimer();
  }
  if (screen === "settings" && target === "logs"
      && typeof openLogs === "function") {
    openLogs();
  }
  if (screen === "settings" && target === "game") {
    if (typeof loadSettingsTemplates === "function") loadSettingsTemplates();
    if (typeof fillInstanceTemplateInput === "function") fillInstanceTemplateInput();
    if (typeof renderInstanceDirs === "function") renderInstanceDirs();
  }
}

function setLogsTab(name, instant = false) {
  const bar = $("#logs-tabs");
  if (!bar) return;
  const tabs = [...bar.querySelectorAll(":scope > [data-logs-tab]")];
  const names = tabs.map((tab) => tab.dataset.logsTab);
  const target = names.includes(name) ? name : (names[0] || "launcher");
  logsTab = target;
  for (const tab of tabs) {
    const on = tab.dataset.logsTab === target;
    tab.classList.toggle("on", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
    tab.tabIndex = on ? 0 : -1;
  }
  $$(".logs-pane").forEach((pane) => {
    pane.classList.toggle("active", pane.dataset.logsPane === target);
  });
  updateSegFill(bar, instant);
  if (target === "launcher" && screen === "settings" && settingsTab === "logs"
      && typeof openLogs === "function") {
    openLogs();
  } else if (typeof stopLogsTimer === "function") {
    stopLogsTimer();
  }
  if (target === "network") {
    const netConsole = $("#net-console");
    if (netConsole) netConsole.scrollTop = netConsole.scrollHeight;
  }
}

function bindLogsTabs() {
  const bar = $("#logs-tabs");
  if (!bar || bar.dataset.ready === "1") return;
  bar.dataset.ready = "1";
  bar.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-logs-tab]");
    if (!tab || tab.parentElement !== bar) return;
    setLogsTab(tab.dataset.logsTab);
  });
  bar.addEventListener("keydown", (event) => {
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    const backward = event.key === "ArrowLeft" || event.key === "ArrowUp";
    if (!forward && !backward) return;
    const tabs = [...bar.querySelectorAll(":scope > [data-logs-tab]")];
    const index = tabs.findIndex((tab) => tab.dataset.logsTab === logsTab);
    const step = forward ? 1 : -1;
    const next = tabs[(index + step + tabs.length) % tabs.length];
    if (!next) return;
    event.preventDefault();
    setLogsTab(next.dataset.logsTab);
    next.focus();
  });
}

function bindSettingsTabs() {
  const bar = $("#settings-tabs");
  if (!bar || bar.dataset.ready === "1") return;
  bar.dataset.ready = "1";
  bar.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-settings-tab]");
    if (!tab || tab.parentElement !== bar) return;
    setSettingsTab(tab.dataset.settingsTab);
  });
  bar.addEventListener("keydown", (event) => {
    const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
    const backward = event.key === "ArrowUp" || event.key === "ArrowLeft";
    if (!forward && !backward) return;
    const tabs = [...bar.querySelectorAll(":scope > [data-settings-tab]")];
    const index = tabs.findIndex(
      (tab) => tab.dataset.settingsTab === settingsTab);
    const step = forward ? 1 : -1;
    const next = tabs[(index + step + tabs.length) % tabs.length];
    if (!next) return;
    event.preventDefault();
    setSettingsTab(next.dataset.settingsTab);
    next.focus();
  });
}

/* -------------------------------------------------------------- settings */

function fillSettings() {
  const javaInput = $("#java-path");
  if (!m3FieldActive(javaInput)) javaInput.value = S.java || "";
  $("#btn-auto-java").disabled = false;
  $("#java-hint").textContent = S.java
    ? "Custom Java — Minecraft starts with this executable."
    : "Leave empty — the launcher downloads the Java runtime each " +
      "version needs (once per Java version).";

  $("#settings-shared").textContent = (S.paths && S.paths.shared) || "—";
  $("#settings-instances").textContent = (S.paths && S.paths.instances) || "—";

  fillAccount();
  fillTheme();
  fillAppearanceOptions();
  fillBackground();
  fillGameDefaults();
  if (typeof fillUpdate === "function") fillUpdate();
  if (typeof fillInstanceTemplateInput === "function") fillInstanceTemplateInput();
  if (typeof renderInstanceDirs === "function") renderInstanceDirs();
  if (typeof renderSettingsTemplates === "function") renderSettingsTemplates();
  if (typeof renderPluginsCard === "function") renderPluginsCard();
  if (typeof renderNetworkSettings === "function") renderNetworkSettings();
}

function fillBackground() {
  const bg = S.background || {};
  const active = !!(bg && bg.active);
  const sig = JSON.stringify([active, bg.name, bg.file, bg.history, bg.defaults]);
  if (sig === backgroundSignature) return;
  backgroundSignature = sig;

  const name = $("#background-name");
  if (name) name.textContent = active
    ? (bg.name || "Background") : "Panorama";
  const clear = $("#btn-clear-background");
  if (clear) clear.disabled = !active;
  const pick = $("#btn-pick-background");
  if (pick) pick.disabled = false;
  renderBackgroundGallery("#background-history", bg.history || [], "history",
    "No recent backgrounds yet. Choose an image or video to start a history.",
    bg.file || "");
  renderBackgroundGallery("#background-defaults", bg.defaults || [], "default",
    "No default wallpapers yet. Add images to the folder above, then refresh.",
    "");
}

function renderBackgroundGallery(selector, items, source, emptyText, activeFile) {
  const gallery = $(selector);
  if (!gallery) return;
  gallery.replaceChildren();
  if (!items.length) {
    gallery.appendChild(elem("p", "background-gallery-empty", emptyText));
    return;
  }
  for (const item of items) {
    if (!item || !item.file || !item.url) continue;
    const button = elem("button", "background-option");
    button.type = "button";
    button.dataset.backgroundFile = item.file;
    button.dataset.backgroundSource = source;
    const selected = source === "history" && item.file === activeFile;
    button.classList.toggle("on", selected);
    button.setAttribute("aria-pressed", selected ? "true" : "false");
    button.title = item.name || "Background";
    const image = elem("img", "background-option-image");
    image.src = item.url;
    image.alt = "";
    image.loading = "lazy";
    button.appendChild(image);
    button.appendChild(elem("span", "background-option-name",
      item.name || "Background"));
    gallery.appendChild(button);
  }
}

function fillTheme() {
  const theme = THEMES.includes(S.theme) ? S.theme : "white";
  const sig = `${theme}|${S.custom_color || ""}`;
  if (sig === themeSignature) return;
  themeSignature = sig;

  $$("#theme-grid [data-theme-option]").forEach((button) => {
    const on = button.dataset.themeOption === theme;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  const label = $("#theme-name");
  if (label) label.textContent = THEME_NAMES[theme];
  const customHex = $("#theme-grid [data-theme-option='custom'] .theme-hex");
  if (customHex) {
    customHex.textContent = S.custom_color
      ? String(S.custom_color).toUpperCase() : "Pick a colour";
  }

  // Show/hide custom color picker based on theme
  const picker = $("#custom-color-picker");
  if (picker) {
    picker.style.display = theme === "custom" ? "block" : "none";
    // Load saved custom color if available
    const colorInput = $("#custom-color-input");
    if (colorInput && S.custom_color) {
      colorInput.value = S.custom_color;
      // Update the custom theme swatch color
      const customOption = $("[data-theme-option='custom']");
      if (customOption) {
        customOption.style.setProperty("--swatch", S.custom_color);
      }
    }
  }
}

/* Appearance choices that can change without touching the theme. They have to
   run on every state update: the theme cache above used to return early and
   left the sliding fill on the previous option after switching Tab position,
   Builds panel, design or colour mode. */
function fillAppearanceOptions() {
  let design = DESIGNS.includes(S.design) ? S.design : "classic";
  // A design may be supplied by a plugin (for example Ore UI). When that
  // plugin is off its card is absent, so keep Classic highlighted instead of
  // leaving the whole grid empty.
  if (!document.querySelector(`#design-grid [data-design-option="${design}"]`)) {
    design = "classic";
  }
  $$("#design-grid [data-design-option]").forEach((button) => {
    const on = button.dataset.designOption === design;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });

  const mode = MODES.includes(S.color_mode) ? S.color_mode : "dark";
  $$("#mode-seg [data-mode-option]").forEach((button) => {
    button.classList.toggle("on", button.dataset.modeOption === mode);
    button.setAttribute("aria-checked",
                        button.dataset.modeOption === mode ? "true" : "false");
  });
  const language = LANGUAGES.includes(S.language) ? S.language : "en";
  $$("#lang-seg [data-lang-option]").forEach((button) => {
    button.classList.toggle("on", button.dataset.langOption === language);
    button.setAttribute("aria-checked",
                        button.dataset.langOption === language ? "true" : "false");
  });
  const snow = S.snow !== false ? "on" : "off";
  $$("#winter-seg [data-winter-option]").forEach((button) => {
    const on = button.dataset.winterOption === snow;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  const brand = S.hide_brand === true ? "hide" : "show";
  $$("#brand-seg [data-brand-option]").forEach((button) => {
    const on = button.dataset.brandOption === brand;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  const navPosition = NAV_POSITIONS.includes(S.nav_position)
    ? S.nav_position : "left";
  $$("#nav-seg [data-nav-option]").forEach((button) => {
    const on = button.dataset.navOption === navPosition;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  const buildsPosition = BUILDS_POSITIONS.includes(S.builds_position)
    ? S.builds_position : "side";
  $$("#builds-seg [data-builds-option]").forEach((button) => {
    const on = button.dataset.buildsOption === buildsPosition;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  const headerPosition = HEADER_POSITIONS.includes(S.header_position)
    ? S.header_position : "right";
  $$("#header-seg [data-header-option]").forEach((button) => {
    const on = button.dataset.headerOption === headerPosition;
    button.classList.toggle("on", on);
    button.setAttribute("aria-checked", on ? "true" : "false");
  });
  renderPetSwitch();
  updateSegFill($("#mode-seg"));
  updateSegFill($("#lang-seg"));
  updateSegFill($("#winter-seg"));
  updateSegFill($("#brand-seg"));
  updateSegFill($("#nav-seg"));
  updateSegFill($("#builds-seg"));
  updateSegFill($("#header-seg"));
}

/* The companion is Axi only. A single switch hides it from the launcher and
   brings it back; the chosen perch survives either way. */
function renderPetSwitch() {
  const button = $("#pet-switch");
  if (!button) return;
  const on = S.pet !== "none";
  const wasOn = button.classList.contains("on");
  button.classList.toggle("on", on);
  if (wasOn !== on && typeof window.playSwitchFlip === "function") {
    window.playSwitchFlip(button, on);
  }
  button.setAttribute("aria-checked", on ? "true" : "false");
  button.title = on ? "Hide Axi" : "Show Axi";
  button.setAttribute("aria-label", button.title);
}

function accountTypeLabel(account) {
  const label = String((account && account.label) || "");
  if (label) return /account$/i.test(label) ? label : `${label} account`;
  return { microsoft: "Microsoft account", nexi: "Nexi account" }[
    account && account.type] || "Account";
}

function accountAvatar(account) {
  const avatar = document.createElement("span");
  avatar.className = "account-avatar";
  if (S.mojang_skins !== false && account.type === "microsoft"
      && /^[0-9a-f]{32}$/i.test(account.uuid || "")) {
    const img = document.createElement("img");
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.src = `https://mc-heads.net/avatar/${account.uuid}/80`;
    img.addEventListener("error", () => {
      img.remove();
      avatar.textContent = (account.name || "?").slice(0, 1);
    });
    avatar.appendChild(img);
  } else {
    avatar.textContent = (account.name || "?").slice(0, 1);
  }
  return avatar;
}

let railAccountKey = "";

function renderSkinTab(account) {
  const holder = $("#skin-tab-head");
  const nameNode = $("#side-account-name");
  const metaNode = $("#side-account-meta");
  const name = account ? account.name : "Account";
  let meta = "Not signed in";
  if (account) {
    meta = String(account.label
      || { microsoft: "Microsoft", nexi: "Nexi" }[account.type] || "Account");
  }
  if (nameNode && nameNode.textContent !== name) nameNode.textContent = name;
  if (metaNode && metaNode.textContent !== meta) metaNode.textContent = meta;
  if (!holder) return;
  const key = account
    ? [account.id || "", account.type || "", name, account.uuid || "",
       S.mojang_skins === false ? "no-skins" : "skins"].join("|")
    : "";
  if (key === railAccountKey) return;
  railAccountKey = key;
  holder.replaceChildren();
  if (!account) {
    holder.textContent = "?";
    return;
  }
  holder.appendChild(accountAvatar(account));
}

function renderAccountList(accounts) {
  const list = $("#account-list");
  if (!list) return;
  list.replaceChildren();
  const gameAccounts = accounts.filter((account) => account.type !== "nexi");
  if (!gameAccounts.length) {
    const empty = document.createElement("div");
    empty.className = "account-empty";
    empty.innerHTML = `<span class="account-empty-icon">
        <svg class="icon"><use href="#i-users"/></svg></span>
      <span class="account-empty-title">No accounts yet</span>
      <span class="hint">Add a Microsoft account below to start playing.</span>`;
    list.appendChild(empty);
    return;
  }
  for (const account of gameAccounts) {
    const row = document.createElement("div");
    row.className = "account-item" + (account.active ? " on" : "");
    row.dataset.accountId = account.id;
    const grip = document.createElement("span");
    grip.className = "account-grip";
    grip.setAttribute("aria-hidden", "true");
    row.appendChild(grip);
    row.appendChild(accountAvatar(account));
    const text = document.createElement("div");
    text.className = "setting-text";
    const name = document.createElement("span");
    name.className = "account-name";
    name.textContent = account.name;
    const hint = document.createElement("span");
    hint.className = "hint";
    if (account.type === "nexi") {
      const mcName = account.mc && account.mc.name;
      hint.textContent = "Nexi account"
        + (account.handle ? ` · ${account.handle}` : "")
        + (mcName ? ` · MC: ${mcName}` : "");
    } else {
      hint.textContent = accountTypeLabel(account);
    }
    text.append(name, hint);
    row.appendChild(text);
    const actions = document.createElement("div");
    actions.className = "account-actions";
    if (account.active) {
      const badge = document.createElement("span");
      badge.className = "account-badge";
      badge.textContent = "Active";
      actions.appendChild(badge);
    } else {
      const use = document.createElement("button");
      use.type = "button";
      use.className = "btn sm ghost";
      use.dataset.accountUse = account.id;
      use.textContent = "Use";
      actions.appendChild(use);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "account-remove";
    remove.dataset.accountRemove = account.id;
    remove.title = `Remove ${account.name}`;
    remove.setAttribute("aria-label", `Remove ${account.name}`);
    remove.innerHTML = '<svg class="icon"><use href="#i-x"/></svg>';
    actions.appendChild(remove);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

function activeGameAccount() {
  const accounts = (S.accounts || []).filter(
    (account) => account.type !== "nexi");
  const instanceAccount = S.instance && S.instance.account;
  return accounts.find((account) => account.active)
    || accounts.find((account) => account.id === S.active_account)
    || (instanceAccount
      ? accounts.find((account) => account.id === instanceAccount) : null)
    || null;
}

/* Keep the rail's account button in sync with every state refresh, not only
   when the Settings screen happens to be rebuilt. */
function syncSideAccount() {
  const account = activeGameAccount();
  if (account) renderSkinTab(account);
  else renderSkinTab(null);
  // Background state refreshes should also update the open accounts modal.
  const pop = $("#account-popover");
  if (pop && !pop.classList.contains("hidden") && !pop.classList.contains("is-closing")) {
    renderAccountPopover();
  }
}

/* The head at the bottom of the rail unfolds this modal: the active account
   as a hero tile, the other accounts to switch to, and the two account
   actions. */
let accountPopoverSig = "";
let accountPopoverPaint = false;

function accountPopoverSignature(accounts) {
  return JSON.stringify(accounts.map((account) => [
    account.id, account.name || "", account.label || "", account.type || "",
    account.active ? 1 : 0, account.uuid || "",
    S.mojang_skins !== false ? 1 : 0,
  ]));
}

function placeAccountFlow(list, activeId, previousFlow, previousId) {
  const row = list.querySelector(".account-popover-row.on");
  if (!row) return;
  const top = row.offsetTop;
  const height = row.offsetHeight;
  const flow = document.createElement("span");
  flow.className = "account-popover-flow";
  flow.dataset.account = activeId;
  flow.setAttribute("aria-hidden", "true");
  const reduce = window.matchMedia
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const moving = accountPopoverPaint && !reduce && previousFlow
    && previousId !== activeId
    && previousFlow.account === previousId
    && Number.isFinite(previousFlow.top)
    && Number.isFinite(previousFlow.height)
    && previousFlow.height > 0;
  if (moving) {
    flow.style.top = `${previousFlow.top}px`;
    flow.style.height = `${previousFlow.height}px`;
    list.prepend(flow);
    void flow.offsetHeight;
  } else {
    list.prepend(flow);
  }
  flow.style.top = `${top}px`;
  flow.style.height = `${height}px`;
}

function renderAccountPopover() {
  const list = $("#account-popover-list");
  if (!list) return;
  const accounts = (S.accounts || []).filter(
    (account) => account.type !== "nexi");
  const signature = accountPopoverSignature(accounts);
  // Skip identical rebuilds: the optimistic switch already painted the list,
  // and the backend state that follows must not restart the flow animation.
  if (signature === accountPopoverSig) return;
  accountPopoverSig = signature;
  const oldFlow = list.querySelector(".account-popover-flow");
  const oldActive = list.querySelector(".account-popover-row.on");
  const previousId = oldActive ? oldActive.dataset.popoverAccount || "" : "";
  const previousFlow = oldFlow ? (() => {
    const listRect = list.getBoundingClientRect();
    const flowRect = oldFlow.getBoundingClientRect();
    return {
      account: oldFlow.dataset.account || "",
      top: flowRect.top - listRect.top + list.scrollTop,
      height: flowRect.height,
    };
  })() : null;
  list.replaceChildren();
  const count = $("#account-popover-count");
  if (count) {
    count.textContent = accounts.length ? String(accounts.length) : "";
    count.hidden = !accounts.length;
  }
  const addButton = $("#btn-account-popover-add");
  if (addButton) addButton.hidden = !accounts.length;
  if (!accounts.length) {
    const empty = document.createElement("div");
    empty.className = "account-popover-empty";
    empty.innerHTML = `<span class="account-popover-empty-icon">
        <svg class="icon"><use href="#i-users"/></svg></span>
      <span class="account-popover-empty-title">No accounts yet.</span>
      <span class="hint">Sign in to play with a Microsoft account.</span>`;
    const add = document.createElement("button");
    add.type = "button";
    add.className = "account-popover-empty-action";
    add.textContent = "Sign in with Microsoft";
    add.addEventListener("click", () => {
      closeAccountPopover();
      openMsLoginModal();
    });
    empty.appendChild(add);
    list.appendChild(empty);
    return;
  }
  for (const account of accounts) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "account-popover-row" + (account.active ? " on" : "");
    row.dataset.popoverAccount = account.id;
    row.title = account.name;
    row.setAttribute("aria-pressed", account.active ? "true" : "false");
    const rowMain = document.createElement("span");
    rowMain.className = "account-popover-card-main";
    rowMain.appendChild(accountAvatar(account));
    const rowText = document.createElement("span");
    rowText.className = "setting-text";
    const rowName = document.createElement("span");
    rowName.className = "account-name";
    rowName.textContent = account.name;
    const rowHint = document.createElement("span");
    rowHint.className = "hint";
    rowHint.textContent = accountTypeLabel(account);
    rowText.append(rowName, rowHint);
    rowMain.appendChild(rowText);
    if (account.active) {
      const check = document.createElement("span");
      check.className = "account-popover-check";
      check.title = "Active account";
      check.setAttribute("aria-label", "Active account");
      check.innerHTML = '<svg class="icon"><use href="#i-check"/></svg>';
      rowMain.appendChild(check);
    } else {
      const use = document.createElement("span");
      use.className = "account-popover-use";
      use.textContent = "Use";
      rowMain.appendChild(use);
    }
    row.appendChild(rowMain);
    row.addEventListener("click", () => {
      // Keep the modal open; the active marker moves before the backend
      // answers, so switching feels instant.
      if (!account.active) selectAccount(account.id);
    });
    list.appendChild(row);
  }
  const activeAccount = accounts.find((account) => account.active)
    || accounts[0];
  placeAccountFlow(list, activeAccount.id, previousFlow, previousId);
}

let accountPopoverCloseTimer = 0;

function openAccountPopover(anchor) {
  const pop = $("#account-popover");
  if (!pop || !anchor) return;
  clearTimeout(accountPopoverCloseTimer);
  accountPopoverPaint = false;
  pop.classList.remove("hidden", "is-closing");
  renderAccountPopover();
  accountPopoverPaint = true;
  // The rail's head lives inside the modal as its close tile (6px inset plus
  // a 1px border): the card is placed so that tile sits exactly on the head.
  // Anchoring the bottom edge lets the panel grow upward as cards expand.
  const head = anchor.querySelector(".skin-tab-head") || anchor;
  const headRect = head.getBoundingClientRect();
  const left = headRect.left - 7;
  const bottom = window.innerHeight - (headRect.bottom + 7);
  pop.style.left = `${left}px`;
  pop.style.top = "auto";
  pop.style.bottom = `${bottom}px`;
  anchor.classList.add("is-open");
  anchor.setAttribute("aria-expanded", "true");
  const first = pop.querySelector(
    ".account-popover-row, .account-popover-add, .account-popover-empty-action");
  if (first) first.focus({ preventScroll: true });
}

function closeAccountPopover() {
  const pop = $("#account-popover");
  const anchor = $(".skin-tab");
  if (anchor) anchor.setAttribute("aria-expanded", "false");
  if (!pop || pop.classList.contains("hidden")) {
    if (anchor) anchor.classList.remove("is-open");
    return;
  }
  const hadFocus = pop.contains(document.activeElement);
  if (hadFocus && anchor) anchor.focus({ preventScroll: true });
  clearTimeout(accountPopoverCloseTimer);
  const finish = () => {
    accountPopoverPaint = false;
    pop.classList.remove("is-closing");
    pop.classList.add("hidden");
    if (anchor) anchor.classList.remove("is-open");
  };
  const reduce = window.matchMedia
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce) {
    finish();
    return;
  }
  pop.classList.add("is-closing");
  accountPopoverCloseTimer = setTimeout(finish, 240);
}

function toggleAccountPopover(anchor) {
  const pop = $("#account-popover");
  if (!pop) return;
  if (pop.classList.contains("hidden")) openAccountPopover(anchor);
  else closeAccountPopover();
}

function fillAccount() {
  const accounts = S.accounts || [];
  const activeAccount = activeGameAccount();

  const status = $("#account-status");
  if (status) {
    status.textContent = activeAccount ? "signed in" : "signed out";
    status.classList.toggle("on", Boolean(activeAccount));
  }

  renderAccountList(accounts);
  renderSkinTab(activeAccount);

  // The Nexi card and the site profile button belong to the site module.
  if (typeof fillNexiAccount === "function") fillNexiAccount(accounts);

  const requesting = $("#ms-requesting");
  if (requesting) {
    requesting.classList.toggle("hidden", msFlow.active || !msFlow.pending);
  }
  const wait = $("#ms-wait");
  if (wait) wait.classList.toggle("hidden", !msFlow.active);
  const pop = $("#account-popover");
  if (pop && !pop.classList.contains("hidden")) renderAccountPopover();
}


function paintAccountSwitch(activeId) {
  for (const account of S.accounts || []) {
    account.active = account.id === activeId;
  }
  S.active_account = activeId;
  // Updates the rail's head and name plus the open accounts modal.
  if (typeof syncSideAccount === "function") syncSideAccount();
  if (screen === "settings") renderAccountList(S.accounts || []);
}

let accountSwitchSeq = 0;

async function selectAccount(accountId) {
  const accounts = S.accounts || [];
  const target = accounts.find((account) => account.id === accountId);
  if (!target || target.active) return;
  const previousId = (accounts.find((account) => account.active) || {}).id || "";
  const token = ++accountSwitchSeq;
  // Move the active marker right away instead of waiting for the backend.
  paintAccountSwitch(accountId);
  setStatus("Active account switched.");
  const result = await call("account_select", accountId);
  // A newer click won the race: let its result stand.
  if (token !== accountSwitchSeq) return;
  if (!result || !result.ok) {
    if (result && result.state) {
      applyState(result.state);
    } else {
      paintAccountSwitch(previousId);
    }
    setStatus((result && result.error) || "Could not switch accounts.", true);
    return;
  }
  if (result.state) applyState(result.state);
  else paintAccountSwitch(accountId);
}

const accountDrag = { row: null, startY: 0, grab: 0, shift: 0, active: false };

function accountDragStart(event) {
  if (event.button !== 0) return;
  if (event.target.closest("button")) return;
  const row = event.target.closest(".account-item");
  if (!row || !row.dataset.accountId) return;
  accountDrag.row = row;
  accountDrag.startY = event.clientY;
  accountDrag.grab = event.clientY - row.getBoundingClientRect().top;
  accountDrag.shift = 0;
  accountDrag.active = false;
  document.addEventListener("pointermove", accountDragMove);
  document.addEventListener("pointerup", accountDragEnd);
  document.addEventListener("pointercancel", accountDragEnd);
}

function reorderAccountRow(list, row, before) {
  const tops = new Map();
  for (const el of list.querySelectorAll(".account-item")) {
    tops.set(el, el.getBoundingClientRect().top);
  }
  if (before) list.insertBefore(row, before);
  else list.appendChild(row);
  for (const [el, top] of tops) {
    if (el === row) continue;
    const delta = top - el.getBoundingClientRect().top;
    if (Math.abs(delta) < 0.5) continue;
    el.style.transition = "none";
    el.style.transform = `translateY(${delta}px)`;
    requestAnimationFrame(() => {
      el.style.transition = "";
      el.style.transform = "";
    });
  }
}

function accountDragMove(event) {
  const row = accountDrag.row;
  if (!row || !row.isConnected) return;
  if (!accountDrag.active) {
    if (Math.abs(event.clientY - accountDrag.startY) < 4) return;
    accountDrag.active = true;
    row.classList.add("dragging");
    document.body.classList.add("account-dragging");
  }
  event.preventDefault();
  const list = $("#account-list");
  if (!list) return;

  // Keep the row's visual top under the pointer.
  const targetTop = event.clientY - accountDrag.grab;
  let rect = row.getBoundingClientRect();
  accountDrag.shift += targetTop - rect.top;
  row.style.transform = `translateY(${accountDrag.shift}px)`;

  const center = targetTop + rect.height / 2;
  const rows = $$(".account-item", list).filter((item) => item !== row);
  const before = rows.find((item) => {
    const box = item.getBoundingClientRect();
    return center < box.top + box.height / 2;
  }) || null;
  if (before ? row.nextElementSibling !== before : row.nextElementSibling) {
    reorderAccountRow(list, row, before);
    // The slot changed — offset the shift so the row does not jump.
    rect = row.getBoundingClientRect();
    accountDrag.shift += targetTop - rect.top;
    row.style.transform = `translateY(${accountDrag.shift}px)`;
  }

  const box = list.getBoundingClientRect();
  if (event.clientY < box.top + 28) list.scrollTop -= 12;
  else if (event.clientY > box.bottom - 28) list.scrollTop += 12;
}

function accountDragEnd() {
  document.removeEventListener("pointermove", accountDragMove);
  document.removeEventListener("pointerup", accountDragEnd);
  document.removeEventListener("pointercancel", accountDragEnd);
  const row = accountDrag.row;
  const active = accountDrag.active;
  accountDrag.row = null;
  accountDrag.active = false;
  accountDrag.shift = 0;
  document.body.classList.remove("account-dragging");
  if (!row) return;
  row.classList.remove("dragging");
  if (!active) return;
  const list = $("#account-list");
  if (!list) return;
  const ids = $$(".account-item", list).map((item) => item.dataset.accountId);
  // The Nexi site account is not shown in the game list; keep it at the
  // position it had so the backend receives the full account order.
  const all = S.accounts || [];
  for (const account of all) {
    if (account.type !== "nexi") continue;
    const pos = Math.min(all.indexOf(account), ids.length);
    ids.splice(pos, 0, account.id);
  }
  row.style.transition = "transform .18s var(--ease)";
  row.style.transform = "translateY(0)";
  setTimeout(() => {
    if (row.isConnected) {
      row.style.transition = "";
      row.style.transform = "";
    }
    const current = (S.accounts || []).map((account) => account.id);
    if (ids.join("|") !== current.join("|")) reorderAccounts(ids);
  }, 180);
}

async function reorderAccounts(ids) {
  const result = await call("account_reorder", ids);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not reorder accounts.",
      true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
}

async function changeTheme(theme) {
  applyTheme(theme);
  const result = await call("set_theme", theme);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save the theme.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Theme: ${THEME_NAMES[theme] || theme}.`);
}

async function applyCustomColor() {
  const input = $("#custom-color-input");
  if (!input) return;
  
  const hex = input.value;
  
  // Apply the custom color using the shared function
  applyCustomColorToTheme(hex);
  
  // Save to backend
  const result = await call("set_custom_color", hex);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save custom colour.", true);
    return;
  }
  
  if (result.state) {
    applyState(result.state);
    // Update the swatch color for the custom theme option
    const customOption = $("[data-theme-option='custom']");
    if (customOption) {
      customOption.style.setProperty("--swatch", hex);
    }
  }
  setStatus(`Custom colour applied: ${hex}`);
  
  // Refresh the home panorama for the new accent.
  if (typeof refreshHomePanorama === "function") refreshHomePanorama();
}

async function changeDesign(design) {
  if (!DESIGNS.includes(design)) return;
  applyDesign(design);
  const result = await call("set_design", design);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save the design.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Design: ${DESIGN_NAMES[design] || design}.`);
}

async function changeMode(mode) {
  if (!MODES.includes(mode)) return;
  applyMode(mode);
  const result = await call("set_color_mode", mode);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the colour mode.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Colour mode: ${mode === "light" ? "Light" : "Dark"}.`);
}

async function changeWinter(enabled) {
  S.snow = !!enabled;
  applyWinter(S.snow);
  fillAppearanceOptions();
  const result = await call("set_snow", S.snow);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the snowfall.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(S.snow ? "Snowfall: on." : "Snowfall: off.");
}

async function changeHideBrand(hidden) {
  S.hide_brand = !!hidden;
  applyBrandHidden(S.hide_brand);
  fillAppearanceOptions();
  const result = await call("set_hide_brand", S.hide_brand);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the top bar brand.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(S.hide_brand ? "Top bar brand: hidden." : "Top bar brand: shown.");
}

async function changeNavPosition(position) {
  if (!NAV_POSITIONS.includes(position)) return;
  S.nav_position = position;
  applyNavPosition(position);
  fillAppearanceOptions();
  const result = await call("set_nav_position", position);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the tab position.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Main tabs: ${position === "left" ? "Left" : "Top"}.`);
}

async function changeBuildsPosition(position) {
  if (!BUILDS_POSITIONS.includes(position)) return;
  S.builds_position = position;
  applyBuildsPosition(position);
  fillAppearanceOptions();
  const result = await call("set_builds_position", position);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the builds panel.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(position === "profiles"
    ? "Builds moved into the Profiles tab."
    : "Builds are back in the sidebar.");
}

async function changeHeaderPosition(position) {
  if (!HEADER_POSITIONS.includes(position)) return;
  S.header_position = position;
  applyHeaderPosition(position);
  fillAppearanceOptions();
  const result = await call("set_header_position", position);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the build header position.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(position === "right"
    ? "Build header moved to the right side."
    : "Build header is back on top.");
}

async function changeLanguage(language) {
  if (!LANGUAGES.includes(language)) return;
  applyLanguage(language);
  const result = await call("set_language", language);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the language.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(`Language: ${language === "ru" ? "Русский" : "English"}.`);
}

/* Settings has one companion, Axi, and one switch for it. */
async function togglePet() {
  const next = S.pet === "none" ? "axi" : "none";
  applyPet(next);
  renderPetSwitch();
  const result = await call("set_pet", next);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not save the companion.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(next === "none" ? "Companion hidden." : "Companion: Axi.");
}

async function pickBackground() {
  const result = await call("background_pick");
  if (!result || !result.ok) {
    if (result && result.cancelled) return;
    setStatus((result && result.error)
      || "Could not set the background.", true);
    return;
  }
  if (result.state) applyState(result.state);
  fillBackground();
  setStatus("Home background saved.");
}

async function useBackground(file, source) {
  const result = await call("background_use", file, source);
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not set the background.", true);
    return;
  }
  if (result.state) applyState(result.state);
  fillBackground();
  setStatus("Home background saved.");
}

async function removeBackground(file) {
  const result = await call("background_remove", file);
  if (!result || !result.ok) {
    if (result && result.state) applyState(result.state);
    setStatus((result && result.error)
      || "Could not remove the background.", true);
    return;
  }
  if (result.state) applyState(result.state);
  fillBackground();
  setStatus("Background removed from history.");
}

async function refreshBackgrounds() {
  await refreshState();
  fillBackground();
}

async function openBackgroundDefaultsFolder() {
  const result = await call("background_open_defaults");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not open the default backgrounds folder.", true);
  }
}

async function clearBackground() {
  const result = await call("background_clear");
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not clear the background.", true);
    if (result && result.state) applyState(result.state);
    return;
  }
  if (result.state) applyState(result.state);
  fillBackground();
  setStatus("Home background cleared.");
}

async function removeAccount(accountId) {
  const account = (S.accounts || []).find((item) => item.id === accountId);
  const result = await call("account_remove", accountId);
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not remove the account.",
      true);
    return;
  }
  msFlow.active = false;
  if (account && account.type === "nexi") {
    nexiFlow.active = false;
    nexiFlow.login = "";
    nexiFlow.email = "";
  }
  if (typeof nexiLink !== "undefined" && nexiLink.token
      && nexiLink.selected === accountId) {
    closeNexiLinkPrompt();
  }
  if (result.state) applyState(result.state);
  setStatus(account ? `Removed ${account.name}.` : "Account removed.");
}

/* The account card keeps a small "Sign in with Microsoft" entry button; the
   explanation and the browser-flow state open in a dialog. */
function openMsLoginModal() {
  const modal = $("#ms-login-modal");
  if (!modal) return;
  modal.classList.remove("hidden");
  if (!msFlow.active && !msFlow.pending) {
    msLogin();
    return;
  }
  const target = msFlow.active ? $("#btn-ms-cancel") : null;
  if (target) target.focus();
}

function closeMsLoginModal() {
  const modal = $("#ms-login-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("hidden");
  const button = $("#btn-ms-open");
  if (button) button.focus();
}

/* The device-code flow shows a short code; the Microsoft page is opened for
   the player, but the code can also be copied and typed on any device. */
function showMsDevice(code, uri) {
  msFlow.active = true;
  msFlow.pending = false;
  msFlow.code = String(code || "");
  msFlow.uri = uri || "https://microsoft.com/devicelogin";
  const box = $("#ms-device-code");
  if (box) box.textContent = msFlow.code;
  const link = $("#ms-device-link");
  if (link) link.href = msFlow.uri;
  // The plain page is opened on purpose: the ?otc= shortcut makes Microsoft
  // answer "The application is a first party application..." So the code is
  // copied instead, ready to paste with Ctrl+V.
  if (msFlow.code) copyStatusText(msFlow.code);
  fillAccount();
}

async function copyMsCode() {
  if (!msFlow.code) return;
  const ok = await copyStatusText(msFlow.code);
  setStatus(ok ? "Code copied." : "Could not copy the code.", !ok);
}

function msLoginLoading(on) {
  msFlow.pending = on;
  fillAccount();
}

async function msLogin() {
  if (msFlow.active || msFlow.pending) return;
  msLoginLoading(true);
  let result = null;
  try {
    result = await call("ms_login");
  } finally {
    msLoginLoading(false);
  }
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not start Microsoft sign-in.", true);
    closeMsLoginModal();
    return;
  }
  showMsDevice(result.user_code, result.verification_uri);
  setStatus("Waiting for Microsoft sign-in…");
}

async function msCancel() {
  await call("ms_cancel_login");
  msFlow.active = false;
  msFlow.pending = false;
  fillAccount();
  closeMsLoginModal();
  setStatus("Microsoft sign-in cancelled.");
}

/* ---------------------------------------------- per-profile game defaults */

const GAME_DEFAULTS = {
  gui_scale: 0, fov: 70, render_distance: 12,
  brightness: 50, particles: 0, fps_limit: 260,
  mouse_sensitivity: 100, language: "en_us", apply_on_launch: true,
};
const GAME_DEFAULT_LIMITS = {
  gui_scale: [0, 4], fov: [30, 110], render_distance: [2, 32],
  brightness: [0, 100], particles: [0, 2], fps_limit: [1, 260],
  mouse_sensitivity: [0, 200],
};

function normalizeGameDefaults(values) {
  const data = { ...GAME_DEFAULTS };
  if (values && typeof values === "object") {
    for (const [key, [low, high]] of Object.entries(GAME_DEFAULT_LIMITS)) {
      const value = Number(values[key]);
      if (Number.isFinite(value)) {
        data[key] = Math.max(low, Math.min(high, Math.round(value)));
      }
    }
    const language = String(values.language || data.language).toLowerCase();
    data.language = ["en_us", "ru_ru"].includes(language)
      ? language : "en_us";
    data.apply_on_launch = values.apply_on_launch !== false;
  }
  return data;
}

function updateRangeFill(input) {
  if (!input) return;
  const min = Number(input.min) || 0;
  const max = Number(input.max);
  const value = Number(input.value);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty("--fill", `${Math.max(0, Math.min(100, pct))}%`);
}

function renderDefaultsValues() {
  const fov = $("#default-fov");
  const distance = $("#default-distance");
  const brightness = $("#default-brightness");
  const sensitivity = $("#default-sensitivity");
  for (const input of [fov, distance, brightness, sensitivity]) {
    updateRangeFill(input);
  }
  if (fov) $("#default-fov-value").textContent = `${fov.value}°`;
  if (distance) $("#default-distance-value").textContent = distance.value;
  if (brightness) {
    $("#default-brightness-value").textContent = `${brightness.value}%`;
  }
  if (sensitivity) {
    $("#default-sensitivity-value").textContent = `${sensitivity.value}%`;
  }
}

function fillGameDefaults() {
  const hasProfile = !!S.instance;
  const values = normalizeGameDefaults(S.instance && S.instance.defaults);
  const fields = {
    "#default-gui-scale": values.gui_scale,
    "#default-particles": values.particles,
    "#default-fps": values.fps_limit,
    "#default-fov": values.fov,
    "#default-distance": values.render_distance,
    "#default-brightness": values.brightness,
    "#default-sensitivity": values.mouse_sensitivity,
    "#default-language": values.language,
  };
  for (const [selector, value] of Object.entries(fields)) {
    const input = $(selector);
    if (!input) continue;
    // Never fight the pointer while a slider is being dragged.
    if (!m3FieldActive(input)) input.value = String(value);
    input.disabled = !hasProfile;
  }
  const autoApply = $("#default-apply-on-launch");
  if (autoApply) {
    autoApply.checked = values.apply_on_launch;
    autoApply.disabled = !hasProfile;
  }
  const label = $("#defaults-profile");
  if (label) {
    label.textContent = hasProfile ? S.instance.name : "No profile selected";
  }
  const apply = $("#btn-apply-defaults");
  if (apply) {
    apply.disabled = false;
    gateControl(apply, hasProfile ? "" : "Select a profile first.");
  }
  renderDefaultsValues();
}

function readGameDefaults() {
  const value = (selector, fallback) => {
    const input = $(selector);
    return input ? input.value : fallback;
  };
  return normalizeGameDefaults({
    gui_scale: value("#default-gui-scale", 0),
    particles: value("#default-particles", 0),
    fps_limit: value("#default-fps", 260),
    fov: value("#default-fov", 70),
    render_distance: value("#default-distance", 12),
    brightness: value("#default-brightness", 50),
    mouse_sensitivity: value("#default-sensitivity", 100),
    language: value("#default-language", "en_us"),
    apply_on_launch: $("#default-apply-on-launch")?.checked !== false,
  });
}

let defaultsSaveTimer = 0;

function queueGameDefaultsSave() {
  if (!S.instance) return;
  clearTimeout(defaultsSaveTimer);
  defaultsSaveTimer = setTimeout(saveGameDefaults, 250);
}

async function saveGameDefaults() {
  clearTimeout(defaultsSaveTimer);
  if (!S.instance) return;
  const slug = S.instance.slug;
  const result = await call("set_game_defaults", readGameDefaults());
  if (!result || !result.ok) {
    setStatus((result && result.error) || "Could not save game defaults.",
              true);
    return;
  }
  // Adopt the saved state only while the same profile is still selected.
  if (result.state && S.instance && S.instance.slug === slug) {
    applyState(result.state);
  }
  setStatus(result.message || "Game defaults saved.");
}

async function applyGameDefaults() {
  if (!S.instance) return;
  const result = await call("apply_game_defaults", readGameDefaults());
  if (!result || !result.ok) {
    setStatus((result && result.error)
      || "Could not write options.txt.", true);
    return;
  }
  if (result.state) applyState(result.state);
  setStatus(result.message || "Game defaults written to options.txt.");
}

async function applyJavaPath() {
  const value = $("#java-path").value.trim();
  const result = await call("set_java", value);
  if (result.state) applyState(result.state);
  if (result.ok) {
    setStatus(result.state && result.state.java
      ? `Java set: ${result.state.java}`
      : "Java set to automatic.");
  } else {
    setStatus(result.error || "That Java path is not valid.", true);
  }
}

async function pickJava() {
  const result = await call("pick_java");
  if (result.cancelled) return;
  if (result.state) applyState(result.state);
  if (result.ok) setStatus(`Java set: ${result.state.java}`);
  else setStatus(result.error || "Could not set Java.", true);
}

async function useAutoJava() {
  const result = await call("set_java", "");
  if (result.state) applyState(result.state);
  setStatus("Java set to automatic.");
}

/* Custom Java runtimes (Eclipse Temurin) downloaded from Settings → Game. */
const javaDownloadState = {
  open: false,
  loading: false,
  installing: "",
  data: null,
  error: "",
  status: "",
};

async function refreshJavaCatalog(keepError = false) {
  javaDownloadState.loading = true;
  if (!keepError) javaDownloadState.error = "";
  renderJavaDownloadModal();
  let result;
  try {
    result = await call("java_custom_list");
  } catch (error) {
    result = { ok: false, error: String(error) };
  }
  javaDownloadState.loading = false;
  if (!result || !result.ok) {
    javaDownloadState.error = (result && result.error)
      || "Could not load the Java list.";
  } else {
    javaDownloadState.data = result;
  }
  renderJavaDownloadModal();
}

function renderJavaDownloadModal() {
  const modal = $("#java-download-modal");
  const list = $("#java-version-list");
  if (!modal || !list) return;
  const status = $("#java-download-status");
  if (status) {
    status.textContent = javaDownloadState.error || javaDownloadState.status;
    status.classList.toggle("error", Boolean(javaDownloadState.error));
  }
  list.replaceChildren();
  const data = javaDownloadState.data;
  if (javaDownloadState.loading && !data) {
    list.appendChild(elem("div", "template-empty",
      "Checking installed Java versions…"));
    return;
  }
  if (!data) {
    list.appendChild(elem("div", "template-empty",
      "No Java versions available."));
    return;
  }
  const installed = new Map((data.installed || [])
    .map((item) => [String(item.feature), item]));
  for (const item of data.available || []) {
    const feature = String(item.feature || "");
    const info = installed.get(feature);
    const row = elem("div",
      `java-version-row${info && info.active ? " active" : ""}`);
    const icon = elem("span", "java-version-icon");
    icon.innerHTML = '<svg class="icon"><use href="#i-download"/></svg>';
    const body = elem("div", "java-version-info");
    body.appendChild(elem("span", "java-version-name",
      item.label || `Java ${feature}`));
    body.appendChild(elem("span", "java-version-note",
      info ? `${info.version || ""} · ${info.path || ""}` : (item.note || "")));
    if (info && info.active) {
      body.appendChild(elem("span", "java-version-badge", "In use"));
    }
    const actions = elem("div", "java-version-actions");
    const busy = javaDownloadState.installing === feature;
    if (info) {
      if (!info.active) {
        const useButton = templateIconButton("Use", "i-check", "btn ghost sm");
        useButton.disabled = Boolean(javaDownloadState.installing);
        useButton.addEventListener("click", () => useDownloadedJava(info.path));
        actions.appendChild(useButton);
      }
      const removeButton = templateIconButton("Remove", "i-trash",
        "btn ghost sm");
      removeButton.disabled = Boolean(javaDownloadState.installing);
      removeButton.addEventListener("click", () => removeDownloadedJava(feature));
      actions.appendChild(removeButton);
    } else {
      const downloadButton = templateIconButton(
        busy ? "Downloading…" : "Download",
        busy ? "i-spinner" : "i-download", "btn primary sm");
      downloadButton.disabled = Boolean(javaDownloadState.installing);
      downloadButton.addEventListener("click", () => downloadCustomJava(feature));
      actions.appendChild(downloadButton);
    }
    row.append(icon, body, actions);
    list.appendChild(row);
  }
}

async function downloadCustomJava(feature) {
  if (javaDownloadState.installing) return;
  javaDownloadState.installing = feature;
  javaDownloadState.error = "";
  javaDownloadState.status = `Downloading Java ${feature}… this can take a minute.`;
  renderJavaDownloadModal();
  let result;
  try {
    result = await call("java_custom_install", feature);
  } catch (error) {
    result = { ok: false, error: String(error) };
  }
  javaDownloadState.installing = "";
  if (result && result.state) applyState(result.state);
  if (!result || !result.ok) {
    javaDownloadState.status = "";
    javaDownloadState.error = (result && result.error) || "Java download failed.";
    await refreshJavaCatalog(true);
    return;
  }
  javaDownloadState.status = result.message || `Java ${feature} downloaded.`;
  setStatus(javaDownloadState.status);
  await refreshJavaCatalog();
}

async function useDownloadedJava(path) {
  if (!path) return;
  const result = await call("set_java", path);
  if (result && result.state) applyState(result.state);
  if (result && result.ok) {
    javaDownloadState.status = result.state && result.state.java
      ? `Java set: ${result.state.java}` : "Java selected.";
    setStatus(javaDownloadState.status);
    await refreshJavaCatalog();
  } else {
    javaDownloadState.status = "";
    javaDownloadState.error = (result && result.error) || "Could not select Java.";
    renderJavaDownloadModal();
  }
}

async function removeDownloadedJava(feature) {
  if (javaDownloadState.installing) return;
  const result = await call("java_custom_remove", feature);
  if (result && result.state) applyState(result.state);
  if (!result || !result.ok) {
    javaDownloadState.status = "";
    javaDownloadState.error = (result && result.error) || "Could not remove Java.";
    await refreshJavaCatalog(true);
    return;
  }
  javaDownloadState.status = result.message || `Java ${feature} removed.`;
  await refreshJavaCatalog();
}

function openJavaDownloadModal() {
  const modal = $("#java-download-modal");
  if (!modal) return;
  javaDownloadState.open = true;
  javaDownloadState.error = "";
  javaDownloadState.status = "";
  modal.classList.remove("hidden");
  document.body.classList.add("version-picker-open");
  refreshJavaCatalog();
}

function closeJavaDownloadModal() {
  const modal = $("#java-download-modal");
  if (!modal) return;
  javaDownloadState.open = false;
  modal.classList.add("hidden");
  document.body.classList.remove("version-picker-open");
}

let playBusy = false;

function runningSlugs() {
  if (Array.isArray(S.running)) return S.running;
  return S.game_running && S.game_instance ? [S.game_instance] : [];
}

function startingSlugs() {
  return Array.isArray(S.launching_slugs) ? S.launching_slugs : [];
}

/* The game is still running while it saves and closes after Stop; only then
   does the Kill button show up for a forced termination. */
let stoppingSlugs = [];

function isInstanceStopping(slug) {
  return !!slug && stoppingSlugs.includes(slug);
}

function markStopping(slug) {
  if (!slug) return;
  stoppingSlugs = withoutSlug(stoppingSlugs, slug).concat(slug);
}

function clearStopping(slug) {
  stoppingSlugs = withoutSlug(stoppingSlugs, slug);
}

function isInstanceRunning(slug) {
  return !!slug && runningSlugs().includes(slug);
}

function isInstanceStarting(slug) {
  return !!slug && startingSlugs().includes(slug);
}

function withoutSlug(list, slug) {
  return (list || []).filter((item) => item !== slug);
}

function markStarting(slug) {
  if (!slug) return;
  clearStopping(slug);
  S.launching_slugs = withoutSlug(startingSlugs(), slug).concat(slug);
  S.launching = true;
}

function clearStarting(slug) {
  S.launching_slugs = withoutSlug(startingSlugs(), slug);
  S.launching = S.launching_slugs.length > 0;
}

function markRunning(slug) {
  if (!slug) return;
  clearStopping(slug);
  S.running = withoutSlug(runningSlugs(), slug).concat(slug);
  S.game_running = true;
  if (S.selected === slug) S.game_instance = slug;
}

function clearRunning(slug) {
  S.running = withoutSlug(runningSlugs(), slug);
  S.game_running = S.running.length > 0;
  if (S.game_instance === slug) S.game_instance = S.running[0] || "";
  clearStopping(slug);
}

function syncPlay() {
  const slug = S.instance ? S.instance.slug : "";
  const starting = isInstanceStarting(slug);
  const showRunning = isInstanceRunning(slug);
  const stopping = showRunning && isInstanceStopping(slug);
  const play = $("#btn-play");
  const row = $("#play-running");
  play.classList.toggle("hidden", showRunning);
  row.classList.toggle("hidden", !showRunning);
  play.classList.toggle("starting", starting);
  // While the game is still being prepared the same button cancels the
  // launch instead of sitting disabled.
  play.disabled = playBusy || showRunning;
  play.title = showRunning ? "This profile is already running."
    : (starting ? "Cancel launch" : "");
  $("#play-label").textContent = starting ? "Cancel launch" : "Play";
  const playIcon = play.querySelector(".icon use");
  if (playIcon) setIconHref(playIcon, starting ? "i-stop" : "i-play");
  const stop = $("#btn-stop");
  const restart = $("#btn-restart");
  // After Stop the same control becomes the forced Kill action: its label
  // changes instead of adding a second button next to it.
  stop.disabled = playBusy || !showRunning;
  stop.classList.toggle("danger", stopping);
  stop.classList.toggle("ghost", !stopping);
  stop.title = stopping ? "Force kill the game" : "Stop the game";
  const stopLabel = $("#stop-label");
  if (stopLabel) stopLabel.textContent = stopping ? "Kill" : "Stop";
  const stopIcon = $("#stop-icon");
  if (stopIcon) setIconHref(stopIcon, stopping ? "i-x" : "i-stop");
  restart.classList.toggle("hidden", stopping);
  restart.disabled = playBusy || !showRunning || stopping;
  if (typeof syncHome === "function") syncHome();
  if (typeof renderLauncherActivity === "function") renderLauncherActivity();
}

async function cancelLaunch(slug) {
  const target = slug || (S.instance ? S.instance.slug : "");
  if (playBusy || !target) return;
  playBusy = true;
  syncPlay();
  if (typeof renderHome === "function") renderHome();
  setStatus("Cancelling launch…");
  let result;
  try {
    result = await call("game_stop");
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  playBusy = false;
  if (!result || !result.ok) {
    syncPlay();
    if (typeof renderHome === "function") renderHome();
    if (typeof renderLaunchTask === "function") renderLaunchTask();
    setStatus((result && result.error) || "Could not cancel the launch.", true);
    return;
  }
  clearStarting(target);
  if (typeof finishLaunchTask === "function") finishLaunchTask(target);
  syncPlay();
  if (typeof renderHome === "function") renderHome();
  setStatus(result.message || "Launch cancelled.");
}

async function play() {
  const slug = S.instance ? S.instance.slug : "";
  if (!slug || playBusy) return;
  if (isInstanceStarting(slug)) {
    await cancelLaunch(slug);
    return;
  }
  if (isInstanceRunning(slug)) return;
  markStarting(slug);
  if (typeof startLaunchTask === "function") startLaunchTask(slug);
  syncPlay();
  setStatus(`Starting "${S.instance.name}"…`);
  let result;
  try {
    result = await call("play");
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  if (!result || !result.ok) {
    clearStarting(slug);
    if (typeof finishLaunchTask === "function") finishLaunchTask(slug);
    syncPlay();
    if (result && result.cancelled) {
      setStatus(result.error || "Launch cancelled.");
    } else {
      setStatus((result && result.error) || "Could not start the game.", true);
    }
  } else {
    // Pick up the launch time so Home can list this build first.
    refreshState();
  }
}

async function stopGame() {
  if (playBusy || !S.instance) return;
  const slug = S.instance.slug;
  if (isInstanceStopping(slug)) return;
  playBusy = true;
  syncPlay();
  setStatus("Closing the game and saving the world…");
  let result;
  try {
    result = await call("game_stop");
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  playBusy = false;
  if (!result || !result.ok) {
    syncPlay();
    setStatus((result && result.error) || "Could not stop the game.", true);
    return;
  }
  if (!result.stopping) {
    clearRunning(slug);
    clearStarting(slug);
    if (typeof finishLaunchTask === "function") finishLaunchTask(slug);
    syncPlay();
    setStatus(result.message || "Game stopped.");
    return;
  }
  markStopping(slug);
  syncPlay();
  setStatus(result.message || "Closing the game and saving the world…");
}

/* Forced termination skips Minecraft's save-on-close path, so Kill opens a
   warning first and only the confirmation actually kills the process. */
let killDialogSlug = "";

function runningKillTarget() {
  if (S.instance && isInstanceRunning(S.instance.slug)) return S.instance.slug;
  const running = runningSlugs();
  return running.length ? running[0] : "";
}

function openKillConfirm(slug) {
  if (playBusy) return;
  const target = slug || runningKillTarget();
  const modal = $("#kill-modal");
  if (!target || !isInstanceRunning(target) || !modal) return;
  killDialogSlug = target;
  modal.classList.remove("hidden");
  if (typeof syncDialogOpen === "function") syncDialogOpen();
  const cancel = $("#btn-kill-cancel");
  if (cancel) cancel.focus();
}

function closeKillConfirm() {
  const modal = $("#kill-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  modal.classList.add("hidden");
  killDialogSlug = "";
  if (typeof syncDialogOpen === "function") syncDialogOpen();
}

function confirmKill() {
  const target = killDialogSlug;
  closeKillConfirm();
  if (target) killGame(target);
}

function initKillDialog() {
  const modal = $("#kill-modal");
  if (!modal) return;
  modal.addEventListener("click", (event) => {
    if (event.target.closest("[data-kill-close]")) closeKillConfirm();
  });
  const cancel = $("#btn-kill-cancel");
  if (cancel) cancel.addEventListener("click", closeKillConfirm);
  const confirm = $("#btn-kill-confirm");
  if (confirm) confirm.addEventListener("click", confirmKill);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !modal.classList.contains("hidden")) {
      event.preventDefault();
      closeKillConfirm();
    }
  });
}

async function killGame(slug) {
  if (playBusy) return;
  const target = slug || (S.instance ? S.instance.slug : "");
  if (!target || !isInstanceRunning(target)) return;
  playBusy = true;
  syncPlay();
  setStatus("Killing the game…");
  // The backend kills the selected profile, so make sure the target is the
  // active one when Kill was pressed from Home for another build.
  if (S.instance && S.instance.slug !== target) {
    try {
      await selectProfileSilently(target);
    } catch (error) {
      /* Fall through: the backend still answers with an error if it cannot
         address the profile. */
    }
  }
  let result;
  try {
    result = await call("game_kill");
  } catch (error) {
    result = { ok: false, error: String((error && error.message) || error) };
  }
  playBusy = false;
  if (!result || !result.ok) {
    syncPlay();
    setStatus((result && result.error) || "Could not kill the game.", true);
    return;
  }
  clearRunning(target);
  clearStarting(target);
  if (typeof finishLaunchTask === "function") finishLaunchTask(target);
  syncPlay();
  setStatus(result.message || "Game killed.");
  if (typeof maybeReloadHome === "function") maybeReloadHome();
}

initKillDialog();

async function restartGame() {
  if (playBusy || !S.instance) return;
  const slug = S.instance.slug;
  playBusy = true;
  clearRunning(slug);
  markStarting(slug);
  if (typeof startLaunchTask === "function") startLaunchTask(slug);
  syncPlay();
  setStatus("Restarting the game…");
  const result = await call("game_restart");
  playBusy = false;
  if (!result.ok) {
    clearStarting(slug);
    if (typeof finishLaunchTask === "function") finishLaunchTask(slug);
    syncPlay();
    setStatus(result.error || "Could not restart the game.", true);
  }
}

/* delete: two clicks, the second one really removes the profile. The menu stays
   open between them, so the target slug is kept here rather than read from the
   selection (the menu can point at a profile that is not selected yet). */
let confirmTimer = null;
let deleteSlug = "";

function resetDeleteConfirm() {
  clearTimeout(confirmTimer);
  confirmTimer = null;
  deleteSlug = "";
  const button = $('#profile-menu [data-profile-action="delete"]');
  if (!button) return;
  button.classList.remove("confirm");
  button.querySelector(".ctx-label").textContent = "Delete";
}

function onDelete(slug) {
  const target = slug || (S.instance ? S.instance.slug : "");
  if (!target) return;
  const button = $('#profile-menu [data-profile-action="delete"]');
  if (!button) return;
  if (deleteSlug !== target || !button.classList.contains("confirm")) {
    resetDeleteConfirm();
    deleteSlug = target;
    button.classList.add("confirm");
    button.querySelector(".ctx-label").textContent = "Confirm delete";
    const item = S.instances.find((inst) => inst.slug === target);
    const name = item ? item.name : target;
    setStatus(`Press Delete again to permanently remove "${name}" — its worlds, mods and configs are deleted, shared versions stay.`);
    confirmTimer = setTimeout(resetDeleteConfirm, 5000);
    return;
  }
  resetDeleteConfirm();
  hideProfileMenu();
  call("delete", target).then(async (result) => {
    resetDeleteConfirm();
    if (result.state) applyState(result.state);
    else await refreshState();
    if (result.message) setStatus(result.message);
  });
}
