// Preloaded into the server by test/session-lifecycle.e2e.ts (node --expose-gc --import).
// SIGUSR2: full GC, then write the heap figures to HEAP_PROBE_FILE.
import v8 from "node:v8";
import { writeFileSync } from "node:fs";

process.on("SIGUSR2", () => {
    for (let i = 0; i < 3; i++) globalThis.gc?.();
    writeFileSync(process.env.HEAP_PROBE_FILE, JSON.stringify({ heapUsed: v8.getHeapStatistics().used_heap_size }));
});
