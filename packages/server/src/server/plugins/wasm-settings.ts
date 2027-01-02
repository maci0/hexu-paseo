import { z } from "zod";
import { PluginSettingsStore } from "./settings/index.js";

// One versioned host setting containing a string map. Only the host chooses
// the storage directory, schema, version and RPC names.
export const stringMap = z.strictObject({
  id: z
    .string()
    .max(48)
    .regex(/^[a-z][a-z0-9_-]*$/)
    .refine((id) => id !== "revision"),
  watch: z
    .string()
    .max(96)
    .regex(/^[a-z][a-zA-Z0-9_.-]*$/)
    .refine((id) => !id.startsWith("hexu.")),
});

export function registerMap(store: PluginSettingsStore, { id, watch }: z.infer<typeof stringMap>) {
  const entries = z
    .record(z.string(), z.string())
    .refine(
      (map) => Object.keys(map).length <= 64 && Buffer.byteLength(JSON.stringify(map)) <= 8192,
      "Settings exceed 64 entries or 8192 bytes",
    );
  const { settings, read, write, reset } = store.register({
    id,
    scope: "host",
    version: 1,
    schema: z.object({ [id]: entries.default({}) }),
  });
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  handlers.set(read.contract.name, () => read.handle());
  handlers.set(write.contract.name, (input) => write.handle(write.contract.input.parse(input)));
  handlers.set(reset.contract.name, (input) => reset.handle(reset.contract.input.parse(input)));
  return {
    handlers,
    watch,
    subscribe(input: unknown, send: (event: unknown) => void) {
      z.object({}).parse(input);
      let released = false;
      const push = (state: Awaited<ReturnType<typeof settings.read>>) => {
        if (!released && state.status === "ready")
          send({ revision: state.revision, ...state.values });
      };
      const remove = settings.subscribe(push);
      const release = () => {
        if (released) return;
        released = true;
        remove();
      };
      const ready = settings
        .read()
        .then(push)
        .catch((error: unknown) => {
          release();
          throw error;
        });
      return { ready, release };
    },
  };
}
