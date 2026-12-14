//! MCP 服务器核心模块，基于官方 `rmcp` crate 实现 `ServerHandler`。

use std::sync::Arc;

use rmcp::ErrorData as McpError;
use rmcp::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, Implementation, ListToolsResult,
    PaginatedRequestParams, ServerCapabilities, ServerConfig,
};
use rmcp::service::{RequestContext, RoleServer};

use crate::client::BackendClient;
use crate::tools::{all_tools, dispatch_tool};

/// 四川大学教务与校园微服务 MCP Server 处理器
#[derive(Clone)]
pub struct ScuMcpServer {
    client: Arc<BackendClient>,
}

impl ScuMcpServer {
    pub fn new(client: BackendClient) -> Self {
        Self {
            client: Arc::new(client),
        }
    }

    pub fn client(&self) -> &BackendClient {
        &self.client
    }
}

impl ServerHandler for ScuMcpServer {
    fn get_info(&self) -> ServerConfig {
        let mut info = Implementation::new("scu-mcp", env!("CARGO_PKG_VERSION"));
        info.title = Some("川大教务与校园微服务 MCP 服务器".to_owned());
        info.description = Some("四川大学教务系统 (URP) 与校园微服务平台独立 stdio MCP 服务器".to_owned());

        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(info)
            .with_instructions(
                "提供四川大学课表、成绩、考试安排、日历导出、空闲教室、培养方案、宿舍电费、校园一卡通、校园网、微应用广场、校车时刻表、失物招领、图书馆与课程待办等 21 项工具。默认禁止写操作；如需启用写工具，请设置环境变量 SCU_MCP_ALLOW_WRITE=true。",
            )
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(all_tools()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let tool_name = request.name.as_ref();
        match dispatch_tool(&self.client, tool_name, request.arguments).await {
            Some(result) => Ok(CallToolResponse::Complete(result)),
            None => Err(McpError::invalid_params("tool not found", None)),
        }
    }
}
