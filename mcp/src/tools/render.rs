//! 工具输出文本渲染模块（1:1 移植自 index.js 中 21 个工具的 render 函数）。

use serde_json::Value;

use crate::client::BackendResponse;
use crate::tools::handlers::encode_uri_component;

/// 将后端执行结果渲染为人类与大模型可读的中文 Markdown 文本
pub fn render_tool(service_url: &str, name: &str, args: &Value, res: &BackendResponse) -> String {
    match name {
        "scu_get_schedule" => render_schedule(res),
        "scu_get_grades" => render_grades(service_url, res),
        "scu_get_exams" => render_exams(res),
        "scu_export_exam_calendar" => render_export_exam_calendar(service_url, res),
        "scu_export_calendar" => render_export_calendar(service_url, res),
        "scu_get_free_classrooms" => render_free_classrooms(res),
        "scu_get_study_plan" => render_study_plan(res),
        "scu_get_electricity" => render_electricity(res),
        "scu_get_electricity_history" => render_electricity_history(res),
        "scu_create_electricity_recharge" => render_electricity_recharge(res),
        "scu_get_card_info" => render_card_info(args, res),
        "scu_get_card_bookkeeping" => render_card_bookkeeping(res),
        "scu_get_network_status" => render_network_status(res),
        "scu_offline_network_device" => render_offline_network_device(args, res),
        "scu_get_app_square" => render_app_square(args, res),
        "scu_get_shuttle_bus" => render_shuttle_bus(args, res),
        "scu_get_lost_cards" => render_lost_cards(res),
        "scu_get_library_info" => render_library_info(res),
        "scu_get_todos" => render_todos(args, res),
        "scu_add_todo" => render_add_todo(res),
        "scu_update_todo" => render_update_todo(res),
        _ => {
            if res.success {
                res.data.to_string()
            } else {
                res.error_str().to_owned()
            }
        }
    }
}

