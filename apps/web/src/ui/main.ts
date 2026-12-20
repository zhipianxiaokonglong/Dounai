/**
 * UI 主入口：把编排器的快照渲染成悬浮窗。
 *
 * 性能要点（docs/architecture.md §7.1）：
 *  - 流式文本用 requestAnimationFrame 合并写入，单帧只 patch 一次；
 *  - 音频口型由 audio.currentTime 驱动，不用定时器估算，避免音画不同步；
 *  - 隐藏时暂停动画与电平采样。
 */

import {
  AgentLoop,
  DEFAULT_ENDPOINTS,
  DexKitComputerPort,
  InputAdapter,
  LLMAdapter,
  LOCAL_TEXT_MODEL_HINT,
  Orchestrator,
  OutputAdapter,
  createLLMAgentModelPort,
  createLocalTextModelPort,
  modelSupportsImage,
  allowedActions,
  type AgentModelPort,
  type ApprovalDecision,
  type ComputerUsePort,
  type ModelEntry,
  type TurnSnapshot,
} from "@dounai/core";
import type { AvatarCapabilities } from "../avatar/output/types.js";
import { createAvatar, registerAvatar, DEFAULT_AVATAR_ID, type AvatarState } from "../avatar/types.js";
import { AvatarBus } from "../avatar/bus.js";
import { DomAvatarOutput } from "../avatar/output/dom.js";
import { getAvatarDriver } from "../avatar/drivers.js";
import { createAudioEnvelope } from "../audio/envelope.js";
import { LogoAvatarRenderer } from "../avatar/renderers/logo.js";
import { loadSettings, saveSettings } from "./settings.js";
import { formatNotice } from "./notices.js";
import {
  ComputerBridge,
  notifyTaskProgress,
  parseComputerCommand,
  type BridgeApprovalCard,
} from "./computer-bridge.js";
import { createHttpClient } from "./transport.js";
import { createMediaResolver } from "./media.js";
import { LocalSessionStore } from "./session-store.js";
import { LocalHistoryStore } from "./history.js";
import { TurnRunner } from "./turn-runner.js";
import {
  listenAppEvent,
  mountTrayBridge,
  notifyPanelVisibility,
  spoolTtsAudio,
} from "./bridge.js";
import { chooseAudioRoute } from "./audio-route.js";
import { detectRuntime, loadLauncherEndpoints, resolveEndpoints } from "./runtime.js";
import {
  dilateOpaque,
  packOpaque,
  startMaskReporter,
  syncClickThroughSetting,
  watchClickThroughSetting,
  type ClickMask,
} from "./click-mask.js";

registerAvatar("logo", () => new LogoAvatarRenderer());

const el = {
  app: must<HTMLElement>("app"),
  avatarHost: must<HTMLElement>("avatar-host"),
  badge: must<HTMLElement>("badge"),
  badgeDot: must<HTMLElement>("badge-dot"),
  badgeText: must<HTMLElement>("badge-text"),
  panel: must<HTMLElement>("panel"),
  stream: must<HTMLElement>("stream"),
  emptyHint: must<HTMLElement>("empty-hint"),
  notice: must<HTMLElement>("notice"),
  composer: must<HTMLFormElement>("composer"),
  input: must<HTMLInputElement>("input"),
  send: must<HTMLButtonElement>("btn-send"),
  close: must<HTMLButtonElement>("btn-close"),
  btnNewSession: must<HTMLButtonElement>("btn-new-session"),
  voice: must<HTMLAudioElement>("voice"),
  modelHint: must<HTMLElement>("model-hint"),
  avatarStatus: must<HTMLElement>("avatar-status"),
  modelSelect: must<HTMLSelectElement>("model-select"),
  // 结构图要求的三路输入入口 + 提示词切换入口
  btnImage: must<HTMLButtonElement>("btn-image"),
  btnVoice: must<HTMLButtonElement>("btn-voice"),
  filePicker: must<HTMLInputElement>("file-picker"),
  attachment: must<HTMLElement>("attachment"),
  attachmentPreview: must<HTMLImageElement>("attachment-preview"),
  attachmentName: must<HTMLElement>("attachment-name"),
  btnAttachmentRemove: must<HTMLButtonElement>("btn-attachment-remove"),
  promptSelect: must<HTMLSelectElement>("prompt-select"),
  btnComputer: must<HTMLButtonElement>("btn-computer"),
  computerBar: must<HTMLElement>("computer-bar"),
  approvalCard: must<HTMLElement>("approval-card"),
};

function must<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少必需元素 #${id}`);
  return node as T;
}

const settings = loadSettings();
const runtime = detectRuntime();

// auto 模式下用启动器写出的端点清单覆盖本地默认值。用户在设置页手改过端点后
// endpointMode 变 manual，这里不再覆盖，避免悄悄改掉显式选择。清单缺的项保留原值。
if (settings.endpointMode !== "manual") {
  const launcher = await loadLauncherEndpoints();
  const merged = { ...settings.endpoints, ...launcher.endpoints };
  const changed =
    merged.input !== settings.endpoints.input ||
    merged.llm !== settings.endpoints.llm ||
    merged.output !== settings.endpoints.output;
  if (changed) {
    settings.endpoints = merged;
    saveSettings(settings);
  }
  if (launcher.dexkitUrl && launcher.dexkitUrl !== settings.computer.dexkitUrl) {
    settings.computer = { ...settings.computer, dexkitUrl: launcher.dexkitUrl };
    saveSettings(settings);
  }
}

const endpoints = resolveEndpoints(settings.endpoints);
const media = createMediaResolver(endpoints);

function audioUrlOf(snapshot: TurnSnapshot): string | null {
  return media.resolve(snapshot.audioRef);
}

const adapters = {
  input: new InputAdapter(endpoints.input, createHttpClient()),
  llm: new LLMAdapter(endpoints.llm, createHttpClient()),
  output: new OutputAdapter(endpoints.output, createHttpClient()),
};

/** T2：电脑操作桥接与 AgentLoop（工具端口每次按当前设置构造 DexKit 地址）。 */
const computerBridge = new ComputerBridge();

function currentComputerConfig() {
  return loadSettings().computer;
}

function dexkitPort(): DexKitComputerPort {
  return new DexKitComputerPort(currentComputerConfig().dexkitUrl, createHttpClient());
}

const computerModelPort: AgentModelPort = {
  plan(request) {
    const selectedModel = el.modelSelect.value || settings.model;
    const entry = knownModels.find((model) => model.id === selectedModel);
    const options = {
      sessionId: sessions.current() ?? "",
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(currentPromptProfile ? { promptProfile: currentPromptProfile } : {}),
    };
    // T6：明确不支持工具调用的模型改走 JSON 文本降级协议（不静默丢工具）。
    const port =
      entry?.supportsTools === false
        ? createLocalTextModelPort(adapters.llm, { ...options, visionSupported: false })
        : createLLMAgentModelPort(adapters.llm, options);
    return port.plan(request);
  },
};

/** 每次真实工具调用前后通知监督者暂停/恢复输入监听（自动化自身的鼠标键盘输入不算用户接手）。 */
async function withAutomation<T>(run: () => Promise<T>): Promise<T> {
  await computerBridge.automationBegin();
  try {
    return await run();
  } finally {
    await computerBridge.automationEnd();
  }
}

const computerPort: ComputerUsePort = {
  health: () => dexkitPort().health(),
  observe: (request) => withAutomation(() => dexkitPort().observe(request)),
  act: (request) => withAutomation(() => dexkitPort().act(request)),
  cancel: (taskId) => dexkitPort().cancel(taskId),
};

const computerAgent = new AgentLoop(
  { model: computerModelPort, computer: computerPort, approvals: computerBridge },
  {
    maxSteps: 30,
    // 开始前确认由 main.ts 的 sendComputerTask 先弹「我在电脑前」卡片，
    // 通过后先通知 Rust 启动任务（拿到监督者任务 ID），再进入工具循环。
    requirePresenceConfirmation: false,
    requireScreenShareApproval: true,
  },
);

