import { setupDataSettings } from "./data-settings.js";
import { taskLink, taskLinks } from "./data.js";
import { existingLabels, inBranch, labelName, normalizeLabel, updateLabel } from "./labels.js";

const storageKey = "fusen.board.v1";
const pinLimit = 3;
const frontLabel = "前面";
const statuses = { active: "今作業中", queued: "未着手", done: "完了" };
const emptyState = () => ({ tasks: [], pins: [] });
const get = (id) => document.getElementById(id);
const editor = get("editor");
const titleInput = get("task-title");
const noteInput = get("task-note");
const linkFields = get("task-links");
const titleLookups = new WeakMap();
const labelsInput = get("task-labels");
const statusInput = get("task-status");
const pip = window.documentPictureInPicture;

let state = emptyState();
let editingId = null;
let editorSession = 0;
let pipWindow = null;
let openingWindow = false;
let canSave = true;
let selectedLabelFilters = [];
let nameFilter = "";
let completedBeforeSearch = null;
let dataSettings;
const notebookViews = new Set();
let drafts = {};
try {
  drafts = JSON.parse(localStorage.getItem("fusen.drafts.v1")) ?? {};
} catch { /* 保存できない場合も入力は継続できる */ }

function rememberDraft(key, value) {
  drafts[key] = value;
  try {
    localStorage.setItem("fusen.drafts.v1", JSON.stringify(drafts));
  } catch { /* 入力中の内容はメモリに保持する */ }
  dataSettings?.schedule();
}

function record(task, body, kind = "note") {
  task.logs ??= [];
  task.logs.unshift({ id: crypto.randomUUID(), createdAt: new Date().toISOString(), body, kind });
}

function normalizeSearch(value) {
  return value.normalize("NFKC").toLocaleLowerCase("ja").trim();
}

function hasFilters() {
  return Boolean(nameFilter || selectedLabelFilters.length);
}

function inputLabels() {
  return [...new Set(labelsInput.value.split(/[,、]/).map(normalizeLabel)
    .filter((label) => label && label !== frontLabel))];
}

function updateLabelSelection() {
  const selected = inputLabels();
  for (const choice of get("label-choices").children) {
    choice.setAttribute("aria-pressed", String(selected.includes(choice.dataset.label)));
  }
}

function renderLabelChoices() {
  const labels = existingLabels(state).filter((label) => label !== frontLabel);
  get("label-choices-group").hidden = !labels.length;
  get("label-choices").replaceChildren(...labels.map((label) => {
    const choice = button(labelName(label), "button label-choice", () => {
      const selected = inputLabels();
      labelsInput.value = (selected.includes(label)
        ? selected.filter((item) => item !== label)
        : [...selected, label]).join(", ");
      updateLabelSelection();
    });
    choice.dataset.label = label;
    return choice;
  }));
  updateLabelSelection();
}

function matchesFilters(task) {
  const matchesText = !nameFilter || [
    task.title, task.note, task.nextStep, ...taskLinks(task).flatMap(({ url, name }) => [url, name]),
    ...(task.logs ?? []).map((log) => log.body),
  ].some((value) => typeof value === "string" && normalizeSearch(value).includes(nameFilter));
  const matchesLabels = !selectedLabelFilters.length || selectedLabelFilters.some((value) => {
    if (value === "unlabeled") return !task.labels?.length;
    const path = value.slice("label:".length);
    return (task.labels ?? []).some((label) => inBranch(label, path));
  });
  return matchesText && matchesLabels;
}

function searchParts(value) {
  const tag = /(?:^|\s)[#＃]([^#＃]*)$/.exec(value);
  if (tag) {
    const prefix = value.slice(0, tag.index).trimEnd();
    return { text: prefix, prefix, label: tag[1], explicit: true };
  }
  const token = /\S+$/.exec(value);
  return { text: value, prefix: token ? value.slice(0, token.index).trimEnd() : value, label: token?.[0] ?? "", explicit: false };
}

function setSearch(value) {
  get("name-filter").value = value;
  nameFilter = normalizeSearch(searchParts(value).text);
  render();
}

function renderFilterChoices() {
  const input = get("name-filter");
  const parts = searchParts(input.value);
  const query = normalizeSearch(parts.label).replace(/\s*[/／]\s*/g, "/");
  const choices = [
    { label: "ラベルなし", value: "unlabeled" },
    ...existingLabels(state).map((label) => ({ label, value: "label:" + label })),
  ];
  const candidates = parts.explicit || query ? choices.filter(({ label, value }) =>
    !selectedLabelFilters.includes(value) && normalizeSearch(label).includes(query)) : [];
  get("label-filter-choices").replaceChildren(...candidates.map(({ label, value }) =>
    button(labelName(label), "button label-choice", () => {
      selectedLabelFilters.push(value);
      setSearch(parts.prefix);
      input.focus();
    })));
  get("label-filter-empty").hidden = !parts.explicit || Boolean(candidates.length);
}

function renderFilter() {
  get("selected-label-filters").hidden = !selectedLabelFilters.length;
  get("selected-label-filters").replaceChildren(...selectedLabelFilters.map((value) => {
    const label = value === "unlabeled" ? "ラベルなし" : labelName(value.slice("label:".length));
    const remove = button(label + " ×", "button label-choice selected-label", () => {
      selectedLabelFilters = selectedLabelFilters.filter((item) => item !== value);
      render();
      get("name-filter").focus();
    });
    remove.setAttribute("aria-label", label + "の絞り込みを解除");
    return remove;
  }));
  renderFilterChoices();
  get("clear-filters").hidden = !hasFilters() && !get("name-filter").value;
  const candidates = state.tasks.filter((task) => task.status !== "active");
  get("filter-result").textContent = hasFilters()
    ? candidates.filter(matchesFilters).length + " / " + candidates.length + " 件が一致（今作業中を除く）"
    : "";
}

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content) node.textContent = content;
  return node;
}