fn render_schedule(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询课表失败: {}", res.error_str());
    }
    let d = &res.data;
    if d.get("todayWeekday").is_some() && !d["todayWeekday"].is_null() {
        let courses = arr_slice(d.get("courses"));
        if courses.is_empty() {
            return "今天没有排定的课程，好好休息吧。".to_owned();
        }
        let list = courses
            .iter()
            .map(|c| {
                let name = str_or(c.get("name"), "");
                let prop = str_or_nonempty(c.get("property"), "课程");
                let credit = val_to_str(c.get("credit"), "");
                let teacher = str_or_nonempty(c.get("teacher"), "未知");
                let sched_str = arr_slice(c.get("schedules"))
                    .iter()
                    .map(|s| {
                        let day = val_to_str(s.get("day"), "");
                        let start = s
                            .get("startSession")
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                        let cont = s
                            .get("continuingSessions")
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                        let end = start + cont - 1;
                        let building = str_or(s.get("building"), "");
                        let classroom = str_or(s.get("classroom"), "");
                        format!("周{day} 第{start}~{end}节 ({building} {classroom})")
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                format!(
                    "• **{name}** ({prop} {credit}学分)\n  教师: {teacher}\n  时间: {sched_str}"
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        return format!("**今日课程日程 ({} 门)**:\n{list}", courses.len());
    }
    let total = num_or_zero(d.get("totalCourses"));
    format!("本学期共开设 {total} 门课程，课表数据已拉取成功。")
}

fn render_grades(service_url: &str, res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询成绩失败: {}", res.error_str());
    }
    let d = &res.data;
    if let Some(term) = d.get("term").and_then(Value::as_str)
        && !term.is_empty()
    {
        let total = num_or_zero(d.get("totalCourses"));
        return format!("**学期 {term}** 共有 {total} 门成绩记录。");
    }
    let download_line = match d.get("downloadTicket").and_then(Value::as_str) {
        Some(ticket) if !ticket.is_empty() => format!(
            "\n\n• 成绩单导出: [下载标准 Excel/CSV 成绩单表格 (一次性短效链接)]({service_url}/api/grades/export-csv?download=true&token={})",
            encode_uri_component(ticket)
        ),
        _ => "\n\n• 成绩单导出: 请在左侧「川大教务 → 成绩」面板中点击「导出 CSV」下载。".to_owned(),
    };

    format!(
        "**川大成绩与 GPA 统计分析**:\n• **必修课加权绩点 (保研/评奖标准)**: **{}** ({} 门必修 · {} 学分)\n• 全科综合加权 GPA: **{}** (总修读 {} 门 · {} 学分)\n• 综合加权平均分: **{} 分**{}",
        val_to_str(d.get("requiredGpa"), "--"),
        val_to_str(d.get("requiredCourses"), "0"),
        val_to_str(d.get("requiredCredit"), "0"),
        val_to_str(d.get("overallGpa"), "--"),
        val_to_str(d.get("totalCourses"), "0"),
        val_to_str(d.get("totalCredit"), "0"),
        val_to_str(d.get("overallAvgScore"), "--"),
        download_line
    )
}

fn render_exams(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询考试安排失败: {}", res.error_str());
    }
    let d = &res.data;
    if d.get("quizRequired").and_then(Value::as_bool) == Some(true) {
        let total_q = d
            .get("quiz")
            .and_then(|q| q.get("totalQuestions"))
            .and_then(Value::as_i64)
            .unwrap_or(5);
        return format!(
            "**需先完成考风考纪测试 ({total_q} 题)**\n川大教务系统要求首次查看考试安排前先完成考风考纪测试。\n请打开左侧 **「川大教务 → 考试安排」** 面板：你可以查看同步过来的川大考务规定原文自测，或点击 **「智能填入答案并显示规章」** 核对后一键提交解锁。"
        );
    }
    let exams = arr_slice(d.get("exams"));
    if exams.is_empty() {
        return "近期暂无已排定的考试安排。".to_owned();
    }
    let list = exams
        .iter()
        .map(|e| {
            let course = str_or(e.get("courseName"), "");
            let custom_badge = if e.get("isCustom").and_then(Value::as_bool) == Some(true) {
                " `[手动添加]`"
            } else {
                ""
            };
            let exam_time = str_or_nonempty(e.get("examTime"), "时间待定");
            let location = str_or_nonempty(e.get("location"), "待定");
            let seat = str_or_nonempty(e.get("seatNumber"), "见现场");
            format!("• **{course}**{custom_badge}\n  时间: {exam_time}\n  考场: {location} (座位: {seat})")
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!("**已排定考试安排 ({} 门)**:\n{list}", exams.len())
}

fn render_export_exam_calendar(service_url: &str, res: &BackendResponse) -> String {
    if !res.success {
        return format!("导出考试日历失败: {}", res.error_str());
    }
    let d = &res.data;
    let download_url = str_or(d.get("downloadUrl"), "");
    let download_line = match d.get("downloadTicket").and_then(Value::as_str) {
        Some(ticket) if !ticket.is_empty() => format!(
            "• **下载链接**: [点击下载考试日历 .ics (一次性短效链接)]({service_url}{download_url}&token={})",
            encode_uri_component(ticket)
        ),
        _ => "• **下载方式**: 请在左侧「川大教务 → 考试安排」面板中点击「同步手机日历」进行扫码直导或下载。".to_owned(),
    };

    let alarm_list = arr_slice(d.get("alarmMinutesList"));
    let alarms = if alarm_list.is_empty() {
        "无提醒".to_owned()
    } else {
        alarm_list
            .iter()
            .filter_map(Value::as_i64)
            .map(|m| {
                if m >= 1440 && m % 1440 == 0 {
                    format!("{}天", m / 1440)
                } else if m >= 60 && m % 60 == 0 {
                    format!("{}小时", m / 60)
                } else {
                    format!("{m}分钟")
                }
            })
            .collect::<Vec<_>>()
            .join(" / ")
    };
    let event_count = val_to_str(d.get("eventCount"), "0");
    let skipped_count = val_to_str(d.get("skippedCount"), "0");

    format!(
        "**考试日程日历已生成**\n• 成功导出 **{event_count}** 场考试（忽略 {skipped_count} 场已结束或时间待定考试）\n• 考前提醒: 提前 {alarms}\n{download_line}\n\n也可在左侧「川大教务 → 考试安排」点击 **「同步手机日历」** 用手机直接扫码导入。"
    )
}

fn render_export_calendar(service_url: &str, res: &BackendResponse) -> String {
    if !res.success {
        return format!("导出日历失败: {}", res.error_str());
    }
    let d = &res.data;
    let download_url = str_or(d.get("downloadUrl"), "");
    let download_line = match d.get("downloadTicket").and_then(Value::as_str) {
        Some(ticket) if !ticket.is_empty() => format!(
            "• **下载链接**: [点击下载 .ics 日历文件 (一次性短效链接)]({service_url}{download_url}&token={})",
            encode_uri_component(ticket)
        ),
        _ => "• **下载方式**: 请在左侧「川大教务 → 课表」面板中点击「导出日历 (.ics)」直接下载。".to_owned(),
    };

    let event_count = val_to_str(d.get("eventCount"), "0");
    let start_date = val_to_str(d.get("startDate"), "");
    let alarm_minutes = val_to_str(d.get("alarmMinutes"), "15");

    format!(
        "**课表日历已成功生成**\n• 共生成 **{event_count}** 个上课日程事件\n• 开学第一周周一: {start_date}\n• 提前提醒: 课前 {alarm_minutes} 分钟\n{download_line}\n\n**系统导入指引**:\n• **iPhone / Mac**: 点击下载后用系统自带“日历”打开，或发送给手机点击即可全量订阅/添加到日历；\n• **Android / Windows**: 打开系统“日历”应用 -> 账户与设置 -> 从本地 .ics 文件导入。"
    )
}

fn render_free_classrooms(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询空闲教室失败: {}", res.error_str());
    }
    let d = &res.data;
    let top_rooms = arr_slice(d.get("classrooms"))
        .iter()
        .filter(|r| r.get("isTargetFree").and_then(Value::as_bool) == Some(true))
        .take(10)
        .map(|r| {
            let name = str_or(r.get("name"), "");
            let cap = val_to_str(r.get("capacity"), "0");
            let ac = if r.get("hasAirConditioner").and_then(Value::as_bool) == Some(true) {
                " · 空调/研讨"
            } else {
                ""
            };
            let consec = val_to_str(r.get("consecutiveFreeSessions"), "0");
            format!("• **{name}** ({cap}座{ac}): 该时段空闲，连续空闲 **{consec}** 节")
        })
        .collect::<Vec<_>>()
        .join("\n");
    let rooms_block = if top_rooms.is_empty() {
        "所选时段该楼栋暂无可用空闲教室".to_owned()
    } else {
        top_rooms
    };

    format!(
        "**川大空闲自习室查询 ({} · {})**:\n• 查询日期: {} (第 {} 教学周 · 周{})\n• 目标时段: **{}**\n• 该时段空闲教室: **{}** 间 / 今日全天空闲: **{}** 间 (共 {} 间)\n\n**推荐空闲自习室 (最长连续空闲)**:\n{}\n\n提示: 可以在插件面板中切换校区、教学楼、具体节次或查看全天 1~12 节完整占用矩阵。",
        str_or(d.get("campus"), ""),
        str_or(d.get("building"), ""),
        str_or(d.get("queryDate"), ""),
        val_to_str(d.get("teachingWeek"), ""),
        val_to_str(d.get("dayOfWeek"), ""),
        str_or(d.get("targetLabel"), ""),
        val_to_str(d.get("targetFreeCount"), "0"),
        val_to_str(d.get("freeAllDayCount"), "0"),
        val_to_str(d.get("totalClassrooms"), "0"),
        rooms_block
    )
}

fn render_study_plan(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询培养方案失败: {}", res.error_str());
    }
    let d = &res.data;
    let bs = d.get("baseStats");
    let req_total = d
        .get("requiredTotalCredits")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let completed = d
        .get("completedCredits")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let in_prog = d
        .get("inProgressCredits")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let pct = if req_total > 0.0 {
        (((completed + in_prog) / req_total) * 100.0).round() as i64
    } else {
        0
    };
    let sat_count = arr_slice(d.get("satisfiedCourses")).len();
    let sat_text = if sat_count > 0 {
        format!(" / 已满足免修 **{sat_count}** 门")
    } else {
        String::new()
    };

    format!(
        "**川大培养方案与学业规划 ({} · {})**:\n• 方案名称: **{}** ({})\n• 学分完成进度: 已修 **{}** + 在读 **{}** / 要求总学分 **{}** 学分 ({pct}%)\n• 当前基准学分加权均分: 总均分 **{}** 分 (GPA: {}) / 必修均分 **{}** 分 (GPA: {})\n• 方案课程状态: 已完成 **{}** 门 / 在读 **{}** 门 / 方案待修 **{}** 门{sat_text}\n\n提示: 可在插件左侧看板【培养方案与均分模拟】专区中滑动修改在读与待修课程成绩，实时测算未来总均分与保研均分走势。",
        str_or(d.get("major"), ""),
        str_or(d.get("grade"), ""),
        str_or(d.get("programName"), ""),
        str_or(d.get("college"), ""),
        val_to_str(d.get("completedCredits"), "0"),
        val_to_str(d.get("inProgressCredits"), "0"),
        val_to_str(d.get("requiredTotalCredits"), "0"),
        val_to_str(bs.and_then(|v| v.get("overallAvgScore")), "--"),
        val_to_str(bs.and_then(|v| v.get("overallGpa")), "--"),
        val_to_str(bs.and_then(|v| v.get("requiredAvgScore")), "--"),
        val_to_str(bs.and_then(|v| v.get("requiredGpa")), "--"),
        arr_slice(d.get("completedCourses")).len(),
        arr_slice(d.get("inProgressCourses")).len(),
        arr_slice(d.get("pendingCourses")).len()
    )
}

fn render_electricity(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询宿舍电费失败: {}", res.error_str());
    }
    let d = &res.data;
    let air = d.get("air");
    let light = d.get("light");
    let air_bal_num = air.and_then(|v| v.get("balance")).and_then(Value::as_f64);
    let light_bal_num = light.and_then(|v| v.get("balance")).and_then(Value::as_f64);
    let air_price = air
        .and_then(|v| v.get("price"))
        .and_then(Value::as_f64)
        .unwrap_or(0.5464);
    let light_price = light
        .and_then(|v| v.get("price"))
        .and_then(Value::as_f64)
        .unwrap_or(0.5464);

    let air_bal = air_bal_num
        .map(|b| format!("{b:.2}"))
        .unwrap_or_else(|| "--".to_owned());
    let light_bal = light_bal_num
        .map(|b| format!("{b:.2}"))
        .unwrap_or_else(|| "--".to_owned());
    let air_cost = air_bal_num
        .map(|b| format!("{:.2}", b * air_price))
        .unwrap_or_else(|| "--".to_owned());
    let light_cost = light_bal_num
        .map(|b| format!("{:.2}", b * light_price))
        .unwrap_or_else(|| "--".to_owned());

    let low_air = air_bal_num.is_some_and(|b| b < 10.0);
    let low_light = light_bal_num.is_some_and(|b| b < 10.0);
    let warning_text = if low_air || low_light {
        "\n\n⚠️ **特别提醒**: 部分电量已不足 10 度，请及时通过微川大或智慧川大充值，防止夜间断电。"
    } else {
        ""
    };

    format!(
        "**川大宿舍电费实时账单 ({})**:\n• **绑定身份**: {} ({})\n• **空调动力电费**: **{air_bal} 度** (预估剩余 ¥ {air_cost} · 单价 {air_price} 元/度)\n• **宿舍照明电费**: **{light_bal} 度** (预估剩余 ¥ {light_cost} · 单价 {light_price} 元/度){warning_text}\n\n提示: 可在插件左侧看板【宿舍电费】专区中一键刷新或点击【切换宿舍】查询其它寝室。",
        str_or_nonempty(d.get("roomDisplay"), "当前宿舍"),
        str_or(d.get("cusName"), ""),
        str_or(d.get("cusNo"), "")
    )
}

fn render_electricity_history(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询宿舍电费历史走势失败: {}", res.error_str());
    }
    let d = &res.data;
    let s = d.get("summary");
    let days = d.get("days").and_then(Value::as_i64).unwrap_or(14);
    let peak_text = if let Some(peak) = s.and_then(|v| v.get("peakDay")).filter(|v| v.is_object()) {
        format!(
            "• **耗电峰值日**: {} (折合日均 **{} 度/天** · 约 ¥ {})\n",
            str_or(peak.get("date"), ""),
            val_to_str(peak.get("usedDegrees"), "0"),
            val_to_str(peak.get("cost"), "0")
        )
    } else {
        String::new()
    };

    let daily_usage = arr_slice(d.get("dailyUsage"));
    let daily_text = if daily_usage.is_empty() {
        String::new()
    } else {
        let start = daily_usage.len().saturating_sub(5);
        let rows = daily_usage[start..]
            .iter()
            .map(|item| {
                format!(
                    "  - {}: 折合日均 **{} 度/天** (约 ¥ {})",
                    str_or(item.get("date"), ""),
                    val_to_str(item.get("usedDegrees"), "0"),
                    val_to_str(item.get("cost"), "0")
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("\n\n**近几天日均耗电明细**:\n{rows}")
    };

    let insufficient_tip = if d.get("isInsufficient").and_then(Value::as_bool) == Some(true) {
        "\n• **真实数据积累提示**: 当前已记录真实抄表读数少于 2 次，根据 100% 真实数据原则暂不连线。随着后续查询与自动打点，累积到 2 次及以上将自动生成 3 条回路真实走势。"
    } else {
        ""
    };

    let air_deg = s
        .and_then(|v| v.get("currentAirDegrees"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let light_deg = s
        .and_then(|v| v.get("currentLightDegrees"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);

    format!(
        "**川大宿舍电费 3 条回路真实用电走势 (近 {days} 天)**:\n• **当前剩余总电量**: **{} 度**\n  - 空调回路: **{} 度** (约 ¥ {:.2})\n  - 宿舍照明: **{} 度** (约 ¥ {:.2})\n• **区间日均消耗**: **{} 度/天** (区间累计消耗 {} 度)\n• **预计可用天数**: 约 **{} 天** (以当前日均耗电推算)\n{peak_text}• **基准电价**: 0.5464 元/度{insufficient_tip}{daily_text}\n\n提示: 可在插件左侧看板【宿舍电费】中查看 3 条回路折线图与双模历史抄表流水。",
        val_to_str(s.and_then(|v| v.get("currentTotalDegrees")), "0"),
        val_to_str(s.and_then(|v| v.get("currentAirDegrees")), "0"),
        air_deg * 0.5464,
        val_to_str(s.and_then(|v| v.get("currentLightDegrees")), "0"),
        light_deg * 0.5464,
        val_to_str(s.and_then(|v| v.get("avgDailyUsage")), "0"),
        val_to_str(s.and_then(|v| v.get("totalPeriodUsage")), "0"),
        val_to_str(s.and_then(|v| v.get("estimatedDaysLeft")), "--")
    )
}

fn render_electricity_recharge(res: &BackendResponse) -> String {
    if !res.success {
        return format!("创建宿舍电费充值订单失败: {}", res.error_str());
    }
    let d = &res.data;
    let amount = d.get("amount").and_then(Value::as_f64).unwrap_or(0.0);
    let est_kwh = format!("{:.2}", amount / 0.5464);
    let circuit_label = if d.get("type").and_then(Value::as_i64) == Some(1) {
        "照明回路"
    } else {
        "空调动力回路"
    };

    format!(
        "⚡ **四川大学宿舍电费购电订单已生成**:\n• **订单编号**: `{}`\n• **充值项目**: {} ({circuit_label})\n• **充值金额**: **¥ {} 元** (折合预估约 **{est_kwh} 度**)\n• **充值房间**: {}\n• **支付网关**: 四川大学统一支付中心官方收银台\n\n💡 **支付方式**: 请在插件左侧的微服务大厅【宿舍用电】看板中点击【在线购电】，系统将自动拉起官方聚合支付收银台完成微信扫码支付；资金直达川大财务处，支付后系统将自动刷新电表度数。",
        str_or(d.get("orderNo"), ""),
        str_or(d.get("feeType"), ""),
        val_to_str(d.get("amount"), "0"),
        str_or(d.get("roomName"), "")
    )
}

fn render_card_info(args: &Value, res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询校园一卡通失败: {}", res.error_str());
    }
    let d = &res.data;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .filter(|&n| n > 0)
        .unwrap_or(5) as usize;
    let all_records = arr_slice(d.get("records"));
    let records = &all_records[..all_records.len().min(limit)];

    let record_list_text = if records.is_empty() {
        "\n\n近期暂无校园卡消费流水。".to_owned()
    } else {
        let rows = records
            .iter()
            .enumerate()
            .map(|(i, r)| {
                let r_type = str_or(r.get("type"), "");
                let is_recharge = r_type.contains("充值") || r_type.contains("补助");
                let sign = if is_recharge { "+" } else { "-" };
                let merchant = str_or(r.get("merchant"), "");
                let dt = r
                    .get("datetime")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| {
                        format!(
                            "{} {}",
                            str_or(r.get("date"), ""),
                            str_or(r.get("time"), "")
                        )
                    });
                let amt = r
                    .get("amount")
                    .and_then(Value::as_f64)
                    .map(|a| format!("{a:.2}"))
                    .unwrap_or_else(|| "0.00".to_owned());
                let bal = r
                    .get("balance")
                    .filter(|v| !v.is_null())
                    .map(|v| format!(" (余 ¥ {})", val_to_str(Some(v), "")))
                    .unwrap_or_default();
                format!("{}. **{merchant}** · {dt} · {sign}¥ {amt}{bal}", i + 1)
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("\n\n**近期消费流水明细 (前 {} 笔)**:\n{rows}", records.len())
    };

    let today_spent = d
        .get("todaySpent")
        .and_then(Value::as_f64)
        .map(|v| format!("{v:.2}"))
        .unwrap_or_else(|| "--".to_owned());
    let total_spent = d
        .get("totalSpent")
        .and_then(Value::as_f64)
        .map(|v| format!("{v:.2}"))
        .unwrap_or_else(|| "--".to_owned());

    format!(
        "**川大校园一卡通实时信息**:\n• **实体卡物理余额**: **¥ {}** (卡片服务状态: **{}**)\n• **今日在校支出**: **¥ {today_spent}**\n• **近 30 天消费总计**: **¥ {total_spent}** ({} 笔流水 · 统计区间: {})\n• **最近同步时间**: {}{record_list_text}\n\n提示: 可通过微信【微川大】服务号或手机端【智慧川大 APP】进行在线充值，充值后可在食堂圈存机贴卡补登。",
        val_to_str(d.get("balance"), "--"),
        str_or_nonempty(d.get("cardStatus"), "正常"),
        val_to_str(d.get("recordCount"), "0"),
        str_or_nonempty(d.get("dateRange"), "近30天"),
        str_or_nonempty(d.get("lastUpdated"), "--")
    )
}

fn render_card_bookkeeping(res: &BackendResponse) -> String {
    if !res.success {
        return format!("获取一卡通每日花费统计失败: {}", res.error_str());
    }
    let d = &res.data;
    let s = d.get("summary");

    let daily_list = arr_slice(d.get("dailyExpenseList"));
    let daily_text = if daily_list.is_empty() {
        String::new()
    } else {
        let rows = daily_list
            .iter()
            .take(5)
            .map(|item| {
                let recharge = item
                    .get("rechargeAmt")
                    .and_then(Value::as_f64)
                    .filter(|&v| v > 0.0)
                    .map(|v| format!(" · +¥ {v:.2} 充值"))
                    .unwrap_or_default();
                format!(
                    "  - **{} ({})**: 支出 **¥ {:.2}** ({} 笔){recharge}",
                    str_or(item.get("date"), ""),
                    str_or(item.get("weekday"), ""),
                    item.get("totalSpent").and_then(Value::as_f64).unwrap_or(0.0),
                    val_to_str(item.get("count"), "0")
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("\n\n**近期每日花费汇总**:\n{rows}")
    };

    let max_day = match s.and_then(|v| v.get("maxDay")).filter(|v| v.is_object()) {
        Some(md) => format!(
            "\n• **单日最高花费**: **¥ {:.2}** ({} · 共 {} 笔)",
            md.get("amount").and_then(Value::as_f64).unwrap_or(0.0),
            str_or(md.get("date"), ""),
            val_to_str(md.get("count"), "0")
        ),
        None => String::new(),
    };
    let max_exp = match s.and_then(|v| v.get("maxExpense")).filter(|v| v.is_object()) {
        Some(me) => {
            let dt = me
                .get("datetime")
                .and_then(Value::as_str)
                .filter(|x| !x.is_empty())
                .unwrap_or_else(|| str_or(me.get("date"), ""));
            format!(
                "\n• **单笔最高消费**: **¥ {}** ({} · {dt})",
                val_to_str(me.get("amount"), "0"),
                str_or(me.get("merchant"), "")
            )
        }
        None => String::new(),
    };

    let fmt_opt_f64 = |key: &str, fallback: &str| {
        s.and_then(|v| v.get(key))
            .and_then(Value::as_f64)
            .map(|v| format!("{v:.2}"))
            .unwrap_or_else(|| fallback.to_owned())
    };

    format!(
        "**川大校园一卡通每日花费统计**:\n• **物理卡当前余额**: **¥ {}**\n• **今日总支出**: **¥ {}**\n• **本周累计支出**: **¥ {}** (周一至今)\n• **本月累计支出**: **¥ {}** (当月1日至今)\n• **区间日均花费**: 约 **¥ {} / 天**\n• **累计充值金额**: **¥ {}**{max_day}{max_exp}{daily_text}\n\n提示: 可在插件左侧看板【校园一卡通】中查看每日花费柱状图、按天流水明细并为每笔交易随手添加自定义备注。",
        str_or_nonempty(d.get("balance"), "0.00"),
        fmt_opt_f64("todaySpent", "--"),
        fmt_opt_f64("weekSpent", "--"),
        fmt_opt_f64("monthSpent", "--"),
        fmt_opt_f64("avgDailySpent", "--"),
        fmt_opt_f64("totalRecharge", "0.00")
    )
}

fn render_network_status(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询校园网终端状态失败: {}", res.error_str());
    }
    let d = &res.data;
    let max_dev = d.get("maxDevices").and_then(Value::as_i64).unwrap_or(3);
    let dev_count = d.get("deviceCount").and_then(Value::as_i64).unwrap_or(0);
    let quota_notice = if dev_count >= max_dev {
        "⚠️ **名额已满 (无法接入新终端)**"
    } else {
        "✅ **配额充裕**"
    };
    let can_offline = if d.get("canOffline").and_then(Value::as_bool) == Some(true) {
        "支持远程强制下线"
    } else {
        "受限"
    };

    let devices = arr_slice(d.get("devices"));
    let device_list_text = if devices.is_empty() {
        "\n\n当前未检测到在线终端设备。".to_owned()
    } else {
        let rows = devices
            .iter()
            .enumerate()
            .map(|(i, dev)| {
                let dtype = str_or_nonempty(dev.get("deviceType"), "接入终端");
                let ip = str_or_nonempty(dev.get("ip"), "--");
                let mac = dev
                    .get("mac")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| str_or(dev.get("deviceId"), ""));
                format!(
                    "{}. **{dtype}** · IP: `{ip}` · MAC: `{mac}` · 状态: 在线",
                    i + 1
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("\n\n**在线终端清单 ({} 台)**:\n{rows}", devices.len())
    };

    format!(
        "**川大校园网在线终端监控**:\n• **并发设备数**: **{dev_count} / {max_dev} 台** ({quota_notice})\n• **远程踢出权限**: **{can_offline}**\n• **网络接入环境**: SCU-Wireless / 宿舍有线千兆网口\n• **检测时间**: {}{device_list_text}\n\n提示: 若因达到 3 台上限无法登录新设备，可指示我调用 `scu_offline_network_device` 工具远程下线设备释放名额。",
        str_or_nonempty(d.get("lastUpdated"), "--")
    )
}

fn render_offline_network_device(args: &Value, res: &BackendResponse) -> String {
    if !res.success {
        return format!("下线设备失败: {}", res.error_str());
    }
    let device_id = str_or(args.get("deviceId"), "");
    let ip_line = match args.get("ip").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(ip) => format!("\n• **目标设备 IP**: `{ip}`"),
        None => String::new(),
    };
    format!(
        "✅ **校园网设备下线成功**:\n• **目标设备 MAC**: `{device_id}`{ip_line}\n• **状态**: **已从四川大学校园网强制踢出下线，成功释放 1 个并发连接名额**。\n• **后续**: 您的新电脑或手机现在可以打开 Portal 登录页面进行接入认证。"
    )
}

fn render_app_square(args: &Value, res: &BackendResponse) -> String {
    if !res.success {
        return format!("获取微应用广场失败: {}", res.error_str());
    }
    let kw = args
        .get("keyword")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let d = &res.data;
    let apps = if let Some(arr) = d.get("apps").and_then(Value::as_array) {
        arr.as_slice()
    } else {
        arr_slice(d.get("allApps"))
    };

    let app_list_text = if apps.is_empty() {
        "\n\n未匹配到相关微应用，可在微服务大厅浏览全部分类。".to_owned()
    } else {
        let rows = apps
            .iter()
            .take(10)
            .enumerate()
            .map(|(i, a)| {
                format!(
                    "{}. **{}** ({}) · [打开微应用 ↗]({})",
                    i + 1,
                    str_or(a.get("name"), ""),
                    str_or(a.get("category"), ""),
                    str_or(a.get("link"), "")
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("\n\n**匹配微应用 (共 {} 个)**:\n{rows}", apps.len())
    };

    let kw_suffix = if kw.is_empty() {
        String::new()
    } else {
        format!(" (搜索: \"{kw}\")")
    };
    format!(
        "**川大微服务平台应用广场**{kw_suffix}:{app_list_text}\n\n提示: 点击应用链接可免密跳转至川大对应微服务官方页面。"
    )
}

fn render_shuttle_bus(args: &Value, res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询校车时刻表失败: {}", res.error_str());
    }
    let d = &res.data;
    let routes = arr_slice(d.get("routes"));
    let is_filtered = d
        .get("selectedRoute")
        .is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
        || args
            .get("route")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty());
    let target_route = if is_filtered && routes.len() == 1 {
        Some(&routes[0])
    } else {
        None
    };

    let next_bus = target_route
        .and_then(|tr| tr.get("nextBus"))
        .filter(|v| !v.is_null())
        .or_else(|| d.get("nextBus").filter(|v| !v.is_null()))
        .and_then(Value::as_str);
    let countdown = target_route
        .and_then(|tr| tr.get("countdownMinutes"))
        .filter(|v| !v.is_null())
        .or_else(|| d.get("countdownMinutes").filter(|v| !v.is_null()))
        .and_then(Value::as_i64)
        .unwrap_or(0);

    let title_suffix = target_route
        .and_then(|tr| tr.get("name"))
        .and_then(Value::as_str)
        .map(|n| format!(" ({n})"))
        .unwrap_or_default();

    let next_tip = match next_bus {
        Some(nb) => format!(
            "• **{}**: **{nb}** (距发车还有 **{countdown} 分钟**)\n",
            if target_route.is_some() {
                "该路线下一班待发校车"
            } else {
                "下一班待发校车"
            }
        ),
        None => format!(
            "• **{}**: **今日计划班车已全部发车完毕**\n",
            if target_route.is_some() {
                "该路线今日班次"
            } else {
                "今日班次"
            }
        ),
    };

    let route_details = if routes.is_empty() {
        String::new()
    } else {
        let rows = routes
            .iter()
            .map(|r| {
                let tt: Vec<&str> = arr_slice(r.get("timetable"))
                    .iter()
                    .filter_map(Value::as_str)
                    .collect();
                let timetable_str = if target_route.is_some() {
                    tt.join(", ")
                } else if tt.len() > 8 {
                    format!("{} ...", tt[..8].join(", "))
                } else {
                    tt.join(", ")
                };
                let route_next_label = match r.get("nextBus").and_then(Value::as_str) {
                    Some(nb) => {
                        let mins = r
                            .get("countdownMinutes")
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                        format!(" · 下一班 **{nb}** ({mins}分钟后)")
                    }
                    None => " · 今日已发完".to_owned(),
                };
                format!(
                    "• **{}**: {} ({}){route_next_label}\n  班次: {timetable_str}",
                    str_or(r.get("name"), ""),
                    str_or(r.get("station"), ""),
                    str_or_nonempty(r.get("price"), "4 元")
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let header = if target_route.is_some() {
            "路线乘车点与完整班次"
        } else {
            "各校区乘车点与主要班次"
        };
        format!("\n\n**{header}**:\n{rows}")
    };

    let price_text = target_route
        .and_then(|tr| tr.get("price"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("4 元 / 5 元 (学生可直接刷校园一卡通)");

    format!(
        "**川大校园交通车 (校车) 时刻看板{title_suffix}**:\n• **当前运行模式**: **{}** (当前时间: {})\n{next_tip}• **乘车费用**: {price_text}{route_details}\n\n提示: 高峰期学校会根据排队人数增派加班车，请提前 5-10 分钟到达乘车点候车。",
        str_or_nonempty(d.get("dayTypeText"), "工作日班次"),
        str_or(d.get("currentTime"), "")
    )
}

fn render_lost_cards(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询校园卡失物招领失败: {}", res.error_str());
    }
    let d = &res.data;
    let is_safe_text = if d.get("isSafe").and_then(Value::as_bool) == Some(true) {
        "✅ **安全**：您的校园卡当前未在全校失物招领名单中。"
    } else {
        "⚠️ **注意**：检测到您的校园卡已被拾获！请尽快核实领取。"
    };
    let records = arr_slice(d.get("records"));
    let records_text = if records.is_empty() {
        "\n\n全校近期暂无未认领的一卡通登记记录。".to_owned()
    } else {
        let rows = records
            .iter()
            .take(5)
            .enumerate()
            .map(|(i, r)| {
                format!(
                    "{}. 卡号 **{}** · {} · 捡拾地: {}",
                    i + 1,
                    str_or(r.get("maskedCardno"), ""),
                    str_or(r.get("date"), ""),
                    str_or(r.get("addr"), "")
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("\n\n**全校最新捡拾登记 (前 5 条)**:\n{rows}")
    };

    format!(
        "**川大校园卡失物招领与安全排查**:\n• **自查状态**: {is_safe_text}\n• **全校登记件数**: **{} 件**{records_text}\n\n认领网点: 江安青春广场一卡通大厅 / 望江基础教学楼一卡通窗口。",
        val_to_str(d.get("totalCount"), "0")
    )
}

fn render_library_info(res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询图书馆状态失败: {}", res.error_str());
    }
    let d = &res.data;
    let arrears = d
        .get("arrears")
        .and_then(Value::as_f64)
        .map(|a| format!("{a:.2}"))
        .unwrap_or_else(|| "0.00".to_owned());

    format!(
        "**川大图书馆读者证状态**:\n• **读者证号**: `{}` ({})\n• **证件状态**: **{}**\n• **当前借阅**: **{} / {} 册** (已用额度: {}%)\n• **欠费金额**: **¥ {arrears}**\n• **累计借阅**: **{} 册** (注册日期: {})\n\n快速入口: [馆藏图书检索 ↗]({}) · [我的借阅历史 ↗]({})",
        str_or_nonempty(d.get("readerNo"), "--"),
        str_or_nonempty(d.get("readerType"), "本科生"),
        str_or_nonempty(d.get("status"), "正常"),
        val_to_str(d.get("currentBorrowed"), "0"),
        val_to_str(d.get("maxBorrowable"), "30"),
        val_to_str(d.get("borrowPercentage"), "0"),
        val_to_str(d.get("totalBorrowed"), "0"),
        str_or_nonempty(d.get("registerDate"), "--"),
        str_or_nonempty(
            d.get("searchUrl"),
            "https://wfw.scu.edu.cn/site/library/collection"
        ),
        str_or_nonempty(
            d.get("historyUrl"),
            "https://wfw.scu.edu.cn/site/library/history"
        )
    )
}

fn render_todos(args: &Value, res: &BackendResponse) -> String {
    if !res.success {
        return format!("查询课程待办失败: {}", res.error_str());
    }
    let todos = arr_slice(res.data.get("todos"));
    if todos.is_empty() {
        return match args
            .get("courseName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            Some(c) => format!("课程「{c}」当前暂无待办事项。"),
            None => "当前暂无课程随堂待办事项。".to_owned(),
        };
    }
    let pending_count = todos
        .iter()
        .filter(|t| t.get("completed").and_then(Value::as_bool) != Some(true))
        .count();
    let rows = todos
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let icon = if t.get("completed").and_then(Value::as_bool) == Some(true) {
                "✅"
            } else {
                "⬜"
            };
            let course = str_or_nonempty(t.get("courseName"), "通用待办");
            let title = str_or(t.get("title"), "");
            let created = t
                .get("createdAt")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| format!("({s})"))
                .unwrap_or_default();
            let id = str_or(t.get("id"), "");
            format!("{}. {icon} **[{course}]** {title} {created} `id:{id}`", i + 1)
        })
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        "**川大课程作业与随堂待办 ({} 条 · 待完成 {pending_count} 条)**:\n{rows}\n\n提示: 待办数据与左侧「川大教务 → 课表」卡片角标及待办总览面板实时同步。",
        todos.len()
    )
}

fn render_add_todo(res: &BackendResponse) -> String {
    if !res.success {
        return format!("添加课程待办失败: {}", res.error_str());
    }
    let item = res.data.get("todo");
    let pending = res
        .data
        .get("pendingCount")
        .and_then(Value::as_i64)
        .unwrap_or(1);

    format!(
        "✅ **已添加课程随堂待办并同步至插件课表**:\n• **关联课程**: **{}**\n• **待办内容**: {}\n• **记录日期**: {} · **当前待完成总计**: {pending} 条\n\n💡 打开左侧「川大教务 → 课表」，对应课程卡片右上角已亮起待办角标，点击卡片或顶部【待办】按钮即可查看与勾选完成。",
        str_or(item.and_then(|v| v.get("courseName")), ""),
        str_or(item.and_then(|v| v.get("title")), ""),
        str_or_nonempty(item.and_then(|v| v.get("createdAt")), "今天")
    )
}

fn render_update_todo(res: &BackendResponse) -> String {
    if !res.success {
        return format!("更新课程待办失败: {}", res.error_str());
    }
    let item = res.data.get("todo");
    let action_label = match res.data.get("action").and_then(Value::as_str) {
        Some("complete") => "已标记完成",
        Some("reopen") => "已恢复为待完成",
        _ => "已删除",
    };
    let pending = res
        .data
        .get("pendingCount")
        .and_then(Value::as_i64)
        .unwrap_or(0);

    format!(
        "✅ **课程待办{action_label}**:\n• **[{}]** {}\n• 当前剩余未完成待办: **{pending} 条**",
        str_or_nonempty(item.and_then(|v| v.get("courseName")), "通用待办"),
        str_or(item.and_then(|v| v.get("title")), "")
    )
}

// ==================== JSON 取值辅助函数 ====================

fn arr_slice(val: Option<&Value>) -> &[Value] {
    val.and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn str_or<'a>(val: Option<&'a Value>, default: &'a str) -> &'a str {
    val.and_then(Value::as_str).unwrap_or(default)
}

fn str_or_nonempty<'a>(val: Option<&'a Value>, default: &'a str) -> &'a str {
    val.and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(default)
}

fn num_or_zero(val: Option<&Value>) -> i64 {
    val.and_then(Value::as_i64).unwrap_or(0)
}

fn val_to_str(val: Option<&Value>, default: &str) -> String {
    match val {
        None | Some(Value::Null) => default.to_owned(),
        Some(Value::String(s)) => {
            if s.is_empty() {
                default.to_owned()
            } else {
                s.clone()
            }
        }
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string(),
    }
}
