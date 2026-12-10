// ts/src/tick-sequencer.ts

/**
 * Which ticks the engine has processed, for the entity id quarantine
 * (EntityIdAllocator). Each bridge numbers the ticks it sends; Mode A/B
 * workers echo the number in `tick-done`, Mode C acknowledges synchronously.
 *
 * The contract every bridge keeps: once the engine has processed tick `s`, it
 * has consumed every command written before tick `s` was sent. A flush happens
 * at the start of `tick()`, before `send()` and before reading the post-flush
 * `head` carried by that tick, so tick `s` consumes **only** up to `head_s`
 * (never overtaking commands flushed for later ticks when a worker lags). A
 * despawn stamped at `nextSeq` is flushed before `head_{nextSeq}`, so
 * `processed.seq >= nextSeq-at-write` still proves it consumed.
 */
export class TickSequencer {
  private sent = 0;
  private processedSeq = 0;
  private processedTickCount = 0;

  /** The number the next tick will carry. */
  get nextSeq(): number {
    return this.sent + 1;
  }

  /** Numbers a tick about to be sent. */
  send(): number {
    return ++this.sent;
  }

  /** The engine finished tick `seq`; its fixed-tick count is now `tickCount`. */
  ack(seq: number | undefined, tickCount: number | undefined): void {
    if (seq === undefined || seq <= this.processedSeq) return;
    this.processedSeq = seq;
    this.processedTickCount = tickCount ?? this.processedTickCount;
  }

  /** The latest processed tick and the fixed-tick count after it. */
  get processed(): { seq: number; tickCount: number } {
    return { seq: this.processedSeq, tickCount: this.processedTickCount };
  }
}