function icon(name) {
  const node = element("span", "icon icon-" + name);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function button(label, className, click, iconName) {
  const control = element("button", className, iconName ? "" : label);
  control.type = "button";
  if (iconName) {
    control.append(icon(iconName));
    control.setAttribute("aria-label", label);
    control.title = label;
  }
  control.addEventListener("click", click);
  return control;
}

function notify(message = "") {
  get("notification").textContent = message;
}

function parseState(value) {
  if (value === null) return emptyState();
  const saved = JSON.parse(value);
  if (!Array.isArray(saved?.tasks) || !Array.isArray(saved?.pins)) {
    throw new Error("保存データの形式が異なります");
  }
  saved.labels = [...new Set((saved.labels ?? []).map(normalizeLabel).filter((label) => label && label !== frontLabel))];
  let activeFound = false;
  for (const task of saved.tasks) {
    task.labels = [...new Set((task.labels ?? []).map(normalizeLabel).filter(Boolean))];
    task.logs ??= [];
    if (task.status === "active") {
      task.status = activeFound ? "queued" : "active";
      activeFound = true;
    }
  }
  syncPinnedLabels(saved);
  return saved;
}

function syncPinnedLabels(next) {
  for (const task of next.tasks) {
    task.labels = (task.labels ?? []).filter((label) => label !== frontLabel);
    if (next.pins.includes(task.id) || task.status === "active") task.labels.push(frontLabel);
  }
}

function updateStorageLabel() {
  const label = get("storage-label");
  label.lastChild.textContent = canSave ? "このブラウザに保存" : "変更は一時保存のみ";
  label.classList.toggle("storage-unavailable", !canSave);
}

function change(mutate) {
  let next = structuredClone(state);
  try {
    if (canSave) next = parseState(localStorage.getItem(storageKey));
  } catch {
    canSave = false;
  }
  if (mutate(next) === false) return false;
  syncPinnedLabels(next);
  state = next;
  if (canSave) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
      canSave = false;
    }
  }
  updateStorageLabel();
  notify(canSave ? "" : "ブラウザに保存できません。ページを閉じると変更が失われます。");
  render();
  dataSettings?.schedule();
  return true;
}

function setTaskStatus(next, task, status) {
  if (task.status === status) return;
  if (status === "active") {
    for (const other of next.tasks) {
      if (other.id !== task.id && other.status === "active") {
        other.status = "queued";
        record(other, "「" + task.title + "」に切り替えて中断", "activity");
      }
    }
  }
  task.status = status;
  record(task, { active: "作業を開始・再開", queued: "作業を一旦置く", done: "作業を完了" }[status], "activity");
  if (status === "done") next.pins = next.pins.filter((pin) => pin !== task.id);
}

function moveTask(id, status) {
  change((next) => {
    const task = next.tasks.find((item) => item.id === id);
    if (!task) return false;
    setTaskStatus(next, task, status);
  });
  if (status === "active") void openWindow();
}

