/**
 * Live2DViewerEX 适配器私有配置。
 *
 * 多模型：配置里保存一个模型注册表（profiles），每个模型有自己的
 * 动作/表情映射、表情文件顺序和 lip_sync 状态；activeProfileId 指向当前模型。
 *
 * 只由 LVE 适配器与其设置面板读写；不进入 core、全局公开设置或 /v1/events metadata。
 */

export type LveModelSource = "local" | "current";

export interface LveProfile {
  /** 稳定 id：本地模型用路径 hash，手动模型用 manual:<name> */
  id: string;
  /** 用户看到的名称 */
  label: string;
  /** local = 有 .model.json，可 SetModel/枚举；current = 工坊或手动，需在 LVE 中选中 */
  source: LveModelSource;
  /** 本地模型路径；current 模型为空 */
  modelFile?: string;
  /** true / false / null（未知，工坊模型） */
  lipSync?: boolean | null;
  /** 语义动作 id -> LVE motion */
  actionMotions: Record<string, string>;
  /** 情绪 -> expId 或表情文件名 */
  expressionMap: Record<string, string | number>;
  /** 该模型的表情文件顺序；文件名映射按它解析 */
  expressionFiles: string[];
  /** 状态 -> LVE motion */
  stateMotions: Record<string, string>;
  /** talking 期间循环动作 */
  talkingMotions: string[];
  talkingIntervalMs?: number;
  updatedAt: number;
}

export interface LveDriverConfig {
  /** LVE ExAPI WebSocket 地址 */
  url: string;
  /** true：固定 url，不跟随 LVE 的 app_port 自动发现 */
  pinUrl: boolean;
  /** dounai：宿主播放；lve：交给 LVE PlaySound，由 LVE 驱动口型 */
  audioPlayback: "dounai" | "lve";
  /** 当前使用的模型 profile */
  activeProfileId: string;
  /** 模型注册表 */
  profiles: Record<string, LveProfile>;
  /** LVE 模型槽位，从 0 开始 */
  modelIndex?: number;
  /** 连接超时 */
  connectTimeoutMs?: number;
}

export const DEFAULT_STATE_MOTIONS: Record<string, string> = {
  default: "idle",
  wakeup: "tap",
  thinking: "idle",
  talking: "tap",
  emotion: "tap",
  degraded: "idle",
  working: "idle",
  awaiting: "tap",
};

function basename(value: string): string {
  return value.split(/[\\/]/).pop() ?? value;
}

/** 归一化一个 profile，缺失字段补默认。 */
export function normalizeProfile(
  value: Partial<LveProfile>,
  fallbackId: string,
): LveProfile {
  const modelFile = typeof value.modelFile === "string" ? value.modelFile : "";
  const source: LveModelSource =
    value.source === "local" || value.source === "current"
      ? value.source
      : modelFile
        ? "local"
        : "current";
  return {
    id: value.id || fallbackId,
    label:
      value.label ||
      (modelFile ? basename(modelFile) : `手动模型 ${fallbackId.slice(-4)}`),
    source,
    ...(modelFile ? { modelFile } : {}),
    lipSync: value.lipSync ?? null,
    actionMotions: { ...(value.actionMotions ?? {}) },
    expressionMap: { ...(value.expressionMap ?? {}) },
    expressionFiles: [...(value.expressionFiles ?? [])],
    stateMotions: {
      ...DEFAULT_STATE_MOTIONS,
      ...(value.stateMotions ?? {}),
    },
    talkingMotions: [...(value.talkingMotions ?? ["tap", "idle"])],
    talkingIntervalMs: value.talkingIntervalMs,
    updatedAt: value.updatedAt ?? Date.now(),
  };
}

/** 新建一个本地模型 profile。 */
export function createLocalProfile(
  id: string,
  modelFile: string,
  label?: string,
): LveProfile {
  return normalizeProfile(
    {
      id,
      label: label || basename(modelFile),
      source: "local",
      modelFile,
    },
    id,
  );
}

/** 新建一个手动/工坊模型 profile。 */
export function createCurrentProfile(id: string, label: string): LveProfile {
  return normalizeProfile({ id, label, source: "current" }, id);
}

const DEFAULT_PROFILE = normalizeProfile(
  { id: "default", label: "默认模型", source: "current" },
  "default",
);

export const DEFAULT_LVE_CONFIG: LveDriverConfig = {
  url: "ws://127.0.0.1:10086/api",
  pinUrl: false,
  audioPlayback: "dounai",
  activeProfileId: DEFAULT_PROFILE.id,
  profiles: { [DEFAULT_PROFILE.id]: DEFAULT_PROFILE },
  modelIndex: 0,
  connectTimeoutMs: 5_000,
};

