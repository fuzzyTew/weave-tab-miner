//! cggmp24 threshold ECDSA on secp256k1, as step-by-step sessions whose messages and results
//! are JSON text: the shape src/threshold/protocol-driver.js drives (proceed, receive), so
//! a page can run each party's side over any transport.
//!
//! Each protocol (key generation, auxiliary info, signing) becomes a [`Session`]. `proceed`
//! answers one of `{"send":{"to":<party or null>,"payload":<message>}}`, `{"wait":true}`,
//! `{"output":<result>}` or `{"error":"…"}`; `receive` takes a message another party sent.
//! Plain Rust below; the wasm-bindgen layer at the end only forwards to it, so the same code
//! is tested natively (tests/protocols.rs) and run in browsers.

use cggmp24::key_share::{AuxInfo, IncompleteKeyShare, KeyShare};
use cggmp24::security_level::SecurityLevel128;
use cggmp24::signing::PrehashedDataToSign;
use cggmp24::supported_curves::Secp256k1;
use cggmp24::{ExecutionId, PregeneratedPrimes};
use cggmp24::generic_ec::Scalar;
use cggmp24::round_based::state_machine::{ProceedResult, StateMachine};
use cggmp24::round_based::{Incoming, MessageDestination, MessageType};
use rand_core::OsRng;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};

/// A message as it travels: whether it went to all parties, and the protocol's own message.
#[derive(serde::Serialize, serde::Deserialize)]
struct Envelope<M> {
    broadcast: bool,
    message: M,
}

/// One party's side of any of the protocols, with its types erased behind JSON.
trait ErasedMachine {
    fn proceed(&mut self) -> Value;
    fn receive(&mut self, from: u16, payload: &str) -> Result<(), String>;
}

/// Wraps a round-based state machine; `finish` turns its output into JSON (or an error).
struct Machine<S, F> {
    machine: S,
    finish: Option<F>,
    next_id: u64,
}

impl<S, M, O, E, F> ErasedMachine for Machine<S, F>
where
    S: StateMachine<Msg = M, Output = Result<O, E>>,
    M: Serialize + DeserializeOwned,
    E: std::fmt::Display,
    F: FnOnce(O) -> Result<Value, String>,
{
    fn proceed(&mut self) -> Value {
        loop {
            return match self.machine.proceed() {
                ProceedResult::SendMsg(outgoing) => {
                    let to = match outgoing.recipient {
                        MessageDestination::AllParties => Value::Null,
                        MessageDestination::OneParty(index) => json!(index),
                    };
                    let envelope = Envelope { broadcast: outgoing.recipient.is_broadcast(), message: outgoing.msg };
                    match serde_json::to_value(&envelope) {
                        Ok(payload) => json!({ "send": { "to": to, "payload": payload } }),
                        Err(error) => json!({ "error": format!("could not encode a message: {error}") }),
                    }
                }
                ProceedResult::NeedsOneMoreMessage => json!({ "wait": true }),
                // The protocol paused to let others run (a long computation): just go on.
                ProceedResult::Yielded => continue,
                ProceedResult::Output(Ok(output)) => match self.finish.take().map(|finish| finish(output)) {
                    Some(Ok(value)) => json!({ "output": value }),
                    Some(Err(error)) => json!({ "error": error }),
                    None => json!({ "error": "the session already finished" }),
                },
                ProceedResult::Output(Err(error)) => json!({ "error": error.to_string() }),
                ProceedResult::Error(error) => json!({ "error": error.to_string() }),
            };
        }
    }

    fn receive(&mut self, from: u16, payload: &str) -> Result<(), String> {
        let envelope: Envelope<M> = serde_json::from_str(payload).map_err(|error| format!("a message could not be read: {error}"))?;
        let msg_type = if envelope.broadcast { MessageType::Broadcast } else { MessageType::P2P };
        self.next_id += 1;
        self.machine
            .received_msg(Incoming { id: self.next_id, sender: from, msg_type, msg: envelope.message })
            .map_err(|_| "the protocol refused a message".to_string())
    }
}

