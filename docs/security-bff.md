# 安全与 BFF 前置条件（前瞻）

> 本文档描述当前 Dounai 的安全边界，以及把三个上游暴露给远程客户端之前必须补齐的能力。
> 当前阶段**不**建议把 8101/8102/8103 暴露到公网。

## 1. 当前边界

| 层 | 现状 | 位置 |
|---|---|---|
| input `:8101` | 默认无 Token；非回环绑定强制要求 `DOUNAI_API_TOKEN` | 输入层仓库 |
| OmniNexus `:8102` | 无内置认证；默认只绑回环，非回环需显式 `allow_insecure_bind` | 模型层仓库 |
| MoodVoice `:8103` | Origin 白名单；无用户认证；单用户 SQLite / 本地媒体 | 语音层仓库 |
| Dounai 代理 | 只允许回环地址，拒绝 `file://`、`ftp://` 和外部主机 | `apps/desktop/src-tauri/src/proxy.rs` |
| Dounai CSP | `connect-src 'self' http://127.0.0.1:*` | `apps/desktop/src-tauri/tauri.conf.json` |
| Dounai 渲染 | 外部文本统一 `textContent`，禁止 `innerHTML` | `apps/web/src/ui/main.ts` |

结论：当前是**单用户、本机、回环**模型。没有用户体系、TLS、限流或跨用户数据隔离。

## 2. 威胁模型

| 威胁 | 当前是否可控 | 说明 |
|---|---|---|
| 局域网/公网直接访问上游端口 | 部分 | 依赖各服务默认绑回环；一旦改成 `0.0.0.0` 就暴露 |
| 未授权调用 TTS / LLM 消耗额度 | 否 | OmniNexus/MoodVoice 无用户认证 |
| 跨用户读取对话、声纹、媒体 | 否 | 三个服务都是单用户 SQLite / 本地文件 |
| 恶意网页跨域调用 | 部分 | MoodVoice Origin 白名单 + CSP；input 依赖 Token |
| 密钥泄漏 | 部分 | 密钥只在上游环境变量；Dounai 不读取、不存储 |
| 日志泄漏对话正文 | 否 | 需在 BFF 层做脱敏审计 |

## 3. 如果要做 BFF

BFF 必须承担：

1. **认证**：至少一个用户级 Token / OAuth，禁止匿名透传；
2. **TLS**：只通过 HTTPS 暴露；
3. **限流与配额**：按用户/接口限流，防止额度被刷；
4. **审计**：记录请求 ID、耗时、错误码，不记录对话正文与密钥；
5. **上游隔离**：input/OmniNexus/MoodVoice 只监听回环或私网；
6. **单用户远程**：优先“一用户一栈”（独立容器/实例），不要共享 SQLite；
7. **多用户**：先做实例隔离，再考虑共享存储；声纹、密钥、媒体、缓存按用户分区；
8. **媒体**：不要把 `audio_ref` 临时路径当永久地址；BFF 负责签名 URL / 鉴权代理。

## 4. 验收清单

- [ ] 未认证请求无法访问任何上游；
- [ ] 非回环监听有显式告警与 Token；
- [ ] 跨用户数据隔离测试（会话、声纹、媒体、缓存）；
- [ ] 日志不含对话正文、密钥、声纹样本；
- [ ] BFF 的 `audio_ref` 有签名/过期策略；
- [ ] 威胁模型评审通过后再开放远程访问。

## 5. 本机自检

```powershell
npm run check:security      # 检查 8101/8102/8103 是否只监听回环
npm run verify:artifacts    # 检查 exe 是否比 HEAD 旧、是否误用旧包
```

这两条命令只做本机检查，不替代上面的 BFF 设计。