function contextForm(task, mode) {
  const isStep = mode === "step";
  const key = task.id + ":" + mode;
  const form = element("form", "context-form");
  const label = element("label", "", isStep ? "次にやること・再開する場所" : "いまの作業をひとこと記録");
  const input = element("textarea");
  input.rows = 2;
  input.maxLength = isStep ? 1200 : 10000;
  input.value = drafts[key] ?? (isStep ? task.nextStep ?? "" : "");
  input.placeholder = isStep ? "次に手を付ける場所を残す" : "進んだこと、詰まっていることなど";
  input.dataset.context = mode;
  label.append(input);
  const save = element("button", "button", isStep ? "目印を保存" : "記録する");
  save.type = "submit";
  input.addEventListener("input", () => rememberDraft(key, input.value));
  const feedback = element("p", "field-help");
  feedback.setAttribute("role", "status");
  form.append(label, save, feedback);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (!isStep && !body) return;
    const saved = change((next) => {
      const current = next.tasks.find((item) => item.id === task.id);
      if (!current) return false;
      if (isStep) {
        if (current.nextStep !== body) record(current, "次にやることを更新\n" + (body || "（目印を解除）"), "activity");
        current.nextStep = body;
      } else record(current, body);
      rememberDraft(key, isStep ? body : "");
    });
    if (saved) {
      const doc = event.currentTarget.ownerDocument;
      const card = doc.querySelector(`[data-task-id="${CSS.escape(task.id)}"]`);
      const message = card?.querySelector(`[data-context="${mode}"]`)?.closest("form").querySelector('[role="status"]');
      if (message) message.textContent = canSave ? "保存しました" : "一時保存しました";
      card?.querySelector(`[data-context="${mode}"]`)?.focus();
    }
  });
  return form;
}

function taskCard(task, floating = false) {
  const card = element("article", "task");
  card.dataset.taskId = task.id;
  card.append(element("h3", "", task.title));

  const pinned = state.pins.includes(task.id);
  const tools = element("div", "task-tools");
  const pinButton = button(
    task.status === "active"
      ? (pinned ? "切り替え後の固定を解除" : "切り替え後も前面に残す")
      : (pinned ? "最前面の選択を解除" : "最前面に表示"),
    "icon-button",
    () => togglePin(task.id),
    "pin",
  );
  pinButton.setAttribute("aria-pressed", String(pinned));
  pinButton.dataset.action = "pin";
  pinButton.disabled = !pip && !pinned;
  tools.append(pinButton);
  if (!floating) {
    const editButton = button("タスクを編集", "icon-button", () => openEditor(task.status, task.id), "edit");
    editButton.dataset.action = "edit";
    tools.append(editButton);
  }
  card.append(tools);
  card.classList.toggle("current-task", task.status === "active");
  if (task.status === "active") {
    const context = element("div", "work-context");
    context.append(contextForm(task, "step"), contextForm(task, "log"));
    card.append(context);
  } else if (task.nextStep) {
    const step = element("div", "resume-step");
    step.append(element("span", "context-caption", "ここから再開"), element("p", "", task.nextStep));
    card.append(step);
  }
  const latest = (task.logs ?? []).find((log) => log.kind !== "activity") ?? task.logs?.[0];
  if (latest) {
    const last = element("div", "last-record");
    last.append(element("span", "context-caption", "直前の記録"), element("p", "", latest.body));
    card.append(last);
  }

  if (task.labels?.length) {
    const labels = element("ul", "task-labels");
    labels.setAttribute("aria-label", "ラベル");
    for (const label of task.labels) {
      labels.append(element("li", "task-label", labelName(label)));
    }
    card.append(labels);
  }

  if (task.note) {
    if (floating) {
      const note = element("details", "task-note");
      note.append(element("summary", "", "メモ"), element("p", "", task.note));
      card.append(note);
    } else {
      card.append(element("p", "task-note", task.note));
    }
  }

  for (const entry of taskLinks(task)) {
    const url = taskLink(entry.url);
    if (!url) continue;
    const link = element("a", "task-link", entry.name || url.host + url.pathname + url.search + url.hash);
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = url.href;
    card.append(link);
  }

  const actions = element("div", "task-actions");
  if (floating) actions.append(element("span", "task-status", statuses[task.status]));
  const notes = button("ノート" + (task.logs?.length ? " (" + task.logs.length + ")" : ""), "button", (event) =>
    openNotebook(task.id, event.currentTarget.ownerDocument));
  notes.dataset.action = "notes";
  actions.append(notes);
  if ((pinned || task.status === "active") && !floating) {
    const showWindow = button("子ウィンドウを開く", "button", () => void openWindow());
    showWindow.dataset.action = "float";
    showWindow.disabled = !pip || openingWindow;
    actions.append(showWindow);
  }
  const transitions = {
    active: [["一旦置く", "queued"], ["完了", "done"]],
    queued: [[task.logs?.length ? "ここから再開" : "これを始める", "active"], ["完了", "done"]],
    done: [["未着手に戻す", "queued"]],
  };
  for (const [label, status] of transitions[task.status]) {
    const action = button(label, "button" + (status === "active" ? " start" : ""), () => moveTask(task.id, status));
    action.dataset.action = status;
    actions.append(action);
  }
  card.append(actions);
  if (pinned && !pip && !floating) {
    card.append(element("p", "task-note", "最前面の子ウィンドウは、Chrome / Edge でアプリを直接開くと使えます。"));
  }
  return card;
}

