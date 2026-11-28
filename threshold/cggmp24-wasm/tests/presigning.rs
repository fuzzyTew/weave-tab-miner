//! Presigning with the fixture's 2-of-3 shares (test/fixtures/threshold-shares.json): four
//! sets of signers presign, then sign a message in one round from their partial signatures;
//! the signature verifies under the shared key, and a tampered partial is caught and its signer
//! named. Optionally writes the presignatures to WEAVE_PRESIGNATURE_FIXTURE, so JavaScript
//! tests can sign in milliseconds. Run: cargo test --release --test presigning -- --nocapture

mod common;

use cggmp24::generic_ec::{NonZero, Point, Scalar};
use cggmp24::signing::DataToSign;
use cggmp24::supported_curves::Secp256k1;
use common::run_all;
use serde_json::{json, Value};
use sha2::Sha256;
use std::time::Instant;
use weave_threshold_cggmp24::{combine_partial_signatures, issue_partial_signature, Session};

fn verifies(signature: &Value, public_key_hex: &str, message: &[u8]) -> bool {
    let scalar = |text: &Value| Scalar::<Secp256k1>::from_be_bytes(&hex::decode(text.as_str().unwrap()).unwrap()).unwrap();
    let signature = cggmp24::Signature::<Secp256k1> {
        r: NonZero::from_scalar(scalar(&signature["r"])).unwrap(),
        s: NonZero::from_scalar(scalar(&signature["s"])).unwrap(),
    };
    let public_key = Point::<Secp256k1>::from_bytes(hex::decode(public_key_hex).unwrap()).unwrap();
    signature.verify(&public_key, &DataToSign::digest::<Sha256>(message)).is_ok()
}

#[test]
fn presign_then_sign_in_one_round() {
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string("../../test/fixtures/threshold-shares.json").unwrap()).unwrap();
    let shares: Vec<String> = fixture["shares"].as_array().unwrap().iter().map(|share| share.as_str().unwrap().to_string()).collect();
    let public_key = fixture["publicKey"].as_str().unwrap();
    let mut stored = Vec::new();

    // Parties 0 and 1 twice: one presignature for a block, another for a transaction.
    for (set, signers) in [[0u16, 1u16], [1u16, 2u16], [0u16, 2u16], [0u16, 1u16]].into_iter().enumerate() {
        let started = Instant::now();
        let id = format!("weave presign test {set}: {}-{}", signers[0], signers[1]);
        let presignatures = run_all(signers.iter().enumerate()
            .map(|(position, &party)| Session::presign(id.as_bytes(), position as u16, &signers, &shares[party as usize]).unwrap())
            .collect());
        println!("presigning by {signers:?}: {:?}", started.elapsed());
        assert_eq!(presignatures[0]["public"], presignatures[1]["public"], "both signers hold the same public data");

        // The online round: each signer's partial on the whole message, then combining.
        let started = Instant::now();
        let message = format!("a message for signers {signers:?}");
        let partials: Vec<Value> = presignatures.iter()
            .map(|presignature| serde_json::from_str(&issue_partial_signature(&presignature.to_string(), message.as_bytes()).unwrap()).unwrap())
            .collect();
        let signature: Value = serde_json::from_str(&combine_partial_signatures(&presignatures[0].to_string(), &json!(partials).to_string(), message.as_bytes()).unwrap()).unwrap();
        println!("one-round signing: {:?}", started.elapsed());
        assert!(verifies(&signature, public_key, message.as_bytes()), "the combined signature verifies under the shared key");

        // A partial made for another message, standing in for a cheat, is caught and named.
        let mut tampered = partials.clone();
        tampered[1] = serde_json::from_str(&issue_partial_signature(&presignatures[1].to_string(), b"something else").unwrap()).unwrap();
        let caught = combine_partial_signatures(&presignatures[0].to_string(), &json!(tampered).to_string(), message.as_bytes()).unwrap_err();
        assert!(caught.contains("signer position 1"), "names the cheating signer: {caught}");

        // Fresh ones for the fixture: these above have signed, so must not sign again.
        if std::env::var("WEAVE_PRESIGNATURE_FIXTURE").is_ok() {
            let id = format!("weave presign fixture {set}: {}-{}", signers[0], signers[1]);
            let fresh = run_all(signers.iter().enumerate()
                .map(|(position, &party)| Session::presign(id.as_bytes(), position as u16, &signers, &shares[party as usize]).unwrap())
                .collect());
            stored.push(json!({ "signers": signers, "presignatures": fresh }));
        }
    }

    if let Ok(path) = std::env::var("WEAVE_PRESIGNATURE_FIXTURE") {
        let note = "TEST ONLY, for the public test key in threshold-shares.json. A presignature must sign one message only; \
                    the JavaScript tests reuse each one on the same fixed \
                    message every run (a localnet block), which reveals nothing new. Never copy this pattern for a real key.";
        std::fs::write(&path, json!({ "note": note, "sets": stored }).to_string()).unwrap();
        println!("wrote the presignatures to {path}");
    }
}
