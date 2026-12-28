use crate::ClientError;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct BatchRequestInput {
    pub path: String,
    pub method: Option<String>,
    pub body: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct WireBatchRequest {
    pub id: String,
    pub method: String,
    pub path: String,
    pub body: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct BatchResponse {
    pub id: Option<String>,
    pub status: i64,
    pub body: Value,
    pub error: Option<String>,
}

type Waiter = Arc<(Mutex<Option<Result<Value, ClientError>>>, Condvar)>;

struct PendingEntry {
    key: String,
    request: WireBatchRequest,
    waiters: Vec<Waiter>,
}

struct State {
    pending: Vec<PendingEntry>,
    inflight: HashMap<String, Vec<Waiter>>,
    timer_running: bool,
    next_id: u64,
    batch_calls: u64,
    subrequest_count: u64,
}

type SendFn = Arc<dyn Fn(Vec<WireBatchRequest>) -> Result<Vec<BatchResponse>, ClientError> + Send + Sync>;

/// Coalesces requests within a frame window and deduplicates identical keys
/// (including requests that are already in flight).
pub struct RequestBatcher {
    state: Arc<Mutex<State>>,
    send: SendFn,
    window_ms: u64,
    max_batch: usize,
}

pub fn request_key(method: &str, path: &str, body: Option<&Value>) -> String {
    fn canonical(value: &Value) -> String {
        match value {
            Value::Null => "null".into(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => n.to_string(),
            Value::String(s) => serde_json::to_string(s).unwrap_or_default(),
            Value::Array(items) => format!(
                "[{}]",
                items.iter().map(canonical).collect::<Vec<_>>().join(",")
            ),
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                format!(
                    "{{{}}}",
                    keys.iter()
                        .map(|key| format!(
                            "{}:{}",
                            serde_json::to_string(key).unwrap_or_default(),
                            canonical(&map[*key])
                        ))
                        .collect::<Vec<_>>()
                        .join(",")
                )
            }
        }
    }
    let body_text = match body {
        None => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(value) => canonical(value),
    };
    format!("{} {} {}", method.to_uppercase(), path, body_text)
}

impl RequestBatcher {
    pub fn new<F>(send: F, window_ms: u64, max_batch: usize) -> Self
    where
        F: Fn(Vec<WireBatchRequest>) -> Result<Vec<BatchResponse>, ClientError> + Send + Sync + 'static,
    {
        Self {
            state: Arc::new(Mutex::new(State {
                pending: Vec::new(),
                inflight: HashMap::new(),
                timer_running: false,
                next_id: 1,
                batch_calls: 0,
                subrequest_count: 0,
            })),
            send: Arc::new(send),
            window_ms,
            max_batch,
        }
    }

    pub fn batch_calls(&self) -> u64 {
        self.state.lock().unwrap().batch_calls
    }

    pub fn subrequest_count(&self) -> u64 {
        self.state.lock().unwrap().subrequest_count
    }

    pub fn pending_count(&self) -> usize {
        self.state.lock().unwrap().pending.len()
    }

    pub fn enqueue(&self, input: BatchRequestInput) -> Result<Value, ClientError> {
        let method = input.method.unwrap_or_else(|| "GET".into()).to_uppercase();
        let key = request_key(&method, &input.path, input.body.as_ref());
        let waiter: Waiter = Arc::new((Mutex::new(None), Condvar::new()));
        let should_flush_immediately;
        {
            let mut state = self.state.lock().unwrap();
            if let Some(waiters) = state.inflight.get_mut(&key) {
                waiters.push(waiter.clone());
                should_flush_immediately = false;
            } else if let Some(entry) = state.pending.iter_mut().find(|entry| entry.key == key) {
                entry.waiters.push(waiter.clone());
                should_flush_immediately = false;
            } else {
                let id = format!("b{}", state.next_id);
                state.next_id += 1;
                state.pending.push(PendingEntry {
                    key,
                    request: WireBatchRequest {
                        id,
                        method,
                        path: input.path,
                        body: input.body,
                    },
                    waiters: vec![waiter.clone()],
                });
                should_flush_immediately = state.pending.len() >= self.max_batch;
                if should_flush_immediately {
                    self.schedule_flush(&mut state, 0);
                } else if !state.timer_running {
                    self.schedule_flush(&mut state, self.window_ms);
                }
            }
        }
        if should_flush_immediately {
            // The timer with 0ms will run shortly; no extra action needed.
        }
        let (lock, condvar) = &*waiter;
        let mut result = lock.lock().unwrap();
        while result.is_none() {
            result = condvar.wait(result).unwrap();
        }
        result.take().unwrap()
    }

    fn schedule_flush(&self, state: &mut State, delay_ms: u64) {
        if delay_ms > 0 {
            state.timer_running = true;
        }
        let state_arc = self.state.clone();
        let send = self.send.clone();
        thread::spawn(move || {
            if delay_ms > 0 {
                thread::sleep(Duration::from_millis(delay_ms));
            }
            self::flush(&state_arc, &send);
        });
    }
}

fn flush(state: &Arc<Mutex<State>>, send: &SendFn) {
    let batch: Vec<PendingEntry>;
    {
        let mut guard = state.lock().unwrap();
        guard.timer_running = false;
        if guard.pending.is_empty() {
            return;
        }
        batch = std::mem::take(&mut guard.pending);
        for entry in &batch {
            guard
                .inflight
                .insert(entry.key.clone(), entry.waiters.clone());
        }
        guard.batch_calls += 1;
        guard.subrequest_count += batch.len() as u64;
    }
    let requests: Vec<WireBatchRequest> = batch.iter().map(|entry| entry.request.clone()).collect();
    let outcome = send(requests);
    let mut guard = state.lock().unwrap();
    match outcome {
        Err(error) => {
            for entry in &batch {
                guard.inflight.remove(&entry.key);
                resolve_waiters(&entry.waiters, Err(error.clone()));
            }
        }
        Ok(responses) => {
            let mut by_id: HashMap<String, BatchResponse> = HashMap::new();
            let positional = responses.len() == batch.len();
            for (index, response) in responses.into_iter().enumerate() {
                if let Some(id) = response.id.clone() {
                    by_id.insert(id, response);
                } else if positional {
                    by_id.insert(batch[index].request.id.clone(), response);
                }
            }
            for entry in &batch {
                guard.inflight.remove(&entry.key);
                let response = by_id.get(&entry.request.id).cloned();
                let result = match response {
                    None => Err(ClientError::Batch {
                        status: 502,
                        message: format!("No batch response for {}", entry.request.path),
                        body: None,
                    }),
                    Some(response) if !(100..=599).contains(&response.status) => {
                        Err(ClientError::Batch {
                            status: 502,
                            message: "Invalid batch response".into(),
                            body: Some(response.body),
                        })
                    }
                    Some(response) if response.error.is_some() || response.status >= 400 => {
                        Err(ClientError::Batch {
                            status: response.status as u16,
                            message: response
                                .error
                                .clone()
                                .unwrap_or_else(|| format!("Request failed with status {}", response.status)),
                            body: Some(response.body),
                        })
                    }
                    Some(response) => Ok(response.body),
                };
                resolve_waiters(&entry.waiters, result);
            }
        }
    }
    // If new pending entries arrived while we were sending, schedule their flush.
    if !guard.pending.is_empty() && !guard.timer_running {
        guard.timer_running = true;
        let state_arc = state.clone();
        let send = send.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(16));
            self::flush(&state_arc, &send);
        });
    }
}

fn resolve_waiters(waiters: &[Waiter], result: Result<Value, ClientError>) {
    for waiter in waiters {
        let (lock, condvar) = &**waiter;
        if let Ok(mut slot) = lock.lock() {
            *slot = Some(result.clone());
            condvar.notify_one();
        }
    }
}