let lastSnapshot: TurnSnapshot | null = null;
let pendingText = "";
let rafHandle = 0;
/** 仅在 final 带来新的 actions 数组时触发一次，避免每帧重复发动作。 */
let lastActionsRef: TurnSnapshot["actions"] | null = null;
let currentBubble: HTMLElement | null = null;
let busy = false;
/** 当前选中的提示词配置 ID（空字符串 = 用模型层默认） */
let currentPromptProfile = settings.promptProfile ?? "";
/** 当前语音输出设备 ID（空字符串 = 系统默认输出） */
let currentOutputDevice = settings.outputDevice ?? "";
/** 当前语音音量 0..1 */
let currentVolume = settings.audioVolume ?? 1;
/** 模型清单缓存（供发图前能力检查） */
let knownModels: ModelEntry[] = [];
let modelsLoading = false;
/** 上一次探测到的模型层健康状态；用于恢复后自动重拉模型清单。 */
let lastLlmHealthy: boolean | null = null;

/**
 * 当前模型层**实际存在**的提示词配置 ID 集合（D-03）。
 *
 * 为什么需要它：本地存的是上一次运行时的 profile id，模型层的配置可能已经变过
 * （换版本、删了 profile、连了另一台模型层）。提交时若带上一个不存在的 id，
 * 上游会整轮 404，用户表现为"突然发不出消息"。
 */

/**
 * 会话 ID（D-01）。
 *
 * 为什么必须由组装层自己持有：输入层收了 `session_id` 但不回传，
 * 模型层收不到就静默新建会话——整条链路没有任何一处能保证"同一会话"。
 * 所以本地持久化一份，每次提交都带上。
 *
 * 必须是 UUID：**模型层**的 `InboundEvent.session_id` 是 `uuid.UUID` 类型，
 * 传非 UUID 会直接判 422（整轮失败）。
 * 输入层（`str | None`）与语音层（`str`，默认空串、最长 128）都不限格式，
 * 但为了让一个 ID 三层通用，这里统一生成 UUID。
 */
const sessions = new LocalSessionStore();
const history = new LocalHistoryStore();

const orchestrator = new Orchestrator(
  adapters,
  {
    onSnapshot: (snapshot) => {
      lastSnapshot = snapshot;
      scheduleRender(snapshot);
    },
  },
  { sessions, computer: computerAgent },
);

const turns = new TurnRunner(orchestrator, history);

/* ------------------------------------------------------------------ */
/* 电脑操作：授权卡渲染（T2）                                           */
/* ------------------------------------------------------------------ */

let activeApprovalCard: BridgeApprovalCard | null = null;

function clearApprovalCard(): void {
  activeApprovalCard = null;
  el.approvalCard.hidden = true;
  el.approvalCard.replaceChildren();
}

function approvalButtonLabel(card: BridgeApprovalCard, button: string): string {
  if (button === "deny") return card.kind === "start_task" ? "暂不开始" : "拒绝";
  if (button === "allow_for_task") {
    return card.rememberAppMinutes > 0
      ? `本任务允许（记住 ${card.rememberAppMinutes} 分钟）`
      : "本任务允许";
  }
  if (button === "acknowledge") return "知道了";
  if (card.requiresRiskAck) return "我了解风险，仅此一次";
  if (card.kind === "start_task") return "我在电脑前，开始任务";
  if (card.kind === "screen_share") return "允许看屏幕";
  return "仅此一次";
}

function renderApprovalCard(card: BridgeApprovalCard): void {
  activeApprovalCard = card;
  el.approvalCard.hidden = false;
  el.approvalCard.dataset.level = card.riskLevel;
  el.approvalCard.dataset.kind = card.kind;
  el.approvalCard.replaceChildren();

  const title = document.createElement("div");
  title.className = "approval-card__title";
  title.textContent = card.hardDeny
    ? "L3 高危 · 该操作已被安全策略禁止"
    : `${card.levelLabel} · ${card.categoryLabel}`;
  el.approvalCard.appendChild(title);

  const summary = document.createElement("div");
  summary.className = "approval-card__summary";
  summary.textContent = card.summary;
  el.approvalCard.appendChild(summary);

  const meta = document.createElement("div");
  meta.className = "approval-card__meta";
  const lines: string[] = [];
  if (card.tool && card.kind !== "start_task") lines.push(`工具：${card.tool}`);
  if (card.target) lines.push(`目标：${card.target}`);
  lines.push(`可撤销：${card.reversible ? "是" : "否"}`);
  meta.textContent = lines.join("  ·  ");
  el.approvalCard.appendChild(meta);

  let riskCheckbox: HTMLInputElement | null = null;
  if (card.requiresRiskAck) {
    const label = document.createElement("label");
    label.className = "approval-card__ack";
    riskCheckbox = document.createElement("input");
    riskCheckbox.type = "checkbox";
    const text = document.createElement("span");
    text.textContent = "我了解风险（仅此一次，不可本任务允许）";
    label.appendChild(riskCheckbox);
    label.appendChild(text);
    el.approvalCard.appendChild(label);
  }

  const errorLine = document.createElement("div");
  errorLine.className = "approval-card__error";
  el.approvalCard.appendChild(errorLine);

  const actions = document.createElement("div");
  actions.className = "approval-card__actions";
  const buttons: string[] = card.hardDeny
    ? ["acknowledge"]
    : card.buttons.length > 0
      ? card.buttons
      : ["deny", "once"];

  for (const button of buttons) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `approval-card__btn approval-card__btn--${button}`;
    btn.textContent = approvalButtonLabel(card, button);
    btn.dataset.action = button;
    if (button === "once" && card.requiresRiskAck && riskCheckbox) {
      btn.disabled = !riskCheckbox.checked;
      riskCheckbox.addEventListener("change", () => {
        btn.disabled = !riskCheckbox!.checked;
      });
    }
    btn.addEventListener("click", () => {
      if (card.requiresRiskAck && button === "once" && !riskCheckbox?.checked) {
        errorLine.textContent = "请先勾选「我了解风险」";
        return;
      }
      const decision: ApprovalDecision =
        button === "deny" || button === "acknowledge"
          ? {
              approved: false,
              decision: "deny",
              riskLevel: card.riskLevel,
              riskCategory: card.riskCategory,
              reason: button === "acknowledge" ? "hard_deny_acknowledged" : "user_denied",
            }
          : button === "allow_for_task"
            ? {
                approved: true,
                decision: "allow_for_task",
                rememberForTask: true,
                riskLevel: card.riskLevel,
                riskCategory: card.riskCategory,
              }
            : {
                approved: true,
                decision: "once",
                acknowledgedRisk: card.requiresRiskAck,
                riskLevel: card.riskLevel,
                riskCategory: card.riskCategory,
              };
      for (const node of actions.querySelectorAll<HTMLButtonElement>("button")) {
        node.disabled = true;
      }
      void computerBridge
        .resolveApproval(card.id, decision)
        .then(() => clearApprovalCard())
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          errorLine.textContent = `提交失败：${message}`;
          for (const node of actions.querySelectorAll<HTMLButtonElement>("button")) {
            node.disabled = false;
          }
        });
    });
    actions.appendChild(btn);
  }
  el.approvalCard.appendChild(actions);
}

computerBridge.onApprovalRequest((card) => renderApprovalCard(card));
computerBridge.onAborted((info) => {
  clearApprovalCard();
  // 监督者急停/接管/看门狗中止后，工具循环也必须立即停止，不能再继续触发动作。
  void computerAgent.cancel("supervisor_abort");
  el.notice.hidden = false;
  el.notice.dataset.tone = "warn";
  el.notice.textContent = info.message || "任务已中止";
});

/* ------------------------------------------------------------------ */
/* 历史记录（宿主侧，仅文本）                                          */
/* ------------------------------------------------------------------ */

function appendRestoredAssistant(message: {
  text: string;
  hadAudio?: boolean;
}): void {
  el.emptyHint.hidden = true;
  const bubble = document.createElement("div");
  bubble.className = "bubble bubble--assistant";
  const body = document.createElement("div");
  body.className = "bubble__body";
  body.textContent = message.text;
  bubble.appendChild(body);
  if (message.hadAudio) {
    const footer = document.createElement("div");
    footer.className = "bubble__footer bubble__footer--muted";
    footer.textContent = "音频未保留，仅文本";
    bubble.appendChild(footer);
  }
  el.stream.appendChild(bubble);
}

function restoreHistory(): void {
  const messages = history.load(orchestrator.currentSessionId());
  for (const message of messages) {
    if (message.role === "user") {
      appendUserBubble(message.text, message.modality ?? "text");
    } else {
      appendRestoredAssistant(message);
    }
  }
  if (messages.length > 0) el.emptyHint.hidden = true;
}

