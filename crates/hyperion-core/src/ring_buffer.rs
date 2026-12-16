//! Lock-free Single-Producer Single-Consumer (SPSC) ring buffer consumer.
//!
//! Memory layout (lives in a SharedArrayBuffer):
//!
//! | Offset | Size | Description                                   |
//! |--------|------|-----------------------------------------------|
//! | 0      | 4    | `write_head` (u32, atomic) -- written by JS   |
//! | 4      | 4    | `read_head`  (u32, atomic) -- written by Rust  |
//! | 8      | 4    | `capacity`   (u32, const)                     |
//! | 12     | 4    | padding                                       |
//! | 16     | 4    | `heartbeat_w1` (u32, atomic) -- worker 1       |
//! | 20     | 4    | `heartbeat_w2` (u32, atomic) -- worker 2       |
//! | 24     | 4    | `supervisor_flags` (u32, atomic)               |
//! | 28     | 4    | `overflow_counter` (u32, atomic)               |
//! | 32     | cap  | `data[0..capacity]` -- command bytes           |
//!
//! Each command in the data region is encoded as:
//!   `[cmd_type: u8][entity_id: u32 LE][payload: variable]`

use std::sync::atomic::{AtomicU32, Ordering};

pub use crate::protocol_gen::{CommandType, MAX_COMMAND_TYPE};
use crate::protocol_gen::RING_HEADER_SIZE as HEADER_SIZE;

