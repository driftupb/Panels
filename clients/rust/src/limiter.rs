use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};

struct State {
    limit: usize,
    active: usize,
    peak: usize,
    waiters: VecDeque<Arc<(Mutex<bool>, Condvar)>>,
}

/// FIFO concurrency limiter honoring `limits.maxConcurrentRequests`.
pub struct ConcurrencyLimiter {
    state: Mutex<State>,
}

impl ConcurrencyLimiter {
    pub fn new(limit: usize) -> Self {
        Self {
            state: Mutex::new(State {
                limit: limit.max(1),
                active: 0,
                peak: 0,
                waiters: VecDeque::new(),
            }),
        }
    }

    pub fn max(&self) -> usize {
        self.state.lock().unwrap().limit
    }

    pub fn peak_count(&self) -> usize {
        self.state.lock().unwrap().peak
    }

    pub fn active_count(&self) -> usize {
        self.state.lock().unwrap().active
    }

    pub fn pending_count(&self) -> usize {
        self.state.lock().unwrap().waiters.len()
    }

    pub fn set_limit(&self, limit: usize) {
        let mut state = self.state.lock().unwrap();
        state.limit = limit.max(1);
        self.wake(&mut state);
    }

    fn wake(&self, state: &mut State) {
        while state.active < state.limit {
            let Some(waiter) = state.waiters.pop_front() else {
                break;
            };
            let (lock, condvar) = &*waiter;
            let mut granted = lock.lock().unwrap();
            state.active += 1;
            state.peak = state.peak.max(state.active);
            *granted = true;
            condvar.notify_one();
        }
    }

    pub fn run<T>(&self, task: impl FnOnce() -> T) -> T {
        let waiter = {
            let mut state = self.state.lock().unwrap();
            if state.active < state.limit && state.waiters.is_empty() {
                state.active += 1;
                state.peak = state.peak.max(state.active);
                None
            } else {
                let waiter = Arc::new((Mutex::new(false), Condvar::new()));
                state.waiters.push_back(waiter.clone());
                Some(waiter)
            }
        };
        if let Some(waiter) = waiter {
            let (lock, condvar) = &*waiter;
            let mut granted = lock.lock().unwrap();
            while !*granted {
                granted = condvar.wait(granted).unwrap();
            }
        }
        let result = task();
        {
            let mut state = self.state.lock().unwrap();
            state.active -= 1;
            self.wake(&mut state);
        }
        result
    }
}
