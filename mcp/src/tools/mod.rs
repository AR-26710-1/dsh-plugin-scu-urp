//! 工具注册、执行与渲染模块（1:1 移植自 index.js 全部 21 个 scu_* 工具）。

pub mod defs;
pub mod handlers;
pub mod render;

use rmcp::model::{CallToolResult, ContentBlock, Tool};
use serde_json::{Map, Value};

use crate::client::BackendClient;
use crate::config::{is_write_tool, write_blocked_message};

/// 返回全部 21 个 MCP 工具定义
pub fn all_tools() -> Vec<Tool> {
    defs::build_tool_defs()
}

/// 分发并执行指定工具，统一处理写保护、后端调用与文本渲染
pub async fn dispatch_tool(
    client: &BackendClient,
    name: &str,
    args: Option<Map<String, Value>>,
) -> Option<CallToolResult> {
    // 校验工具是否存在，未知工具交由 ServerHandler 返回 METHOD_NOT_FOUND
    if !defs::has_tool(name) {
        return None;
    }

    // 写操作保护开关：未显式启用时立即拦截，绝不向后端发送任何 HTTP 请求
    if is_write_tool(name) && !client.allow_write() {
        return Some(CallToolResult::error(vec![ContentBlock::text(
            write_blocked_message(name),
        )]));
    }

    let args_val = Value::Object(args.unwrap_or_default());
    let exec_result = handlers::execute_tool(client, name, &args_val).await;
    let rendered = render::render_tool(client.service_url(), name, &args_val, &exec_result);

    if exec_result.success {
        Some(CallToolResult::success(vec![ContentBlock::text(rendered)]))
    } else {
        Some(CallToolResult::error(vec![ContentBlock::text(rendered)]))
    }
}
