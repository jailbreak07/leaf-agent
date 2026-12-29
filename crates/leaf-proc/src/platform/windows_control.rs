//! Windows shutdown decisions, also exercised on non-Windows test hosts.
use std::time::Duration;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum StopAction {
    SendBreak,
    Wait(u32),
    Terminate,
}

pub(super) fn stop_action(
    owner_crashed: bool,
    grace_ms: u64,
    since_break: Option<Duration>,
) -> StopAction {
    if owner_crashed {
        return StopAction::Terminate;
    }
    let Some(elapsed) = since_break else {
        return StopAction::SendBreak;
    };
    // Bound each owner liveness poll, never the total grace period. Subtracting
    // elapsed time also avoids overflowing Instant for large CLI values.
    let remaining = grace_ms.saturating_sub(elapsed.as_millis() as u64);
    if remaining == 0 {
        StopAction::Terminate
    } else {
        StopAction::Wait(remaining.min(25) as u32)
    }
}

#[cfg(test)]
mod tests {
    use super::{stop_action, StopAction::*};
    use std::time::Duration;

    #[test]
    fn stop_sends_one_break_and_allows_the_full_grace_period() {
        assert_eq!(stop_action(false, 1500, None), SendBreak);
        let after = |ms| stop_action(false, 1500, Some(Duration::from_millis(ms)));
        assert_eq!(after(0), Wait(25));
        assert_eq!(after(251), Wait(25));
        assert_eq!(after(1499), Wait(1));
        assert_eq!(after(1500), Terminate);
        assert_eq!(after(2000), Terminate);
    }

    #[test]
    fn zero_grace_never_waits_and_crash_preempts_even_an_ongoing_stop() {
        assert_eq!(stop_action(false, 0, None), SendBreak);
        assert_eq!(stop_action(false, 0, Some(Duration::ZERO)), Terminate);
        assert_eq!(stop_action(true, u64::MAX, None), Terminate);
        assert_eq!(stop_action(true, u64::MAX, Some(Duration::ZERO)), Terminate);
    }
}
