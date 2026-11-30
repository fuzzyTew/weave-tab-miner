//! Shared by the protocol tests: running several parties' sessions in one process.

use serde_json::Value;
use std::time::{Duration, Instant};
use weave_threshold_cggmp24::Session;

/// What each party spent in a run: its computing time, and the bytes it sent.
#[allow(dead_code)] // only the scaling bench reads these
pub struct PartyCost {
    pub time: Duration,
    pub bytes_sent: usize,
}

/// Steps every session until all have output, delivering each sent message: party indices
/// are positions in `sessions`, and `members[k]` is session k's index in the protocol.
#[allow(dead_code)] // the scaling bench uses run_all_measured only
pub fn run_all(sessions: Vec<Session>) -> Vec<Value> {
    run_all_measured(sessions).0
}

/// As run_all, also answering each party's cost: time inside its own proceed and receive
/// calls (one thread, so the parties' work does not overlap), and bytes of payload sent
/// (a broadcast counted once per receiver).
pub fn run_all_measured(mut sessions: Vec<Session>) -> (Vec<Value>, Vec<PartyCost>) {
    let count = sessions.len();
    let mut costs: Vec<PartyCost> = (0..count).map(|_| PartyCost { time: Duration::ZERO, bytes_sent: 0 }).collect();
    let mut outputs: Vec<Option<Value>> = vec![None; count];
    let mut inboxes: Vec<Vec<(u16, String)>> = vec![Vec::new(); count];
    loop {
        let mut progressed = false;
        for party in 0..count {
            if outputs[party].is_some() {
                continue;
            }
            loop {
                let started = Instant::now();
                let step: Value = serde_json::from_str(&sessions[party].proceed()).unwrap();
                costs[party].time += started.elapsed();
                if let Some(send) = step.get("send") {
                    let payload = send["payload"].to_string();
                    for other in 0..count {
                        let wanted = match send["to"].as_u64() {
                            None => other != party,
                            Some(to) => to as usize == other,
                        };
                        if wanted {
                            costs[party].bytes_sent += payload.len();
                            inboxes[other].push((party as u16, payload.clone()));
                        }
                    }
                    progressed = true;
                } else if step.get("yield").is_some() {
                    progressed = true; // a pause inside a long computation: go straight on
                } else if step.get("wait").is_some() {
                    match inboxes[party].pop() {
                        Some((from, payload)) => {
                            let started = Instant::now();
                            sessions[party].receive(from, &payload).unwrap();
                            costs[party].time += started.elapsed();
                            progressed = true;
                        }
                        None => break,
                    }
                } else if let Some(output) = step.get("output") {
                    outputs[party] = Some(output.clone());
                    progressed = true;
                    break;
                } else {
                    panic!("party {party} failed: {step}");
                }
            }
        }
        if outputs.iter().all(Option::is_some) {
            return (outputs.into_iter().map(Option::unwrap).collect(), costs);
        }
        assert!(progressed, "no party could make progress");
    }
}
