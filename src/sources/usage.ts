import type { Message, Usage, UsageCache } from "../core/types.ts";
import { type FlatCounts, usageFrom } from "./parsing.ts";

/** A count the hold only reads, nested `cache` included. */
type CountView = Readonly<Omit<Usage, "cache">> & { readonly cache?: Readonly<UsageCache> };

/** What the hold reads of a message: whether it is a reply, and what it already counts. */
type Held = Readonly<Pick<Message, "role">> & { readonly usage?: CountView };

/**
 * A count as plain numbers.
 * @param usage - The count.
 * @returns {FlatCounts} Its numbers, zero where a field is absent.
 */
function flat(usage: CountView): FlatCounts {
  const { input, output, cache, reasoning = 0 } = usage;
  return { input, output, read: cache?.read ?? 0, write: cache?.write ?? 0, reasoning };
}

/**
 * Two counts as one, for a reply that answers for more than one request.
 * @param left - What the reply already counts.
 * @param right - The request it takes on.
 * @returns {Usage | undefined} The sum.
 */
function added(left: CountView, right: CountView): Usage | undefined {
  const [a, b] = [flat(left), flat(right)];
  return usageFrom({
    input: a.input + b.input,
    output: a.output + b.output,
    read: a.read + b.read,
    write: a.write + b.write,
    reasoning: a.reasoning + b.reasoning,
  });
}

/**
 * Keeps the latest reply back until the next one, for a harness that writes a request's
 * count after the reply. A request that left no message of its own, like Codex's empty
 * last word, lands on the reply before it, but never across a user turn.
 * Messages come out in the order they went in.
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
    if (message.role === "user") return [...this.release(), message];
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
  count(usage: CountView | undefined): void {
    const reply = this.#reply;
    if (!usage || !reply) return;
    Object.assign(reply, {
      usage: reply.usage ? added(reply.usage, usage) : added(usage, { input: 0, output: 0 }),
    });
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
