# 川大教务助手 (SCU URP Assistant · Tauri 2 桌面端 / 独立 MCP / DSH 插件)

[![Tauri 2](https://img.shields.io/badge/Tauri_2-Desktop_App-24C8DB.svg)](src-tauri/Cargo.toml)
[![MCP Server](https://img.shields.io/badge/MCP-21_Tools_(Rust)-orange.svg)](mcp/README.md)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek_Harness-Compatible-blue.svg)](https://github.com/deepseek-ai)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

面向四川大学综合教务系统（URP）与校园微服务打造的一站式智慧教务助手。自 **v2.0.0** 起支持三种独立运行形态：

1. **🖥️ 独立 Windows 桌面端（Tauri 2 + 免安装便携 Python）**：开箱即用，无需手动装 Python 与依赖，支持系统托盘常驻、Windows Job Object 进程回收、深/浅色主题自动跟随与端口冲突自动避让。
2. **🤖 独立 Rust MCP Server（`scu-mcp.exe`，21 个 `scu_*` 工具）**：通过标准 `stdio` 接入 Claude Desktop、Cursor、Antigravity、Windsurf 等主流 AI 客户端，支持 `SCU_MCP_ALLOW_WRITE` 默认只读保护开关，并在桌面端设置页内置 **「AI 一键导入」** 提示词。
3. **🔌 原 DeepSeek Harness (DSH) 插件 100% 向后兼容**：保留 `index.js`、`client.js` 与 `package.json` 插件入口，既可单独装桌面端，也可在 DSH 中共存使用。

---

## 🚀 快速开始

### 形态一：独立 Windows 桌面客户端（推荐，开箱即用）

1. 前往 [GitHub Releases](https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases) 下载 `SCU-URP-Assistant_2.0.6_x64-setup.exe` 并安装。
2. 双击桌面 **「川大教务助手」** 启动，进入「设置」（快捷键 `8`）支持**微信扫码**或**统一身份认证学号密码**登录（凭据经 Windows DPAPI 加密存储在 `%APPDATA%\scu-urp\`）。
3. **源码打包便携运行时与安装包**（开发者可选）：
   ```powershell
   npm install
   npm run build:web
   powershell -ExecutionPolicy Bypass -File scripts/package-python.ps1
   cargo build --release --manifest-path mcp/Cargo.toml --target x86_64-pc-windows-msvc
   Copy-Item mcp\target\x86_64-pc-windows-msvc\release\scu-mcp.exe src-tauri\resources\scu-mcp.exe -Force
   npx @tauri-apps/cli@2 build --bundles nsis --target x86_64-pc-windows-msvc
   ```
   > 可选开启桌面端应用内签名自动更新：构建前注入 `SCU_UPDATER_PUBKEY`（minisign Base64 公钥）与 `TAURI_SIGNING_PRIVATE_KEY` 并在发布时附带 `latest.json` 清单；未启用签名的构建包检测到新版本时会自动优雅降级为「直接下载新版安装包」。

### 形态二：外部 AI Agent 接入（MCP Server）

- **最简单方式**：打开桌面端「设置 → MCP 外部 Agent 接入」，切换至 **「AI 一键导入」** 标签，点击 **「复制 AI 导入提示词」** 并直接发送给你的 AI 客户端（Claude / Cursor / Antigravity / Windsurf 等）即可自动完成配置。
- **手动配置与只读保护**：默认 `SCU_MCP_ALLOW_WRITE=false`（自动拦截充值下单、校园网设备下线、待办增删改 4 个写工具，仅开放 17 个只读查询工具），详细环境变量与 21 个工具清单见 [mcp/README.md](mcp/README.md)。

---

### 形态三：DeepSeek Harness 插件方式零 — 通过 DSH 插件市场 / npm 一键安装（推荐）

- **DSH 插件市场索引源（可视化安装/升级）**：打开 DeepSeek Harness → **插件** → 在**实验性插件**下开启**自定义插件索引**，切至**发现**标签页 → **添加索引源**，填入：
  ```text
  https://ar-26710-1.github.io/dsh-plugin-scu-urp/index.json
  ```
  添加后即可在发现页搜索 **四川大学教务与微服务助手** 并一键安装或升级版本。
- **命令行一键安装**：
  ```powershell
  # 通过 npm 公开源安装（发布至 npm 后可用）
  dsh plugin --profile web add dsh-plugin-scu-urp

  # 或直接通过 GitHub 仓库安装
  dsh plugin --profile web add github:AR-26710-1/dsh-plugin-scu-urp
  ```
  > 提示：插件首次启动后仍需准备 Python 3.11/3.12 环境及 `server/requirements.txt` 依赖（推荐 `server/.venv`），也可使用下述 AI 一句话安装方式自动配齐依赖。

### 形态三：DeepSeek Harness 插件方式一 — AI 一句话自动安装（DSH 用户）

直接打开 **DeepSeek Harness**，将下面这段提示词发送给 AI，即可自动完成仓库克隆、Python 虚拟环境依赖配置以及插件安装：

```text
请帮我安装四川大学教务插件：先将仓库 https://github.com/AR-26710-1/dsh-plugin-scu-urp.git 克隆到本地，然后在仓库的 server 目录下创建 .venv 虚拟环境（Python 3.11 或 3.12）并安装 server/requirements.txt 中的依赖，最后调用 plugin_manager 的 install_bundle 工具安装该插件目录并确认生效。
```

> 如果你已经手动下载或克隆了本仓库，也可以直接向 AI 发送：
> ```text
> 请帮我为 <插件本地绝对路径> 配置 server/.venv 虚拟环境并安装 server/requirements.txt 依赖，然后调用 plugin_manager 的 install_bundle 安装该插件并验证生效。
> ```

### 方式二：手动安装与启动

**环境要求**：已安装 DeepSeek Harness、Git 与 Python 3.11 / 3.12。

1. **克隆仓库**
   ```bash
   git clone https://github.com/AR-26710-1/dsh-plugin-scu-urp.git
   cd dsh-plugin-scu-urp
   ```

2. **安装 Python 后端依赖（推荐在 `server/.venv` 中安装）**
   - Windows (PowerShell)：
     ```powershell
     cd server
     py -3.12 -m venv .venv
     .\.venv\Scripts\pip install -r requirements.txt
     ```
   - macOS / Linux：
     ```bash
     cd server
     python3 -m venv .venv
     ./.venv/bin/pip install -r requirements.txt
     ```

3. **安装插件到 DeepSeek Harness**
   - 在 DeepSeek Harness 中让助手通过 `plugin_manager` 的 `install_bundle` 工具安装本仓库目录的绝对路径（请勿手动修改 profile 下的配置文件）。

4. **本地后端运行说明（默认自动托管，无需手启）**
   - 插件激活后会自动在后台探测 `server/.venv` 或系统 Python 环境并异步拉起本地服务（`http://127.0.0.1:48080`），也支持通过环境变量 `SCU_PYTHON_BIN` 指定自定义 Python 可执行文件路径。
   - 如需手动启动或排查日志，可在项目根目录双击运行 `start.bat`（Windows）或执行 `python server/app.py`（运行日志位于 `server/data/daemon.log`）。

### 🔄 DSH 老用户升级指南（v1.x / v2.0.x → v2.0.6）

1. **AI 一句话无痛升级**
   - 本次 `v2.0.6` 新增选课界面课程属性/课程类别混合筛选与免关键词浏览全量课程、修复 Tauri 2 桌面端 CSP 样式拦截与抢课账号限流全局急停，并新增后端父进程看门狗、源码指纹检测与三端一键平滑重启（`npm run reload` / `start.bat --restart`），直接打开 DeepSeek Harness 发送以下提示词即可自动拉取更新并重装插件：
     ```text
     请帮我更新四川大学教务插件：进入插件本地仓库目录执行 git pull origin main，然后调用 plugin_manager 的 install_bundle 工具重新安装该插件目录并确认生效。
     ```
   - 如需手动升级，可在原插件仓库根目录执行 `git pull origin main`，随后在 DSH 中通过 `plugin_manager` 重新 `install_bundle` 该目录即可。
2. **更新后必须彻底重启 DeepSeek Harness**
   - 因 `v2.0.1` 同步更新了 Host 端（`index.js`）与前端（`client.js`）的安全握手逻辑，仅热重载或刷新界面不足以生效，请**彻底退出并重启 DeepSeek Harness**。
3. **升级 DSH `v0.3.0-rc.2+` 的顺序建议**
   - 建议**先将本插件升级至 `v2.0.1`**（或与 DSH 同步升级），再将 DeepSeek Harness 升级到 `v0.3.0-rc.2` 及以上版本；否则旧版插件在 DSH 新版路由鉴权围栏下会触发握手 `403`。
4. **可与独立桌面版和平共存**
   - Tauri 桌面端的数据与凭据独立保存在 `%APPDATA%\scu-urp\`，且启动时若检测到 `48080` 端口已被 DSH 插件占用，会自动避让切换端口（如 `48081`），**无需卸载原 DSH 插件**即可同时使用。

### 首次登录与使用

- **抽屉看板**：点击 DeepSeek Harness 左侧栏的**川大教务处**图标即可展开面板；前往【账号与凭据】，支持**微信扫码一键登录**（对接竹云统一身份认证，免输密码）或**学号密码登录**，勾选记住凭据即可实现本地加密持久化与后台心跳保活。
- **智能抢课**：切换到抽屉中的【智能抢课】选项卡，按选课阶段搜索课程或直接输入课程号/课序号入队，支持设置优先级、互斥备选组与定时开抢，一键启动后即可后台自动轮询并实时查看 SSE 抢课日志。
- **对话唤醒**：在主对话框直接用自然语言提问即可唤醒对应工具，例如：
  - “帮我查一下今天的课表，顺便导出本学期日历”
  - “看看我目前的保研必修均分和培养方案还缺多少学分”
  - “查一下望江校区今天下午 5-6 节哪里有空闲自习室”
  - “看看宿舍空调还剩多少电费，以及校园网现在连了几台设备”

---

## 🌟 核心功能一览

### 1. 🎯 全阶段智能抢课引擎（核心亮点）
- **全阶段覆盖与精准添课**：完整支持川大 URP **方案选课**、**系任选课**、**校任选课**与**自由选课**四大阶段；支持关键词检索添加，也可直接输入课程号 + 课序号快速入队。
- **定时开抢与倒计时拉起**：支持精确到秒的定时抢课任务（`HH:MM:SS` 或 `YYYY-MM-DD HH:MM:SS`），实时倒计时，到点自动唤醒引擎开抢。
- **优先级队列与互斥备选组（Group ID）**：支持队列上下调序与状态监控（待抢 / 轮询中 / 已抢中 / 已熔断 / 已取消）；为同类备选课程设置相同分组号后，**同组任意一门抢课成功其余自动取消**，避免重复占课。
- **离线验证码识别 & 动态 Token**：自动解析动态安全 Token 与专业方案号，配合本地 `ddddocr` 离线识别选课验证码，全程无需人工值守。
- **二次核实防误报 + 限流与熔断保护**：
  - 提交选课后自动执行**真实已选课二次核实**（`verify_enrollment`），彻底杜绝假成功误报；
  - 内置可调基础轮询间隔 + 随机抖动（Sleep + Jitter）防高频风控；
  - 具备**连续失败安全熔断机制**，防止异常死循环导致账号风险。
- **后台守护与 SSE 实时日志流**：独立后台守护线程持续轮询，前端通过 SSE 实时流式推送抢课日志（断线自动降级轮询），实时统计耗时、尝试次数与成功数，任务队列本地持久化。

### 2. 📅 高颜值课表 & 手机日历三模同步
- **日历网格 / 日程清单双模**：支持 1~20 周及全学期切换，今日课程自动高亮。
- **双校区作息对齐**：区分**望江/华西校区**与**江安校区**作息表，显示分钟级精确起止时间。
- **手机日历三模直导**：支持**局域网手机扫码直导**（iOS / Android / 鸿蒙免传文件）、**标准 `.ics` 下载**，以及 **Android 有线/无线 ADB 一键直写系统日历**（自动按需获取官方 ADB、防重入库、适配 ColorOS `force_reminder` 强响铃与受限机型自动降级兜底）。因川大校园网存在终端隔离，局域网扫码直导与无线调试推荐电脑连接手机热点或同一私有路由器使用。

### 3. 📝 课程随堂备忘与作业待办
- **课程卡片动态角标**：有未完成待办的课程会在右上角直观展示徽章提示（如 `1待办`）。
- **课程内与总览双入口**：支持在课程卡片内管理作业/备忘，也可在顶部【作业待办】汇总全学期任务，支持按状态筛选。
- **双向持久化与 Agent 联动**：`localStorage` 与后端 `data/todos.json` 双向同步，同时支持在对话中直接让 AI 查询、添加或更新待办。

### 4. 📊 培养方案全景大纲 & 均分/GPA 预测模拟器 (What-If)
- **培养方案智能对齐**：自动对接所在院系、年级与专业培养方案大纲，展示当前毕业要求学分完成进度条。
- **三态课程全景穿透**：归档**已修已出分课程**（支持勾选“假设刷分”模拟重修）、自动带入**在读修读中课程**（滑块拖拽/输入预期分数）、前瞻**方案待修读课程**（一键加入模拟测算）。
- **双轨实时测算**：实时联动计算**未来预期总加权均分**与**未来保研必修均分**，呈现 $\pm\Delta$ 变动徽章，并支持 80/85/90/95 分一键批量预设。

### 5. 📈 成绩分析与成绩单导出
- **加权 GPA 与均分自动核算**：五级等级制（A/A-/B+...）与百分制双轨折算。
- **保研口径一键切换**：在“全部修读”与“必修成绩（保研标准）”之间实时切换，支持一键导出个人成绩单表格（Excel/CSV）。

### 6. 🏫 空闲教室与自习室查询
- **双校区作息自适应**：望江（08:00 起）与江安（08:15 起）时刻表毫秒级切换。
- **多维图形化筛选**：支持全天/上午/下午/晚上 4 个大时段以及 1~12 节双行微型时间胶囊筛选，结合全天占用矩阵条查看连续空闲节次、座位容量及空调/研讨桌配置。

### 7. 🕒 考试日程、考风考纪辅助答题与考场指引
- **考风考纪同步答题与规章提醒**：自动同步川大教务处考风考纪测试题库与官方考务规定原文，支持手动自测或「智能填入答案并显示规章」辅助核对提交解锁。
- **完整考场明细与自主考试管理**：展示期末及阶段性考试倒计时、校区教学楼考室与座位号；支持手动添加、编辑与删除学院自主安排/随堂考试，并一键导出考试日程（默认考前 1 天 + 1 小时双提醒）或扫码/ADB 同步至手机日历。

### 8. 🏢 校园微服务一站式大厅
- **宿舍电费监控与充值**：一次查询同时获取宿舍**空调电费**与**照明电费**实时剩余度数、历史用电趋势，支持跨校区/跨楼栋换房绑定及电费充值下单（技术协议详见 [ELECTRICITY_SPEC.md](ELECTRICITY_SPEC.md)）。
- **校园一卡通**：查询实体卡实时余额、今日支出、消费流水明细及自动记账汇总。
- **校园网终端管理**：查看在线终端设备列表、并发连接配额及 IP/MAC，支持远程下线指定设备以释放并发连接数。
- **更多校园查询**：集成校车时刻表、校园失物招领、图书馆借阅信息以及微服应用广场查询。

### 9. 🔐 微信扫码免密登录、心跳保活与极速缓存
- **原生微信扫码登录**：完整对接川大竹云 IDaaS `scdxwechat` 与微信开放平台 OAuth2 扫码协议，在面板内直接扫码免密授权，同时支持学号密码登录。
- **加密持久化与自动保活**：登录凭证基于本地硬件加密安全保存，配合后台每 10 分钟静默心跳探针与断线重连，长期免重复登录。
- **SWR 毫秒级秒开**：采用 Stale-While-Revalidate 缓存策略，切换 Tab 0ms 首屏秒开并在后台静默增量刷新，断网或教务维护时自动展示离线快照。

---

## 🤖 对话 Agent 工具清单 (Cordis Tools)

插件在 DeepSeek Harness 中注册了以下 20 个核心工具，可在主对话框通过自然语言直接调用：

| 分类 | 工具名称 | 功能说明 |
| :--- | :--- | :--- |
| **教务与学业** | `scu_get_schedule` | 查询个人课表与今日日程 |
| | `scu_get_grades` | 查询成绩、各学期统计与保研 GPA |
| | `scu_get_study_plan` | 查询培养方案进度、毕业总学分与待修课程 |
| | `scu_get_exams` | 查询考试安排、考室与座位号 |
| | `scu_get_free_classrooms` | 查询指定校区、教学楼与时段的空闲自习室 |
| | `scu_export_calendar` | 导出全学期课表为手机日历文件（`.ics`） |
| **待办管理** | `scu_get_todos` | 获取课程随堂备忘与作业待办列表 |
| | `scu_add_todo` | 新增课程作业或备忘待办事项 |
| | `scu_update_todo` | 更新待办完成状态或内容 |
| **宿舍电费** | `scu_get_electricity` | 查询宿舍空调与照明实时剩余电费及房间信息 |
| | `scu_get_electricity_history` | 查询宿舍历史电费与用电记录 |
| | `scu_create_electricity_recharge` | 创建宿舍电费充值订单 |
| **一卡通与校园网** | `scu_get_card_info` | 查询校园一卡通余额、今日支出与流水明细 |
| | `scu_get_card_bookkeeping` | 查询一卡通消费分类记账与月度统计 |
| | `scu_get_network_status` | 查询校园网在线终端列表、并发配额与 IP/MAC |
| | `scu_offline_network_device` | 远程下线指定校园网在线设备 |
| **校园生活** | `scu_get_shuttle_bus` | 查询各校区校车班次与发车时刻 |
| | `scu_get_lost_cards` | 查询校园一卡通与物品招领信息 |
| | `scu_get_library_info` | 查询图书馆借阅与馆藏服务信息 |
| | `scu_get_app_square` | 查询川大微服务应用广场入口 |

---

## 🏗️ 架构概览

```mermaid
flowchart TD
    subgraph DSH["DeepSeek Harness (宿主环境)"]
        subgraph UI["前端 UI 抽屉 (client.js)"]
            Sidebar["侧边栏图标 (icon.svg)"] --> Drawer["二级抽屉面板 (App)"]
            Drawer --> TabGrab["智能抢课引擎 (定时/备选组/SSE日志)"]
            Drawer --> TabSchedule["课表看板 & 随堂待办"]
            Drawer --> TabGrades["成绩分析 & 保研GPA"]
            Drawer --> TabPlan["培养方案 & 均分模拟"]
            Drawer --> TabExams["考试安排 & 倒计时"]
            Drawer --> TabRooms["空闲教室 & 自习室"]
            Drawer --> TabServices["校园微服务大厅 (电费/一卡通/校园网)"]
            Drawer --> TabSettings["账号凭据 & 保活设置"]
        end
        subgraph Tools["Cordis 智能工具链 (index.js · 20 Tools)"]
            T1["教务与学业 (6个)"]
            T2["待办管理 (3个)"]
            T3["宿舍电费 (3个)"]
            T4["一卡通与校园网 (4个)"]
            T5["校园生活微服务 (4个)"]
        end
    end

    subgraph Backend["本地 Python 桥接服务 (127.0.0.1:48080)"]
        FastAPI["FastAPI 接口服务 (server/app.py)"]
        Grabber["智能抢课引擎 (server/course_grabber.py)"]
        Client["URP / WFW / 电费协议客户端"]
        OCR["ddddocr 验证码识别"]
        Store["CryptoStore (本地硬件加密凭据)"]
        ICS["RFC 5545 日历导出 (server/calendar_exporter.py)"]
        Heartbeat["后台自动心跳保活协程"]
        Todos["待办持久化 (data/todos.json)"]
    end

    subgraph Remote["四川大学校内服务"]
        URP["综合教务系统 (zhjw.scu.edu.cn)"]
        IDaaS["竹云统一认证 & 微服务 (WFW / 电费)"]
    end

    UI -->|HTTP Fetch / SSE| FastAPI
    Tools -->|HTTP Fetch| FastAPI
    FastAPI --> Heartbeat
    FastAPI --> Grabber
    FastAPI --> Client
    FastAPI --> Store
    FastAPI --> ICS
    FastAPI --> Todos
    Grabber --> OCR
    Grabber --> URP
    Client --> OCR
    Client --> URP
    Client --> IDaaS
```

---

## 📜 声明与许可

- **协同开发声明**：本项目由人类开发者（AR-26710-1）与 **Google Antigravity + Gemini** 协同开发。
- **开源许可**：本项目遵循 [MIT 许可证](LICENSE) 开源；所使用的第三方开源组件、SPDX 许可证标识与仓库链接详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **图标与免责声明**：开源版本已采用原创黑白简笔学术学位帽矢量图标（`icon.svg`），不含任何受保护的学校商标或专用标志；本项目为第三方非官方效率辅助工具，仅供个人学习、研究与日常教务辅助使用。使用抢课辅助功能时请合理配置轮询间隔并遵守学校选课管理规范。
