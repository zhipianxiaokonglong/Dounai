/**
 * 提示文案：core 只给 code，中文集中在这里。
 *
 * 这里也是上游错误码 → 用户可读文案的唯一位置。
 */

import type { Notice, NoticeModule } from "@dounai/core";

function moduleUnavailableText(module: NoticeModule): string {
  if (module === "input") return "输入服务未连接，请检查输入层是否已启动。";
  if (module === "llm") return "模型服务未连接，请检查模型层是否已启动。";
  if (module === "output") return "语音服务未连接，本条先只显示文字。";
  return "上游发生降级。";
}

function timeoutText(module: NoticeModule): string {
  if (module === "llm") return "模型响应超时，稍后再试一次。";
  if (module === "input") return "输入处理超时，请重试。";
  return "语音合成超时，本条先只显示文字。";
}

/** 上游业务错误码 → 文案；与旧 `userFacingError` 的输出保持一致。 */
export function formatUpstreamCode(code: string): string {
  switch (code) {
    /* --- 模型 / 厂商（首跑最常见）--- */
    case "NO_PROVIDER_AVAILABLE":
    case "ALL_PROVIDERS_FAILED":
    case "PROVIDER_UNAVAILABLE":
    case "MODEL_UNAVAILABLE":
    case "UNKNOWN_MODEL":
    case "DEFAULT_PROVIDER_REQUIRED":
      return "还没有可用的模型，请先在模型层配置一个厂商密钥（启动器「厂商」页可一键配置）。";
    case "PROVIDER_AUTH":
    case "PROVIDER_TEST_AUTH_FAILED":
      return "模型厂商鉴权失败，请检查密钥是否正确、是否过期。";
    case "PROVIDER_RATE_LIMITED":
      return "模型厂商限流了，稍后再试。";
    case "PROVIDER_TIMEOUT":
    case "PROVIDER_TEST_TIMEOUT":
      return "模型厂商响应超时，稍后再试。";
    case "PROVIDER_TEST_UNREACHABLE":
      return "连不上模型厂商，请检查网络或代理设置。";
    case "PROVIDER_TEST_MODEL_NOT_FOUND":
    case "CUSTOM_MODEL_NOT_FOUND":
      return "厂商不认这个模型名，换一个模型或检查配置。";
    case "PROVIDER_TEST_UNVERIFIED":
      return "这家厂商尚未验证通过，请先在模型层完成一次连接测试。";
    case "PROVIDER_IN_USE":
      return "这个厂商正在被当前会话使用，先切换会话再改。";
    case "SECRET_STORE_ERROR":
      return "模型层的密钥存储出错（可能是密钥格式不对），请检查密钥配置。";
    case "CONFIG_IMPORT_INVALID":
      return "模型层配置导入失败，请检查导入文件格式。";

    /* --- 会话 / 提示词 --- */
    case "SESSION_NOT_FOUND":
      return "这个会话在模型层已不存在，请点「新对话」重新开始。";
    case "PROMPT_NOT_FOUND":
    case "PROMPT_VERSION_NOT_FOUND":
      return "提示词配置不存在，已改用默认人格。";
    case "PROMPT_BUILTIN_PROTECTED":
      return "内置提示词不能删除或改名。";
    case "PROMPT_INVALID":
      return "提示词内容不合规，请修改后再试。";
    case "MESSAGE_NOT_FOUND":
      return "找不到对应消息，可能已被清理。";

    /* --- 输入 / 容量 --- */
    case "INVALID_INPUT":
      return "这条输入格式不对，换一种说法试试。";
    case "UNSUPPORTED_MODALITY":
      return "当前模型不接受这种输入类型（例如纯文本模型收到图片）。";
    case "PAYLOAD_TOO_LARGE":
      return "内容太大了，请压缩或分段发送。";
    case "EVENT_DUPLICATE":
      return "这条消息重复了，已按上一次的结果处理。";

    /* --- 记忆 / 检索（降级项，不阻断对话）--- */
    case "MEMORY_UNAVAILABLE":
    case "MEMORY_TIMEOUT":
    case "MEMORY_BAD_RESPONSE":
      return "记忆模块暂时不可用，本轮不带记忆回答。";
    case "SEARCH_UNAVAILABLE":
    case "SEARCH_NOT_CONFIGURED":
      return "联网检索不可用，本轮只凭模型知识回答。";

    /* --- 中断 --- */
    case "GENERATION_INTERRUPTED":
      return "回答生成到一半中断了，已保留前面的内容。";

    /* --- 语音层（MoodVoice 错误码）--- */
    case "no_ready_provider":
      return "没有可用的语音厂商，本条先只显示文字。";
    case "missing_credentials":
      return "语音厂商缺少密钥，本条先只显示文字。";
    case "content_too_long":
      return "要朗读的文本太长，本条先只显示文字。";
    case "stream_interrupted":
    case "empty_audio":
    case "invalid_response":
      return "语音合成异常，本条先只显示文字。";
    case "provider_error":
    case "http_error":
    case "edge_tts_error":
      return "语音厂商调用失败，本条先只显示文字。";
    case "key_store_unavailable":
      return "语音层的系统凭据库不可用，密钥只在本次会话内有效。";

    /* --- 输入层（小写码）--- */
    case "payload_too_large":
      return "内容太大了，超过了输入层的单次上限。请裁剪或压缩后重试。";
    case "unsupported_media":
      return "输入层不支持这种文件格式。图片用 PNG / JPEG / WebP，音频用 WAV / MP3 / M4A。";
    case "invalid_input":
    case "invalid_request":
      return "输入内容不符合要求，请检查后重试。";
    case "unauthorized":
      return "输入层要求鉴权但凭证无效。请检查输入层的 API 令牌配置。";
    case "forbidden_origin":
      return "输入层拒绝了这次请求的来源（域名白名单未通过）。请检查输入层的来源配置。";
    case "privacy_disabled":
      return "输入层的隐私模式已关闭相关能力，本次内容未上传。请到输入层控制台确认隐私设置。";
    case "consent_required":
      return "这次操作需要先获得你的授权（语音/摄像头等），当前未授权，已中止。";
    case "provider_unavailable":
      return "输入层依赖的厂商服务暂时不可用，稍后再试。";
    case "conflict":
      return "输入层状态冲突（可能上一次请求尚未完成），稍后重试。";
    case "not_found":
      return "输入层找不到对应的资源（可能是媒体已过期或被清理）。";

    /* --- 语音层补充 --- */
    case "invalid_event":
      return "语音层收到了不合法的事件内容，本条只显示文字。";
    case "unsupported_format":
      return "语音层不支持该音频格式，本条只显示文字。";
    case "unknown_provider":
      return "语音层配置的厂商不存在或已删除，请到语音层控制台重新选择。";
    case "timeout":
      return "语音合成超时，本条先只显示文字。";
    case "cache_write_failed":
    case "cache_error":
      return "语音缓存读写失败（不影响本次内容），本条仍可正常显示文字。";
    case "internal_error":
      return "上游内部错误，稍后再试；若持续出现请查看该模块日志。";

    /* --- 代理 / 开发模式 --- */
    case "origin_not_allowed":
      return "上游拒绝了跨域请求，请通过桌面应用运行（详见排障文档）。";

    default:
      return "上游服务返回了错误，稍后重试。";
  }
}

