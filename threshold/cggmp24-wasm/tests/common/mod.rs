//! Shared by the protocol tests: running several parties' sessions in one process.

use serde_json::Value;
use weave_threshold_cggmp24::Session;

/// Steps every session until all have output, delivering each sent message: party indices
/// are positions in `sessions`, and `members[k]` is session k's index in the protocol.
pub fn run_all(mut sessions: Vec<Session>) -> Vec<Value> {
    let count = sessions.len();
    let mut outputs: Vec<Option<Value>> = vec![None; count];
    let mut inboxes: Vec<Vec<(u16, String)>> = vec![Vec::new(); count];
    loop {
        let mut progressed = false;
        for party in 0..count {
            if outputs[party].is_some() {
                continue;
            }
            loop {
                let step: Value = serde_json::from_str(&sessions[party].proceed()).unwrap();
                if let Some(send) = step.get("send") {
                    let payload = send["payload"].to_string();
                    for other in 0..count {
                        let wanted = match send["to"].as_u64() {
                            None => other != party,
                            Some(to) => to as usize == other,
                        };
                        if wanted {
                            inboxes[other].push((party as u16, payload.clone()));
                        }
                    }
                    progressed = true;
                } else if step.get("wait").is_some() {
                    match inboxes[party].pop() {
                        Some((from, payload)) => {
                            sessions[party].receive(from, &payload).unwrap();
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
            return outputs.into_iter().map(Option::unwrap).collect();
        }
        assert!(progressed, "no party could make progress");
    }
}
