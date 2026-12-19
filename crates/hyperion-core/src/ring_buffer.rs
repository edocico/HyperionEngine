//! Lock-free Single-Producer Single-Consumer (SPSC) v2 wire parser and constants.
//!
//! SharedArrayBuffer layout (owned by JS `RingBufferProducer` / `RingBufferReader`):
//!
//! | Offset | Size | Description                                   |
//! |--------|------|-----------------------------------------------|
//! | 0      | 4    | `write_head` (u32, atomic) -- written by JS   |
//! | 4      | 4    | `read_head`  (u32, atomic) -- read by JS/WASM |
//! | 8      | 4    | `capacity`   (u32, const)                     |
//! | 12     | 4    | padding                                       |
//! | 16     | 4    | `heartbeat_w1` (u32, atomic) -- worker 1       |
//! | 20     | 4    | `heartbeat_w2` (u32, atomic) -- worker 2       |
//! | 24     | 4    | `supervisor_flags` (u32, atomic)               |
//! | 28     | 4    | `overflow_counter` (u32, atomic)               |
//! | 32     | cap  | `data[0..capacity]` -- command bytes           |
//!
//! Each command in the data region is encoded using v2 8-byte aligned framing:
//!   `[cmd_type: u8][flags: u8][payload_len: u16 LE][entity_id: u32 LE][payload padded to 4 B]`

pub use crate::protocol_gen::{
    CMD_ALIGNMENT, CMD_FLAG_BATCH_CONT, CMD_HEADER_SIZE, CommandType, MAX_COMMAND_TYPE,
    PLUGIN_OPCODE_MAX, PLUGIN_OPCODE_MIN,
};

/// Total aligned wire size of a v2 command with payload length `payload_len`.
#[inline]
pub const fn v2_message_size(payload_len: usize) -> usize {
    CMD_HEADER_SIZE + ((payload_len + 3) & !3)
}

