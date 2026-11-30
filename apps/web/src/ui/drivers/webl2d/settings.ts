/**
 * 内置 Live2D 窗口私有校准面板。
 *
 * 模型导入走 Rust 命令（zip 解包到应用数据目录）；清单由设置窗口直接
 * fetch model3.json 解析；映射保存到 driverConfigs.webl2d。
 * 只由 webl2d 适配器提供；设置页只负责挂载。
 */

import {
  AVATAR_ACTIONS,
  AVATAR_EMOTIONS,
  type AvatarActionId,
  type AvatarEmotion,
} from "@dounai/core";
import {
  activeModel,
  createModelEntry,
  parseModel3Json,
  readWebl2dConfig,
  type Webl2dDriverConfig,
  type Webl2dManifest,
  type Webl2dModelEntry,
} from "../../../avatar/output/webl2d-config.js";
import type { AvatarDriverSettingsContext } from "../../../avatar/drivers.js";
import {
  convertAssetPath,
  emitAppEvent,
  invokeApp,
  listenAppEvent,
  pickL2dModel,
} from "../../bridge.js";

const L2D_CAPS_CHANNEL = "dounai://l2d-caps";
const L2D_CAPS_REQUEST_CHANNEL = "dounai://l2d-caps-request";

function el<T extends HTMLElement>(host: ParentNode, selector: string): T {
  const node = host.querySelector(selector);
  if (!node) throw new Error(`缺少 webl2d 面板元素 ${selector}`);
  return node as T;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function motionValue(group: string, file: string): string {
  return `${group}/${file}`;
}

function basename(value: string): string {
  return value.split(/[\\/]/).pop() ?? value;
}

export function mountWebl2dSettings(
  host: HTMLElement,
  ctx: AvatarDriverSettingsContext,
): () => void {
  let config: Webl2dDriverConfig = readWebl2dConfig(ctx.getDriverConfig());
  let model: Webl2dModelEntry | null = activeModel(config);
  let manifest: Webl2dManifest | null = null;
  let unlistenCaps: (() => void) | null = null;

  host.innerHTML = `
    <div class="lve-panel">
      <div class="field">
        <span>模型</span>
        <div class="range-row">
          <select data-wl-model style="flex:1"></select>
          <button data-wl-remove class="btn btn--ghost" type="button">删除</button>
        </div>
        <div class="range-row">
          <button data-wl-import-zip class="btn" type="button">导入模型包 (.zip)</button>
          <button data-wl-import-dir class="btn btn--ghost" type="button">导入模型文件夹</button>
        </div>
        <p class="subtle">支持 VTube Studio / Live2D Cubism 3/4/5 导出的模型包；导入后复制到应用数据目录，可删除原始文件。</p>
      </div>

      <label class="field">
        <span>模型名称</span>
        <input data-wl-label type="text" spellcheck="false" />
      </label>

      <div class="range-row">
        <button data-wl-manifest class="btn btn--ghost" type="button">读取模型清单</button>
        <button data-wl-test class="btn" type="button">打开 / 测试 Live2D 窗口</button>
        <button data-wl-save class="btn btn--primary" type="button">保存形象设置</button>
      </div>
      <p class="subtle" data-wl-source>未读取模型。滚轮可在 Live2D 窗口里直接缩放模型。</p>

      <div class="lve-calibration">
        <h3>语义动作 → motion</h3>
        <p class="subtle">只映射你试播确认过的动作；未映射 = 不向模型层声明该能力。</p>
        <div data-wl-actions class="lve-map-grid"></div>
      </div>

      <div class="lve-calibration">
        <h3>情绪 → 表情</h3>
        <p class="subtle">按模型清单保存表情文件；渲染时按清单解析。</p>
        <div data-wl-emotions class="lve-map-grid"></div>
      </div>

      <label class="field checkbox-row">
        <input data-wl-autoidle type="checkbox" />
        <span>talking 时自动循环模型的 Idle 组动作</span>
      </label>
      <p class="hint" data-wl-note>保存后 Live2D 窗口会自动重载；主窗口选「内置 Live2D 窗口」形象驱动即可启用。</p>
    </div>
  `;

  const modelSelect = el<HTMLSelectElement>(host, "[data-wl-model]");
  const labelInput = el<HTMLInputElement>(host, "[data-wl-label]");
  const sourceNote = el<HTMLElement>(host, "[data-wl-source]");
  const autoIdleInput = el<HTMLInputElement>(host, "[data-wl-autoidle]");
  const actionsHost = el<HTMLElement>(host, "[data-wl-actions]");
  const emotionsHost = el<HTMLElement>(host, "[data-wl-emotions]");
  const note = el<HTMLElement>(host, "[data-wl-note]");

  function setNote(message: string, tone: "ok" | "error" | "info" = "info"): void {
    note.textContent = message;
    note.dataset.tone = tone === "info" ? "" : tone;
    ctx.setNote(message, tone);
  }

  function formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function renderModelSelect(): void {
    modelSelect.replaceChildren();
    const entries = Object.values(config.models);
    if (entries.length === 0) {
      modelSelect.appendChild(new Option("尚未导入模型", ""));
    }
    for (const entry of entries) {
      modelSelect.appendChild(new Option(entry.label, entry.id));
    }
    modelSelect.value = model?.id ?? "";
  }

  function actionRow(id: AvatarActionId): HTMLElement {
    const row = document.createElement("div");
    row.className = "lve-map-row";
    row.dataset.action = id;
    row.innerHTML = `
      <span class="lve-map-label">${id}</span>
      <select data-action-select="${id}"></select>
      <input data-action-manual="${id}" type="text" spellcheck="false" placeholder="组名/文件名" />
      <button type="button" class="btn btn--ghost" data-action-play="${id}">试播</button>
    `;
    return row;
  }

  function emotionRow(id: AvatarEmotion): HTMLElement {
    const row = document.createElement("div");
    row.className = "lve-map-row";
    row.dataset.emotion = id;
    row.innerHTML = `
      <span class="lve-map-label">${id}</span>
      <select data-emotion-select="${id}"></select>
      <input data-emotion-manual="${id}" type="text" spellcheck="false" placeholder="或手动表情文件" />
      <button type="button" class="btn btn--ghost" data-emotion-play="${id}">试播</button>
    `;
    return row;
  }

  function fillActionOptions(select: HTMLSelectElement, current: string): void {
    select.innerHTML = "";
    select.appendChild(new Option("不映射", ""));
    if (manifest) {
      for (const group of manifest.motions) {
        group.files.forEach((file, index) => {
          select.appendChild(
            new Option(`${group.group} / ${basename(file)}`, motionValue(group.group, `${index}`)),
          );
        });
      }
    }
    if (current && !Array.from(select.options).some((option) => option.value === current)) {
      select.appendChild(new Option(`当前：${current}`, current));
    }
    select.value = current;
  }

  function fillEmotionOptions(select: HTMLSelectElement, current: string): void {
    select.innerHTML = "";
    select.appendChild(new Option("不映射", ""));
    if (manifest) {
      for (const expression of manifest.expressions) {
        select.appendChild(new Option(expression.name, expression.file));
      }
    }
    if (current && !Array.from(select.options).some((option) => option.value === current)) {
      select.appendChild(new Option(`当前：${current}`, current));
    }
    select.value = current;
  }

  function renderMappings(): void {
    if (!model) return;
    for (const id of AVATAR_ACTIONS) {
      const existing = actionsHost.querySelector<HTMLElement>(`[data-action="${id}"]`);
      const row = existing ?? actionRow(id);
      if (!existing) actionsHost.appendChild(row);
      fillActionOptions(el<HTMLSelectElement>(row, `[data-action-select="${id}"]`), model.actionMotions[id] ?? "");
    }
    for (const id of AVATAR_EMOTIONS) {
      const existing = emotionsHost.querySelector<HTMLElement>(`[data-emotion="${id}"]`);
      const row = existing ?? emotionRow(id);
      if (!existing) emotionsHost.appendChild(row);
      fillEmotionOptions(el<HTMLSelectElement>(row, `[data-emotion-select="${id}"]`), model.expressionMap[id] ?? "");
    }
  }

  function renderModel(): void {
    renderModelSelect();
    if (!model) {
      labelInput.value = "";
      labelInput.disabled = true;
      autoIdleInput.checked = true;
      sourceNote.textContent = "未导入模型。";
      return;
    }
    labelInput.disabled = false;
    labelInput.value = model.label;
    autoIdleInput.checked = model.autoIdle;
    sourceNote.textContent = manifest
      ? `已读取 ${manifest.motions.length} 个动作组、${manifest.expressions.length} 个表情。`
      : `${model.modelJson}（未读取清单）`;
    renderMappings();
  }

  function readForm(): Webl2dDriverConfig {
    if (model) {
      const actionMotions: Record<string, string> = {};
      for (const id of AVATAR_ACTIONS) {
        const row = el<HTMLElement>(actionsHost, `[data-action="${id}"]`);
        const manual = el<HTMLInputElement>(row, `[data-action-manual="${id}"]`).value.trim();
        const value = manual || el<HTMLSelectElement>(row, `[data-action-select="${id}"]`).value;
        if (value) actionMotions[id] = value;
      }
      const expressionMap: Record<string, string> = {};
      for (const id of AVATAR_EMOTIONS) {
        const row = el<HTMLElement>(emotionsHost, `[data-emotion="${id}"]`);
        const manual = el<HTMLInputElement>(row, `[data-emotion-manual="${id}"]`).value.trim();
        const value = manual || el<HTMLSelectElement>(row, `[data-emotion-select="${id}"]`).value;
        if (value) expressionMap[id] = value;
      }
      model = {
        ...model,
        label: labelInput.value.trim() || model.label,
        autoIdle: autoIdleInput.checked,
        actionMotions,
        expressionMap,
        updatedAt: Date.now(),
      };
      config = {
        ...config,
        activeModelId: model.id,
        models: { ...config.models, [model.id]: model },
      };
    }
    return config;
  }

  async function save(): Promise<void> {
    try {
      const next = readForm();
      config = next;
      await ctx.saveDriverConfig(next);
      // 设置窗口与主窗口共用 localStorage；这里显式通知 Live2D 窗口重载。
      await emitAppEvent("dounai://l2d-reload");
      setNote("Live2D 形象设置已保存，窗口正在重载。", "ok");
    } catch (error) {
      setNote(`保存失败：${formatError(error)}`, "error");
    }
  }

  async function importModel(kind: "zip" | "folder"): Promise<void> {
    try {
      const path = await pickL2dModel(kind);
      const imported = await invokeApp<{ name: string; dir: string; modelJson: string }>(
        "l2d_model_import",
        { path },
      );
      const entry = createModelEntry(imported.name, imported.dir, imported.modelJson);
      config = {
        ...config,
        activeModelId: entry.id,
        models: { ...config.models, [entry.id]: entry },
      };
      model = entry;
      manifest = null;
      renderModel();
      await ctx.saveDriverConfig(config);
      await emitAppEvent("dounai://l2d-reload");
      setNote(`已导入「${entry.label}」。请点“读取模型清单”后校准映射。`, "ok");
    } catch (error) {
      setNote(`导入失败：${formatError(error)}`, "error");
    }
  }

  async function removeModel(): Promise<void> {
    if (!model) {
      setNote("没有可删除的模型。", "error");
      return;
    }
    if (!window.confirm(`从模型列表移除「${model.label}」？（已导入的文件保留在数据目录）`)) return;
    const models = { ...config.models };
    delete models[model.id];
    const next = Object.values(models)[0] ?? null;
    config = { ...config, models, activeModelId: next?.id ?? "" };
    model = next;
    manifest = null;
    renderModel();
    await ctx.saveDriverConfig(config);
    await emitAppEvent("dounai://l2d-reload");
    setNote("已移除；保存后 Live2D 窗口回到空状态。", "ok");
  }

  async function loadManifest(): Promise<void> {
    if (!model) {
      setNote("先导入一个模型。", "error");
      return;
    }
    try {
      const url = convertAssetPath(`${model.dir}/${model.modelJson}`);
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      manifest = parseModel3Json(await response.json());
      renderModel();
      setNote(
        `已读取 ${manifest.motions.length} 个动作组、${manifest.expressions.length} 个表情。`,
        "ok",
      );
    } catch (error) {
      setNote(`读取清单失败：${formatError(error)}`, "error");
    }
  }

  /** 打开 l2d 窗口并等它回报能力；回报成功说明模型加载成功。 */
  async function testWindow(): Promise<void> {
    const button = el<HTMLButtonElement>(host, "[data-wl-test]");
    button.disabled = true;
    try {
      const next = readForm();
      config = next;
      await ctx.saveDriverConfig(next);
    } catch (error) {
      setNote(`配置不合法：${formatError(error)}`, "error");
      button.disabled = false;
      return;
    }
    const caps = await new Promise<{ modelId: string; actions: string[]; emotions: string[] } | null>(
      (resolve) => {
        let pokeTimer: number | null = null;
        const timer = window.setTimeout(() => {
          cleanup();
          resolve(null);
        }, 12_000);
        const cleanup = (): void => {
          window.clearTimeout(timer);
          if (pokeTimer !== null) window.clearInterval(pokeTimer);
          pokeTimer = null;
          unlistenCaps?.();
          unlistenCaps = null;
        };
        unlistenCaps = listenAppEvent(L2D_CAPS_CHANNEL, (payload) => {
          if (payload && typeof payload === "object") {
            cleanup();
            resolve(payload as { modelId: string; actions: string[]; emotions: string[] });
          }
        });
        // 窗口若早已打开且模型已加载，不会再主动回报；按固定间隔主动要，
        // 避免设置面板每次测试都白等 12 秒。
        const poke = (): void => {
          void emitAppEvent(L2D_CAPS_REQUEST_CHANNEL).catch(() => undefined);
        };
        const open = invokeApp("l2d_window_open");
        void open.then(poke).catch(() => undefined);
        pokeTimer = window.setInterval(poke, 1_000);
      },
    );
    button.disabled = false;
    if (!caps) {
      setNote("Live2D 窗口没有回报能力：请确认已导入模型且窗口已打开。", "error");
      return;
    }
    setNote(
      `模型 ${caps.modelId} 已加载：情绪=${caps.emotions.length}，动作=${caps.actions.length}，口型=envelope。`,
      "ok",
    );
  }

  async function playAction(id: AvatarActionId): Promise<void> {
    if (!model) {
      setNote("先导入模型。", "error");
      return;
    }
    const row = el<HTMLElement>(actionsHost, `[data-action="${id}"]`);
    const manual = el<HTMLInputElement>(row, `[data-action-manual="${id}"]`).value.trim();
    const value = manual || el<HTMLSelectElement>(row, `[data-action-select="${id}"]`).value;
    if (!value) {
      setNote(`${id} 还没有映射动作。`, "error");
      return;
    }
    try {
      await ctx.saveDriverConfig(readForm());
      await emitAppEvent("dounai://l2d-event", { type: "motion", name: value });
      setNote(`已发送 ${id} → ${value}（请在 Live2D 窗口查看）。`, "ok");
    } catch (error) {
      setNote(`试播失败：${formatError(error)}`, "error");
    }
  }

  async function playEmotion(id: AvatarEmotion): Promise<void> {
    if (!model) {
      setNote("先导入模型。", "error");
      return;
    }
    const row = el<HTMLElement>(emotionsHost, `[data-emotion="${id}"]`);
    const manual = el<HTMLInputElement>(row, `[data-emotion-manual="${id}"]`).value.trim();
    const value = manual || el<HTMLSelectElement>(row, `[data-emotion-select="${id}"]`).value;
    if (!value) {
      setNote(`${id} 还没有映射表情。`, "error");
      return;
    }
    try {
      await ctx.saveDriverConfig(readForm());
      // 借道事件通道让窗口加载模型后应用表情：先发 emotion 事件由 l2d 解析映射。
      await emitAppEvent("dounai://l2d-event", { type: "emotion", emotion: id, intensity: 1, at: Date.now() });
      setNote(`已发送 ${id} 表情（请在 Live2D 窗口查看）。`, "ok");
    } catch (error) {
      setNote(`试播失败：${formatError(error)}`, "error");
    }
  }

  // 初值
  renderModel();

  modelSelect.addEventListener("change", () => {
    const next = config.models[modelSelect.value];
    if (next) {
      model = next;
      manifest = null;
      renderModel();
    }
  });

  host.onclick = (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const actionId = target.dataset.actionPlay as AvatarActionId | undefined;
    if (actionId) {
      void playAction(actionId);
      return;
    }
    const emotionId = target.dataset.emotionPlay as AvatarEmotion | undefined;
    if (emotionId) {
      void playEmotion(emotionId);
      return;
    }
    if (target.matches("[data-wl-import-zip]")) void importModel("zip");
    else if (target.matches("[data-wl-import-dir]")) void importModel("folder");
    else if (target.matches("[data-wl-remove]")) void removeModel();
    else if (target.matches("[data-wl-manifest]")) void loadManifest();
    else if (target.matches("[data-wl-test]")) void testWindow();
    else if (target.matches("[data-wl-save]")) void save();
  };

  return () => {
    host.onclick = null;
    unlistenCaps?.();
    unlistenCaps = null;
  };
}

// escapeHtml 目前保留给后续插值场景，避免 lint 报未使用
void escapeHtml;
