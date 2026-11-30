//! How presigning's cost grows with the number of signers `t`: for each t, a key of t shares
//! from cggmp24's trusted dealer, then one presignature among all t, timing each member's
//! own work (one thread) and counting what it sends. A benchmark, not a check, so ignored
//! by default. Run:
//!   cargo test --release --test presign_scaling -- --ignored --nocapture
//! WEAVE_SIGNER_COUNTS (say "2,4,8,16") picks the t values.
//!
//! Every member's auxiliary info is made from one pregenerated prime pair, cloned: insecure,
//! and fine here, since presigning costs the same with any primes and these keys sign
//! nothing (making primes per member would add about 20 s each, and is done once per key).

mod common;

use cggmp24::key_refresh::PregeneratedPrimes;
use cggmp24::security_level::SecurityLevel128;
use cggmp24::supported_curves::Secp256k1;
use common::run_all_measured;
use rand_core::OsRng;
use std::time::{Duration, Instant};
use weave_threshold_cggmp24::Session;

#[test]
#[ignore]
fn presigning_cost_by_signer_count() {
    let counts: Vec<u16> = std::env::var("WEAVE_SIGNER_COUNTS")
        .unwrap_or_else(|_| "2,3,4,6,8,12,16".into())
        .split(',')
        .map(|count| count.trim().parse().unwrap())
        .collect();
    let started = Instant::now();
    let primes = PregeneratedPrimes::<SecurityLevel128>::generate(&mut OsRng);
    println!("one prime pair: {:?}", started.elapsed());
    println!("t\tper member (mean)\tper member (max)\tsent per member\tdealer");
    for t in counts {
        let started = Instant::now();
        let shares = cggmp24::trusted_dealer::builder::<Secp256k1, SecurityLevel128>(t)
            .set_threshold(Some(t))
            .set_pregenerated_primes(vec![primes.clone(); t as usize])
            .generate_shares(&mut OsRng)
            .unwrap();
        let dealer = started.elapsed();
        let signers: Vec<u16> = (0..t).collect();
        let id = format!("presign scaling {t}");
        let sessions = shares.iter().enumerate()
            .map(|(position, share)| Session::presign(id.as_bytes(), position as u16, &signers, &serde_json::to_string(share).unwrap()).unwrap())
            .collect();
        let (_, costs) = run_all_measured(sessions);
        let mean = costs.iter().map(|cost| cost.time).sum::<Duration>() / t as u32;
        let max = costs.iter().map(|cost| cost.time).max().unwrap();
        let sent = costs.iter().map(|cost| cost.bytes_sent).sum::<usize>() / t as usize;
        println!("{t}\t{:.2} s\t{:.2} s\t{} KiB\t{:.1} s", mean.as_secs_f64(), max.as_secs_f64(), sent / 1024, dealer.as_secs_f64());
    }
}
