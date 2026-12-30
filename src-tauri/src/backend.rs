//! Python 后端进程生命周期管理：随机主密钥生成、环境配置、4 级路径发现、
//! Windows Job Object 托管、健康探针轮询、受保护客户端令牌代理与优雅退出。

use std::fs::OpenOptions;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;

use crate::job_object::JobObject;

pub const DEFAULT_PORT: u16 = 48080;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 生成 32 字节（64 位小写 hex）的高熵随机宿主主密钥，仅驻留内存，绝不落盘。
pub fn generate_master_token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// 解析显式指定的 `SCU_PORT` 环境变量（合法范围 1..=65535）。
pub fn parse_explicit_port(env_val: Option<&str>) -> Option<u16> {
    match env_val.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => raw.parse::<u16>().ok().filter(|&p| p >= 1),
        None => None,
    }
}

/// 解析 `SCU_PORT` 环境变量（合法范围 1..=65535，无效或缺失时回退 48080）。
pub fn resolve_port(env_val: Option<&str>) -> u16 {
    parse_explicit_port(env_val).unwrap_or(DEFAULT_PORT)
}

/// 检测本地回环端口当前是否可绑定。
pub fn is_port_available(port: u16) -> bool {
    port >= 1 && TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// 选择可用后端端口：
/// - 若显式指定了 `SCU_PORT` (`allow_fallback == false`)，严格沿用 `preferred`
/// - 否则优先使用 `preferred`，若被其他进程占用则自动顺延扫描空闲端口
pub fn pick_available_port(preferred: u16, allow_fallback: bool) -> u16 {
    let base = if preferred >= 1 { preferred } else { DEFAULT_PORT };
    if !allow_fallback || is_port_available(base) {
        return base;
    }

    let max_scan = base.saturating_add(100);
    for candidate in base.saturating_add(1)..=max_scan {
        if candidate >= 1 && is_port_available(candidate) {
            return candidate;
        }
    }

    if let Ok(listener) = TcpListener::bind(("127.0.0.1", 0)) {
        if let Ok(addr) = listener.local_addr() {
            if addr.port() >= 1 {
                return addr.port();
            }
        }
    }
    base
}

/// 解析 `SCU_DATA_DIR`：若环境变量已设置且非空则优先沿用，否则默认 `%APPDATA%\scu-urp`。
pub fn resolve_data_dir(
    scu_data_dir_env: Option<&str>,
    appdata_env: Option<&str>,
    userprofile_env: Option<&str>,
) -> PathBuf {
    if let Some(custom) = scu_data_dir_env.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(custom);
    }
    if let Some(appdata) = appdata_env.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(appdata).join("scu-urp");
    }
    if let Some(profile) = userprofile_env.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(profile)
            .join("AppData")
            .join("Roaming")
            .join("scu-urp");
    }
    PathBuf::from(".scu-urp")
}

/// 去除 Windows `\\?\` 路径前缀，避免传递到 Python 或 JSON 配置中导致兼容性问题。
pub fn normalize_windows_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{stripped}"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

#[derive(Debug, Clone)]
pub struct DiscoveryContext {
    pub exe_dir: Option<PathBuf>,
    pub resource_dir: Option<PathBuf>,
    pub current_dir: Option<PathBuf>,
    pub manifest_dir: Option<PathBuf>,
}

impl DiscoveryContext {
    pub fn from_runtime(resource_dir: Option<PathBuf>) -> Self {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(normalize_windows_path));
        let current_dir = std::env::current_dir().ok().map(|p| normalize_windows_path(&p));
        let manifest_dir = option_env!("CARGO_MANIFEST_DIR").map(PathBuf::from);
        Self {
            exe_dir,
            resource_dir: resource_dir.map(|p| normalize_windows_path(&p)),
            current_dir,
            manifest_dir,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PythonLaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub working_dir: PathBuf,
    pub strategy: &'static str,
}

/// 从给定起点向上查找包含 `server/app.py` 的仓库根目录。
pub fn find_repo_root(ctx: &DiscoveryContext) -> Option<PathBuf> {
    let seeds = [
        ctx.current_dir.as_deref(),
        ctx.exe_dir.as_deref(),
        ctx.manifest_dir.as_deref(),
    ];

    for seed in seeds.into_iter().flatten() {
        let mut cursor = Some(seed);
        while let Some(dir) = cursor {
            if dir.join("server").join("app.py").is_file() {
                return Some(normalize_windows_path(dir));
            }
            cursor = dir.parent();
        }
    }
    None
}

/// 收紧敏感密钥文件 DACL：仅授予 SYSTEM / Administrators / 当前登录用户 SID 完全控制并阻断继承。
#[cfg(windows)]
pub fn restrict_windows_file_dacl(path: &Path) -> bool {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, BOOL, HANDLE};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_USER_CLASS: i32 = 1;
    const SDDL_REVISION_1: u32 = 1;
    // DACL_SECURITY_INFORMATION (0x04) | PROTECTED_DACL_SECURITY_INFORMATION (0x80000000)
    const SECURITY_INFO_FLAGS: u32 = 0x8000_0004;

