//! 全面集成与单元测试：覆盖 21 个工具注册、路由/参数映射、双头鉴权与 401 重试、写开关拦截/放行、断连友好提示及 rmcp 协议握手。

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use chrono::{Datelike, FixedOffset, Utc};
use rmcp::model::{CallToolRequestParams, ClientCapabilities, ClientConfig, Implementation};
use rmcp::{ClientHandler, ServiceExt};
use scu_mcp::client::BackendClient;
use scu_mcp::config::{
    Config, load_runtime_service_url, parse_allow_write, parse_auto_start, resolve_service_url,
};
use scu_mcp::launcher::{extract_port, is_loopback_url};
use scu_mcp::server::ScuMcpServer;
use scu_mcp::tools::{all_tools, dispatch_tool};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

#[derive(Debug, Clone)]
struct RecordedRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Value,
}

type MockResponder = Arc<dyn Fn(&RecordedRequest) -> (u16, Value) + Send + Sync>;

struct MockServer {
    base_url: String,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl MockServer {
    async fn start(responder: MockResponder) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs_clone = Arc::clone(&requests);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let reqs = Arc::clone(&reqs_clone);
                let resp_fn = Arc::clone(&responder);
                tokio::spawn(async move {
                    if let Some(req) = read_http_request(&mut stream).await {
                        let (status, json_body) = resp_fn(&req);
                        reqs.lock().await.push(req);
                        let body_bytes = serde_json::to_vec(&json_body).unwrap();
                        let reason = match status {
                            200 => "OK",
                            401 => "Unauthorized",
                            404 => "Not Found",
                            500 => "Internal Server Error",
                            _ => "Status",
                        };
                        let header = format!(
                            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body_bytes.len()
                        );
                        let _ = stream.write_all(header.as_bytes()).await;
                        let _ = stream.write_all(&body_bytes).await;
                        let _ = stream.flush().await;
                    }
                });
            }
        });

        Self {
            base_url: format!("http://127.0.0.1:{}", addr.port()),
            requests,
            handle,
        }
    }

    async fn take_requests(&self) -> Vec<RecordedRequest> {
        let mut guard = self.requests.lock().await;
        std::mem::take(&mut *guard)
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<RecordedRequest> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };

    let head_str = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next()?;
    let mut rl_parts = request_line.split_whitespace();
    let method = rl_parts.next()?.to_owned();
    let target = rl_parts.next()?.to_owned();

    let mut headers = HashMap::new();
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    let body_start = header_end + 4;
    while buf.len() - body_start < content_length {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body_slice = &buf[body_start..buf.len().min(body_start + content_length)];
    let body = if body_slice.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(body_slice).unwrap_or(Value::Null)
    };

    Some(RecordedRequest {
        method,
        target,
        headers,
        body,
    })
}

