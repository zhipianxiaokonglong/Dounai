# VTube Studio 协议 spike 记录

> 日期：2026-11-28
> 状态：**未完成实时验证**。VTS 已安装，但 API 关闭、token 为空；本轮不把它接入产品。

## 1. 本机事实

| 项 | 值 |
|---|---|
| 版本 | 1.35.10 |
| 安装 | `E:\SteamLibrary\steamapps\common\VTube Studio` |
| API 端口 | 8001 |
| Start API | `Config_StartAPI=False` |
| Live2D API | `Config_Live2DAPI_On=False` |
| token | 空 |
| 摄像头 | 无；日志显示跳过 webcam 枚举 |

## 2. 无摄像头的影响

- VTS 仍可运行、加载模型、播放 idle/表情/动作；
- VTS 自身 face tracking 不可用；
- 口型只能由 Dounai 注入 `ParamMouthOpenY`；
- `VtsOutput` 当前硬编码 `faceFound: true`，需要实测 `true / false / 不传` 三种行为。

## 3. Spike 待办

1. 启动 VTS，在设置中开启 Start API（端口 8001）。
2. 完成插件授权，拿 token。
3. 验证 `AuthenticationResponse`；当前 `VtsOutput` 只发请求、不等待响应，可能假连接。
4. 验证 `InjectParameterDataRequest` 的 `faceFound` 三种取值。
5. 验证 `ExpressionActivationRequest` / `ModelLoadRequest`。
6. 把结论写入本文件。

## 4. 当前代码

`apps/web/src/avatar/output/vts.ts` 已有：

- WebSocket 连接
- AuthenticationRequest
- `InjectParameterDataRequest` 口型
- ExpressionActivationRequest
- ModelLoadRequest

但**未注册到 registry、未进设置页、未实时验证**。

## 5. 产品决策（P3）

- LVE：官方无 `SetParameter`，不做口型；
- VTS：有参数注入，但依赖 API/token，且无摄像头行为待验证；
- 内置 Web Live2D：进程内、全参数、跨平台，长期最可控；
- **如果口型是硬需求，优先内置 Web Live2D，而不是继续加外部 viewer。**
