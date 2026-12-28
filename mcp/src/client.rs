//! HTTP 客户端与鉴权重试模块：负责向本地川大教务后端发起请求、注入双头鉴权、401 刷新重试与友好断连提示。

use std::time::Duration;

use reqwest::Method;
use serde_json::{Value, json};
use tokio::sync::RwLock;

use crate::config::{Config, DEFAULT_SERVICE_URL};
use crate::launcher::{ensure_local_backend, is_loopback_url, probe_health_once};

/// 统一的后端调用结果（对应 index.js 中的 `{ success, data, error }`）
#[derive(Debug, Clone)]
pub struct BackendResponse {
    pub success: bool,
    pub data: Value,
    pub error: Option<String>,
}

impl BackendResponse {
    pub fn ok(data: Value) -> Self {
        Self {
            success: true,
            data,
            error: None,
        }
    }

    pub fn err(error: impl Into<String>, data: Value) -> Self {
        Self {
            success: false,
            data,
            error: Some(error.into()),
        }
    }

    pub fn error_str(&self) -> &str {
        self.error.as_deref().unwrap_or("未知错误")
    }
}

/// 面向川大教务本地 Python 后端的异步 HTTP 客户端
#[derive(Debug)]
pub struct BackendClient {
    http: reqwest::Client,
    config: Config,
    active_service_url: RwLock<String>,
    cached_token: RwLock<Option<String>>,
}

impl BackendClient {
    /// 构建后端客户端实例（回环地址强制 `.no_proxy().tcp_nodelay(true)` 消除代理劫持）
    pub fn new(config: Config) -> Self {
        let initial_token = config.resolve_auth_token();
        let initial_url = config.service_url.clone();
        let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(30));
        if is_loopback_url(&initial_url) {
            builder = builder.no_proxy().tcp_nodelay(true);
        }
        let http = builder.build().unwrap_or_else(|_| reqwest::Client::new());

