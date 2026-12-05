import type { Message, Usage } from "../core/types.ts";

/** What the hold reads of a message: whether it is a reply, and what it already counts. */
type Held = Readonly<Pick<Message, "role">> & { readonly usage?: Readonly<Usage> };

/**
 * Two counts as one, for a reply that answers for more than one request.
 * @param left - What the reply already counts.
 * @param right - The request it takes on.
 * @returns {Usage} The sum. An optional field stays out while both lack it.
 */
function added(left: Readonly<Usage>, right: Readonly<Usage>): Usage {
  const sum: Usage = { input: left.input + right.input, output: left.output + right.output };
  for (const key of ["cacheRead", "cacheWrite", "reasoning"] as const) {
    const count = (left[key] ?? 0) + (right[key] ?? 0);
    if (count) sum[key] = count;
  }
  return sum;
}

/**
 * Keeps the latest reply back until the next one, for a harness that writes a request's
 * count after the reply. A request that left no message of its own, like Codex's empty
 * last word, lands on the reply before it. Messages come out in the order they went in.
 */
export class ReplyHold<T extends Held> {
  #held: T[] = [];
  #reply: T | undefined;

  /**
   * Takes the next message.
   * @param message - Next message in native order.
   * @returns {T[]} What it lets out: everything held when a new reply starts.
   */
  take(message: T): T[] {
    if (message.role !== "assistant") {
      if (!this.#reply) return [message];
      this.#held.push(message);
      return [];
    }
    const out = this.release();
    this.#held.push(message);
    this.#reply = message;
    return out;
  }

  /**
   * Adds a request's tokens to the held reply. With nothing held there is nowhere to put them.
   * @param usage - The request's tokens, if it counted any.
   */
  count(usage: Readonly<Usage> | undefined): void {
    const reply = this.#reply;
    if (!usage || !reply) return;
    Object.assign(reply, { usage: reply.usage ? added(reply.usage, usage) : { ...usage } });
  }

  /**
   * Lets everything out, for the end of a read.
   * @returns {T[]} What it held, in order.
   */
  release(): T[] {
    const out = this.#held;
    this.#held = [];
    this.#reply = undefined;
    return out;
  }
}
