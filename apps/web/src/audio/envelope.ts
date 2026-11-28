/**
 * 音频包络：从正在播放的 `<audio>` 取时域数据，计算 0..1 的说话电平。
 *
 * 关键约束：**不接管 `<audio>` 的输出**。
 * 这里只用 `captureStream()` 复制一条分析流，AnalyserNode 不连接 destination，
 * 因此不会改变音量、设备，也不会出现双声；不支持 captureStream 的环境回退正弦波。
 */

export interface AudioEnvelope {
  /** 当前电平 0..1；静音时为 0。 */
  level(): number;
  /** 用户手势后恢复 AudioContext。 */
  resume(): Promise<void>;
  close(): void;
}

/** 时域字节（128 为静音中心）→ RMS → 0..1。 */
export function rmsLevel(data: Uint8Array, gain = 3): number {
  if (data.length === 0) return 0;
  let sum = 0;
  for (const value of data) {
    const centered = (value - 128) / 128;
    sum += centered * centered;
  }
  const rms = Math.sqrt(sum / data.length);
  const scaled = rms * gain;
  return Number.isFinite(scaled) ? Math.min(1, Math.max(0, scaled)) : 0;
}

export function createAudioEnvelope(audio: HTMLAudioElement): AudioEnvelope | null {
  const capture = (
    audio as HTMLMediaElement & { captureStream?: () => MediaStream }
  ).captureStream;
  if (typeof capture !== "function") return null;

  const AudioContextCtor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextCtor) return null;

  try {
    const stream = capture.call(audio);
    const context = new AudioContextCtor();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);
    // 不连接 destination：只分析，不参与播放。

    const data = new Uint8Array(analyser.fftSize);
    return {
      level(): number {
        analyser.getByteTimeDomainData(data);
        return rmsLevel(data);
      },
      async resume(): Promise<void> {
        if (context.state === "suspended") await context.resume();
      },
      close(): void {
        try {
          source.disconnect();
          analyser.disconnect();
        } catch {
          // 已断开时忽略
        }
        void context.close().catch(() => undefined);
      },
    };
  } catch {
    return null;
  }
}