/* ------------------------------------------------------------------ */
/* 渲染：合并到单帧                                                    */
/* ------------------------------------------------------------------ */

function scheduleRender(snapshot: TurnSnapshot): void {
  pendingText = snapshot.text;
  if (rafHandle) return;
  rafHandle = requestAnimationFrame(() => {
    rafHandle = 0;
    render(lastSnapshot!, pendingText);
  });
}

function render(snapshot: TurnSnapshot, text: string): void {
  const avatarState = toAvatarState(snapshot.state);
  avatarBus?.send({ type: "state", state: avatarState, at: Date.now() });
  avatarBus?.send({
    type: "emotion",
    emotion: snapshot.emotion,
    intensity: snapshot.intensity ?? 1,
    at: Date.now(),
  });
  // 动作派发只看 actions 引用是否变化，不能绑定 state：
  // final 与 notifyTextSettled 可能在同一帧合并，绑定 talking 会把动作丢掉。
  const actions = snapshot.actions;
  if (actions !== lastActionsRef) {
    lastActionsRef = actions;
    if (actions.length > 0 || snapshot.state === "talking") {
      avatarDebug.finals += 1;
      if (actions.length > 0) avatarDebug.finalsWithActions += 1;
    }
    for (const action of actions) {
      const mapped = adapterCaps?.actions.includes(action.id) ?? false;
      avatarDebug.actionsReceived += 1;
      if (mapped) avatarDebug.mapped += 1;
      else avatarDebug.unmapped += 1;
      avatarDebug.recent.unshift({ id: action.id, mapped });
      avatarDebug.recent = avatarDebug.recent.slice(0, 5);
      const sent =
        avatarBus?.send({
          type: "action",
          id: action.id,
          timing: action.at,
          intensity: action.intensity ?? 1,
          at: Date.now(),
        }) ?? false;
      if (sent) avatarDebug.actionsSent += 1;
    }
    if (actions.length > 0 || snapshot.state === "talking") writeAvatarDebug();
  }
  if (snapshot.prosody.length > 0) {
    avatarBus?.send({ type: "prosody", anchors: snapshot.prosody, at: Date.now() });
  }

  el.app.dataset.state = snapshot.state;
  renderBadge(snapshot);
  renderWelcomeHint(snapshot.health);
  renderThinkingHint(snapshot);
  renderStream(snapshot, text);
  renderNotice(snapshot);
  renderComputerBar(snapshot);
  renderControls(snapshot);
}

function renderBadge(snapshot: TurnSnapshot): void {
  const { health } = snapshot;
  if (!health.input && !health.llm) {
    showBadge("服务未连接", "error");
    return;
  }
  if (!health.input) {
    showBadge("输入服务未连接", "error");
    return;
  }
  if (!health.llm) {
    showBadge("模型服务未连接", "error");
    return;
  }
  if (!health.output) {
    showBadge("语音不可用", "warn");
    return;
  }
  hideBadge();
}

function showBadge(text: string, tone: "ok" | "warn" | "error"): void {
  el.badge.hidden = false;
  el.badge.dataset.tone = tone;
  el.badgeText.textContent = text;
}

function hideBadge(): void {
  el.badge.hidden = true;
}

/**
 * 降级欢迎态：无上游可用时，空态区改成可操作的排障指引。
 *
 * 任务书要求「总装壳可独立启动（无模块时进入降级欢迎态），不得白屏崩溃」。
 * 只显示一个徽标是不够的——用户面对一个发不出消息的输入框，
 * 会以为是自己操作错了。这里把「缺什么、怎么办」直接写在对话区。
 */
/**
 * 思考中提示。
 *
 * 为什么不塞进 renderWelcomeHint：那个函数只在完全没有内容时生效，
 * 而 thinking 是进行中状态，语义不同。
 * 只在没有已上屏文本时改写提示，避免覆盖用户已看到的回答。
 */
function renderThinkingHint(snapshot: TurnSnapshot): void {
  const thinking = snapshot.state === "thinking";
  el.emptyHint.dataset.thinking = thinking ? "true" : "false";
  if (!thinking || snapshot.text) return;
  el.emptyHint.textContent = "正在思考…";
}

function renderWelcomeHint(health: TurnSnapshot["health"]): void {
  const missing: string[] = [];
  if (!health.input) missing.push("输入层");
  if (!health.llm) missing.push("模型层");
  if (!health.output) missing.push("语音层");

  // 全部就绪：显示正常的开场白
  if (missing.length === 0) {
    el.emptyHint.textContent = "说点什么吧，我在。";
    el.emptyHint.dataset.degraded = "false";
    return;
  }

  // 语音层缺失不算致命：对话仍可用，只是没有声音
  const blocking = !health.input || !health.llm;
  const lines: string[] = [];
  lines.push(blocking ? "上游服务还没连接上。" : "文字对话可用，语音暂不可用。");
  lines.push("");
  lines.push(`未连接：${missing.join("、")}`);
  lines.push("");
  lines.push("请在对应仓库启动服务后重试：");
  if (!health.input) lines.push(`  · 输入层  ${endpoints.input}  dounai-input serve`);
  if (!health.llm) lines.push(`  · 模型层  ${endpoints.llm}  python -m omninexus`);
  if (!health.output) lines.push(`  · 语音层  ${endpoints.output}  python -m emotional_tts serve`);
  lines.push("");
  lines.push("模型没配好也会导致这里显示未连接，");
  lines.push("详见 docs/model-setup.md（如何设置模型）。");

  el.emptyHint.textContent = lines.join("\n");
  el.emptyHint.dataset.degraded = blocking ? "true" : "false";
}

function renderStream(snapshot: TurnSnapshot, text: string): void {
  if (!text) {
    // 历史/上一轮气泡已经存在时，不要因为本次快照 text 为空而重新露出空态提示
    el.emptyHint.hidden = el.stream.querySelector(".bubble") !== null;
    return;
  }
  el.emptyHint.hidden = true;

  if (!currentBubble) {
    currentBubble = document.createElement("div");
    currentBubble.className = "bubble bubble--assistant bubble--streaming";
    const body = document.createElement("div");
    body.className = "bubble__body";
    currentBubble.appendChild(body);
    el.stream.appendChild(currentBubble);
  }

  const body = currentBubble.firstElementChild as HTMLElement;
  // textContent 而非 innerHTML：上游文本一律按纯文本渲染，防 XSS
  if (body.textContent !== text) body.textContent = text;

  if (snapshot.state === "talking" && !snapshot.audioRef) {
    currentBubble.classList.add("bubble--streaming");
  } else {
    currentBubble.classList.remove("bubble--streaming");
  }

  if (snapshot.contentType === "code") currentBubble.classList.add("bubble--code");
  const audioUrl = audioUrlOf(snapshot);
  if (audioUrl) attachReplayButton(currentBubble, audioUrl);

  el.stream.scrollTop = el.stream.scrollHeight;
}

/**
 * 把重播按钮挂到某条回答的文本下方。
 *
 * 为什么不做成输入栏里的全局按钮：那样只能重播“最后一条”，
 * 用户想重听历史消息时没有入口。这里每个气泡各自持有自己的
 * audioUrl，点哪条就播哪条，互不影响。
 */
function attachReplayButton(bubble: HTMLElement | null, url: string): void {
  if (!bubble) return;

  let footer = bubble.querySelector<HTMLElement>(".bubble__footer");
  if (!footer) {
    footer = document.createElement("div");
    footer.className = "bubble__footer";
    bubble.appendChild(footer);
  }

  let button = footer.querySelector<HTMLButtonElement>(".bubble__replay");
  if (!button) {
    const created = document.createElement("button");
    created.type = "button";
    created.className = "bubble__replay";
    created.textContent = "🔊 重播";
    created.title = "重播这条语音";
    created.setAttribute("aria-label", "重播这条语音");
    created.addEventListener("click", () => {
      const target = created.dataset.audioUrl;
      if (target) playReplayAudio(target, created);
    });
    footer.appendChild(created);
    button = created;
  }

  button.dataset.audioUrl = url;
  button.hidden = false;
}

/** 重播指定消息的语音：同一消息重复点击时从头播放。 */
function playReplayAudio(url: string, button?: HTMLButtonElement): void {
  void button;
  void playAudio(url);
}