function readProfiles(raw: Partial<LveDriverConfig>): Record<string, LveProfile> {
  const profiles: Record<string, LveProfile> = {};
  const source = raw.profiles;
  if (source && typeof source === "object") {
    for (const [key, item] of Object.entries(source)) {
      if (!item || typeof item !== "object") continue;
      const legacy = item as Partial<LveProfile>;
      const modelFile =
        typeof legacy.modelFile === "string"
          ? legacy.modelFile
          : key.includes(".") && !legacy.source
            ? key
            : "";
      const legacySource =
        (raw as LegacyLveConfig).useCurrentModel === true
          ? "current"
          : modelFile
            ? "local"
            : "current";
      const profile = normalizeProfile(
        {
          ...legacy,
          modelFile,
          source: legacy.source ?? legacySource,
          lipSync: legacy.lipSync ?? (raw as LegacyLveConfig).modelLipSync ?? null,
          actionMotions:
            Object.keys(legacy.actionMotions ?? {}).length > 0
              ? legacy.actionMotions
              : (raw as LegacyLveConfig).actionMotions,
          expressionMap:
            Object.keys(legacy.expressionMap ?? {}).length > 0
              ? legacy.expressionMap
              : (raw as LegacyLveConfig).expressionMap,
          stateMotions: legacy.stateMotions ?? (raw as LegacyLveConfig).stateMotions,
          talkingMotions:
            legacy.talkingMotions ?? (raw as LegacyLveConfig).talkingMotions,
        },
        key,
      );
      profiles[profile.id] = profile;
    }
  }
  if (Object.keys(profiles).length > 0) return profiles;

  // 旧版单模型字段迁移成一个 profile。
  const modelFile = typeof (raw as LegacyLveConfig).modelFile === "string"
    ? (raw as LegacyLveConfig).modelFile
    : "";
  const legacy = normalizeProfile(
    {
      id: "legacy",
      label: modelFile ? basename(modelFile) : "默认模型",
      source:
        (raw as LegacyLveConfig).useCurrentModel === true
          ? "current"
          : modelFile
            ? "local"
            : "current",
      modelFile,
      lipSync: (raw as LegacyLveConfig).modelLipSync ?? null,
      actionMotions: (raw as LegacyLveConfig).actionMotions,
      expressionMap: (raw as LegacyLveConfig).expressionMap,
      expressionFiles: (raw as LegacyLveConfig).expressionFiles,
      stateMotions: (raw as LegacyLveConfig).stateMotions,
      talkingMotions: (raw as LegacyLveConfig).talkingMotions,
      talkingIntervalMs: (raw as LegacyLveConfig).talkingIntervalMs,
      updatedAt: Date.now(),
    },
    "legacy",
  );
  profiles[legacy.id] = legacy;
  return profiles;
}

/** 旧版单模型字段，仅用于读取迁移。 */
interface LegacyLveConfig {
  modelFile?: string;
  useCurrentModel?: boolean;
  modelLipSync?: boolean | null;
  actionMotions?: Record<string, string>;
  expressionMap?: Record<string, string | number>;
  expressionFiles?: string[];
  stateMotions?: Record<string, string>;
  talkingMotions?: string[];
  talkingIntervalMs?: number;
}

/** 读取配置并迁移旧字段；返回的对象只含新结构。 */
export function readLveConfig(value: unknown): LveDriverConfig {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<LveDriverConfig> &
    LegacyLveConfig;
  const profiles = readProfiles(raw);
  const ids = Object.keys(profiles);
  const activeProfileId =
    typeof raw.activeProfileId === "string" && profiles[raw.activeProfileId]
      ? raw.activeProfileId
      : (ids[0] ?? DEFAULT_PROFILE.id);
  return {
    url: typeof raw.url === "string" && raw.url ? raw.url : DEFAULT_LVE_CONFIG.url,
    pinUrl: raw.pinUrl === true,
    audioPlayback: raw.audioPlayback === "lve" ? "lve" : "dounai",
    activeProfileId,
    profiles,
    modelIndex:
      typeof raw.modelIndex === "number" && Number.isInteger(raw.modelIndex)
        ? raw.modelIndex
        : DEFAULT_LVE_CONFIG.modelIndex,
    connectTimeoutMs:
      typeof raw.connectTimeoutMs === "number" && raw.connectTimeoutMs > 0
        ? raw.connectTimeoutMs
        : DEFAULT_LVE_CONFIG.connectTimeoutMs,
  };
}

/** 取当前 active profile；配置损坏时回退第一个。 */
export function activeProfile(config: LveDriverConfig): LveProfile {
  return (
    config.profiles[config.activeProfileId] ??
    Object.values(config.profiles)[0] ??
    DEFAULT_PROFILE
  );
}

/** 更新/插入一个 profile，并返回新配置。 */
export function upsertProfile(
  config: LveDriverConfig,
  profile: LveProfile,
  makeActive = false,
): LveDriverConfig {
  return {
    ...config,
    activeProfileId: makeActive ? profile.id : config.activeProfileId,
    profiles: { ...config.profiles, [profile.id]: profile },
  };
}
