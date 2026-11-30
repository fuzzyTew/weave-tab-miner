//! cggmp24 threshold ECDSA on secp256k1, as step-by-step sessions whose messages and results
//! are JSON text: the shape src/threshold/protocol-driver.js drives (proceed, receive), so
//! a page can run each party's side over any transport.
//!
//! Each protocol (key generation, auxiliary info, signing, presigning) becomes a [`Session`]. `proceed`
//! answers one of `{"send":{"to":<party or null>,"payload":<message>}}`, `{"wait":true}`,
//! `{"yield":true}` (a pause inside a long computation: proceed again when ready),
//! `{"output":<result>}` or `{"error":"…"}`; `receive` takes a message another party sent.
//!
//! Presigning (CGGMP21's presigning phase) runs the slow rounds of signing before the
//! message is known; signing with a presignature is then one round, in which each signer
//! issues a partial signature ([`issue_partial_signature`]) and anyone combines them
//! ([`combine_partial_signatures`]). A presignature must sign at most one message: two
//! messages signed with one leak the private key. Partial signatures are made from the
//! whole message, never a bare hash, because with presignatures a crafted hash can forge a
//! signature on another message (cggmp24's `PrehashedDataToSign` docs; Groth and Shoup,
//! eprint 2021/1330, section 1.1.2).
//!
//! Plain Rust below; the wasm-bindgen layer at the end only forwards to it, so the same code
//! is tested natively (tests/protocols.rs) and run in browsers.

