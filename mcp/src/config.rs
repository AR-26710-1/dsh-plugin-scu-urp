//! 配置解析模块：负责后端服务 URL 优先级、鉴权密钥路径探测与写操作开关控制。

use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// 默认后端服务地址
pub const DEFAULT_SERVICE_URL: &str = "http://127.0.0.1:48080";

/// 写操作受保护工具列表
pub const WRITE_PROTECTED_TOOLS: &[&str] = &[
    "scu_create_electricity_recharge",
    "scu_offline_network_device",
    "scu_add_todo",
    "scu_update_todo",
];

/// 判断工具名是否为受写保护工具
pub fn is_write_tool(name: &str) -> bool {
    WRITE_PROTECTED_TOOLS.contains(&name)
}

/// 生成写操作被拒绝时的中文引导错误信息
pub fn write_blocked_message(tool_name: &str) -> String {
    format!(
        "写操作已被安全开关拦截：工具 `{tool_name}` 属于敏感写操作，当前默认禁止执行（不会向后端发送任何请求）。\n\
        如需开启写操作权限，请在启动 MCP 服务前将环境变量 `SCU_MCP_ALLOW_WRITE` 设置为 `true`（也支持 `1` 或 `yes`，不区分大小写）。\n\
        示例（Claude Desktop / Cursor JSON `env` 字段）：\n\
        `\"env\": {{ \"SCU_MCP_ALLOW_WRITE\": \"true\" }}`"
    )
}

/// MCP 服务运行时配置
#[derive(Debug, Clone)]
pub struct Config {
    /// 后端基础 URL（不含末尾斜杠）
    pub service_url: String,
    /// 是否允许执行写操作（默认 false）
    pub allow_write: bool,
    /// 环境变量 `SCU_AUTH_TOKEN` 显式指定的令牌
    pub env_auth_token: Option<String>,
    /// 磁盘 `.auth_secret` 按优先级排列的候选路径
    pub disk_token_candidates: Vec<PathBuf>,
}

impl Config {
    /// 从当前进程环境变量与可执行文件/工作目录路径加载配置
    pub fn from_env() -> Self {
        let service_url_env = std::env::var("SCU_SERVICE_URL").ok();
        let port_env = std::env::var("SCU_PORT").ok();
        let allow_write_env = std::env::var("SCU_MCP_ALLOW_WRITE").ok();
        let auth_token_env = std::env::var("SCU_AUTH_TOKEN").ok();
        let data_dir_env = std::env::var("SCU_DATA_DIR").ok();
        let appdata_env = std::env::var("APPDATA").ok();
        let exe_path = std::env::current_exe().ok();
        let cwd = std::env::current_dir().ok();

        Self::from_parts(
            service_url_env.as_deref(),
            port_env.as_deref(),
            allow_write_env.as_deref(),
            auth_token_env.as_deref(),
            data_dir_env.as_deref(),
            appdata_env.as_deref(),
            exe_path.as_deref(),
            cwd.as_deref(),
        )
    }

    /// 通过显式参数构造配置（便于单元测试覆盖所有优先级分支）
    #[allow(clippy::too_many_arguments)]
    pub fn from_parts(
        service_url_env: Option<&str>,
        port_env: Option<&str>,
        allow_write_env: Option<&str>,
        auth_token_env: Option<&str>,
        data_dir_env: Option<&str>,
        appdata_env: Option<&str>,
        exe_path: Option<&Path>,
        cwd: Option<&Path>,
    ) -> Self {
        let service_url = resolve_service_url(service_url_env, port_env);
        let allow_write = parse_allow_write(allow_write_env);
        let env_auth_token = auth_token_env
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let disk_token_candidates =
            build_disk_token_candidates(data_dir_env, appdata_env, exe_path, cwd);

        Self {
            service_url,
            allow_write,
            env_auth_token,
            disk_token_candidates,
        }
    }

    /// 按优先级解析当前可用认证令牌：环境变量优先，其次磁盘 `.auth_secret`
    pub fn resolve_auth_token(&self) -> Option<String> {
        if let Some(ref token) = self.env_auth_token {
            return Some(token.clone());
        }
        self.load_disk_token()
    }

    /// 仅从磁盘候选路径按优先级读取 `.auth_secret`（用于 401 刷新重试或兜底）
    pub fn load_disk_token(&self) -> Option<String> {
        for path in &self.disk_token_candidates {
            if let Ok(content) = std::fs::read_to_string(path) {
                let trimmed = content.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_owned());
                }
            }
        }
        None
    }
}

/// 解析 `SCU_MCP_ALLOW_WRITE` 开关，仅 `"true"` / `"1"` / `"yes"`（忽略大小写与首尾空白）开启
pub fn parse_allow_write(val: Option<&str>) -> bool {
    let Some(raw) = val else {
        return false;
    };
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "true" | "1" | "yes"
    )
}

/// 按优先级解析后端服务基础地址：
/// `SCU_SERVICE_URL` > `http://127.0.0.1:{SCU_PORT}` > `http://127.0.0.1:48080`
pub fn resolve_service_url(service_url_env: Option<&str>, port_env: Option<&str>) -> String {
    if let Some(raw) = service_url_env {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    if let Some(raw_port) = port_env
        && let Ok(port) = raw_port.trim().parse::<u16>()
        && port >= 1
    {
        return format!("http://127.0.0.1:{port}");
    }
    DEFAULT_SERVICE_URL.to_owned()
}

/// 按优先级构造磁盘 `.auth_secret` 候选路径列表：
/// 1. `{SCU_DATA_DIR}/.auth_secret`
/// 2. `%APPDATA%\scu-urp\.auth_secret`
/// 3. `<exe ancestor dirs>/server/.auth_secret`
/// 4. `./server/.auth_secret`
/// 5. `./.auth_secret`
pub fn build_disk_token_candidates(
    data_dir_env: Option<&str>,
    appdata_env: Option<&str>,
    exe_path: Option<&Path>,
    cwd: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();

    let mut push_unique = |path: PathBuf| {
        if seen.insert(path.clone()) {
            candidates.push(path);
        }
    };

    if let Some(dir) = data_dir_env.map(str::trim).filter(|s| !s.is_empty()) {
        push_unique(PathBuf::from(dir).join(".auth_secret"));
    }

    if let Some(appdata) = appdata_env.map(str::trim).filter(|s| !s.is_empty()) {
        push_unique(PathBuf::from(appdata).join("scu-urp").join(".auth_secret"));
    }

    if let Some(exe) = exe_path {
        // 跳过可执行文件自身，遍历其所有祖先目录查找 server/.auth_secret
        if let Some(parent) = exe.parent() {
            for ancestor in parent.ancestors() {
                if !ancestor.as_os_str().is_empty() {
                    push_unique(ancestor.join("server").join(".auth_secret"));
                }
            }
        }
    }

    let base_cwd = cwd.unwrap_or_else(|| Path::new("."));
    push_unique(base_cwd.join("server").join(".auth_secret"));
    push_unique(base_cwd.join(".auth_secret"));

    candidates
}