function renderNotebooks() {
  for (const view of notebookViews) {
    const task = state.tasks.find((item) => item.id === view.taskId);
    if (!task) {
      view.dialog.close();
      continue;
    }
    view.title.textContent = task.title;
    view.empty.hidden = Boolean(task.logs?.length);
    view.list.replaceChildren(...(task.logs ?? []).map((log) => {
      const entry = element("li", "log-entry");
      const time = element("time", "log-time", new Date(log.createdAt).toLocaleString("ja-JP"));
      time.dateTime = log.createdAt;
      entry.append(time, element("p", "log-body", log.body));
      return entry;
    }));
  }
}

function openNotebook(taskId, hostDocument) {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task) return;
  const existing = [...notebookViews].find((view) =>
    view.taskId === taskId && view.dialog.ownerDocument === hostDocument);
  if (existing) {
    existing.input.focus();
    return;
  }

  const dialog = element("dialog", "notebook");
  const heading = element("h2", "", "ノート");
  heading.id = "notebook-" + crypto.randomUUID();
  dialog.setAttribute("aria-labelledby", heading.id);
  const header = element("header", "editor-header");
  header.append(heading, button("閉じる", "icon-button", () => dialog.close(), "close"));
  const title = element("p", "notebook-task-title", task.title);
  const form = element("form", "log-form");
  const label = element("label", "", "作業ログ・ノートを追記");
  const input = element("textarea");
  input.rows = 4;
  input.maxLength = 10000;
  input.required = true;
  input.placeholder = "進めたこと、気づいたこと、次にやることなど";
  input.value = drafts[taskId + ":notebook"] ?? "";
  label.append(input);
  const footer = element("footer", "editor-footer");
  const save = element("button", "button primary", "記録を追加");
  save.type = "submit";
  footer.append(save);
  const feedback = element("p", "field-help");
  feedback.setAttribute("role", "status");
  form.append(label, footer, feedback);
  const empty = element("p", "field-help", "まだ記録はありません。");
  const list = element("ol", "log-list");
  list.setAttribute("aria-label", "これまでの記録");
  dialog.append(header, title, form, empty, list);
  const view = { taskId, dialog, title, input, list, empty };
  notebookViews.add(view);
  dialog.addEventListener("close", () => {
    notebookViews.delete(view);
    dialog.remove();
    hostDocument.querySelector(`[data-task-id="${CSS.escape(taskId)}"] [data-action="notes"]`)?.focus();
  }, { once: true });
  input.addEventListener("input", () => {
    input.setCustomValidity("");
    rememberDraft(taskId + ":notebook", input.value);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (!body) {
      input.setCustomValidity("記録する内容を入力してください。");
      input.reportValidity();
      return;
    }
    const log = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), body };
    const saved = change((next) => {
      const currentTask = next.tasks.find((item) => item.id === taskId);
      if (!currentTask) return false;
      currentTask.logs ??= [];
      currentTask.logs.unshift(log);
      rememberDraft(taskId + ":notebook", "");
    });
    if (!saved) {
      feedback.textContent = "このタスクは別のタブで削除されました。";
      return;
    }
    input.value = "";
    feedback.textContent = canSave ? "記録を追加しました。" : "一時保存しました。ブラウザを閉じると失われます。";
    input.focus();
  });
  hostDocument.body.append(dialog);
  renderNotebooks();
  dialog.showModal();
  input.focus();
}

const emptyMessages = {
  active: ["いま取り組むことを、ひとつ。", "右のタスクから「これを始める」を選ぶと、ここに表示されます。", "target"],
  queued: ["思いついたことを置いておけます", "上の入力欄から追加できます。", "list"],
  done: ["完了したタスクはありません"],
};

function emptyLane(status) {
  if (hasFilters() && status !== "active") {
    const empty = element("div", "empty");
    empty.append(element("strong", "", "条件に一致するタスクはありません"));
    return empty;
  }
  const [title, hint, iconName] = emptyMessages[status];
  const empty = element("div", "empty");
  if (iconName) empty.append(icon(iconName));
  empty.append(element("strong", "", title));
  if (hint) empty.append(element("p", "", hint));
  return empty;
}

function render() {
  const focused = document.activeElement;
  const focusedId = focused.closest(".task")?.dataset.taskId;
  renderFilter();
  const completed = document.querySelector(".completed");
  if (hasFilters()) {
    completedBeforeSearch ??= completed.open;
    if (state.tasks.some((task) => task.status === "done" && matchesFilters(task))) completed.open = true;
  } else if (completedBeforeSearch !== null) {
    completed.open = completedBeforeSearch;
    completedBeforeSearch = null;
  }
  if (labelManager.open) renderLabelManager();
  if (editor.open) renderLabelChoices();
  for (const status of Object.keys(statuses)) {
    const allTasks = state.tasks.filter((task) => task.status === status);
    const tasks = status === "active" ? allTasks : allTasks.filter(matchesFilters);
    get(status + "-count").textContent = hasFilters() && status !== "active" ? tasks.length + " / " + allTasks.length : tasks.length;
    get(status + "-list").replaceChildren(...(tasks.length ? tasks.map((task) => taskCard(task)) : [emptyLane(status)]));
  }
  if (focusedId) {
    const card = document.querySelector(`.task[data-task-id="${CSS.escape(focusedId)}"]`);
    const replacement = card?.querySelector(`[data-action="${CSS.escape(focused.dataset.action ?? "")}"]`)
      ?? card?.querySelector('[data-action="edit"]');
    (replacement?.closest(".completed:not([open])")?.querySelector("summary") ?? replacement ?? get("new-task"))
      .focus({ preventScroll: true });
  }
  renderWindow();
  renderNotebooks();
}

