//! `scu-mcp` 可执行入口：通过 stdio 启动 MCP JSON-RPC 2.0 服务。

use rmcp::ServiceExt;
use rmcp::transport::io::stdio;
use scu_mcp::client::BackendClient;
use scu_mcp::config::Config;
use scu_mcp::server::ScuMcpServer;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 严格将日志输出至 stderr，避免污染 stdout 上的 MCP JSON-RPC 通信流
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .init();

    let config = Config::from_env();
    tracing::info!(
        service_url = %config.service_url,
        allow_write = config.allow_write,
        "启动 scu-mcp stdio MCP 服务器"
    );

    let client = BackendClient::new(config);
    let server = ScuMcpServer::new(client);

    let running = server.serve(stdio()).await?;
    running.waiting().await?;

    Ok(())
}