/**
 * 渲染三层连接状态。
 *
 * 只显示"哪层通、哪层不通"以及去哪里配置——**不展示也不收集任何密钥**。
 * 密钥由启动器的「厂商」页写入，启动模块时以环境变量注入上游，
 * 悬浮窗这一侧根本拿不到密钥（见 launcher 的 vendor_keys 设计）。
 */
function renderNotice(snapshot: TurnSnapshot): void {
  if (!snapshot.notice) {
    el.notice.hidden = true;
    el.notice.textContent = "";
    return;
  }
  el.notice.hidden = false;
  el.notice.textContent = formatNotice(snapshot.notice);
  el.notice.dataset.tone = snapshot.state === "degraded" ? "error" : "warn";
}

/** 电脑操作进行中的旁白/等待条（不显示屏幕正文）。 */
function renderComputerBar(snapshot: TurnSnapshot): void {
  const computerState =
    snapshot.state === "working" ||
    snapshot.state === "awaiting" ||
    (snapshot.state === "thinking" && Boolean(snapshot.narration));
  if (!computerState) {
    el.computerBar.hidden = true;
    el.computerBar.textContent = "";
    return;
  }
  const fallback = snapshot.state === "awaiting" ? "这一步需要你点允许" : "我正在操作电脑…";
  el.computerBar.hidden = false;
  el.computerBar.dataset.mode = snapshot.state === "awaiting" ? "awaiting" : "working";
  el.computerBar.textContent = snapshot.narration || fallback;
}

function renderControls(snapshot: TurnSnapshot): void {
  const canSend = snapshot.health.input && snapshot.health.llm && !busy;
  el.input.disabled = !canSend;
  el.send.disabled = !canSend;
  el.input.placeholder = !snapshot.health.input
    ? "输入服务未连接"
    : !snapshot.health.llm
      ? "模型服务未连接"
      : "输入消息…";
}

function toAvatarState(state: TurnSnapshot["state"]): AvatarState {
  switch (state) {
    case "wakeup":
      return "wakeup";
    case "talking":
      return "talking";
    case "emotion":
      return "emotion";
    case "degraded":
      return "degraded";
    case "thinking":
      return "thinking";
    case "working":
      return "working";
    case "awaiting":
      return "awaiting";
    default:
      return "default";
  }
}

/* ------------------------------------------------------------------ */
/* 形象层                                                              */
/* ------------------------------------------------------------------ */

let avatar = createAvatar(settings.avatarRenderer || DEFAULT_AVATAR_ID);
if (!avatar) avatar = createAvatar(DEFAULT_AVATAR_ID);
let avatarBus: AvatarBus | null = null;

interface AvatarDebugStats {
  finals: number;
  finalsWithActions: number;
  actionsReceived: number;
  actionsSent: number;
  mapped: number;
  unmapped: number;
  capabilities: {
    emotions: number;
    actions: number;
    audioPlayback: string | null;
  };
  recent: Array<{ id: string; mapped: boolean }>;
}

const avatarDebug: AvatarDebugStats = {
  finals: 0,
  finalsWithActions: 0,
  actionsReceived: 0,
  actionsSent: 0,
  mapped: 0,
  unmapped: 0,
  capabilities: { emotions: 0, actions: 0, audioPlayback: null },
  recent: [],
};

function writeAvatarDebug(): void {
  try {
    localStorage.setItem("dounai.avatar.debug", JSON.stringify(avatarDebug));
  } catch {
    // 调试统计失败不影响形象/聊天。
  }
}

const avatarCtx = {
  getState: () => toAvatarState(lastSnapshot?.state ?? "default"),
  pulse: (kind: "wakeup" | "ack") => {
    avatar?.setState(kind === "wakeup" ? "wakeup" : "talking");
  },
  reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
};

if (avatar) {
  avatar.setTheme({
    accent: settings.theme.accent,
    surface: settings.theme.surface,
    dark: window.matchMedia("(prefers-color-scheme: dark)").matches,
  });
  queueMicrotask(() => void connectAvatar());
}

let avatarConnecting = false;
let avatarRetryAt = 0;
let avatarRetryDelay = 5_000;

function setAvatarStatus(text: string, tone: "" | "ok" | "warn" | "error" = ""): void {
  el.avatarStatus.textContent = text;
  el.avatarStatus.dataset.tone = tone;
}

let adapterCaps: AvatarCapabilities | null = null;

function activeDescriptor() {
  return getAvatarDriver(settings.avatarDriver);
}

function updateAvatarUi(): void {
  const descriptor = activeDescriptor();
  const external = Boolean(descriptor?.external);
  const active = avatarBus?.currentOutput();
  el.avatarHost.classList.toggle("avatar-host--external", external && Boolean(active));
  if (!external) {
    setAvatarStatus("");
    return;
  }
  if (active && descriptor && active.meta.id === descriptor.id) {
    setAvatarStatus(`${descriptor.label} 已连接`, "ok");
  } else {
    setAvatarStatus(`${descriptor?.label ?? "形象"} 未连接，已回退内置 Logo`, "warn");
  }
}

async function connectAvatar(): Promise<void> {
  if (!avatar || avatarConnecting) return;
  avatarConnecting = true;
  try {
    await avatarBus?.disconnect();
    adapterCaps = null;

    const descriptor = activeDescriptor();
    const raw: unknown = settings.driverConfigs[settings.avatarDriver] ?? {};
    let prepared: unknown = raw;
    if (descriptor?.prepare) {
      try {
        prepared = await descriptor.prepare(raw);
      } catch {
        // 动态发现失败仍使用当前配置；连接失败会回退 Logo。
        prepared = raw;
      }
    }

    const dom = new DomAvatarOutput(avatar, el.avatarHost, avatarCtx);
    const driver = descriptor?.create() ?? null;
    const outputs = driver ? [driver, dom] : [dom];
    avatarBus = new AvatarBus(outputs);
    const connection = await avatarBus.connect({
      driverId: settings.avatarDriver,
      config: prepared,
    });
    adapterCaps = connection?.capabilities ?? null;
    avatarDebug.capabilities = {
      emotions: adapterCaps?.emotions.length ?? 0,
      actions: adapterCaps?.actions.length ?? 0,
      audioPlayback: adapterCaps?.audioPlayback ?? null,
    };
    writeAvatarDebug();
    updateAvatarUi();
    if (lastSnapshot) render(lastSnapshot, lastSnapshot.text);
    if (!connection) setAvatarStatus("形象驱动不可用", "error");
    avatarRetryAt = 0;
    avatarRetryDelay = 5_000;
  } finally {
    avatarConnecting = false;
  }
}

/* ------------------------------------------------------------------ */
/* 音频：以 currentTime 为唯一时钟                                      */
/* ------------------------------------------------------------------ */

let levelRaf = 0;
const voiceEnvelope = createAudioEnvelope(el.voice);

/**
 * 口型是**预留表现层**，当前不参与声音链路。
 *
 * 历史缺陷：为了用真实音频分析驱动口型，这里曾用
 * `createMediaElementSource(el.voice)` 把 <audio> 接进 Web Audio；
 * 一旦 AudioContext 处于 suspended，音频会被整条图截走，表现为
 * “元素在播放但扬声器无声”。按降级原则，声音输出优先于口型：
 * 这里不再接管 <audio>，只用轻量合成电平维持说话动效。
 * 未来接入真实口型时，必须使用不改变播放通路的方案（如
 * captureStream / 独立分析源），不得再次改写 <audio> 的输出。
 */
function startSpeakingLoop(): void {
  if (levelRaf) return;
  // 重播/恢复时 audioTime 会回到 0，先清掉旧时钟。
  avatarBus?.resetSpeechClock();
  void voiceEnvelope?.resume();
  const started = performance.now();
  const tick = (): void => {
    const t = (performance.now() - started) / 1000;
    const level = voiceEnvelope
      ? voiceEnvelope.level()
      : 0.18 + 0.18 * (0.5 + 0.5 * Math.sin(t * 14));
    avatarBus?.send({
      type: "speech",
      level,
      audioTime: Number.isFinite(el.voice.currentTime) ? el.voice.currentTime : 0,
    });
    levelRaf = requestAnimationFrame(tick);
  };
  levelRaf = requestAnimationFrame(tick);
}

