/** Just enough protobuf to read Antigravity's steps. */

/** One field as it sits on the wire: a number for a varint, bytes when length-delimited. */
export interface WireField {
  readonly number: number;
  readonly value: unknown;
}

const UTF8 = new TextDecoder();

/** Byte widths of the fixed wire types, skipped unread. */
const FIXED: Readonly<Record<number, number>> = { 1: 8, 5: 4 };

/**
 * Splits one encoded message into its fields, in wire order.
 * @param bytes - The encoded message; anything other than a `Uint8Array` has no fields.
 * @returns {WireField[]} The fields, or none when the bytes don't parse as protobuf.
 */
export function wireFields(bytes: unknown): WireField[] {
  if (!(bytes instanceof Uint8Array)) return [];
  let at = 0;
  const varint = (): number => {
    let value = 0;
    let scale = 1;
    for (let read = 0; read < 10; read += 1) {
      const byte = bytes[at];
      if (byte === undefined) throw new RangeError("varint runs past the end");
      at += 1;
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 0x80;
    }
    throw new RangeError("varint longer than ten bytes");
  };
  const valueOf = (type: number): unknown => {
    if (type === 0) return varint();
    const width = type === 2 ? varint() : FIXED[type];
    if (width === undefined || at + width > bytes.length) throw new RangeError("bad field");
    at += width;
    return type === 2 ? bytes.subarray(at - width, at) : undefined;
  };
  const fields: WireField[] = [];
  try {
    while (at < bytes.length) {
      const key = varint();
      if (key < 8) return [];
      fields.push({ number: Math.floor(key / 8), value: valueOf(key % 8) });
    }
  } catch {
    return [];
  }
  return fields;
}

/**
 * Every value one field number carries, since a repeated field shows up once per element.
 * @param fields - A decoded message.
 * @param number - Field number.
 * @returns {unknown[]} The values in wire order.
 */
function values(fields: readonly WireField[], number: number): unknown[] {
  return fields.flatMap((field) => (field.number === number ? [field.value] : []));
}

/**
 * A nested message. Several copies merge, as protobuf merges them.
 * @param fields - The parent message.
 * @param number - Field number of the child.
 * @returns {WireField[]} The child's fields, none when it is absent.
 */
export function wireMessage(fields: readonly WireField[], number: number): WireField[] {
  return values(fields, number).flatMap(wireFields);
}

/**
 * The elements of a repeated message field.
 * @param fields - The parent message.
 * @param number - Field number.
 * @returns {WireField[][]} One decoded message per element.
 */
export function wireMessages(fields: readonly WireField[], number: number): WireField[][] {
  return values(fields, number).map(wireFields);
}

/**
 * A string field. The last copy wins, as it does in protobuf.
 * @param fields - The message.
 * @param number - Field number.
 * @returns {string | undefined} The text, or nothing when it is absent or empty.
 */
export function wireText(fields: readonly WireField[], number: number): string | undefined {
  const value = values(fields, number).at(-1);
  return value instanceof Uint8Array ? UTF8.decode(value) || undefined : undefined;
}

/**
 * A varint field: an integer, an enum or a bool. The last copy wins.
 * @param fields - The message.
 * @param number - Field number.
 * @returns {number | undefined} The value, or nothing when it is absent.
 */
export function wireNumber(fields: readonly WireField[], number: number): number | undefined {
  const value = values(fields, number).at(-1);
  return typeof value === "number" ? value : undefined;
}
