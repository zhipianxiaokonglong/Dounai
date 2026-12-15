/**
 * 回合编排器：状态机 + 事件归并 + 降级。
 *
 * 状态定义见 docs/architecture.md §3。核心约束：
 *  1. 任意外部状态都可被 degraded 覆盖；
 *  2. 说话态结束以音频播放完毕为准，不以 final 到达为准；
 *  3. output 失败不得影响文本显示。
 */

import { toBase64 } from "../base64.js";
import type {
  AvatarAction,
  ContentType,
  Emotion,
  Intent,
  LLMEvent,
  LLMPart,
  OutputEvent,
  PromptProfile,
  SpeechAnchor,
} from "../contracts/index.js";
import { normalizeContentType, resolvePromptProfileId } from "../contracts/index.js";
import type { Notice } from "../contracts/notice.js";
import type { CatalogPort } from "../ports/catalog.js";
import type { SessionStore } from "../ports/session.js";
import { createSessionId } from "../session.js";
import type { AgentLoop } from "../computer/agent-loop.js";
import type { ComputerTask } from "../computer/contract.js";
import { moduleUnavailable, toNotice } from "./notices.js";
import {
  type InputAdapter,
  type LLMAdapter,
  type OutputAdapter,
  UpstreamUnavailableError,
} from "../upstream/adapters.js";

export type UiState =
  | "default"
  | "wakeup"
  | "talking"
  | "emotion"
  | "degraded"
  /**
   * 已发出请求、尚未收到任何内容。
   *
   * 存在的理由：桌面端主进程代理当前仍有整包缓冲路径，
   * 从请求到首个 delta 之间界面完全静止。实测一轮 ~2.5s，
   * 推理模型可能 10-30s——用户会以为程序崩了。
   *
   * 即使将来实现真流式，首 token 本身仍有延迟，这个状态长期有效。
   */
  | "thinking"
  /**
   * 电脑操作进行中（规划/执行），以及等待用户审批。
   * 现有状态不动，只扩展枚举；UI 展示约定见 docs/architecture.md。
   */
  | "working"
  | "awaiting";

export interface ModuleHealth {
  input: boolean;
  llm: boolean;
  output: boolean;
}

export interface TurnSnapshot {
  state: UiState;
  /** 已上屏文本（delta 累积后由 final 校正） */
  text: string;
  /** 情感标签（final 为准；预留情感态） */
  emotion: Emotion | null;
  contentType: ContentType;
  intent: Intent;
  /** 语音资源引用（相对地址）；可播放 URL 由宿主 MediaResolver 解析 */
  audioRef: string | null;
  /** 面向用户的提示（降级/错误）；只含 code，不含文案 */
  notice: Notice | null;
  health: ModuleHealth;
  /** 本轮是否发生过降级 */
  degraded: boolean;
  /** 上游可选的情感强度 0..1；没有时 null */
  intensity: number | null;
  /** 上游可选的段落级韵律锚点 */
  prosody: SpeechAnchor[];
  /** 上游可选语义动作；只在 final 出现，旧模型层为空数组 */
  actions: AvatarAction[];
  /** 电脑操作的过程旁白（当前步骤短句）；聊天回合为 null。 */
  narration?: string | null;
}

/**
 * 用户提交的载荷。
 *
 * 与结构图一致：UI 侧提供文字 / 图像 / 语音三种入口，
 * 三者最终都由输入层归一化成同一种事件，再走同一条下游链路。
 */
export type SubmitPayload =
  | { kind: "text"; text: string }
  | {
      kind: "image";
      bytes: Uint8Array;
      filename?: string;
      mime?: string;
      /**
       * 与图片同属一条用户消息的补充文字。
       *
       * 输入层一次只接收一个文件，所以说明文字不经过输入层；它会被构造成
       * 模型事件的前置 text 分区，和 image 分区一起提交（与 OmniNexus
       * 自带 Web 页的图文消息结构一致）。
       */
      caption?: string;
      /**
       * 当前模型是否声明支持图片输入。
       *
       * 由 UI 从 `/v1/models` 的 `capabilities.inputModalities` 读取后传入。
       * 为 `false` 时**不发送**——上游收到不支持的图片只会降级成一句
       * "[Image attachment omitted]"，用户看到的是"答非所问"。
       * 未传（undefined）表示未知，交给上游判定。
       */
      modelSupportsImage?: boolean;
    }
  | { kind: "audio"; bytes: Uint8Array; filename?: string; mime?: string; language?: string };