const settingsMenu = get("settings-menu");
const menuSummary = settingsMenu.querySelector("summary");
const labelManager = get("label-manager");
const managedName = get("managed-label-name");
let managedLabel = "";
let managedParent = "";

function renderLabelManager() {
  const labels = existingLabels(state).filter((label) => label !== frontLabel);
  const branches = new Map();
  const visiblePaths = new Set(labels);
  for (const path of labels) {
    const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    const key = visiblePaths.has(parent) ? parent : "";
    if (!branches.has(key)) branches.set(key, []);
    branches.get(key).push(path);
  }

  function rows(parent) {
    return (branches.get(parent) ?? []).map((path) => {
      const item = element("li");
      const row = element("div", "managed-label-row");
      const name = parent ? path.slice(parent.length + 1) : labelName(path);
      const choice = button(name, "button managed-label", () => selectManagedLabel(path));
      choice.title = labelName(path);
      choice.setAttribute("aria-pressed", String(path === managedLabel || path === managedParent));
      const count = state.tasks.filter((task) => task.labels?.some((label) => inBranch(label, path))).length;
      const addChild = button("子を追加", "button add-child-label", () => selectManagedLabel("", "", path));
      addChild.setAttribute("aria-label", labelName(path) + "に子ラベルを追加");
      row.append(choice, element("span", "lane-count", count + " 件"), addChild);
      item.append(row);
      if (branches.has(path)) {
        const children = element("ul", "managed-labels");
        children.append(...rows(path));
        item.append(children);
      }
      return item;
    });
  }

  get("managed-label-empty").hidden = labels.length > 0;
  get("managed-labels").replaceChildren(...rows(""));
  get("managed-label-heading").textContent = managedLabel ? "ラベル名・階層を変更"
    : managedParent ? "子ラベルの名前" : "ラベルを追加";
  const parent = get("managed-label-parent");
  parent.hidden = !managedParent;
  parent.textContent = managedParent ? "親ラベル  " + labelName(managedParent) : "";
  managedName.placeholder = managedParent ? "子ラベル名" : "仕事 / 開発";
  get("save-managed-label").textContent = managedLabel ? "変更を保存" : "追加";
  get("new-managed-label").hidden = !managedLabel && !managedParent;
  get("delete-managed-label").hidden = !managedLabel;
}

function selectManagedLabel(label, message = "", parent = "") {
  managedLabel = label;
  managedParent = parent;
  managedName.value = labelName(label);
  get("label-manager-status").textContent = message;
  renderLabelManager();
  managedName.focus();
}

function saveManagedLabel(to) {
  const from = managedLabel;
  try {
    change((next) => {
      updateLabel(next, from, to);
      if (from) {
        selectedLabelFilters = [...new Set(selectedLabelFilters.flatMap((value) => {
          if (!value.startsWith("label:") || !inBranch(value.slice("label:".length), from)) return [value];
          return to ? ["label:" + to + value.slice("label:".length + from.length)] : [];
        }))];
      }
    });
    selectManagedLabel(from && to ? to : "", to ? (from ? "変更しました。" : "追加しました。") : "削除しました。");
  } catch (error) {
    get("label-manager-status").textContent = error.message;
  }
}

document.addEventListener("click", (event) => {
  if (!settingsMenu.contains(event.target) || event.target.closest(".menu-items button")) settingsMenu.open = false;
});
settingsMenu.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    settingsMenu.open = false;
    menuSummary.focus();
  }
});
get("open-label-manager").addEventListener("click", () => {
  labelManager.showModal();
  selectManagedLabel("");
});
get("close-label-manager").addEventListener("click", () => labelManager.close());
labelManager.addEventListener("close", () => menuSummary.focus());
get("data-settings").addEventListener("close", () => menuSummary.focus());
get("new-managed-label").addEventListener("click", () => selectManagedLabel(""));
get("label-manager-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const label = normalizeLabel(managedName.value);
  if (label) saveManagedLabel(managedParent ? managedParent + "/" + label : label);
  else get("label-manager-status").textContent = "ラベル名を入力してください。";
});
get("delete-managed-label").addEventListener("click", () => {
  if (managedLabel && confirm("「" + labelName(managedLabel) + "」とその配下のラベルをタスクから外し、削除しますか？")) {
    saveManagedLabel("");
  }
});

