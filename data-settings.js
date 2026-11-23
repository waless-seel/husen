((fusen) => {
const { decodeBackup, encodeBackup, fingerprint, JsonSync } = fusen;

// FileSystemHandle は IndexedDB の構造化複製で保持する。
async function syncSetting(value) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("fusen-settings", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("settings");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("settings", value === undefined ? "readonly" : "readwrite");
      const store = transaction.objectStore("settings");
      const request = value === undefined ? store.get("json-sync") : store.put(value, "json-sync");
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

function setupDataSettings({ snapshot, apply }) {
  const get = (id) => document.getElementById(id);
  const dialog = get("data-settings");
  let timer;
  let busy = true;
  let message = "同期先は未設定です。";
  const supported = typeof window.showOpenFilePicker === "function" && typeof window.showSaveFilePicker === "function";
  const pickerOptions = { types: [{ description: "Fusen JSON", accept: { "application/json": [".json"] } }] };
  const engine = new JsonSync({
    snapshot,
    apply: (data) => replace(data),
    changed: async (text) => {
      message = text;
      render();
      try { await persist(); } catch { message += " 同期先設定を保持できませんでした。"; render(); }
    },
  });

  function render() {
    get("sync-file").textContent = engine.handle?.name ?? "未設定";
    get("sync-status").textContent = message;
    get("sync-state").textContent = engine.handle ? (engine.paused ? "同期停止中" : "同期中") : "";
    get("sync-help").hidden = supported;
    for (const id of ["sync-existing", "sync-new"]) get(id).disabled = !supported || busy;
    for (const id of ["sync-read", "sync-write", "sync-disconnect"]) get(id).disabled = !engine.handle || busy;
    get("import-json").disabled = busy;
    let hasBackup = false;
    try { hasBackup = Boolean(localStorage.getItem("fusen.before-import.v1")); } catch { /* 復元が使えない環境 */ }
    get("restore-backup").disabled = busy || !hasBackup;
  }

  async function persist() {
    await syncSetting(engine.handle ? {
      handle: engine.handle, text: engine.baseText, local: engine.baseLocal, paused: engine.paused,
    } : null);
  }

  function replace(data) {
    // 復元用データを保存できた場合にだけ、置き換えに進む。
    localStorage.setItem("fusen.before-import.v1", encodeBackup(snapshot()));
    apply(data);
    render();
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    render();
    try {
      await action();
    } catch (error) {
      if (error.name !== "AbortError") message = error.message || "処理に失敗しました。";
    } finally { busy = false; render(); }
  }

  async function permission(handle) {
    if (await handle.queryPermission({ mode: "readwrite" }) === "granted") return;
    if (await handle.requestPermission({ mode: "readwrite" }) !== "granted") {
      throw new Error("同期先の読み書きが許可されませんでした。");
    }
  }

  async function withLock(action) {
    if (navigator.locks) return navigator.locks.request("fusen-json-sync", action);
    return action();
  }

  async function sync() {
    if (busy) return;
    try {
      await withLock(() => engine.sync());
    } catch (error) {
      engine.paused = true;
      message = error.message || "同期に失敗しました。";
      render();
    }
  }

  get("open-data-settings").addEventListener("click", () => { render(); dialog.showModal(); });
  get("close-data-settings").addEventListener("click", () => dialog.close());
  get("export-json").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([encodeBackup(snapshot())], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "fusen-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  get("import-json").addEventListener("change", (event) => void run(async () => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    const data = decodeBackup(await file.text());
    if (!confirm(file.name + " の " + data.state.tasks.length + " 件で現在のデータを置き換えますか？直前のデータは復元用に保存します。")) return;
    engine.paused = true;
    await engine.queue;
    replace(data);
    message = "読み込みました。同期先の自動更新は停止しました。";
    await persist();
  }));
  get("restore-backup").addEventListener("click", () => void run(async () => {
    const data = decodeBackup(localStorage.getItem("fusen.before-import.v1"));
    if (!confirm("置き換え直前のデータに戻しますか？")) return;
    engine.paused = true;
    await engine.queue;
    replace(data);
    message = "直前のデータに戻しました。";
    await persist();
  }));
  get("sync-existing").addEventListener("click", () => void run(async () => {
    const [handle] = await window.showOpenFilePicker(pickerOptions);
    await permission(handle);
    const text = await (await handle.getFile()).text();
    const data = decodeBackup(text);
    if (!confirm(handle.name + " の " + data.state.tasks.length + " 件を読み込み、同期先に設定しますか？現在のデータは復元用に保存します。")) return;
    engine.paused = true;
    await engine.queue;
    replace(data);
    engine.connect(handle, text, fingerprint(snapshot()));
    message = "同期先を設定しました。";
    await persist();
  }));
  get("sync-new").addEventListener("click", () => void run(async () => {
    const handle = await window.showSaveFilePicker({ ...pickerOptions, suggestedName: "fusen-sync.json" });
    await permission(handle);
    const text = await (await handle.getFile()).text();
    if (text && !confirm(handle.name + " を現在のブラウザのデータで上書きしますか？")) return;
    engine.paused = true;
    await engine.queue;
    engine.connect(handle, text, null);
    await withLock(() => engine.sync());
  }));
  get("sync-read").addEventListener("click", () => void run(async () => {
    await permission(engine.handle);
    const wasPaused = engine.paused;
    engine.paused = true;
    await engine.queue;
    const text = await (await engine.handle.getFile()).text();
    const data = decodeBackup(text);
    if (!confirm("同期先の " + data.state.tasks.length + " 件を採用しますか？現在のデータは復元用に保存します。")) {
      engine.paused = wasPaused;
      return;
    }
    replace(data);
    engine.connect(engine.handle, text, fingerprint(snapshot()));
    message = "ファイルを読み込んで同期を再開しました。";
    await persist();
  }));
  get("sync-write").addEventListener("click", () => void run(async () => {
    await permission(engine.handle);
    const wasPaused = engine.paused;
    engine.paused = true;
    await engine.queue;
    if (!confirm("現在のブラウザのデータで同期先を上書きしますか？")) {
      engine.paused = wasPaused;
      return;
    }
    const text = await (await engine.handle.getFile()).text();
    engine.connect(engine.handle, text, null);
    await withLock(() => engine.sync());
  }));
  get("sync-disconnect").addEventListener("click", () => void run(async () => {
    engine.paused = true;
    await engine.queue;
    engine.handle = null;
    message = "同期先を解除しました。";
    await persist();
  }));

  void syncSetting().then(async (saved) => {
    if (!saved?.handle) return;
    engine.connect(saved.handle, saved.text, saved.local);
    engine.paused = saved.paused || await saved.handle.queryPermission({ mode: "readwrite" }) !== "granted";
    message = engine.paused ? "同期停止中です。ファイルを読むか、ブラウザの内容を保存して再開できます。" : "設定済みの同期先を確認しています。";
    render();
  }).catch(() => { message = "同期先設定を復元できませんでした。ファイルを選び直してください。"; })
    .finally(() => { busy = false; render(); void sync(); });
  const poll = setInterval(() => void sync(), 3000);
  window.addEventListener("pagehide", () => { clearInterval(poll); clearTimeout(timer); });
  render();
  return {
    schedule() {
      clearTimeout(timer);
      timer = setTimeout(() => void sync(), 800);
    },
  };
}

fusen.setupDataSettings = setupDataSettings;
})(globalThis.Fusen);
