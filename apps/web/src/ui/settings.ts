/**
 * 本地设置。
 *
 * 隐私约束：设置里**不**保存任何 API 密钥——密钥只存在于上游模块自己的环境变量里。
 * 这里只存端点地址、形象选择与外观偏好。
 */

export interface DounaiSettings {
  endpoints: {
    input: string;
    llm: string;
    output: string;
  };
  /** 形象渲染器 id；见 src/avatar/types.ts */
  avatarRenderer: string;
  /** 形象输出驱动：内置 logo / Live2DViewerEX */
  avatarDriver: "logo" | "lve";
  /** LVE 本地 WebSocket 地址 */
  lveUrl: string;
  /** LVE 模型 .model.json 绝对路径；留空表示不主动切换 */
  lveModelFile: string;
  /** AvatarState -> LVE motion */
  lveStateMotions: Record<string, string>;
  /** talking 期间循环动作 */
  lveTalkingMotions: string[];
  /** 语义动作 id -> LVE motion（模型层旁路输出） */
  lveActionMotions: Record<string, string>;
  /** Emotion -> LVE expId */
  lveExpressionMap: Record<string, number>;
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
  /** 全局唤起快捷键（展示用；实际注册在主进程） */
  hotkey: string;
}

const STORAGE_KEY = "dounai.settings.v1";

export const DEFAULT_SETTINGS: DounaiSettings = {
  endpoints: {
    input: "http://127.0.0.1:8101",
    llm: "http://127.0.0.1:8102",
    output: "http://127.0.0.1:8103",
  },
  avatarRenderer: "logo",
  avatarDriver: "logo",
  lveUrl: "ws://127.0.0.1:10086/api",
  lveModelFile: "",
  lveStateMotions: {
    default: "idle",
    wakeup: "tap",
    thinking: "idle",
    talking: "tap",
    emotion: "tap",
    degraded: "idle",
  },
  lveTalkingMotions: ["tap", "idle"],
  lveActionMotions: {
    comfort: "tap",
    nod: "tap",
    wave: "tap",
    shy: "tap",
  },
  lveExpressionMap: {
    neutral: 0,
    joy: 1,
    excitement: 1,
    comfort: 0,
    tenderness: 0,
    calm: 0,
    sadness: 3,
    apology: 3,
    encouragement: 1,
    surprise: 4,
    frustration: 3,
    anger: 3,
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
  hotkey: "Ctrl+Alt+D",
};

export function loadSettings(): DounaiSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<DounaiSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      endpoints: { ...DEFAULT_SETTINGS.endpoints, ...(parsed.endpoints ?? {}) },
      theme: { ...DEFAULT_SETTINGS.theme, ...(parsed.theme ?? {}) },
      lveStateMotions: {
        ...DEFAULT_SETTINGS.lveStateMotions,
        ...(parsed.lveStateMotions ?? {}),
      },
      lveActionMotions: {
        ...DEFAULT_SETTINGS.lveActionMotions,
        ...(parsed.lveActionMotions ?? {}),
      },
      lveExpressionMap: {
        ...DEFAULT_SETTINGS.lveExpressionMap,
        ...(parsed.lveExpressionMap ?? {}),
      },
    };
  } catch {
    // 存储损坏时回到默认值，不让 UI 因设置读取失败而白屏
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(next: DounaiSettings): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
}
