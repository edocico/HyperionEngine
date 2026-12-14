//! Ignored release benchmark measuring 100,000 entities CPU/RSS overhead.
//!
//! Run manually with:
//!   cargo test -p hyperion-core --release --test bench_100k -- --ignored --nocapture

use std::time::Instant;
use hyperion_core::engine::{Engine, FIXED_DT};
use hyperion_core::ring_buffer::{Command, CommandType};

const N: u32 = 100_000;
const FRAMES: usize = 60;

fn spawn2d(id: u32) -> Command {
    let mut p = [0u8; 16];
    p[0] = 1;
    Command {
        cmd_type: CommandType::SpawnEntity,
        entity_id: id,
        payload: p,
    }
}

fn vel(id: u32, vx: f32, vy: f32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&vx.to_le_bytes());
    p[4..8].copy_from_slice(&vy.to_le_bytes());
    Command {
        cmd_type: CommandType::SetVelocity,
        entity_id: id,
        payload: p,
    }
}

fn set_parent(child: u32, parent: u32) -> Command {
    let mut p = [0u8; 16];
    p[0..4].copy_from_slice(&parent.to_le_bytes());
    Command {
        cmd_type: CommandType::SetParent,
        entity_id: child,
        payload: p,
    }
}

fn read_rss_kib() -> Option<u64> {
    let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
    let pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
    Some(pages * 4)
}

#[test]
#[ignore]
fn bench_100k_flat_and_hier() {
    let rss_start = read_rss_kib().unwrap_or(0);

    // 1) Flat 100k spawn
    let mut e = Engine::new();
    let spawns: Vec<Command> = (0..N).map(spawn2d).collect();
    let t0 = Instant::now();
    e.process_commands(&spawns);
    e.update(FIXED_DT);
    let spawn_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let rss_after_flat_spawn = read_rss_kib().unwrap_or(0);

    // 2) 0% moving (static 100k)
    let t1 = Instant::now();
    for _ in 0..FRAMES {
        e.update(FIXED_DT);
    }
    let static_ms = t1.elapsed().as_secs_f64() * 1000.0 / FRAMES as f64;
    let rss_after_static = read_rss_kib().unwrap_or(0);

    // 3) 10% moving (10k moving entities)
    let vels: Vec<Command> = (0..N).step_by(10).map(|id| vel(id, 10.0, 5.0)).collect();
    e.process_commands(&vels);
    e.update(FIXED_DT);
    let t2 = Instant::now();
    for _ in 0..FRAMES {
        e.update(FIXED_DT);
    }
    let moving10_ms = t2.elapsed().as_secs_f64() * 1000.0 / FRAMES as f64;
    let rss_after_moving10 = read_rss_kib().unwrap_or(0);
    drop(e);

    // 4) 1,000 trees of 100 entities (99% parented, 10% roots moving)
    let mut h = Engine::new();
    h.process_commands(&spawns);
    let mut hier_cmds = Vec::with_capacity(N as usize);
    for tree in 0..1000u32 {
        let base = tree * 100;
        if tree % 10 == 0 {
            hier_cmds.push(vel(base, 5.0, 2.0));
        }
        for c in 1..100u32 {
            let parent = if c < 10 { base } else { base + (c / 10) };
            hier_cmds.push(set_parent(base + c, parent));
        }
    }
    h.process_commands(&hier_cmds);
    h.update(FIXED_DT);
    let t3 = Instant::now();
    for _ in 0..FRAMES {
        h.update(FIXED_DT);
    }
    let hier_ms = t3.elapsed().as_secs_f64() * 1000.0 / FRAMES as f64;
    let rss_after_hier = read_rss_kib().unwrap_or(0);

    println!("BENCH_100K_START_RSS_KIB={rss_start}");
    println!("BENCH_100K_SPAWN_MS={spawn_ms:.3}");
    println!("BENCH_100K_STATIC_FRAME_MS={static_ms:.3}");
    println!("BENCH_100K_MOVING10_FRAME_MS={moving10_ms:.3}");
    println!("BENCH_100K_HIER_FRAME_MS={hier_ms:.3}");
    println!("BENCH_100K_RSS_AFTER_FLAT_KIB={rss_after_flat_spawn}");
    println!("BENCH_100K_RSS_AFTER_STATIC_KIB={rss_after_static}");
    println!("BENCH_100K_RSS_AFTER_MOVING10_KIB={rss_after_moving10}");
    println!("BENCH_100K_RSS_AFTER_HIER_KIB={rss_after_hier}");
}