impl CommandType {
    /// Total v2 on-wire size: 8-byte header + 4-byte-aligned payload.
    pub fn message_size(self) -> usize {
        v2_message_size(self.payload_size())
    }
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/// A fully decoded command read from the ring buffer.
#[derive(Debug, Clone, PartialEq)]
pub struct Command {
    pub cmd_type: CommandType,
    pub entity_id: u32,
    /// Payload bytes (up to 16). Only the first `cmd_type.payload_size()` bytes
    /// are meaningful; the rest are zero-padded.
    pub payload: [u8; 16],
}

// ---------------------------------------------------------------------------
// parse_commands (flat byte-slice parser)
// ---------------------------------------------------------------------------

/// Outcome of parsing a flat v2 command batch.
pub struct ParseResult {
    pub commands: Vec<Command>,
    /// Wire `flags` byte parallel to `commands` (e.g., `CMD_FLAG_BATCH_CONT`).
    pub flags: Vec<u8>,
    /// Wire frames (`Some(Command)` for known commands, `None` for skipped plugins) with `flags`.
    pub frames: Vec<(Option<Command>, u8)>,
    /// Bytes consumed before parsing stopped.
    pub consumed: usize,
    /// Bytes discarded due to unknown or malformed opcodes during resync.
    pub dropped_bytes: usize,
    /// Number of unknown or malformed records rejected during resync.
    pub rejected_count: u32,
}

/// Stream v2 records from a flat byte slice without requiring callers to keep `Vec<Command>`.
/// Returns `(consumed, dropped_bytes, rejected_count)`.
pub fn for_each_v2_record(
    data: &[u8],
    mut on_record: impl FnMut(Option<Command>, u8),
) -> (usize, usize, u32) {
    for_each_v2_record_with_extra(data, |opt, flags, _extra| {
        on_record(opt, flags);
    })
}

/// Stream v2 records including any variable trailing bytes beyond `cmd_type.payload_size()`.
/// Returns `(consumed, dropped_bytes, rejected_count)`.
pub fn for_each_v2_record_with_extra<'a>(
    data: &'a [u8],
    mut on_record: impl FnMut(Option<Command>, u8, &'a [u8]),
) -> (usize, usize, u32) {
    let mut pos = 0usize;
    let mut dropped_bytes = 0usize;
    let mut rejected_count = 0u32;

    while pos + CMD_HEADER_SIZE <= data.len() {
        let cmd_byte = data[pos];
        let flags = data[pos + 1];
        let payload_len = u16::from_le_bytes([data[pos + 2], data[pos + 3]]) as usize;
        let msg_size = v2_message_size(payload_len);

        // Incomplete trailing frame: leave unconsumed cleanly.
        if pos + msg_size > data.len() {
            break;
        }

        let entity_id = u32::from_le_bytes([
            data[pos + 4],
            data[pos + 5],
            data[pos + 6],
            data[pos + 7],
        ]);

        // Plugin opcodes 64..=127 are cleanly skipped with 0 dropped bytes.
        if (PLUGIN_OPCODE_MIN..=PLUGIN_OPCODE_MAX).contains(&cmd_byte) {
            on_record(None, flags, &[]);
            pos += msg_size;
            continue;
        }

        let Some(cmd_type) = CommandType::from_u8(cmd_byte) else {
            // Unknown opcode outside plugin range: v2 length header lets us resync cleanly!
            dropped_bytes = dropped_bytes.saturating_add(msg_size);
            rejected_count = rejected_count.saturating_add(1);
            pos += msg_size;
            continue;
        };

        let expected = cmd_type.payload_size();
        if payload_len < expected {
            dropped_bytes = dropped_bytes.saturating_add(msg_size);
            rejected_count = rejected_count.saturating_add(1);
            pos += msg_size;
            continue;
        }

        let mut payload = [0u8; 16];
        let payload_start = pos + CMD_HEADER_SIZE;
        if expected > 0 {
            payload[..expected].copy_from_slice(&data[payload_start..payload_start + expected]);
        }
        let extra = if payload_len > expected {
            &data[payload_start + expected..payload_start + payload_len]
        } else {
            &[]
        };

        on_record(
            Some(Command {
                cmd_type,
                entity_id,
                payload,
            }),
            flags,
            extra,
        );
        pos += msg_size;
    }

    (pos, dropped_bytes, rejected_count)
}

/// Parse commands from a flat v2 byte slice.
pub fn parse_commands(data: &[u8]) -> Vec<Command> {
    parse_commands_checked(data).commands
}

/// Parse a v2 command batch, reporting skipped/dropped bytes and resyncing on bad records.
pub fn parse_commands_checked(data: &[u8]) -> ParseResult {
    let mut commands = Vec::new();
    let mut flags_out = Vec::new();
    let mut frames = Vec::new();

    let (consumed, dropped_bytes, rejected_count) = for_each_v2_record(data, |opt_cmd, flags| {
        if let Some(ref cmd) = opt_cmd {
            commands.push(cmd.clone());
            flags_out.push(flags);
        }
        frames.push((opt_cmd, flags));
    });

    ParseResult {
        commands,
        flags: flags_out,
        frames,
        consumed,
        dropped_bytes,
        rejected_count,
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol_gen::RING_HEADER_SIZE as HEADER_SIZE;

    /// Encode a v2 8-byte aligned command record.
    fn encode_v2(cmd: u8, flags: u8, entity_id: u32, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(v2_message_size(payload.len()));
        out.push(cmd);
        out.push(flags);
        out.extend_from_slice(&(payload.len() as u16).to_le_bytes());
        out.extend_from_slice(&entity_id.to_le_bytes());
        out.extend_from_slice(payload);
        let pad = (4 - (payload.len() & 3)) & 3;
        out.resize(out.len() + pad, 0);
        out
    }

    // -- parse_commands tests ------------------------------------------------

    #[test]
    fn parse_commands_reads_spawn() {
        let data = encode_v2(CommandType::SpawnEntity as u8, 0, 42, &[0]);

        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SpawnEntity);
        assert_eq!(cmds[0].entity_id, 42);
        assert_eq!(cmds[0].payload[0], 0); // 3D
    }

    #[test]
    fn parse_commands_reads_spawn_2d() {
        let data = encode_v2(CommandType::SpawnEntity as u8, 0, 7, &[1]);

        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SpawnEntity);
        assert_eq!(cmds[0].entity_id, 7);
        assert_eq!(cmds[0].payload[0], 1); // 2D
    }