/// One party's run of a protocol. Made by [`Session::keygen`], [`Session::aux_info`] or
/// [`Session::sign`]; driven by `proceed` and `receive` until it gives its output.
pub struct Session {
    machine: Box<dyn ErasedMachine>,
}

/// Values a session borrows for its whole life (the execution id, the signers, the key
/// share, the message): kept by leaking a box, a few dozen bytes to a few KiB per session,
/// because round-based's state machines borrow them for a lifetime the caller cannot name.
/// More exact would be a self-referential struct (ouroboros) owning them.
fn kept<T>(value: T) -> &'static T {
    Box::leak(Box::new(value))
}

fn kept_rng() -> &'static mut OsRng {
    // OsRng has no size, so leaking it costs nothing.
    Box::leak(Box::new(OsRng))
}

impl Session {
    /// Threshold key generation: party `i` of `n`, any `t` of whom can later sign. Output:
    /// the incomplete key share (secret: keep it safe) as JSON.
    pub fn keygen(execution_id: &[u8], i: u16, n: u16, t: u16) -> Session {
        let eid = ExecutionId::new(kept(execution_id.to_vec()));
        let machine = cggmp24::keygen::<Secp256k1>(eid, i, n).set_threshold(t).into_state_machine(kept_rng());
        Session::erased(machine, |share: IncompleteKeyShare<Secp256k1>| serde_json::to_value(share).map_err(|error| error.to_string()))
    }

    /// Auxiliary info generation (Paillier keys and their proofs) for party `i` of `n`, from
    /// primes made by [`generate_primes`]. Output: the auxiliary info as JSON.
    pub fn aux_info(execution_id: &[u8], i: u16, n: u16, primes_json: &str) -> Result<Session, String> {
        let primes: PregeneratedPrimes<SecurityLevel128> = serde_json::from_str(primes_json).map_err(|error| format!("primes could not be read: {error}"))?;
        let eid = ExecutionId::new(kept(execution_id.to_vec()));
        let machine = cggmp24::aux_info_gen(eid, i, n, primes).into_state_machine(kept_rng());
        Ok(Session::erased(machine, |aux: AuxInfo<SecurityLevel128>| serde_json::to_value(aux).map_err(|error| error.to_string())))
    }

    /// Signing a 32-byte digest (SHA-256 of what is signed) as signer `i` among `signers`
    /// (their indices at key generation, in an order every signer uses). Output:
    /// `{"r":"<hex>","s":"<hex>"}`, s normalized to the lower half.
    pub fn sign(execution_id: &[u8], i: u16, signers: &[u16], key_share_json: &str, digest: &[u8]) -> Result<Session, String> {
        let key_share: KeyShare<Secp256k1, SecurityLevel128> = serde_json::from_str(key_share_json).map_err(|error| format!("the key share could not be read: {error}"))?;
        if digest.len() != 32 {
            return Err(format!("the digest is {} bytes, not 32", digest.len()));
        }
        let scalar = Scalar::<Secp256k1>::from_be_bytes_mod_order(digest);
        let eid = ExecutionId::new(kept(execution_id.to_vec()));
        let signers = kept(signers.to_vec());
        let key_share = kept(key_share);
        let message = kept(PrehashedDataToSign::from_scalar(scalar));
        let machine = cggmp24::signing(eid, i, signers, key_share).sign_sync(kept_rng(), message);
        Ok(Session::erased(machine, |signature: cggmp24::Signature<Secp256k1>| {
            let signature = signature.normalize_s();
            Ok(json!({ "r": hex::encode(signature.r.to_be_bytes()), "s": hex::encode(signature.s.to_be_bytes()) }))
        }))
    }

    fn erased<S, M, O, E, F>(machine: S, finish: F) -> Session
    where
        S: StateMachine<Msg = M, Output = Result<O, E>> + 'static,
        M: Serialize + DeserializeOwned + 'static,
        E: std::fmt::Display + 'static,
        O: 'static,
        F: FnOnce(O) -> Result<Value, String> + 'static,
    {
        Session { machine: Box::new(Machine { machine, finish: Some(finish), next_id: 0 }) }
    }