    #[repr(C)]
    struct SidAndAttributes {
        sid: *mut c_void,
        attributes: u32,
    }

    #[repr(C)]
    struct TokenUser {
        user: SidAndAttributes,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn GetTokenInformation(
            token_handle: HANDLE,
            token_information_class: i32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> BOOL;
        fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> BOOL;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string_security_descriptor: *const u16,
            string_sd_revision: u32,
            security_descriptor: *mut *mut c_void,
            security_descriptor_size: *mut u32,
        ) -> BOOL;
        fn SetFileSecurityW(
            lp_file_name: *const u16,
            security_information: u32,
            p_security_descriptor: *mut c_void,
        ) -> BOOL;
    }

    unsafe fn u16_ptr_to_string(ptr: *const u16) -> String {
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
    }

    unsafe {
        let mut h_token: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut h_token) == 0 || h_token.is_null() {
            return false;
        }

        let mut needed: u32 = 0;
        let _ = GetTokenInformation(h_token, TOKEN_USER_CLASS, null_mut(), 0, &mut needed);
        if (needed as usize) < std::mem::size_of::<TokenUser>() {
            CloseHandle(h_token);
            return false;
        }

        // 使用自然对齐的 Vec<usize> 缓冲区，避免 Vec<u8> -> &TokenUser 未对齐引用 UB
        let word_len = (needed as usize).div_ceil(std::mem::size_of::<usize>());
        let mut buf = vec![0usize; word_len];
        let buf_bytes = (word_len * std::mem::size_of::<usize>()) as u32;
        if GetTokenInformation(
            h_token,
            TOKEN_USER_CLASS,
            buf.as_mut_ptr().cast(),
            buf_bytes,
            &mut needed,
        ) == 0
            || (needed as usize) < std::mem::size_of::<TokenUser>()
        {
            CloseHandle(h_token);
            return false;
        }
        let tok_user = std::ptr::read(buf.as_ptr().cast::<TokenUser>());
        if tok_user.user.sid.is_null() {
            CloseHandle(h_token);
            return false;
        }
        let mut sid_wstr: *mut u16 = null_mut();
        let ok_sid = ConvertSidToStringSidW(tok_user.user.sid, &mut sid_wstr);
        CloseHandle(h_token);
        if ok_sid == 0 || sid_wstr.is_null() {
            return false;
        }

        let user_sid = u16_ptr_to_string(sid_wstr);
        LocalFree(sid_wstr.cast());
        if user_sid.is_empty() {
            return false;
        }

        let sddl = format!("D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{user_sid})");
        let sddl_w: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
        let mut sd_ptr: *mut c_void = null_mut();
        let mut sd_size: u32 = 0;
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_w.as_ptr(),
            SDDL_REVISION_1,
            &mut sd_ptr,
            &mut sd_size,
        ) == 0
            || sd_ptr.is_null()
        {
            return false;
        }

        let path_w: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let applied = SetFileSecurityW(path_w.as_ptr(), SECURITY_INFO_FLAGS, sd_ptr) != 0;
        LocalFree(sd_ptr);
        applied
    }
}

#[cfg(not(windows))]
pub fn restrict_windows_file_dacl(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).is_ok()
}

/// 在 `{data_dir}/.auth_secret` 原子读取或创建 32 字节（64 位小写 hex）的持久化宿主主密钥。
/// 使 Tauri 桌面端与 `scu-mcp` / DSH / CLI 共享同一受保护主密钥，消除跨端 401 死锁。
pub fn load_or_create_master_token(data_dir: &Path) -> String {
    let secret_path = data_dir.join(".auth_secret");
    if let Ok(existing) = std::fs::read_to_string(&secret_path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() && trimmed.len() >= 16 {
            let _ = restrict_windows_file_dacl(&secret_path);
            return trimmed.to_owned();
        }
    }

    let generated = generate_master_token();
    let _ = std::fs::create_dir_all(data_dir);
    let tmp_name = format!(
        ".auth_secret.{}.{:x}.tmp",
        std::process::id(),
        rand::random::<u32>()
    );
    let tmp_path = data_dir.join(tmp_name);
    // 先创建空临时文件并立即施加受保护 DACL，再写入明文主密钥，消除落盘 TOCTOU 窗口
    if std::fs::File::create(&tmp_path).is_ok() {
        if !restrict_windows_file_dacl(&tmp_path) {
            eprintln!("[SCU-URP] 警告: 无法收紧临时密钥文件 ACL ({})", tmp_path.display());
        }
        if std::fs::write(&tmp_path, generated.as_bytes()).is_ok() {
            let _ = std::fs::rename(&tmp_path, &secret_path).or_else(|_| {
                // Windows 上若目标文件瞬时被创建，优先重新读取已有有效密钥避免覆写并发方
                let _ = std::fs::remove_file(&tmp_path);
                if let Ok(cur) = std::fs::read_to_string(&secret_path) {
                    if cur.trim().len() >= 16 {
                        return Ok(());
                    }
                }
                std::fs::write(&secret_path, generated.as_bytes())
            });
            if !restrict_windows_file_dacl(&secret_path) {
                eprintln!("[SCU-URP] 警告: 无法收紧主密钥文件 ACL ({})", secret_path.display());
            }
        } else {
            let _ = std::fs::remove_file(&tmp_path);
        }
    }
    if let Ok(final_val) = std::fs::read_to_string(&secret_path) {
        let trimmed = final_val.trim();
        if trimmed.len() >= 16 {
            return trimmed.to_owned();
        }
    }
    generated
}