    #[test]
    fn parse_commands_reads_position_payload() {
        let mut payload = Vec::new();
        payload.extend_from_slice(&1.0f32.to_le_bytes());
        payload.extend_from_slice(&2.0f32.to_le_bytes());
        payload.extend_from_slice(&3.0f32.to_le_bytes());
        let data = encode_v2(CommandType::SetPosition as u8, 0, 7, &payload);

        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].entity_id, 7);
        let x = f32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        let y = f32::from_le_bytes(cmds[0].payload[4..8].try_into().unwrap());
        let z = f32::from_le_bytes(cmds[0].payload[8..12].try_into().unwrap());
        assert_eq!((x, y, z), (1.0, 2.0, 3.0));
    }

    #[test]
    fn parse_commands_reads_multiple() {
        let mut data = encode_v2(CommandType::SpawnEntity as u8, 0, 1, &[0]);
        data.extend(encode_v2(CommandType::DespawnEntity as u8, 0, 2, &[]));

        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 2);
        assert_eq!(cmds[0].entity_id, 1);
        assert_eq!(cmds[1].cmd_type, CommandType::DespawnEntity);
        assert_eq!(cmds[1].entity_id, 2);
    }

    #[test]
    fn parse_commands_handles_incomplete() {
        let data = vec![CommandType::SpawnEntity as u8, 0, 0];
        let cmds = parse_commands(&data);
        assert!(cmds.is_empty());
    }

    #[test]
    fn parse_commands_handles_empty() {
        let cmds = parse_commands(&[]);
        assert!(cmds.is_empty());
    }

    // -- drain tests (continued) ----------------------------------------------

    #[test]
    fn parse_commands_reads_set_texture_layer() {
        let data = encode_v2(
            CommandType::SetTextureLayer as u8,
            0,
            5,
            &0x0002_000Au32.to_le_bytes(),
        );
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetTextureLayer);
        assert_eq!(cmds[0].entity_id, 5);
        let packed = u32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        assert_eq!(packed, 0x0002_000A);
    }

    #[test]
    fn parse_set_mesh_handle() {
        let data = encode_v2(CommandType::SetMeshHandle as u8, 0, 1, &42u32.to_le_bytes());
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetMeshHandle);
        assert_eq!(cmds[0].entity_id, 1);
        let handle = u32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        assert_eq!(handle, 42);
    }

    #[test]
    fn parse_set_render_primitive() {
        let data = encode_v2(CommandType::SetRenderPrimitive as u8, 0, 2, &1u32.to_le_bytes());
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetRenderPrimitive);
        assert_eq!(cmds[0].entity_id, 2);
        assert_eq!(cmds[0].payload[0], 1);
    }

    #[test]
    fn parse_set_parent() {
        let data = encode_v2(CommandType::SetParent as u8, 0, 5, &3u32.to_le_bytes());
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetParent);
        let parent = u32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        assert_eq!(parent, 3);
    }

    #[test]
    fn header_size_is_32_bytes() {
        assert_eq!(HEADER_SIZE, 32);
    }

    #[test]
    fn set_prim_params_0_round_trip() {
        let cmd_type = CommandType::from_u8(11).unwrap();
        assert_eq!(cmd_type, CommandType::SetPrimParams0);
        assert_eq!(cmd_type.payload_size(), 16);
    }

    #[test]
    fn set_prim_params_1_round_trip() {
        let cmd_type = CommandType::from_u8(12).unwrap();
        assert_eq!(cmd_type, CommandType::SetPrimParams1);
        assert_eq!(cmd_type.payload_size(), 16);
    }

    #[test]
    fn parse_set_listener_position() {
        let mut p = Vec::new();
        p.extend_from_slice(&1.5f32.to_le_bytes());
        p.extend_from_slice(&2.5f32.to_le_bytes());
        p.extend_from_slice(&3.5f32.to_le_bytes());
        let data = encode_v2(CommandType::SetListenerPosition as u8, 0, 0, &p);
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetListenerPosition);
        assert_eq!(cmds[0].entity_id, 0);
        let x = f32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        let y = f32::from_le_bytes(cmds[0].payload[4..8].try_into().unwrap());
        let z = f32::from_le_bytes(cmds[0].payload[8..12].try_into().unwrap());
        assert_eq!((x, y, z), (1.5, 2.5, 3.5));
    }

    #[test]
    fn set_listener_position_payload_size_is_12() {
        let cmd_type = CommandType::from_u8(13).unwrap();
        assert_eq!(cmd_type, CommandType::SetListenerPosition);
        assert_eq!(cmd_type.payload_size(), 12);
    }

    #[test]
    fn set_rotation_2d_round_trip() {
        let cmd = Command {
            cmd_type: CommandType::SetRotation2D,
            entity_id: 42,
            payload: {
                let mut p = [0u8; 16];
                p[0..4].copy_from_slice(&std::f32::consts::FRAC_PI_4.to_le_bytes());
                p
            },
        };
        assert_eq!(cmd.cmd_type as u8, 14);
        let angle = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
        assert!((angle - std::f32::consts::FRAC_PI_4).abs() < 1e-7);
    }

    #[test]
    fn set_transparent_round_trip() {
        let cmd = Command {
            cmd_type: CommandType::SetTransparent,
            entity_id: 99,
            payload: {
                let mut p = [0u8; 16];
                p[0] = 1;
                p
            },
        };
        assert_eq!(cmd.cmd_type as u8, 15);
        assert_eq!(cmd.payload[0], 1);
    }

    #[test]
    fn set_depth_round_trip() {
        let cmd = Command {
            cmd_type: CommandType::SetDepth,
            entity_id: 7,
            payload: {
                let mut p = [0u8; 16];
                p[0..4].copy_from_slice(&5.0f32.to_le_bytes());
                p
            },
        };
        assert_eq!(cmd.cmd_type as u8, 16);
        let depth = f32::from_le_bytes(cmd.payload[0..4].try_into().unwrap());
        assert!((depth - 5.0).abs() < 1e-7);
    }

    #[test]
    fn parse_set_rotation_2d() {
        let data = encode_v2(
            CommandType::SetRotation2D as u8,
            0,
            42,
            &std::f32::consts::FRAC_PI_4.to_le_bytes(),
        );
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetRotation2D);
        assert_eq!(cmds[0].entity_id, 42);
        let angle = f32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        assert!((angle - std::f32::consts::FRAC_PI_4).abs() < 1e-7);
    }

    #[test]
    fn parse_set_transparent() {
        let data = encode_v2(CommandType::SetTransparent as u8, 0, 99, &[1u8]);
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetTransparent);
        assert_eq!(cmds[0].entity_id, 99);
        assert_eq!(cmds[0].payload[0], 1);
    }

    #[test]
    fn parse_set_depth() {
        let data = encode_v2(CommandType::SetDepth as u8, 0, 7, &5.0f32.to_le_bytes());
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetDepth);
        assert_eq!(cmds[0].entity_id, 7);
        let depth = f32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        assert!((depth - 5.0).abs() < 1e-7);
    }

    #[test]
    fn spawn_entity_payload_size_is_1() {
        let cmd_type = CommandType::from_u8(1).unwrap();
        assert_eq!(cmd_type, CommandType::SpawnEntity);
        assert_eq!(cmd_type.payload_size(), 1);
        assert_eq!(cmd_type.message_size(), 12); // 8B v2 header + 1B payload padded to 4B
    }

    #[test]
    fn set_rotation_2d_payload_size_is_4() {
        let cmd_type = CommandType::from_u8(14).unwrap();
        assert_eq!(cmd_type, CommandType::SetRotation2D);
        assert_eq!(cmd_type.payload_size(), 4);
    }

    #[test]
    fn set_transparent_payload_size_is_1() {
        let cmd_type = CommandType::from_u8(15).unwrap();
        assert_eq!(cmd_type, CommandType::SetTransparent);
        assert_eq!(cmd_type.payload_size(), 1);
    }

    #[test]
    fn set_depth_payload_size_is_4() {
        let cmd_type = CommandType::from_u8(16).unwrap();
        assert_eq!(cmd_type, CommandType::SetDepth);
        assert_eq!(cmd_type.payload_size(), 4);
    }

    #[test]
    fn physics_command_types_round_trip() {
        // All 25 physics commands should survive from_u8 round-trip
        for val in 17..=43u8 {
            let ct = CommandType::from_u8(val);
            assert!(ct.is_some(), "CommandType::from_u8({val}) should be Some");
        }
    }

    #[test]
    fn physics_payload_sizes_within_limit() {
        for val in 17..=43u8 {
            if let Some(ct) = CommandType::from_u8(val) {
                assert!(ct.payload_size() <= 16,
                    "CommandType {val} payload {} exceeds 16-byte limit",
                    ct.payload_size());
            }
        }
    }

    #[test]
    fn character_controller_command_types_round_trip() {
        for val in 44..=46u8 {
            let ct = CommandType::from_u8(val);
            assert!(ct.is_some(), "CommandType::from_u8({val}) should be Some");
        }
    }

    #[test]
    fn physics_debug_command_type_round_trip() {
        let ct = CommandType::from_u8(47);
        assert_eq!(ct, Some(CommandType::SetPhysicsDebugRender));
    }

    /// Audit 2026-07: commands 48-52 close behaviour that had no reachable
    /// command at all (collider events, body teleport, explicit bounds,
    /// character-controller teardown, explicit character up-axis).
    #[test]
    fn audit_2026_07_command_types_round_trip() {
        assert_eq!(CommandType::from_u8(48), Some(CommandType::SetColliderEvents));
        assert_eq!(CommandType::from_u8(49), Some(CommandType::TeleportBody));
        assert_eq!(CommandType::from_u8(50), Some(CommandType::SetBoundingRadius));
        assert_eq!(
            CommandType::from_u8(51),
            Some(CommandType::DestroyCharacterController)
        );
        assert_eq!(CommandType::from_u8(52), Some(CommandType::SetCharacterUp));
    }

    #[test]
    fn audit_2026_07_payload_sizes() {
        assert_eq!(CommandType::SetColliderEvents.payload_size(), 1);
        assert_eq!(CommandType::TeleportBody.payload_size(), 13);
        assert_eq!(CommandType::SetBoundingRadius.payload_size(), 4);
        assert_eq!(CommandType::DestroyCharacterController.payload_size(), 0);
        assert_eq!(CommandType::SetCharacterUp.payload_size(), 8);
        // Every payload must still fit the 16-byte Command::payload array.
        for v in 0..MAX_COMMAND_TYPE {
            if let Some(ct) = CommandType::from_u8(v) {
                assert!(
                    ct.payload_size() <= 16,
                    "{ct:?} payload {} exceeds the 16-byte wire limit",
                    ct.payload_size()
                );
            }
        }
    }

    /// `MAX_COMMAND_TYPE` must be exactly one past the last valid discriminant —
    /// it is mirrored by `MAX_COMMAND_TYPE` in `ts/src/backpressure.ts`, which
    /// uses it to bound the coalescing-map purge loop.
    #[test]
    fn max_command_type_matches_last_discriminant() {
        assert!(CommandType::from_u8(MAX_COMMAND_TYPE - 1).is_some());
        assert!(CommandType::from_u8(MAX_COMMAND_TYPE).is_none());
    }

    #[test]
    fn character_controller_payload_sizes() {
        assert_eq!(CommandType::CreateCharacterController.payload_size(), 1);
        assert_eq!(CommandType::SetCharacterConfig.payload_size(), 16);
        assert_eq!(CommandType::MoveCharacter.payload_size(), 8);
        assert_eq!(CommandType::SetPhysicsDebugRender.payload_size(), 1);
    }

    /// `from_u8` is the one step of `/new-command` the compiler cannot enforce:
    /// its `_ => None` catch-all turns a forgotten arm into an unknown opcode,
    /// which makes `drain` resync and discard the whole rest of the batch.
    #[test]
    fn phase17_lighting_command_types_round_trip() {
        assert_eq!(CommandType::from_u8(53), Some(CommandType::SetLightFlags));
        assert_eq!(CommandType::from_u8(54), Some(CommandType::SetLightingFlags));
        assert_eq!(CommandType::from_u8(55), Some(CommandType::SetAmbientLight));
        assert_eq!(
            CommandType::from_u8(56),
            Some(CommandType::SetLightingBackend)
        );
    }

    #[test]
    fn phase17_lighting_payload_sizes() {
        assert_eq!(CommandType::SetLightFlags.payload_size(), 4);
        assert_eq!(CommandType::SetLightingFlags.payload_size(), 1);
        assert_eq!(CommandType::SetAmbientLight.payload_size(), 16);
        assert_eq!(CommandType::SetLightingBackend.payload_size(), 1);
    }

    /// Sweep the whole table rather than the new four: a hard-coded upper bound
    /// in a test like this is exactly how the previous phase's commands escaped
    /// the 16-byte check (`/new-command` step 16).
    #[test]
    fn every_declared_command_type_is_decodable_and_fits_the_wire() {
        for v in 0..MAX_COMMAND_TYPE {
            if (PLUGIN_OPCODE_MIN..=PLUGIN_OPCODE_MAX).contains(&v) {
                assert!(CommandType::from_u8(v).is_none(), "reserved plugin opcode {v} must not be core");
                continue;
            }
            let ct = CommandType::from_u8(v)
                .unwrap_or_else(|| panic!("discriminant {v} has no from_u8 arm"));
            assert!(
                ct.payload_size() <= 16,
                "{ct:?} payload {} exceeds the 16-byte wire limit",
                ct.payload_size()
            );
            assert_eq!(ct.message_size(), 8 + ((ct.payload_size() + 3) & !3));
        }
    }

    #[test]
    fn set_gravity_protocol_entry_matches_wire_contract() {
        assert_eq!(CommandType::from_u8(57), Some(CommandType::SetGravity));
        assert_eq!(CommandType::SetGravity.payload_size(), 8);
        assert_eq!(CommandType::SetGravity.message_size(), 16);
    }

    #[test]
    fn set_visible_protocol_entry_matches_wire_contract() {
        assert_eq!(CommandType::from_u8(58), Some(CommandType::SetVisible));
        assert_eq!(CommandType::SetVisible.payload_size(), 1);
        assert_eq!(CommandType::SetVisible.message_size(), 12);
    }

    #[test]
    fn create_segment_collider_protocol_entry_matches_wire_contract() {
        assert_eq!(CommandType::from_u8(59), Some(CommandType::CreateSegmentCollider));
        assert_eq!(CommandType::CreateSegmentCollider.payload_size(), 16);
        assert_eq!(CommandType::CreateSegmentCollider.message_size(), 24);
    }

    #[test]
    fn reset_forces_and_add_torque_protocol_entries_match_wire_contract() {
        assert_eq!(MAX_COMMAND_TYPE, 149);
        assert_eq!(CommandType::from_u8(60), Some(CommandType::ResetForces));
        assert_eq!(CommandType::ResetForces.payload_size(), 0);
        assert_eq!(CommandType::ResetForces.message_size(), 8);
        assert!(CommandType::ResetForces.is_physics_only());
        assert!(!CommandType::ResetForces.is_engine_level());

        assert_eq!(CommandType::from_u8(61), Some(CommandType::AddTorque));
        assert_eq!(CommandType::AddTorque.payload_size(), 4);
        assert_eq!(CommandType::AddTorque.message_size(), 12);
        assert!(CommandType::AddTorque.is_physics_only());
        assert!(!CommandType::AddTorque.is_engine_level());

        assert_eq!(CommandType::from_u8(62), Some(CommandType::SetActive));
        assert_eq!(CommandType::SetActive.payload_size(), 1);
        assert_eq!(CommandType::SetActive.message_size(), 12);

        assert_eq!(CommandType::from_u8(63), Some(CommandType::SetAnchor));
        assert_eq!(CommandType::SetAnchor.payload_size(), 8);
        assert_eq!(CommandType::SetAnchor.message_size(), 16);

        assert_eq!(CommandType::from_u8(128), Some(CommandType::SetSkew));
        assert_eq!(CommandType::SetSkew.payload_size(), 8);
        assert_eq!(CommandType::SetSkew.message_size(), 16);

        assert_eq!(CommandType::from_u8(129), Some(CommandType::SetAlpha));
        assert_eq!(CommandType::SetAlpha.payload_size(), 4);
        assert_eq!(CommandType::SetAlpha.message_size(), 12);

        assert_eq!(CommandType::from_u8(130), Some(CommandType::DespawnRecursive));
        assert_eq!(CommandType::DespawnRecursive.payload_size(), 0);
        assert_eq!(CommandType::DespawnRecursive.message_size(), 8);

        assert_eq!(CommandType::from_u8(131), Some(CommandType::UnparentKeepWorld));
        assert_eq!(CommandType::UnparentKeepWorld.payload_size(), 0);
        assert_eq!(CommandType::UnparentKeepWorld.message_size(), 8);

        assert_eq!(CommandType::from_u8(132), Some(CommandType::SetBlendMode));
        assert_eq!(CommandType::SetBlendMode.payload_size(), 1);
        assert_eq!(CommandType::SetBlendMode.message_size(), 12);

        assert_eq!(CommandType::from_u8(133), Some(CommandType::SetAlphaTest));
        assert_eq!(CommandType::SetAlphaTest.payload_size(), 4);
        assert_eq!(CommandType::SetAlphaTest.message_size(), 12);
        assert!(!CommandType::SetActive.is_physics_only());
        assert!(!CommandType::SetActive.is_engine_level());
    }

    #[test]
    fn c13_v2_framing_8b_aligned_resync_and_plugin_opcodes() {
        use crate::protocol_gen::{
            CMD_FLAG_BATCH_CONT, CMD_HEADER_SIZE, PLUGIN_OPCODE_MAX, PLUGIN_OPCODE_MIN,
            PROTOCOL_VERSION, RING_DEFAULT_CAPACITY,
        };
        assert_eq!(PROTOCOL_VERSION, 2);
        assert_eq!(CMD_HEADER_SIZE, 8);
        assert_eq!(CMD_FLAG_BATCH_CONT, 0x01);
        assert_eq!(PLUGIN_OPCODE_MIN, 64);
        assert_eq!(PLUGIN_OPCODE_MAX, 127);
        assert_eq!(RING_DEFAULT_CAPACITY, 2_097_152);

        let push_v2 = |out: &mut Vec<u8>, cmd: u8, flags: u8, entity_id: u32, payload: &[u8]| {
            out.push(cmd);
            out.push(flags);
            out.extend_from_slice(&(payload.len() as u16).to_le_bytes());
            out.extend_from_slice(&entity_id.to_le_bytes());
            out.extend_from_slice(payload);
            let pad = (4 - (payload.len() & 3)) & 3;
            out.resize(out.len() + pad, 0);
        };

        let mut bytes = Vec::new();
        // SpawnEntity (payload 1B -> padded 4B, total 12B) with BATCH_CONT
        push_v2(&mut bytes, CommandType::SpawnEntity as u8, CMD_FLAG_BATCH_CONT, 10, &[1]);
        // Unknown opcode 200 (payload 6B -> padded 8B, total 16B) -> skipped + counted in dropped_bytes
        push_v2(&mut bytes, 200, 0, 999, &[1, 2, 3, 4, 5, 6]);
        // Plugin opcode 77 (payload 5B -> padded 8B, total 16B) -> cleanly skipped, 0 dropped_bytes
        push_v2(&mut bytes, 77, 0, 55, &[9, 8, 7, 6, 5]);
        // SetPosition (payload 12B -> total 20B) survives after resync!
        let mut pos_payload = Vec::new();
        pos_payload.extend_from_slice(&12.5f32.to_le_bytes());
        pos_payload.extend_from_slice(&(-4.0f32).to_le_bytes());
        pos_payload.extend_from_slice(&0.0f32.to_le_bytes());
        push_v2(&mut bytes, CommandType::SetPosition as u8, 0, 10, &pos_payload);
        // DespawnEntity (payload 0B -> total 8B)
        push_v2(&mut bytes, CommandType::DespawnEntity as u8, 0, 11, &[]);

        let res = parse_commands_checked(&bytes);
        assert_eq!(res.consumed, bytes.len());
        assert_eq!(res.dropped_bytes, 16);
        assert_eq!(res.commands.len(), 3);
        assert_eq!(res.commands[0].cmd_type, CommandType::SpawnEntity);
        assert_eq!(res.flags[0], CMD_FLAG_BATCH_CONT);
        assert_eq!(res.commands[1].cmd_type, CommandType::SetPosition);
        assert_eq!(res.commands[1].entity_id, 10);
        assert_eq!(res.commands[2].cmd_type, CommandType::DespawnEntity);
    }
}
