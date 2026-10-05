use std::pin::Pin;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};

use super::contract::ClientError;

pub trait AsyncDesktopStream: AsyncRead + AsyncWrite + Send + Unpin {}

impl<T> AsyncDesktopStream for T where T: AsyncRead + AsyncWrite + Send + Unpin {}

pub type BoxedDesktopStream = Pin<Box<dyn AsyncDesktopStream>>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "address", rename_all = "snake_case")]
pub enum EndpointAddress {
    UnixSocket(String),
    NamedPipe(String),
    WslTcp(String),
}

impl EndpointAddress {
    pub async fn connect(&self) -> Result<BoxedDesktopStream, ClientError> {
        match self {
            Self::UnixSocket(address) => connect_unix(address).await,
            Self::NamedPipe(address) => connect_named_pipe(address).await,
            Self::WslTcp(address) => connect_tcp(address).await,
        }
    }
}

async fn connect_tcp(address: &str) -> Result<BoxedDesktopStream, ClientError> {
    let endpoint = address.parse::<std::net::SocketAddr>().map_err(|_| {
        ClientError::Transport("desktop WSL endpoint address is invalid".to_owned())
    })?;
    if !endpoint.ip().is_loopback() {
        return Err(ClientError::Transport(
            "desktop WSL endpoint must be loopback-only".to_owned(),
        ));
    }
    let socket = tokio::net::TcpStream::connect(endpoint).await?;
    socket.set_nodelay(true)?;
    Ok(Box::pin(socket))
}

#[cfg(unix)]
async fn connect_unix(address: &str) -> Result<BoxedDesktopStream, ClientError> {
    use std::path::Path;

    if !Path::new(address).is_absolute() {
        return Err(ClientError::Transport(
            "desktop unix socket address must be absolute".to_owned(),
        ));
    }
    Ok(Box::pin(tokio::net::UnixStream::connect(address).await?))
}

#[cfg(not(unix))]
async fn connect_unix(_address: &str) -> Result<BoxedDesktopStream, ClientError> {
    Err(ClientError::Transport(
        "unix desktop sockets are unavailable on this platform".to_owned(),
    ))
}

#[cfg(windows)]
async fn connect_named_pipe(address: &str) -> Result<BoxedDesktopStream, ClientError> {
    use std::io;

    use tokio::net::windows::named_pipe::ClientOptions;

    if !address.to_ascii_lowercase().starts_with(r"\\.\pipe\") {
        return Err(ClientError::Transport(
            "desktop named pipe address is invalid".to_owned(),
        ));
    }

    loop {
        match ClientOptions::new().open(address) {
            Ok(client) => return Ok(Box::pin(client)),
            Err(error) if error.raw_os_error() == Some(231) => {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(error.into()),
            Err(error) => return Err(error.into()),
        }
    }
}

#[cfg(not(windows))]
async fn connect_named_pipe(_address: &str) -> Result<BoxedDesktopStream, ClientError> {
    Err(ClientError::Transport(
        "Windows desktop named pipes are unavailable on this platform".to_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn wsl_tcp_rejects_non_loopback_peer() {
        let error = match EndpointAddress::WslTcp("192.0.2.1:9".to_owned())
            .connect()
            .await
        {
            Ok(_) => panic!("non-loopback desktop endpoint unexpectedly connected"),
            Err(error) => error,
        };
        assert!(matches!(error, ClientError::Transport(_)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_requires_absolute_path() {
        let error = match EndpointAddress::UnixSocket("relative.sock".to_owned())
            .connect()
            .await
        {
            Ok(_) => panic!("relative desktop socket unexpectedly connected"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("absolute"));
    }
}