        Self {
            http,
            config,
            active_service_url: RwLock::new(initial_url),
            cached_token: RwLock::new(initial_token),
        }
    }

    /// 获取当前配置的后端基础 URL
    pub fn service_url(&self) -> &str {
        &self.config.service_url
    }

    /// 获取写操作开关状态
    pub fn allow_write(&self) -> bool {
        self.config.allow_write
    }

    /// 获取当前缓存的认证令牌；若为空则尝试重新解析一次
    async fn current_token(&self) -> Option<String> {
        {
            let guard = self.cached_token.read().await;
            if guard.is_some() {
                return guard.clone();
            }
        }
        let resolved = self.config.resolve_auth_token();
        if resolved.is_some() {
            let mut guard = self.cached_token.write().await;
            *guard = resolved.clone();
        }
        resolved
    }

    /// 构造并发送单次 HTTP 请求
    async fn send_once(
        &self,
        url: &str,
        method: &Method,
        body: Option<&Value>,
        token: Option<&str>,
    ) -> Result<reqwest::Response, reqwest::Error> {
        let mut req = self.http.request(method.clone(), url);
        if let Some(t) = token.filter(|s| !s.is_empty()) {
            req = req
                .header("X-Auth-Token", t)
                .header("Authorization", format!("Bearer {t}"));
        }
        if let Some(json_body) = body {
            req = req.json(json_body);
        }
        req.send().await
    }

    /// 构造目标完整 URL
    fn build_target_url(base_url: &str, endpoint: &str) -> String {
        if endpoint.starts_with("http://") || endpoint.starts_with("https://") {
            endpoint.to_owned()
        } else if endpoint.starts_with('/') {
            format!("{base_url}{endpoint}")
        } else {
            format!("{base_url}/{endpoint}")
        }
    }

    /// 断连恢复：优先热重读 `runtime.json` 并探活（含回退默认 48080 端口），避免陈旧 `runtime.json` 导致重复拉起双后端
    async fn discover_live_loopback_url(&self, failed_url: &str) -> Option<String> {
        if self.config.explicit_service_url {
            return None;
        }
        let mut candidates = Vec::new();
        if let Some(rt_url) = self.config.refresh_runtime_service_url()
            && rt_url != failed_url
        {
            candidates.push(rt_url);
        }
        if failed_url != DEFAULT_SERVICE_URL && !candidates.iter().any(|u| u == DEFAULT_SERVICE_URL) {
            candidates.push(DEFAULT_SERVICE_URL.to_owned());
        }
        for cand in candidates {
            if probe_health_once(&self.http, &cand, Duration::from_millis(600)).await {
                let mut guard = self.active_service_url.write().await;
                *guard = cand.clone();
                return Some(cand);
            }
        }
        None
    }

    /// 从磁盘强制刷新令牌缓存（用于后端刚唤醒或 401 时感知新生成的 `.auth_secret`）
    async fn refresh_token_from_disk(&self) -> Option<String> {
        if let Some(disk_tok) = self.config.load_disk_token() {
            let mut guard = self.cached_token.write().await;
            *guard = Some(disk_tok.clone());
            return Some(disk_tok);
        }
        self.current_token().await
    }

    /// 调用后端 REST 接口，支持：
    /// - 自动携带 `X-Auth-Token` 与 `Authorization: Bearer`
    /// - 断连时热重读 `runtime.json` 探活或按需无窗口自拉起后端，并刷新磁盘令牌缓存
    /// - 遇到 HTTP 401 时从磁盘重新加载 `.auth_secret` 并重试一次
    /// - 连接失败时返回可操作中文排障引导
    pub async fn call_backend(
        &self,
        endpoint: &str,
        method: Method,
        body: Option<Value>,
        err_prefix: &str,
    ) -> BackendResponse {
        let mut base_url = self.active_service_url.read().await.clone();
        let mut url = Self::build_target_url(&base_url, endpoint);

        let mut used_token = self.current_token().await;
        let first_resp = match self
            .send_once(&url, &method, body.as_ref(), used_token.as_deref())
            .await
        {
            Ok(resp) => resp,
            Err(e) => {
                let mut recovered = false;
                if e.is_connect() && is_loopback_url(&base_url) {
                    // 1. 优先感知端口迁移或默认 48080 上已存活的同族后端，杜绝拉起双实例
                    if let Some(live_url) = self.discover_live_loopback_url(&base_url).await {
                        base_url = live_url;
                        url = Self::build_target_url(&base_url, endpoint);
                        used_token = self.refresh_token_from_disk().await;
                        recovered = true;
                    } else if self.config.auto_start_backend {
                        // 若原先指向陈旧 runtime.json 的非默认端口，优先尝试在默认 48080 拉起
                        if !self.config.explicit_service_url && base_url != DEFAULT_SERVICE_URL {
                            base_url = DEFAULT_SERVICE_URL.to_owned();
                            url = Self::build_target_url(&base_url, endpoint);
                            let mut guard = self.active_service_url.write().await;
                            *guard = base_url.clone();
                        }
                        if ensure_local_backend(&self.http, &self.config, &base_url, used_token.as_deref()).await {
                            used_token = self.refresh_token_from_disk().await;
                            recovered = true;
                        }
                    }
                }
                if recovered {
                    match self
                        .send_once(&url, &method, body.as_ref(), used_token.as_deref())
                        .await
                    {
                        Ok(retry_resp) => retry_resp,
                        Err(retry_err) => {
                            return BackendResponse::err(
                                format_unreachable_error(
                                    err_prefix,
                                    &base_url,
                                    &retry_err.to_string(),
                                ),
                                Value::Null,
                            );
                        }
                    }
                } else {
                    return BackendResponse::err(
                        format_unreachable_error(
                            err_prefix,
                            &base_url,
                            &e.to_string(),
                        ),
                        Value::Null,
                    );
                }
            }
        };

        let final_resp = if first_resp.status().as_u16() == 401 {
            if let Some(disk_token) = self.config.load_disk_token()
                && used_token.as_deref() != Some(disk_token.as_str())
            {
                {
                    let mut guard = self.cached_token.write().await;
                    *guard = Some(disk_token.clone());
                }
                match self
                    .send_once(&url, &method, body.as_ref(), Some(&disk_token))
                    .await
                {
                    Ok(retry_resp) => retry_resp,
                    Err(e) => {
                        return BackendResponse::err(
                            format_unreachable_error(
                                err_prefix,
                                &base_url,
                                &e.to_string(),
                            ),
                            Value::Null,
                        );
                    }
                }
            } else {
                first_resp
            }
        } else {
            first_resp
        };

        let status = final_resp.status();
        let data: Value = final_resp
            .json::<Value>()
            .await
            .unwrap_or_else(|_| json!({}));

        if !status.is_success() {
            let err_msg = extract_http_error(&data, status.as_u16());
            return BackendResponse::err(err_msg, data);
        }

        BackendResponse::ok(data)
    }

    /// 便捷 GET 请求
    pub async fn get(&self, endpoint: &str, err_prefix: &str) -> BackendResponse {
        self.call_backend(endpoint, Method::GET, None, err_prefix)
            .await
    }

    /// 便捷 POST JSON 请求
    pub async fn post(&self, endpoint: &str, body: Value, err_prefix: &str) -> BackendResponse {
        self.call_backend(endpoint, Method::POST, Some(body), err_prefix)
            .await
    }

    /// 申请短时效一次性下载 Ticket，避免在工具输出中暴露主 Token
    pub async fn issue_download_ticket(&self) -> String {
        let res = self
            .post(
                "/api/auth/ticket",
                json!({ "scope": "download" }),
                "无法连接到本地教务后端",
            )
            .await;
        if res.success
            && let Some(ticket) = res.data.get("ticket").and_then(Value::as_str)
            && !ticket.is_empty()
        {
            return ticket.to_owned();
        }
        String::new()
    }
}

/// 从后端错误响应 JSON 提取可读错误信息（兼容 FastAPI 422 数组型 `detail`）
fn extract_http_error(data: &Value, status_code: u16) -> String {
    if let Some(detail) = data.get("detail") {
        if let Some(s) = detail.as_str()
            && !s.trim().is_empty()
        {
            return s.to_owned();
        }
        if let Some(arr) = detail.as_array()
            && !arr.is_empty()
        {
            let parts: Vec<String> = arr
                .iter()
                .map(|item| {
                    if let Some(s) = item.as_str() {
                        s.to_owned()
                    } else if let Some(msg) = item.get("msg").and_then(Value::as_str) {
                        msg.to_owned()
                    } else {
                        item.to_string()
                    }
                })
                .collect();
            return parts.join("; ");
        }
    }
    if let Some(msg) = data.get("message").and_then(Value::as_str)
        && !msg.trim().is_empty()
    {
        return msg.to_owned();
    }
    format!("HTTP {status_code}")
}

/// 生成后端不可达时的可操作中文排障信息
pub fn format_unreachable_error(err_prefix: &str, service_url: &str, detail: &str) -> String {
    format!(
        "{err_prefix} ({service_url}): {detail}\n\
        排查建议：\n\
        1. 请先启动「川大教务助手」桌面端 (SCU URP Desktop)，或在项目根目录运行 `py -3.12 server/app.py` 启动本地后端；\n\
        2. 如后端运行在非默认端口，请检查并设置环境变量 `SCU_SERVICE_URL` 或 `SCU_PORT`。"
    )
}
