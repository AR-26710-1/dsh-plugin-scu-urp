//! 全部 21 个 scu_* 工具的元信息与 JSON Schema 定义（1:1 对齐 index.js）。

use std::sync::Arc;

use rmcp::model::{JsonObject, Tool, ToolAnnotations};
use serde_json::{Value, json};

use crate::config::is_write_tool;

struct ToolSpec {
    name: &'static str,
    description: &'static str,
    schema: fn() -> Value,
}

const TOOL_SPECS: &[ToolSpec] = &[
    ToolSpec {
        name: "scu_get_schedule",
        description: "查询四川大学当前学期的课表数据，包含星期、上课节次、教学楼/教室位置、授课教师及学分信息。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "filterToday": {
                        "type": "boolean",
                        "description": "是否仅获取今天的课程日程，默认为 false（返回全周课表）。",
                        "default": false
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_grades",
        description: "查询四川大学全部学期或指定学期的成绩清单、总学分、平均学分绩点(GPA)与加权平均分。支持仅查看保研/评优必修课加权GPA。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "term": {
                        "type": "string",
                        "description": "可选：指定学期名称或代码（如 \"2024-2025学年秋\"），不传则返回全量成绩与总GPA。"
                    },
                    "onlyRequired": {
                        "type": "boolean",
                        "description": "可选：是否仅统计必修课加权绩点（保研排名与奖学金评选标准）。"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_exams",
        description: "查询四川大学当前已排定的期末或阶段性考试安排日程、考场地点与考位号。若账号尚未完成本学期考风考纪测试，会返回引导提示。",
        schema: empty_object_schema,
    },
    ToolSpec {
        name: "scu_export_exam_calendar",
        description: "将四川大学已解锁的考试安排导出为标准手机日历文件 (.ics / iCalendar 格式)，自动附带考场地点、座位号、考前证件清单及双提醒（如考前1天+考前1小时）。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "alarmMinutesList": {
                        "type": "array",
                        "items": { "type": "number" },
                        "description": "考前提醒分钟数列表，如 [1440, 60] 表示考前1天和考前1小时提醒",
                        "default": [1440, 60]
                    },
                    "includePast": {
                        "type": "boolean",
                        "description": "是否包含已结束考试，默认 false",
                        "default": false
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_export_calendar",
        description: "将四川大学课表导出为标准手机日历文件 (.ics / iCalendar 格式)，可直接导入 iPhone、Mac、Android 手机系统日历或 Outlook。支持自定义开学周一日期与课前提醒。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "startDate": {
                        "type": "string",
                        "description": "开学第一周周一的公历日期 (格式 YYYY-MM-DD)，默认为 2026-08-31",
                        "default": "2026-08-31"
                    },
                    "alarmMinutes": {
                        "type": "number",
                        "description": "上课前提前提醒分钟数，默认为 15 分钟",
                        "default": 15
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_free_classrooms",
        description: "查询四川大学今日或指定日期的空闲教室与考研自习室排期、1~12节占用矩阵、座位容量及空调配置。支持指定校区（江安/望江/华西）与教学楼（一教A/B/C/D、综B、综C、二基楼、基教楼等）。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "campus": {
                        "type": "string",
                        "description": "校区名称或代号，支持 \"江安\" (03)、\"望江\" (01)、\"华西\" (02)，默认 \"江安\"",
                        "default": "江安"
                    },
                    "building": {
                        "type": "string",
                        "description": "教学楼名称或代号，例如 \"一教A座\"、\"一教B座\"、\"综B\"、\"二基楼\"、\"基教楼A座\" 等，默认 \"一教A座\"",
                        "default": "一教A座"
                    },
                    "date": {
                        "type": "string",
                        "description": "可选：查询日期，格式 YYYY-MM-DD，默认为今天"
                    },
                    "session": {
                        "type": "number",
                        "description": "可选：指定具体第几节 (1~12)，按所选校区官方作息表精准筛选，如第 1 节 (江安 08:15-09:00 / 望江 08:00-08:45)"
                    },
                    "timeSlot": {
                        "type": "string",
                        "enum": ["morning", "afternoon", "evening", "all"],
                        "description": "可选：指定时段，morning(上午1-4节)、afternoon(下午5-9节)、evening(晚上10-12节)、all(全天1-12节)"
                    },
                    "onlyFreeNow": {
                        "type": "boolean",
                        "description": "可选：是否仅返回目标时段或当前时刻正处于空闲状态的教室，默认为 false",
                        "default": false
                    },
                    "minCapacity": {
                        "type": "number",
                        "description": "可选：最小座位数容量过滤"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_study_plan",
        description: "查询四川大学培养方案与学业进度、毕业要求总学分完成度、已修课程、在读课程及保研必修/总加权平均分。",
        schema: empty_object_schema,
    },
    ToolSpec {
        name: "scu_get_electricity",
        description: "查询四川大学当前绑定宿舍的实时电费与剩余电量（包含空调动力用电与宿舍照明用电）、预估剩余金额、基准电价及当前房间位置。",
        schema: empty_object_schema,
    },
    ToolSpec {
        name: "scu_get_electricity_history",
        description: "查询四川大学宿舍电费的真实历史抄表快照数据、总电费/空调/照明 3 条回路真实用电走势、每日耗电量变化与剩余电量预计可用天数分析。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "days": {
                        "type": "integer",
                        "description": "可选：分析近 N 天的用电走势，默认 14 天，可选范围 3 ~ 90 天。",
                        "default": 14
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_create_electricity_recharge",
        description: "为四川大学宿舍电费创建在线购电充值订单，支持为宿舍照明用电 (type=1) 或空调动力用电 (type=2) 充值 1~500 元，并返回川大官方统一支付中心收银台支付信息与订单号。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "type": {
                        "type": "integer",
                        "description": "用电回路类型：1 为宿舍照明电，2 为空调动力电。",
                        "enum": [1, 2]
                    },
                    "amount": {
                        "type": "number",
                        "description": "充值金额 (人民币元)，取值范围 1 ~ 500 元。"
                    }
                },
                "required": ["type", "amount"],
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_card_info",
        description: "查询四川大学学生校园一卡通的实时物理卡余额、今日消费总额、近 30 天消费流水笔数与近期档口消费明细（如食堂、校车、超市等）。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "limit": {
                        "type": "integer",
                        "description": "可选：返回最近流水明细的最大条数，默认为 5 条，最多 30 条。",
                        "default": 5
                    },
                    "refresh": {
                        "type": "boolean",
                        "description": "可选：是否强制穿透缓存从四川大学微服务平台拉取最新数据。"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_card_bookkeeping",
        description: "查询四川大学校园一卡通每日花费统计，包括今日、本周、本月的支出汇总、日均花费、近 14 天每日花费走势与按天账单清单。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "refresh": {
                        "type": "boolean",
                        "description": "可选：是否强制刷新并重新计算一卡通每日消费账单。"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_network_status",
        description: "查询四川大学校园网当前在线终端设备清单、当前并发连接数与上限（通常为 3 台）、各终端分配的内网 IP 与物理 MAC 地址、设备类型推测。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "refresh": {
                        "type": "boolean",
                        "description": "可选：是否强制穿透缓存实时检测当前在线终端。"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_offline_network_device",
        description: "远程强制下线四川大学校园网中的指定在线终端设备，释放并发连接配额，解决“超出 3 台设备限制导致新设备无法认证上网”的问题。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "deviceId": {
                        "type": "string",
                        "description": "必填：需要下线的设备 MAC 地址（支持格式如 \"FE:05:A9:9B:39:A3\" 或 \"FE05A99B39A3\"）。"
                    },
                    "ip": {
                        "type": "string",
                        "description": "可选：目标设备的分配 IP 地址。"
                    }
                },
                "required": ["deviceId"],
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_app_square",
        description: "搜索或浏览四川大学微服务平台 9 大分类全量 60+ 微应用（包含校车、体育场馆预约、体测、报修、校历、失物招领、第二课堂等），获取官方直达链接与所属分类。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "keyword": {
                        "type": "string",
                        "description": "可选：搜索微应用名称或业务关键词（如 \"校车\", \"场馆\", \"报修\", \"体测\", \"请假\"）。不传则返回常用精选微应用列表。"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_shuttle_bus",
        description: "查询四川大学望江校区、江安校区与华西校区之间的官方校车班车运行时刻表、当前时间下一班待发班车与发车倒计时。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "route": {
                        "type": "string",
                        "description": "可选：指定查询路线，可选值为 \"wj_ja\" (望江到江安), \"ja_wj\" (江安到望江), \"wj_hx\" (望江到华西), \"ja_hx\" (江安到华西)，不传则返回全线概览与下一班车。"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_lost_cards",
        description: "查询四川大学全校一卡通失物招领最新记录，自动排查本人校园卡是否已被拾获登记，或按学号检索招领信息。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "student_id": {
                        "type": "string",
                        "description": "可选：指定检索的学号或卡号，若不传则自动排查当前登录学生的校园卡。"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_library_info",
        description: "查询四川大学图书馆读者证状态、读者证号、当前在借图书册数、最大可借额度与欠费情况。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "refresh": {
                        "type": "boolean",
                        "description": "可选：是否穿透缓存强制从微服务平台拉取最新读者数据。"
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_get_todos",
        description: "查询四川大学课表随堂备忘与作业待办清单，支持按课程名或完成状态筛选，数据与插件课表面板实时双向同步。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "courseName": {
                        "type": "string",
                        "description": "可选：按课程名称关键词筛选待办（如 \"操作系统\"、\"高等数学\"）。"
                    },
                    "onlyPending": {
                        "type": "boolean",
                        "description": "可选：是否仅返回未完成的待办事项，默认为 false。",
                        "default": false
                    }
                },
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_add_todo",
        description: "为四川大学课程添加一条随堂备忘或作业待办事项，自动匹配本学期课表课程名称并持久化，添加后将立即在插件课表面板的对应课程卡片右上角显示待办徽章。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "courseName": {
                        "type": "string",
                        "description": "必填：关联的课程名称（支持简称或关键词，如 \"编译原理\"、\"数据结构\"；若是通用事项可填 \"通用待办\"）。"
                    },
                    "title": {
                        "type": "string",
                        "description": "必填：待办内容或作业要求（如 \"本周五前提交第三章实验报告\"）。"
                    }
                },
                "required": ["courseName", "title"],
                "additionalProperties": false
            })
        },
    },
    ToolSpec {
        name: "scu_update_todo",
        description: "更新四川大学课程待办事项的状态（标记已完成、恢复未完成或删除），更新后同步反映到插件课表面板。",
        schema: || {
            json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["complete", "reopen", "delete"],
                        "description": "操作类型：complete(标记完成)、reopen(恢复未完成)、delete(删除)。"
                    },
                    "id": {
                        "type": "string",
                        "description": "可选：待办条目 ID（可通过 scu_get_todos 获取）。"
                    },
                    "keyword": {
                        "type": "string",
                        "description": "可选：当未知 ID 时，按课程名或待办内容关键词模糊匹配最近一条待办。"
                    }
                },
                "required": ["action"],
                "additionalProperties": false
            })
        },
    },
];

fn empty_object_schema() -> Value {
    json!({
        "type": "object",
        "properties": {},
        "additionalProperties": false
    })
}

/// 判断是否为已注册的 21 个工具之一
pub fn has_tool(name: &str) -> bool {
    TOOL_SPECS.iter().any(|spec| spec.name == name)
}

/// 构建全部 21 个 `rmcp::model::Tool` 实例
pub fn build_tool_defs() -> Vec<Tool> {
    TOOL_SPECS
        .iter()
        .map(|spec| {
            let schema_obj: JsonObject = match (spec.schema)() {
                Value::Object(map) => map,
                _ => JsonObject::new(),
            };
            let is_write = is_write_tool(spec.name);
            let annotations = ToolAnnotations::new()
                .read_only(!is_write)
                .destructive(is_write);
            Tool::new(spec.name, spec.description, Arc::new(schema_obj))
                .with_annotations(annotations)
        })
        .collect()
}
