//! 全部 21 个 scu_* 工具的执行逻辑（路由、查询参数、请求体与本地过滤/补全）。

use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{Datelike, FixedOffset, Utc};
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;

use crate::client::{BackendClient, BackendResponse};

const DEFAULT_ERR_PREFIX: &str = "无法连接到本地教务后端";
const ELE_ERR_PREFIX: &str = "无法连接到本地电费后端";
const RECHARGE_ERR_PREFIX: &str = "无法连接到本地充值服务";
const WFW_ERR_PREFIX: &str = "无法连接到本地微服务后端";

static TODO_SEQ: AtomicU64 = AtomicU64::new(0);
/// 进程内待办写操作串行互斥锁，避免并发 `scu_add_todo` / `scu_update_todo` 全量覆写丢数据
static TODO_WRITE_LOCK: Mutex<()> = Mutex::const_new(());

fn beijing_now() -> chrono::DateTime<FixedOffset> {
    let offset = FixedOffset::east_opt(8 * 3600).expect("valid UTC+8 offset");
    Utc::now().with_timezone(&offset)
}

/// 执行指定名称的工具，返回统一封装的 `BackendResponse`
pub async fn execute_tool(client: &BackendClient, name: &str, args: &Value) -> BackendResponse {
    match name {
        "scu_get_schedule" => exec_get_schedule(client, args).await,
        "scu_get_grades" => exec_get_grades(client, args).await,
        "scu_get_exams" => client.get("/api/exams", DEFAULT_ERR_PREFIX).await,
        "scu_export_exam_calendar" => exec_export_exam_calendar(client, args).await,
        "scu_export_calendar" => exec_export_calendar(client, args).await,
        "scu_get_free_classrooms" => exec_get_free_classrooms(client, args).await,
        "scu_get_study_plan" => client.get("/api/program/scheme", DEFAULT_ERR_PREFIX).await,
        "scu_get_electricity" => client.get("/api/electricity/status", ELE_ERR_PREFIX).await,
        "scu_get_electricity_history" => exec_get_electricity_history(client, args).await,
        "scu_create_electricity_recharge" => exec_create_electricity_recharge(client, args).await,
        "scu_get_card_info" => exec_get_card_info(client, args).await,
        "scu_get_card_bookkeeping" => exec_get_card_bookkeeping(client, args).await,
        "scu_get_network_status" => exec_get_network_status(client, args).await,
        "scu_offline_network_device" => exec_offline_network_device(client, args).await,
        "scu_get_app_square" => exec_get_app_square(client, args).await,
        "scu_get_shuttle_bus" => exec_get_shuttle_bus(client, args).await,
        "scu_get_lost_cards" => exec_get_lost_cards(client, args).await,
        "scu_get_library_info" => exec_get_library_info(client, args).await,
        "scu_get_todos" => exec_get_todos(client, args).await,
        "scu_add_todo" => exec_add_todo(client, args).await,
        "scu_update_todo" => exec_update_todo(client, args).await,
        _ => BackendResponse::err(format!("未知工具: {name}"), Value::Null),
    }
}