/// 原子写入 `{data_dir}/runtime.json`，供 `scu-mcp` 动态发现实际避让后的后端端口与归属模式。
pub fn write_runtime_metadata(data_dir: &Path, port: u16, pid: u32, host_mode: &str) {
    let runtime_path = data_dir.join("runtime.json");
    let payload = serde_json::json!({
        "service": "scu-urp-bridge",
        "serviceUrl": format!("http://127.0.0.1:{port}"),
        "port": port,
        "pid": pid,
        "hostMode": host_mode,
    });
    let Ok(bytes) = serde_json::to_vec_pretty(&payload) else {
        return;
    };
    let tmp_name = format!(
        "runtime.json.{}.{:x}.tmp",
        std::process::id(),
        rand::random::<u32>()
    );
    let tmp_path = data_dir.join(tmp_name);
    if std::fs::write(&tmp_path, &bytes).is_ok() {
        if std::fs::rename(&tmp_path, &runtime_path).is_err() {
            let _ = std::fs::remove_file(&runtime_path);
            let _ = std::fs::rename(&tmp_path, &runtime_path);
        }
    }
}

/// 净化 Python 子进程环境变量，显式剥离宿主机 venv/PYTHONPATH 污染。
pub fn sanitize_python_command(cmd: &mut Command) {
    for key in ["PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "VIRTUAL_ENV"] {
        cmd.env_remove(key);
    }
    cmd.env("PYTHONNOUSERSITE", "1")
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONDONTWRITEBYTECODE", "1");
}

/// 日志文件超过 512KB 时采用 rename 滚动为 `.1`（保留崩溃现场，避免无限膨胀）。
fn rotate_log_if_large(log_path: &Path, max_bytes: u64) {
    if let Ok(meta) = std::fs::metadata(log_path) {
        if meta.len() > max_bytes {
            let backup = log_path.with_file_name(format!(
                "{}.1",
                log_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("backend.log")
            ));
            let _ = std::fs::remove_file(&backup);
            let _ = std::fs::rename(log_path, &backup);
        }
    }
}

