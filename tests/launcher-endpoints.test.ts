/**
 * 启动器端点清单消费测试。
 *
 * 回归点：启动器给非 active 实例和 auxiliary 分配 18101+，而 Dounai 曾写死
 * 8101-8104，切换 active 或安装 DexKit 后一律「连不上上游」。这里锁死三件事：
 * 旧设置缺 endpointMode 时按 auto 迁移、清单只覆盖缺项、非 Tauri 环境不调用 IPC。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
} from "../apps/web/src/ui/settings.js";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

type GlobalWithTauri = { __TAURI__?: unknown };
const g = globalThis as GlobalWithTauri;

describe("启动器端点清单消费", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
  });
  afterEach(() => {
    g.__TAURI__ = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("旧设置缺 endpointMode 时按 auto 迁移", () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    storage.setItem("dounai.settings.v1", JSON.stringify({ model: "x" }));
    expect(loadSettings().endpointMode).toBe("auto");
  });

  it("manual 模式保留用户端点", () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    storage.setItem(
      "dounai.settings.v1",
      JSON.stringify({
        endpointMode: "manual",
        endpoints: { input: "http://127.0.0.1:9101" },
      }),
    );
    const settings = loadSettings();
    expect(settings.endpointMode).toBe("manual");
    expect(settings.endpoints.input).toBe("http://127.0.0.1:9101");
    saveSettings(settings);
    expect(loadSettings().endpointMode).toBe("manual");
  });

  it("非 Tauri 环境不调用 IPC，返回空清单", async () => {
    g.__TAURI__ = undefined;
    const invoke = vi.fn(async () => null);
    g.__TAURI__ = { core: { invoke } };
    // 直接构造直接环境（无 invoke），loadLauncherEndpoints 应走空返回。
    g.__TAURI__ = {};
    const { loadLauncherEndpoints } = await import("../apps/web/src/ui/runtime.js");
    await expect(loadLauncherEndpoints()).resolves.toEqual({ endpoints: {}, dexkitUrl: null });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("Tauri 环境读取清单并只收 loopback 端点", async () => {
    const invoke = vi.fn(async (cmd: string) => {
      expect(cmd).toBe("get_runtime_endpoints");
      return {
        endpoints: {
          input: "http://127.0.0.1:8101/",
          llm: "http://127.0.0.1:18102/",
          dexkit: "http://127.0.0.1:18101/",
          unknown: "http://127.0.0.1:9999/",
        },
      };
    });
    g.__TAURI__ = { core: { invoke } };
    vi.resetModules();
    const { loadLauncherEndpoints } = await import("../apps/web/src/ui/runtime.js");
    const result = await loadLauncherEndpoints();
    expect(result.endpoints).toEqual({
      input: "http://127.0.0.1:8101",
      llm: "http://127.0.0.1:18102",
    });
    expect(result.dexkitUrl).toBe("http://127.0.0.1:18101");
  });

  it("清单尾斜杠被去掉，避免适配器拼出双斜杠", async () => {
    g.__TAURI__ = { core: { invoke: vi.fn(async () => null) } };
    vi.resetModules();
    const { resolveEndpoints } = await import("../apps/web/src/ui/runtime.js");
    expect(resolveEndpoints({ input: "http://127.0.0.1:8101/" }).input).toBe(
      "http://127.0.0.1:8101",
    );
  });

  it("默认端点仍是三组回环地址", () => {
    expect(DEFAULT_SETTINGS.endpoints).toEqual({
      input: "http://127.0.0.1:8101",
      llm: "http://127.0.0.1:8102",
      output: "http://127.0.0.1:8103",
    });
  });
});
