import test from "node:test";
import assert from "node:assert/strict";
import data from "./data.js";
import labels from "./labels.js";

const { decodeBackup, encodeBackup, fingerprint, JsonSync } = data;
const { existingLabels, updateLabel } = labels;

function sample(title = "作業") {
  return {
    state: {
      tasks: [{
        id: "task-1", title, status: "active", note: "メモ", nextStep: "続き", url: "https://example.com/reference",
        labels: ["仕事/開発"], logs: [{ id: "log-1", body: "記録", createdAt: "2026-11-21T00:00:00.000Z" }],
      }],
      pins: ["task-1"],
    },
    drafts: { "task-1:log": "入力中" },
  };
}

function fixture() {
  let local = sample();
  const file = {
    text: encodeBackup(local), writes: 0, fail: false, aborted: false,
    async getFile() { return { text: async () => file.text }; },
    async createWritable() {
      let pending;
      return {
        async write(text) { if (file.fail) throw new Error("書き込み失敗"); pending = text; },
        async close() { file.text = pending; file.writes++; },
        async abort() { file.aborted = true; },
      };
    },
  };
  const messages = [];
  const engine = new JsonSync({
    snapshot: () => structuredClone(local),
    apply: (data) => { local = data; },
    changed: (text) => messages.push(text),
  });
  engine.connect(file, file.text, fingerprint(local));
  return { file, engine, messages, get local() { return local; }, set local(value) { local = value; } };
}

test("JSON round-trip preserves notes, hierarchy, pins and drafts", () => {
  assert.deepEqual(decodeBackup(encodeBackup(sample())), sample());
  const legacy = decodeBackup(JSON.stringify({ tasks: [{ id: "old", title: "旧データ", status: "queued" }], pins: [] }));
  assert.deepEqual(legacy.state.tasks[0].logs, []);
  assert.deepEqual(legacy.drafts, {});
});

test("work timers round-trip and require valid durations and a running task", () => {
  const snapshot = sample();
  const task = snapshot.state.tasks[0];
  task.workDurationMs = 12500;
  task.workStartedAt = 1780000000000;
  assert.deepEqual(decodeBackup(encodeBackup(snapshot)), snapshot);
  task.status = "queued";
  assert.throws(() => decodeBackup(encodeBackup(snapshot)), /作業開始時刻/);
  delete task.workStartedAt;
  assert.deepEqual(decodeBackup(encodeBackup(snapshot)), snapshot);
  task.workDurationMs = -1;
  assert.throws(() => decodeBackup(encodeBackup(snapshot)), /作業時間/);
});

test("multiple task URLs survive a backup and one URL matches the legacy sync state", () => {
  const legacy = sample();
  const current = structuredClone(legacy);
  const task = current.state.tasks[0];
  task.urls = [task.url];
  delete task.url;
  assert.equal(fingerprint(current), fingerprint(legacy));
  task.urls.push("https://example.com/another");
  assert.deepEqual(decodeBackup(encodeBackup(current)), current);
  task.urls.push("javascript:alert(1)");
  assert.throws(() => decodeBackup(encodeBackup(current)), /URL/);
  delete task.urls;
  task.links = [
    { url: "https://example.com/reference", name: "仕様書" },
    { url: "https://example.com/another", name: "" },
  ];
  assert.deepEqual(decodeBackup(encodeBackup(current)), current);
});

test("label management preserves unused labels in JSON and updates a subtree", () => {
  const data = sample();
  updateLabel(data.state, "", "仕事/未使用");
  const restored = decodeBackup(encodeBackup(data)).state;
  assert.ok(existingLabels(restored).includes("仕事/未使用"));
  updateLabel(restored, "仕事", "案件");
  assert.deepEqual(restored.labels, ["案件/未使用"]);
  assert.deepEqual(restored.tasks[0].labels, ["案件/開発"]);
  updateLabel(restored, "案件", "");
  assert.deepEqual(existingLabels(restored), []);
  assert.equal(restored.tasks.length, 1);
});

test("label management rejects duplicates and moves into the same branch", () => {
  const { state } = sample();
  updateLabel(state, "", "個人");
  const before = structuredClone(state);
  assert.throws(() => updateLabel(state, "", "仕事/開発"));
  assert.throws(() => updateLabel(state, "仕事", "個人"));
  assert.throws(() => updateLabel(state, "仕事", "仕事/新規"));
  assert.throws(() => updateLabel(state, "", "前面"));
  assert.deepEqual(state, before);
});

