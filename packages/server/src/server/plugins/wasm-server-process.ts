// Only this disposable process compiles or executes guest code. The parent owns
// the deadline and commits the KV snapshot after a successful call.
export interface WasmRequest {
  module?: string;
  request: string | null;
  state: string;
}

export interface WasmReply {
  response?: string;
  error?: string;
  state?: string;
  logs?: [number, string][];
}

const MESSAGE = 16_384;
const decoder = new TextDecoder("utf-8", { fatal: true });

// The standard JS API exposes names but not signatures or memory/table maxima.
// Read only engine-validated sections, before the guest can allocate or run.
function checkAbi(bytes: Uint8Array): void {
  let pos = 8;
  const types: string[] = [];
  const functions: number[] = [];
  const signatures = new Map([
    ["hexu_host_log", "i32,i32,i32:"],
    ["hexu_host_kv_get", "i32,i32,i32,i32:i32"],
    ["hexu_host_kv_set", "i32,i32,i32,i32:i32"],
    ["hexu_host_now_ms", ":i64"],
    ["hexu_input_v1", ":i32"],
    ["hexu_eval_v1", "i32:i64"],
    ["hexu_server_shutdown", ":"],
  ]);
  function uint(): number {
    let result = 0;
    for (let shift = 0; shift <= 28 && pos < bytes.length; shift += 7) {
      const byte = bytes[pos++];
      result += (byte & 127) * 2 ** shift;
      if (byte < 128) return result;
    }
    throw new Error("Invalid WASM integer");
  }
  function limits(max: number) {
    if (uint() !== 1 || uint() > max || uint() > max) {
      throw new Error("WASM requires bounded 32-bit memory and tables");
    }
  }
  function vector() {
    const size = uint();
    const vec = bytes.subarray(pos, pos + size);
    pos += size;
    return vec;
  }
  function numericTypes() {
    const values = vector();
    if (!values.every((value) => value >= 0x7c && value <= 0x7f)) {
      throw new Error("Expected numeric WASM types");
    }
    const names = ["i32", "i64", "f32", "f64"];
    return Array.from(values, (value) => names[0x7f - value]).join(",");
  }
  function match(name: string, type: number) {
    if (signatures.has(name) && signatures.get(name) !== types[type]) {
      throw new Error("Invalid WASM signature: " + name);
    }
  }
  while (pos < bytes.length) {
    const id = bytes[pos++];
    const size = uint();
    const end = pos + size;
    if (id === 1) {
      for (let n = uint(); n > 0; n--) {
        if (bytes[pos++] !== 0x60) throw new Error("Expected WASM function type");
        types.push(numericTypes() + ":" + numericTypes());
      }
    } else if (id === 2) {
      for (let n = uint(); n > 0; n--) {
        vector();
        const name = decoder.decode(vector());
        if (bytes[pos++] !== 0) throw new Error("Expected WASM function import");
        const type = uint();
        match(name, type);
        functions.push(type);
      }
    } else if (id === 3) {
      for (let n = uint(); n > 0; n--) functions.push(uint());
    } else if (id === 4) {
      const count = uint();
      if (count > 1) throw new Error("Too many WASM tables");
      if (count) {
        if (bytes[pos++] !== 0x70) throw new Error("Expected funcref table");
        limits(4096);
      }
    } else if (id === 5) {
      if (uint() !== 1) throw new Error("Expected one WASM memory");
      limits(64);
    } else if (id === 7) {
      for (let n = uint(); n > 0; n--) {
        const name = decoder.decode(vector());
        const kind = bytes[pos++];
        const index = uint();
        if (kind === 0) match(name, functions[index]);
      }
    } else if (id === 8) {
      throw new Error("WASM start function forbidden");
    }
    pos = end;
  }
}

