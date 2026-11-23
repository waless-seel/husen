((exports) => {
const labelPalette = {
  red: { name: "赤", color: "#a53845" },
  orange: { name: "オレンジ", color: "#995018" },
  yellow: { name: "黄", color: "#7d610b" },
  green: { name: "緑", color: "#3c6b39" },
  teal: { name: "青緑", color: "#216a66" },
  blue: { name: "青", color: "#385c9b" },
  purple: { name: "紫", color: "#714c94" },
  gray: { name: "グレー", color: "#58616a" },
};

function resolveLabelColor(value) {
  if (typeof value !== "string") return null;
  if (Object.hasOwn(labelPalette, value)) return labelPalette[value].color;
  return /^#[0-9a-f]{6}$/i.test(value) ? value : null;
}

function isWorkTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function taskLink(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return null;
  try {
    return new URL(value.trim());
  } catch {
    return null;
  }
}

function taskLinks(task) {
  if (Array.isArray(task?.links)) return task.links;
  const urls = Array.isArray(task?.urls) ? task.urls : task?.url ? [task.url] : [];
  return urls.map((url) => ({ url, name: "" }));
}

function decodeBackup(text) {
  const source = JSON.parse(text);
  requireValue(source && typeof source === "object", "JSON の形式が異なります。");
  if (source.format !== undefined) {
    requireValue(source.format === "fusen" && source.version === 1, "対応していないファイル形式・バージョンです。");
  }
  const state = source.format === "fusen" ? source.state : source;
  requireValue(Array.isArray(state?.tasks) && Array.isArray(state?.pins), "タスクとピンのデータが必要です。");
  const ids = new Set();
  const tasks = state.tasks.map((task) => {
    requireValue(task && typeof task.id === "string" && task.id && !ids.has(task.id), "タスク ID が不正または重複しています。");
    ids.add(task.id);
    requireValue(typeof task.title === "string" && task.title.trim(), "タスク名が不正です。");
    requireValue(["active", "queued", "done"].includes(task.status), "タスクの状態が不正です。");
    requireValue(task.note === undefined || typeof task.note === "string", "メモが不正です。");
    requireValue(task.nextStep === undefined || typeof task.nextStep === "string", "再開メモが不正です。");
    requireValue(task.url === undefined || task.url === "" || taskLink(task.url), "タスクの URL が不正です。");
    requireValue(task.urls === undefined || (Array.isArray(task.urls) && task.urls.every(taskLink)), "タスクの URL 一覧が不正です。");
    requireValue(task.links === undefined || (Array.isArray(task.links)
      && task.links.every((link) => link && taskLink(link.url) && typeof link.name === "string")), "タスクのリンク一覧が不正です。");
    requireValue(task.labels === undefined || (Array.isArray(task.labels) && task.labels.every((label) => typeof label === "string")), "ラベルが不正です。");
    requireValue(task.logs === undefined || Array.isArray(task.logs), "ノートが不正です。");
    requireValue(task.workDurationMs === undefined || isWorkTime(task.workDurationMs), "作業時間が不正です。");
    requireValue(task.workStartedAt === undefined || (task.status === "active" && isWorkTime(task.workStartedAt)), "作業開始時刻が不正です。");
    const logIds = new Set();
    const logs = (task.logs ?? []).map((log) => {
      requireValue(log && typeof log.id === "string" && log.id && !logIds.has(log.id), "記録 ID が不正または重複しています。");
      logIds.add(log.id);
      requireValue(typeof log.body === "string" && typeof log.createdAt === "string" && Number.isFinite(Date.parse(log.createdAt)), "記録の本文・日時が不正です。");
      requireValue(log.kind === undefined || ["note", "activity"].includes(log.kind), "記録の種類が不正です。");
      return { id: log.id, body: log.body, createdAt: log.createdAt, ...(log.kind ? { kind: log.kind } : {}) };
    });
    const entries = taskLinks(task).map(({ url, name }) => ({ url: url.trim(), name: name.trim() }));
    const urls = [...new Set(entries.map((link) => link.url))];
    // 表示名がなければ従来の形式で比較し、同期の基準を維持する。
    let links = {};
    if (entries.some((link) => link.name)) links = { links: entries };
    else if (urls.length > 1) links = { urls };
    else if (urls.length === 1) links = { url: urls[0] };
    const work = {};
    if (task.workDurationMs !== undefined) work.workDurationMs = task.workDurationMs;
    if (task.workStartedAt !== undefined) work.workStartedAt = task.workStartedAt;
    return { id: task.id, title: task.title, status: task.status, note: task.note ?? "", nextStep: task.nextStep ?? "", labels: task.labels ?? [], logs, ...links, ...work };
  });
  requireValue(state.pins.length <= 3 && new Set(state.pins).size === state.pins.length
    && state.pins.every((id) => ids.has(id)), "ピンの参照・件数が不正です。");
  requireValue(state.labels === undefined || (Array.isArray(state.labels)
    && state.labels.every((label) => typeof label === "string")), "ラベル一覧が不正です。");
  const drafts = source.format === "fusen" ? source.drafts ?? {} : {};
  requireValue(drafts && typeof drafts === "object" && !Array.isArray(drafts)
    && Object.values(drafts).every((value) => typeof value === "string"), "下書きが不正です。");
  const labels = state.labels?.length ? { labels: [...state.labels] } : {};
  if (state.labelColors !== undefined) {
    requireValue(state.labelColors && typeof state.labelColors === "object" && !Array.isArray(state.labelColors)
      && Object.entries(state.labelColors).every(([label, color]) => label && resolveLabelColor(color)), "ラベルの色が不正です。");
    const paths = Object.keys(state.labelColors).sort();
    if (paths.length) labels.labelColors = Object.fromEntries(paths.map((path) => [path, state.labelColors[path]]));
  }
  return { state: { tasks, pins: [...state.pins], ...labels }, drafts: { ...drafts } };
}

function encodeBackup(snapshot) {
  return JSON.stringify({ format: "fusen", version: 1, exportedAt: new Date().toISOString(), ...snapshot }, null, 2) + "\n";
}

function fingerprint(snapshot) {
  // 書式やエクスポート日時は、内容の競合判定から除外する。
  return JSON.stringify(decodeBackup(encodeBackup(snapshot)));
}

class JsonSync {
  constructor({ snapshot, apply, changed }) {
    this.snapshot = snapshot;
    this.apply = apply;
    this.changed = changed;
    this.handle = null;
    this.baseText = null;
    this.baseLocal = null;
    this.paused = true;
    this.queue = Promise.resolve();
  }

  connect(handle, text, local) {
    this.handle = handle;
    this.baseText = text;
    this.baseLocal = local;
    this.paused = false;
  }

  async sync() {
    this.queue = this.queue.catch(() => {}).then(async () => {
      if (!this.handle || this.paused) return;
      try {
        const local = this.snapshot();
        const localKey = fingerprint(local);
        const text = await (await this.handle.getFile()).text();
        if (text !== this.baseText) {
          const remote = decodeBackup(text);
          const remoteKey = fingerprint(remote);
          if (remoteKey === localKey) {
            this.baseText = text;
            this.baseLocal = localKey;
            await this.changed("同期しました。");
            return;
          }
          if (remoteKey !== this.baseLocal) {
            if (localKey !== this.baseLocal || fingerprint(this.snapshot()) !== localKey) {
              throw new Error("ブラウザとファイルの両方が変更されました。採用する内容を選んでください。");
            }
            this.apply(remote);
            this.baseText = text;
            this.baseLocal = fingerprint(this.snapshot());
            await this.changed("ファイルの更新を読み込みました。");
            return;
          }
          this.baseText = text;
        }
        if (localKey === this.baseLocal) return;
        const output = encodeBackup(local);
        const stream = await this.handle.createWritable();
        try {
          // 書き込み準備中に、外部の更新が発生していないか再確認する。
          if (await (await this.handle.getFile()).text() !== this.baseText) {
            throw new Error("同期先が更新されました。採用する内容を選んでください。");
          }
          await stream.write(output);
          await stream.close();
        } catch (error) {
          await stream.abort().catch(() => {});
          throw error;
        }
        this.baseText = output;
        this.baseLocal = localKey;
        await this.changed("同期しました。");
      } catch (error) {
        this.paused = true;
        await this.changed(error.message);
      }
    });
    return this.queue;
  }
}

Object.assign(exports, { labelPalette, resolveLabelColor, isWorkTime, taskLink, taskLinks, decodeBackup, encodeBackup, fingerprint, JsonSync });
})(typeof module === "object" ? module.exports : (globalThis.Fusen ??= {}));