/// 若命中 `py -3.12`，尝试解析其背后的真实 `python.exe` 绝对路径，消除 `py.exe` 孙进程逃逸 Job Object。
fn resolve_real_python_from_launcher(launcher: &Path, selector: &str) -> Option<PathBuf> {
    let mut cmd = Command::new(launcher);
    sanitize_python_command(&mut cmd);
    cmd.args([selector, "-c", "import sys; print(sys.executable)"])
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let candidate = stdout.trim();
    if candidate.is_empty() {
        return None;
    }
    let path = normalize_windows_path(Path::new(candidate));
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

/// 按固定优先级发现 Python 解释器与 `server/app.py`：
/// 1. Release resources: `resources/python-runtime/python.exe` + `resources/server/app.py`
/// 2. Dev resources: `src-tauri/resources/python-runtime/python.exe` + repo `server/app.py`
/// 3. `server/.venv/Scripts/python.exe` 或 Repo `.venv/Scripts/python.exe` + repo `server/app.py`
/// 4. `py` launcher `["-3.12", "<server/app.py>"]`（禁止调用裸 `python`）
pub fn discover_python_launch(ctx: &DiscoveryContext) -> Result<PythonLaunchSpec, String> {
    // 1. Release resources
    let mut release_roots: Vec<PathBuf> = Vec::new();
    if let Some(dir) = &ctx.resource_dir {
        release_roots.push(dir.clone());
    }
    if let Some(dir) = &ctx.exe_dir {
        if !release_roots.contains(dir) {
            release_roots.push(dir.clone());
        }
    }

    for root in &release_roots {
        let candidates = [
            (
                root.join("resources").join("python-runtime").join("python.exe"),
                root.join("resources").join("server").join("app.py"),
            ),
            (
                root.join("python-runtime").join("python.exe"),
                root.join("server").join("app.py"),
            ),
        ];
        for (py_exe, app_py) in candidates {
            if py_exe.is_file() && app_py.is_file() {
                let working_dir = app_py
                    .parent()
                    .map(normalize_windows_path)
                    .unwrap_or_else(|| root.clone());
                return Ok(PythonLaunchSpec {
                    program: normalize_windows_path(&py_exe),
                    args: vec![normalize_windows_path(&app_py).to_string_lossy().into_owned()],
                    working_dir,
                    strategy: "release_resources",
                });
            }
        }
    }

    let repo_root = find_repo_root(ctx)
        .ok_or_else(|| "未找到 Python 后端入口 server/app.py".to_string())?;
    let repo_app_py = normalize_windows_path(&repo_root.join("server").join("app.py"));
    let repo_server_dir = normalize_windows_path(&repo_root.join("server"));

    // 2. Dev resources
    let dev_py = repo_root
        .join("src-tauri")
        .join("resources")
        .join("python-runtime")
        .join("python.exe");
    if dev_py.is_file() {
        return Ok(PythonLaunchSpec {
            program: normalize_windows_path(&dev_py),
            args: vec![repo_app_py.to_string_lossy().into_owned()],
            working_dir: repo_server_dir,
            strategy: "dev_resources",
        });
    }

    // 3. server/.venv 或 Repo .venv（优先与 DSH / start.bat 保持一致）
    let server_venv_py = repo_root
        .join("server")
        .join(".venv")
        .join("Scripts")
        .join("python.exe");
    if server_venv_py.is_file() {
        return Ok(PythonLaunchSpec {
            program: normalize_windows_path(&server_venv_py),
            args: vec![repo_app_py.to_string_lossy().into_owned()],
            working_dir: repo_server_dir,
            strategy: "server_venv",
        });
    }

    let venv_py = repo_root.join(".venv").join("Scripts").join("python.exe");
    if venv_py.is_file() {
        return Ok(PythonLaunchSpec {
            program: normalize_windows_path(&venv_py),
            args: vec![repo_app_py.to_string_lossy().into_owned()],
            working_dir: repo_server_dir,
            strategy: "repo_venv",
        });
    }

    // 4. Windows `py -3.12` launcher (NEVER plain `python`)
    Ok(PythonLaunchSpec {
        program: PathBuf::from("py"),
        args: vec![
            "-3.12".to_string(),
            repo_app_py.to_string_lossy().into_owned(),
        ],
        working_dir: repo_server_dir,
        strategy: "py_launcher_3_12",
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClientTokenResponse {
    pub token: String,
    pub expires_in: u64,
    pub expires_at: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClientTokenPayload<'a> {
    client_id: &'a str,
    origin: &'a str,
}

#[derive(Debug, Deserialize)]
struct ErrorDetail {
    detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestartBackendResponse {
    pub success: bool,
    pub service_url: String,
    pub pid: Option<u32>,
    pub version: Option<String>,
    pub code_fingerprint: Option<String>,
    pub code_stale: bool,
}

#[derive(Debug, Deserialize)]
struct HealthPayload {
    service: Option<String>,
    pid: Option<u64>,
    version: Option<String>,
    #[serde(rename = "codeFingerprint")]
    code_fingerprint: Option<String>,
    #[serde(rename = "codeStale")]
    code_stale: Option<bool>,
}

struct ManagedProcess {
    child: Child,
    job: Option<JobObject>,
    health_pid: Option<u32>,
}

pub struct BackendManager {
    port: AtomicU16,
    explicit_port: bool,
    data_dir: PathBuf,
    master_token: String,
    resource_dir: Mutex<Option<PathBuf>>,
    http: reqwest::Client,
    lifecycle_lock: AsyncMutex<()>,
    process: Mutex<Option<ManagedProcess>>,
}

impl BackendManager {
    pub fn new() -> Result<Self, String> {
        let explicit = parse_explicit_port(std::env::var("SCU_PORT").ok().as_deref());
        let explicit_port = explicit.is_some();
        let initial_port = pick_available_port(explicit.unwrap_or(DEFAULT_PORT), !explicit_port);
        let data_dir = resolve_data_dir(
            std::env::var("SCU_DATA_DIR").ok().as_deref(),
            std::env::var("APPDATA").ok().as_deref(),
            std::env::var("USERPROFILE").ok().as_deref(),
        );
        let data_dir = normalize_windows_path(&data_dir);
        std::fs::create_dir_all(&data_dir)
            .map_err(|e| format!("创建数据目录 {} 失败: {e}", data_dir.display()))?;

        let master_token = load_or_create_master_token(&data_dir);
        let http = reqwest::Client::builder()
            .no_proxy()
            .tcp_nodelay(true)
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

        Ok(Self {
            port: AtomicU16::new(initial_port),
            explicit_port,
            data_dir,
            master_token,
            resource_dir: Mutex::new(None),
            http,
            lifecycle_lock: AsyncMutex::new(()),
            process: Mutex::new(None),
        })
    }

    pub fn set_resource_dir(&self, dir: PathBuf) {
        if let Ok(mut guard) = self.resource_dir.lock() {
            *guard = Some(normalize_windows_path(&dir));
        }
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::SeqCst)
    }

    pub fn service_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port())
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn discovery_context(&self) -> DiscoveryContext {
        let res_dir = self.resource_dir.lock().ok().and_then(|g| g.clone());
        DiscoveryContext::from_runtime(res_dir)
    }

    fn has_live_child(&self) -> bool {
        self.live_child_info().is_some()
    }

    fn live_child_info(&self) -> Option<(u32, Option<u32>)> {
        let mut guard = match self.process.lock() {
            Ok(g) => g,
            Err(_) => return None,
        };
        if let Some(managed) = guard.as_mut() {
            match managed.child.try_wait() {
                Ok(None) => return Some((managed.child.id(), managed.health_pid)),
                _ => {
                    *guard = None;
                }
            }
        }
        None
    }

    pub async fn check_health(&self) -> bool {
        if let Some((child_pid, recorded_health_pid)) = self.live_child_info() {
            let expected = recorded_health_pid.unwrap_or(child_pid);
            return check_health_owned_url(&self.http, &self.service_url(), expected).await;
        }
        false
    }

    /// 确保本地 Python 后端处于存活且就绪状态（自动避让占用端口，严格校验归属 PID）。
    pub async fn ensure_running(&self) -> Result<(), String> {
        let _guard = self.lifecycle_lock.lock().await;

        if self.check_health().await {
            return Ok(());
        }

        // 若旧进程已退出，清理残留句柄后再重新拉起
        self.terminate_child_sync();

        let ctx = self.discovery_context();
        let mut spec = discover_python_launch(&ctx)?;
        // 若命中 py -3.12，先在带超时的阻塞线程池中解析真实 python.exe 路径，杜绝阻塞 tokio worker 或二级子进程逃逸 Job Object
        if spec.strategy == "py_launcher_3_12" && spec.args.len() >= 2 {
            let prog = spec.program.clone();
            let sel = spec.args[0].clone();
            let resolved = tokio::time::timeout(
                Duration::from_secs(4),
                tokio::task::spawn_blocking(move || resolve_real_python_from_launcher(&prog, &sel)),
            )
            .await
            .ok()
            .and_then(|res| res.ok())
            .flatten();
            if let Some(real_py) = resolved {
                spec.program = real_py;
                spec.args.remove(0);
                spec.strategy = "py_launcher_resolved";
            }
        }
        let log_dir = self.data_dir.join("data");
        let _ = std::fs::create_dir_all(&log_dir);
        let err_log_path = log_dir.join("backend-tauri.err.log");
        rotate_log_if_large(&err_log_path, 512 * 1024);

        let max_attempts = if self.explicit_port { 1 } else { 2 };
        let mut last_err = String::new();

        for attempt in 0..max_attempts {
            let mut active_port = self.port();
            if !self.explicit_port && (!is_port_available(active_port) || attempt > 0) {
                let preferred = if attempt == 0 {
                    active_port
                } else {
                    active_port.saturating_add(1)
                };
                active_port = pick_available_port(preferred, true);
                self.port.store(active_port, Ordering::SeqCst);
            }

            let pre_existing_pid = if spec.strategy == "py_launcher_3_12" {
                fetch_health_pid(&self.http, &self.service_url()).await
            } else {
                None
            };

            let stderr_cfg = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&err_log_path)
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null());

            let mut cmd = Command::new(&spec.program);
            sanitize_python_command(&mut cmd);
            cmd.args(&spec.args)
                .current_dir(&spec.working_dir)
                .env("SCU_AUTH_TOKEN", &self.master_token)
                .env("SCU_PORT", active_port.to_string())
                .env("SCU_DATA_DIR", &self.data_dir)
                .env("SCU_HOST_MODE", "tauri")
                .env("SCU_APP_VERSION", env!("CARGO_PKG_VERSION"))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(stderr_cfg);

            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);

            let job = JobObject::new_kill_on_close()
                .map_err(|e| format!("创建 Windows Job Object 失败: {e}"))?;

            let mut child = cmd.spawn().map_err(|e| {
                format!(
                    "启动 Python 后端失败 (strategy={}, program={}): {e}",
                    spec.strategy,
                    spec.program.display()
                )
            })?;
            let child_pid = child.id();

            if let Err(e) = job.assign_child(&child) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("将后端子进程绑定到 Job Object 失败: {e}"));
            }

            {
                let mut proc_guard = self
                    .process
                    .lock()
                    .map_err(|_| "后端进程锁已损坏".to_string())?;
                *proc_guard = Some(ManagedProcess {
                    child,
                    job: Some(job),
                    health_pid: None,
                });
            }

            let deadline = Instant::now() + Duration::from_secs(20);
            let mut exited_early = false;
            let mut poll_step: u32 = 0;
            while Instant::now() < deadline {
                if let Some(observed_pid) = fetch_health_pid(&self.http, &self.service_url()).await {
                    let owned = if spec.strategy == "py_launcher_3_12" {
                        Some(observed_pid) != pre_existing_pid
                    } else {
                        observed_pid == child_pid
                    };
                    if owned {
                        if let Ok(mut proc_guard) = self.process.lock() {
                            if let Some(managed) = proc_guard.as_mut() {
                                managed.health_pid = Some(observed_pid);
                            }
                        }
                        write_runtime_metadata(&self.data_dir, active_port, observed_pid, "tauri");
                        return Ok(());
                    }
                }
                if self.live_child_info().is_none() {
                    exited_early = true;
                    break;
                }
                let sleep_ms = if poll_step < 6 { 60 } else if poll_step < 14 { 100 } else { 180 };
                poll_step = poll_step.saturating_add(1);
                tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
            }

            self.terminate_child_sync();
            last_err = if exited_early {
                format!(
                    "Python 后端启动后提前退出 (strategy={}, port={}, log={})",
                    spec.strategy,
                    active_port,
                    err_log_path.display()
                )
            } else {
                format!(
                    "等待 Python 后端健康检查超时 ({}/api/health, log={})",
                    self.service_url(),
                    err_log_path.display()
                )
            };
        }

        Err(last_err)
    }

    /// 通过内存中的 Master Token 向后端请求签发绑定客户端令牌 (`cli_*`)，绝不向前端暴露 Master Token。
    pub async fn issue_client_token(
        &self,
        client_id: &str,
        origin: &str,
    ) -> Result<ClientTokenResponse, String> {
        self.ensure_running().await?;
        request_client_token_from(
            &self.http,
            &self.service_url(),
            &self.master_token,
            client_id,
            origin,
        )
        .await
    }

    /// 优雅关闭后端：先带 Master Token 调用 `POST /api/system/shutdown`，再等待退出并释放 Job Object。
    pub async fn shutdown(&self) {
        let should_call_http = self.has_live_child();
        if should_call_http {
            let url = format!("{}/api/system/shutdown", self.service_url());
            let _ = self
                .http
                .post(&url)
                .header("X-Auth-Token", &self.master_token)
                .timeout(Duration::from_millis(1500))
                .send()
                .await;

            // 等待后端通过 uvicorn.should_exit 毫秒级退出（最长 2000ms）
            let deadline = Instant::now() + Duration::from_millis(2000);
            while Instant::now() < deadline {
                if !self.has_live_child() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        self.terminate_child_sync();
    }

    /// 平滑重启受管 Python 后端并拉取最新健康状态与源码指纹。
    pub async fn restart(&self) -> Result<RestartBackendResponse, String> {
        self.shutdown().await;
        self.ensure_running().await?;

        let service_url = self.service_url();
        let health_url = format!("{}/api/health", service_url.trim_end_matches('/'));
        let health = self
            .http
            .get(&health_url)
            .header("Connection", "close")
            .timeout(Duration::from_millis(1500))
            .send()
            .await
            .ok();

        let payload = if let Some(resp) = health {
            if resp.status().is_success() {
                resp.json::<HealthPayload>().await.ok()
            } else {
                None
            }
        } else {
            None
        };

        let pid = payload
            .as_ref()
            .and_then(|p| p.pid)
            .and_then(|p| u32::try_from(p).ok())
            .or_else(|| self.live_child_info().map(|(c, h)| h.unwrap_or(c)));

        Ok(RestartBackendResponse {
            success: true,
            service_url,
            pid,
            version: payload.as_ref().and_then(|p| p.version.clone()),
            code_fingerprint: payload.as_ref().and_then(|p| p.code_fingerprint.clone()),
            code_stale: payload.and_then(|p| p.code_stale).unwrap_or(false),
        })
    }

    /// 同步兜底终止与 Job Object 清理（用于进程退出钩子，并清理归属本实例的 `runtime.json` 避免残留陈旧端口）。
    pub fn terminate_child_sync(&self) {
        let mut owned_pids: Vec<u32> = Vec::new();
        if let Ok(mut guard) = self.process.lock() {
            if let Some(mut managed) = guard.take() {
                owned_pids.push(managed.child.id());
                if let Some(hpid) = managed.health_pid {
                    owned_pids.push(hpid);
                }
                if let Ok(None) = managed.child.try_wait() {
                    let _ = managed.child.kill();
                    let _ = managed.child.wait();
                }
                drop(managed.job.take());
            }
        }
        if !owned_pids.is_empty() {
            let runtime_path = self.data_dir.join("runtime.json");
            if let Ok(content) = std::fs::read_to_string(&runtime_path) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
                    let file_pid = val.get("pid").and_then(|v| v.as_u64()).map(|p| p as u32);
                    if file_pid.is_some_and(|p| owned_pids.contains(&p)) {
                        let _ = std::fs::remove_file(&runtime_path);
                    }
                }
            }
        }
    }
}