function createGuest(encoded: string) {
  const bytes = Buffer.from(encoded, "base64");
  const module = new WebAssembly.Module(bytes);
  checkAbi(bytes);
  let state = new Map<string, string>();
  let dirty = false;
  let logs: [number, string][] = [];
  let imports = 0;

  function view(ptr: number, len: number, max: number) {
    if (!(memory instanceof WebAssembly.Memory)) throw new Error("Missing WASM memory");
    const buffer = memory.buffer;
    if (
      !Number.isInteger(ptr) ||
      !Number.isInteger(len) ||
      ptr < 0 ||
      len < 0 ||
      len > max ||
      ptr + len > buffer.byteLength
    ) {
      throw new Error("WASM buffer out of bounds");
    }
    return new Uint8Array(buffer, ptr, len);
  }
  function charge() {
    if (++imports > 128) throw new Error("Too many WASM host calls");
  }
  function key(ptr: number, len: number) {
    charge();
    if (!len) throw new Error("Empty WASM key");
    return decoder.decode(view(ptr, len, 128));
  }
  const env = {
    hexu_host_now_ms() {
      charge();
      return BigInt(Date.now());
    },
    hexu_host_log(level: number, ptr: number, len: number) {
      charge();
      if (!Number.isInteger(level) || level < 0 || level > 3 || logs.length >= 8) {
        throw new Error("Invalid or excessive WASM logging");
      }
      logs.push([level, decoder.decode(view(ptr, len, 1024))]);
    },
    hexu_host_kv_get(ptr: number, len: number, out: number, cap: number) {
      const value = state.get(key(ptr, len));
      const dest = view(out, cap, MESSAGE);
      if (value === undefined) return -1;
      const data = Buffer.from(value);
      if (data.length > cap) return -2;
      dest.set(data);
      return data.length;
    },
    hexu_host_kv_set(ptr: number, len: number, value: number, size: number) {
      state.set(key(ptr, len), decoder.decode(view(value, size, 4096)));
      if (state.size > 64 || Buffer.byteLength(JSON.stringify([...state])) > 65_536) {
        throw new Error("WASM storage quota exceeded");
      }
      dirty = true;
      return 0;
    },
  };
  for (const entry of WebAssembly.Module.imports(module)) {
    if (entry.module !== "env" || entry.kind !== "function" || !Object.hasOwn(env, entry.name)) {
      throw new Error("Forbidden WASM import");
    }
  }
  const instance = new WebAssembly.Instance(module, { env });
  const {
    memory,
    hexu_input_v1: input,
    hexu_eval_v1: evaluate,
    hexu_server_shutdown: shutdown,
  } = instance.exports;
  if (
    !(memory instanceof WebAssembly.Memory) ||
    typeof input !== "function" ||
    typeof evaluate !== "function" ||
    (shutdown !== undefined && typeof shutdown !== "function")
  ) {
    throw new Error("Invalid WASM v1 exports");
  }

  return (message: WasmRequest): WasmReply => {
    logs = [];
    imports = 0;
    dirty = false;
    state = new Map(JSON.parse(message.state));
    if (message.request === null) {
      if (typeof shutdown === "function") shutdown();
      return { logs };
    }
    const request = Buffer.from(message.request);
    const dest = view(input(), MESSAGE, MESSAGE);
    dest.set(request);
    const packed: unknown = evaluate(request.length);
    if (typeof packed !== "bigint") throw new Error("Expected WASM i64 response");
    const ptr = Number(BigInt.asUintN(64, packed) >> 32n);
    const len = Number(packed & 0xffffffffn);
    if (!len || len > MESSAGE) throw new Error("Invalid WASM response length");
    const response = decoder.decode(view(ptr, len, MESSAGE));
    return { response, logs, ...(dirty ? { state: JSON.stringify([...state]) } : {}) };
  };
}

let guest: ReturnType<typeof createGuest> | undefined;
process.on("message", (message: WasmRequest) => {
  try {
    if (message.module) guest = createGuest(message.module);
    if (!guest) throw new Error("WASM guest not initialized");
    process.send!(guest(message));
  } catch (error) {
    process.send!({ error: error instanceof Error ? error.message.slice(0, 512) : "WASM trap" });
  }
});
process.on("disconnect", () => process.exit(0));