export interface OrchestratorEvents {
  onSnapshot(snapshot: TurnSnapshot): void;
  /** 音频起播/结束，由 UI 层回调，用于驱动 talking 态的真实生命周期 */
  onAudioEnded?(): void;
}

/**
 * 从输入事件 + 用户原始载荷构造模型层的内容分区（D-02）。
 *
 * 为什么这里需要两手信息：
 * - 图像：事件体只给了回环 URL，**字节必须来自我们自己的 `input.bytes`**；
 * - 语音：事件体给了 `asr_text` 与 `asr_status`，但音频字节在模型层是没用的
 *   （模型层不做 ASR），所以语音只能转成文本；转写不可用时必须报错而不是
 *   把 `content`（回环 URL）当文本发出去。
 */
type BuildPartsResult =
  | { ok: true; parts: LLMPart[] }
  | { ok: false; notice: Notice };

function buildParts(
  input: SubmitPayload,
  event: { content: string; metadata: { asr_text: string; asr_status: string } },
): BuildPartsResult {
  if (input.kind === "text") {
    return { ok: true, parts: [{ modality: "text", content: input.text }] };
  }

  if (input.kind === "image") {
    // 先检查模型能力：不支持就**不发**，直接说明原因
    if (input.modelSupportsImage === false) {
      return {
        ok: false,
        notice: { code: "image_not_supported", module: "core", retryable: false },
      };
    }

    const mime = input.mime ?? guessImageMime(input.filename);
    if (!mime.startsWith("image/")) {
      return {
        ok: false,
        notice: { code: "image_type_unsupported", module: "core", retryable: false },
      };
    }

    // 体积保护：先估算，超限就不发送。
    // 不做自动降采样——重编码会损害小字识别，而"读出图片文字"正是本项要支持的场景。
    // 与其悄悄把图压糊，不如明确告诉用户"太大、请处理"，让用户自己决定怎么裁。
    const chars = estimateDataUrlChars(input.bytes.byteLength, mime);
    if (chars > MAX_IMAGE_PART_CHARS) {
      // 反推"还能发多大的原图"（用同一膨胀比），给出可执行建议
      const maxBinaryBytes = Math.floor((MAX_IMAGE_PART_CHARS - 64) / 4 * 3);
      return {
        ok: false,
        notice: {
          code: "image_too_large",
          module: "core",
          retryable: false,
          params: {
            sizeMb: mbOf(input.bytes.byteLength),
            maxMb: mbOf(maxBinaryBytes),
          },
        },
      };
    }

    const dataUrl = toDataUrl(input.bytes, mime);
    const parts: LLMPart[] = [];
    // 与 OmniNexus 自带 Web 页一致：补充文字在前，图片分区在后。
    // 模型因此能把“这张图里是什么”与图片本身放在同一轮里理解。
    if (input.caption?.trim()) {
      parts.push({ modality: "text", content: input.caption.trim() });
    }
    parts.push({
      modality: "image",
      content: dataUrl,
      metadata: {
        mime_type: mime,
        ...(input.filename ? { filename: input.filename } : {}),
      },
    });
    return { ok: true, parts };
  }

  // 语音：只有上游明确说"转写完成"才可用。
  //
  // 按 asr_status 区分提示（对齐上游 4 值枚举，见 contracts 里的注释）：
  // empty 是"没说话"，让用户再说一次；unavailable 才是"能力缺失"，该去配置。
  // 混为一谈会让用户对着一个空录音去查厂商密钥。
  const transcript = event.metadata.asr_text.trim();
  if (event.metadata.asr_status !== "completed" || !transcript) {
    const isEmpty =
      event.metadata.asr_status === "empty" ||
      (event.metadata.asr_status === "completed" && !transcript);
    const notice: Notice = isEmpty
      ? { code: "asr_empty", module: "input", retryable: true }
      : { code: "asr_unavailable", module: "input", retryable: false };
    return { ok: false, notice };
  }
  return { ok: true, parts: [{ modality: "text", content: transcript }] };
}