function renderWindow() {
  const isOpen = Boolean(pipWindow && !pipWindow.closed);
  const current = state.tasks.find((task) => task.status === "active");
  const visibleIds = [...new Set([current?.id, ...state.pins].filter(Boolean))];
  const count = visibleIds.length;
  for (const control of document.querySelectorAll('[data-action="pin"]')) {
    const pinned = state.pins.includes(control.closest(".task").dataset.taskId);
    const currentTask = state.tasks.find((task) => task.id === control.closest(".task").dataset.taskId);
    let label = "最前面に表示";
    if (pinned) label = "最前面の選択を解除";
    if (currentTask?.status === "active") label = pinned ? "切り替え後の固定を解除" : "切り替え後も前面に残す";
    if (!pip && !pinned) label = "最前面表示には Chrome または Edge で開いてください";
    control.title = label;
    control.setAttribute("aria-label", label);
    control.disabled = (!pip && !pinned) || openingWindow;
  }
  for (const control of document.querySelectorAll('[data-action="float"]')) {
    control.disabled = !pip || openingWindow;
  }

  if (!isOpen) return;
  if (!count) {
    pipWindow.close();
    return;
  }
  const pipDocument = pipWindow.document;
  const list = pipDocument.getElementById("pinned-tasks");
  const expanded = new Set([...list.querySelectorAll("details[open]")].map((note) => note.closest(".task").dataset.taskId));
  const focused = pipDocument.activeElement;
  const focusedId = focused.closest(".task")?.dataset.taskId;
  const cards = visibleIds
    .map((id) => state.tasks.find((task) => task.id === id))
    .filter(Boolean)
    .map((task) => {
      const card = taskCard(task, true);
      if (expanded.has(task.id)) card.querySelector("details")?.setAttribute("open", "");
      return card;
    });
  list.replaceChildren(...cards);
  const switchChoices = pipDocument.getElementById("pip-switch-choices");
  switchChoices.replaceChildren(...state.tasks.filter((task) => task.status === "queued").map((task) => {
    const choice = button(task.title, "button switch-choice", () => moveTask(task.id, "active"));
    choice.title = task.nextStep || task.title;
    return choice;
  }));
  if (!switchChoices.children.length) switchChoices.append(element("p", "field-help", "ほかのタスクはありません。"));
  if (focusedId) {
    const card = cards.find((item) => item.dataset.taskId === focusedId) ?? cards[0];
    const action = card?.querySelector(`[data-action="${CSS.escape(focused.dataset.action ?? "")}"]`);
    (action ?? card?.querySelector("button"))?.focus({ preventScroll: true });
  }
}

async function openWindow() {
  if (pipWindow && !pipWindow.closed) {
    pipWindow.focus();
    return;
  }
  if (!pip || (!state.pins.length && !state.tasks.some((task) => task.status === "active")) || openingWindow) return;
  openingWindow = true;
  renderWindow();
  try {
    const win = await pip.requestWindow({ width: 390, height: 480 });
    pipWindow = win;
    win.addEventListener("pagehide", () => {
      if (pipWindow !== win) return;
      for (const view of notebookViews) {
        if (view.dialog.ownerDocument === win.document) notebookViews.delete(view);
      }
      pipWindow = null;
      renderWindow();
    }, { once: true });

    const pipDocument = win.document;
    pipDocument.documentElement.lang = "ja";
    pipDocument.title = "Fusen — 最前面のタスク";
    const stylesheet = pipDocument.createElement("link");
    stylesheet.rel = "stylesheet";
    stylesheet.href = new URL("./styles.css", location.href).href;
    pipDocument.head.append(stylesheet);
    const header = element("header", "pip-header");
    const heading = element("h1", "", "今の作業");
    heading.prepend(icon("pin"));
    header.append(heading, button("閉じる", "button", () => win.close()));
    const list = element("main", "task-list");
    list.id = "pinned-tasks";
    pipDocument.body.className = "pip-body";
    const switcher = element("details", "pip-switcher");
    switcher.append(element("summary", "", "作業を切り替える"));
    const choices = element("div", "task-list");
    choices.id = "pip-switch-choices";
    switcher.append(choices);
    pipDocument.body.append(header, switcher, list);
    if (canSave) notify();
  } catch {
    pipWindow?.close();
    notify("最前面ウィンドウを開けませんでした。Chrome または Edge のタブで開き直してお試しください。");
  } finally {
    openingWindow = false;
    renderWindow();
  }
}

function togglePin(id) {
  const changed = change((next) => {
    if (next.pins.includes(id)) {
      next.pins = next.pins.filter((pin) => pin !== id);
    } else if (next.pins.length === pinLimit) {
      notify("表示は最大3件です。別のタスクのピンを外してください。");
      return false;
    } else if (next.tasks.some((task) => task.id === id)) {
      next.pins.push(id);
    }
  });
  if (changed && state.pins.includes(id)) void openWindow();
}

