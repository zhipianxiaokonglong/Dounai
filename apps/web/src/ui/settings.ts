/**
 * 本地设置。
 *
 * 隐私约束：设置里**不**保存任何 API 密钥——密钥只存在于上游模块自己的环境变量里。
 * 这里只存端点地址、形象选择与外观偏好。
 *
 * 形象配置边界：
 *  - 顶层只有 `avatarDriver`（id）与 `driverConfigs`（每个适配器私有）；
 *  - LVE 的 url / modelFile / motion / expId 只存在于 `driverConfigs.lve`；
 *  - 旧版 `lve*` 顶层字段只在迁移时读取，不再写回。
 */

import {
  DEFAULT_LVE_CONFIG,
  readLveConfig,
} from "../avatar/output/lve-config.js";

export interface DounaiSettings {
  endpoints: {
    input: string;
    llm: string;
    output: string;
  };
  /**
   * 端点来源：auto 时启动时用启动器清单覆盖，manual 时保留用户手填值。
   * 用户在设置页改动任一端点即切到 manual，避免自动值覆盖显式选择。
   */
  endpointMode: "auto" | "manual";
  /** 形象渲染器 id；见 src/avatar/types.ts */
  avatarRenderer: string;
  /** 形象输出适配器 id：内置 logo / Live2DViewerEX / 未来第三方 */
  avatarDriver: string;
  /** 每个适配器自己的私有配置；宿主只透传，不解释 */
  driverConfigs: Record<string, unknown>;
  /** 默认模型 id；留空表示由上游决定 */
  model: string;
  /** 提示词配置 id；留空表示用模型层默认（空字符串是合法值） */
  promptProfile: string;
  /** 语音输出设备 id；空字符串表示系统默认输出 */
  outputDevice: string;
  /** 语音音量 0..1 */
  audioVolume: number;
  theme: {
    accent: string;
    surface: string;
  };
  /** 勿扰模式：不播放语音、不主动弹窗 */
  doNotDisturb: boolean;
  /** 透明区域点击穿透：默认启用；关闭后整个悬浮窗都接收鼠标 */
  clickThrough: boolean;
  /** 全局唤起快捷键（展示用；实际注册在主进程） */
  hotkey: string;
  computer: ComputerSettings;
}

export type ComputerPolicyMode = "allow_all" | "ask_once" | "ask_every";

export interface ComputerSettings {
  enabled: boolean;
  policyMode: ComputerPolicyMode;
  dexkitUrl: string;
  readonly: boolean;
  cursorThresholdPx: number;
}

export const DEFAULT_COMPUTER_SETTINGS: ComputerSettings = {
  enabled: true,
  policyMode: "ask_once",
  dexkitUrl: "http://127.0.0.1:8104",
  readonly: false,
  cursorThresholdPx: 450,
};

export function normalizeComputerSettings(
  value: Partial<ComputerSettings> | undefined | null,
): ComputerSettings {
  const input = value ?? {};
  const policyMode: ComputerPolicyMode =
    input.policyMode === "allow_all" || input.policyMode === "ask_every"
      ? input.policyMode
      : "ask_once";
  const threshold =
    typeof input.cursorThresholdPx === "number" && Number.isFinite(input.cursorThresholdPx)
      ? Math.max(50, Math.min(2000, Math.round(input.cursorThresholdPx)))
      : DEFAULT_COMPUTER_SETTINGS.cursorThresholdPx;
  return {
    enabled: input.enabled !== false,
    policyMode,
    dexkitUrl:
      typeof input.dexkitUrl === "string" && input.dexkitUrl.trim()
        ? input.dexkitUrl.trim()
        : DEFAULT_COMPUTER_SETTINGS.dexkitUrl,
    readonly: input.readonly === true,
    cursorThresholdPx: threshold,
  };
}