function stopSpeakingLoop(): void {
  if (levelRaf) cancelAnimationFrame(levelRaf);
  levelRaf = 0;
  avatarBus?.send({
    type: "speech",
    level: 0,
    audioTime: Number.isFinite(el.voice.currentTime) ? el.voice.currentTime : 0,
  });
  avatarBus?.resetSpeechClock();
}

el.voice.addEventListener("ended", () => {
  stopSpeakingLoop();
  orchestrator.notifyAudioEnded();
});

el.voice.addEventListener("error", () => {
  stopSpeakingLoop();
  // 音频失败不应打断对话：直接回到默认态，文本已可见
  orchestrator.notifyTextSettled();
});

let lveSpeechTimer: number | null = null;
/** 每次播放请求的序号；新回合/停止会让旧请求在 await 后失效。 */
let audioRequestId = 0;

function stopLveSpeech(): void {
  audioRequestId += 1;
  if (lveSpeechTimer !== null) {
    window.clearTimeout(lveSpeechTimer);
    lveSpeechTimer = null;
  }
  const output = avatarBus?.currentOutput();
  if (output?.stopSpeech) void output.stopSpeech();
}

/** 读取音频时长；失败返回 null（调用方回退 Dounai 播放）。 */
function loadAudioDuration(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const audio = new Audio();
    let settled = false;
    const finish = (value: number | null): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      audio.removeAttribute("src");
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), 3_000);
    audio.preload = "metadata";
    audio.addEventListener("loadedmetadata", () => {
      const ms = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration * 1000 : null;
      finish(ms);
    });
    audio.addEventListener("error", () => finish(null));
    audio.src = url;
  });
}

async function playAudio(url: string): Promise<void> {
  // 先停掉上一段（本地或 LVE），并让仍在 spool/取时长的旧调用失效。
  stopLveSpeech();
  el.voice.pause();
  stopSpeakingLoop();
  const requestId = ++audioRequestId;
  const output = avatarBus?.currentOutput();
  const route = chooseAudioRoute(adapterCaps, output ?? null);

  if (route === "adapter" && output?.playSpeech) {
    try {
      const [spooled, durationMs] = await Promise.all([
        spoolTtsAudio(url),
        loadAudioDuration(url),
      ]);
      if (requestId !== audioRequestId) return;
      if (durationMs === null) throw new Error("无法读取音频时长");
      const sent = await output.playSpeech({
        path: spooled.path,
        durationMs,
        volume: currentVolume,
      });
      if (requestId !== audioRequestId) {
        void output.stopSpeech?.();
        return;
      }
      if (!sent) throw new Error("LVE 未接受 PlaySound");
      // LVE 模式绝不能同时让本地 <audio> 出声。
      el.voice.pause();
      el.voice.removeAttribute("src");
      stopSpeakingLoop();
      lveSpeechTimer = window.setTimeout(() => {
        lveSpeechTimer = null;
        orchestrator.notifyAudioEnded();
      }, Math.max(0, durationMs) + 150);
      return;
    } catch {
      if (requestId !== audioRequestId) return;
      stopLveSpeech();
      showBadge("LVE 播放失败，已回退本机播放", "warn");
      window.setTimeout(() => hideBadge(), 4_000);
    }
  }

  // 声音直连扬声器；不再经过 Web Audio，避免 suspended 上下文截走音频。
  if (el.voice.src !== url) {
    el.voice.src = url;
  } else {
    try {
      el.voice.currentTime = 0;
    } catch {
      // 元数据还没加载好时设置 currentTime 会抛错；此时本来就是从头播
    }
  }
  const playPromise = el.voice.play();
  if (playPromise) {
    playPromise
      .then(() => startSpeakingLoop())
      .catch(() => {
        // 自动播放被浏览器策略拦截：该消息下方已经有可见的重播按钮，
        // 用户点一次即可继续播放；这里只把状态收敛回文本已就绪。
        stopSpeakingLoop();
        orchestrator.notifyTextSettled();
      });
  }
}

let lastAudioUrl: string | null = null;
function syncAudio(snapshot: TurnSnapshot): void {
  const url = audioUrlOf(snapshot);
  // 重播按钮绑定到本回合自己的气泡上，历史消息各自保留入口
  if (url) attachReplayButton(currentBubble, url);
  if (url === lastAudioUrl) return;
  lastAudioUrl = url;
  if (url) {
    void playAudio(url);
  } else {
    stopLveSpeech();
    el.voice.pause();
    el.voice.removeAttribute("src");
    stopSpeakingLoop();
  }
}

// 首次用户手势时播放一段静音，给 WebView2 一个“已交互”信号；
// 之后异步返回的合成语音更容易被允许自动播放。失败也不影响业务。
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAABErAAABAAgAZGF0YQAAAAA=";
let audioUnlocked = false;
document.addEventListener(
  "pointerdown",
  () => {
    if (audioUnlocked) return;
    audioUnlocked = true;
    const silent = new Audio(SILENT_WAV);
    silent.volume = 0;
    void silent.play().catch(() => undefined);
  },
  { once: true },
);

/* ------------------------------------------------------------------ */
/* 音频设置（由设置窗口通过事件下发）                                  */
/* ------------------------------------------------------------------ */

type SinkCapableAudio = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

async function applyAudioSettings(payload: unknown): Promise<void> {
  const data =
    payload && typeof payload === "object"
      ? (payload as { deviceId?: unknown; volume?: unknown })
      : {};

  if (typeof data.deviceId === "string") {
    currentOutputDevice = data.deviceId;
    settings.outputDevice = data.deviceId;
    const audio = el.voice as SinkCapableAudio;
    if (audio.setSinkId) {
      try {
        await audio.setSinkId(currentOutputDevice || "");
        showBadge(currentOutputDevice ? "语音输出已切换" : "语音输出：系统默认", "ok");
      } catch {
        showBadge("无法切换语音输出设备", "error");
      }
    }
  }

  if (typeof data.volume === "number") {
    currentVolume = clampVolume(data.volume);
    settings.audioVolume = currentVolume;
    el.voice.volume = currentVolume;
  }

  saveSettings(settings);
}

/** 启动时恢复上次保存的音量与输出设备，不弹提示。 */
function restoreAudioSettings(): void {
  currentVolume = clampVolume(settings.audioVolume ?? 1);
  el.voice.volume = currentVolume;
  const audio = el.voice as SinkCapableAudio;
  if (currentOutputDevice && audio.setSinkId) {
    void audio.setSinkId(currentOutputDevice).catch(() => undefined);
  }
}

listenAppEvent("dounai://avatar-settings", () => {
  Object.assign(settings, loadSettings());
  void connectAvatar();
});

setInterval(async () => {
  const descriptor = activeDescriptor();
  if (document.hidden || !descriptor?.external || !avatarBus || avatarConnecting) {
    return;
  }
  if (Date.now() < avatarRetryAt) return;
  const health = await avatarBus.health();
  if (avatarBus.currentOutput()?.meta.id === descriptor.id && health.ok) return;

  await connectAvatar();
  if (avatarBus?.currentOutput()?.meta.id !== descriptor.id) {
    avatarRetryAt = Date.now() + avatarRetryDelay;
    avatarRetryDelay = Math.min(avatarRetryDelay * 2, 60_000);
    updateAvatarUi();
  }
}, 5_000);

listenAppEvent("dounai://audio-settings", (payload) => {
  void applyAudioSettings(payload);
});

/* ------------------------------------------------------------------ */
/* 交互                                                                */
/* ------------------------------------------------------------------ */

function openPanel(): void {
  el.panel.hidden = false;
  el.input.focus();
  // 主进程需要知道面板已展开：窗口高度从「只留形象」切到完整面板，
  // 否则输入框会被裁到窗口外（历史缺陷：该命令写了但从未调用）。
  void notifyPanelVisibility(true);
  // 展开时刷新一次三层连接状态：
  // 状态条是上一次 probe 的结果，长时间收起后会过期（上游可能已被停掉）。
  // probe() 内部会 patch 快照并触发重渲染，无需在此手动 render。
  void orchestrator.probe();
  // 启动竞态可能让首轮清单请求失败；展开面板时补一次。
  void loadModels();
  // 模型层可能在使用期间新建/删除人格配置：每次展开都刷新下拉，
  // 否则悬浮窗永远看不到新人格。
  void loadPromptProfiles();
}

/**
 * 收起面板（D-04）。
 *
 * 只收起窗口，**不清对话**：用户"收起来再展开"应该还能看见刚才的对话。
 * 清空语义由「新对话」按钮承担——那才是一次明确的上下文重置。
 */