    /// The next step, as JSON text (see the crate docs).
    pub fn proceed(&mut self) -> String {
        self.machine.proceed().to_string()
    }

    /// A message from party `from`: the `payload` another party's `send` carried, as JSON text.
    pub fn receive(&mut self, from: u16, payload: &str) -> Result<(), String> {
        self.machine.receive(from, payload)
    }
}

/// Safe primes for [`Session::aux_info`], as JSON. Slow (seconds to minutes): run it ahead,
/// once per party.
pub fn generate_primes() -> String {
    serde_json::to_string(&PregeneratedPrimes::<SecurityLevel128>::generate(&mut OsRng)).expect("primes encode")
}

/// A complete key share from a key generation's output and the auxiliary info, both JSON.
pub fn complete_key_share(incomplete_json: &str, aux_json: &str) -> Result<String, String> {
    let incomplete: IncompleteKeyShare<Secp256k1> = serde_json::from_str(incomplete_json).map_err(|error| format!("the incomplete key share could not be read: {error}"))?;
    let aux: AuxInfo<SecurityLevel128> = serde_json::from_str(aux_json).map_err(|error| format!("the auxiliary info could not be read: {error}"))?;
    let share = KeyShare::from_parts((incomplete, aux)).map_err(|error| error.to_string())?;
    serde_json::to_string(&share).map_err(|error| error.to_string())
}

/// The shared public key of a key share (incomplete or complete), 33 bytes compressed, hex.
pub fn shared_public_key(key_share_json: &str) -> Result<String, String> {
    let value: Value = serde_json::from_str(key_share_json).map_err(|error| error.to_string())?;
    let core = value.get("core").unwrap_or(&value);
    let incomplete: IncompleteKeyShare<Secp256k1> = serde_json::from_value(core.clone()).map_err(|error| format!("the key share could not be read: {error}"))?;
    Ok(hex::encode(incomplete.shared_public_key.to_bytes(true)))
}

#[cfg(target_arch = "wasm32")]
mod web {
    //! The same API for JavaScript (wasm-bindgen): errors become thrown strings.
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct ThresholdSession(super::Session);

    #[wasm_bindgen]
    impl ThresholdSession {
        pub fn keygen(execution_id: &[u8], i: u16, n: u16, t: u16) -> ThresholdSession {
            ThresholdSession(super::Session::keygen(execution_id, i, n, t))
        }
        #[wasm_bindgen(js_name = auxInfo)]
        pub fn aux_info(execution_id: &[u8], i: u16, n: u16, primes_json: &str) -> Result<ThresholdSession, JsError> {
            super::Session::aux_info(execution_id, i, n, primes_json).map(ThresholdSession).map_err(|error| JsError::new(&error))
        }
        pub fn sign(execution_id: &[u8], i: u16, signers: &[u16], key_share_json: &str, digest: &[u8]) -> Result<ThresholdSession, JsError> {
            super::Session::sign(execution_id, i, signers, key_share_json, digest).map(ThresholdSession).map_err(|error| JsError::new(&error))
        }
        pub fn proceed(&mut self) -> String {
            self.0.proceed()
        }
        pub fn receive(&mut self, from: u16, payload: &str) -> Result<(), JsError> {
            self.0.receive(from, payload).map_err(|error| JsError::new(&error))
        }
    }

    #[wasm_bindgen(js_name = generatePrimes)]
    pub fn generate_primes() -> String {
        super::generate_primes()
    }

    #[wasm_bindgen(js_name = completeKeyShare)]
    pub fn complete_key_share(incomplete_json: &str, aux_json: &str) -> Result<String, JsError> {
        super::complete_key_share(incomplete_json, aux_json).map_err(|error| JsError::new(&error))
    }

    #[wasm_bindgen(js_name = sharedPublicKey)]
    pub fn shared_public_key(key_share_json: &str) -> Result<String, JsError> {
        super::shared_public_key(key_share_json).map_err(|error| JsError::new(&error))
    }
}