export function formatNotice(notice: Notice): string {
  switch (notice.code) {
    case "module_unavailable":
      return moduleUnavailableText(notice.module);
    case "timeout":
      return timeoutText(notice.module);
    case "upstream_rejected":
      return formatUpstreamCode(String(notice.params?.upstreamCode ?? ""));
    case "contract_error":
      return "上游返回的数据格式异常，已降级显示。";
    case "input_degraded":
      return "语音转写或声纹不可用，已按文字处理。";
    case "output_degraded":
      return "语音合成降级，本条只显示文字。";
    case "audio_unavailable":
      return "语音暂不可用，本条只显示文字。";
    case "image_not_supported":
      return (
        "当前模型不支持图片输入，这张图不会被读取。\n" +
        "请在设置里换一个「可看图」的模型（面板顶部模型下拉里会标注），" +
        "或在启动器「厂商」页为模型层接入一个视觉模型。"
      );
    case "image_type_unsupported":
      return "图片类型无法识别，换一张 PNG / JPEG / WebP 再试。";
    case "image_too_large":
      return (
        `图片太大（约 ${notice.params?.sizeMb ?? "?"} MB，单张上限约 ` +
        `${notice.params?.maxMb ?? "?"} MB）。请裁剪或压缩后重试——` +
        "我没有自动压缩，因为压缩会降低图内文字的识别效果。"
      );
    case "asr_empty":
      return "没有听到语音内容，请再说一次，或改用文字输入。";
    case "asr_unavailable":
      return (
        "语音转写不可用（输入层没有可用的转写能力）。可以改用文字输入，" +
        "或在启动器「厂商」页为输入层配置带转写能力的厂商。"
      );
    case "prompt_stale":
      return `提示词配置「${notice.params?.profile ?? ""}」已不存在，本轮改用默认人格。`;
    case "computer_unavailable":
      return (
        "电脑操作模块（DexKit）还没启用，所以我现在不能替你点鼠标。\n" +
        "聊天和看图仍然正常。需要动手时，请在设置里启用电脑操作能力。"
      );
    case "computer_failed":
      return "这次电脑操作没走完，我已经停手了。可以再说一次或换个说法重试。";
    case "unknown_error":
      return "出了点问题，稍后重试。";
    default:
      return "上游服务返回了错误，稍后重试。";
  }
}