/** 仅用于读取旧 localStorage 的一次性迁移。 */
interface LegacySettings extends Partial<DounaiSettings> {
  /** @deprecated 迁移到 driverConfigs.lve.url */
  lveUrl?: string;
  /** @deprecated 迁移到 driverConfigs.lve.modelFile */
  lveModelFile?: string;
  /** @deprecated 迁移到 driverConfigs.lve.stateMotions */
  lveStateMotions?: Record<string, string>;
  /** @deprecated 迁移到 driverConfigs.lve.talkingMotions */
  lveTalkingMotions?: string[];
  /** @deprecated 迁移到 driverConfigs.lve.actionMotions */
  lveActionMotions?: Record<string, string>;
  /** @deprecated 迁移到 driverConfigs.lve.expressionMap */
  lveExpressionMap?: Record<string, number>;
}

const STORAGE_KEY = "dounai.settings.v1";

const LEGACY_KEYS = [
  "lveUrl",
  "lveModelFile",
  "lveStateMotions",
  "lveTalkingMotions",
  "lveActionMotions",
  "lveExpressionMap",
] as const;

export const DEFAULT_SETTINGS: DounaiSettings = {
  endpoints: {
    input: "http://127.0.0.1:8101",
    llm: "http://127.0.0.1:8102",
    output: "http://127.0.0.1:8103",
  },
  endpointMode: "auto",
  avatarRenderer: "logo",
  avatarDriver: "logo",
  driverConfigs: {
    lve: readLveConfig({}),
  },
  model: "",
  promptProfile: "",
  outputDevice: "",
  audioVolume: 1,
  theme: {
    accent: "#5b8def",
    surface: "#ffffff",
  },
  doNotDisturb: false,
  clickThrough: true,
  hotkey: "Ctrl+Alt+D",
  computer: { ...DEFAULT_COMPUTER_SETTINGS },
};

function migrateDriverConfigs(parsed: LegacySettings): Record<string, unknown> {
  const configs: Record<string, unknown> = {
    ...(parsed.driverConfigs ?? {}),
  };
  if (configs.lve === undefined) {
    const legacy: Record<string, unknown> = {
      url: parsed.lveUrl ?? DEFAULT_LVE_CONFIG.url,
      // 工坊模型无法程序化切换；迁移后默认沿用当前模型。
      useCurrentModel: true,
      modelFile: parsed.lveModelFile ?? "",
      actionMotions: parsed.lveActionMotions ?? {},
      // 旧版 expId 与具体模型绑定，跨模型复用会串表情；迁移时清空，强制重新校准。
      expressionMap: {},
      stateMotions: parsed.lveStateMotions ?? {},
      talkingMotions: parsed.lveTalkingMotions ?? ["tap", "idle"],
    };
    configs.lve = readLveConfig(legacy);
  } else {
    configs.lve = readLveConfig(configs.lve);
  }
  return configs;
}

export function loadSettings(): DounaiSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS, driverConfigs: migrateDriverConfigs({}) };
    const parsed = JSON.parse(raw) as LegacySettings;
    const driverConfigs = migrateDriverConfigs(parsed);
    // 旧顶层字段不再进入新对象；一次性迁移后只保留 driverConfigs。
    for (const key of LEGACY_KEYS) delete (parsed as Record<string, unknown>)[key];
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      driverConfigs,
      endpoints: { ...DEFAULT_SETTINGS.endpoints, ...(parsed.endpoints ?? {}) },
      theme: { ...DEFAULT_SETTINGS.theme, ...(parsed.theme ?? {}) },
      computer: normalizeComputerSettings(parsed.computer),
    };
  } catch {
    // 存储损坏时回到默认值，不让 UI 因设置读取失败而白屏
    return { ...DEFAULT_SETTINGS, driverConfigs: migrateDriverConfigs({}) };
  }
}

export function saveSettings(next: DounaiSettings): void {
  const clean = { ...next } as Record<string, unknown>;
  for (const key of LEGACY_KEYS) delete clean[key];
  localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
}
