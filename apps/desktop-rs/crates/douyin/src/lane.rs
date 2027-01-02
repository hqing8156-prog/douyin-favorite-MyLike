//! `request-lane.ts`: one page-SDK request at a time; interactive work runs
//! before background collection pages.

use crate::page_request::Operation;
use mylike_core::AppError;
use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use tokio::sync::{oneshot, Notify};

type BoxFuture = Pin<Box<dyn Future<Output = ()> + Send + 'static>>;

struct Job {
    priority: u8,
    start: BoxFuture,
}

struct LaneState {
    active: bool,
    queue: Vec<Job>,
    waiters: Vec<oneshot::Sender<()>>,
}

#[derive(Clone)]
pub struct RequestLane {
    state: Arc<Mutex<LaneState>>,
    notify: Arc<Notify>,
}

impl Default for RequestLane {
    fn default() -> Self {
        Self::new()
    }
}

impl RequestLane {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(LaneState {
                active: false,
                queue: Vec::new(),
                waiters: Vec::new(),
            })),
            notify: Arc::new(Notify::new()),
        }
    }
    pub fn pending(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.active || !state.queue.is_empty()
    }
    pub async fn idle(&self) {
        loop {
            let notify = {
                let mut state = self.state.lock().unwrap();
                if !state.active && state.queue.is_empty() {
                    return;
                }
                let (tx, rx) = oneshot::channel();
                state.waiters.push(tx);
                rx
            };
            let _ = notify.await;
        }
    }
    pub fn run<T, F>(
        &self,
        background: bool,
        action: F,
    ) -> Pin<Box<dyn Future<Output = Result<T, AppError>> + Send + 'static>>
    where
        T: Send + 'static,
        F: Future<Output = Result<T, AppError>> + Send + 'static,
    {
        let state = self.state.clone();
        let notify = self.notify.clone();
        Box::pin(async move {
            let rx = {
                let mut guard = state.lock().unwrap();
                if guard.queue.len() >= 8 {
                    return Err(AppError::new("BUSY", "等待中的请求较多，请稍后重试。"));
                }
                let (tx, rx) = oneshot::channel::<Result<T, AppError>>();
                let job_state = state.clone();
                let job_notify = notify.clone();
                guard.queue.push(Job {
                    priority: if background { 1 } else { 0 },
                    start: Box::pin(async move {
                        let result = action.await;
                        let _ = tx.send(result);
                        let mut inner = job_state.lock().unwrap();
                        inner.active = false;
                        drain_locked(&job_state, &job_notify, &mut inner);
                    }),
                });
                drain_locked(&state, &notify, &mut guard);
                rx
            };
            match rx.await {
                Ok(result) => result,
                Err(_) => Err(AppError::new("BUSY", "等待中的请求较多，请稍后重试。")),
            }
        })
    }
}

fn drain_locked(state: &Arc<Mutex<LaneState>>, notify: &Arc<Notify>, guard: &mut LaneState) {
    if guard.active {
        return;
    }
    if guard.queue.is_empty() {
        for waiter in guard.waiters.drain(..) {
            let _ = waiter.send(());
        }
        return;
    }
    // Stable priority ordering: interactive (0) before background (1).
    let mut best = 0usize;
    for (index, job) in guard.queue.iter().enumerate() {
        if job.priority < guard.queue[best].priority {
            best = index;
        }
    }
    let job = guard.queue.remove(best);
    guard.active = true;
    let _ = state;
    let _ = notify;
    tokio::spawn(job.start);
}

#[allow(dead_code)]
fn _keep_used() {
    let _ = VecDeque::<u8>::new();
    let _ = Operation::Detail;
}