async fn exec_get_schedule(client: &BackendClient, args: &Value) -> BackendResponse {
    let res = client.get("/api/schedule", DEFAULT_ERR_PREFIX).await;
    if !res.success {
        return res;
    }
    if bool_arg(args, "filterToday") {
        let today_day = beijing_now().weekday().number_from_monday() as i64;
        let today_courses: Vec<Value> = res
            .data
            .get("courses")
            .and_then(Value::as_array)
            .map(|courses| {
                courses
                    .iter()
                    .filter(|course| {
                        course
                            .get("schedules")
                            .and_then(Value::as_array)
                            .is_some_and(|scheds| {
                                scheds.iter().any(|s| {
                                    s.get("day").and_then(Value::as_i64) == Some(today_day)
                                })
                            })
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        return BackendResponse::ok(json!({
            "todayWeekday": today_day,
            "totalCoursesToday": today_courses.len(),
            "courses": today_courses,
        }));
    }
    res
}

async fn exec_get_grades(client: &BackendClient, args: &Value) -> BackendResponse {
    let res = client.get("/api/grades", DEFAULT_ERR_PREFIX).await;
    if !res.success {
        return res;
    }

    let mut data = match res.data {
        Value::Object(map) => map,
        _ => Map::new(),
    };

    if bool_arg(args, "onlyRequired") {
        let filtered_grades: Vec<Value> = data
            .get("grades")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|g| g.get("isRequired").and_then(Value::as_bool) == Some(true))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        data.insert("grades".to_owned(), Value::Array(filtered_grades));
        if let Some(rc) = data.get("requiredCourses").cloned() {
            data.insert("totalCourses".to_owned(), rc);
        }
        if let Some(rcr) = data.get("requiredCredit").cloned() {
            data.insert("totalCredit".to_owned(), rcr);
        }
    }

    if let Some(term) = str_arg(args, "term").filter(|s| !s.is_empty()) {
        let filtered: Vec<Value> = data
            .get("grades")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|g| g.get("term").and_then(Value::as_str) == Some(term))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        return BackendResponse::ok(json!({
            "term": term,
            "totalCourses": filtered.len(),
            "grades": filtered,
        }));
    }

    let ticket = client.issue_download_ticket().await;
    if !ticket.is_empty() {
        data.insert("downloadTicket".to_owned(), Value::String(ticket));
    }
    BackendResponse::ok(Value::Object(data))
}

async fn exec_export_exam_calendar(client: &BackendClient, args: &Value) -> BackendResponse {
    let alarm_minutes_list = args
        .get("alarmMinutesList")
        .and_then(Value::as_array)
        .map(|arr| Value::Array(arr.clone()))
        .unwrap_or_else(|| json!([1440, 60]));
    let include_past = bool_arg(args, "includePast");

    let res = client
        .post(
            "/api/exams/export-ics",
            json!({
                "alarmMinutesList": alarm_minutes_list,
                "includePast": include_past,
                "download": false,
            }),
            DEFAULT_ERR_PREFIX,
        )
        .await;
    if !res.success {
        return res;
    }

    let mut data = match res.data {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    if data.get("success").and_then(Value::as_bool) == Some(false) {
        let err = extract_data_error(&data, "导出考试日历失败");
        return BackendResponse::err(err, Value::Object(data));
    }

    let ticket = client.issue_download_ticket().await;
    if !ticket.is_empty() {
        data.insert("downloadTicket".to_owned(), Value::String(ticket));
    }
    BackendResponse::ok(Value::Object(data))
}

async fn exec_export_calendar(client: &BackendClient, args: &Value) -> BackendResponse {
    let mut pairs: Vec<(&str, String)> = Vec::new();
    if let Some(start_date) = str_arg(args, "startDate").filter(|s| !s.is_empty()) {
        pairs.push(("startDate", start_date.to_owned()));
    }
    if let Some(alarm_str) = number_arg_as_string(args, "alarmMinutes") {
        pairs.push(("alarmMinutes", alarm_str));
    }
    let endpoint = format!("/api/schedule/export-ics?{}", build_query_string(&pairs));
    let res = client.get(&endpoint, DEFAULT_ERR_PREFIX).await;
    if !res.success {
        return res;
    }

    let mut data = match res.data {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    if data.get("success").and_then(Value::as_bool) == Some(false) {
        let err = extract_data_error(&data, "导出日历失败");
        return BackendResponse::err(err, Value::Object(data));
    }

    let ticket = client.issue_download_ticket().await;
    if !ticket.is_empty() {
        data.insert("downloadTicket".to_owned(), Value::String(ticket));
    }
    BackendResponse::ok(Value::Object(data))
}

async fn exec_get_free_classrooms(client: &BackendClient, args: &Value) -> BackendResponse {
    let mut pairs: Vec<(&str, String)> = Vec::new();
    if let Some(campus) = str_arg(args, "campus").filter(|s| !s.is_empty()) {
        pairs.push(("campus", campus.to_owned()));
    }
    if let Some(building) = str_arg(args, "building").filter(|s| !s.is_empty()) {
        pairs.push(("building", building.to_owned()));
    }
    if let Some(date) = str_arg(args, "date").filter(|s| !s.is_empty()) {
        pairs.push(("date", date.to_owned()));
    }
    if let Some(session) = number_arg_as_string(args, "session") {
        pairs.push(("session", session));
    }
    if let Some(time_slot) = str_arg(args, "timeSlot").filter(|s| !s.is_empty()) {
        pairs.push(("timeSlot", time_slot.to_owned()));
    }
    if bool_arg(args, "onlyFreeNow") {
        pairs.push(("onlyFreeNow", "true".to_owned()));
    }
    if let Some(min_cap) = number_arg_as_string(args, "minCapacity") {
        pairs.push(("minCapacity", min_cap));
    }

    let endpoint = format!("/api/classrooms/free?{}", build_query_string(&pairs));
    client.get(&endpoint, DEFAULT_ERR_PREFIX).await
}

async fn exec_get_electricity_history(client: &BackendClient, args: &Value) -> BackendResponse {
    let days = args
        .get("days")
        .and_then(Value::as_i64)
        .filter(|&d| d != 0)
        .unwrap_or(14);
    let endpoint = format!("/api/electricity/history?days={days}");
    client.get(&endpoint, ELE_ERR_PREFIX).await
}

async fn exec_create_electricity_recharge(client: &BackendClient, args: &Value) -> BackendResponse {
    let fee_type_num = args.get("type").cloned().unwrap_or(Value::Null);
    let amount = args.get("amount").cloned().unwrap_or(Value::Null);

    let res = client
        .post(
            "/api/electricity/recharge",
            json!({
                "type": fee_type_num,
                "amount": amount,
            }),
            RECHARGE_ERR_PREFIX,
        )
        .await;
    if !res.success {
        return res;
    }

    let data = &res.data;
    if data.get("success").and_then(Value::as_bool) != Some(true) {
        let err = data
            .get("detail")
            .and_then(Value::as_str)
            .or_else(|| data.get("message").and_then(Value::as_str))
            .unwrap_or("创建订单失败");
        return BackendResponse::err(err, data.clone());
    }

    BackendResponse::ok(json!({
        "success": true,
        "orderNo": data.get("orderNo").cloned().unwrap_or(Value::Null),
        "amount": data.get("amount").cloned().unwrap_or(Value::Null),
        "feeType": data.get("feeType").cloned().unwrap_or(Value::Null),
        "type": data.get("type").cloned().unwrap_or(Value::Null),
        "roomName": data.get("roomName").cloned().unwrap_or(Value::Null),
        "payUrl": data.get("payUrl").cloned().unwrap_or(Value::Null),
        "message": data.get("message").cloned().unwrap_or(Value::Null),
    }))
}

async fn exec_get_card_info(client: &BackendClient, args: &Value) -> BackendResponse {
    let suffix = if bool_arg(args, "refresh") {
        "?refresh=true"
    } else {
        ""
    };
    let endpoint = format!("/api/wfw/card/status{suffix}");
    client.get(&endpoint, WFW_ERR_PREFIX).await
}

async fn exec_get_card_bookkeeping(client: &BackendClient, args: &Value) -> BackendResponse {
    let suffix = if bool_arg(args, "refresh") {
        "?refresh=true"
    } else {
        ""
    };
    let endpoint = format!("/api/wfw/card/bookkeeping{suffix}");
    client.get(&endpoint, WFW_ERR_PREFIX).await
}

async fn exec_get_network_status(client: &BackendClient, args: &Value) -> BackendResponse {
    let suffix = if bool_arg(args, "refresh") {
        "?refresh=true"
    } else {
        ""
    };
    let endpoint = format!("/api/wfw/network/status{suffix}");
    client.get(&endpoint, WFW_ERR_PREFIX).await
}

async fn exec_offline_network_device(client: &BackendClient, args: &Value) -> BackendResponse {
    let raw_device_id = str_arg(args, "deviceId").unwrap_or("");
    if raw_device_id.trim().is_empty() {
        return BackendResponse::err("缺少必须的设备 MAC 地址 (deviceId)", Value::Null);
    }

    let clean_mac = raw_device_id
        .replace([':', '-'], "")
        .trim()
        .to_ascii_uppercase();
    let ip = str_arg(args, "ip").unwrap_or("");

    let res = client
        .post(
            "/api/wfw/network/offline",
            json!({
                "deviceId": clean_mac,
                "ip": ip,
            }),
            WFW_ERR_PREFIX,
        )
        .await;
    if !res.success {
        return res;
    }

    let msg = res
        .data
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("终端已成功下线");
    BackendResponse::ok(json!({
        "success": true,
        "message": msg,
    }))
}

async fn exec_get_app_square(client: &BackendClient, args: &Value) -> BackendResponse {
    let kw = str_arg(args, "keyword").map(str::trim).unwrap_or("");
    let endpoint = if kw.is_empty() {
        "/api/wfw/apps/all".to_owned()
    } else {
        format!("/api/wfw/apps/search?keyword={}", encode_uri_component(kw))
    };
    client.get(&endpoint, WFW_ERR_PREFIX).await
}

async fn exec_get_shuttle_bus(client: &BackendClient, args: &Value) -> BackendResponse {
    let req_route = str_arg(args, "route").map(str::trim).unwrap_or("");
    let query = if req_route.is_empty() {
        String::new()
    } else {
        format!("?route={}", encode_uri_component(req_route))
    };
    let endpoint = format!("/api/wfw/bus/schedule{query}");
    let res = client.get(&endpoint, WFW_ERR_PREFIX).await;
    if !res.success {
        return res;
    }
    if req_route.is_empty() {
        return res;
    }

    let mut data = match res.data {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let all_routes = data
        .get("routes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let lower_req = req_route.to_lowercase();

    let matched = all_routes.into_iter().find(|r| {
        let id_match = r
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| id.to_lowercase() == lower_req);
        let name_match = r
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| name.to_lowercase().contains(&lower_req));
        id_match || name_match
    });

    let Some(mut matched_obj) = matched.and_then(|v| v.as_object().cloned()) else {
        return BackendResponse::err(
            format!("未找到匹配的校车路线 \"{req_route}\"，可选值: wj_ja, ja_wj, wj_hx, ja_hx"),
            Value::Null,
        );
    };

    let mut next_bus = matched_obj
        .get("nextBus")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let mut countdown_minutes = matched_obj.get("countdownMinutes").and_then(Value::as_i64);

    if next_bus.is_none()
        && let Some(timetable) = matched_obj.get("timetable").and_then(Value::as_array)
        && let Some(current_time) = data.get("currentTime").and_then(Value::as_str)
        && let Some(now_min) = parse_hh_mm(current_time)
    {
        let mut best_diff = i64::MAX;
        for item in timetable {
            if let Some(t_str) = item.as_str()
                && let Some(t_min) = parse_hh_mm(t_str)
            {
                let diff = t_min - now_min;
                if diff >= 0 && diff < best_diff {
                    best_diff = diff;
                    next_bus = Some(t_str.to_owned());
                    countdown_minutes = Some(diff);
                }
            }
        }
    }

    let next_bus_val = next_bus
        .as_ref()
        .map(|s| Value::String(s.clone()))
        .unwrap_or(Value::Null);
    let countdown_val = if next_bus.is_some() {
        countdown_minutes.map(Value::from).unwrap_or(Value::Null)
    } else {
        Value::Null
    };

    matched_obj.insert("nextBus".to_owned(), next_bus_val.clone());
    matched_obj.insert("countdownMinutes".to_owned(), countdown_val.clone());

    let selected_id = matched_obj.get("id").cloned().unwrap_or(Value::Null);
    let selected_name = matched_obj.get("name").cloned().unwrap_or(Value::Null);
    data.insert("selectedRoute".to_owned(), selected_id);
    data.insert("selectedRouteName".to_owned(), selected_name);
    data.insert("nextBus".to_owned(), next_bus_val);
    data.insert("countdownMinutes".to_owned(), countdown_val);
    data.insert(
        "isFinishedToday".to_owned(),
        Value::Bool(next_bus.is_none()),
    );
    data.insert(
        "routes".to_owned(),
        Value::Array(vec![Value::Object(matched_obj)]),
    );

    BackendResponse::ok(Value::Object(data))
}

async fn exec_get_lost_cards(client: &BackendClient, args: &Value) -> BackendResponse {
    let sid = str_arg(args, "student_id").map(str::trim).unwrap_or("");
    let query = if sid.is_empty() {
        String::new()
    } else {
        format!("?student_id={}", encode_uri_component(sid))
    };
    let endpoint = format!("/api/wfw/card/lost_found{query}");
    client.get(&endpoint, WFW_ERR_PREFIX).await
}

async fn exec_get_library_info(client: &BackendClient, args: &Value) -> BackendResponse {
    let suffix = if bool_arg(args, "refresh") {
        "?refresh=true"
    } else {
        ""
    };
    let endpoint = format!("/api/wfw/library/status{suffix}");
    let res = client.get(&endpoint, WFW_ERR_PREFIX).await;
    if !res.success {
        return res;
    }
    if res.data.get("success").and_then(Value::as_bool) == Some(false) {
        let msg = res
            .data
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("获取图书馆读者信息失败");
        return BackendResponse::err(msg, res.data.clone());
    }
    res
}

async fn exec_get_todos(client: &BackendClient, args: &Value) -> BackendResponse {
    let res = client.get("/api/todos", DEFAULT_ERR_PREFIX).await;
    if !res.success {
        return res;
    }

    let mut todos: Vec<Value> = res
        .data
        .get("todos")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    if let Some(kw_raw) = str_arg(args, "courseName").map(str::trim)
        && !kw_raw.is_empty()
    {
        let kw = kw_raw.to_lowercase();
        todos.retain(|t| {
            t.get("courseName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase()
                .contains(&kw)
        });
    }

    if bool_arg(args, "onlyPending") {
        todos.retain(|t| t.get("completed").and_then(Value::as_bool) != Some(true));
    }

    let pending_count = todos
        .iter()
        .filter(|t| t.get("completed").and_then(Value::as_bool) != Some(true))
        .count();

    BackendResponse::ok(json!({
        "total": todos.len(),
        "pendingCount": pending_count,
        "todos": todos,
    }))
}

async fn exec_add_todo(client: &BackendClient, args: &Value) -> BackendResponse {
    let raw_course = str_arg(args, "courseName").map(str::trim).unwrap_or("");
    let title = str_arg(args, "title").map(str::trim).unwrap_or("");
    if raw_course.is_empty() || title.is_empty() {
        return BackendResponse::err(
            "课程名称 (courseName) 与待办内容 (title) 均不能为空",
            Value::Null,
        );
    }

    let _guard = TODO_WRITE_LOCK.lock().await;

    // 尝试自动对齐课表中的精确课程名称，让课表卡片右上角角标精准高亮
    let mut matched_course_name = raw_course.to_owned();
    let sched_res = client.get("/api/schedule", DEFAULT_ERR_PREFIX).await;
    if sched_res.success
        && let Some(courses) = sched_res.data.get("courses").and_then(Value::as_array)
    {
        let lower = raw_course.to_lowercase();
        let exact = courses.iter().find(|c| {
            c.get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| n.trim().to_lowercase() == lower)
        });
        let fuzzy = exact.or_else(|| {
            courses.iter().find(|c| {
                c.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|n| n.to_lowercase().contains(&lower))
            })
        });
        if let Some(name) = fuzzy.and_then(|c| c.get("name")).and_then(Value::as_str) {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                matched_course_name = trimmed.to_owned();
            }
        }
    }

    let load_res = client.get("/api/todos", DEFAULT_ERR_PREFIX).await;
    if !load_res.success {
        return load_res;
    }
    let existing = load_res
        .data
        .get("todos")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let created_at = beijing_now().format("%m/%d").to_string();
    let new_todo = json!({
        "id": generate_todo_id(),
        "courseName": matched_course_name,
        "title": title,
        "completed": false,
        "createdAt": created_at,
    });

    let mut next_todos = Vec::with_capacity(existing.len() + 1);
    next_todos.push(new_todo.clone());
    next_todos.extend(existing);

    let save_res = client
        .post(
            "/api/todos",
            json!({ "todos": next_todos }),
            DEFAULT_ERR_PREFIX,
        )
        .await;
    if !save_res.success {
        return save_res;
    }

    let pending_count = next_todos
        .iter()
        .filter(|t| t.get("completed").and_then(Value::as_bool) != Some(true))
        .count();

    BackendResponse::ok(json!({
        "todo": new_todo,
        "total": next_todos.len(),
        "pendingCount": pending_count,
    }))
}

async fn exec_update_todo(client: &BackendClient, args: &Value) -> BackendResponse {
    let action = str_arg(args, "action").map(str::trim).unwrap_or("");
    if !matches!(action, "complete" | "reopen" | "delete") {
        return BackendResponse::err(
            "无效的 action，仅支持 complete / reopen / delete",
            Value::Null,
        );
    }

    let _guard = TODO_WRITE_LOCK.lock().await;

    let load_res = client.get("/api/todos", DEFAULT_ERR_PREFIX).await;
    if !load_res.success {
        return load_res;
    }
    let existing = load_res
        .data
        .get("todos")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let id = str_arg(args, "id").map(str::trim).unwrap_or("");
    let kw = str_arg(args, "keyword")
        .map(str::trim)
        .unwrap_or("")
        .to_lowercase();

    let found_idx = existing.iter().position(|t| {
        let id_match = !id.is_empty() && t.get("id").and_then(Value::as_str) == Some(id);
        let kw_match = if kw.is_empty() {
            false
        } else {
            let course = t.get("courseName").and_then(Value::as_str).unwrap_or("");
            let title = t.get("title").and_then(Value::as_str).unwrap_or("");
            format!("{course} {title}").to_lowercase().contains(&kw)
        };
        id_match || kw_match
    });

    let Some(idx) = found_idx else {
        return BackendResponse::err(
            "未找到匹配的课程待办事项，请先调用 scu_get_todos 核对清单。",
            Value::Null,
        );
    };

    let target = existing[idx].clone();
    let mut next_todos = Vec::with_capacity(existing.len());
    for (i, item) in existing.into_iter().enumerate() {
        if i == idx {
            if action != "delete" {
                let mut obj = item.as_object().cloned().unwrap_or_default();
                obj.insert("completed".to_owned(), Value::Bool(action == "complete"));
                next_todos.push(Value::Object(obj));
            }
        } else {
            next_todos.push(item);
        }
    }

    let save_res = client
        .post(
            "/api/todos",
            json!({ "todos": next_todos }),
            DEFAULT_ERR_PREFIX,
        )
        .await;
    if !save_res.success {
        return save_res;
    }

    let pending_count = next_todos
        .iter()
        .filter(|t| t.get("completed").and_then(Value::as_bool) != Some(true))
        .count();

    BackendResponse::ok(json!({
        "action": action,
        "todo": target,
        "total": next_todos.len(),
        "pendingCount": pending_count,
    }))
}

// ==================== 工具参数与格式化辅助函数 ====================

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn bool_arg(args: &Value, key: &str) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn number_arg_as_string(args: &Value, key: &str) -> Option<String> {
    let val = args.get(key)?;
    if let Some(i) = val.as_i64() {
        Some(i.to_string())
    } else if let Some(u) = val.as_u64() {
        Some(u.to_string())
    } else {
        val.as_f64().map(|f| f.to_string())
    }
}

fn extract_data_error(data: &Map<String, Value>, fallback: &str) -> String {
    data.get("error")
        .and_then(Value::as_str)
        .or_else(|| data.get("detail").and_then(Value::as_str))
        .or_else(|| data.get("message").and_then(Value::as_str))
        .unwrap_or(fallback)
        .to_owned()
}

fn parse_hh_mm(raw: &str) -> Option<i64> {
    let mut parts = raw.trim().split(':');
    let h = parts.next()?.parse::<i64>().ok()?;
    let m = parts.next()?.parse::<i64>().ok()?;
    Some(h * 60 + m)
}

/// RFC 3986 / JS `encodeURIComponent` 等价编码
pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if is_unreserved {
            out.push(*byte as char);
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

fn build_query_string(pairs: &[(&str, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", encode_uri_component(k), encode_uri_component(v)))
        .collect::<Vec<_>>()
        .join("&")
}

fn generate_todo_id() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let seq = TODO_SEQ.fetch_add(1, Ordering::Relaxed);
    let mix = millis.wrapping_mul(6364136223846793005).wrapping_add(seq);
    format!("{}{:04}", to_base36(millis), to_base36(mix & 0xFFFFF))
}

fn to_base36(mut n: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".to_owned();
    }
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(DIGITS[(n % 36) as usize] as char);
        n /= 36;
    }
    buf.into_iter().rev().collect()
}
