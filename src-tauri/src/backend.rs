//! Python 后端进程生命周期管理：随机主密钥生成、环境配置、4 级路径发现、
//! Windows Job Object 托管、健康探针轮询、受保护客户端令牌代理与优雅退出。

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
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

/// 解析 `SCU_PORT` 环境变量（合法范围 1..=65535，无效或缺失时回退 48080）。
pub fn resolve_port(env_val: Option<&str>) -> u16 {
    match env_val.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match raw.parse::<u16>() {
            Ok(port) if port >= 1 => port,
            _ => DEFAULT_PORT,
        },
        None => DEFAULT_PORT,
    }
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

/// 按固定 4 级优先级发现 Python 解释器与 `server/app.py`：
/// 1. Release resources: `resources/python-runtime/python.exe` + `resources/server/app.py`
/// 2. Dev resources: `src-tauri/resources/python-runtime/python.exe` + repo `server/app.py`
/// 3. Repo `.venv/Scripts/python.exe` + repo `server/app.py`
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

    // 3. Repo .venv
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

struct ManagedProcess {
    child: Child,
    job: Option<JobObject>,
}

pub struct BackendManager {
    port: u16,
    data_dir: PathBuf,
    master_token: String,
    resource_dir: Mutex<Option<PathBuf>>,
    http: reqwest::Client,
    lifecycle_lock: AsyncMutex<()>,
    process: Mutex<Option<ManagedProcess>>,
}

impl BackendManager {
    pub fn new() -> Result<Self, String> {
        let port = resolve_port(std::env::var("SCU_PORT").ok().as_deref());
        let data_dir = resolve_data_dir(
            std::env::var("SCU_DATA_DIR").ok().as_deref(),
            std::env::var("APPDATA").ok().as_deref(),
            std::env::var("USERPROFILE").ok().as_deref(),
        );
        let data_dir = normalize_windows_path(&data_dir);
        std::fs::create_dir_all(&data_dir)
            .map_err(|e| format!("创建数据目录 {} 失败: {e}", data_dir.display()))?;

        let master_token = generate_master_token();
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

        Ok(Self {
            port,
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
        self.port
    }

    pub fn service_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn discovery_context(&self) -> DiscoveryContext {
        let res_dir = self.resource_dir.lock().ok().and_then(|g| g.clone());
        DiscoveryContext::from_runtime(res_dir)
    }

    fn has_live_child(&self) -> bool {
        let mut guard = match self.process.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        if let Some(managed) = guard.as_mut() {
            match managed.child.try_wait() {
                Ok(None) => return true,
                _ => {
                    *guard = None;
                }
            }
        }
        false
    }

    pub async fn check_health(&self) -> bool {
        check_health_url(&self.http, &self.service_url()).await
    }

    /// 确保本地 Python 后端处于存活且就绪状态（按需拉起并轮询 `/api/health`）。
    pub async fn ensure_running(&self) -> Result<(), String> {
        let _guard = self.lifecycle_lock.lock().await;

        if self.has_live_child() && self.check_health().await {
            return Ok(());
        }

        // 若旧进程已退出，清理残留句柄后再重新拉起
        self.terminate_child_sync();

        let ctx = self.discovery_context();
        let spec = discover_python_launch(&ctx)?;

        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.working_dir)
            .env("SCU_AUTH_TOKEN", &self.master_token)
            .env("SCU_PORT", self.port.to_string())
            .env("SCU_DATA_DIR", &self.data_dir)
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUTF8", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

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
            });
        }

        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if self.check_health().await {
                return Ok(());
            }
            if !self.has_live_child() {
                return Err(format!(
                    "Python 后端启动后提前退出 (strategy={}, port={})",
                    spec.strategy, self.port
                ));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        self.terminate_child_sync();
        Err(format!(
            "等待 Python 后端健康检查超时 ({}/api/health)",
            self.service_url()
        ))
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

            // 等待后端在 0.2s 延迟后自行退出
            let deadline = Instant::now() + Duration::from_millis(1500);
            while Instant::now() < deadline {
                if !self.has_live_child() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
        self.terminate_child_sync();
    }

    /// 同步兜底终止与 Job Object 清理（用于进程退出钩子）。
    pub fn terminate_child_sync(&self) {
        if let Ok(mut guard) = self.process.lock() {
            if let Some(mut managed) = guard.take() {
                if let Ok(None) = managed.child.try_wait() {
                    let _ = managed.child.kill();
                    let _ = managed.child.wait();
                }
                drop(managed.job.take());
            }
        }
    }
}

impl Drop for BackendManager {
    fn drop(&mut self) {
        self.terminate_child_sync();
    }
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
        let detail = serde_json::from_str::<ErrorDetail>(&body_text)
            .ok()
            .and_then(|d| d.detail)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("HTTP {status}"));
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
}