test("label colors sync and follow renamed or deleted branches", () => {
  const snapshot = sample();
  const initial = fingerprint(snapshot);
  snapshot.state.labelColors = { "仕事/開発": "#f2d9ae", "仕事": "orange", "別件": "purple" };
  assert.notEqual(fingerprint(snapshot), initial);
  const restored = decodeBackup(encodeBackup(snapshot));
  assert.deepEqual(restored, snapshot);
  updateLabel(restored.state, "仕事", "案件");
  assert.deepEqual(restored.state.labelColors, { "案件/開発": "#f2d9ae", "案件": "orange", "別件": "purple" });
  updateLabel(restored.state, "案件", "");
  assert.deepEqual(restored.state.labelColors, { "別件": "purple" });
  restored.state.labelColors["別件"] = "unknown";
  assert.throws(() => decodeBackup(encodeBackup(restored)), /ラベルの色/);
});

test("invalid imports reject before use", () => {
  for (const invalid of ["{", "null", "[]", '{"tasks":[]}', '{"format":"fusen","version":9}']) {
    assert.throws(() => decodeBackup(invalid));
  }
  const changes = [
    (data) => data.state.tasks.push(data.state.tasks[0]),
    (data) => { data.state.tasks[0].status = "unknown"; },
    (data) => { data.state.tasks[0].logs[0].createdAt = "invalid"; },
    (data) => { data.state.tasks[0].labels = [3]; },
    (data) => { data.state.tasks[0].url = "javascript:alert(1)"; },
    (data) => { data.state.pins = ["missing"]; },
    (data) => { data.drafts.bad = {}; },
  ];
  for (const change of changes) {
    const data = sample();
    change(data);
    assert.throws(() => decodeBackup(encodeBackup(data)));
  }
});

test("local updates save once and unchanged polling does not rewrite", async () => {
  const f = fixture();
  f.local = sample("変更");
  await f.engine.sync();
  await f.engine.sync();
  assert.equal(f.file.writes, 1);
  assert.equal(decodeBackup(f.file.text).state.tasks[0].title, "変更");
});

test("external updates load when local data is unchanged", async () => {
  const f = fixture();
  f.file.text = encodeBackup(sample("外部更新"));
  await f.engine.sync();
  assert.equal(f.local.state.tasks[0].title, "外部更新");
  assert.equal(f.file.writes, 0);
});

test("simultaneous edits pause and preserve both sides", async () => {
  const f = fixture();
  f.local = sample("ローカル");
  f.file.text = encodeBackup(sample("外部"));
  const original = f.file.text;
  await f.engine.sync();
  assert.equal(f.engine.paused, true);
  assert.equal(f.file.text, original);
  assert.equal(f.local.state.tasks[0].title, "ローカル");
  assert.match(f.messages[0], /両方/);
});

test("invalid external content pauses without replacing local data", async () => {
  const f = fixture();
  f.file.text = "broken";
  await f.engine.sync();
  assert.equal(f.engine.paused, true);
  assert.equal(f.local.state.tasks[0].title, "作業");
  assert.equal(f.file.writes, 0);
});

test("failed writes abort and can be retried after reconnect", async () => {
  const f = fixture();
  f.file.fail = true;
  f.local = sample("保存待ち");
  await f.engine.sync();
  assert.equal(f.engine.paused, true);
  assert.equal(f.file.aborted, true);
  assert.equal(decodeBackup(f.file.text).state.tasks[0].title, "作業");
  f.file.fail = false;
  f.engine.connect(f.file, f.file.text, null);
  await f.engine.sync();
  assert.equal(decodeBackup(f.file.text).state.tasks[0].title, "保存待ち");
});

test("new file creation writes a valid backup", async () => {
  const f = fixture();
  f.file.text = "";
  f.engine.connect(f.file, "", null);
  await f.engine.sync();
  assert.deepEqual(decodeBackup(f.file.text), sample());
});

test("identical updates from another tab converge without conflict", async () => {
  const f = fixture();
  f.local = sample("両方が同じ内容");
  f.file.text = encodeBackup(f.local);
  await f.engine.sync();
  assert.equal(f.engine.paused, false);
  assert.equal(f.file.writes, 0);
});

test("file update during writable creation aborts rather than overwriting", async () => {
  const f = fixture();
  const original = f.file.createWritable;
  f.file.createWritable = async () => {
    f.file.text = encodeBackup(sample("直前の外部更新"));
    return original();
  };
  f.local = sample("ローカル更新");
  await f.engine.sync();
  assert.equal(f.engine.paused, true);
  assert.equal(decodeBackup(f.file.text).state.tasks[0].title, "直前の外部更新");
  assert.equal(f.file.aborted, true);
});