impl Drop for BackendManager {
    fn drop(&mut self) {
        self.terminate_child_sync();
    }
}

pub async fn fetch_health_pid(http: &reqwest::Client, base_url: &str) -> Option<u32> {
    let url = format!("{}/api/health", base_url.trim_end_matches('/'));
    let resp = http
        .get(&url)
        .header("Connection", "close")
        .timeout(Duration::from_millis(1000))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let payload = resp.json::<HealthPayload>().await.ok()?;
    if let Some(service) = payload.service.as_deref() {
        if service != "scu-urp-bridge" {
            return None;
        }
    }
    payload.pid.and_then(|p| u32::try_from(p).ok())
}

pub async fn check_health_owned_url(
    http: &reqwest::Client,
    base_url: &str,
    expected_pid: u32,
) -> bool {
    fetch_health_pid(http, base_url).await == Some(expected_pid)
}

pub async fn check_health_url(http: &reqwest::Client, base_url: &str) -> bool {
    let url = format!("{}/api/health", base_url.trim_end_matches('/'));
    match http
        .get(&url)
        .timeout(Duration::from_millis(1000))
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

/// 读取 `backend.rs` 调用端解析的 FastAPI 错误（兼容 422 数组 `detail`）。
fn extract_error_detail_text(body_text: &str, status: reqwest::StatusCode) -> String {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(body_text) {
        if let Some(detail) = val.get("detail") {
            if let Some(s) = detail.as_str().filter(|s| !s.trim().is_empty()) {
                return s.to_owned();
            }
            if let Some(arr) = detail.as_array().filter(|a| !a.is_empty()) {
                return arr
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .map(ToOwned::to_owned)
                            .or_else(|| item.get("msg").and_then(serde_json::Value::as_str).map(ToOwned::to_owned))
                            .unwrap_or_else(|| item.to_string())
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
            }
        }
    }
    serde_json::from_str::<ErrorDetail>(body_text)
        .ok()
        .and_then(|d| d.detail)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("HTTP {status}"))
}

