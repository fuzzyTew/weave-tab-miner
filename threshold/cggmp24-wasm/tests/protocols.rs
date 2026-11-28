//! Runs every protocol for three parties in one process, routing each party's messages to the
//! others as a transport would: primes, auxiliary info, 2-of-3 key generation, completing the
//! shares, then two of the three signing a digest; the signature must verify under the
//! shared key. Optionally writes the complete shares to WEAVE_THRESHOLD_FIXTURE (a JSON file)
//! for JavaScript tests, which then only need to sign. Run: cargo test --release -- --nocapture

use cggmp24::generic_ec::{NonZero, Point, Scalar};
use cggmp24::signing::PrehashedDataToSign;
use cggmp24::supported_curves::Secp256k1;
use serde_json::Value;
use std::time::Instant;
use weave_threshold_cggmp24::{complete_key_share, generate_primes, shared_public_key, Session};

/// Steps every session until all have output, delivering each sent message: party indices
/// are positions in `sessions`, and `members[k]` is session k's index in the protocol.
fn run_all(mut sessions: Vec<Session>) -> Vec<Value> {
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

#[test]
fn three_parties_keygen_then_two_sign() {
    let started = Instant::now();
    let primes: Vec<String> = (0..3).map(|_| generate_primes()).collect();
    println!("primes for 3 parties: {:?}", started.elapsed());

    let aux = run_all((0..3).map(|i| Session::aux_info(b"weave aux test", i, 3, &primes[i as usize]).unwrap()).collect());
    println!("auxiliary info: {:?}", started.elapsed());
    let incomplete = run_all((0..3).map(|i| Session::keygen(b"weave keygen test", i, 3, 2)).collect());
    println!("key generation: {:?}", started.elapsed());

    let shares: Vec<String> = (0..3).map(|i| complete_key_share(&incomplete[i].to_string(), &aux[i].to_string()).unwrap()).collect();
    let public_keys: Vec<String> = shares.iter().map(|share| shared_public_key(share).unwrap()).collect();
    assert!(public_keys.iter().all(|key| *key == public_keys[0]), "every party sees one shared key");
    assert_eq!(public_keys[0].len(), 66, "33 bytes compressed");

    // Parties 0 and 2 sign; within signing they are signers 0 and 1.
    let digest = [7u8; 32];
    let signers = [0u16, 2u16];
    let signatures = run_all(vec![
        Session::sign(b"weave sign test", 0, &signers, &shares[0], &digest).unwrap(),
        Session::sign(b"weave sign test", 1, &signers, &shares[2], &digest).unwrap(),
    ]);
    println!("signing: {:?}", started.elapsed());
    assert_eq!(signatures[0], signatures[1], "both signers output the same signature");

    let scalar = |text: &Value| Scalar::<Secp256k1>::from_be_bytes(&hex::decode(text.as_str().unwrap()).unwrap()).unwrap();
    let signature = cggmp24::Signature::<Secp256k1> {
        r: NonZero::from_scalar(scalar(&signatures[0]["r"])).unwrap(),
        s: NonZero::from_scalar(scalar(&signatures[0]["s"])).unwrap(),
    };
    let public_key = Point::<Secp256k1>::from_bytes(hex::decode(&public_keys[0]).unwrap()).unwrap();
    let message = PrehashedDataToSign::from_scalar(Scalar::<Secp256k1>::from_be_bytes_mod_order(digest));
    signature.verify(&public_key, &message).expect("the signature verifies under the shared key");

    if let Ok(path) = std::env::var("WEAVE_THRESHOLD_FIXTURE") {
        let fixture = serde_json::json!({ "publicKey": public_keys[0], "threshold": 2, "shares": shares });
        std::fs::write(&path, fixture.to_string()).unwrap();
        println!("wrote the three complete shares to {path}");
    }
}
