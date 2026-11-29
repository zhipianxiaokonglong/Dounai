/**
 * Live2DViewerEX 私有校准面板（多模型）。
 *
 * 只由 LVE 适配器提供；设置页只负责挂载。这里可以出现 motion / expId /
 * 模型路径等 LVE 私有字段，但不会进入 core 或全局公开设置。
 */

import {
  AVATAR_ACTIONS,
  AVATAR_EMOTIONS,
  type AvatarActionId,
  type AvatarEmotion,
} from "@dounai/core";
import { LveOutput } from "../../../avatar/output/lve.js";
import {
  activeProfile,
  createCurrentProfile,
  normalizeProfile,
  readLveConfig,
  upsertProfile,
  type LveDriverConfig,
  type LveProfile,
} from "../../../avatar/output/lve-config.js";
import type { AvatarDriverSettingsContext } from "../../../avatar/drivers.js";
import { discoverLve, lveModelManifest, spoolTestAudio, type LveModelManifest } from "../../bridge.js";

function el<T extends HTMLElement>(host: ParentNode, selector: string): T {
  const node = host.querySelector(selector);
  if (!node) throw new Error(`缺少 LVE 面板元素 ${selector}`);
  return node as T;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function basename(value: string): string {
  return value.split(/[\\/]/).pop() ?? value;
}

function motionValue(group: string, file: string): string {
  return group ? `${group}:${file}` : file;
}

function profileLabel(profile: LveProfile): string {
  return profile.label || basename(profile.modelFile || "") || profile.id;
}

export function mountLveSettings(
  host: HTMLElement,
  ctx: AvatarDriverSettingsContext,
): () => void {
  let config: LveDriverConfig = readLveConfig(ctx.getDriverConfig());
  let profile: LveProfile = activeProfile(config);
  let manifest: LveModelManifest | null = null;
  let debugLve: LveOutput | null = null;

  host.innerHTML = `
    <div class="lve-panel">
      <div class="field">
        <span>模型</span>
        <div class="range-row">
          <select data-lve-profile style="flex:1"></select>
          <button data-lve-add-current class="btn btn--ghost" type="button">添加工坊模型</button>
          <button data-lve-remove class="btn btn--ghost" type="button">删除</button>
        </div>
        <div class="range-row">
          <input data-lve-new-file type="text" spellcheck="false" placeholder="本地 .model.json 路径" style="flex:1" />
          <button data-lve-add-local class="btn btn--ghost" type="button">添加本地模型</button>
        </div>
      </div>

      <label class="field">
        <span>模型名称</span>
        <input data-lve-label type="text" spellcheck="false" />
      </label>

      <label class="field">
        <span>LVE WebSocket</span>
        <input data-lve-url type="text" spellcheck="false" placeholder="ws://127.0.0.1:10086/api" />
      </label>

      <label class="field checkbox-row">
        <input data-lve-pin type="checkbox" />
        <span>固定地址（不自动跟随 LVE app_port）</span>
      </label>

      <label class="field checkbox-row">
        <input data-lve-current type="checkbox" />
        <span>使用 LVE 当前模型（不发送 SetModel）</span>
      </label>
      <p class="subtle" data-lve-source></p>

      <label class="field">
        <span>模型 JSON（本地模型必填；current 可只用于读取清单）</span>
        <input data-lve-model type="text" spellcheck="false" placeholder="D:\\...\\haru.model.json" />
      </label>

      <div class="field">
        <span>语音播放</span>
        <label class="checkbox-row">
          <input data-lve-audio type="radio" name="lve-audio" value="dounai" />
          <span>Dounai 播放（默认，使用输出设备/音量）</span>
        </label>
        <label class="checkbox-row">
          <input data-lve-audio type="radio" name="lve-audio" value="lve" />
          <span>Live2DViewerEX 播放（由 LVE 驱动口型）</span>
        </label>
        <p class="subtle" data-lve-lipsync>口型：未读取模型</p>
      </div>

      <div class="range-row">
        <button data-lve-discover class="btn" type="button">自动检测 LVE</button>
        <button data-lve-manifest class="btn btn--ghost" type="button">读取模型动作</button>
        <button data-lve-test class="btn btn--ghost" type="button">测试连接</button>
        <button data-lve-trial class="btn btn--ghost" type="button">试听</button>
        <button data-lve-save class="btn btn--primary" type="button">保存形象设置</button>
      </div>

      <div class="lve-calibration">
        <h3>语义动作 → motion</h3>
        <p class="subtle">只映射你试播确认过的动作；未映射 = 不向模型层声明该能力。</p>
        <div data-lve-actions class="lve-map-grid"></div>
      </div>

      <div class="lve-calibration">
        <h3>情绪 → 表情</h3>
        <p class="subtle">按模型清单保存表情文件；适配器连接时解析成 expId。</p>
        <div data-lve-emotions class="lve-map-grid"></div>
      </div>

      <details class="lve-advanced">
        <summary>高级：状态 / talking 动作 JSON</summary>
        <label class="field">
          <span>状态 → motion（JSON）</span>
          <textarea data-lve-state rows="5" spellcheck="false"></textarea>
        </label>
        <label class="field">
          <span>talking 循环动作（JSON 数组）</span>
          <textarea data-lve-talking rows="3" spellcheck="false"></textarea>
        </label>
      </details>

      <div class="lve-debug">
        <div class="subtle">调试：先“测试连接”，再试播动作/表情。</div>
        <div class="range-row">
          <input data-lve-debug-motion type="text" value="tap" />
          <button data-lve-debug-run class="btn btn--ghost" type="button">试动作</button>
        </div>
        <pre data-lve-log class="lve-debug__log"></pre>
      </div>
      <p class="hint" data-lve-note>LVE 未连接时自动回退内置 Logo。修改后保存即尝试重连。</p>
    </div>
  `;

  const profileSelect = el<HTMLSelectElement>(host, "[data-lve-profile]");
  const newFileInput = el<HTMLInputElement>(host, "[data-lve-new-file]");
  const labelInput = el<HTMLInputElement>(host, "[data-lve-label]");
  const urlInput = el<HTMLInputElement>(host, "[data-lve-url]");
  const pinInput = el<HTMLInputElement>(host, "[data-lve-pin]");
  const currentInput = el<HTMLInputElement>(host, "[data-lve-current]");
  const modelInput = el<HTMLInputElement>(host, "[data-lve-model]");
  const sourceNote = el<HTMLElement>(host, "[data-lve-source]");
  const audioInputs = Array.from(
    host.querySelectorAll<HTMLInputElement>("[data-lve-audio]"),
  );
  const lipSyncNote = el<HTMLElement>(host, "[data-lve-lipsync]");
  const actionsHost = el<HTMLElement>(host, "[data-lve-actions]");
  const emotionsHost = el<HTMLElement>(host, "[data-lve-emotions]");
  const stateInput = el<HTMLTextAreaElement>(host, "[data-lve-state]");
  const talkingInput = el<HTMLTextAreaElement>(host, "[data-lve-talking]");
  const note = el<HTMLElement>(host, "[data-lve-note]");
  const log = el<HTMLElement>(host, "[data-lve-log]");
  const debugMotionInput = el<HTMLInputElement>(host, "[data-lve-debug-motion]");

  function setNote(message: string, tone: "ok" | "error" | "info" = "info"): void {
    note.textContent = message;
    note.dataset.tone = tone === "info" ? "" : tone;
    ctx.setNote(message, tone);
  }

  function formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function renderProfileSelect(): void {
    profileSelect.replaceChildren();
    for (const item of Object.values(config.profiles)) {
      profileSelect.appendChild(new Option(profileLabel(item), item.id));
    }
    profileSelect.value = profile.id;
  }

  function actionRow(id: AvatarActionId): HTMLElement {
    const row = document.createElement("div");
    row.className = "lve-map-row";
    row.dataset.action = id;
    row.innerHTML = `
      <span class="lve-map-label">${id}</span>
      <select data-action-select="${id}"></select>
      <input data-action-manual="${id}" type="text" spellcheck="false" placeholder="或手动 motion" />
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
      <input data-emotion-manual="${id}" type="text" spellcheck="false" placeholder="或手动 expId/文件名" />
      <button type="button" class="btn btn--ghost" data-emotion-play="${id}">试播</button>
    `;
    return row;
  }

  function fillActionOptions(select: HTMLSelectElement, current: string): void {
    select.innerHTML = "";
    select.appendChild(new Option("不映射", ""));
    if (manifest) {
      for (const group of manifest.motions) {
        select.appendChild(new Option(`${group.group}（整组）`, group.group));
        for (const file of group.files) {
          select.appendChild(
            new Option(`${group.group} / ${basename(file)}`, motionValue(group.group, file)),
          );
        }
      }
    }
    if (
      current &&
      !Array.from(select.options).some((option) => option.value === current)
    ) {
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
    if (
      current &&
      !Array.from(select.options).some((option) => option.value === current)
    ) {
      select.appendChild(new Option(`当前：${current}`, current));
    }
    select.value = current;
  }

  function renderMappings(): void {
    const actionValues = new Map(
      AVATAR_ACTIONS.map((id) => [id, profile.actionMotions[id] ?? ""]),
    );
    const emotionValues = new Map(
      AVATAR_EMOTIONS.map((id) => [id, String(profile.expressionMap[id] ?? "")]),
    );

    for (const id of AVATAR_ACTIONS) {
      const existing = actionsHost.querySelector<HTMLElement>(`[data-action="${id}"]`);
      const row = existing ?? actionRow(id);
      if (!existing) actionsHost.appendChild(row);
      const select = el<HTMLSelectElement>(row, `[data-action-select="${id}"]`);
      fillActionOptions(select, actionValues.get(id) ?? "");
      const manual = row.querySelector<HTMLInputElement>(`[data-action-manual="${id}"]`);
      if (manual) manual.value = "";
    }
    for (const id of AVATAR_EMOTIONS) {
      const existing = emotionsHost.querySelector<HTMLElement>(`[data-emotion="${id}"]`);
      const row = existing ?? emotionRow(id);
      if (!existing) emotionsHost.appendChild(row);
      const select = el<HTMLSelectElement>(row, `[data-emotion-select="${id}"]`);
      fillEmotionOptions(select, emotionValues.get(id) ?? "");
      const manual = row.querySelector<HTMLInputElement>(`[data-emotion-manual="${id}"]`);
      if (manual) manual.value = "";
    }
  }

  function renderLipSync(): void {
    const declared = manifest ? manifest.lipSync : profile.lipSync;
    const label =
      declared === true ? "已声明" : declared === false ? "未声明" : "未知（模型未声明）";
    const adapterMode =
      audioInputs.find((input) => input.checked)?.value === "lve";
    lipSyncNote.textContent =
      `口型：${label}` +
      (adapterMode && declared !== true
        ? "；当前模型未声明 lip_sync，口型可能不生效"
        : "");
  }

  function renderSource(): void {
    sourceNote.textContent =
      profile.source === "local"
        ? "来源：本地 .model.json（Dounai 会发送 SetModel 切换）"
        : "来源：LVE 当前模型（不发送 SetModel，请在 LVE 中选中对应模型）";
    modelInput.disabled = false;
  }

  function loadProfile(next: LveProfile): void {
    profile = next;
    manifest = null;
    config = { ...config, activeProfileId: next.id };
    labelInput.value = next.label;
    modelInput.value = next.modelFile ?? "";
    currentInput.checked = next.source === "current";
    stateInput.value = JSON.stringify(next.stateMotions, null, 2);
    talkingInput.value = JSON.stringify(next.talkingMotions, null, 2);
    renderProfileSelect();
    renderSource();
    renderLipSync();
    renderMappings();
  }

  function readForm(): LveDriverConfig {
    const stateMotions = JSON.parse(stateInput.value.trim() || "{}") as Record<string, string>;
    const talkingMotions = JSON.parse(
      talkingInput.value.trim() || "[]",
    ) as string[];
    if (!Array.isArray(talkingMotions) || talkingMotions.some((item) => typeof item !== "string")) {
      throw new Error("talking 动作必须是字符串数组");
    }
    const actionMotions: Record<string, string> = {};
    for (const id of AVATAR_ACTIONS) {
      const row = el<HTMLElement>(actionsHost, `[data-action="${id}"]`);
      const select = el<HTMLSelectElement>(row, `[data-action-select="${id}"]`);
      const manual = el<HTMLInputElement>(row, `[data-action-manual="${id}"]`).value.trim();
      const value = manual || select.value;
      if (value) actionMotions[id] = value;
    }
    const expressionMap: Record<string, string | number> = {};
    for (const id of AVATAR_EMOTIONS) {
      const row = el<HTMLElement>(emotionsHost, `[data-emotion="${id}"]`);
      const select = el<HTMLSelectElement>(row, `[data-emotion-select="${id}"]`);
      const manual = el<HTMLInputElement>(row, `[data-emotion-manual="${id}"]`).value.trim();
      const value = manual || select.value;
      if (!value) continue;
      expressionMap[id] =
        manifest?.expressions.some((item) => item.file === value)
          ? value
          : /^\d+$/.test(value)
            ? Number(value)
            : value;
    }

    const modelFile = modelInput.value.trim();
    const source = currentInput.checked ? "current" : "local";
    if (source === "local" && !modelFile) {
      throw new Error("本地模型必须填写模型 JSON 路径");
    }

    const nextProfile: LveProfile = normalizeProfile(
      {
        ...profile,
        id: profile.id,
        label: labelInput.value.trim() || profile.label,
        source,
        modelFile,
        lipSync: manifest ? manifest.lipSync : profile.lipSync,
        actionMotions,
        expressionMap,
        expressionFiles:
          manifest?.expressions.map((item) => item.file) ??
          profile.expressionFiles,
        stateMotions,
        talkingMotions,
        updatedAt: Date.now(),
      },
      profile.id,
    );

    config = upsertProfile(
      {
        ...config,
        url: urlInput.value.trim(),
        pinUrl: pinInput.checked,
        audioPlayback:
          audioInputs.find((input) => input.checked)?.value === "lve"
            ? "lve"
            : "dounai",
      },
      nextProfile,
      true,
    );
    profile = nextProfile;
    return config;
  }

  async function save(): Promise<void> {
    try {
      const next = readForm();
      config = next;
      await ctx.saveDriverConfig(next);
      setNote("LVE 形象设置已保存，正在请求悬浮窗重连。", "ok");
    } catch (error) {
      setNote(`保存失败：${formatError(error)}`, "error");
    }
  }

  async function testConnection(): Promise<void> {
    let next: LveDriverConfig;
    try {
      next = readForm();
    } catch (error) {
      setNote(`配置不合法：${formatError(error)}`, "error");
      return;
    }
    el<HTMLButtonElement>(host, "[data-lve-test]").disabled = true;
    await debugLve?.disconnect();
    debugLve = null;
    const lve = new LveOutput();
    try {
      const capabilities = await lve.connect({ driverId: "lve", config: next });
      debugLve = lve;
      setNote(
        `LVE 连接成功：情绪=${capabilities.emotions.length}，动作=${capabilities.actions.length}，` +
          `口型=${capabilities.lipSync}`,
        "ok",
      );
      log.textContent = `sent: ${JSON.stringify(lve.lastSent())}`;
    } catch (error) {
      setNote(`LVE 连接失败：${formatError(error)}`, "error");
      await lve.disconnect();
    } finally {
      el<HTMLButtonElement>(host, "[data-lve-test]").disabled = false;
    }
  }

  async function trial(): Promise<void> {
    const mode = audioInputs.find((input) => input.checked)?.value === "lve" ? "lve" : "dounai";
    if (mode === "lve") {
      if (!debugLve) {
        setNote("先点“测试连接”再让 LVE 试听。", "error");
        return;
      }
      try {
        const test = await spoolTestAudio();
        const ok = await debugLve.playSpeech({
          path: test.path,
          durationMs: 1_400,
          volume: 1,
        });
        setNote(ok ? "已发送 LVE 试听音频。" : "LVE 未接受 PlaySound。", ok ? "ok" : "error");
      } catch (error) {
        setNote(`试听失败：${formatError(error)}`, "error");
      }
      return;
    }
    try {
      const context = new AudioContext();
      const osc = context.createOscillator();
      const gain = context.createGain();
      osc.frequency.value = 660;
      gain.gain.value = 0.05;
      osc.connect(gain).connect(context.destination);
      osc.start();
      osc.stop(context.currentTime + 0.6);
      setNote("已通过 Dounai/系统默认输出播放试听音。", "ok");
      setTimeout(() => void context.close(), 1_000);
    } catch (error) {
      setNote(`试听失败：${formatError(error)}`, "error");
    }
  }

  async function loadManifest(): Promise<void> {
    let modelFile = modelInput.value.trim();
    if (!modelFile) {
      try {
        const found = await discoverLve();
        modelFile = found.defaultModel ?? "";
        if (modelFile) modelInput.value = modelFile;
      } catch {
        // 发现失败按未填写处理。
      }
    }
    if (!modelFile) {
      setNote("先填写模型 JSON 路径，或点“自动检测 LVE”。", "error");
      return;
    }
    try {
      const next = readForm();
      config = next;
      manifest = await lveModelManifest(modelFile);
      profile = {
        ...profile,
        modelFile,
        lipSync: manifest.lipSync,
        expressionFiles: manifest.expressions.map((item) => item.file),
        updatedAt: Date.now(),
      };
      config = upsertProfile(config, profile, true);
      renderMappings();
      renderLipSync();
      setNote(
        `已读取 ${manifest.motions.length} 个动作组、${manifest.expressions.length} 个表情。`,
        "ok",
      );
    } catch (error) {
      setNote(`读取模型失败：${formatError(error)}`, "error");
    }
  }

  async function discover(): Promise<void> {
    const button = el<HTMLButtonElement>(host, "[data-lve-discover]");
    button.disabled = true;
    try {
      const found = await discoverLve();
      urlInput.value = found.url;
      pinInput.checked = false;
      setNote(`已找到 LVE：${found.installDir}（端口 ${found.port}）`, "ok");
    } catch (error) {
      setNote(`自动检测失败：${formatError(error)}`, "error");
    } finally {
      button.disabled = false;
    }
  }

  function addLocal(): void {
    const path = newFileInput.value.trim();
    if (!path) {
      setNote("先填写本地 .model.json 路径。", "error");
      return;
    }
    try {
      const existing = Object.values(config.profiles).find(
        (item) => item.source === "local" && item.modelFile === path,
      );
      if (existing) {
        loadProfile(existing);
        setNote("该模型已在列表中。", "info");
        return;
      }
      const id = `local-${Date.now().toString(36)}`;
      const next = normalizeProfile(
        {
          id,
          label: basename(path),
          source: "local",
          modelFile: path,
        },
        id,
      );
      config = upsertProfile(config, next, true);
      newFileInput.value = "";
      loadProfile(next);
      setNote("已添加本地模型；请点“读取模型动作”并校准。", "ok");
    } catch (error) {
      setNote(`添加失败：${formatError(error)}`, "error");
    }
  }

  function addCurrent(): void {
    const label = window.prompt("工坊/当前模型名称", `手动模型 ${Object.keys(config.profiles).length + 1}`);
    if (label === null) return;
    const id = `manual-${Date.now().toString(36)}`;
    const next = createCurrentProfile(id, label.trim() || "手动模型");
    config = upsertProfile(config, next, true);
    loadProfile(next);
    setNote("已添加手动模型；请在 LVE 中选中它，再校准动作/表情。", "ok");
  }

  function removeCurrent(): void {
    const ids = Object.keys(config.profiles);
    if (ids.length <= 1) {
      setNote("至少保留一个模型 profile。", "error");
      return;
    }
    if (!window.confirm(`删除模型「${profileLabel(profile)}」？`)) return;
    const profiles = { ...config.profiles };
    delete profiles[profile.id];
    const nextId = Object.keys(profiles)[0] ?? profile.id;
    const next = profiles[nextId] ?? profile;
    config = { ...config, profiles, activeProfileId: nextId };
    loadProfile(next);
    setNote("已删除当前 profile；保存后生效。", "ok");
  }

  function switchProfile(nextId: string): void {
    if (nextId === profile.id) return;
    try {
      config = readForm();
    } catch (error) {
      profileSelect.value = profile.id;
      setNote(`当前模型配置不合法：${formatError(error)}`, "error");
      return;
    }
    const next = config.profiles[nextId];
    if (next) loadProfile(next);
  }

  function playAction(id: AvatarActionId): void {
    const row = el<HTMLElement>(actionsHost, `[data-action="${id}"]`);
    const select = el<HTMLSelectElement>(row, `[data-action-select="${id}"]`);
    const manual = el<HTMLInputElement>(row, `[data-action-manual="${id}"]`).value.trim();
    const motion = manual || select.value;
    if (!motion) {
      setNote(`${id} 还没有映射动作。`, "error");
      return;
    }
    if (!debugLve) {
      setNote("先点“测试连接”再试播。", "error");
      return;
    }
    try {
      debugLve.debugMotion(motion);
      setNote(`已发送 ${id} → ${motion}`, "ok");
      log.textContent = `sent: ${JSON.stringify(debugLve.lastSent())}`;
    } catch (error) {
      setNote(`试播失败：${formatError(error)}`, "error");
    }
  }

  function playEmotion(id: AvatarEmotion): void {
    const row = el<HTMLElement>(emotionsHost, `[data-emotion="${id}"]`);
    const select = el<HTMLSelectElement>(row, `[data-emotion-select="${id}"]`);
    const manual = el<HTMLInputElement>(row, `[data-emotion-manual="${id}"]`).value.trim();
    const value = manual || select.value;
    if (!value) {
      setNote(`${id} 还没有映射表情。`, "error");
      return;
    }
    if (!debugLve) {
      setNote("先点“测试连接”再试播。", "error");
      return;
    }
    const index = manifest?.expressions.findIndex((item) => item.file === value);
    const expId =
      index !== undefined && index >= 0
        ? index
        : /^\d+$/.test(value)
          ? Number(value)
          : profile.expressionFiles.findIndex((file) => file === value);
    if (expId === undefined || expId < 0) {
      setNote("当前值不是可解析的表情序号；请先读取模型动作。", "error");
      return;
    }
    try {
      debugLve.debugExpression(expId);
      setNote(`已发送 ${id} → expId=${expId}`, "ok");
      log.textContent = `sent: ${JSON.stringify(debugLve.lastSent())}`;
    } catch (error) {
      setNote(`试播失败：${formatError(error)}`, "error");
    }
  }

  function renderAudioSelection(): void {
    for (const input of audioInputs) {
      input.checked =
        input.value === (config.audioPlayback === "lve" ? "lve" : "dounai");
    }
    renderLipSync();
  }

  // 初值
  urlInput.value = config.url;
  pinInput.checked = config.pinUrl;
  renderAudioSelection();
  loadProfile(profile);

  profileSelect.addEventListener("change", () => switchProfile(profileSelect.value));
  for (const input of audioInputs) {
    input.addEventListener("change", renderLipSync);
  }
  currentInput.addEventListener("change", renderSource);

  host.onclick = (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const actionId = target.dataset.actionPlay as AvatarActionId | undefined;
    if (actionId) {
      playAction(actionId);
      return;
    }
    const emotionId = target.dataset.emotionPlay as AvatarEmotion | undefined;
    if (emotionId) {
      playEmotion(emotionId);
      return;
    }
    if (target.matches("[data-lve-save]")) void save();
    else if (target.matches("[data-lve-test]")) void testConnection();
    else if (target.matches("[data-lve-manifest]")) void loadManifest();
    else if (target.matches("[data-lve-discover]")) void discover();
    else if (target.matches("[data-lve-add-local]")) addLocal();
    else if (target.matches("[data-lve-add-current]")) addCurrent();
    else if (target.matches("[data-lve-remove]")) removeCurrent();
    else if (target.matches("[data-lve-trial]")) void trial();
    else if (target.matches("[data-lve-debug-run]")) {
      if (!debugLve) {
        setNote("先点“测试连接”再试动作。", "error");
        return;
      }
      try {
        const motion = debugMotionInput.value.trim() || "tap";
        debugLve.debugMotion(motion);
        setNote(`已发送 motion=${motion}`, "ok");
        log.textContent = `sent: ${JSON.stringify(debugLve.lastSent())}`;
      } catch (error) {
        setNote(`动作发送失败：${formatError(error)}`, "error");
      }
    }
  };

  return () => {
    host.onclick = null;
    void debugLve?.disconnect();
    debugLve = null;
  };
}
