/**
 * Where the server keeps its data (search index, OAuth tokens, plugins).
 *
 * An empty DATA_DIR, HOME or USERPROFILE counts as unset: `join("", ...)` is
 * relative, so an empty value would put the data, and the default plugin
 * directory, under the working directory.
 */

import { join } from "node:path";

export interface DataDirectories {
    /** DATA_DIR, else `<home>/.obsidian-mcp`, else `/tmp/.obsidian-mcp`. */
    base: string;
    /** The base directory when it doesn't come from the /tmp fallback, else null (no default plugin directory). */
    forPlugins: string | null;
}

export function dataDirectories(env: Record<string, string | undefined>): DataDirectories {
    const dataDir = env.DATA_DIR || undefined;
    const home = env.HOME || env.USERPROFILE || undefined;
    const base = dataDir ?? join(home ?? "/tmp", ".obsidian-mcp");
    return { base, forPlugins: dataDir || home ? base : null };
}
