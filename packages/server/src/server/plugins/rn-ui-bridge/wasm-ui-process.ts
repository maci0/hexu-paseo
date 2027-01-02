// Disposable worker process for import-free Hexu UI WASM modules (ABI v1).
// Enforces zero host imports, bounded 32-bit linear memory, no start function,
// and strict message byte limits before guest code can execute.

export interface WasmUiRequest {
  module?: string;
  request: string;
}

export interface WasmUiReply {
  response?: string;
  error?: string;
}

/** Passed to the process that runs the guest. */
export const UI_GUEST_ARG = "--ui-wasm-guest";

const MAX_MODULE_BYTES = 512 * 1024;
const MAX_MESSAGE_BYTES = 512 * 1024;
const MAX_MEMORY_PAGES = 256;
const MAX_TABLE_ELEMENTS = 4096;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function checkUiWasmAbi(bytes: Uint8Array): void {
  if (bytes.byteLength <= 8 || bytes.byteLength > MAX_MODULE_BYTES) {
    throw new Error("UI WASM module is empty or exceeds 512 KiB");
  }
  let pos = 8;
  const types: string[] = [];
  const functions: number[] = [];
  const expectedSignatures = new Map([
    ["hexu_input_v1", ":i32"],
    ["hexu_eval_v1", "i32:i64"],
  ]);

  function uint(): number {
    let result = 0;
    for (let shift = 0; shift <= 28 && pos < bytes.length; shift += 7) {
      const byte = bytes[pos++]!;
      result += (byte & 127) * 2 ** shift;
      if (byte < 128) return result;
    }
    throw new Error("Invalid UI WASM integer");
  }

  function limits(max: number): void {
    const flags = uint();
    const min = uint();
    const declaredMax = flags === 1 ? uint() : -1;
    if (flags !== 1 || min > max || declaredMax > max || min > declaredMax) {
      throw new Error("UI WASM requires bounded 32-bit memory and tables");
    }
  }

  function vector(): Uint8Array {
    const size = uint();
    if (pos + size > bytes.length) throw new Error("Truncated UI WASM section");
    const vec = bytes.subarray(pos, pos + size);
    pos += size;
    return vec;
  }

  function numericTypes(): string {
    const values = vector();
    if (!values.every((value) => value >= 0x7c && value <= 0x7f)) {
      throw new Error("Expected numeric UI WASM types");
    }
    const names = ["i32", "i64", "f32", "f64"];
    return Array.from(values, (value) => names[0x7f - value]).join(",");
  }

  function checkTable(): void {
    const count = uint();
    if (count > 1) throw new Error("Too many UI WASM tables");
    if (count === 1) {
      if (bytes[pos++] !== 0x70) throw new Error("Expected funcref table");
      limits(MAX_TABLE_ELEMENTS);
    }
  }

  function checkExports(): void {
    for (let n = uint(); n > 0; n--) {
      const name = decoder.decode(vector());
      const kind = bytes[pos++]!;
      const index = uint();
      if (kind !== 0 || !expectedSignatures.has(name)) continue;
      const funcType = functions[index];
      if (funcType === undefined || types[funcType] !== expectedSignatures.get(name)) {
        throw new Error("Invalid UI WASM export signature: " + name);
      }
    }
  }

  let sawMemory = false;
  while (pos < bytes.length) {
    const id = bytes[pos++]!;
    const size = uint();
    const end = pos + size;
    if (end > bytes.length) throw new Error("Truncated UI WASM section");
    if (id === 1) {
      for (let n = uint(); n > 0; n--) {
        if (bytes[pos++] !== 0x60) throw new Error("Expected UI WASM function type");
        types.push(numericTypes() + ":" + numericTypes());
      }
    } else if (id === 2) {
      const importCount = uint();
      if (importCount > 0) {
        throw new Error("UI WASM host imports are forbidden");
      }
    } else if (id === 3) {
      for (let n = uint(); n > 0; n--) functions.push(uint());
    } else if (id === 4) {
      checkTable();
    } else if (id === 5) {
      if (uint() !== 1) throw new Error("Expected one UI WASM memory");
      limits(MAX_MEMORY_PAGES);
      sawMemory = true;
    } else if (id === 7) {
      checkExports();
    } else if (id === 8) {
      throw new Error("UI WASM start function is forbidden");
    }
    pos = end;
  }
  if (!sawMemory) throw new Error("Missing UI WASM memory section");
}

function createUiGuest(encoded: string) {
  if (typeof WebAssembly === "undefined") {
    throw new Error("WebAssembly is unavailable in the UI WASM worker");
  }
  const bytes = Buffer.from(encoded, "base64");
  const module = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(module).length > 0) {
    throw new Error("UI WASM host imports are forbidden");
  }
  checkUiWasmAbi(bytes);

  const instance = new WebAssembly.Instance(module, {});
  const { memory, hexu_input_v1: input, hexu_eval_v1: evaluate } = instance.exports;
  if (
    !(memory instanceof WebAssembly.Memory) ||
    typeof input !== "function" ||
    typeof evaluate !== "function"
  ) {
    throw new Error("Invalid UI WASM v1 exports");
  }

  function view(ptr: number, len: number, max: number): Uint8Array {
    const buffer = (memory as WebAssembly.Memory).buffer;
    if (
      !Number.isInteger(ptr) ||
      !Number.isInteger(len) ||
      ptr < 0 ||
      len < 0 ||
      len > max ||
      ptr + len > buffer.byteLength
    ) {
      throw new Error("UI WASM buffer out of bounds");
    }
    return new Uint8Array(buffer, ptr, len);
  }

  return (requestText: string): WasmUiReply => {
    const request = Buffer.from(requestText, "utf8");
    if (request.length > MAX_MESSAGE_BYTES) {
      throw new Error("UI WASM request exceeds 512 KiB");
    }
    const inputPtr = (input as () => number)();
    const dest = view(inputPtr, request.length, MAX_MESSAGE_BYTES);
    dest.set(request);
    const packed: unknown = (evaluate as (len: number) => unknown)(request.length);
    if (typeof packed !== "bigint") {
      throw new Error("Expected UI WASM i64 response");
    }
    const ptr = Number(BigInt.asUintN(64, packed) >> 32n);
    const len = Number(packed & 0xffffffffn);
    if (!len || len > MAX_MESSAGE_BYTES) {
      throw new Error("Invalid UI WASM response length");
    }
    const response = decoder.decode(view(ptr, len, MAX_MESSAGE_BYTES));
    return { response };
  };
}

let guest: ReturnType<typeof createUiGuest> | undefined;
// The daemon imports this module for the ABI check and has its own parent channel: only serve when
// this process was started as the guest.
if (process.argv[2] === UI_GUEST_ARG && typeof process.send === "function") {
  process.on("message", (message: WasmUiRequest) => {
    try {
      if (message.module) guest = createUiGuest(message.module);
      if (!guest) throw new Error("UI WASM guest not initialized");
      process.send!(guest(message.request));
    } catch (error) {
      process.send!({
        error: error instanceof Error ? error.message.slice(0, 512) : "UI WASM trap",
      });
    }
  });
  process.on("disconnect", () => process.exit(0));
}