function addLinkFields(entry = { name: "", url: "" }) {
  const row = element("div", "link-fields");
  const nameLabel = element("label", "", "表示名（任意）");
  const name = element("input");
  name.name = "link-name";
  name.value = entry.name;
  nameLabel.append(name);
  const urlLabel = element("label", "", "URL");
  const url = element("input");
  url.name = "link-url";
  url.type = "url";
  url.spellcheck = false;
  url.placeholder = "https://example.com/";
  url.value = entry.url;
  urlLabel.append(url);
  const lookupStatus = element("span", "link-title-status");
  lookupStatus.setAttribute("role", "status");
  let requestedUrl = "";
  let pending;
  let autoName = "";
  let nameRevision = 0;
  function fillTitle(onlyChanged) {
    const source = url.value.trim();
    if (name.value.trim() || !taskLink(source)) return;
    if (source === requestedUrl) return pending;
    if (onlyChanged && source === entry.url) return;
    requestedUrl = source;
    const revision = nameRevision;
    lookupStatus.textContent = "タイトルを取得中…";
    const query = new URLSearchParams({ url: source.split("#")[0] });
    pending = fetch("./link-title?" + query, { method: "POST", signal: AbortSignal.timeout(3500) })
      .then((response) => response.ok ? response.json() : null)
      .then((result) => {
        if (!row.isConnected || url.value.trim() !== source || nameRevision !== revision || name.value.trim()) return;
        if (!result?.title) return;
        const fragment = document.createElement("template");
        fragment.innerHTML = "<title>" + result.title + "</title>";
        autoName = fragment.content.textContent.trim().replace(/\s+/g, " ");
        name.value = autoName;
      })
      .catch(() => { /* URL を表示する */ })
      .finally(() => {
        if (requestedUrl === source) lookupStatus.textContent = "";
      });
    return pending;
  }
  name.addEventListener("input", () => {
    autoName = "";
    nameRevision++;
    url.setCustomValidity("");
  });
  url.addEventListener("input", () => {
    if (autoName) {
      name.value = "";
      autoName = "";
    }
    requestedUrl = "";
    lookupStatus.textContent = "";
    url.setCustomValidity("");
  });
  url.addEventListener("blur", () => fillTitle(false));
  titleLookups.set(row, fillTitle);
  row.append(nameLabel, urlLabel, lookupStatus, button("リンクを外す", "button", () => {
    const next = row.nextElementSibling ?? row.previousElementSibling;
    row.remove();
    (next?.querySelector("input") ?? get("add-task-link")).focus();
  }));
  linkFields.append(row);
  return name;
}

function openEditor(status, id = null) {
  const task = state.tasks.find((item) => item.id === id);
  editingId = task?.id ?? null;
  editorSession++;
  get("task-form").querySelector('[type="submit"]').disabled = false;
  get("editor-heading").textContent = task ? "タスクを編集" : "タスクを追加";
  get("delete-task").hidden = !task;
  titleInput.value = task?.title ?? "";
  titleInput.setCustomValidity("");
  noteInput.value = task?.note ?? "";
  linkFields.replaceChildren();
  const links = taskLinks(task);
  if (links.length) links.forEach(addLinkFields);
  else addLinkFields();
  get("task-next").value = task?.nextStep ?? "";
  labelsInput.value = (task?.labels ?? []).filter((label) => label !== frontLabel).map(labelName).join(", ");
  renderLabelChoices();
  statusInput.value = task?.status ?? status;
  editor.showModal();
}

get("task-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const save = event.currentTarget.querySelector('[type="submit"]');
  if (save.disabled) return;
  const session = editorSession;
  const lookups = [...linkFields.children].map((row) => titleLookups.get(row)(true)).filter(Boolean);
  if (lookups.length) {
    save.disabled = true;
    await Promise.all(lookups);
    if (session !== editorSession) return;
    save.disabled = false;
    if (!editor.open || !event.target.reportValidity()) return;
  }
  const title = titleInput.value.trim();
  if (!title) {
    titleInput.setCustomValidity("タスク名を入力してください。");
    titleInput.reportValidity();
    return;
  }
  const id = editingId ?? crypto.randomUUID();
  const links = [];
  for (const row of linkFields.children) {
    const field = row.querySelector('[name="link-url"]');
    const url = field.value.trim();
    const name = row.querySelector('[name="link-name"]').value.trim();
    if (!url && !name) continue;
    if (!taskLink(url)) {
      field.setCustomValidity("https:// または http:// で始まる URL を入力してください。");
      field.reportValidity();
      return;
    }
    links.push({ url, name });
  }
  const status = statusInput.value;
  const labels = inputLabels();
  const task = { id, title, note: noteInput.value.trim(), nextStep: get("task-next").value.trim(), links, labels, status };
  const changed = change((next) => {
    const index = next.tasks.findIndex((item) => item.id === id);
    if (editingId && index === -1) return false;
    const previousStatus = index === -1 ? "queued" : next.tasks[index].status;
    const updated = { ...next.tasks[index], ...task, status: previousStatus };
    delete updated.url;
    delete updated.urls;
    if (index === -1) next.tasks.unshift(updated);
    else next.tasks[index] = updated;
    setTaskStatus(next, updated, status);
    rememberDraft(id + ":step", task.nextStep);
  });
  editor.close();
  if (changed && status === "active") void openWindow();
  if (!changed) notify("このタスクは別のタブで削除されました。");
  if (changed && status === "done") document.querySelector(".completed").open = true;
  document.querySelector(`[data-task-id="${CSS.escape(id)}"] [data-action="edit"]`)?.focus();
});

