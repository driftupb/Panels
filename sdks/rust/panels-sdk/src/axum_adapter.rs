use crate::robot::{PanelsRobot, Request, Response as CoreResponse, WsCloser, WsSender};
use axum::body::{Body, Bytes};
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response as AxumResponse};
use axum::routing::any;
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

enum WsOut {
    Text(String),
    Close(u16, String),
}

pub fn router(robot: Arc<PanelsRobot>) -> Router {
    Router::new()
        .route("/panels/v1/ws", any(ws_handler))
        .fallback(any(http_handler))
        .with_state(robot)
}

async fn http_handler(
    State(robot): State<Arc<PanelsRobot>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> AxumResponse {
    let mut header_map = HashMap::new();
    for (name, value) in headers.iter() {
        if let Ok(value) = value.to_str() {
            header_map.insert(name.as_str().to_lowercase(), value.to_string());
        }
    }
    let request = Request {
        method: method.as_str().to_uppercase(),
        path: uri.path().to_string(),
        query: uri.query().unwrap_or("").to_string(),
        headers: header_map,
        body: body.to_vec(),
    };
    let response = tokio::task::spawn_blocking(move || robot.handle(request))
        .await
        .unwrap_or_else(|_| CoreResponse::json(500, &serde_json::json!({"error": "internal error"})));
    core_to_axum(response)
}

fn core_to_axum(response: CoreResponse) -> AxumResponse {
    let mut builder = AxumResponse::builder().status(response.status);
    for (key, value) in response.headers {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(key.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            builder = builder.header(name, value);
        }
    }
    builder
        .body(Body::from(response.body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn ws_handler(
    State(robot): State<Arc<PanelsRobot>>,
    ws: WebSocketUpgrade,
) -> AxumResponse {
    if !robot.ws_enabled() {
        return (StatusCode::NOT_FOUND, "WebSocket disabled").into_response();
    }
    ws.on_upgrade(move |socket| handle_socket(robot, socket))
}

async fn handle_socket(robot: Arc<PanelsRobot>, socket: WebSocket) {
    let (tx, mut rx) = mpsc::unbounded_channel::<WsOut>();
    let tx_send = tx.clone();
    let sender: WsSender = Arc::new(move |text: String| {
        let _ = tx_send.send(WsOut::Text(text));
    });
    let tx_close = tx.clone();
    let closer: WsCloser = Arc::new(move |code: u16, reason: String| {
        let _ = tx_close.send(WsOut::Close(code, reason));
    });
    let session_id = robot.attach_ws(sender, closer);
    let (mut sink, mut stream) = socket.split();

    let mut send_task = tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            match message {
                WsOut::Text(text) => {
                    if sink.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                WsOut::Close(code, reason) => {
                    let frame = CloseFrame {
                        code,
                        reason: reason.into(),
                    };
                    let _ = sink.send(Message::Close(Some(frame))).await;
                    break;
                }
            }
        }
    });

    let robot_recv = robot.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(message)) = stream.next().await {
            match message {
                Message::Text(text) => {
                    robot_recv.process_ws_text(session_id, text.as_str());
                }
                Message::Binary(bytes) => {
                    if let Ok(text) = std::str::from_utf8(&bytes) {
                        robot_recv.process_ws_text(session_id, text);
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        robot_recv.detach_ws(session_id);
    });

    tokio::select! {
        _ = &mut send_task => {
            recv_task.abort();
            robot.detach_ws(session_id);
        }
        _ = &mut recv_task => {
            send_task.abort();
            robot.detach_ws(session_id);
        }
    }
}

pub struct ServerHandle {
    pub addr: SocketAddr,
    pub robot: Arc<PanelsRobot>,
    shutdown: Option<oneshot::Sender<()>>,
    join: JoinHandle<()>,
}

impl ServerHandle {
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        let _ = (&mut self.join).await;
    }
}

pub async fn bind(robot: Arc<PanelsRobot>, addr: SocketAddr) -> std::io::Result<ServerHandle> {
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    let app = router(robot.clone());
    let (tx, rx) = oneshot::channel::<()>();
    let join = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });
    Ok(ServerHandle {
        addr: local_addr,
        robot,
        shutdown: Some(tx),
        join,
    })
}

pub async fn serve(robot: Arc<PanelsRobot>, addr: SocketAddr) -> std::io::Result<()> {
    let handle = bind(robot, addr).await?;
    let _ = handle.join.await;
    Ok(())
}
