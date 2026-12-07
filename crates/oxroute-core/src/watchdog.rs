//! Prompts Focus to look at a session that has run long or gone quiet. It reads
//! only what the daemon already records (turn starts and timeline times), so it
//! cannot tell a stuck session from a slow one and says so in every message.
//! Work waiting in the background after a turn has ended leaves nothing here to see.
use std::sync::Arc;
use anyhow::Result;
use crate::{Hub, model::{AgentStatus, TaskStatus}};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Condition { LongTurn, Quiet }

impl Condition {
    fn key(self) -> &'static str { match self { Condition::LongTurn => "turn", Condition::Quiet => "quiet" } }
    fn label(self) -> &'static str { match self { Condition::LongTurn => "one turn has been running", Condition::Quiet => "nothing new on the timeline for" } }
}

/// The point a condition is measured from, and how long it had lasted when last reported.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Reported { pub from: f64, pub elapsed: f64 }

/// What the daemon knows about one running turn.
pub struct Running { pub turn_started: f64, pub last_entry: f64 }

/// Conditions to report now. A condition stays quiet once reported until its
/// session moves on (a new turn or timeline entry) or it has lasted twice as long.
pub fn due(at: f64, turn_limit: f64, quiet_limit: f64, run: &Running, reported: impl Fn(Condition) -> Option<Reported>) -> Vec<(Condition, f64, f64)> {
    let mut out = vec![];
    let mut check = |condition, from: f64, limit: f64| {
        let elapsed = at - from;
        let repeat = reported(condition).is_some_and(|r| r.from == from && elapsed < 2.0 * r.elapsed);
        if from > 0.0 && elapsed > limit && !repeat { out.push((condition, from, elapsed)); }
    };
    check(Condition::LongTurn, run.turn_started, turn_limit);
    check(Condition::Quiet, run.last_entry, quiet_limit);
    out
}

fn minutes(seconds: f64) -> String { format!("{} minutes", (seconds / 60.0).round()) }

impl Hub {
    /// Run from the periodic sweep. Focus and sessions a person stopped are exempt.
    pub async fn sweep_watchdog(self: &Arc<Self>, at: f64) -> Result<()> {
        let Some(focus) = self.focus_agent_id()? else { return Ok(()) };
        let tasks = self.store.tasks()?;
        for (id, turn_started) in self.store.turn_starts()? {
            let Some(agent) = self.store.agent(&id)? else { continue };
            if id == focus || self.store.agent_archived(&id)? || agent.status == AgentStatus::Complete || agent.stall_reason.as_deref() == Some("stopped") { continue; }
            let last = self.store.timeline(&id, 1)?.pop();
            let run = Running { turn_started, last_entry: last.as_ref().map_or(0.0, |entry| entry.at) };
            let key = |c: Condition| format!("watchdog:{id}:{}", c.key());
            let reported = |c| self.store.get(&key(c)).ok().flatten().and_then(|v| { let (from, elapsed) = v.split_once(',')?; Some(Reported { from: from.parse().ok()?, elapsed: elapsed.parse().ok()? }) });
            let tripped = due(at, self.config.watchdog_turn_timeout, self.config.watchdog_quiet_timeout, &run, reported);
            if tripped.is_empty() { continue; }
            let owned = tasks.iter().filter(|t| t.agent_id == id && t.status == TaskStatus::Incomplete).map(|t| t.id.as_str()).collect::<Vec<_>>();
            let what = last.map_or("none".into(), |entry| format!("{}, {} ago: {}", entry.kind.as_str(), minutes(at - entry.at), entry.text.chars().take(80).collect::<String>().replace('\n', " ")));
            let lines = tripped.iter().map(|(c, _, elapsed)| format!("- {} {}", c.label(), minutes(*elapsed))).collect::<Vec<_>>().join("\n");
            let text = format!("Session check-in prompt for \"{}\" ({id}):\n{lines}\nLast timeline entry: {what}.\nOwning task: {}.\nThis is a prompt to look at the session, not a verdict that it is stuck. The watchdog sees turn start times and timeline entries only, not background waits.",
                agent.name, if owned.is_empty() { "none".into() } else { owned.join(", ") });
            self.send_focus_message(&id, &focus, &text, &uuid::Uuid::new_v4().to_string(), false, None).await?;
            for (c, from, elapsed) in tripped { self.store.set(&key(c), &format!("{from},{elapsed}"))?; }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    // Turn limit 30, quiet limit 20 (minutes, as seconds / 60 for readability).
    const T: f64 = 30.0 * 60.0;
    const Q: f64 = 20.0 * 60.0;
    // Isolates the quiet condition: the turn limit is never reached.
    const NO_TURN_LIMIT: f64 = 1.0e12;
    fn run(started: f64, last: f64) -> Running { Running { turn_started: started, last_entry: last } }
    fn kinds(due: &[(Condition, f64, f64)]) -> Vec<Condition> { due.iter().map(|d| d.0).collect() }

    #[test]
    fn long_turns_and_quiet_turns_trip_independently() {
        for (started, last, at, expected) in [
            (1000.0, 1000.0 + 25.0 * 60.0, 1000.0 + 31.0 * 60.0, vec![Condition::LongTurn]),
            (1000.0, 1000.0 + 5.0 * 60.0, 1000.0 + 31.0 * 60.0, vec![Condition::LongTurn, Condition::Quiet]),
            (50_000.0, 50_000.0, 50_000.0 + 21.0 * 60.0, vec![Condition::Quiet]),
            (50_000.0, 50_000.0, 50_000.0 + 10.0 * 60.0, vec![]),
        ] {
            assert_eq!(kinds(&due(at, T, Q, &run(started, last), |_| None)), expected);
        }
    }

    #[test]
    fn a_reported_condition_repeats_only_after_progress_or_doubling() {
        let prior = RefCell::new(None);
        let r = run(1000.0, 1000.0);
        let first = due(1000.0 + Q + 1.0, NO_TURN_LIMIT, Q, &r, |_| *prior.borrow());
        assert_eq!(kinds(&first), vec![Condition::Quiet]);
        *prior.borrow_mut() = Some(Reported { from: first[0].1, elapsed: first[0].2 });
        let report = |at: f64, r: &Running| due(at, NO_TURN_LIMIT, Q, r, |c| if c == Condition::Quiet { *prior.borrow() } else { None });
        assert!(report(1000.0 + Q * 1.5, &r).is_empty(), "same stall, not doubled");
        assert_eq!(kinds(&report(1000.0 + Q * 2.5, &r)), vec![Condition::Quiet], "elapsed doubled");
        // New timeline entry restarts the clock, so the old report no longer suppresses.
        let moved = run(1000.0, 1000.0 + Q * 1.2);
        assert!(report(1000.0 + Q * 1.2 + 60.0, &moved).is_empty(), "progress resets elapsed below the limit");
        assert_eq!(kinds(&report(1000.0 + Q * 1.2 + Q + 1.0, &moved)), vec![Condition::Quiet], "quiet again after progress");
    }

    #[test]
    fn an_unrecorded_start_or_empty_timeline_is_not_reported() {
        assert!(due(1.0e6, T, Q, &run(0.0, 0.0), |_| None).is_empty());
    }
}
