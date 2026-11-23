((exports) => {
function normalizeLabel(label) {
  return label.split(/[/／]/).map((part) => part.trim()).filter(Boolean).join("/");
}

function labelName(label) {
  return label.split("/").join(" / ");
}

function inBranch(label, path) {
  return label === path || label.startsWith(path + "/");
}

function existingLabels(state) {
  const paths = [...(state.labels ?? []), ...Object.keys(state.labelColors ?? {}), ...state.tasks.flatMap((task) => task.labels ?? [])];
  const labels = new Set();
  for (const path of paths) {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      labels.add(parts.slice(0, depth).join("/"));
    }
  }
  return [...labels].sort((a, b) => a.localeCompare(b, "ja"));
}

function updateLabel(state, from, to) {
  if (to && (to === "前面" || /[,、]/.test(to))) {
    throw new Error("「前面」単独とカンマ・読点はラベル名に使えません。");
  }

  const labels = existingLabels(state);
  if (!from) {
    if (labels.includes(to)) throw new Error("同じ名前のラベルがあります。");
    state.labels = [...(state.labels ?? []), to];
    return;
  }
  if (from === "前面" || !labels.includes(from)) throw new Error("選択したラベルを変更できません。");
  if (from === to) return;
  const rename = (label) => to + label.slice(from.length);
  if (to) {
    const affected = labels.filter((label) => inBranch(label, from));
    if (inBranch(to, from) || affected.some((label) => labels.includes(rename(label)))) {
      throw new Error("変更先の階層に重複するラベルがあります。");
    }
  }
  const rewrite = (items) => items.flatMap((label) => {
    if (!inBranch(label, from)) return [label];
    return to ? [rename(label)] : [];
  });
  state.labels = rewrite(state.labels ?? []);
  for (const task of state.tasks) task.labels = rewrite(task.labels ?? []);
  if (state.labelColors) {
    state.labelColors = Object.fromEntries(Object.entries(state.labelColors)
      .flatMap(([label, color]) => rewrite([label]).map((path) => [path, color])));
    if (!Object.keys(state.labelColors).length) delete state.labelColors;
  }
}

Object.assign(exports, { normalizeLabel, labelName, inBranch, existingLabels, updateLabel });
})(typeof module === "object" ? module.exports : (globalThis.Fusen ??= {}));