use cggmp24::key_share::{AuxInfo, IncompleteKeyShare, KeyShare};
use cggmp24::security_level::SecurityLevel128;
use cggmp24::signing::{DataToSign, PartialSignature, PrehashedDataToSign, Presignature, PresignatureCommitment, PresignaturePublicData};
use cggmp24::supported_curves::Secp256k1;
use cggmp24::{ExecutionId, PregeneratedPrimes};
use cggmp24::generic_ec::coords::AlwaysHasAffineX;
use cggmp24::generic_ec::{NonZero, Point, Scalar};
use cggmp24::round_based::state_machine::{ProceedResult, StateMachine};
use cggmp24::round_based::{Incoming, MessageDestination, MessageType};
use rand_core::OsRng;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;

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
        match self.machine.proceed() {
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
            // The protocol paused inside a long computation (after each signer's proof):
            // the caller may rest here before proceeding, so a device stays usable.
            ProceedResult::Yielded => json!({ "yield": true }),
            ProceedResult::Output(Ok(output)) => match self.finish.take().map(|finish| finish(output)) {
                Some(Ok(value)) => json!({ "output": value }),
                Some(Err(error)) => json!({ "error": error }),
                None => json!({ "error": "the session already finished" }),
            },
            ProceedResult::Output(Err(error)) => json!({ "error": error.to_string() }),
            ProceedResult::Error(error) => json!({ "error": error.to_string() }),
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

    /// Presigning as signer `i` among `signers`, as for [`Session::sign`] but before the
    /// message is known. Output: this signer's presignature as JSON (secret, and for one
    /// message only), holding its public data too, which every signer's copy shares.
    pub fn presign(execution_id: &[u8], i: u16, signers: &[u16], key_share_json: &str) -> Result<Session, String> {
        let key_share: KeyShare<Secp256k1, SecurityLevel128> = serde_json::from_str(key_share_json).map_err(|error| format!("the key share could not be read: {error}"))?;
        let eid = ExecutionId::new(kept(execution_id.to_vec()));
        let signers = kept(signers.to_vec());
        let key_share = kept(key_share);
        let machine = cggmp24::signing(eid, i, signers, key_share).generate_presignature_sync(kept_rng());
        Ok(Session::erased(machine, |(presignature, public): (Presignature<Secp256k1>, PresignaturePublicData<Secp256k1>)| {
            serde_json::to_value(StoredPresignature { presignature, public: PublicData::from(public) }).map_err(|error| error.to_string())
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

/// A presignature as stored: the secret part and the public data (cggmp24's
/// `PresignaturePublicData` has no serde, so its fields are copied into [`PublicData`]).
#[derive(serde::Serialize, serde::Deserialize)]
struct StoredPresignature {
    presignature: Presignature<Secp256k1>,
    public: PublicData,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PublicData {
    #[serde(rename = "Gamma")]
    gamma: NonZero<Point<Secp256k1>>,
    /// (tilde Delta, tilde S) per signer, in signing order: what each partial must match.
    commitments: Vec<(Point<Secp256k1>, Point<Secp256k1>)>,
}

impl From<PresignaturePublicData<Secp256k1>> for PublicData {
    fn from(public: PresignaturePublicData<Secp256k1>) -> Self {
        PublicData { gamma: public.Gamma, commitments: public.commitments.into_iter().map(|c| (c.tilde_Delta, c.tilde_S)).collect() }
    }
}

impl PublicData {
    fn to_cggmp(&self) -> PresignaturePublicData<Secp256k1> {
        PresignaturePublicData {
            Gamma: self.gamma,
            commitments: self.commitments.iter().map(|(tilde_delta, tilde_s)| PresignatureCommitment { tilde_Delta: *tilde_delta, tilde_S: *tilde_s }).collect(),
        }
    }
}

fn read_presignature(presignature_json: &str) -> Result<StoredPresignature, String> {
    serde_json::from_str(presignature_json).map_err(|error| format!("the presignature could not be read: {error}"))
}

/// This signer's partial signature on `message` (the whole message, hashed here with
/// SHA-256), from its presignature, as JSON. The caller must have destroyed every other
/// copy of the presignature first: it must never sign a second message.
pub fn issue_partial_signature(presignature_json: &str, message: &[u8]) -> Result<String, String> {
    let stored = read_presignature(presignature_json)?;
    let partial = stored.presignature.issue_partial_signature(DataToSign::digest::<Sha256>(message));
    serde_json::to_string(&partial).map_err(|error| error.to_string())
}

/// The signature from every signer's partial signature on `message` (a JSON array, in
/// signing order) and the presignature's public data (any signer's presignature JSON, or
/// its "public" part): `{"r":"<hex>","s":"<hex>"}`. A partial that does not match its
/// signer's commitment is an error naming that signer's position: a cheating or broken
/// party, identified.
pub fn combine_partial_signatures(presignature_json: &str, partials_json: &str, message: &[u8]) -> Result<String, String> {
    let value: Value = serde_json::from_str(presignature_json).map_err(|error| error.to_string())?;
    let public: PublicData = serde_json::from_value(value.get("public").unwrap_or(&value).clone()).map_err(|error| format!("the presignature's public data could not be read: {error}"))?;
    let partials: Vec<PartialSignature<Secp256k1>> = serde_json::from_str(partials_json).map_err(|error| format!("the partial signatures could not be read: {error}"))?;
    if partials.len() != public.commitments.len() {
        return Err(format!("{} partial signatures for {} signers", partials.len(), public.commitments.len()));
    }
    let data = DataToSign::<Secp256k1>::digest::<Sha256>(message);
    let public = public.to_cggmp();
    // The same check combine makes, one signer at a time, to name who failed it.
    let r = public.Gamma.x().to_scalar();
    let m = data.to_scalar();
    let bad: Vec<String> = partials.iter().zip(&public.commitments).enumerate()
        .filter(|(_, (partial, commitment))| partial.sigma * public.Gamma != m * commitment.tilde_Delta + r * commitment.tilde_S)
        .map(|(position, _)| position.to_string())
        .collect();
    if !bad.is_empty() {
        return Err(format!("bad partial signature from signer position {}", bad.join(", ")));
    }
    let signature = PartialSignature::combine(&partials, &public, data).ok_or("the partial signatures did not combine")?;
    Ok(json!({ "r": hex::encode(signature.r.to_be_bytes()), "s": hex::encode(signature.s.to_be_bytes()) }).to_string())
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
        pub fn presign(execution_id: &[u8], i: u16, signers: &[u16], key_share_json: &str) -> Result<ThresholdSession, JsError> {
            super::Session::presign(execution_id, i, signers, key_share_json).map(ThresholdSession).map_err(|error| JsError::new(&error))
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

    #[wasm_bindgen(js_name = issuePartialSignature)]
    pub fn issue_partial_signature(presignature_json: &str, message: &[u8]) -> Result<String, JsError> {
        super::issue_partial_signature(presignature_json, message).map_err(|error| JsError::new(&error))
    }

    #[wasm_bindgen(js_name = combinePartialSignatures)]
    pub fn combine_partial_signatures(presignature_json: &str, partials_json: &str, message: &[u8]) -> Result<String, JsError> {
        super::combine_partial_signatures(presignature_json, partials_json, message).map_err(|error| JsError::new(&error))
    }

    #[wasm_bindgen(js_name = sharedPublicKey)]
    pub fn shared_public_key(key_share_json: &str) -> Result<String, JsError> {
        super::shared_public_key(key_share_json).map_err(|error| JsError::new(&error))
    }
}
