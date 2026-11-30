/** What a call holds while it runs: an ordinary pass, or the one trial after a cool-down. */
export type Permit = "closed" | "trial";

/**
 * Counts calls, not attempts. One client owns one breaker. `record` adds one when `failed`
 * is true and resets the count when it is false.
 */
export class CircuitBreaker {
  readonly #threshold: number;
  readonly #cooldownMs: number;
  #failures = 0;
  #openedAt: number | undefined;
  #trialRunning = false;

  constructor(threshold: number, cooldownMs: number) {
    this.#threshold = threshold;
    this.#cooldownMs = cooldownMs;
  }

  /** Returns how the call may go out, or undefined when it must go straight to the fallback. */
  admit(now: number): Permit | undefined {
    if (this.#openedAt === undefined) {
      return "closed";
    }
    if (this.#trialRunning || now - this.#openedAt < this.#cooldownMs) {
      return undefined;
    }
    this.#trialRunning = true;
    return "trial";
  }

  /** Records how an admitted call ended. */
  record(permit: Permit, failed: boolean, now: number): void {
    if (failed) {
      this.#failures += 1;
      if (permit === "trial" || (this.#openedAt === undefined && this.#failures >= this.#threshold)) {
        this.#openedAt = now;
      }
    } else {
      this.#failures = 0;
      if (permit === "trial") {
        this.#openedAt = undefined;
      }
    }
    if (permit === "trial") {
      this.#trialRunning = false;
    }
  }

  /**
   * Frees the permit of a call that sent nothing or threw, without changing the count. A
   * trial it held goes to the next call.
   */
  release(permit: Permit): void {
    if (permit === "trial") {
      this.#trialRunning = false;
    }
  }
}