titleInput.addEventListener("input", () => titleInput.setCustomValidity(""));
get("add-task-link").addEventListener("click", () => addLinkFields().focus());
get("quick-add").addEventListener("submit", (event) => {
  event.preventDefault();
  const title = get("quick-title").value.trim();
  if (!title) return;
  change((next) => next.tasks.unshift({
    id: crypto.randomUUID(), title, note: "", labels: ["あとで整理"], logs: [], status: "queued",
  }));
  get("quick-title").value = "";
  get("quick-title").focus();
});
labelsInput.addEventListener("input", updateLabelSelection);
get("name-filter").addEventListener("input", (event) => {
  nameFilter = normalizeSearch(searchParts(event.target.value).text);
  render();
});
get("show-label-choices").addEventListener("click", () => {
  const input = get("name-filter");
  const text = searchParts(input.value).text.trimEnd();
  setSearch(text ? text + " #" : "#");
  input.focus();
});
get("name-filter").addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  const parts = searchParts(event.currentTarget.value);
  const first = get("label-filter-choices").querySelector("button");
  if (event.key === "Enter" && parts.explicit && first) {
    event.preventDefault();
    first.click();
  }
  if (event.key === "ArrowDown" && first) {
    event.preventDefault();
    first.focus();
  }
  if (event.key === "Escape" && parts.explicit) {
    event.preventDefault();
    setSearch(parts.prefix);
  }
});
get("clear-filters").addEventListener("click", () => {
  selectedLabelFilters = [];
  setSearch("");
  get("name-filter").focus();
});
get("new-task").addEventListener("click", () => openEditor("queued"));
get("new-active").addEventListener("click", () => openEditor("active"));
get("new-queued").addEventListener("click", () => openEditor("queued"));
get("close-editor").addEventListener("click", () => editor.close());
get("delete-task").addEventListener("click", () => {
  if (!editingId || !window.confirm("このタスクを削除しますか？")) return;
  change((next) => {
    next.tasks = next.tasks.filter((task) => task.id !== editingId);
    next.pins = next.pins.filter((pin) => pin !== editingId);
  });
  editor.close();
  get("new-task").focus();
});
window.addEventListener("storage", (event) => {
  if (event.storageArea === localStorage && event.key === "fusen.drafts.v1") {
    try { drafts = JSON.parse(event.newValue ?? "{}"); } catch { /* 読み込める下書きを維持する */ }
    return;
  }
  if (event.storageArea !== localStorage || (event.key !== storageKey && event.key !== null) || !canSave) return;
  try {
    state = parseState(localStorage.getItem(storageKey));
    render();
  } catch {
    notify("別のタブで変更されたデータを読み込めませんでした。");
  }
});
try {
  state = parseState(localStorage.getItem(storageKey));
} catch {
  canSave = false;
  notify("保存データを読み込めませんでした。このセッションの変更は一時保存です。");
}
updateStorageLabel();
render();

dataSettings = setupDataSettings({
  snapshot: () => {
    if (!canSave) return { state: structuredClone(state), drafts: structuredClone(drafts) };
    return {
      state: parseState(localStorage.getItem(storageKey)),
      drafts: JSON.parse(localStorage.getItem("fusen.drafts.v1") ?? JSON.stringify(drafts)),
    };
  },
  apply: (data) => {
    const restored = parseState(JSON.stringify(data.state));
    const oldState = localStorage.getItem(storageKey);
    const oldDrafts = localStorage.getItem("fusen.drafts.v1");
    try {
      localStorage.setItem(storageKey, JSON.stringify(restored));
      localStorage.setItem("fusen.drafts.v1", JSON.stringify(data.drafts));
    } catch (error) {
      if (oldState === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, oldState);
      if (oldDrafts === null) localStorage.removeItem("fusen.drafts.v1");
      else localStorage.setItem("fusen.drafts.v1", oldDrafts);
      throw error;
    }
    for (const view of notebookViews) view.dialog.close();
    editor.close();
    state = restored;
    drafts = data.drafts;
    canSave = true;
    updateStorageLabel();
    render();
  },
});
