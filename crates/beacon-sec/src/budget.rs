//! Hierarchical run budgets (task -> intent/worker) with wrap-up reserves
//! (ported from Go `agent/budget.go`).

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

pub const UNLIMITED: i64 = i64::MAX;
pub const BUDGET_MARGIN_PERCENT: i64 = 5;
pub const BUDGET_MARGIN_MIN_TOKENS: i64 = 20_000;
pub const BUDGET_MARGIN_MIN_TURNS: i64 = 2;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Budget {
    pub tokens: i64,
    pub turns: i64,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Spend {
    pub tokens: i64,
    pub turns: i64,
}

impl Budget {
    /// Values <= 0 mean unlimited.
    pub fn new(tokens: i64, turns: i64) -> Self {
        Self {
            tokens: if tokens <= 0 { UNLIMITED } else { tokens },
            turns: if turns <= 0 { UNLIMITED } else { turns },
        }
    }

    pub fn remaining(&self, spent: Spend) -> Self {
        Self {
            tokens: if self.tokens == UNLIMITED {
                UNLIMITED
            } else {
                (self.tokens - spent.tokens).max(0)
            },
            turns: if self.turns == UNLIMITED {
                UNLIMITED
            } else {
                (self.turns - spent.turns).max(0)
            },
        }
    }

    pub fn wrapup_margin(&self) -> Self {
        let margin = |cap: i64, floor: i64| -> i64 {
            if cap == UNLIMITED {
                0
            } else {
                (cap * BUDGET_MARGIN_PERCENT / 100).max(floor)
            }
        };
        Self {
            tokens: margin(self.tokens, BUDGET_MARGIN_MIN_TOKENS),
            turns: margin(self.turns, BUDGET_MARGIN_MIN_TURNS),
        }
    }

    pub fn effective_child(&self, parent_remaining: Self) -> Self {
        Self {
            tokens: self.tokens.min(parent_remaining.tokens),
            turns: self.turns.min(parent_remaining.turns),
        }
    }
}

pub struct BudgetLedger {
    task: Budget,
    intent: Budget,
    spent: Mutex<Spend>,
}

impl BudgetLedger {
    pub fn new(task: Budget, intent: Budget) -> Self {
        Self {
            task,
            intent,
            spent: Mutex::new(Spend::default()),
        }
    }

    pub fn record_turn(&self, tokens: i64) {
        let mut s = self.spent.lock();
        s.tokens += tokens.max(0);
        s.turns += 1;
    }

    pub fn spent(&self) -> Spend {
        *self.spent.lock()
    }

    pub fn can_dispatch_worker(&self) -> bool {
        let s = *self.spent.lock();
        let rem = self.task.remaining(s);
        let reserve = self.task.wrapup_margin();
        let tokens_ok = rem.tokens == UNLIMITED || rem.tokens > reserve.tokens;
        let turns_ok = rem.turns == UNLIMITED || rem.turns > reserve.turns;
        tokens_ok && turns_ok
    }

    pub fn next_worker_budget(&self) -> Budget {
        let rem = self.task.remaining(*self.spent.lock());
        self.intent.effective_child(rem)
    }
}
