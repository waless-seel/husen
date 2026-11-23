const {
  setupDataSettings, taskLink, taskLinks, existingLabels, inBranch, labelName, normalizeLabel, updateLabel,
  labelPalette, resolveLabelColor, isWorkTime,
} = globalThis.Fusen;

const storageKey = "fusen.board.v1";
const pinLimit = 3;
const frontLabel = "前面";
const statuses = { active: "今作業中", queued: "未着手", done: "完了" };
const emptyState = () => ({ tasks: [], pins: [] });
const get = (id) => document.getElementById(id);
const editor = get("editor");
const titleInput = get("task-title");
const linkFields = get("task-links");
const titleLookups = new WeakMap();
const labelsInput = get("task-labels");
const statusInput = get("task-status");
const pip = window.documentPictureInPicture;
const canFetchLinkTitle = location.protocol !== "file:";
get("link-title-help").hidden = !canFetchLinkTitle;

let state = emptyState();
let editingId = null;
let editorLabels = [];
let editorSavedTitle = "";
let editorSavedLinks = "";
let editorSession = 0;
let pipWindow = null;
let openingWindow = false;
let canSave = true;
let selectedLabelFilters = [];
let nameFilter = "";
let completedBeforeSearch = null;
let dataSettings;
let workClock;
const timerOwner = crypto.randomUUID();
const notebookViews = new Set();
let drafts = {};
try {
  drafts = JSON.parse(localStorage.getItem("fusen.drafts.v1")) ?? {};
} catch { /* 保存できない場合も入力は継続できる */ }

function rememberDraft(key, value) {
  if (value === undefined) delete drafts[key];
  else drafts[key] = value;
  try {
    localStorage.setItem("fusen.drafts.v1", JSON.stringify(drafts));
  } catch { /* 入力中の内容はメモリに保持する */ }
  dataSettings?.schedule();
}

function record(task, body, kind = "note") {
  task.logs ??= [];
  task.logs.unshift({ id: crypto.randomUUID(), createdAt: new Date().toISOString(), body, kind });
}

function sessionTime(task, now) {
  return Math.max(0, now - (task.workStartedAt ?? now));
}

function totalWorkTime(task, now) {
  return Math.min(Number.MAX_SAFE_INTEGER, (task.workDurationMs ?? 0) + sessionTime(task, now));
}

function formatWorkTime(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, "0")).join(":");
}

function stopWork(task, now) {
  if (task.workStartedAt === undefined) return "";
  const session = sessionTime(task, now);
  task.workDurationMs = totalWorkTime(task, now);
  delete task.workStartedAt;
  return "\n今回の作業時間 " + formatWorkTime(session);
}

function startExistingWork(next) {
  const task = next.tasks.find((item) => item.status === "active");
  if (!task) return false;
  if (task.workStartedAt !== undefined) {
    if (next.workTimerOwner) return false;
    next.workTimerOwner = timerOwner;
  } else {
    if (task.workDurationMs !== undefined) return false;
    startWork(next, task, Date.now());
  }
}