function closePanel(): void {
  el.panel.hidden = true;
  currentBubble = null;
  // 收起到只留形象的高度；主进程负责实际 set_size。
  void notifyPanelVisibility(false);
}

/** 新对话：重置上下文并换一个会话 ID（D-04 + D-01）。 */
function startNewSession(): void {
  currentBubble = null;
  clearPendingImage();
  el.stream.replaceChildren(el.emptyHint);
  // core 负责重置回合状态并更换、持久化会话 ID
  history.clear(orchestrator.currentSessionId());
  orchestrator.newSession();
  // 旧音频不能跟着新会话继续播
  lastAudioUrl = null;
  stopLveSpeech();
  el.voice.pause();
  el.voice.removeAttribute("src");
  stopSpeakingLoop();
  renderControls(lastSnapshot ?? idleSnapshot());
}

/**
 * 形象层点击 vs 拖动。
 *
 * 为什么不用 `click`：Tauri 的拖动区在 mousedown 时就会调用
 * `stopImmediatePropagation()` 启动系统拖拽，后续 click 事件被吞掉，
 * 于是「点 logo 展开面板」会失效。
 *
 * 这里改用 pointerdown/pointerup 自行判定：
 *  - 按下与抬起之间位移小于 5px 且耗时短于 400ms → 视为点击；
 *  - 否则视为拖动，不触发面板切换。
 */
let pointerStart: { x: number; y: number; t: number } | null = null;

el.avatarHost.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  pointerStart = { x: event.clientX, y: event.clientY, t: Date.now() };
});

el.avatarHost.addEventListener("pointerup", (event) => {
  if (event.button !== 0 || !pointerStart) return;
  const dx = Math.abs(event.clientX - pointerStart.x);
  const dy = Math.abs(event.clientY - pointerStart.y);
  const elapsed = Date.now() - pointerStart.t;
  pointerStart = null;

  // 位移或时长超阈值 → 是拖动，不是点击
  if (dx > 5 || dy > 5 || elapsed > 400) return;

  if (el.panel.hidden) openPanel();
  else closePanel();
});

el.modelSelect.addEventListener("change", () => {
  const model = el.modelSelect.value;
  settings.model = model;
  saveSettings(settings);
  updateModelHint();
});

el.close.addEventListener("click", closePanel);
el.btnNewSession.addEventListener("click", () => {
  if (!confirm("开始新对话？\n\n当前对话会从界面上清空，助手也会忘记之前的上下文。")) return;
  startNewSession();
});

/* 图像入口：点击 → 选文件 → 先放入待发送区，补完文字再一起发送 */
el.btnImage.addEventListener("click", () => el.filePicker.click());
el.filePicker.addEventListener("change", () => {
  const file = el.filePicker.files?.[0];
  el.filePicker.value = "";
  if (file) stageImage(file);
});
el.btnAttachmentRemove.addEventListener("click", () => clearPendingImage());

let pendingImage: File | null = null;
let pendingImageUrl: string | null = null;

/**
 * 暂存待发送图片。
 *
 * 历史问题：选完文件立刻上传，用户来不及补一句“这张图里是什么”；
 * 图片和文字还会被拆成两轮。现在先显示预览，点发送时才真正提交。
 */
function stageImage(file: File): void {
  if (!file.type.startsWith("image/")) {
    showLocalError(new Error("只支持 PNG / JPEG / WebP / GIF 图片。"), "无法添加图片");
    return;
  }
  clearPendingImage();
  pendingImage = file;
  pendingImageUrl = URL.createObjectURL(file);
  el.attachmentPreview.src = pendingImageUrl;
  el.attachmentName.textContent = file.name || "粘贴的图片";
  el.attachment.hidden = false;
  el.input.focus();
  el.stream.scrollTop = el.stream.scrollHeight;
}

/** 清掉待发送图片，并释放预览用的 object URL。 */
function clearPendingImage(): void {
  if (pendingImageUrl) URL.revokeObjectURL(pendingImageUrl);
  pendingImage = null;
  pendingImageUrl = null;
  el.attachmentPreview.removeAttribute("src");
  el.attachmentName.textContent = "";
  el.attachment.hidden = true;
}

/* 语音入口：点击开始录音，再点结束并上传 */
el.btnVoice.addEventListener("click", () => void toggleRecording());

/* 电脑操作入口：只预填显式前缀，不自动提交、不做关键词识别 */
el.btnComputer.addEventListener("click", () => {
  if (!el.input.value.trim()) el.input.value = "操作电脑：";
  el.input.focus();
});

/* 提示词切换：直接作用于下一轮（模型层支持每轮覆盖） */
el.promptSelect.addEventListener("change", () => {
  currentPromptProfile = el.promptSelect.value;
  saveSettings({ ...settings, promptProfile: currentPromptProfile });
});

/** 拉取提示词配置列表；失败时静默保留「默认」一项，不影响对话。 */
async function loadPromptProfiles(): Promise<void> {
  const profiles = await orchestrator.refreshPromptProfiles();
  if (profiles.length === 0) {
    el.promptSelect.replaceChildren(new Option("默认人格", ""));
    el.promptSelect.disabled = true;
    el.promptSelect.title = "模型层未提供提示词配置";
    return;
  }
  el.promptSelect.replaceChildren();
  // 空值 = 不覆盖，跟随模型层自己的默认人格。这样模型层换了默认
  // 配置后，悬浮窗不会强行发一个过期的 profile id 把它盖回去。
  el.promptSelect.appendChild(new Option("跟随模型层默认", ""));
  for (const profile of profiles) {
    el.promptSelect.appendChild(
      new Option(profile.name || profile.id, profile.id),
    );
  }
  el.promptSelect.disabled = false;
  // 保存的配置已不存在：回到「跟随模型层默认」，而不是悄悄选第一个
  if (
    currentPromptProfile &&
    !profiles.some((profile) => profile.id === currentPromptProfile)
  ) {
    currentPromptProfile = "";
  }
  el.promptSelect.value = currentPromptProfile;
}

/**
 * 解析本轮真正要用的提示词配置（D-03）。
 *
 * 三条规则：
 * 1. 没选（空串）→ 不传，用模型层默认；
 * 2. 选的值不在已知集合里 → **不传**并清空本地记录，同时提示用户；
 * 3. 还没拿到集合（首屏早于 profile 加载）→ 保守传入，由上游判定。
 *
 * 宁可这轮用默认人格，也不要让整轮 404 失败。
 */
function resolvePromptProfile(): string | undefined {
  const decision = orchestrator.resolvePromptProfile(currentPromptProfile);
  if (decision.stale) {
    currentPromptProfile = "";
    saveSettings({ ...settings, promptProfile: "" });
    el.promptSelect.value = "";
    el.notice.hidden = false;
    el.notice.textContent = decision.notice
      ? formatNotice(decision.notice)
      : "提示词配置已不存在，本轮改用默认人格。";
    el.notice.dataset.tone = "warn";
    return undefined;
  }
  return decision.profile;
}

/**
 * 语义动作白名单 = 规范集 ∩ 当前适配器能力。
 * 未连接/未校准时不发白名单，模型层仍可做情绪精修但不会生成动作。
 */
function resolveAvatarActions(): string[] | undefined {
  if (!adapterCaps) return undefined;
  const ids = allowedActions(adapterCaps);
  return ids.length > 0 ? ids : undefined;
}

/** 当前选中的模型是否支持看图（纯规则在 core，UI 只提供当前选择）。 */
function currentModelSupportsImage(): boolean {
  return modelSupportsImage(knownModels, el.modelSelect.value || settings.model || "");
}

