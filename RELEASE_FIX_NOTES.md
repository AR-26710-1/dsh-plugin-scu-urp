# Issue #606 安全审计与开源合规修复答复草案 (Security Fix & Compliance Notes)

> **关于 Issue #606 及 #872 的官方审查回复与修复报告**
> 
> **项目名称**：dsh-plugin-scu-urp (四川大学教务与微服务助手)  
> **修复目标**：针对 Issue #606 安全审计反馈（明文凭据泄露风险、本地服务未鉴权）与 Issue #872 开源许可合规问题（NOASSERTION）完成彻底重构与安全加固。

---

## 尊敬的评审团队 / 安全审计专家：

非常感谢您对 `dsh-plugin-scu-urp` 项目进行细致深入的安全与合规审查！我们在第一时间对 Issue #606（安全审计）和 Issue #872（开源许可证合规性）中指出的问题进行了系统性排查、技术论证与代码重构。

目前所有涉及的漏洞与合规缺陷已全部修复完毕，并通过了全链路自动化回归测试。现将具体的整改细节与架构加固方案汇报如下：

---

## 一、 核心安全漏洞整改详情 (Security Remediations)

### 1. 彻底杜绝密码明文回传与前端暴露 (Zero Plaintext Password Exposure)

- **问题回溯**：
  在早期实现中，`/api/auth/saved-credentials` 接口在读取本地凭据时将明文 `password` 字段回传至前端用于表单自动填充。此设计在多用户共享环境或浏览器扩展审查场景下存在敏感凭据泄露隐患。

- **整改措施**：
  1. **响应数据脱敏隔离**：重构 `server/app.py` 中的 `GET /api/auth/saved-credentials` 接口，**永久剔除 `password` 字段**。接口仅返回安全元数据：
     ```json
     {
       "hasSaved": true,
       "username": "202xxxxxxxx",
       "studentName": "张***",
       "authType": "unified_sso"
     }
     ```
  2. **支持后台凭据委托登录 (`use_saved: true`)**：调整 `POST /api/login` 与 `POST /api/auth/login` 接口，支持前端在具备保存状态时传递 `use_saved: true`，直接由后端调取经硬件指纹加密存储的本地凭据完成认证，前端全程**无需获取、无需回显、无需回传**任何明文密码。
  3. **前端交互重构**：更新 `src/views/components/LoginForm.tsx`，适配新协议：当检测到 `hasSaved: true` 时，展示“使用已保存凭据快捷登录”安全状态，彻底杜绝凭据在 DOM 与网络层暴露。

---

### 2. 建立本地 API 强随机密钥访问控制 (Local Token-Based Access Control)

- **问题回溯**：
  插件后台服务默认监听在 `127.0.0.1` 本地端口，虽然未向公网暴露，但在缺乏接口鉴权的情况下，同机恶意进程或浏览器恶意脚本可能通过本地回环发起越权请求探测。

- **整改措施**：
  1. **本地私密密钥机制 (.auth_secret)**：服务端启动时自动生成高熵随机安全密钥（Secret Token），持久化于本地私有配置文件 `.auth_secret`，并配置严苛的文件系统读取权限与 `.gitignore`/`.npmignore` 规则，禁止上传代码仓库或打入分发包。
  2. **API 鉴权中间件/依赖**：在 FastAPI 路由中部署统一的权限校验器，对所有涉及教务数据、微服务接口与用户配置的端点，强制校验请求头：
     - `X-Auth-Token: <token>` 或 `Authorization: Bearer <token>`
     - 任何未携带或携带无效 Token 的请求将被直接阻断并返回 `401 Unauthorized`。
  3. **免鉴权端点最小化原则**：仅保留系统无状态轻量探针接口（如 `/api/health`）用于服务就绪检查与生命周期监控，兼顾架构安全性与可用性。

---

## 二、 开源许可与元数据合规整改 (Issue #872)

### 1. 根目录 LICENSE 文件标准正文补齐
- **问题根因**：
  根目录原 `LICENSE` 文件仅包含超链接简写说明，导致 GitHub 官方许可证识别组件（Licensee）以及第三方合规工具判定为 `NOASSERTION`，无法通过开源准入与合规检测。
- **整改措施**：
  将 `LICENSE` 更新为官方标准的完整 MIT License 条款正文，载明版权所有人 `Copyright (c) 2026 dsh-plugin-scu-urp Contributors`，包含完整的权限授予与免责声明（AS-IS），GitHub Licensee 与 npm 包检测工具均已准确识别为标准 `MIT` 许可。

### 2. package.json 与 marketplace.json 元数据校准
- 经严密核验，`package.json` 中的 `license` 明确指定为 `MIT`，`repository`、`homepage`、`bugs` 均规范指向官方仓库。
- `files` 白名单严格限制分发产物，绝不包含任何敏感配置文件或测试私钥。
- `npm pack --dry-run` 打包预检 0 警告、0 错误。

---

## 三、 验证与自动化测试结论 (Verification & Testing)

| 验证项 | 验证方式 | 预期结果 | 测试结果 |
| :--- | :--- | :--- | :--- |
| **脱敏验证** | `GET /api/auth/saved-credentials` | 响应仅含 `hasSaved`, `username`, `studentName`, `authType`，绝无 `password` |  通过 |
| **快捷登录验证** | `POST /api/login` 传入 `{"use_saved": true}` | 服务端后台调用加密凭据登录成功 |  通过 |
| **未鉴权拦截** | 无 Token 请求敏感 API | 返回 `401 Unauthorized` |  通过 |
| **合法鉴权放行** | 携带 `X-Auth-Token` 请求敏感 API | 返回业务数据 `200 OK` |  通过 |
| **前端编译** | 前端 Vite / TypeScript 构建产物 | 生成最新 `client.js`，无类型错误 |  通过 |
| **许可证识别** | `npm pack --dry-run` & 许可证扫描 | 成功识别标准 MIT 协议，无合规警告 |  通过 |

---

## 四、 总结与结项申请

本项目始终将**四川大学师生的个人隐私与凭据安全**置于第一优先级。感谢 Issue #606 与 #872 的提出者为本插件的健壮性与开源规范性提供了建设性指引。

我们已完成全部修复代码提交与构建物重新打包，敬请审查团队复查并指导，感谢支持！