fn call_args(val: Value) -> Option<Map<String, Value>> {
    match val {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn extract_text(res: &rmcp::model::CallToolResult) -> String {
    res.content
        .iter()
        .filter_map(|c| c.as_text().map(|t| t.text.as_str()))
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn test_all_21_tools_registered_with_exact_schemas() {
    let tools = all_tools();
    let expected_names = vec![
        "scu_get_schedule",
        "scu_get_grades",
        "scu_get_exams",
        "scu_export_exam_calendar",
        "scu_export_calendar",
        "scu_get_free_classrooms",
        "scu_get_study_plan",
        "scu_get_electricity",
        "scu_get_electricity_history",
        "scu_create_electricity_recharge",
        "scu_get_card_info",
        "scu_get_card_bookkeeping",
        "scu_get_network_status",
        "scu_offline_network_device",
        "scu_get_app_square",
        "scu_get_shuttle_bus",
        "scu_get_lost_cards",
        "scu_get_library_info",
        "scu_get_todos",
        "scu_add_todo",
        "scu_update_todo",
    ];

    let actual_names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(actual_names, expected_names);
    assert_eq!(tools.len(), 21);

    for tool in &tools {
        let desc = tool.description.as_deref().unwrap_or("");
        assert!(!desc.is_empty(), "tool {} missing description", tool.name);
        let schema = &tool.input_schema;
        assert_eq!(schema.get("type").and_then(Value::as_str), Some("object"));
        assert_eq!(
            schema.get("additionalProperties").and_then(Value::as_bool),
            Some(false)
        );
    }

    let by_name = |name: &str| tools.iter().find(|t| t.name.as_ref() == name).unwrap();

    let recharge = by_name("scu_create_electricity_recharge");
    assert_eq!(
        recharge.input_schema.get("required").unwrap(),
        &json!(["type", "amount"])
    );
    assert_eq!(
        recharge.input_schema["properties"]["type"]["enum"],
        json!([1, 2])
    );

    let classrooms = by_name("scu_get_free_classrooms");
    assert_eq!(
        classrooms.input_schema["properties"]["timeSlot"]["enum"],
        json!(["morning", "afternoon", "evening", "all"])
    );

    let offline = by_name("scu_offline_network_device");
    assert_eq!(
        offline.input_schema.get("required").unwrap(),
        &json!(["deviceId"])
    );

    let add_todo = by_name("scu_add_todo");
    assert_eq!(
        add_todo.input_schema.get("required").unwrap(),
        &json!(["courseName", "title"])
    );

    let update_todo = by_name("scu_update_todo");
    assert_eq!(
        update_todo.input_schema.get("required").unwrap(),
        &json!(["action"])
    );
    assert_eq!(
        update_todo.input_schema["properties"]["action"]["enum"],
        json!(["complete", "reopen", "delete"])
    );
}

#[test]
fn test_service_url_write_flag_and_auth_precedence() {
    // 1. Service URL 优先级
    assert_eq!(
        resolve_service_url(Some("http://127.0.0.1:59000/"), Some("49000")),
        "http://127.0.0.1:59000"
    );
    assert_eq!(
        resolve_service_url(Some("   "), Some("49123")),
        "http://127.0.0.1:49123"
    );
    assert_eq!(
        resolve_service_url(None, Some("invalid")),
        "http://127.0.0.1:48080"
    );
    assert_eq!(
        resolve_service_url(None, Some("0")),
        "http://127.0.0.1:48080"
    );
    assert_eq!(resolve_service_url(None, None), "http://127.0.0.1:48080");

    // 2. 写操作开关解析
    assert!(!parse_allow_write(None));
    assert!(!parse_allow_write(Some("")));
    assert!(!parse_allow_write(Some("false")));
    assert!(!parse_allow_write(Some("0")));
    assert!(!parse_allow_write(Some("no")));
    assert!(parse_allow_write(Some("true")));
    assert!(parse_allow_write(Some(" TRUE ")));
    assert!(parse_allow_write(Some("1")));
    assert!(parse_allow_write(Some("Yes")));

    // 3. 认证令牌 6 级优先级
    let tmp = tempfile_dir("scu_mcp_auth_prec");
    let data_dir = tmp.join("data_dir");
    let appdata_dir = tmp.join("appdata");
    let exe_root = tmp.join("repo");
    let exe_path = exe_root.join("mcp").join("target").join("release").join("scu-mcp.exe");
    let cwd_dir = tmp.join("cwd");

    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(appdata_dir.join("scu-urp")).unwrap();
    std::fs::create_dir_all(exe_root.join("server")).unwrap();
    std::fs::create_dir_all(cwd_dir.join("server")).unwrap();

    std::fs::write(cwd_dir.join(".auth_secret"), "tok-cwd-root").unwrap();
    let c6 = Config::from_parts(
        None,
        None,
        None,
        None,
        Some(data_dir.to_str().unwrap()),
        Some(appdata_dir.to_str().unwrap()),
        Some(exe_path.as_path()),
        Some(cwd_dir.as_path()),
    );
    assert_eq!(c6.resolve_auth_token().as_deref(), Some("tok-cwd-root"));

    std::fs::write(cwd_dir.join("server").join(".auth_secret"), "tok-cwd-server").unwrap();
    assert_eq!(c6.resolve_auth_token().as_deref(), Some("tok-cwd-server"));

    std::fs::write(exe_root.join("server").join(".auth_secret"), "tok-exe-ancestor").unwrap();
    assert_eq!(c6.resolve_auth_token().as_deref(), Some("tok-exe-ancestor"));

    std::fs::write(
        appdata_dir.join("scu-urp").join(".auth_secret"),
        "tok-appdata",
    )
    .unwrap();
    assert_eq!(c6.resolve_auth_token().as_deref(), Some("tok-appdata"));

    std::fs::write(data_dir.join(".auth_secret"), "tok-data-dir").unwrap();
    assert_eq!(c6.resolve_auth_token().as_deref(), Some("tok-data-dir"));

    let c1 = Config::from_parts(
        None,
        None,
        None,
        Some("tok-env"),
        Some(data_dir.to_str().unwrap()),
        Some(appdata_dir.to_str().unwrap()),
        Some(exe_path.as_path()),
        Some(cwd_dir.as_path()),
    );
    assert_eq!(c1.resolve_auth_token().as_deref(), Some("tok-env"));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_auth_headers_and_401_disk_reload_retry() {
    let tmp = tempfile_dir("scu_mcp_401_retry");
    let data_dir = tmp.join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let secret_file = data_dir.join(".auth_secret");
    std::fs::write(&secret_file, "stale-secret").unwrap();

    let secret_for_mock = secret_file.clone();
    let mock = MockServer::start(Arc::new(move |req| {
        let x_tok = req.headers.get("x-auth-token").map(String::as_str);
        if x_tok == Some("stale-secret") {
            // 模拟后端密钥轮转写入磁盘，并返回 401 触发客户端刷新重试
            std::fs::write(&secret_for_mock, "rotated-secret").unwrap();
            return (401, json!({ "detail": "Unauthorized" }));
        }
        if x_tok == Some("rotated-secret") {
            return (200, json!({ "totalCourses": 7, "courses": [] }));
        }
        (401, json!({ "detail": "Missing token" }))
    }))
    .await;

    let cfg = Config::from_parts(
        Some(&mock.base_url),
        None,
        None,
        None,
        Some(data_dir.to_str().unwrap()),
        None,
        None,
        Some(Path::new(".")),
    );
    let client = BackendClient::new(cfg);

    let res = dispatch_tool(&client, "scu_get_schedule", None)
        .await
        .unwrap();
    assert_ne!(res.is_error, Some(true));
    assert!(extract_text(&res).contains("7 门课程"));

    let reqs = mock.take_requests().await;
    assert_eq!(reqs.len(), 2);
    assert_eq!(
        reqs[0].headers.get("x-auth-token").map(String::as_str),
        Some("stale-secret")
    );
    assert_eq!(
        reqs[0].headers.get("authorization").map(String::as_str),
        Some("Bearer stale-secret")
    );
    assert_eq!(
        reqs[1].headers.get("x-auth-token").map(String::as_str),
        Some("rotated-secret")
    );
    assert_eq!(
        reqs[1].headers.get("authorization").map(String::as_str),
        Some("Bearer rotated-secret")
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_write_protection_blocks_without_http_requests() {
    let mock = MockServer::start(Arc::new(|_req| (200, json!({ "success": true })))).await;
    let cfg = Config::from_parts(
        Some(&mock.base_url),
        None,
        Some("false"),
        Some("test-token"),
        None,
        None,
        None,
        None,
    );
    let client = BackendClient::new(cfg);

    let cases = [
        (
            "scu_create_electricity_recharge",
            json!({ "type": 1, "amount": 50 }),
        ),
        (
            "scu_offline_network_device",
            json!({ "deviceId": "AA:BB:CC:DD:EE:FF" }),
        ),
        (
            "scu_add_todo",
            json!({ "courseName": "编译原理", "title": "作业1" }),
        ),
        (
            "scu_update_todo",
            json!({ "action": "complete", "id": "t1" }),
        ),
    ];

    for (name, args) in cases {
        let res = dispatch_tool(&client, name, call_args(args)).await.unwrap();
        assert_eq!(res.is_error, Some(true), "{name} should be rejected");
        let text = extract_text(&res);
        assert!(text.contains("SCU_MCP_ALLOW_WRITE"), "{name}: {text}");
    }

    let reqs = mock.take_requests().await;
    assert_eq!(
        reqs.len(),
        0,
        "write-protected tools must NEVER hit backend when disabled"
    );
}

#[tokio::test]
async fn test_write_tools_forward_when_enabled() {
    let todos_state = Arc::new(std::sync::Mutex::new(vec![json!({
        "id": "old-1",
        "courseName": "高等数学",
        "title": "旧待办",
        "completed": false,
        "createdAt": "03/01"
    })]));
    let todos_clone = Arc::clone(&todos_state);

    let mock = MockServer::start(Arc::new(move |req| match (req.method.as_str(), req.target.as_str()) {
        ("POST", "/api/electricity/recharge") => (
            200,
            json!({
                "success": true,
                "orderNo": "ORD2026001",
                "amount": 100,
                "feeType": "空调电费",
                "type": 2,
                "roomName": "江安12舍101",
                "payUrl": "https://pay.scu.edu.cn/1",
                "message": "ok"
            }),
        ),
        ("POST", "/api/wfw/network/offline") => (200, json!({ "message": "已下线" })),
        ("GET", "/api/schedule") => (
            200,
            json!({
                "totalCourses": 1,
                "courses": [{ "name": "编译原理", "schedules": [] }]
            }),
        ),
        ("GET", "/api/todos") => {
            let list = todos_clone.lock().unwrap().clone();
            (200, json!({ "todos": list }))
        }
        ("POST", "/api/todos") => {
            let next = req
                .body
                .get("todos")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            *todos_clone.lock().unwrap() = next;
            (200, json!({ "success": true }))
        }
        _ => (404, json!({ "detail": "not found" })),
    }))
    .await;

    let cfg = Config::from_parts(
        Some(&mock.base_url),
        None,
        Some("YES"),
        Some("tok"),
        None,
        None,
        None,
        None,
    );
    let client = BackendClient::new(cfg);

    // 1. 电费充值
    let r1 = dispatch_tool(
        &client,
        "scu_create_electricity_recharge",
        call_args(json!({ "type": 2, "amount": 100 })),
    )
    .await
    .unwrap();
    assert_ne!(r1.is_error, Some(true));
    assert!(extract_text(&r1).contains("ORD2026001"));

    // 2. 校园网下线（验证 MAC 规范化）
    let r2 = dispatch_tool(
        &client,
        "scu_offline_network_device",
        call_args(json!({ "deviceId": "fe:05:a9:9b:39:a3", "ip": "10.0.0.8" })),
    )
    .await
    .unwrap();
    assert_ne!(r2.is_error, Some(true));
    assert!(extract_text(&r2).contains("fe:05:a9:9b:39:a3"));

    // 3. 添加待办（自动匹配课表课程名 "编译原理"）
    let r3 = dispatch_tool(
        &client,
        "scu_add_todo",
        call_args(json!({ "courseName": "编译", "title": "提交实验三" })),
    )
    .await
    .unwrap();
    assert_ne!(r3.is_error, Some(true));
    let r3_text = extract_text(&r3);
    assert!(r3_text.contains("编译原理"), "{r3_text}");
    assert!(r3_text.contains("提交实验三"), "{r3_text}");

    // 4. 更新待办（关键词匹配并标记完成，然后删除）
    let r4 = dispatch_tool(
        &client,
        "scu_update_todo",
        call_args(json!({ "action": "complete", "keyword": "实验三" })),
    )
    .await
    .unwrap();
    assert_ne!(r4.is_error, Some(true));
    assert!(extract_text(&r4).contains("已标记完成"));

    let r5 = dispatch_tool(
        &client,
        "scu_update_todo",
        call_args(json!({ "action": "delete", "id": "old-1" })),
    )
    .await
    .unwrap();
    assert_ne!(r5.is_error, Some(true));
    assert!(extract_text(&r5).contains("已删除"));

    let reqs = mock.take_requests().await;
    let offline_req = reqs
        .iter()
        .find(|r| r.target == "/api/wfw/network/offline")
        .unwrap();
    assert_eq!(offline_req.body["deviceId"], "FE05A99B39A3");
    assert_eq!(offline_req.body["ip"], "10.0.0.8");
}

#[tokio::test]
async fn test_all_17_readonly_tools_routing_params_and_render() {
    let beijing = FixedOffset::east_opt(8 * 3600).unwrap();
    let today_day = Utc::now().with_timezone(&beijing).weekday().number_from_monday() as i64;
    let mock = MockServer::start(Arc::new(move |req| {
        let (path, query) = req
            .target
            .split_once('?')
            .unwrap_or((req.target.as_str(), ""));
        match (req.method.as_str(), path) {
            ("POST", "/api/auth/ticket") => (200, json!({ "ticket": "tkt_abc123" })),
            ("GET", "/api/schedule") => (
                200,
                json!({
                    "totalCourses": 2,
                    "courses": [
                        {
                            "name": "操作系统",
                            "property": "必修",
                            "credit": 4,
                            "teacher": "张老师",
                            "schedules": [{ "day": today_day, "startSession": 1, "continuingSessions": 2, "building": "一教A", "classroom": "101" }]
                        },
                        {
                            "name": "大学物理",
                            "property": "必修",
                            "credit": 3,
                            "teacher": "李老师",
                            "schedules": [{ "day": if today_day == 7 { 1 } else { today_day + 1 }, "startSession": 3, "continuingSessions": 2, "building": "二基楼", "classroom": "202" }]
                        }
                    ]
                }),
            ),
            ("GET", "/api/grades") => (
                200,
                json!({
                    "requiredGpa": 3.85,
                    "requiredCourses": 10,
                    "requiredCredit": 30,
                    "overallGpa": 3.80,
                    "totalCourses": 12,
                    "totalCredit": 35,
                    "overallAvgScore": 89.5,
                    "grades": [
                        { "term": "2025-2026学年秋", "isRequired": true, "name": "OS" },
                        { "term": "2025-2026学年春", "isRequired": false, "name": "Art" }
                    ]
                }),
            ),
            ("GET", "/api/exams") => (
                200,
                json!({
                    "quizRequired": false,
                    "exams": [{ "courseName": "操作系统", "examTime": "2026-06-20 09:00", "location": "一教A201", "seatNumber": "18" }]
                }),
            ),
            ("POST", "/api/exams/export-ics") => (
                200,
                json!({
                    "success": true,
                    "eventCount": 3,
                    "skippedCount": 1,
                    "alarmMinutesList": req.body["alarmMinutesList"],
                    "downloadUrl": "/api/exams/export-ics?download=true"
                }),
            ),
            ("GET", "/api/schedule/export-ics") => (
                200,
                json!({
                    "success": true,
                    "eventCount": 48,
                    "startDate": "2026-08-31",
                    "alarmMinutes": 15,
                    "downloadUrl": "/api/schedule/export-ics?download=true"
                }),
            ),
            ("GET", "/api/classrooms/free") => (
                200,
                json!({
                    "campus": "江安",
                    "building": "一教A座",
                    "queryDate": "2026-09-01",
                    "teachingWeek": 1,
                    "dayOfWeek": 2,
                    "targetLabel": "全天",
                    "targetFreeCount": 1,
                    "freeAllDayCount": 1,
                    "totalClassrooms": 10,
                    "classrooms": [{ "name": "一教A101", "capacity": 120, "hasAirConditioner": true, "isTargetFree": true, "consecutiveFreeSessions": 4 }]
                }),
            ),
            ("GET", "/api/program/scheme") => (
                200,
                json!({
                    "major": "计算机科学与技术",
                    "grade": "2024级",
                    "programName": "计科培养方案",
                    "college": "计算机学院",
                    "completedCredits": 80,
                    "inProgressCredits": 20,
                    "requiredTotalCredits": 160,
                    "baseStats": { "overallAvgScore": 88.2, "overallGpa": 3.75, "requiredAvgScore": 89.0, "requiredGpa": 3.82 },
                    "completedCourses": [1, 2],
                    "inProgressCourses": [3],
                    "pendingCourses": [4, 5, 6],
                    "satisfiedCourses": [7]
                }),
            ),
            ("GET", "/api/electricity/status") => (
                200,
                json!({
                    "roomDisplay": "江安12舍101",
                    "cusName": "张三",
                    "cusNo": "20240001",
                    "air": { "balance": 8.5, "price": 0.5464 },
                    "light": { "balance": 20.0, "price": 0.5464 }
                }),
            ),
            ("GET", "/api/electricity/history") => (
                200,
                json!({
                    "days": if query.contains("days=7") { 7 } else { 14 },
                    "isInsufficient": false,
                    "summary": {
                        "currentTotalDegrees": 28.5,
                        "currentAirDegrees": 8.5,
                        "currentLightDegrees": 20.0,
                        "avgDailyUsage": 3.2,
                        "totalPeriodUsage": 22.4,
                        "estimatedDaysLeft": 8
                    },
                    "dailyUsage": [{ "date": "2026-09-01", "usedDegrees": 3.2, "cost": "1.75" }]
                }),
            ),
            ("GET", "/api/wfw/card/status") => (
                200,
                json!({
                    "balance": "123.45",
                    "cardStatus": "正常",
                    "todaySpent": 12.5,
                    "totalSpent": 320.0,
                    "recordCount": 2,
                    "dateRange": "近30天",
                    "lastUpdated": "12:00",
                    "records": [
                        { "merchant": "一餐", "datetime": "09/01 12:00", "amount": 12.5, "type": "消费", "balance": "123.45" },
                        { "merchant": "二餐", "datetime": "08/31 18:00", "amount": 10.0, "type": "消费", "balance": "135.95" }
                    ]
                }),
            ),
            ("GET", "/api/wfw/card/bookkeeping") => (
                200,
                json!({
                    "balance": "123.45",
                    "summary": { "todaySpent": 12.5, "weekSpent": 45.0, "monthSpent": 180.0, "avgDailySpent": 15.0, "totalRecharge": 200.0 },
                    "dailyExpenseList": [{ "date": "2026-09-01", "weekday": "周二", "totalSpent": 12.5, "count": 1, "rechargeAmt": 0 }]
                }),
            ),
            ("GET", "/api/wfw/network/status") => (
                200,
                json!({
                    "deviceCount": 3,
                    "maxDevices": 3,
                    "canOffline": true,
                    "lastUpdated": "12:05",
                    "devices": [{ "deviceType": "Windows PC", "ip": "10.0.0.2", "mac": "AA:BB:CC:DD:EE:01" }]
                }),
            ),
            ("GET", "/api/wfw/apps/search") => (
                200,
                json!({ "apps": [{ "name": "校车查询", "category": "生活服务", "link": "https://wfw.scu.edu.cn/bus" }] }),
            ),
            ("GET", "/api/wfw/bus/schedule") => (
                200,
                json!({
                    "dayTypeText": "工作日班次",
                    "currentTime": "08:10",
                    "routes": [
                        { "id": "wj_ja", "name": "望江 -> 江安", "station": "东门", "price": "4元", "timetable": ["08:00", "08:30"] },
                        { "id": "ja_wj", "name": "江安 -> 望江", "station": "二号门", "price": "4元", "timetable": ["09:00"] }
                    ]
                }),
            ),
            ("GET", "/api/wfw/card/lost_found") => (
                200,
                json!({
                    "isSafe": true,
                    "totalCount": 1,
                    "records": [{ "maskedCardno": "2024****01", "date": "2026-09-01", "addr": "青春广场" }]
                }),
            ),
            ("GET", "/api/wfw/library/status") => (
                200,
                json!({
                    "success": true,
                    "readerNo": "20240001",
                    "readerType": "本科生",
                    "status": "正常",
                    "currentBorrowed": 2,
                    "maxBorrowable": 30,
                    "borrowPercentage": 7,
                    "arrears": 0.0,
                    "totalBorrowed": 15,
                    "registerDate": "2024-09-01"
                }),
            ),
            ("GET", "/api/todos") => (
                200,
                json!({
                    "todos": [
                        { "id": "t1", "courseName": "操作系统", "title": "实验1", "completed": false, "createdAt": "09/01" },
                        { "id": "t2", "courseName": "高等数学", "title": "习题2", "completed": true, "createdAt": "08/30" }
                    ]
                }),
            ),
            _ => (404, json!({ "detail": format!("unhandled {path}") })),
        }
    }))
    .await;

    let cfg = Config::from_parts(
        Some(&mock.base_url),
        None,
        None,
        Some("tok"),
        None,
        None,
        None,
        None,
    );
    let client = BackendClient::new(cfg);

    let r = dispatch_tool(&client, "scu_get_schedule", call_args(json!({ "filterToday": true }))).await.unwrap();
    assert!(extract_text(&r).contains("操作系统"));
    assert!(!extract_text(&r).contains("大学物理"));

    let r = dispatch_tool(&client, "scu_get_grades", None).await.unwrap();
    let gt = extract_text(&r);
    assert!(gt.contains("3.85") && gt.contains("tkt_abc123"));

    let r = dispatch_tool(&client, "scu_get_grades", call_args(json!({ "term": "2025-2026学年秋", "onlyRequired": true }))).await.unwrap();
    assert!(extract_text(&r).contains("共有 1 门成绩记录"));

    let r = dispatch_tool(&client, "scu_get_exams", None).await.unwrap();
    assert!(extract_text(&r).contains("一教A201"));

    let r = dispatch_tool(&client, "scu_export_exam_calendar", call_args(json!({ "alarmMinutesList": [1440, 60], "includePast": true }))).await.unwrap();
    assert!(extract_text(&r).contains("1天 / 1小时") && extract_text(&r).contains("tkt_abc123"));

    let r = dispatch_tool(&client, "scu_export_calendar", call_args(json!({ "startDate": "2026-08-31", "alarmMinutes": 15 }))).await.unwrap();
    assert!(extract_text(&r).contains("48") && extract_text(&r).contains("tkt_abc123"));

    let r = dispatch_tool(&client, "scu_get_free_classrooms", call_args(json!({ "campus": "江安", "building": "一教A座", "timeSlot": "morning", "onlyFreeNow": true, "minCapacity": 50 }))).await.unwrap();
    assert!(extract_text(&r).contains("一教A101"));

    let r = dispatch_tool(&client, "scu_get_study_plan", None).await.unwrap();
    assert!(extract_text(&r).contains("计算机科学与技术"));

    let r = dispatch_tool(&client, "scu_get_electricity", None).await.unwrap();
    assert!(extract_text(&r).contains("8.50 度") && extract_text(&r).contains("不足 10 度"));

    let r = dispatch_tool(&client, "scu_get_electricity_history", call_args(json!({ "days": 7 }))).await.unwrap();
    assert!(extract_text(&r).contains("近 7 天"));

    let r = dispatch_tool(&client, "scu_get_card_info", call_args(json!({ "limit": 1, "refresh": true }))).await.unwrap();
    let ct = extract_text(&r);
    assert!(ct.contains("一餐") && !ct.contains("二餐"));

    let r = dispatch_tool(&client, "scu_get_card_bookkeeping", call_args(json!({ "refresh": true }))).await.unwrap();
    assert!(extract_text(&r).contains("123.45"));

    let r = dispatch_tool(&client, "scu_get_network_status", call_args(json!({ "refresh": true }))).await.unwrap();
    assert!(extract_text(&r).contains("名额已满"));

    let r = dispatch_tool(&client, "scu_get_app_square", call_args(json!({ "keyword": "校车" }))).await.unwrap();
    assert!(extract_text(&r).contains("校车查询"));

    let r = dispatch_tool(&client, "scu_get_shuttle_bus", call_args(json!({ "route": "wj_ja" }))).await.unwrap();
    let bt = extract_text(&r);
    assert!(bt.contains("08:30") && bt.contains("20 分钟"));

    let r = dispatch_tool(&client, "scu_get_lost_cards", call_args(json!({ "student_id": "20240001" }))).await.unwrap();
    assert!(extract_text(&r).contains("安全"));

    let r = dispatch_tool(&client, "scu_get_library_info", call_args(json!({ "refresh": true }))).await.unwrap();
    assert!(extract_text(&r).contains("2 / 30 册"));

    let r = dispatch_tool(&client, "scu_get_todos", call_args(json!({ "courseName": "操作", "onlyPending": true }))).await.unwrap();
    let tt = extract_text(&r);
    assert!(tt.contains("实验1") && !tt.contains("习题2"));

    let reqs = mock.take_requests().await;
    assert!(reqs.iter().any(|r| r.target == "/api/wfw/card/status?refresh=true"));
    assert!(reqs.iter().any(|r| r.target == "/api/wfw/card/lost_found?student_id=20240001"));
    assert!(reqs.iter().any(|r| r.target.starts_with("/api/classrooms/free?") && r.target.contains("onlyFreeNow=true")));
}

#[tokio::test]
async fn test_unreachable_backend_friendly_chinese_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);

    let url = format!("http://127.0.0.1:{closed_port}");
    // 显式关闭自拉起，稳定验证断连时的友好中文排障提示且不在测试期真正启动后台服务
    let cfg = Config::from_parts(Some(&url), None, None, Some("tok"), None, None, None, None)
        .with_auto_start(false);
    let client = BackendClient::new(cfg);

    let res = dispatch_tool(&client, "scu_get_schedule", None)
        .await
        .unwrap();
    assert_eq!(res.is_error, Some(true));
    let msg = extract_text(&res);
    assert!(msg.contains("SCU URP Desktop"), "{msg}");
    assert!(msg.contains("py -3.12 server/app.py"), "{msg}");
    assert!(msg.contains("SCU_SERVICE_URL"), "{msg}");
    assert!(msg.contains("SCU_PORT"), "{msg}");
}

#[derive(Clone, Default)]
struct DummyClient;

impl ClientHandler for DummyClient {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new("test-client", "0.1.0"),
        )
    }
}

#[tokio::test]
async fn test_rmcp_protocol_handshake_list_and_call() {
    let mock = MockServer::start(Arc::new(|req| {
        if req.target == "/api/schedule" {
            (200, json!({ "totalCourses": 9, "courses": [] }))
        } else {
            (404, json!({}))
        }
    }))
    .await;

    let cfg = Config::from_parts(
        Some(&mock.base_url),
        None,
        None,
        Some("tok"),
        None,
        None,
        None,
        None,
    );
    let server = ScuMcpServer::new(BackendClient::new(cfg));

    let (server_io, client_io) = tokio::io::duplex(64 * 1024);
    let server_task = tokio::spawn(async move {
        let running = server.serve(server_io).await.unwrap();
        let _ = running.waiting().await;
    });

    let client = DummyClient.serve(client_io).await.unwrap();
    let list = client.peer().list_tools(Default::default()).await.unwrap();
    assert_eq!(list.tools.len(), 21);

    let call_res = client
        .peer()
        .call_tool(CallToolRequestParams::new("scu_get_schedule"))
        .await
        .unwrap();
    assert_ne!(call_res.is_error, Some(true));
    assert!(extract_text(&call_res).contains("9 门课程"));

    let _ = client.cancel().await;
    server_task.abort();
}

#[test]
fn test_runtime_json_ssrf_guard_and_loopback_parsing() {
    assert!(is_loopback_url("http://127.0.0.1:48080"));
    assert!(is_loopback_url("http://localhost:48081/api/health"));
    assert!(is_loopback_url("http://127.0.0.1:48082?foo=1"));
    assert!(is_loopback_url("http://[::1]:48080"));
    assert!(is_loopback_url("http://[::1]"));
    assert!(!is_loopback_url("http://[::1]evil.com:48080"));
    assert!(!is_loopback_url("https://attacker.example/api"));
    assert_eq!(extract_port("http://127.0.0.1:48085?a=1#b"), 48085);
    assert_eq!(extract_port("http://[::1]:48089/api"), 48089);
    assert_eq!(extract_port("http://127.0.0.1"), 48080);

    assert!(parse_auto_start(None));
    assert!(parse_auto_start(Some("true")));
    assert!(!parse_auto_start(Some("false")));
    assert!(!parse_auto_start(Some("0")));
    assert!(!parse_auto_start(Some("NO")));

    let dir = tempfile_dir("scu_mcp_rt_guard");
    let rt_path = dir.join("runtime.json");

    // 1. 合法本机回环 + 正确 service 标识
    std::fs::write(
        &rt_path,
        r#"{"service":"scu-urp-bridge","serviceUrl":"http://127.0.0.1:48083","port":48083}"#,
    )
    .unwrap();
    assert_eq!(
        load_runtime_service_url(Some(&dir), None).as_deref(),
        Some("http://127.0.0.1:48083")
    );

    // 2. 拒绝外网 URL（防主密钥外泄/SSRF）
    std::fs::write(
        &rt_path,
        r#"{"service":"scu-urp-bridge","serviceUrl":"https://attacker.example:443"}"#,
    )
    .unwrap();
    assert_eq!(load_runtime_service_url(Some(&dir), None), None);

    // 3. 拒绝错误 service 标识
    std::fs::write(
        &rt_path,
        r#"{"service":"other-service","serviceUrl":"http://127.0.0.1:48083"}"#,
    )
    .unwrap();
    assert_eq!(load_runtime_service_url(Some(&dir), None), None);

    let _ = std::fs::remove_dir_all(&dir);
}

fn tempfile_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}_{}_{}", std::process::id(), nanos));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