pub async fn request_client_token_from(
    http: &reqwest::Client,
    base_url: &str,
    master_token: &str,
    client_id: &str,
    origin: &str,
) -> Result<ClientTokenResponse, String> {
    let url = format!("{}/api/auth/client-token", base_url.trim_end_matches('/'));
    let resp = http
        .post(&url)
        .header("X-Auth-Token", master_token)
        .json(&ClientTokenPayload { client_id, origin })
        .send()
        .await
        .map_err(|e| format!("请求后端签发客户端令牌失败: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        let body_text = resp.text().await.unwrap_or_default();
        let detail = extract_error_detail_text(&body_text, status);
        return Err(format!("后端拒绝签发客户端令牌 ({status}): {detail}"));
    }

    resp.json::<ClientTokenResponse>()
        .await
        .map_err(|e| format!("解析客户端令牌响应失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn make_temp_dir(name: &str) -> PathBuf {
        let unique = format!(
            "scu_urp_test_{}_{}_{}",
            name,
            std::process::id(),
            rand::random::<u64>()
        );
        let dir = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    fn touch_file(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create parent dirs");
        }
        std::fs::write(path, b"placeholder").expect("write placeholder file");
    }

    #[test]
    fn master_token_is_random_64_hex_chars() {
        let mut seen = HashSet::new();
        for _ in 0..16 {
            let tok = generate_master_token();
            assert_eq!(tok.len(), 64);
            assert!(tok.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
            assert!(seen.insert(tok));
        }
    }

    #[test]
    fn resolve_port_handles_valid_invalid_and_empty() {
        assert_eq!(resolve_port(None), 48080);
        assert_eq!(resolve_port(Some("")), 48080);
        assert_eq!(resolve_port(Some("  ")), 48080);
        assert_eq!(resolve_port(Some("0")), 48080);
        assert_eq!(resolve_port(Some("65536")), 48080);
        assert_eq!(resolve_port(Some("abc")), 48080);
        assert_eq!(resolve_port(Some(" 51234 ")), 51234);
    }

    #[test]
    fn resolve_data_dir_respects_scu_data_dir_and_appdata_fallback() {
        assert_eq!(
            resolve_data_dir(
                Some(r"D:\CustomData\scu"),
                Some(r"C:\Users\Test\AppData\Roaming"),
                Some(r"C:\Users\Test")
            ),
            PathBuf::from(r"D:\CustomData\scu")
        );
        assert_eq!(
            resolve_data_dir(
                Some("  "),
                Some(r"C:\Users\Test\AppData\Roaming"),
                Some(r"C:\Users\Test")
            ),
            PathBuf::from(r"C:\Users\Test\AppData\Roaming").join("scu-urp")
        );
        assert_eq!(
            resolve_data_dir(None, None, Some(r"C:\Users\Test")),
            PathBuf::from(r"C:\Users\Test")
                .join("AppData")
                .join("Roaming")
                .join("scu-urp")
        );
    }

    #[test]
    fn python_discovery_follows_priority_order() {
        let root = make_temp_dir("py_discovery");
        let exe_dir = root.join("release");
        let repo_dir = root.join("repo");
        touch_file(&repo_dir.join("server").join("app.py"));

        // 4. py -3.12 fallback
        let ctx_fallback = DiscoveryContext {
            exe_dir: Some(exe_dir.clone()),
            resource_dir: None,
            current_dir: Some(repo_dir.clone()),
            manifest_dir: None,
        };
        let spec4 = discover_python_launch(&ctx_fallback).expect("fallback py launcher");
        assert_eq!(spec4.strategy, "py_launcher_3_12");
        assert_eq!(spec4.program, PathBuf::from("py"));
        assert_eq!(spec4.args[0], "-3.12");
        assert!(spec4.args[1].ends_with(r"server\app.py") || spec4.args[1].ends_with("server/app.py"));

        // 3. repo .venv
        touch_file(&repo_dir.join(".venv").join("Scripts").join("python.exe"));
        let spec3 = discover_python_launch(&ctx_fallback).expect("repo venv");
        assert_eq!(spec3.strategy, "repo_venv");
        assert_eq!(
            spec3.program,
            repo_dir.join(".venv").join("Scripts").join("python.exe")
        );

        // 2. dev resources
        touch_file(
            &repo_dir
                .join("src-tauri")
                .join("resources")
                .join("python-runtime")
                .join("python.exe"),
        );
        let spec2 = discover_python_launch(&ctx_fallback).expect("dev resources");
        assert_eq!(spec2.strategy, "dev_resources");
        assert_eq!(
            spec2.program,
            repo_dir
                .join("src-tauri")
                .join("resources")
                .join("python-runtime")
                .join("python.exe")
        );

        // 1. release resources (highest priority)
        touch_file(
            &exe_dir
                .join("resources")
                .join("python-runtime")
                .join("python.exe"),
        );
        touch_file(&exe_dir.join("resources").join("server").join("app.py"));
        let spec1 = discover_python_launch(&ctx_fallback).expect("release resources");
        assert_eq!(spec1.strategy, "release_resources");
        assert_eq!(
            spec1.program,
            exe_dir
                .join("resources")
                .join("python-runtime")
                .join("python.exe")
        );
        assert_eq!(
            spec1.args,
            vec![exe_dir
                .join("resources")
                .join("server")
                .join("app.py")
                .to_string_lossy()
                .into_owned()]
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn issue_client_token_proxy_sends_master_token_and_maps_camel_case() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock server");
        let addr = listener.local_addr().expect("local addr");
        let expected_master = "a".repeat(64);
        let expected_master_clone = expected_master.clone();

        let server_task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut buf = vec![0u8; 4096];
            let n = socket.read(&mut buf).await.expect("read request");
            let req_text = String::from_utf8_lossy(&buf[..n]).to_string();

            assert!(req_text.starts_with("POST /api/auth/client-token HTTP/1.1"));
            let lower = req_text.to_lowercase();
            assert!(lower.contains(&format!("x-auth-token: {}", expected_master_clone)));

            let body_part = req_text.split("\r\n\r\n").nth(1).unwrap_or("");
            let parsed: serde_json::Value =
                serde_json::from_str(body_part).expect("valid JSON request body");
            assert_eq!(parsed["clientId"], "scu-web-1");
            assert_eq!(parsed["origin"], "http://tauri.localhost");

            let resp_body = serde_json::json!({
                "success": true,
                "token": "cli_mock_token_123",
                "tokenType": "client_bound",
                "clientId": "scu-web-1",
                "origin": "http://tauri.localhost",
                "expiresIn": 1800,
                "expiresAt": 1799999999u64
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            socket
                .write_all(resp.as_bytes())
                .await
                .expect("write response");
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("http client");
        let base_url = format!("http://{addr}");
        let res = request_client_token_from(
            &client,
            &base_url,
            &expected_master,
            "scu-web-1",
            "http://tauri.localhost",
        )
        .await
        .expect("issue client token");

        assert_eq!(res.token, "cli_mock_token_123");
        assert_eq!(res.expires_in, 1800);
        assert_eq!(res.expires_at, 1799999999);

        let serialized = serde_json::to_value(&res).expect("serialize camelCase");
        assert_eq!(serialized["token"], "cli_mock_token_123");
        assert_eq!(serialized["expiresIn"], 1800);
        assert_eq!(serialized["expiresAt"], 1799999999);
        assert!(serialized.get("expires_in").is_none());
        assert!(serialized.get("expires_at").is_none());

        server_task.await.expect("mock server task");
    }

    #[test]
    fn pick_available_port_skips_occupied_port() {
        let occupied = std::net::TcpListener::bind("127.0.0.1:0").expect("bind occupied port");
        let occupied_port = occupied.local_addr().expect("local addr").port();

        // allow_fallback=false 时严格保留显式指定端口
        assert_eq!(pick_available_port(occupied_port, false), occupied_port);

        // allow_fallback=true 时跳过已被占用的端口
        let picked = pick_available_port(occupied_port, true);
        assert_ne!(picked, occupied_port);
        assert!(picked >= 1);
    }

    #[tokio::test]
    async fn fetch_health_pid_parses_pid_and_matches_expected() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock health server");
        let addr = listener.local_addr().expect("local addr");

        let server_task = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.expect("accept");
                let mut buf = vec![0u8; 1024];
                let _ = socket.read(&mut buf).await.expect("read request");
                let body = r#"{"status":"ok","pid":42424}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(resp.as_bytes()).await.expect("write");
            }
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("http client");
        let base_url = format!("http://{addr}");

        assert_eq!(fetch_health_pid(&client, &base_url).await, Some(42424));
        assert!(check_health_owned_url(&client, &base_url, 42424).await);

        server_task.await.expect("mock health task");
    }

    #[test]
    fn load_or_create_master_token_persists_and_restricts_acl() {
        let dir = make_temp_dir("master_acl");
        let tok1 = load_or_create_master_token(&dir);
        let tok2 = load_or_create_master_token(&dir);
        assert_eq!(tok1.len(), 64);
        assert!(tok1.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert_eq!(tok1, tok2);

        let secret_path = dir.join(".auth_secret");
        assert!(secret_path.is_file());

        #[cfg(windows)]
        {
            let out = std::process::Command::new("icacls")
                .arg(&secret_path)
                .output()
                .expect("run icacls");
            assert!(out.status.success(), "icacls should succeed");
            let text = String::from_utf8_lossy(&out.stdout);
            assert!(
                !text.contains("(I)"),
                "expected protected DACL without inherited ACEs, got: {text}"
            );
            assert!(
                !text.contains("Everyone"),
                "expected no Everyone ACE, got: {text}"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