/** 读取模型清单并渲染下拉。 */
async function loadModels(): Promise<void> {
  if (modelsLoading) return;
  modelsLoading = true;
  try {
    knownModels = await orchestrator.listModels();
  } catch {
    // 模型层不可用：保留默认项，不阻断对话
    knownModels = [];
    el.modelSelect.replaceChildren();
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "模型清单未加载";
    el.modelSelect.appendChild(opt);
    el.modelSelect.disabled = true;
    el.modelHint.textContent = "模型清单未加载，重新展开面板可重试";
    modelsLoading = false;
    return;
  }

  el.modelSelect.disabled = false;
  el.modelSelect.replaceChildren();

  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = "自动选择模型";
  el.modelSelect.appendChild(auto);

  for (const m of knownModels) {
    const opt = document.createElement("option");
    opt.value = m.id;
    // 标注可用性与视觉能力，用户一眼能看出能不能发图
    const marks: string[] = [];
    if (!m.available) marks.push("不可用");
    if (m.inputModalities.includes("image")) marks.push("可看图");
    if (m.providerKind === "custom") marks.push("自定义");
    opt.textContent = `${m.label}${marks.length ? "（" + marks.join("、") + "）" : ""}`;
    opt.disabled = !m.available;
    if (m.id === settings.model) opt.selected = true;
    el.modelSelect.appendChild(opt);
  }

  updateModelHint();
  modelsLoading = false;
}

function updateModelHint(): void {
  const selected = el.modelSelect.value;
  const entry = knownModels.find((m) => m.id === selected);
  if (!entry) {
    el.modelHint.textContent = selected ? `模型：${selected}` : "自动选择模型";
    return;
  }
  const vision = entry.inputModalities.includes("image") ? "可看图" : "不支持图片";
  const toolHint =
    entry.supportsTools === false ? ` · ${LOCAL_TEXT_MODEL_HINT}` : "";
  el.modelHint.textContent = `${entry.providerName || "?"} · ${vision}${toolHint}`;
}

el.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = el.input.value.trim();
  // 有暂存图片时，文字作为图片的补充说明一起发出；没有图片才走纯文字
  if (pendingImage) void sendImage(pendingImage, text);
  else void send(text);
});

async function send(raw: string): Promise<void> {
  const text = raw.trim();
  if (!text || busy) return;

  const computerGoal = parseComputerCommand(text);
  if (computerGoal !== null) {
    if (!computerGoal) {
      showLocalError(new Error("请在「操作电脑：」后写出任务目标"));
      return;
    }
    await sendComputerTask(computerGoal, text);
    return;
  }

  stopLveSpeech();
  busy = true;
  el.input.value = "";
  renderControls(lastSnapshot ?? idleSnapshot());
  appendUserBubble(text, "text");
  currentBubble = null;

  try {
    const snapshot = await turns.run({
      payload: { kind: "text", text },
      userText: text,
      modality: "text",
      options: {
        promptProfile: resolvePromptProfile(),
        model: el.modelSelect.value || undefined,
        avatarActions: resolveAvatarActions(),
      },
    });
    syncAudio(snapshot);
    if (!snapshot.audioRef) orchestrator.notifyTextSettled();
  } finally {
    busy = false;
    if (lastSnapshot) renderControls(lastSnapshot);
  }
}

/* ------------------------------------------------------------------ */
/* 电脑操作（T2）：显式前缀「操作电脑：…」/ 按钮 → 存在确认 → AgentLoop  */
/* ------------------------------------------------------------------ */

async function sendComputerTask(goal: string, displayText: string): Promise<void> {
  if (busy) return;
  const config = currentComputerConfig();
  if (!config.enabled) {
    showLocalError(new Error("电脑操作能力未启用，请在设置页开启。"));
    return;
  }
  if (!computerBridge.isAvailable()) {
    showLocalError(new Error("当前环境未连接桌面监督者，无法操作电脑。"));
    return;
  }

  stopLveSpeech();
  busy = true;
  el.input.value = "";
  renderControls(lastSnapshot ?? idleSnapshot());
  appendUserBubble(displayText, "text");
  currentBubble = null;

  // 同步最新设置到 Rust 监督者（策略档位/只读/地址/鼠标阈值）。
  void syncComputerSettingsToRust();
  let heartbeat: number | undefined;
  try {
    // 每个任务开始前必须由用户点击「我已在电脑前，开始任务」。
    const presence = await computerBridge.requestPresenceConfirmation();
    if (!presence.approved) {
      showLocalError(new Error("已取消开始任务。"));
      return;
    }
    await computerBridge.startTask(goal);
    heartbeat = window.setInterval(() => void computerBridge.heartbeat(), 5_000);
    const snapshot = await orchestrator.submitComputerTask(goal, {
      sessionId: orchestrator.currentSessionId(),
      onTask: (task) => notifyTaskProgress(computerBridge, task),
    });
    syncAudio(snapshot);
    if (!snapshot.audioRef) orchestrator.notifyTextSettled();
    if (snapshot.text.trim()) {
      history.append(orchestrator.currentSessionId(), {
        role: "assistant",
        text: snapshot.text,
        emotion: snapshot.emotion,
        hadAudio: Boolean(snapshot.audioRef),
      });
    }
  } catch (error) {
    showLocalError(error);
  } finally {
    if (heartbeat !== undefined) window.clearInterval(heartbeat);
    await computerBridge.finishTask();
    busy = false;
    if (lastSnapshot) renderControls(lastSnapshot);
  }
}

/* ------------------------------------------------------------------ */
/* 图像输入（结构图：图像输入 → 输入层，受控媒体 URL）                   */
/* ------------------------------------------------------------------ */

async function sendImage(file: File, caption = ""): Promise<void> {
  if (busy) return;
  const text = caption.trim();
  stopLveSpeech();
  busy = true;
  el.input.value = "";
  clearPendingImage();
  renderControls(lastSnapshot ?? idleSnapshot());
  const bubbleText = text
    ? `🖼 图片：${file.name || "粘贴的图片"}\n${text}`
    : `🖼 图片：${file.name || "粘贴的图片"}`;
  appendUserBubble(bubbleText, "image");
  currentBubble = null;

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const snapshot = await turns.run({
      payload: {
        kind: "image",
        bytes,
        filename: file.name || undefined,
        mime: file.type || undefined,
        // 文字与图片作为同一条消息的多个分区，模型可以结合图片理解补充说明
        caption: text || undefined,
        // 发图前先查当前模型能力（不支持就不发，避免上游降级成"答非所问"）
        modelSupportsImage: currentModelSupportsImage(),
      },
      userText: bubbleText,
      modality: "image",
      options: {
        promptProfile: resolvePromptProfile(),
        model: el.modelSelect.value || undefined,
        avatarActions: resolveAvatarActions(),
      },
    });
    syncAudio(snapshot);
    if (!snapshot.audioRef) orchestrator.notifyTextSettled();
  } catch (error) {
    showLocalError(error);
  } finally {
    busy = false;
    if (lastSnapshot) renderControls(lastSnapshot);
  }
}

/* ------------------------------------------------------------------ */
/* 语音输入（结构图：语音输入 → 声纹/ASR → 输入层）                     */
/* ------------------------------------------------------------------ */

let recorder: MediaRecorder | null = null;
let recordedChunks: Blob[] = [];
let recording = false;

async function toggleRecording(): Promise<void> {
  if (recording) {
    recorder?.stop();
    return;
  }
  if (busy) return;

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    showLocalError(error, "无法访问麦克风，请检查系统权限。");
    return;
  }

  recordedChunks = [];
  // WebM/Opus 是 Chromium 下最稳的组合，输入层明确接受 WebM
  recorder = new MediaRecorder(stream, { mimeType: "audio/webm" });
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size > 0) recordedChunks.push(event.data);
  });
  recorder.addEventListener("stop", () => {
    recording = false;
    stream.getTracks().forEach((track) => track.stop());
    el.btnVoice.dataset.recording = "false";
    const blob = new Blob(recordedChunks, { type: "audio/webm" });
    recordedChunks = [];
    if (blob.size > 0) void sendAudio(blob);
  });

  recorder.start();
  recording = true;
  el.btnVoice.dataset.recording = "true";
}

async function sendAudio(blob: Blob): Promise<void> {
  stopLveSpeech();
  busy = true;
  renderControls(lastSnapshot ?? idleSnapshot());
  appendUserBubble("🎙 语音消息", "audio");
  currentBubble = null;

  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const snapshot = await turns.run({
      payload: {
        kind: "audio",
        bytes,
        filename: "voice.webm",
        mime: "audio/webm",
        language: "zh",
      },
      userText: "🎙 语音消息",
      modality: "audio",
      options: {
        promptProfile: resolvePromptProfile(),
        model: el.modelSelect.value || undefined,
        avatarActions: resolveAvatarActions(),
      },
    });
    syncAudio(snapshot);
    if (!snapshot.audioRef) orchestrator.notifyTextSettled();
  } catch (error) {
    showLocalError(error);
  } finally {
    busy = false;
    if (lastSnapshot) renderControls(lastSnapshot);
  }
}

