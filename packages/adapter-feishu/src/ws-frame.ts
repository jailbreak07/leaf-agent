// Feishu pbbp2.proto, https://github.com/larksuite/oapi-sdk-go/blob/v3_main/ws/pbbp2.pb.go
// Node's native WebSocket supplies binary messages. Only Frame and its nested
// Header are needed here. protobufjs and ws are optional transitive dependencies.
export interface FeishuFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: [string, string][];
  encoding?: string;
  payloadType?: string;
  payload: Buffer;
  logIdNew?: string;
}

const MAX_BYTES = 4 * 1024 * 1024;

function invalid(): never {
  throw new Error('Invalid Feishu WebSocket frame');
}

function fields(data: Buffer, visit: (id: number, value: Buffer | bigint) => void): void {
  let pos = 0;
  function varint(): bigint {
    let value = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const byte = data[pos++];
      if (byte === undefined || (shift === 63n && byte > 1)) invalid();
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
    return invalid();
  }
  while (pos < data.length) {
    const tag = Number(varint());
    if (tag < 8 || tag > 0xffffffff) invalid();
    const wire = tag & 7;
    const id = tag >>> 3;
    if (wire === 0) {
      visit(id, varint());
    } else {
      const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : invalid();
      if (size > data.length - pos) invalid();
      if (wire === 2) visit(id, data.subarray(pos, pos + size));
      pos += size;
    }
  }
}

export function decodeFrame(data: Buffer): FeishuFrame {
  if (data.length > MAX_BYTES) invalid();
  const frame: FeishuFrame = {
    seqId: 0n, logId: 0n, service: 0, method: 0, headers: [], payload: Buffer.alloc(0),
  };
  let required = 0;
  fields(data, (id, value) => {
    if (id <= 4) {
      if (typeof value !== 'bigint') invalid();
      required |= 1 << (id - 1);
      if (id === 1) frame.seqId = value;
      if (id === 2) frame.logId = value;
      if (id === 3) frame.service = Number(BigInt.asIntN(32, value));
      if (id === 4) frame.method = Number(BigInt.asIntN(32, value));
    } else if (id <= 9) {
      if (typeof value === 'bigint') invalid();
      if (id === 5) {
        if (frame.headers.length >= 128 || value.length > 16_384) invalid();
        let key = '', val = '';
        fields(value, (field, bytes) => {
          if (typeof bytes === 'bigint') return;
          if (field === 1) key = bytes.toString();
          if (field === 2) val = bytes.toString();
        });
        frame.headers.push([key, val]);
      }
      if (id === 6) frame.encoding = value.toString();
      if (id === 7) frame.payloadType = value.toString();
      if (id === 8) frame.payload = value;
      if (id === 9) frame.logIdNew = value.toString();
    }
  });
  if (required !== 15) invalid();
  return frame;
}

function encodeVarint(n: bigint): number[] {
  const bytes = [];
  let rest = BigInt.asUintN(64, n);
  while (rest >= 128n) {
    bytes.push(Number(rest & 127n) | 128);
    rest >>= 7n;
  }
  bytes.push(Number(rest));
  return bytes;
}

function bytes(id: number, value: string | Buffer): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value) : value;
  return Buffer.concat([Buffer.from([id * 8 + 2, ...encodeVarint(BigInt(data.length))]), data]);
}

export function encodeFrame(frame: FeishuFrame): Buffer {
  const parts: Buffer[] = [Buffer.from([
    8, ...encodeVarint(frame.seqId), 16, ...encodeVarint(frame.logId),
    24, ...encodeVarint(BigInt(frame.service)), 32, ...encodeVarint(BigInt(frame.method)),
  ])];
  for (const [key, value] of frame.headers) {
    parts.push(bytes(5, Buffer.concat([bytes(1, key), bytes(2, value)])));
  }
  if (frame.encoding !== undefined) parts.push(bytes(6, frame.encoding));
  if (frame.payloadType !== undefined) parts.push(bytes(7, frame.payloadType));
  if (frame.payload.length) parts.push(bytes(8, frame.payload));
  if (frame.logIdNew !== undefined) parts.push(bytes(9, frame.logIdNew));
  return Buffer.concat(parts);
}

// Fragment indices start at zero. Only the fragment completing a message gets
// an ACK. Keep the budget per connection, including out-of-order messages.
export class FeishuFragments {
  private readonly pending = new Map<string, { expires: number; parts: Array<Buffer | undefined>; size: number }>();
  private buffered = 0;

  collect(headers: Map<string, string>, payload: Buffer, now: number): Buffer | null {
    for (const [key, item] of this.pending) {
      if (now >= item.expires) {
        this.pending.delete(key);
        this.buffered -= item.size;
      }
    }
    const sum = Number(headers.get('sum') ?? 1);
    const seq = Number(headers.get('seq') ?? 0);
    if (!Number.isInteger(sum) || sum < 1 || sum > 256 || !Number.isInteger(seq) || seq < 0 || seq >= sum) invalid();
    if (sum === 1) return payload;
    const id = headers.get('message_id');
    if (!id) invalid();
    let item = this.pending.get(id);
    if (!item) {
      if (this.pending.size >= 64) invalid();
      item = { expires: now + 30_000, parts: Array(sum).fill(undefined), size: 0 };
      this.pending.set(id, item);
    }
    if (item.parts.length !== sum) invalid();
    if (!item.parts[seq]) {
      if (this.buffered + payload.length > MAX_BYTES) invalid();
      item.parts[seq] = Buffer.from(payload);
      item.size += payload.length;
      this.buffered += payload.length;
    }
    if (item.parts.includes(undefined)) return null;
    this.pending.delete(id);
    this.buffered -= item.size;
    return Buffer.concat(item.parts as Buffer[]);
  }
}
