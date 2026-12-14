# `scu-mcp` — 四川大学教务与校园微服务 MCP 服务器

`scu-mcp` 是面向**川大教务助手 (SCU URP Assistant)** 本地后端服务的独立 Rust MCP (Model Context Protocol) 服务器，通过标准输入输出（`stdio`）传输协议运行，兼容 Claude Desktop、Cursor、Windsurf 等主流 AI 客户端。

项目基于官方 [`rmcp`](https://crates.io/crates/rmcp) SDK 构建，1:1 完整移植了全部 **21 个** `scu_*` 教务与微服务工具，支持自动鉴权发现、HTTP 401 密钥刷新重试与敏感写操作安全保护开关。

---

## 快速构建

### 前置要求

- Rust 工具链（`rustc >= 1.88`，已测试 `rustc 1.100.1` / `x86_64-pc-windows-msvc`）
- 本地已运行 **川大教务助手桌面端 (SCU URP Desktop)** 或手动启动 Python 后端 (`py -3.12 server/app.py`)

### 编译命令

在 `mcp/` 目录下执行：

```powershell
# 开发编译与单元测试
cargo test

# 编译 Release 可执行文件
cargo build --release
```

编译产物位于：`mcp/target/release/scu-mcp.exe`（非 Windows 平台为 `mcp/target/release/scu-mcp`）。

---

## 环境变量说明

| 环境变量 | 默认值 | 优先级与说明 |
| --- | --- | --- |
| `SCU_SERVICE_URL` | `http://127.0.0.1:48080` | 后端基础地址（**最高优先级**）。例如 `http://127.0.0.1:48080` |
| `SCU_PORT` | `48080` | 当 `SCU_SERVICE_URL` 未设置时，连接 `http://127.0.0.1:{SCU_PORT}` |
| `SCU_AUTH_TOKEN` | 无（自动探测） | 显式指定后端主密钥（**最高优先级**） |
| `SCU_DATA_DIR` | 无 | 指定独立数据目录，优先读取 `{SCU_DATA_DIR}/.auth_secret` |
| `SCU_MCP_ALLOW_WRITE` | `false` | **敏感写操作保护开关**。仅 `"true"` / `"1"` / `"yes"`（忽略大小写）开启写工具；默认禁用并拦截所有写请求 |

### 鉴权密钥自动探测顺序

当未设置 `SCU_AUTH_TOKEN` 时，`scu-mcp` 会按以下优先级依次读取 `.auth_secret`，并在请求返回 `HTTP 401` 时自动重新读取磁盘密钥并重试一次：

1. 环境变量 `SCU_AUTH_TOKEN`
2. `{SCU_DATA_DIR}/.auth_secret`
3. `%APPDATA%\scu-urp\.auth_secret`（桌面端默认数据目录）
4. 可执行文件所有祖先目录下的 `server/.auth_secret`
5. 当前工作目录下的 `./server/.auth_secret`
6. 当前工作目录下的 `./.auth_secret`

每次请求均会同时携带 `X-Auth-Token: <token>` 与 `Authorization: Bearer <token>` 请求头。

---

## 客户端配置示例

### Claude Desktop (`claude_desktop_config.json`)

**默认只读模式（推荐）：**

```json
{
  "mcpServers": {
    "scu-urp": {
      "command": "C:\\path\\to\\scu-mcp.exe",
      "args": []
    }
  }
}
```

**如需开启待办增删改、校园网下线、电费下单等写操作：**

```json
{
  "mcpServers": {
    "scu-urp": {
      "command": "C:\\path\\to\\scu-mcp.exe",
      "args": [],
      "env": {
        "SCU_PORT": "48080",
        "SCU_MCP_ALLOW_WRITE": "true"
      }
    }
  }
}
```

### Cursor (`.cursor/mcp.json` 或全局 MCP 设置)

```json
{
  "mcpServers": {
    "scu-urp": {
      "command": "C:/path/to/scu-mcp.exe",
      "args": [],
      "env": {
        "SCU_SERVICE_URL": "http://127.0.0.1:48080",
        "SCU_MCP_ALLOW_WRITE": "false"
      }
    }
  }
}
```

> **提示**：若您使用桌面端内置独立运行模式但希望外部 AI 工具能通过磁盘 `.auth_secret` 或显式令牌接入，请确认后端地址与认证环境变量配置一致；日志全部输出到 `stderr`，不会干扰 `stdio` JSON-RPC 通信。

---

## 工具参考表（共 21 个）

| 工具名称 | 类型 | 主要参数 | 功能描述 |
| --- | --- | --- | --- |
| `scu_get_schedule` | 只读 | `filterToday?: boolean` | 查询当前学期课表或今日课程日程 |
| `scu_get_grades` | 只读 | `term?: string`, `onlyRequired?: boolean` | 查询全量/指定学期成绩、GPA 与必修加权绩点（含一次性 CSV 下载链接） |
| `scu_get_exams` | 只读 | 无 | 查询已排定考试日程、考场与座位号（未考风解锁时返回引导） |
| `scu_export_exam_calendar` | 只读 | `alarmMinutesList?: number[]`, `includePast?: boolean` | 导出考试安排 `.ics` 日历文件（附带一次性下载 Ticket） |
| `scu_export_calendar` | 只读 | `startDate?: string`, `alarmMinutes?: number` | 导出课表 `.ics` 日历文件（附带一次性下载 Ticket） |
| `scu_get_free_classrooms` | 只读 | `campus?`, `building?`, `date?`, `session?`, `timeSlot?`, `onlyFreeNow?`, `minCapacity?` | 查询指定校区与教学楼的空闲教室与自习室 |
| `scu_get_study_plan` | 只读 | 无 | 查询培养方案学业进度、已修/在读/待修学分与基准均分 |
| `scu_get_electricity` | 只读 | 无 | 查询当前绑定宿舍的空调与照明实时电量与余额 |
| `scu_get_electricity_history` | 只读 | `days?: integer` | 查询宿舍近 N 天（默认 14 天）历史用电走势与预计可用天数 |
| `scu_create_electricity_recharge` | **写操作** | `type: 1 \| 2` *(必填)*, `amount: number` *(必填)* | 创建宿舍电费在线购电充值订单（1=照明，2=空调，1~500 元） |
| `scu_get_card_info` | 只读 | `limit?: integer`, `refresh?: boolean` | 查询校园一卡通实体卡余额与近期消费流水明细 |
| `scu_get_card_bookkeeping` | 只读 | `refresh?: boolean` | 查询校园一卡通今日/本周/本月花费统计与每日账单 |
| `scu_get_network_status` | 只读 | `refresh?: boolean` | 查询校园网当前在线终端列表、IP/MAC 与并发设备配额 |
| `scu_offline_network_device` | **写操作** | `deviceId: string` *(必填)*, `ip?: string` | 远程强制下线校园网指定终端设备，释放并发名额 |
| `scu_get_app_square` | 只读 | `keyword?: string` | 搜索或浏览四川大学微服务平台 60+ 官方微应用 |
| `scu_get_shuttle_bus` | 只读 | `route?: string` | 查询望江/江安/华西校车时刻表、下一班车与发车倒计时 |
| `scu_get_lost_cards` | 只读 | `student_id?: string` | 查询全校一卡通失物招领记录并排查本人校园卡状态 |
| `scu_get_library_info` | 只读 | `refresh?: boolean` | 查询图书馆读者证状态、在借册数、额度与欠费情况 |
| `scu_get_todos` | 只读 | `courseName?: string`, `onlyPending?: boolean` | 查询课程作业与随堂待办清单 |
| `scu_add_todo` | **写操作** | `courseName: string` *(必填)*, `title: string` *(必填)* | 添加课程随堂备忘/作业待办（自动匹配课表精确课程名） |
| `scu_update_todo` | **写操作** | `action: "complete" \| "reopen" \| "delete"` *(必填)*, `id?`, `keyword?` | 标记待办完成、恢复未完成或删除待办事项 |

---

## 安全与写操作保护说明

1. **默认只读原则**：`SCU_MCP_ALLOW_WRITE` 默认为 `false`。以下 4 个写操作工具在未显式授权时会被 `scu-mcp` **在本地直接拦截**，绝不会向本地后端发送任何 HTTP 请求：
   - `scu_create_electricity_recharge`（创建购电充值订单）
   - `scu_offline_network_device`（强制下线校园网设备）
   - `scu_add_todo`（新增课程待办）
   - `scu_update_todo`（修改/删除课程待办）
2. **主密钥保护**：`scu-mcp` 仅在本地 `127.0.0.1` 回环地址（或用户显式配置的 `SCU_SERVICE_URL`）与 Python 后端通信；导出日历或成绩单链接时会自动向 `/api/auth/ticket` 申请短时效一次性下载 Ticket，不在工具输出中暴露主密钥。
3. **排障提示**：若后端未启动，`scu-mcp` 会返回明确的中文排障提示，引导启动「川大教务助手」桌面端或在项目根目录运行 `py -3.12 server/app.py`。
