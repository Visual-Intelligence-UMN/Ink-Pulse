/**
 * Minimal pickle (protocol 2-4) reader for the HALIE dialogue traces. Python objects become plain
 * objects with a `__cls` field; tuples/lists become arrays; datetimes stay as {__cls, args}.
 * Only the opcodes that appear in those files are implemented; anything else throws.
 */
const MARK = Symbol("mark");

export function unpickle(buf: Uint8Array): any {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  let i = 0;
  const stack: any[] = [];
  const memo: any[] = [];
  const popMark = () => {
    const j = stack.lastIndexOf(MARK);
    if (j < 0) throw new Error("no mark");
    const items = stack.slice(j + 1);
    stack.length = j;
    return items;
  };
  const read = (n: number) => { const s = b.subarray(i, i + n); i += n; return s; };
  while (i < b.length) {
    const op = b[i++];
    switch (op) {
      case 0x80: i += 1; break; // PROTO
      case 0x95: i += 8; break; // FRAME
      case 0x8c: { const n = b[i++]; stack.push(read(n).toString("utf8")); break; } // SHORT_BINUNICODE
      case 0x58: { const n = b.readUInt32LE(i); i += 4; stack.push(read(n).toString("utf8")); break; } // BINUNICODE
      case 0x8d: { const n = Number(b.readBigUInt64LE(i)); i += 8; stack.push(read(n).toString("utf8")); break; }
      case 0x43: { const n = b[i++]; stack.push(Buffer.from(read(n))); break; } // SHORT_BINBYTES
      case 0x42: { const n = b.readUInt32LE(i); i += 4; stack.push(Buffer.from(read(n))); break; }
      case 0x94: memo.push(stack[stack.length - 1]); break; // MEMOIZE
      case 0x71: memo[b[i++]] = stack[stack.length - 1]; break; // BINPUT
      case 0x72: memo[b.readUInt32LE(i)] = stack[stack.length - 1]; i += 4; break; // LONG_BINPUT
      case 0x68: stack.push(memo[b[i++]]); break; // BINGET
      case 0x6a: stack.push(memo[b.readUInt32LE(i)]); i += 4; break; // LONG_BINGET
      case 0x5d: stack.push([]); break; // EMPTY_LIST
      case 0x7d: stack.push({}); break; // EMPTY_DICT
      case 0x29: stack.push([]); break; // EMPTY_TUPLE
      case 0x28: stack.push(MARK); break;
      case 0x61: { const v = stack.pop(); stack[stack.length - 1].push(v); break; } // APPEND
      case 0x65: { const it = popMark(); stack[stack.length - 1].push(...it); break; } // APPENDS
      case 0x73: { const v = stack.pop(), k = stack.pop(); stack[stack.length - 1][k] = v; break; } // SETITEM
      case 0x75: { const it = popMark(); const d = stack[stack.length - 1]; for (let j = 0; j < it.length; j += 2) d[it[j]] = it[j + 1]; break; } // SETITEMS
      case 0x74: stack.push(popMark()); break; // TUPLE
      case 0x85: stack.push([stack.pop()]); break;
      case 0x86: { const y = stack.pop(), x = stack.pop(); stack.push([x, y]); break; }
      case 0x87: { const z = stack.pop(), y = stack.pop(), x = stack.pop(); stack.push([x, y, z]); break; }
      case 0x4e: stack.push(null); break; // NONE
      case 0x88: stack.push(true); break;
      case 0x89: stack.push(false); break;
      case 0x4b: stack.push(b[i++]); break; // BININT1
      case 0x4d: stack.push(b.readUInt16LE(i)); i += 2; break; // BININT2
      case 0x4a: stack.push(b.readInt32LE(i)); i += 4; break; // BININT
      case 0x47: stack.push(b.readDoubleBE(i)); i += 8; break; // BINFLOAT
      case 0x8a: { const n = b[i++]; let v = 0n; for (let k = n - 1; k >= 0; k--) v = (v << 8n) | BigInt(b[i + k]); if (n && b[i + n - 1] & 0x80) v -= 1n << BigInt(8 * n); i += n; stack.push(Number(v)); break; } // LONG1
      case 0x93: { const name = stack.pop(), mod = stack.pop(); stack.push({ __global: mod + "." + name }); break; } // STACK_GLOBAL
      case 0x63: { const e1 = b.indexOf(0x0a, i); const mod = b.toString("utf8", i, e1); i = e1 + 1; const e2 = b.indexOf(0x0a, i); const nm = b.toString("utf8", i, e2); i = e2 + 1; stack.push({ __global: mod + "." + nm }); break; }
      case 0x81: { const args = stack.pop(); const cls = stack.pop(); stack.push({ __cls: cls.__global, __args: args }); break; } // NEWOBJ
      case 0x52: { const args = stack.pop(); const fn = stack.pop(); stack.push({ __cls: fn.__global, args }); break; } // REDUCE
      case 0x62: { // BUILD
        const st = stack.pop(); const obj = stack[stack.length - 1];
        if (st && typeof st === "object" && !Array.isArray(st)) Object.assign(obj, st);
        else if (Array.isArray(st) && st.length === 2) { if (st[0]) Object.assign(obj, st[0]); if (st[1]) Object.assign(obj, st[1]); }
        break;
      }
      case 0x8f: stack.push(new Set()); break; // EMPTY_SET
      case 0x90: { const it = popMark(); const s = stack[stack.length - 1] as Set<any>; it.forEach((x) => s.add(x)); break; } // ADDITEMS
      case 0x30: stack.pop(); break; // POP
      case 0x32: stack.push(stack[stack.length - 1]); break; // DUP
      case 0x2e: return stack.pop(); // STOP
      default: throw new Error("unsupported pickle opcode 0x" + op.toString(16) + " at " + (i - 1));
    }
  }
  throw new Error("pickle ended without STOP");
}