/**
 * 单个图像分区允许的**字符**上限，取自模型层 `MAX_PART_CHARS`。
 *
 * 留出余量：一条事件可能还有别的分区与 metadata，全用满会顶到 12,000,000。
 */
const MAX_IMAGE_PART_CHARS = 10_000_000;

/**
 * base64 编码后的字符数（含 data URI 前缀）。
 *
 * 不用真正编码就能算：base64 长度 = ceil(n/3)*4，加前缀长度。
 * 先算再决定是否编码，避免为一张必然被拒的大图白白做几十 MB 的字符串拼接。
 */
function estimateDataUrlChars(byteLength: number, mime: string): number {
  const base64Len = Math.ceil(byteLength / 3) * 4;
  // "data:" + mime + ";base64," + payload
  return "data:;base64,".length + mime.length + base64Len;
}

/** 字节数转成人类可读的 MB，用于提示文案。 */
function mbOf(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** 把字节编码成 data URI（模型层按 `data:` 前缀走 base64 分支）。 */
function toDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${toBase64(bytes)}`;
}

function guessImageMime(filename?: string): string {
  const ext = (filename ?? "").toLowerCase().split(".").pop() ?? "";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  return "image/png";
}

const IDLE_SNAPSHOT: TurnSnapshot = {
  state: "default",
  text: "",
  emotion: null,
  contentType: "text",
  intent: "reply",
  audioRef: null,
  notice: null,
  // 探活完成前按「可用」处理，避免首屏误报 degraded；
  // 真正的不可用由 probe() 的结果覆盖（见 docs/architecture.md §6）。
  health: { input: true, llm: true, output: true },
  degraded: false,
  intensity: null,
  prosody: [],
  actions: [],
  narration: null,
};

export class Orchestrator {
  private snapshot: TurnSnapshot = { ...IDLE_SNAPSHOT };
  private readonly handledFinals = new Set<string>();
  private sessionId: string;
  private promptProfiles: Set<string> | null = null;

  constructor(
    private readonly adapters: {
      input: InputAdapter;
      llm: LLMAdapter;
      output: OutputAdapter;
    },
    private readonly events: OrchestratorEvents,
    private readonly deps: {
      sessions?: SessionStore;
      catalog?: CatalogPort;
      computer?: AgentLoop;
    } = {},
  ) {
    this.sessionId = deps.sessions?.current() ?? createSessionId();
    deps.sessions?.set(this.sessionId);
  }

  /** 当前会话 ID；UI 不需要自己保存。 */
  currentSessionId(): string {
    return this.sessionId;
  }

  getSnapshot(): TurnSnapshot {
    return { ...this.snapshot };
  }

  /** 启动探活：三个模块并行探测，任一失败只影响对应能力。 */
  async probe(): Promise<ModuleHealth> {
    const [input, llm, output] = await Promise.all([
      this.adapters.input.probe(),
      this.adapters.llm.probe(),
      this.adapters.output.probe(),
    ]);
    const health: ModuleHealth = { input, llm, output };
    this.patch({ health, state: deriveState(this.snapshot.state, health) });
    return health;
  }

  /**
   * 模型目录查询。
   *
   * UI 不应绕过编排层直接持有上游适配器：这里保留单一入口，
   * 便于以后换成 BFF、缓存或权限代理而不改 UI。
   */
  listModels() {
    return (this.deps.catalog ?? this.adapters.llm).listModels();
  }

  /** 提示词配置目录查询；理由同上。 */
  listPromptProfiles() {
    return (this.deps.catalog ?? this.adapters.llm).listPromptProfiles();
  }

  /** 拉取提示词配置并缓存 ID 集合，供本轮回退判断。 */
  async refreshPromptProfiles(): Promise<PromptProfile[]> {
    const profiles = await this.listPromptProfiles();
    this.promptProfiles = new Set(profiles.map((profile) => profile.id));
    return profiles;
  }

  /**
   * 判断请求的提示词是否仍存在。
   *
   * 纯规则在 contracts；编排器负责缓存目录并返回结构化提示。
   */
  resolvePromptProfile(
    requested: string,
  ): { profile?: string; stale?: string; notice: Notice | null } {
    const decision = resolvePromptProfileId(requested, this.promptProfiles);
    return {
      ...decision,
      notice: decision.stale
        ? {
            code: "prompt_stale",
            module: "core",
            retryable: false,
            params: { profile: decision.stale },
          }
        : null,
    };
  }

  /** 新会话：重置回合状态并生成/持久化新 ID。UI 只负责清空视图。 */
  newSession(): string {
    this.reset();
    this.sessionId = this.deps.sessions?.newId() ?? createSessionId();
    return this.sessionId;
  }

  /** 唤醒事件入口：由 input 的 voiceprint_event 或全局热键触发。 */
  wake(): void {
    if (this.snapshot.state === "talking") return;
    this.patch({ state: "wakeup" });
    setTimeout(() => {
      if (this.snapshot.state === "wakeup") this.patch({ state: "default" });
    }, 600);
  }

  /**
   * 处理一条用户输入，走完整链路。
   *
   * 支持文字 / 图像 / 语音三种模态（对应结构图的三个输入入口）。
   * 返回本轮结果快照。任何阶段失败都会落到 degraded 或「仅文本」，
   * 不向上抛异常——UI 永远不应该因为上游问题而崩溃。
   */
  async submit(
    payload: SubmitPayload | string,
    options: {
      sessionId?: string;
      model?: string;
      promptProfile?: string;
      avatarActions?: string[];
    } = {},
  ): Promise<TurnSnapshot> {
    // 允许直接传字符串：调用方只关心「发一句话」时不必构造对象
    const input: SubmitPayload =
      typeof payload === "string" ? { kind: "text", text: payload } : payload;

    // 文字为空时不发起请求，避免无意义的空回合
    if (input.kind === "text" && !input.text.trim()) return this.getSnapshot();

    this.patch({
      state: "wakeup",
      text: "",
      emotion: null,
      audioRef: null,
      notice: null,
      degraded: false,
      intensity: null,
      prosody: [],
      actions: [],
    });

    // 0) 先做能力预检：模型不支持图片时**一次上传都不该发**。
    //
    // 这一步必须在调 input 适配器之前——否则图片已经传完才发现不支持，
    // 既浪费带宽，语义上也像是"发了但没被理解"。
    if (input.kind === "image" && input.modelSupportsImage === false) {
      this.patch({
        state: "degraded",
        notice: { code: "image_not_supported", module: "core", retryable: false },
        degraded: true,
      });
      return this.getSnapshot();
    }

    // 1) input：把用户输入归一化成标准事件
    let inputEvent;
    try {
      const result =
        input.kind === "text"
          ? await this.adapters.input.submitText(input.text.trim(), options.sessionId ?? this.sessionId)
          : input.kind === "image"
            ? await this.adapters.input.submitImage(
                { bytes: input.bytes, filename: input.filename, mime: input.mime },
                options.sessionId ?? this.sessionId,
              )
            : await this.adapters.input.submitAudio(
                {
                  bytes: input.bytes,
                  filename: input.filename,
                  mime: input.mime,
                  language: input.language,
                },
                options.sessionId ?? this.sessionId,
              );

      inputEvent = result.event;

      // 结构图：声纹识别/唤醒（本地）→ voiceprint_event: wakeup → 唤醒态
      // 这是「唤醒态」的唯一上游来源；热键只是本地补充入口。
      if (inputEvent.metadata.voiceprint_event === "wakeup") {
        this.patch({ state: "wakeup" });
      }

      if (result.degraded.degraded) {
        // 输入层的降级只存在于响应头（如语音未转写成功），必须显式告知用户
        this.patch({ degraded: true, notice: moduleUnavailable("input") });
      }
    } catch (error) {
      this.patch({
        state: "degraded",
        notice: toNotice(error),
        health: { ...this.snapshot.health, input: false },
      });
      return this.getSnapshot();
    }

    // 2) 构造发往模型层的内容分区（D-02）
    //
    // 关键：输入层事件里的 `content` 是**本机回环 URL**，模型层取不到，
    // 也不能当描述文本用。图像必须用我们手上真实的字节生成 data URI，
    // 模型层的 provider 层会走 base64 内联分支。
    const built = buildParts(input, inputEvent);
    if (!built.ok) {
      // 例如语音未转写成功：明确告知，而不是把音频 URL 当文本发出去
      this.patch({
        state: "degraded",
        notice: built.notice,
        degraded: true,
      });
      return this.getSnapshot();
    }

    // 局部常量：图像输入时就排队记忆；是否可用随计划返回
    let streamed = "";
    let finalEvent: LLMEvent;

    // 进入「思考中」：请求即将发出，到首个 delta 之间界面会完全静止。
    // 桌面端代理是整包缓冲，这段等待可达数秒，必须给用户明确反馈。
    // 放在能力预检之后——预检失败已直接返回，不该显示"在等工作"。
    // 新回合清掉上一轮动作，避免 final 到达前的渲染重复触发旧动作。
    this.patch({ state: "thinking", actions: [] });

    try {
      finalEvent = await this.adapters.llm.runTurn(
        {
          eventId: inputEvent.event_id,
          parts: built.parts,
          sessionId: options.sessionId ?? this.sessionId,
          model: options.model,
          promptProfile: options.promptProfile,
          avatarActions: options.avatarActions,
        },
        {
          onDelta: (event) => {
            // 契约规定 delta.content 是**增量片段**（不是累计全文），
            // 必须追加而不是比较长度覆盖；final 到达后再用完整文本校正。
            streamed += event.content;
            this.patch({ state: "talking", text: streamed });
          },
          onFinal: (event) => {
            streamed = event.content;
            this.patch({ state: "talking", text: streamed });
          },
        },
      );
    } catch (error) {
      this.patch({
        state: "degraded",
        notice: toNotice(error),
        degraded: true,
        health: { ...this.snapshot.health, llm: !(error instanceof UpstreamUnavailableError) },
      });
      // 已流出的部分文本保留，便于用户看到「说到一半」
      if (streamed) this.patch({ text: streamed });
      return this.getSnapshot();
    }

    // 3) 幂等：同一 final 只处理一次
    if (this.handledFinals.has(finalEvent.event_id)) {
      return this.getSnapshot();
    }
    this.handledFinals.add(finalEvent.event_id);

    // final 是权威值：校正文本与标签
    this.patch({
      text: finalEvent.content,
      emotion: finalEvent.tags.emotion,
      contentType: finalEvent.tags.type,
      intent: finalEvent.tags.intent,
      intensity:
        typeof finalEvent.tags.intensity === "number" ? finalEvent.tags.intensity : null,
      prosody: finalEvent.tags.prosody ?? [],
      actions: finalEvent.actions ?? [],
      state: "talking",
    });

    // 4) output：合成语音；失败只影响音频
    try {
      const output = await this.adapters.output.synthesize({
        eventId: finalEvent.event_id,
        sessionId: finalEvent.session_id,
        content: finalEvent.content,
        emotion: finalEvent.tags.emotion,
        type: finalEvent.tags.type,
        intent: finalEvent.tags.intent,
        ...(typeof finalEvent.tags.intensity === "number"
          ? { intensity: finalEvent.tags.intensity }
          : {}),
        ...(finalEvent.tags.prosody?.length
          ? { prosody: finalEvent.tags.prosody as SpeechAnchor[] }
          : {}),
      });
      this.applyOutput(output);
    } catch (error) {
      this.patch({
        audioRef: null,
        degraded: true,
        notice: toNotice(error),
        health: { ...this.snapshot.health, output: false },
      });
    }

    return this.getSnapshot();
  }

  /**
   * 电脑操作回合：把「帮我点一下 X」类目标交给 AgentLoop。
   *
   * P0 由注入的 AgentLoop（假模型 + 假工具端口或 DexKit mock）跑通；
   * 本方法只负责状态机（working/awaiting）、过程旁白与最终语音播报。
   * 未注入 AgentLoop 时明确降级，不假装能操作电脑。
   */
  async submitComputerTask(
    goal: string,
    options: {
      sessionId?: string;
      onTask?: (task: ComputerTask) => void;
      onNarration?: (text: string) => void;
    } = {},
  ): Promise<TurnSnapshot> {
    const agent = this.deps.computer;
    const trimmed = goal.trim();
    if (!trimmed) return this.getSnapshot();
    if (!agent) {
      this.patch({
        state: "degraded",
        notice: { code: "computer_unavailable", module: "core", retryable: false },
        degraded: true,
      });
      return this.getSnapshot();
    }

    this.patch({
      state: "working",
      text: "",
      emotion: null,
      audioRef: null,
      notice: null,
      degraded: false,
      intensity: null,
      prosody: [],
      actions: [],
      narration: null,
    });

    let finalText = "";
    try {
      const result = await agent.run(trimmed, {
        onNarration: (text) => {
          this.patch({ narration: text });
          options.onNarration?.(text);
        },
        onTask: (task) => {
          if (task.status === "awaiting_approval") {
            this.patch({ state: "awaiting", narration: "这一步需要你点允许" });
          } else if (task.status === "observing" || task.status === "acting") {
            this.patch({ state: "working" });
          }
          options.onTask?.(task);
        },
      });
      finalText = result.text;
    } catch {
      this.patch({
        state: "degraded",
        notice: { code: "computer_failed", module: "core", retryable: true },
        degraded: true,
      });
      return this.getSnapshot();
    }

    const eventId = createSessionId();
    this.patch({
      state: "talking",
      text: finalText,
      emotion: "neutral",
      contentType: "text",
      intent: "reply",
      intensity: null,
      prosody: [],
      actions: [],
      narration: null,
    });

    try {
      const output = await this.adapters.output.synthesize({
        eventId,
        sessionId: options.sessionId ?? this.sessionId,
        content: finalText,
        emotion: "neutral",
        type: "text",
        intent: "reply",
      });
      this.applyOutput(output);
    } catch (error) {
      this.patch({
        audioRef: null,
        degraded: true,
        notice: toNotice(error),
        health: { ...this.snapshot.health, output: false },
      });
    }

    return this.getSnapshot();
  }

  /** 由 UI 在音频真正播放结束时调用；这是 talking → default 的唯一合法路径。 */
  notifyAudioEnded(): void {
    if (this.snapshot.state === "talking") {
      this.patch({
        state: this.restingState(),
        audioRef: null,
        // 一轮结束即清除本轮降级提示；模块级不可用由 health 徽标持续表达
        notice: null,
        degraded: false,
      });
    }
  }

  /** 无音频可播（text_only / text_fallback）时，文本渲染完即回到 default。 */
  notifyTextSettled(): void {
    if (this.snapshot.state === "talking" && !this.snapshot.audioRef) {
      this.patch({ state: this.restingState(), notice: null, degraded: false });
    }
  }

  /** 回合结束后的静止态：模块级不可用仍然显示 degraded，否则回到 default。 */
  private restingState(): UiState {
    const { input, llm } = this.snapshot.health;
    return input && llm ? "default" : "degraded";
  }

  reset(): void {
    this.handledFinals.clear();
    this.snapshot = { ...IDLE_SNAPSHOT, health: this.snapshot.health };
    this.events.onSnapshot(this.getSnapshot());
  }

  private applyOutput(output: OutputEvent): void {
    const audioRef = output.status === "synthesized" ? output.audio_ref : null;
    const degraded = output.degraded || output.status === "text_fallback";
    // 渲染类型以语音层为准，但语音层把不认识的 table/json/mixed 回落成 text。
    // 这种情况下保留模型层给出的更具体类型，避免表格/JSON 被降成纯文本。
    const renderType = output.render.type;
    const contentType =
      renderType && renderType !== "text"
        ? normalizeContentType(renderType).value
        : this.snapshot.contentType;
    this.patch({
      text: output.text || this.snapshot.text,
      // 情感标签以 LLM 的 final 为准（见 docs/contracts.md §2.1）；
      // output 的 style.emotion 只是它自己的映射结果，不覆盖上游标签。
      contentType,
      audioRef,
      degraded,
      notice: degraded ? { code: "audio_unavailable", module: "output", retryable: false } : null,
      health: { ...this.snapshot.health, output: true },
    });
  }

  private patch(partial: Partial<TurnSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...partial };
    this.events.onSnapshot(this.getSnapshot());
  }
}

function deriveState(current: UiState, health: ModuleHealth): UiState {
  if (!health.input || !health.llm) return "degraded";
  return current === "degraded" ? "default" : current;
}