function startWork(next, task, now) {
  task.workStartedAt = now;
  next.workTimerOwner = timerOwner;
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

function addInputLabels() {
  const labels = inputLabels();
  labelsInput.value = "";
  if (!labels.length) return;
  updateEditorLabels(labels);
  renderLabelChoices();
}

function confirmInputLabels() {
  addInputLabels();
  labelsInput.focus();
}

function renderLabelChoices() {
  const selected = get("task-selected-labels");
  selected.replaceChildren(...editorLabels.map((label) => {
    const remove = button(labelName(label) + " ×", "button label-choice selected-label", () => {
      const index = editorLabels.indexOf(label);
      updateEditorLabels([], label);
      renderLabelChoices();
      (selected.children[index] ?? selected.lastElementChild ?? labelsInput).focus();
    });
    remove.setAttribute("aria-label", labelName(label) + "を外す");
    return paintLabel(remove, label);
  }));
  get("task-selected-labels-empty").hidden = editorLabels.length > 0;
  const candidates = get("label-choices");
  const labels = existingLabels(state).filter((label) => label !== frontLabel && !editorLabels.includes(label));
  get("label-choices-empty").hidden = labels.length > 0;
  candidates.replaceChildren(...labels.map((label, index) => {
    const choice = button(labelName(label), "button label-choice", () => {
      updateEditorLabels([label]);
      renderLabelChoices();
      (candidates.children[index] ?? candidates.lastElementChild ?? labelsInput).focus();
    });
    choice.dataset.label = label;
    return paintLabel(choice, label);
  }));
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
  get("label-filter-choices").replaceChildren(...candidates.map(({ label, value }) => {
    const choice = button(labelName(label), "button label-choice", () => {
      selectedLabelFilters.push(value);
      setSearch(parts.prefix);
      input.focus();
    });
    return paintLabel(choice, value === "unlabeled" ? null : label);
  }));
  get("label-filter-empty").hidden = !parts.explicit || Boolean(candidates.length);
}

function renderFilter() {
  get("selected-label-filters").hidden = !selectedLabelFilters.length;
  get("selected-label-filters").replaceChildren(...selectedLabelFilters.map((value) => {
    const path = value === "unlabeled" ? null : value.slice("label:".length);
    const label = path ? labelName(path) : "ラベルなし";
    const remove = button(label + " ×", "button label-choice selected-label", () => {
      selectedLabelFilters = selectedLabelFilters.filter((item) => item !== value);
      render();
      get("name-filter").focus();
    });
    remove.setAttribute("aria-label", label + "の絞り込みを解除");
    return paintLabel(remove, path);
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

function paintLabel(element, path) {
  const color = resolveLabelColor(path && state.labelColors?.[path]);
  if (color) {
    const [red, green, blue] = color.slice(1).match(/../g).map((pair) => {
      const channel = Number.parseInt(pair, 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    element.classList.add("colored-label");
    element.style.setProperty("--label-color", color);
    element.style.setProperty("--label-on-color", luminance > 0.179 ? "#000" : "#fff");
  }
  return element;
}

function parseState(value) {
  if (value === null) return emptyState();
  const saved = JSON.parse(value);
  if (!Array.isArray(saved?.tasks) || !Array.isArray(saved?.pins)) {
    throw new Error("保存データの形式が異なります");
  }
  saved.labels = [...new Set((saved.labels ?? []).map(normalizeLabel).filter((label) => label && label !== frontLabel))];
  if (saved.labelColors) {
    const entries = Object.entries(saved.labelColors).map(([label, color]) => [normalizeLabel(label), color]);
    saved.labelColors = Object.fromEntries(entries.filter(([label, color]) => label && resolveLabelColor(color)));
    if (!Object.keys(saved.labelColors).length) delete saved.labelColors;
  }
  let activeFound = false;
  for (const task of saved.tasks) {
    task.labels = [...new Set((task.labels ?? []).map(normalizeLabel).filter(Boolean))];
    task.logs ??= [];
    if (task.status === "active") {
      task.status = activeFound ? "queued" : "active";
      activeFound = true;
    }
    if (!isWorkTime(task.workDurationMs)) delete task.workDurationMs;
    if (task.status !== "active" || !isWorkTime(task.workStartedAt)) delete task.workStartedAt;
  }
  if (typeof saved.workTimerOwner !== "string" || !saved.tasks.some((task) => task.workStartedAt !== undefined)) {
    delete saved.workTimerOwner;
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

function change(mutate, { updateView = true } = {}) {
  let next = structuredClone(state);
  try {
    if (canSave) next = parseState(localStorage.getItem(storageKey));
  } catch {
    canSave = false;
  }
  if (mutate(next) === false) return false;
  if (!next.tasks.some((task) => task.workStartedAt !== undefined)) delete next.workTimerOwner;
  syncPinnedLabels(next);
  state = next;
  if (canSave) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
      canSave = false;
    }
  }
  if (updateView) {
    updateStorageLabel();
    notify(canSave ? "" : "ブラウザに保存できません。ページを閉じると変更が失われます。");
    render();
    dataSettings?.schedule();
  }
  return true;
}

function setTaskStatus(next, task, status) {
  if (task.status === status) return;
  const now = Date.now();
  if (status === "active") {
    for (const other of next.tasks) {
      if (other.id !== task.id && other.status === "active") {
        other.status = "queued";
        record(other, "「" + task.title + "」に切り替えて中断" + stopWork(other, now), "activity");
      }
    }
  }
  const elapsed = status === "active" ? "" : stopWork(task, now);
  if (status === "active") startWork(next, task, now);
  task.status = status;
  record(task, { active: "作業を開始・再開", queued: "作業を一旦置く", done: "作業を完了" }[status] + elapsed, "activity");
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

function pauseWork(task, message) {
  record(task, message + stopWork(task, Date.now()), "activity");
}

function setWorkTimerRunning(id, running) {
  change((next) => {
    const task = next.tasks.find((item) => item.id === id && item.status === "active");
    if (!task || (task.workStartedAt !== undefined) === running) return false;
    if (running) startWork(next, task, Date.now());
    else pauseWork(task, "タイマーを一時停止");
  });
}

function resetWorkTimer(id) {
  change((next) => {
    const task = next.tasks.find((item) => item.id === id && item.status === "active");
    if (!task) return false;
    const session = stopWork(task, Date.now());
    task.workDurationMs = 0;
    record(task, "累計作業時間をリセット" + session, "activity");
  });
}

function confirmWorkTimerReset(id, hostDocument) {
  const dialog = element("dialog", "timer-reset");
  dialog.setAttribute("aria-label", "作業時間のリセット");
  const actions = element("div", "editor-footer");
  const cancel = button("キャンセル", "button", () => dialog.close());
  cancel.autofocus = true;
  actions.append(cancel, button("リセット", "button primary", () => {
    dialog.close();
    resetWorkTimer(id);
  }));
  dialog.append(element("p", "", "累計作業時間をゼロにしますか？"), actions);
  dialog.addEventListener("close", () => {
    dialog.remove();
    hostDocument.querySelector(`[data-task-id="${CSS.escape(id)}"] [data-action="toggle-timer"]`)?.focus();
  }, { once: true });
  hostDocument.body.append(dialog);
  dialog.showModal();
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

  if (task.status === "active" || task.workDurationMs !== undefined) {
    const running = task.workStartedAt !== undefined;
    const timer = element("div", "task-work-time");
    const value = element("span", "work-time-value", formatWorkTime(totalWorkTime(task, Date.now())));
    value.setAttribute("role", "timer");
    value.setAttribute("aria-label", "作業時間");
    if (running) value.dataset.runningTimer = "";
    timer.append(element("span", "", "作業時間"), value);
    if (task.status === "active") {
      const toggle = button(running ? "一時停止" : "再開", "button", () => setWorkTimerRunning(task.id, !running));
      toggle.dataset.action = "toggle-timer";
      const reset = button("リセット", "button", (event) =>
        confirmWorkTimerReset(task.id, event.currentTarget.ownerDocument));
      reset.dataset.action = "reset-timer";
      reset.disabled = !running && !task.workDurationMs;
      timer.append(toggle, reset);
    }
    card.append(timer);
  }

  if (task.labels?.length) {
    const labels = element("ul", "task-labels");
    labels.setAttribute("aria-label", "ラベル");
    for (const label of task.labels) {
      labels.append(paintLabel(element("li", "task-label", labelName(label)), label));
    }
    card.append(labels);
  }

  const links = element("div", "task-links");
  for (const entry of taskLinks(task)) {
    const url = taskLink(entry.url);
    if (!url) continue;
    const link = element("a", "task-link", entry.name || url.host + url.pathname + url.search + url.hash);
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = url.href;
    link.append(icon("external-link"));
    links.append(link);
  }
  if (links.childElementCount) card.append(links);

  const actions = element("div", "task-actions");
  if (floating) actions.append(element("span", "task-status", statuses[task.status]));
  const notes = button("ノート", "button", (event) =>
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
    queued: [["作業する", "active"], ["完了", "done"]],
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
    const entries = (task.logs ?? []).map((log) => {
      const entry = element("li", "log-entry");
      const time = element("time", "log-time", new Date(log.createdAt).toLocaleString("ja-JP"));
      time.dateTime = log.createdAt;
      entry.append(time, element("p", "log-body", log.body));
      return entry;
    });
    const legacyDrafts = ["step", "log", "notebook"].map((key) => drafts[task.id + ":" + key]);
    const legacyNotes = new Set([task.nextStep, ...legacyDrafts].filter(Boolean));
    for (const body of legacyNotes) {
      const entry = element("li", "log-entry");
      const label = body === task.nextStep ? "以前のメモ" : "以前の下書き";
      entry.append(element("span", "log-time", label), element("p", "log-body", body));
      entries.push(entry);
    }
    view.history.hidden = entries.length === 0;
    view.list.replaceChildren(...entries);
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
  header.append(heading, button("閉じる", "icon-button", () => {
    saveNote();
    dialog.close();
  }, "close"));
  const title = element("p", "notebook-task-title", task.title);
  const form = element("div", "notebook-form");
  const label = element("label", "", "ノートを書く");
  const input = element("textarea");
  const draftKey = taskId + ":markdown";
  let savedNote = task.note ?? "";
  input.rows = hostDocument === document ? 8 : 5;
  input.value = drafts[draftKey] ?? savedNote;
  label.append(input);
  const feedback = element("p", "field-help");
  feedback.setAttribute("role", "status");
  form.append(label, feedback);
  const history = element("details", "notebook-history");
  const list = element("ol", "log-list");
  history.append(element("summary", "", "これまでの記録"), list);
  dialog.append(header, title, form, history);
  let timer;
  const view = { taskId, dialog, title, input, list, history, saveNote };
  notebookViews.add(view);
  dialog.addEventListener("close", () => {
    clearTimeout(timer);
    notebookViews.delete(view);
    dialog.remove();
    hostDocument.querySelector(`[data-task-id="${CSS.escape(taskId)}"] [data-action="notes"]`)?.focus();
  }, { once: true });
  input.addEventListener("input", (event) => {
    clearTimeout(timer);
    rememberDraft(draftKey, input.value === savedNote ? undefined : input.value);
    feedback.textContent = input.value === savedNote ? "" : "保存待ち…";
    if (!event.isComposing) timer = setTimeout(saveNote, 650);
  });
  input.addEventListener("change", saveNote);
  dialog.addEventListener("cancel", saveNote);
  function saveNote() {
    clearTimeout(timer);
    if (!notebookViews.has(view)) return;
    const body = input.value;
    if (body === savedNote) return;
    let message = "このタスクは別のタブで削除されました。";
    const saved = change((next) => {
      const currentTask = next.tasks.find((item) => item.id === taskId);
      if (!currentTask) return false;
      if (currentTask.note !== savedNote && currentTask.note !== body) {
        message = "別の画面でノートが更新されました。入力内容を下書きに残しました。";
        rememberDraft(draftKey, body);
        return false;
      }
      currentTask.note = body;
    });
    if (!saved) {
      feedback.textContent = message;
      return;
    }
    savedNote = body;
    if (canSave) rememberDraft(draftKey, undefined);
    feedback.textContent = canSave ? "保存しました。" : "一時保存しました。ブラウザを閉じると失われます。";
  }
  hostDocument.body.append(dialog);
  renderNotebooks();
  dialog.showModal();
  input.focus();
}

const emptyMessages = {
  active: ["いま取り組むことを、ひとつ。", "タスクの「作業する」を選ぶと、ここに表示されます。", "target"],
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
  if (state.tasks.some((task) => task.workStartedAt !== undefined)) {
    workClock ??= setInterval(updateWorkClock, 1000);
  } else {
    clearInterval(workClock);
    workClock = undefined;
  }
}

function updateWorkClock() {
  const task = state.tasks.find((item) => item.workStartedAt !== undefined);
  if (!task) return;
  const value = formatWorkTime(totalWorkTime(task, Date.now()));
  const mainTimer = get("active-list").querySelector("[data-running-timer]");
  if (mainTimer) mainTimer.textContent = value;
  if (pipWindow && !pipWindow.closed) {
    const floatingTimer = pipWindow.document.querySelector("[data-running-timer]");
    if (floatingTimer) floatingTimer.textContent = value;
  }
}

const settingsMenu = get("settings-menu");
const menuSummary = settingsMenu.querySelector("summary");
const labelManager = get("label-manager");
const managedName = get("managed-label-name");
const customColor = get("custom-label-color");
const defaultColor = get("default-label-color");
const colorChoices = new Map([["", defaultColor]]);
let managedColor = "";
let managedLabel = "";
let managedParent = "";

function selectManagedColor(value) {
  managedColor = resolveLabelColor(value) ? value : "";
  for (const [choice, control] of colorChoices) {
    control.setAttribute("aria-pressed", String(choice === managedColor));
  }
  customColor.value = resolveLabelColor(managedColor) ?? labelPalette.gray.color;
  customColor.parentElement.classList.toggle("color-selected", managedColor.startsWith("#"));
}

for (const [value, { name, color }] of Object.entries(labelPalette)) {
  const choice = button("", "button label-color-swatch", () => {
    selectManagedColor(value);
    saveManagedColor();
  });
  choice.title = name;
  choice.setAttribute("aria-label", name);
  choice.style.setProperty("--swatch", color);
  choice.setAttribute("aria-pressed", "false");
  colorChoices.set(value, choice);
  get("label-color-options").append(choice);
}
defaultColor.addEventListener("click", () => {
  selectManagedColor("");
  saveManagedColor();
});
customColor.addEventListener("input", () => {
  const value = customColor.value;
  const preset = Object.keys(labelPalette).find((key) => labelPalette[key].color === value);
  selectManagedColor(preset ?? value);
});
customColor.addEventListener("change", saveManagedColor);

function updateManagedColor(next, path) {
  if (managedColor) next.labelColors = { ...next.labelColors, [path]: managedColor };
  else if (next.labelColors) {
    delete next.labelColors[path];
    if (!Object.keys(next.labelColors).length) delete next.labelColors;
  }
}

function saveManagedColor() {
  const path = managedLabel;
  if (!path) return;
  const saved = change((next) => {
    if (!existingLabels(next).includes(path) || (next.labelColors?.[path] ?? "") === managedColor) return false;
    updateManagedColor(next, path);
  });
  if (saved) get("label-manager-status").textContent = canSave ? "保存しました。" : "一時保存しました。";
}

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
      const choice = button(name, "button managed-label", () => switchManagedLabel(path));
      choice.title = labelName(path);
      choice.setAttribute("aria-pressed", String(path === managedLabel || path === managedParent));
      const count = state.tasks.filter((task) => task.labels?.some((label) => inBranch(label, path))).length;
      const addChild = button("子を追加", "button add-child-label", () => switchManagedLabel(path, true));
      addChild.setAttribute("aria-label", labelName(path) + "に子ラベルを追加");
      row.append(paintLabel(choice, path), element("span", "lane-count", count + " 件"), addChild);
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
  get("save-managed-label").hidden = Boolean(managedLabel);
  get("new-managed-label").hidden = !managedLabel && !managedParent;
  get("delete-managed-label").hidden = !managedLabel;
}

function selectManagedLabel(label, message = "", parent = "") {
  managedLabel = label;
  managedParent = parent;
  managedName.value = labelName(label);
  selectManagedColor(label && state.labelColors?.[label]);
  get("label-manager-status").textContent = message;
  renderLabelManager();
  managedName.focus();
}

function switchManagedLabel(path, addChild = false) {
  const previous = managedLabel;
  saveManagedName();
  if (managedLabel !== previous && inBranch(path, previous)) path = managedLabel + path.slice(previous.length);
  if (addChild) selectManagedLabel("", "", path);
  else selectManagedLabel(path);
}

function saveManagedName() {
  if (!managedLabel) return;
  const name = normalizeLabel(managedName.value);
  if (!name) get("label-manager-status").textContent = "ラベル名を入力してください。";
  else if (name !== managedLabel) saveManagedLabel(name);
}

function saveManagedLabel(to) {
  const from = managedLabel;
  try {
    change((next) => {
      updateLabel(next, from, to);
      if (!from && to) updateManagedColor(next, to);
      if (from) {
        selectedLabelFilters = [...new Set(selectedLabelFilters.flatMap((value) => {
          if (!value.startsWith("label:") || !inBranch(value.slice("label:".length), from)) return [value];
          return to ? ["label:" + to + value.slice("label:".length + from.length)] : [];
        }))];
      }
      managedLabel = from ? to : "";
    });
    const message = canSave ? (to ? (from ? "保存しました。" : "追加しました。") : "削除しました。") : "一時保存しました。";
    if (from && to) {
      managedName.value = labelName(to);
      get("label-manager-status").textContent = message;
    } else selectManagedLabel("", message);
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
get("close-label-manager").addEventListener("click", () => {
  saveManagedName();
  labelManager.close();
});
labelManager.addEventListener("cancel", saveManagedName);
labelManager.addEventListener("close", () => menuSummary.focus());
get("data-settings").addEventListener("close", () => menuSummary.focus());
get("new-managed-label").addEventListener("click", () => {
  saveManagedName();
  selectManagedLabel("");
});
managedName.addEventListener("change", saveManagedName);
managedName.addEventListener("keydown", (event) => {
  if (!managedLabel || event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  saveManagedName();
});
get("managed-labels").addEventListener("mousedown", (event) => {
  if (document.activeElement === managedName && event.target.closest("button")) event.preventDefault();
});
get("label-manager-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (managedLabel) return saveManagedName();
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
  const focused = pipDocument.activeElement;
  const focusedId = focused.closest(".task")?.dataset.taskId;
  const cards = visibleIds
    .map((id) => state.tasks.find((task) => task.id === id))
    .filter(Boolean)
    .map((task) => taskCard(task, true));
  list.replaceChildren(...cards);
  const switchChoices = pipDocument.getElementById("pip-switch-choices");
  switchChoices.replaceChildren(...state.tasks.filter((task) => task.status === "queued").map((task) => {
    const choice = button(task.title, "button switch-choice", () => moveTask(task.id, "active"));
    choice.title = task.title;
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
      pipWindow = null;
      for (const view of notebookViews) {
        if (view.dialog.ownerDocument === win.document) {
          view.saveNote();
          notebookViews.delete(view);
        }
      }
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
  const session = editorSession;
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
    if (!canFetchLinkTitle) return;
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
        if (session === editorSession && editingId) saveEditorLinks();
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
  name.addEventListener("change", saveEditorLinks);
  url.addEventListener("change", saveEditorLinks);
  titleLookups.set(row, fillTitle);
  row.append(nameLabel, urlLabel, lookupStatus, button("リンクを外す", "button", () => {
    const next = row.nextElementSibling ?? row.previousElementSibling;
    row.remove();
    saveEditorLinks();
    (next?.querySelector("input") ?? get("add-task-link")).focus();
  }));
  linkFields.append(row);
  return name;
}

function openEditor(status, id = null) {
  const task = state.tasks.find((item) => item.id === id);
  editingId = task?.id ?? null;
  editorSession++;
  const submit = get("task-form").querySelector('[type="submit"]');
  submit.disabled = false;
  submit.hidden = Boolean(task);
  get("task-editor-status").textContent = "";
  get("editor-heading").textContent = task ? "タスクを編集" : "タスクを追加";
  get("delete-task").hidden = !task;
  titleInput.value = task?.title ?? "";
  editorSavedTitle = titleInput.value;
  titleInput.setCustomValidity("");
  linkFields.replaceChildren();
  const links = taskLinks(task);
  editorSavedLinks = JSON.stringify(links);
  if (links.length) links.forEach(addLinkFields);
  else addLinkFields();
  editorLabels = (task?.labels ?? []).filter((label) => label !== frontLabel);
  labelsInput.value = "";
  renderLabelChoices();
  statusInput.value = task?.status ?? status;
  editor.showModal();
}

function readEditorLinks(reportInvalid = false) {
  const links = [];
  for (const row of linkFields.children) {
    const field = row.querySelector('[name="link-url"]');
    const url = field.value.trim();
    const name = row.querySelector('[name="link-name"]').value.trim();
    if (!url && !name) continue;
    if (!taskLink(url)) {
      if (reportInvalid) {
        field.setCustomValidity("https:// または http:// で始まる URL を入力してください。");
        field.reportValidity();
      }
      return null;
    }
    links.push({ url, name });
  }
  return links;
}

function saveTaskEdit(update) {
  if (!editingId) return false;
  const feedback = get("task-editor-status");
  const changed = change((next) => {
    const task = next.tasks.find((item) => item.id === editingId);
    if (!task) {
      feedback.textContent = "このタスクは別のタブで削除されました。";
      return false;
    }
    return update(task, next);
  });
  if (changed) feedback.textContent = canSave ? "保存しました。" : "一時保存しました。";
  return changed;
}

function saveEditorTitle() {
  if (!editingId) return;
  const title = titleInput.value.trim();
  if (title === editorSavedTitle) return;
  if (!title) {
    get("task-editor-status").textContent = "タスク名を入力してください。";
    return;
  }
  saveTaskEdit((task) => {
    editorSavedTitle = title;
    if (title === task.title) return false;
    task.title = title;
  });
}

function saveEditorLinks() {
  if (!editingId) return;
  const links = readEditorLinks();
  if (!links) {
    get("task-editor-status").textContent = "URL を確認してください。";
    return;
  }
  const value = JSON.stringify(links);
  if (value === editorSavedLinks) return;
  saveTaskEdit((task) => {
    const saved = JSON.stringify(taskLinks(task));
    if (saved !== editorSavedLinks && saved !== value) {
      get("task-editor-status").textContent = "別の画面でリンクが更新されました。";
      return false;
    }
    editorSavedLinks = value;
    if (value === saved) return false;
    task.links = links;
    delete task.url;
    delete task.urls;
  });
}

function updateEditorLabels(add, remove) {
  const update = (labels) => [...new Set([...labels.filter((label) => label !== remove), ...add])];
  editorLabels = update(editorLabels);
  saveTaskEdit((task) => {
    const labels = task.labels ?? [];
    const updated = update(labels);
    if (JSON.stringify(labels) === JSON.stringify(updated)) return false;
    task.labels = updated;
    editorLabels = updated.filter((label) => label !== frontLabel);
  });
}

function finishTaskEdit() {
  if (!editingId) return;
  const focused = document.activeElement;
  addInputLabels();
  if (focused === titleInput) saveEditorTitle();
  if (focused?.matches('[name="link-url"], [name="link-name"]')) {
    saveEditorLinks();
    const row = focused.closest(".link-fields");
    if (row) titleLookups.get(row)(true);
  }
}

get("task-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (editingId) {
    finishTaskEdit();
    return;
  }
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
  const links = readEditorLinks(true);
  if (!links) return;
  const id = crypto.randomUUID();
  const status = statusInput.value;
  const labels = [...new Set([...editorLabels, ...inputLabels()])];
  change((next) => {
    const task = { id, title, links, labels, status: "queued" };
    next.tasks.unshift(task);
    setTaskStatus(next, task, status);
  });
  editor.close();
  if (status === "active") void openWindow();
  if (status === "done") document.querySelector(".completed").open = true;
  document.querySelector(`[data-task-id="${CSS.escape(id)}"] [data-action="edit"]`)?.focus();
});

titleInput.addEventListener("input", () => titleInput.setCustomValidity(""));
titleInput.addEventListener("change", saveEditorTitle);
get("task-form").addEventListener("keydown", (event) => {
  if (!editingId || event.key !== "Enter" || event.isComposing) return;
  if (!event.target.matches('#task-title, [name="link-url"], [name="link-name"]')) return;
  event.preventDefault();
  finishTaskEdit();
});
statusInput.addEventListener("change", () => {
  const status = statusInput.value;
  const saved = saveTaskEdit((task, next) => {
    if (task.status === status) return false;
    setTaskStatus(next, task, status);
  });
  if (saved && status === "active") void openWindow();
  if (saved && status === "done") document.querySelector(".completed").open = true;
});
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
get("add-task-label").addEventListener("click", confirmInputLabels);
labelsInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  confirmInputLabels();
});
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
  if (event.key.toLowerCase() !== "k" || document.querySelector("dialog[open]")) return;
  event.preventDefault();
  get("name-filter").focus();
});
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
get("close-editor").addEventListener("click", () => {
  finishTaskEdit();
  editor.close();
});
editor.addEventListener("cancel", finishTaskEdit);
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
    if (!change(startExistingWork)) render();
    if (editor.open) renderLabelChoices();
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
if (!canSave || !change(startExistingWork)) {
  updateStorageLabel();
  render();
}

dataSettings = setupDataSettings({
  snapshot: () => {
    const current = canSave ? parseState(localStorage.getItem(storageKey)) : structuredClone(state);
    delete current.workTimerOwner;
    return {
      state: current,
      drafts: canSave ? JSON.parse(localStorage.getItem("fusen.drafts.v1") ?? JSON.stringify(drafts)) : structuredClone(drafts),
    };
  },
  apply: (data) => {
    const restored = parseState(JSON.stringify(data.state));
    startExistingWork(restored);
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
    editorSession++;
    editingId = null;
    for (const view of notebookViews) {
      notebookViews.delete(view);
      view.dialog.close();
    }
    editor.close();
    state = restored;
    drafts = data.drafts;
    canSave = true;
    updateStorageLabel();
    render();
  },
});

window.addEventListener("pagehide", () => {
  if (state.workTimerOwner !== timerOwner) return;
  change((next) => {
    if (next.workTimerOwner !== timerOwner) return false;
    const task = next.tasks.find((item) => item.workStartedAt !== undefined);
    if (!task) return false;
    pauseWork(task, "タブを閉じたためタイマーを停止");
  }, { updateView: false });
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) render();
});