impl CommandType {
    /// Total on-wire size: 1 (cmd_type) + 4 (entity_id) + payload.
    pub fn message_size(self) -> usize {
        1 + 4 + self.payload_size()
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

/// Outcome of parsing a flat command batch.
pub struct ParseResult {
    pub commands: Vec<Command>,
    /// Bytes consumed before parsing stopped.
    pub consumed: usize,
    /// Bytes discarded because an unknown opcode made the rest of the batch
    /// unframeable. Non-zero means commands were LOST — the batch cannot be
    /// resynchronised, because an unknown opcode has an unknown length.
    pub dropped_bytes: usize,
}

/// Parse commands from a flat byte slice.
///
/// This is the non-circular counterpart to `RingBufferConsumer::drain()`.
/// Used when the Worker extracts bytes from the SharedArrayBuffer and passes
/// them to WASM as a contiguous `&[u8]`.
///
/// Kept for source compatibility; prefer [`parse_commands_checked`], which
/// reports what it had to throw away.
pub fn parse_commands(data: &[u8]) -> Vec<Command> {
    parse_commands_checked(data).commands
}

/// Parse a command batch and report what could not be parsed.
///
/// An unknown opcode is unframeable (its length is unknown), so everything after
/// it is discarded — including any `DespawnEntity`, which leaks entities. Before
/// the 2026-07 audit (P2-2) this happened with no return value, no counter and
/// no log: the batch silently shrank. The counts are now surfaced to JS through
/// `engine_dropped_command_bytes()`.
pub fn parse_commands_checked(data: &[u8]) -> ParseResult {
    let mut commands = Vec::new();
    let mut pos = 0;

    while pos < data.len() {
        let cmd_byte = data[pos];
        let Some(cmd_type) = CommandType::from_u8(cmd_byte) else {
            return ParseResult {
                commands,
                consumed: pos,
                dropped_bytes: data.len() - pos,
            };
        };

        let msg_size = cmd_type.message_size();
        // A partial trailing message is NOT an error: the producer simply has
        // not finished writing it. It is not counted as dropped.
        if pos + msg_size > data.len() {
            break;
        }

        let mut id_bytes = [0u8; 4];
        id_bytes.copy_from_slice(&data[pos + 1..pos + 5]);
        let entity_id = u32::from_le_bytes(id_bytes);

        let mut payload = [0u8; 16];
        let psize = cmd_type.payload_size();
        if psize > 0 {
            payload[..psize].copy_from_slice(&data[pos + 5..pos + 5 + psize]);
        }

        commands.push(Command {
            cmd_type,
            entity_id,
            payload,
        });

        pos += msg_size;
    }

    ParseResult {
        commands,
        consumed: pos,
        dropped_bytes: 0,
    }
}

// ---------------------------------------------------------------------------
// RingBufferConsumer
// ---------------------------------------------------------------------------

/// Consumer (Rust) side of the SPSC ring buffer that lives inside a
/// SharedArrayBuffer.
///
/// # Safety
///
/// The caller must ensure:
/// - `ptr` points to a valid region of at least `HEADER_SIZE + capacity` bytes.
/// - The memory is backed by a SharedArrayBuffer and remains valid for the
///   lifetime of this struct.
/// - There is exactly one producer (JS) and one consumer (this struct).
pub struct RingBufferConsumer {
    /// Pointer to offset 0 of the shared buffer (write_head).
    base: *mut u8,
    /// Ring capacity in bytes (read once at construction time).
    capacity: usize,
    /// Bytes discarded because of an unknown opcode.
    dropped_bytes: usize,
}

// SAFETY: The struct is !Send by default because of the raw pointer.
// The SPSC contract guarantees only one consumer thread owns it.
unsafe impl Send for RingBufferConsumer {}

impl RingBufferConsumer {
    /// Create a new consumer from a raw pointer to the shared buffer.
    ///
    /// # Safety
    ///
    /// See struct-level safety docs.
    pub unsafe fn new(ptr: *mut u8, capacity: usize) -> Self {
        Self {
            base: ptr,
            capacity,
            dropped_bytes: 0,
        }
    }

    /// Bytes discarded so far because of an unknown opcode.
    pub fn dropped_bytes(&self) -> usize {
        self.dropped_bytes
    }

    /// True when the header is self-consistent enough to drain from.
    ///
    /// `new()` takes `capacity` as an argument and never read the authoritative
    /// `capacity` field the header documents at offset 8, so a JS/Rust mismatch
    /// (or a producer that forgot to wrap `write_head`) produced a `write_head`
    /// past the end of the ring. `drain()` then spun forever, because `rh` is
    /// always reduced modulo capacity and could never equal `wh`
    /// (audit 2026-07, P2-2).
    fn header_is_sane(&self) -> bool {
        if self.capacity == 0 {
            return false;
        }
        let wh = self.write_head() as usize;
        let rh = self.read_head() as usize;
        wh < self.capacity && rh < self.capacity
    }

    // -- atomic accessors ---------------------------------------------------

    fn write_head(&self) -> u32 {
        // SAFETY: offset 0 is a u32 written atomically by the producer.
        unsafe {
            let atom = &*(self.base as *const AtomicU32);
            atom.load(Ordering::Acquire)
        }
    }

    fn read_head(&self) -> u32 {
        // SAFETY: offset 4 is a u32 written atomically by the consumer.
        unsafe {
            let atom = &*(self.base.add(4) as *const AtomicU32);
            atom.load(Ordering::Relaxed)
        }
    }

    fn set_read_head(&self, value: u32) {
        // SAFETY: offset 4 is a u32 written atomically by the consumer.
        unsafe {
            let atom = &*(self.base.add(4) as *const AtomicU32);
            atom.store(value, Ordering::Release);
        }
    }

    fn data_ptr(&self) -> *const u8 {
        // SAFETY: `self.base` points to an allocated buffer of at least `HEADER_SIZE + self.capacity` bytes.
        unsafe { self.base.add(HEADER_SIZE) }
    }

    // -- data helpers -------------------------------------------------------

    /// Read a single byte from the circular data region at the given absolute
    /// offset (which will be wrapped modulo capacity).
    fn read_byte(&self, offset: usize) -> u8 {
        let wrapped = offset % self.capacity;
        // SAFETY: `wrapped < self.capacity`, so `data_ptr().add(wrapped)` stays within the ring buffer data region.
        unsafe { *self.data_ptr().add(wrapped) }
    }

    /// Read `len` contiguous bytes from the circular data region starting at
    /// `offset`, handling wrap-around transparently.
    fn read_bytes(&self, offset: usize, len: usize) -> Vec<u8> {
        let mut buf = Vec::with_capacity(len);
        for i in 0..len {
            buf.push(self.read_byte(offset + i));
        }
        buf
    }

    // -- public API ---------------------------------------------------------

    /// How many unread bytes are available in the buffer right now?
    /// NOTE: `write_head == read_head` means EMPTY, so the usable capacity is
    /// `capacity - 1` bytes: a producer that writes exactly `capacity` bytes
    /// wraps `write_head` onto `read_head` and the whole buffer reads as empty.
    /// The producer must never fill the final byte.
    pub fn available(&self) -> usize {
        if self.capacity == 0 {
            return 0;
        }
        let wh = self.write_head() as usize;
        let rh = self.read_head() as usize;
        if wh >= self.capacity || rh >= self.capacity {
            return 0;
        }
        if wh >= rh {
            wh - rh
        } else {
            self.capacity - rh + wh
        }
    }

    /// Read **all** available commands and advance `read_head` atomically.
    ///
    /// Returns an empty `Vec` when no data is available.
    pub fn drain(&mut self) -> Vec<Command> {
        let mut commands = Vec::new();
        // Reject an inconsistent header instead of spinning forever or dividing
        // by a zero capacity (audit 2026-07, P2-2).
        if !self.header_is_sane() {
            return commands;
        }
        let mut rh = self.read_head() as usize;
        let wh = self.write_head() as usize;

        while rh != wh {
            // 1. Read command type byte.
            let type_byte = self.read_byte(rh);
            let cmd_type = match CommandType::from_u8(type_byte) {
                Some(ct) => ct,
                None => {
                    // Unknown opcode: its length is unknown, so the stream
                    // cannot be reframed. Resynchronise by jumping to
                    // `write_head` and record what was thrown away.
                    //
                    // Previously this `break`-ed BEFORE advancing `rh`, then
                    // wrote the unchanged read head back — parking the consumer
                    // on the bad byte forever. Every later drain re-read it and
                    // broke again: the engine went permanently deaf
                    // (audit 2026-07, P2-2).
                    let lost = if wh >= rh { wh - rh } else { self.capacity - rh + wh };
                    self.dropped_bytes = self.dropped_bytes.saturating_add(lost);
                    rh = wh;
                    break;
                }
            };

            let msg_size = cmd_type.message_size();

            // Make sure the full message is actually available.
            let avail = if wh >= rh {
                wh - rh
            } else {
                self.capacity - rh + wh
            };
            if avail < msg_size {
                break; // Incomplete message — wait for producer.
            }

            // 2. Read entity_id (4 bytes, little-endian) right after cmd_type.
            let id_bytes = self.read_bytes(rh + 1, 4);
            let entity_id = u32::from_le_bytes([
                id_bytes[0],
                id_bytes[1],
                id_bytes[2],
                id_bytes[3],
            ]);

            // 3. Read payload.
            let payload_size = cmd_type.payload_size();
            let mut payload = [0u8; 16];
            if payload_size > 0 {
                let raw = self.read_bytes(rh + 5, payload_size);
                payload[..payload_size].copy_from_slice(&raw);
            }

            commands.push(Command {
                cmd_type,
                entity_id,
                payload,
            });

            rh = (rh + msg_size) % self.capacity;
        }

        // Advance read_head atomically so the producer can reclaim space.
        self.set_read_head(rh as u32);

        commands
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// Helper: allocate a properly laid-out buffer on the heap and return the
    /// raw pointer together with the owning `Vec` (so it won't be dropped).
    fn make_buffer(capacity: usize) -> (Vec<u8>, *mut u8) {
        let total = HEADER_SIZE + capacity; // header + data
        let mut buf = vec![0u8; total];
        // Write capacity at offset 8 (little-endian).
        let cap_bytes = (capacity as u32).to_le_bytes();
        buf[8..12].copy_from_slice(&cap_bytes);
        let ptr = buf.as_mut_ptr();
        (buf, ptr)
    }

    /// Write a raw write_head value into the buffer header.
    fn set_write_head(buf: &mut [u8], value: u32) {
        let bytes = value.to_le_bytes();
        buf[0..4].copy_from_slice(&bytes);
    }

    /// Write raw bytes into the data region starting at `offset`.
    fn write_data(buf: &mut [u8], offset: usize, data: &[u8]) {
        let start = HEADER_SIZE + offset;
        buf[start..start + data.len()].copy_from_slice(data);
    }

    // -- Tests --------------------------------------------------------------

    #[test]
    fn empty_buffer_drains_nothing() {
        let (buf, ptr) = make_buffer(64);
        let mut consumer = unsafe { RingBufferConsumer::new(ptr, 64) };
        let commands = consumer.drain();
        assert!(commands.is_empty());
        // Keep buf alive.
        drop(buf);
    }

    #[test]
    fn reads_spawn_command() {
        let (mut buf, ptr) = make_buffer(64);

        // SpawnEntity (type=1) for entity 42.  Message size = 6 (1 cmd + 4 entity_id + 1 payload).
        let entity_id: u32 = 42;
        let mut msg = vec![1u8]; // cmd_type
        msg.extend_from_slice(&entity_id.to_le_bytes());
        msg.push(0); // 3D flag (payload byte)
        write_data(&mut buf, 0, &msg);
        set_write_head(&mut buf, msg.len() as u32);

        let mut consumer = unsafe { RingBufferConsumer::new(ptr, 64) };
        let commands = consumer.drain();
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].cmd_type, CommandType::SpawnEntity);
        assert_eq!(commands[0].entity_id, 42);
        assert_eq!(commands[0].payload[0], 0); // 3D
    }

    #[test]
    fn reads_spawn_2d_command() {
        let (mut buf, ptr) = make_buffer(64);

        // SpawnEntity (type=1) for entity 7 with 2D flag.
        let entity_id: u32 = 7;
        let mut msg = vec![1u8]; // cmd_type
        msg.extend_from_slice(&entity_id.to_le_bytes());
        msg.push(1); // 2D flag
        write_data(&mut buf, 0, &msg);
        set_write_head(&mut buf, msg.len() as u32);

        let mut consumer = unsafe { RingBufferConsumer::new(ptr, 64) };
        let commands = consumer.drain();
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].cmd_type, CommandType::SpawnEntity);
        assert_eq!(commands[0].entity_id, 7);
        assert_eq!(commands[0].payload[0], 1); // 2D
    }

    #[test]
    fn reads_position_command_with_payload() {
        let (mut buf, ptr) = make_buffer(128);

        // SetPosition (type=3) for entity 7, payload = 3 x f32.
        let entity_id: u32 = 7;
        let x: f32 = 1.0;
        let y: f32 = 2.0;
        let z: f32 = 3.0;
        let mut msg = vec![3u8];
        msg.extend_from_slice(&entity_id.to_le_bytes());
        msg.extend_from_slice(&x.to_le_bytes());
        msg.extend_from_slice(&y.to_le_bytes());
        msg.extend_from_slice(&z.to_le_bytes());
        write_data(&mut buf, 0, &msg);
        set_write_head(&mut buf, msg.len() as u32);

        let mut consumer = unsafe { RingBufferConsumer::new(ptr, 128) };
        let commands = consumer.drain();

        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].cmd_type, CommandType::SetPosition);
        assert_eq!(commands[0].entity_id, 7);

        // Verify payload contains the three floats.
        let px = f32::from_le_bytes(commands[0].payload[0..4].try_into().unwrap());
        let py = f32::from_le_bytes(commands[0].payload[4..8].try_into().unwrap());
        let pz = f32::from_le_bytes(commands[0].payload[8..12].try_into().unwrap());
        assert_eq!((px, py, pz), (1.0, 2.0, 3.0));
    }

    #[test]
    fn reads_multiple_commands() {
        let (mut buf, ptr) = make_buffer(256);

        let mut offset = 0usize;

        // Command 1: SpawnEntity for entity 1 (6 bytes: 1 cmd + 4 id + 1 payload).
        let mut msg1 = vec![1u8];
        msg1.extend_from_slice(&1u32.to_le_bytes());
        msg1.push(0); // 3D flag
        write_data(&mut buf, offset, &msg1);
        offset += msg1.len();

        // Command 2: DespawnEntity for entity 2 (5 bytes).
        let mut msg2 = vec![2u8];
        msg2.extend_from_slice(&2u32.to_le_bytes());
        write_data(&mut buf, offset, &msg2);
        offset += msg2.len();

        // Command 3: SetScale for entity 3 (5 + 12 = 17 bytes).
        let mut msg3 = vec![5u8];
        msg3.extend_from_slice(&3u32.to_le_bytes());
        msg3.extend_from_slice(&1.0f32.to_le_bytes());
        msg3.extend_from_slice(&1.0f32.to_le_bytes());
        msg3.extend_from_slice(&1.0f32.to_le_bytes());
        write_data(&mut buf, offset, &msg3);
        offset += msg3.len();

        set_write_head(&mut buf, offset as u32);

        let mut consumer = unsafe { RingBufferConsumer::new(ptr, 256) };
        let commands = consumer.drain();

        assert_eq!(commands.len(), 3);
        assert_eq!(commands[0].cmd_type, CommandType::SpawnEntity);
        assert_eq!(commands[0].entity_id, 1);
        assert_eq!(commands[1].cmd_type, CommandType::DespawnEntity);
        assert_eq!(commands[1].entity_id, 2);
        assert_eq!(commands[2].cmd_type, CommandType::SetScale);
        assert_eq!(commands[2].entity_id, 3);
    }

    // -- parse_commands tests ------------------------------------------------

    #[test]
    fn parse_commands_reads_spawn() {
        let mut data = Vec::new();
        data.push(CommandType::SpawnEntity as u8);
        data.extend_from_slice(&42u32.to_le_bytes());
        data.push(0); // 3D flag (1 byte payload)

        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SpawnEntity);
        assert_eq!(cmds[0].entity_id, 42);
        assert_eq!(cmds[0].payload[0], 0); // 3D
    }

    #[test]
    fn parse_commands_reads_spawn_2d() {
        let mut data = Vec::new();
        data.push(CommandType::SpawnEntity as u8);
        data.extend_from_slice(&7u32.to_le_bytes());
        data.push(1); // 2D flag

        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SpawnEntity);
        assert_eq!(cmds[0].entity_id, 7);
        assert_eq!(cmds[0].payload[0], 1); // 2D
    }

    #[test]
    fn parse_commands_reads_position_payload() {
        let mut data = Vec::new();
        data.push(CommandType::SetPosition as u8);
        data.extend_from_slice(&7u32.to_le_bytes());
        data.extend_from_slice(&1.0f32.to_le_bytes());
        data.extend_from_slice(&2.0f32.to_le_bytes());
        data.extend_from_slice(&3.0f32.to_le_bytes());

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
        let mut data = Vec::new();
        // Spawn entity 1 (6 bytes: 1 cmd + 4 id + 1 payload)
        data.push(CommandType::SpawnEntity as u8);
        data.extend_from_slice(&1u32.to_le_bytes());
        data.push(0); // 3D flag
        // Despawn entity 2 (5 bytes: 1 cmd + 4 id)
        data.push(CommandType::DespawnEntity as u8);
        data.extend_from_slice(&2u32.to_le_bytes());

        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 2);
        assert_eq!(cmds[0].entity_id, 1);
        assert_eq!(cmds[1].cmd_type, CommandType::DespawnEntity);
        assert_eq!(cmds[1].entity_id, 2);
    }

    #[test]
    fn parse_commands_handles_incomplete() {
        // Only 3 bytes — not enough for a full command (need 5 minimum for Noop/Despawn, 6 for Spawn)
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
        let mut data = Vec::new();
        data.push(CommandType::SetTextureLayer as u8);
        data.extend_from_slice(&5u32.to_le_bytes());       // entity_id = 5
        data.extend_from_slice(&0x0002_000Au32.to_le_bytes()); // tier 2, layer 10
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetTextureLayer);
        assert_eq!(cmds[0].entity_id, 5);
        let packed = u32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        assert_eq!(packed, 0x0002_000A);
    }

    #[test]
    fn parse_set_mesh_handle() {
        // cmd=8, entity_id=1, payload=42u32 LE
        let data = [
            8, 1, 0, 0, 0, // cmd + entity_id
            42, 0, 0, 0,    // mesh handle u32 LE
        ];
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetMeshHandle);
        assert_eq!(cmds[0].entity_id, 1);
        let handle = u32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        assert_eq!(handle, 42);
    }

    #[test]
    fn parse_set_render_primitive() {
        // cmd=9, entity_id=2, payload=1u8 padded to 4 bytes
        let data = [
            9, 2, 0, 0, 0, // cmd + entity_id
            1, 0, 0, 0,     // render primitive u8 padded to u32
        ];
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetRenderPrimitive);
        assert_eq!(cmds[0].entity_id, 2);
        assert_eq!(cmds[0].payload[0], 1);
    }

    #[test]
    fn parse_set_parent() {
        // cmd=10, entity_id=5, payload=parent_id=3 (u32 LE)
        let data = [
            10, 5, 0, 0, 0, // cmd + entity_id
            3, 0, 0, 0,      // parent entity id
        ];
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
    fn drain_advances_read_head() {
        let (mut buf, ptr) = make_buffer(64);

        // Write a Noop command (5 bytes).
        let mut msg = vec![0u8]; // Noop
        msg.extend_from_slice(&0u32.to_le_bytes());
        write_data(&mut buf, 0, &msg);
        set_write_head(&mut buf, msg.len() as u32);

        let mut consumer = unsafe { RingBufferConsumer::new(ptr, 64) };

        // Before drain, read_head should be 0.
        assert_eq!(consumer.read_head(), 0);

        let commands = consumer.drain();
        assert_eq!(commands.len(), 1);

        // After drain, read_head should have advanced by the message size (5).
        assert_eq!(consumer.read_head(), 5);

        // A second drain should yield nothing.
        let commands2 = consumer.drain();
        assert!(commands2.is_empty());
    }

    #[test]
    fn parse_set_listener_position() {
        let mut data = Vec::new();
        data.push(CommandType::SetListenerPosition as u8);
        data.extend_from_slice(&0u32.to_le_bytes()); // entity_id = 0 (sentinel)
        data.extend_from_slice(&1.5f32.to_le_bytes()); // x
        data.extend_from_slice(&2.5f32.to_le_bytes()); // y
        data.extend_from_slice(&3.5f32.to_le_bytes()); // z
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
        let mut data = Vec::new();
        data.push(CommandType::SetRotation2D as u8);
        data.extend_from_slice(&42u32.to_le_bytes());
        data.extend_from_slice(&std::f32::consts::FRAC_PI_4.to_le_bytes());
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetRotation2D);
        assert_eq!(cmds[0].entity_id, 42);
        let angle = f32::from_le_bytes(cmds[0].payload[0..4].try_into().unwrap());
        assert!((angle - std::f32::consts::FRAC_PI_4).abs() < 1e-7);
    }

    #[test]
    fn parse_set_transparent() {
        // cmd=15, entity_id=99, payload=1 byte
        let data = [
            15, 99, 0, 0, 0, // cmd + entity_id
            1,                // transparent flag
        ];
        let cmds = parse_commands(&data);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].cmd_type, CommandType::SetTransparent);
        assert_eq!(cmds[0].entity_id, 99);
        assert_eq!(cmds[0].payload[0], 1);
    }

    #[test]
    fn parse_set_depth() {
        let mut data = Vec::new();
        data.push(CommandType::SetDepth as u8);
        data.extend_from_slice(&7u32.to_le_bytes());
        data.extend_from_slice(&5.0f32.to_le_bytes());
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
        assert_eq!(cmd_type.message_size(), 6); // 1 cmd + 4 entity_id + 1 payload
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
            let ct = CommandType::from_u8(v)
                .unwrap_or_else(|| panic!("discriminant {v} has no from_u8 arm"));
            assert!(
                ct.payload_size() <= 16,
                "{ct:?} payload {} exceeds the 16-byte wire limit",
                ct.payload_size()
            );
            assert_eq!(ct.message_size(), 5 + ct.payload_size());
        }
    }

    #[test]
    fn set_gravity_protocol_entry_matches_wire_contract() {
        assert_eq!(CommandType::from_u8(57), Some(CommandType::SetGravity));
        assert_eq!(CommandType::SetGravity.payload_size(), 8);
        assert_eq!(CommandType::SetGravity.message_size(), 13);
    }

    #[test]
    fn set_visible_protocol_entry_matches_wire_contract() {
        assert_eq!(CommandType::from_u8(58), Some(CommandType::SetVisible));
        assert_eq!(CommandType::SetVisible.payload_size(), 1);
        assert_eq!(CommandType::SetVisible.message_size(), 6);
    }

    #[test]
    fn create_segment_collider_protocol_entry_matches_wire_contract() {
        assert_eq!(CommandType::from_u8(59), Some(CommandType::CreateSegmentCollider));
        assert_eq!(CommandType::CreateSegmentCollider.payload_size(), 16);
        assert_eq!(CommandType::CreateSegmentCollider.message_size(), 21);
    }

    #[test]
    fn reset_forces_and_add_torque_protocol_entries_match_wire_contract() {
        assert_eq!(MAX_COMMAND_TYPE, 62);
        assert_eq!(CommandType::from_u8(60), Some(CommandType::ResetForces));
        assert_eq!(CommandType::ResetForces.payload_size(), 0);
        assert_eq!(CommandType::ResetForces.message_size(), 5);
        assert!(CommandType::ResetForces.is_physics_only());
        assert!(!CommandType::ResetForces.is_engine_level());

        assert_eq!(CommandType::from_u8(61), Some(CommandType::AddTorque));
        assert_eq!(CommandType::AddTorque.payload_size(), 4);
        assert_eq!(CommandType::AddTorque.message_size(), 9);
        assert!(CommandType::AddTorque.is_physics_only());
        assert!(!CommandType::AddTorque.is_engine_level());
    }
}
