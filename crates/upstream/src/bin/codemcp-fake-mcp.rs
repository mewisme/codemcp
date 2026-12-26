//! `codemcp-fake-mcp <scenario> [log-file]`: the STDIO face of [`codemcp_upstream::testing`].

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    codemcp_upstream::testing::run_stdio(&args).await;
}