function showLocalError(error: unknown, fallback = "操作失败，请重试。"): void {
  const message = error instanceof Error && error.message ? error.message : fallback;
  el.notice.hidden = false;
  el.notice.textContent = fallback === message ? message : `${fallback}（${message}）`;
  el.notice.dataset.tone = "error";
}

function appendUserBubble(text: string, modality: "text" | "image" | "audio"): void {
  const node = document.createElement("div");
  node.className = "bubble bubble--user";
  node.dataset.modality = modality;
  node.textContent = text;
  el.stream.appendChild(node);
  el.emptyHint.hidden = true;
  el.stream.scrollTop = el.stream.scrollHeight;
}

function idleSnapshot(): TurnSnapshot {
  return {
    state: "default",
    text: "",
    emotion: null,
    contentType: "text",
    intent: "reply",
    audioRef: null,
    notice: null,
    health: { input: true, llm: true, output: true },
    degraded: false,
    intensity: null,
    prosody: [],
    actions: [],
  };
}

/** 热键语音输入：Rust 发出 voice-input-toggle → 复用现有 toggleRecording。 */
computerBridge.onVoiceInputToggle(() => {
  void toggleRecording();
});

async function syncComputerSettingsToRust(): Promise<void> {
  const config = currentComputerConfig();
  try {
    await computerBridge.setMode(config.policyMode);
    await computerBridge.setReadonly(config.readonly);
    await computerBridge.setDexkitUrl(config.dexkitUrl);
    await computerBridge.setCursorThreshold(config.cursorThresholdPx);
  } catch {
    // 旧版本或浏览器预览环境没有这些命令时静默；不阻断对话。
  }
}

listenAppEvent("dounai://computer-settings", () => {
  void syncComputerSettingsToRust();
});
void syncComputerSettingsToRust();

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

mountTrayBridge({
  onTogglePanel: () => (el.panel.hidden ? openPanel() : closePanel()),
  onWake: () => {
    orchestrator.wake();
    openPanel();
  },
  onDndChanged: (enabled) => {
    el.app.dataset.dnd = String(enabled);
    if (enabled) {
      stopLveSpeech();
      el.voice.pause();
      stopSpeakingLoop();
    }
  },
  onQuit: () => {
    stopLveSpeech();
    window.close();
  },
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !el.panel.hidden) closePanel();
});

let probeTimer: number | undefined;
let probeDelay = 15_000;
let probing = false;

function scheduleProbe(delay = probeDelay): void {
  if (probeTimer !== undefined) clearTimeout(probeTimer);
  probeTimer = window.setTimeout(() => void runProbe(), delay);
}

async function runProbe(): Promise<void> {
  // 隐藏时完全不轮询：Tauri 托盘常驻时窗口可能长时间不可见。
  if (document.hidden) {
    probeTimer = undefined;
    return;
  }
  if (probing) {
    scheduleProbe();
    return;
  }
  probing = true;
  try {
    const health = await orchestrator.probe();
    // 模型层从不可用恢复时重拉清单；启动竞态后不再永久显示“模型层不可用”。
    if (health.llm && lastLlmHealthy !== true) void loadModels();
    lastLlmHealthy = health.llm;
    const healthy = health.input && health.llm && health.output;
    // 有模块掉线时降低频率，恢复仍然能被发现，但不持续打上游。
    probeDelay = healthy ? 15_000 : 30_000;
  } catch {
    probeDelay = Math.min(probeDelay * 2, 60_000);
  } finally {
    probing = false;
    scheduleProbe();
  }
}

document.addEventListener("visibilitychange", () => {
  // 隐藏时停止电平采样与探活，避免后台耗电
  if (document.hidden) {
    stopSpeakingLoop();
    if (probeTimer !== undefined) clearTimeout(probeTimer);
    probeTimer = undefined;
  } else {
    if (!el.voice.paused) startSpeakingLoop();
    probeDelay = 15_000;
    scheduleProbe(0);
  }
});

// 上游可能被重启/回收：面板收起时也保持状态条新鲜，
// 服务恢复后无需手动关闭再打开面板。
scheduleProbe();

el.modelHint.textContent = settings.model ? `模型：${settings.model}` : "自动选择模型";

void (async () => {
  const health = await orchestrator.probe();
  // 模型清单与探活并行拉取：清单失败不影响面板可用性
  await loadModels();
  restoreAudioSettings();
  restoreHistory();
  if (lastSnapshot) render(lastSnapshot, "");

  // 无论上游是否就绪都展开面板：
  //  - 就绪 → 正常对话；
  //  - 未就绪 → 展示降级欢迎态里的排障指引（任务书 §4.4「不得白屏」）。
  // 之前降级时只显示徽标、面板保持收起，用户只能看到一个 logo，
  // 不知道发生了什么，也不知道该做什么。
  openPanel();
  if (!health.input || !health.llm) {
    showBadge("部分服务未连接", "error");
  }
})();

/* ------------------------------------------------------------------ */
/* 透明区域点击穿透                                                    */
/* ------------------------------------------------------------------ */

/** 每 4 逻辑像素一格；主进程按逻辑坐标查询掩码。 */
const MASK_SCALE = 4;

/** 参与交互的 UI 元素；其余区域视为透明，交给下层窗口。 */
const interactiveRoots = (): HTMLElement[] => {
  const ids = ["avatar-host", "badge", "panel"];
  const roots: HTMLElement[] = [];
  for (const id of ids) {
    const node = document.getElementById(id);
    if (!(node instanceof HTMLElement)) continue;
    if (node.hidden) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) roots.push(node);
  }
  return roots;
};

function captureClickMask(): ClickMask | null {
  const width = Math.max(1, Math.min(256, Math.round(window.innerWidth / MASK_SCALE)));
  const height = Math.max(1, Math.min(256, Math.round(window.innerHeight / MASK_SCALE)));
  const opaque = new Uint8Array(width * height);
  const roots = interactiveRoots();
  if (roots.length === 0) return { width, height, bits: packOpaque(opaque) };

  // 用几何形状填充，不用 elementFromPoint：
  // 窗口一旦穿透，WebView2 的命中测试会返回 null，逐点采样会全灭。
  // 头像近似圆形，徽标与面板用矩形，都是 CSS 像素，直接换算到网格。
  const fillRect = (left: number, top: number, right: number, bottom: number): void => {
    const x0 = Math.max(0, Math.floor(left / MASK_SCALE));
    const x1 = Math.min(width - 1, Math.ceil(right / MASK_SCALE));
    const y0 = Math.max(0, Math.floor(top / MASK_SCALE));
    const y1 = Math.min(height - 1, Math.ceil(bottom / MASK_SCALE));
    for (let gy = y0; gy <= y1; gy += 1) {
      for (let gx = x0; gx <= x1; gx += 1) {
        opaque[gy * width + gx] = 1;
      }
    }
  };
  const fillEllipse = (cx: number, cy: number, rx: number, ry: number): void => {
    if (rx <= 0 || ry <= 0) return;
    const x0 = Math.max(0, Math.floor((cx - rx) / MASK_SCALE));
    const x1 = Math.min(width - 1, Math.ceil((cx + rx) / MASK_SCALE));
    const y0 = Math.max(0, Math.floor((cy - ry) / MASK_SCALE));
    const y1 = Math.min(height - 1, Math.ceil((cy + ry) / MASK_SCALE));
    for (let gy = y0; gy <= y1; gy += 1) {
      for (let gx = x0; gx <= x1; gx += 1) {
        const px = (gx + 0.5) * MASK_SCALE;
        const py = (gy + 0.5) * MASK_SCALE;
        const nx = (px - cx) / rx;
        const ny = (py - cy) / ry;
        if (nx * nx + ny * ny <= 1) opaque[gy * width + gx] = 1;
      }
    }
  };

  for (const node of roots) {
    const rect = node.getBoundingClientRect();
    if (node.id === "avatar-host") {
      fillEllipse(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
        rect.width / 2,
        rect.height / 2,
      );
    } else {
      fillRect(rect.left, rect.top, rect.right, rect.bottom);
    }
  }
  return { width, height, bits: packOpaque(dilateOpaque(opaque, width, height)) };
}

startMaskReporter("main", captureClickMask);
syncClickThroughSetting();
watchClickThroughSetting();
