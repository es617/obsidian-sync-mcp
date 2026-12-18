/**
 * E2E test for the COUCHDB_OBFUSCATE_PROPERTIES auto-detection (issues #4,
 * #10) against a real, throwaway CouchDB. Destructive: drops and recreates
 * its two test databases — never point it at a real vault.
 *
 * Run: npm run test:couchdb  (starts against localhost:5985 by default)
 *
 *   docker run -d --name couchdb-obf-test -p 5985:5984 \
 *     -e COUCHDB_USER=admin -e COUCHDB_PASSWORD=test couchdb:3
 *
 * Override with TEST_COUCHDB_URL / TEST_COUCHDB_USER / TEST_COUCHDB_PASSWORD.
 * TEST_PATH_NORMALIZATION=legacy runs the general scenarios on legacy path
 * identity instead of the NFC default for empty databases.
 * (Runs via tsup bundling — plain tsx won't resolve the svelte/pouchdb stubs.)
 *
 * Seeds an obfuscated vault and a plain vault through the same
 * livesync-commonlib write path the Obsidian plugin uses, then reopens each
 * with mismatched settings to exercise detection, auto-correction, and the
 * missing-passphrase fail-fast.
 */
import assert from "node:assert/strict";
import { Vault } from "../src/vault.js";
import { AttachmentExistsError, AttachmentTooLargeError, NoteExistsError, NoteNotFoundError, RevisionMismatchError } from "../src/vault-backend.js";
import { computeKeyedId } from "../lib/livesync-commonlib/src/common/idDerivation.ts";
import { readContent, createTextBlob } from "../lib/livesync-commonlib/src/common/utils.ts";
import { DirectFileManipulator } from "../lib/livesync-commonlib/src/API/DirectFileManipulator.ts";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const base = {
    couchdbUrl: process.env.TEST_COUCHDB_URL ?? "http://localhost:5985",
    couchdbUser: process.env.TEST_COUCHDB_USER ?? "admin",
    couchdbPassword: process.env.TEST_COUCHDB_PASSWORD ?? "test",
    // Path identity the general scenarios run under (their databases start
    // empty). CI runs the harness once per mode; the NFC steps below set their own.
    pathNormalization: (process.env.TEST_PATH_NORMALIZATION ?? "auto") as "auto" | "nfc" | "legacy",
};
const passphrase = "banana123";

const NOTE_CYRILLIC = "Inbox/Тест.md";
const NOTE_DAILY = "Daily/2026-07-21.md";

function step(msg: string) {
    console.log(`\n=== ${msg} ===`);
}

const auth = {
    Authorization: "Basic " + Buffer.from(`${base.couchdbUser}:${base.couchdbPassword}`).toString("base64"),
};

async function rawAllDocIds(db: string): Promise<string[]> {
    const res = await fetch(`${base.couchdbUrl}/${db}/_all_docs`, { headers: auth });
    return ((await res.json()) as any).rows.map((r: any) => r.id);
}

// Reset databases so the harness is idempotent across runs.
for (const db of ["obfvault", "plainvault", "keyedvault", "casevault", "watchervault", "attachvault", "movevault", "nfcvault", "freshnfc", "freshlegacy", "internalvault", "notemodevault", "revisionvault", "groupvault", "createracevault"]) {
    await fetch(`${base.couchdbUrl}/${db}`, { method: "DELETE", headers: auth });
    const res = await fetch(`${base.couchdbUrl}/${db}`, { method: "PUT", headers: auth });
    if (!res.ok) throw new Error(`could not create ${db}: ${res.status}`);
}

// --- Seed: obfuscated vault (correct settings) ---
step("Seed obfvault with obfuscatePaths=true");
{
    const v = new Vault({ ...base, database: "obfvault", passphrase, obfuscatePaths: true });
    await v.init();
    assert.equal(await v.writeNote(NOTE_CYRILLIC, "# Тест\nprivet"), true);
    assert.equal(await v.writeNote(NOTE_DAILY, "daily entry"), true);
    assert.equal(await v.readNote(NOTE_CYRILLIC), "# Тест\nprivet");
    await v.close();
    console.log("seeded 2 notes, read-back OK");
}

// Confirm the raw _ids really are obfuscated (f: prefix)
step("Raw doc IDs in obfvault");
{
    const rows = await rawAllDocIds("obfvault");
    console.log(rows.join("\n"));
    const fileIds = rows.filter((id) => id.startsWith("f:"));
    assert.equal(fileIds.length, 2, "expected exactly 2 f:-prefixed file docs");
}

// --- Test 2: issue #10 repro — obfuscated vault, flag off ---
step("Test 2: open obfvault with obfuscatePaths=false (expect warning + auto-enable)");
{
    const v = new Vault({ ...base, database: "obfvault", passphrase, obfuscatePaths: false });
    await v.init();
    const content = await v.readNote(NOTE_CYRILLIC);
    assert.equal(content, "# Тест\nprivet", "read_note must resolve after auto-correction");
    const listed = await v.listNotes();
    assert.deepEqual(listed.sort(), [NOTE_DAILY, NOTE_CYRILLIC].sort());
    assert.equal(await v.writeNote("Inbox/written-under-wrong-flag.md", "hello"), true);
    await v.close();
    console.log("read_note + list_notes + write_note OK under corrected settings");
}

// The write from Test 2 must have produced an obfuscated doc (what LiveSync
// clients expect), not a plaintext-id doc they'd ignore (issue #4).
step("Test 2b: write under corrected settings produced an f: doc");
{
    const rows = await rawAllDocIds("obfvault");
    const fileIds = rows.filter((id) => id.startsWith("f:"));
    const plaintextIds = rows.filter((id) => id.includes(".md"));
    console.log(`f: docs: ${fileIds.length}, plaintext-path docs: ${plaintextIds.length}`);
    assert.equal(fileIds.length, 3, "expected 3 f:-prefixed file docs after write");
    assert.equal(plaintextIds.length, 0, "no plaintext-id file docs may exist");
}

// --- Seed: plain vault (E2EE on, obfuscation off) ---
step("Seed plainvault with obfuscatePaths=false");
{
    const v = new Vault({ ...base, database: "plainvault", passphrase, obfuscatePaths: false });
    await v.init();
    assert.equal(await v.writeNote(NOTE_DAILY, "plain vault daily"), true);
    assert.equal(await v.writeNote("Notes/hello.md", "world"), true);
    await v.close();
    console.log("seeded 2 notes");
}

// --- Test 3: reverse mismatch — plain vault, flag on ---
step("Test 3: open plainvault with obfuscatePaths=true (expect warning + auto-disable)");
{
    const v = new Vault({ ...base, database: "plainvault", passphrase, obfuscatePaths: true });
    await v.init();
    assert.equal(await v.readNote(NOTE_DAILY), "plain vault daily");
    assert.equal(await v.readNote("Notes/hello.md"), "world");
    await v.close();
    console.log("read_note OK under corrected settings");
}

// --- Test 4: obfuscated vault, no passphrase → fail fast ---
step("Test 4: open obfvault without passphrase (expect init to throw)");
{
    const v = new Vault({ ...base, database: "obfvault", passphrase: undefined, obfuscatePaths: false });
    await assert.rejects(
        () => v.init(),
        (err: Error) => err.message.includes("COUCHDB_PASSPHRASE"),
        "init must fail fast with a passphrase error",
    );
    console.log("init rejected with:", (await v.init().catch((e: Error) => e.message)));
}

// --- Control: matching settings produce no correction ---
step("Control: open obfvault with obfuscatePaths=true (expect NO warning)");
{
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...a: unknown[]) => { warnings.push(a.join(" ")); origWarn(...a); };
    const v = new Vault({ ...base, database: "obfvault", passphrase, obfuscatePaths: true });
    await v.init();
    console.warn = origWarn;
    assert.equal(await v.readNote(NOTE_CYRILLIC), "# Тест\nprivet");
    const mismatchWarnings = warnings.filter((w) => w.includes("COUCHDB_OBFUSCATE_PROPERTIES"));
    assert.equal(mismatchWarnings.length, 0, "no mismatch warning expected when settings match");
    await v.close();
    console.log("no warning, reads OK");
}

// --- Test 5: independent ID derivation (LiveSync 1.0.33+ v1 vault) (#47) ---
const ID_KEY_HEX = "0123456789abcdef".repeat(4); // 64-hex test key
const RECOVERY_CODE = `sls-id-v1:${ID_KEY_HEX}`;
const NOTE_KEYED = "Projects/Keyed Note.md";

step("Test 5: seed keyedvault with COUCHDB_ID_DERIVATION_KEY and read back");
{
    const v = new Vault({ ...base, database: "keyedvault", passphrase, obfuscatePaths: true, idDerivationKey: RECOVERY_CODE });
    await v.init();
    assert.equal(await v.writeNote(NOTE_KEYED, "# Keyed\nbody"), true);
    assert.equal(await v.readNote(NOTE_KEYED), "# Keyed\nbody", "read_note must resolve with the keyed scheme");
    await v.close();
    console.log("v1 write + read-back OK");
}

step("Test 5b: raw doc ID equals f: + computeKeyedId(document, lowercased path)");
{
    const rows = await rawAllDocIds("keyedvault");
    const expected = "f:" + (await computeKeyedId(ID_KEY_HEX, "document", NOTE_KEYED.toLowerCase()));
    assert.ok(rows.includes(expected), `expected keyed doc id ${expected} among ${rows.join(", ")}`);
    console.log("raw id matches the library's keyed derivation");
}

step("Test 5c: reopen with obfuscatePaths=false + key (reconcile keeps the key)");
{
    const v = new Vault({ ...base, database: "keyedvault", passphrase, obfuscatePaths: false, idDerivationKey: RECOVERY_CODE });
    await v.init();
    assert.equal(await v.readNote(NOTE_KEYED), "# Keyed\nbody", "read must resolve after obfuscation auto-correction with the key preserved");
    await v.close();
    console.log("key preserved across the reconcile rebuild");
}

step("Test 5d: reopen WITHOUT the key → fail fast naming the env var");
{
    const v = new Vault({ ...base, database: "keyedvault", passphrase, obfuscatePaths: true });
    await assert.rejects(
        () => v.init(),
        (err: Error) => err.message.includes("COUCHDB_ID_DERIVATION_KEY"),
        "init must fail fast and name COUCHDB_ID_DERIVATION_KEY",
    );
    console.log("init rejected without the key, naming the env var");
}

// --- Test 6: COUCHDB_CASE_SENSITIVE escape hatch (case-sensitive v0 vault) ---
const NOTE_CASE = "Inbox/CamelCase.md";

step("Test 6: seed casevault with caseSensitive=true (mixed-case obfuscated path)");
{
    const v = new Vault({ ...base, database: "casevault", passphrase, obfuscatePaths: true, caseSensitive: true });
    await v.init();
    assert.equal(await v.writeNote(NOTE_CASE, "# Camel\nbody"), true);
    assert.equal(await v.readNote(NOTE_CASE), "# Camel\nbody");
    await v.close();
    console.log("seeded a case-sensitive obfuscated note");
}

step("Test 6b: open with default case handling → fail fast naming COUCHDB_CASE_SENSITIVE");
{
    const v = new Vault({ ...base, database: "casevault", passphrase, obfuscatePaths: true });
    await assert.rejects(
        () => v.init(),
        (err: Error) => err.message.includes("COUCHDB_CASE_SENSITIVE"),
        "init must fail fast and name COUCHDB_CASE_SENSITIVE",
    );
    console.log("init rejected under default case handling, naming the env var");
}

step("Test 6c: open with COUCHDB_CASE_SENSITIVE=true → reads resolve");
{
    const v = new Vault({ ...base, database: "casevault", passphrase, obfuscatePaths: true, caseSensitive: true });
    await v.init();
    assert.equal(await v.readNote(NOTE_CASE), "# Camel\nbody", "read must resolve with matching case handling");
    await v.close();
    console.log("escape hatch works");
}

// --- Test 7: watcher resumes from the caught-up tip — no missed changes, no replay ---
// The startup fix defers the live watcher until the catch-up drains `_changes`
// to the live tip. This asserts the property that makes that safe: after
// catchUp, the watcher delivers a change written *after* the catch-up and
// replays none of the already-caught-up notes.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

step("Test 7: seed watchervault with 3 notes");
{
    const v = new Vault({ ...base, database: "watchervault", passphrase, obfuscatePaths: true });
    await v.init();
    for (const p of ["A.md", "sub/B.md", "sub/C.md"]) assert.equal(await v.writeNote(p, `body ${p}`), true);
    await v.close();
    console.log("seeded 3 notes");
}

step("Test 7b: catchUp drains to tip, then the watcher picks up a later write and replays nothing");
{
    const reader = new Vault({ ...base, database: "watchervault", passphrase, obfuscatePaths: true });
    await reader.init();

    const caughtUp: string[] = [];
    await reader.catchUp!("0", (path, content) => { if (content !== null) caughtUp.push(path); });
    assert.deepEqual(caughtUp.sort(), ["A.md", "sub/B.md", "sub/C.md"], "catchUp must drain all 3 notes to the tip");

    // A change that lands AFTER catchUp returned but BEFORE the watcher starts.
    const writer = new Vault({ ...base, database: "watchervault", passphrase, obfuscatePaths: true });
    await writer.init();
    assert.equal(await writer.writeNote("after/D.md", "written after catch-up"), true);

    const watched: string[] = [];
    reader.watchChanges!((path, content) => { if (content !== null) watched.push(path); });

    // Poll until the watcher delivers the post-catch-up write (or time out).
    for (let i = 0; i < 75 && !watched.includes("after/D.md"); i++) await sleep(200);

    assert.ok(watched.includes("after/D.md"), `watcher must deliver the post-catch-up write; saw ${JSON.stringify(watched)}`);
    const replayed = watched.filter((p) => caughtUp.includes(p));
    assert.deepEqual(replayed, [], `watcher must not replay already-caught-up notes; replayed ${JSON.stringify(replayed)}`);

    await reader.close();
    await writer.close();
    console.log("watcher resumed from the tip: delivered the new note, replayed none of the caught-up notes");
}

// --- Binary attachments ---
// Written through the same livesync-commonlib path as notes: must be stored as
// a binary ("newnote") entry, chunked and encrypted, and read back byte-exact by
// a fresh client — which is what an Obsidian device does when it syncs it.
step("Attachments: encrypted + obfuscated binary round-trip");
{
    const ATTACHMENT = "Attachments/shot.png";
    // ~3 MB of random bytes: incompressible and well past one chunk.
    const bytes = new Uint8Array(randomBytes(3 * 1024 * 1024 + 123));
    const writer = new Vault({ ...base, database: "attachvault", passphrase, obfuscatePaths: true });
    await writer.init();
    assert.equal(await writer.writeNote("Note.md", "![[Attachments/shot.png]]"), true);
    assert.equal(await writer.writeAttachment(ATTACHMENT, bytes), true);
    await writer.close();

    const reader = new Vault({ ...base, database: "attachvault", passphrase, obfuscatePaths: true });
    await reader.init();
    const info = await reader.getAttachmentInfo(ATTACHMENT);
    assert.equal(info?.size, bytes.byteLength);

    const entry: any = await (reader as any).manipulator.get(ATTACHMENT);
    assert.ok(entry, "attachment entry readable by a fresh client");
    assert.equal(entry.type, "newnote", "stored as a LiveSync binary entry");
    assert.ok(entry.children.length > 1, `split into chunks (got ${entry.children.length})`);
    const back = readContent(entry);
    assert.ok(back instanceof ArrayBuffer || ArrayBuffer.isView(back), "binary content");
    assert.ok(Buffer.from(back as ArrayBuffer).equals(Buffer.from(bytes)), "byte-exact round-trip");
    const read = await reader.readAttachment(ATTACHMENT, { maxBytes: bytes.byteLength });
    assert.ok(read && Buffer.from(read).equals(Buffer.from(bytes)), "readAttachment returns the bytes, decrypted and joined");
    assert.equal(await reader.readAttachment("Attachments/missing.png"), null, "readAttachment on a missing file");
    await assert.rejects(() => reader.readAttachment("Note.md"), /Invalid attachment path/);

    // The plaintext path never reaches CouchDB, and every chunk is encrypted.
    const ids = await rawAllDocIds("attachvault");
    assert.ok(!ids.some((id) => id.includes("shot.png")), "path is obfuscated in document ids");
    const rawDocs = ((await (await fetch(`${base.couchdbUrl}/attachvault/_all_docs?include_docs=true`, { headers: auth })).json()) as any)
        .rows.map((r: any) => r.doc);
    const leaves = rawDocs.filter((d: any) => d.type === "leaf");
    assert.ok(leaves.length >= entry.children.length, "chunks stored as leaf docs");
    assert.ok(leaves.every((d: any) => d.e_ === true && String(d.data).startsWith("%")), "every chunk is encrypted");

    // The note index ignores attachments.
    const caughtUp: string[] = [];
    await reader.catchUp!("0", (path, content) => { if (content !== null) caughtUp.push(path); });
    assert.deepEqual(caughtUp, ["Note.md"], "catchUp reports notes only");
    assert.deepEqual(await reader.listNotes(), ["Note.md"], "listNotes reports notes only");

    // With an attachment callback, catchUp reports the attachment from its
    // metadata doc alone: right size, and its chunks are never loaded.
    const manip = (reader as any).manipulator;
    const loaded: string[] = [];
    const origGetByMeta = manip.getByMeta.bind(manip);
    manip.getByMeta = (meta: any) => origGetByMeta(meta).then((d: any) => { loaded.push(d.path); return d; });
    const attSeen: Array<[string, number | null]> = [];
    await reader.catchUp!("0", () => {}, undefined, undefined, (path, info) => attSeen.push([path, info ? info.size : null]));
    assert.deepEqual(attSeen, [[ATTACHMENT, bytes.byteLength]], "catchUp reports the attachment with its size");
    assert.ok(!loaded.includes(ATTACHMENT), `attachment chunks were loaded: ${JSON.stringify(loaded)}`);

    // The live watcher reports attachment changes the same way.
    const watched: Array<[string, number | null]> = [];
    reader.watchChanges!(() => {}, (path, info) => watched.push([path, info ? info.size : null]));

    assert.equal(await reader.moveAttachment(ATTACHMENT, "Attachments/moved.png"), true);
    assert.equal(await reader.getAttachmentInfo(ATTACHMENT), null, "source gone after move");
    const moved: any = await (reader as any).manipulator.get("Attachments/moved.png");
    assert.ok(Buffer.from(readContent(moved) as ArrayBuffer).equals(Buffer.from(bytes)), "move preserves bytes");

    assert.equal(await reader.deleteAttachment("Attachments/moved.png"), true);
    assert.equal(await reader.getAttachmentInfo("Attachments/moved.png"), null, "deleted");

    const expected = [["Attachments/moved.png", bytes.byteLength], [ATTACHMENT, null], ["Attachments/moved.png", null]];
    for (let i = 0; i < 75 && watched.length < expected.length; i++) await sleep(200);
    assert.deepEqual(watched, expected, "watcher reports the move (new path, old path deleted) and the delete");
    assert.ok(!loaded.includes("Attachments/moved.png"), "watcher never loads attachment chunks");
    await assert.rejects(() => reader.writeAttachment("obsydian_livesync_version", bytes), /Invalid attachment path/);
    await reader.close();
    console.log(`attachment: ${entry.children.length} encrypted chunks, byte-exact after reopen, move and delete`);
}

// --- Overwrite protection and same-document moves ---
// Plain ids so the stored path is readable; LiveSync's default is
// case-insensitive, so ids are lowercased and Foo.png / foo.png are one doc.
step("Attachments/notes: atomic create, move onto itself, case-only rename");
{
    const v = new Vault({ ...base, database: "movevault", passphrase });
    await v.init();
    const a = new Uint8Array(randomBytes(4096));
    const b = new Uint8Array(randomBytes(4096));

    // Two concurrent creates of one path: exactly one wins, the other is refused.
    const results = await Promise.allSettled([v.writeAttachment("A/race.png", a), v.writeAttachment("A/race.png", b)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "one create wins");
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.ok(lost.reason instanceof AttachmentExistsError, String(lost.reason));
    const winner = results[0].status === "fulfilled" ? a : b;
    const stored: any = await (v as any).manipulator.get("A/race.png");
    assert.ok(Buffer.from(readContent(stored) as ArrayBuffer).equals(Buffer.from(winner)), "the winner's bytes are stored");
    await assert.rejects(() => v.writeAttachment("A/race.png", b), AttachmentExistsError);
    assert.equal(await v.writeAttachment("A/race.png", b, { overwrite: true }), true);

    // Moving onto an existing file needs overwrite; refusing keeps both files.
    assert.equal(await v.writeAttachment("A/other.png", a), true);
    await assert.rejects(() => v.moveAttachment("A/race.png", "A/other.png"), AttachmentExistsError);
    assert.ok(await v.getAttachmentInfo("A/race.png"), "source kept after a refused move");
    assert.ok(await v.getAttachmentInfo("A/other.png"), "destination kept after a refused move");

    // Moving copies the bytes here, so a file over maxBytes is refused from
    // its metadata, before any chunk is loaded, and stays where it was.
    const manipTL = (v as any).manipulator;
    const fullGets: string[] = [];
    const origGet = manipTL.get.bind(manipTL);
    manipTL.get = (p: string, metaOnly?: boolean) => { if (!metaOnly) fullGets.push(p); return origGet(p, metaOnly); };
    await assert.rejects(() => v.moveAttachment("A/race.png", "A/big-moved.png", { maxBytes: 100 }), AttachmentTooLargeError);
    await assert.rejects(() => v.readAttachment("A/race.png", { maxBytes: 100 }), AttachmentTooLargeError);
    manipTL.get = origGet;
    assert.deepEqual(fullGets, [], "a refused move or read loads no chunks");
    assert.ok(await v.getAttachmentInfo("A/race.png"), "source kept after a refused move");
    assert.equal(await v.getAttachmentInfo("A/big-moved.png"), null, "nothing written");

    // Onto itself, with overwrite: the file must survive.
    assert.equal(await v.moveAttachment("A/other.png", "A/other.png", { overwrite: true }), true);
    assert.equal((await v.getAttachmentInfo("A/other.png"))?.size, a.byteLength, "moving onto itself keeps the file");

    // Case-only rename maps to the same doc: the file survives under the new name.
    assert.equal(await v.moveAttachment("A/other.png", "A/Other.png"), true);
    const renamed: any = await (v as any).manipulator.get("A/Other.png");
    assert.ok(renamed && !renamed.deleted, "file survives a case-only rename");
    assert.equal(renamed.path, "A/Other.png", "stored path takes the new case");
    assert.ok(Buffer.from(readContent(renamed) as ArrayBuffer).equals(Buffer.from(a)), "bytes intact after the rename");

    // Same for notes.
    assert.equal(await v.writeNote("N/Self.md", "keep me"), true);
    assert.equal(await v.moveNote("N/Self.md", "N/Self.md"), true);
    assert.equal(await v.readNote("N/Self.md"), "keep me", "moving a note onto itself keeps it");
    assert.equal(await v.moveNote("N/Self.md", "N/self.md"), true);
    assert.equal(await v.readNote("N/self.md"), "keep me", "note survives a case-only rename");
    assert.ok((await v.listNotes()).includes("N/self.md"), "listed under the new case");
    assert.ok(!(await v.listNotes()).includes("N/Self.md"), "old case gone");
    await v.close();
    console.log("atomic create, refused overwrite on move, self-move and case-only renames keep the file");
}

// --- Note write modes (WRITE_FOLDERS create/update) and moves that never replace ---
step("Notes: create/update modes, concurrent creates, moves never replace");
{
    const v = new Vault({ ...base, database: "notemodevault", passphrase, obfuscatePaths: true });
    await v.init();

    // create: a new note, then refused once it exists; the refusal changes nothing.
    assert.equal(await v.writeNote("Raw/a.md", "v1", { mode: "create" }), true);
    await assert.rejects(() => v.writeNote("Raw/a.md", "v2", { mode: "create" }), NoteExistsError);
    // LiveSync's default is case-insensitive: another spelling is the same document.
    await assert.rejects(() => v.writeNote("raw/A.md", "v2", { mode: "create" }), NoteExistsError);
    assert.equal(await v.readNote("Raw/a.md"), "v1");

    // update: refuses a missing note without creating it; replaces an existing one.
    await assert.rejects(() => v.writeNote("Live/missing.md", "x", { mode: "update" }), NoteNotFoundError);
    assert.equal(await v.readNote("Live/missing.md"), null);
    assert.ok(!(await v.listNotes()).includes("Live/missing.md"), "nothing written");
    assert.equal(await v.writeNote("Raw/a.md", "v3", { mode: "update" }), true);
    assert.equal(await v.readNote("Raw/a.md"), "v3");

    // A deleted note is gone for both modes: update is refused, create works again.
    assert.equal(await v.deleteNote("Raw/a.md"), true);
    await assert.rejects(() => v.writeNote("Raw/a.md", "x", { mode: "update" }), NoteNotFoundError);
    assert.equal(await v.writeNote("Raw/a.md", "reborn", { mode: "create" }), true, "a deleted note doesn't count as existing");
    assert.equal(await v.readNote("Raw/a.md"), "reborn");

    // Concurrent creates of one new note: exactly one wins.
    const writers = ["one", "two", "three"];
    const results = await Promise.allSettled(writers.map((c) => v.writeNote("Raw/race.md", c, { mode: "create" })));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "one create wins");
    for (const r of results) if (r.status === "rejected") assert.ok(r.reason instanceof NoteExistsError, String(r.reason));
    assert.equal(await v.readNote("Raw/race.md"), writers[results.findIndex((r) => r.status === "fulfilled")]);

    // moveNote never replaces an existing note, across folders.
    assert.equal(await v.writeNote("A/src.md", "src"), true);
    assert.equal(await v.writeNote("B/dest.md", "dest"), true);
    await assert.rejects(() => v.moveNote("A/src.md", "B/dest.md"), NoteExistsError);
    assert.equal(await v.readNote("A/src.md"), "src", "source kept after a refused move");
    assert.equal(await v.readNote("B/dest.md"), "dest", "destination kept after a refused move");
    assert.equal(await v.moveNote("A/src.md", "B/sub/src.md"), true);
    assert.equal(await v.readNote("A/src.md"), null);
    assert.equal(await v.readNote("B/sub/src.md"), "src");

    // Two concurrent moves onto one new path: one wins, the other source stays.
    assert.equal(await v.writeNote("C/one.md", "one"), true);
    assert.equal(await v.writeNote("C/two.md", "two"), true);
    const moves = await Promise.allSettled([v.moveNote("C/one.md", "C/won.md"), v.moveNote("C/two.md", "C/won.md")]);
    assert.deepEqual(moves.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    const oneWon = moves[0].status === "fulfilled";
    assert.equal(await v.readNote("C/won.md"), oneWon ? "one" : "two");
    assert.equal(await v.readNote(oneWon ? "C/two.md" : "C/one.md"), oneWon ? "two" : "one", "the other source is kept");
    await v.close();
    console.log("create/update modes, deleted notes, concurrent creates and no-replace moves OK");
}

// --- #88: a create refused against another writer on the same database ---
// Two instances have separate locks, so only CouchDB can refuse the second
// create. Instance a is paused after its existence check, b creates the path,
// then a's save goes ahead: it must be refused, b's bytes and revision kept.
step("#88: creates across two instances are refused at CouchDB, not only by the lock");
{
    const cfg = { ...base, database: "createracevault", passphrase, obfuscatePaths: true };
    const a = new Vault(cfg);
    await a.init();
    const b = new Vault(cfg);
    await b.init();
    const db = (a as any).manipulator.liveSyncLocalDB;
    const origPut = db.putDBEntryWithLiveBaseRevision.bind(db);
    /** Run `other` once, after a's existence check and before a's save. */
    const between = (other: () => Promise<unknown>) => {
        db.putDBEntryWithLiveBaseRevision = async (...args: unknown[]) => {
            db.putDBEntryWithLiveBaseRevision = origPut;
            await other();
            return await origPut(...args);
        };
    };
    const rawDoc = async (v: Vault, path: string) => {
        const id = await (v as any).manipulator.path2id(path);
        const res = await fetch(`${base.couchdbUrl}/createracevault/${encodeURIComponent(id)}?conflicts=true`, { headers: auth });
        return (await res.json()) as any;
    };
    const bytesOf = async (v: Vault, path: string) => Buffer.from(readContent((await (v as any).manipulator.get(path)) as any) as ArrayBuffer);
    const mine = new Uint8Array(randomBytes(8192));
    const theirs = new Uint8Array(randomBytes(8192));

    // Attachment create without overwrite: refused; b's file stays at generation 1.
    between(() => b.writeAttachment("Img/race.jpg", theirs));
    await assert.rejects(() => a.writeAttachment("Img/race.jpg", mine), AttachmentExistsError);
    assert.ok((await bytesOf(b, "Img/race.jpg")).equals(Buffer.from(theirs)), "the first writer's bytes are kept");
    let raw = await rawDoc(b, "Img/race.jpg");
    assert.ok(/^1-/.test(raw._rev) && !raw._conflicts, `no new revision or conflict branch: ${raw._rev} ${JSON.stringify(raw._conflicts)}`);

    // With overwrite, the same race replaces b's file.
    between(() => b.writeAttachment("Img/over.jpg", theirs));
    assert.equal(await a.writeAttachment("Img/over.jpg", mine, { overwrite: true }), true);
    assert.ok((await bytesOf(b, "Img/over.jpg")).equals(Buffer.from(mine)), "overwrite replaces");

    // A move onto a path b just created: refused, the source stays.
    assert.equal(await a.writeAttachment("Img/src.jpg", mine), true);
    between(() => b.writeAttachment("Img/dst.jpg", theirs));
    await assert.rejects(() => a.moveAttachment("Img/src.jpg", "Img/dst.jpg"), AttachmentExistsError);
    assert.ok((await bytesOf(b, "Img/dst.jpg")).equals(Buffer.from(theirs)), "destination kept");
    assert.ok(await a.getAttachmentInfo("Img/src.jpg"), "source kept");

    // Notes: create refused, upsert replaces on top of b's note (no conflict branch).
    between(() => b.writeNote("N/race.md", "theirs"));
    await assert.rejects(() => a.writeNote("N/race.md", "mine", { mode: "create" }), NoteExistsError);
    assert.equal(await b.readNote("N/race.md"), "theirs");
    between(() => b.writeNote("N/upsert.md", "theirs"));
    assert.equal(await a.writeNote("N/upsert.md", "mine"), true);
    assert.equal(await b.readNote("N/upsert.md"), "mine");
    raw = await rawDoc(b, "N/upsert.md");
    assert.ok(/^2-/.test(raw._rev) && !raw._conflicts, `upsert lands on top of b's note: ${raw._rev} ${JSON.stringify(raw._conflicts)}`);

    // Deleted files (LiveSync's soft delete, and a CouchDB tombstone) can be
    // created again, and a restore by b while a creates is not replaced.
    assert.equal(await b.deleteAttachment("Img/race.jpg"), true);
    assert.equal(await a.writeAttachment("Img/race.jpg", mine), true, "a soft-deleted file doesn't count as existing");
    assert.ok((await bytesOf(b, "Img/race.jpg")).equals(Buffer.from(mine)));
    raw = await rawDoc(b, "Img/race.jpg");
    assert.ok(!raw.deleted && !raw._conflicts, `recreated live, no conflict: ${JSON.stringify({ rev: raw._rev, deleted: raw.deleted, c: raw._conflicts })}`);
    raw = await rawDoc(b, "Img/over.jpg");
    await fetch(`${base.couchdbUrl}/createracevault/${encodeURIComponent(raw._id)}?rev=${raw._rev}`, { method: "DELETE", headers: auth });
    assert.equal(await a.getAttachmentInfo("Img/over.jpg"), null);
    assert.equal(await a.writeAttachment("Img/over.jpg", theirs), true, "a tombstoned document doesn't count as existing");
    assert.ok((await bytesOf(b, "Img/over.jpg")).equals(Buffer.from(theirs)));
    assert.equal(await b.deleteAttachment("Img/race.jpg"), true);
    between(() => b.writeAttachment("Img/race.jpg", theirs));
    await assert.rejects(() => a.writeAttachment("Img/race.jpg", mine), AttachmentExistsError);
    assert.ok((await bytesOf(b, "Img/race.jpg")).equals(Buffer.from(theirs)), "a restore after the check is not replaced");
    raw = await rawDoc(b, "Img/race.jpg");
    assert.ok(!raw._conflicts, `no conflict branch: ${JSON.stringify(raw._conflicts)}`);
    await a.close();
    await b.close();
    console.log("creates refused across instances; overwrite, upsert and recreate after delete still work");
}

step("NFC path identity: vault declared nfc-path-identity-v1 (LiveSync 1.0.49+ default) is detected");
{
    // Seed as a LiveSync 1.0.49+ client would: NFC identity, declared on first write.
    const nfd = "Notes/Cafe\u0301.md";
    const nfc = nfd.normalize("NFC");
    const cfg = { ...base, database: "nfcvault", pathNormalization: "auto" as const };
    const seeder = new DirectFileManipulator((Vault as any).buildOptions(cfg, false, undefined, 1));
    await seeder.ready.promise;
    await seeder.put(nfd, createTextBlob("accented"), { ctime: Date.now(), mtime: Date.now() }, "newnote");
    await seeder.close();
    const versionDoc: any = await (await fetch(`${base.couchdbUrl}/nfcvault/obsydian_livesync_version`, { headers: auth })).json();
    assert.ok(versionDoc.used_features?.includes("nfc-path-identity-v1"), `feature declared: ${JSON.stringify(versionDoc)}`);

    // Before the fix this failed: "Unknown features are in use: nfc-path-identity-v1".
    const v = new Vault(cfg);
    await v.init();
    assert.equal((v as any).pathNormalizationVersion, 1, "NFC identity detected");
    assert.equal(await v.readNote(nfd), "accented", "read by the stored (NFD) spelling");
    assert.equal(await v.readNote(nfc), "accented", "read by the NFC-equivalent spelling");
    assert.equal(await v.writeNote("Notes/new.md", "hi"), true);
    assert.equal(await v.readNote("Notes/new.md"), "hi");
    await v.close();
    console.log("NFC vault opens; NFC-equivalent paths resolve to the same note");
}

step("NFC path identity: empty database defaults to NFC, legacy override, mismatch refused");
{
    const versionFeatures = async (db: string): Promise<string[]> => {
        const res = await fetch(`${base.couchdbUrl}/${db}/obsydian_livesync_version`, { headers: auth });
        return res.ok ? (((await res.json()) as any).used_features ?? []) : [];
    };

    // auto (default) on an empty database: NFC, declared when the server opens it.
    const fresh = new Vault({ ...base, database: "freshnfc", pathNormalization: "auto" });
    await fresh.init();
    assert.equal((fresh as any).pathNormalizationVersion, 1, "empty database defaults to NFC");
    assert.equal(await fresh.writeNote("Notes/first.md", "x"), true);
    await fresh.close();
    assert.ok((await versionFeatures("freshnfc")).includes("nfc-path-identity-v1"), "NFC declared");

    // legacy override on an empty database: no NFC declaration, and auto follows it on reopen.
    const legacy = new Vault({ ...base, database: "freshlegacy", pathNormalization: "legacy" });
    await legacy.init();
    assert.equal((legacy as any).pathNormalizationVersion, 0);
    assert.equal(await legacy.writeNote("Notes/first.md", "x"), true);
    await legacy.close();
    assert.ok(!(await versionFeatures("freshlegacy")).includes("nfc-path-identity-v1"), "legacy database not declared NFC");
    const reopened = new Vault({ ...base, database: "freshlegacy", pathNormalization: "auto" });
    await reopened.init();
    assert.equal((reopened as any).pathNormalizationVersion, 0, "auto follows a populated legacy database");
    await reopened.close();

    // An explicit setting that contradicts a populated database fails before connecting.
    await assert.rejects(
        () => new Vault({ ...base, database: "freshnfc", pathNormalization: "legacy" }).init(),
        /COUCHDB_PATH_NORMALIZATION=legacy but this database uses nfc path identity/,
    );
    await assert.rejects(
        () => new Vault({ ...base, database: "freshlegacy", pathNormalization: "nfc" }).init(),
        /COUCHDB_PATH_NORMALIZATION=nfc but this database uses legacy path identity/,
    );
    console.log("empty → NFC by default, legacy override honoured, contradicting setting refused");
}

async function captureWarnings<T>(fn: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...a: unknown[]) => { warnings.push(a.join(" ")); origWarn(...a); };
    try {
        return { result: await fn(), warnings };
    } finally {
        console.warn = origWarn;
    }
}

step("#62: internal-file docs (i:f:) at the head of the feed don't flip a correct obfuscation setting");
{
    // As LiveSync with hidden-file sync: .obsidian files are stored first, under the i: namespace.
    const cfg = { ...base, database: "internalvault", passphrase };
    const device = new DirectFileManipulator({ ...(Vault as any).buildOptions(cfg, true, undefined, 0), syncInternalFiles: true });
    await device.ready.promise;
    for (let i = 0; i < 30; i++) {
        await device.put(`i:.obsidian/plugins/plugin-${i}/data.json`, createTextBlob(`{"n":${i}}`), { ctime: Date.now(), mtime: Date.now() }, "plain");
    }
    await device.liveSyncLocalDB.managers.teardownManagers();
    await device.close();
    const internal = (await rawAllDocIds("internalvault")).filter((id) => id.startsWith("i:"));
    assert.ok(internal.length >= 30 && internal.every((id) => id.startsWith("i:f:")), `internal docs are i:f: — got ${internal.slice(0, 3).join(", ")}`);

    const seeder = new Vault({ ...cfg, obfuscatePaths: true });
    await seeder.init();
    assert.equal(await seeder.writeNote("Notes/real.md", "real note"), true);
    for (let i = 0; i < 25; i++) assert.equal(await seeder.writeNote(`Notes/n${i}.md`, `n${i}`), true);
    await seeder.close();

    // Old check: the first 20 file docs were all i:f: → "plain" → obfuscation switched off.
    const { result: v, warnings } = await captureWarnings(async () => {
        const v = new Vault({ ...cfg, obfuscatePaths: true });
        await v.init();
        return v;
    });
    assert.deepEqual(warnings.filter((w) => w.includes("COUCHDB_OBFUSCATE_PROPERTIES")), [], "no override or mismatch warning");
    assert.equal((v as any).obfuscatePathsEffective, true, "obfuscation stays on");
    assert.equal(await v.readNote("Notes/real.md"), "real note");
    await v.close();

    // And a wrong setting on the same vault is still corrected.
    const { result: v2, warnings: w2 } = await captureWarnings(async () => {
        const v2 = new Vault({ ...cfg, obfuscatePaths: false });
        await v2.init();
        return v2;
    });
    assert.ok(w2.some((w) => w.includes("Enabling path obfuscation automatically")), "wrong setting still auto-corrected");
    assert.equal(await v2.readNote("Notes/real.md"), "real note");
    await v2.close();
    console.log("internal-file docs ignored; correct setting kept, wrong setting still corrected");
}

step("Revisions on an encrypted, obfuscated vault: read with revision, conditional update, two instances");
{
    const cfg = { ...base, database: "revisionvault", passphrase, obfuscatePaths: true };
    const a = new Vault(cfg);
    await a.init();
    const b = new Vault(cfg);
    await b.init();
    assert.equal(await a.writeNote("Notes/rev.md", "one"), true);
    const r1 = await a.readNoteRevision("Notes/rev.md");
    assert.ok(r1 && r1.content === "one" && /^1-/.test(r1.revision), `read with revision: ${JSON.stringify(r1)}`);
    assert.equal((await a.getMetadata("Notes/rev.md"))?.revision, r1!.revision);
    // b writes on top of the revision a read; a's write at that revision is then refused.
    const u = await b.updateNote("Notes/rev.md", (c) => c + " two", { expectedRevision: r1!.revision });
    assert.equal(u.content, "one two");
    await assert.rejects(a.updateNote("Notes/rev.md", () => "stale", { expectedRevision: r1!.revision }), RevisionMismatchError);
    assert.equal(await a.readNote("Notes/rev.md"), "one two");
    // Without a pinned revision, a's update re-reads and applies on top.
    const u2 = await a.updateNote("Notes/rev.md", (c) => c + " three", { maxAttempts: 3 });
    assert.equal(u2.content, "one two three");
    assert.equal(await b.readNote("Notes/rev.md"), "one two three");
    await assert.rejects(a.updateNote("Notes/missing.md", (c) => c), NoteNotFoundError);
    // writeNote replacing an existing note goes through the revision check, not
    // the library's forced put: with that put disabled it still lands, on top.
    const forced = (b as any).manipulator.put;
    (b as any).manipulator.put = async () => { throw new Error("forced put used for an overwrite"); };
    assert.equal(await b.writeNote("Notes/rev.md", "replaced"), true);
    (b as any).manipulator.put = forced;
    const r4 = await a.readNoteRevision("Notes/rev.md");
    assert.ok(r4 && r4.content === "replaced" && /^4-/.test(r4.revision), `overwrite at the next revision: ${JSON.stringify(r4)}`);
    // The stored document is still encrypted and path-obfuscated.
    const ids = await rawAllDocIds("revisionvault");
    assert.ok(ids.some((id) => id.startsWith("f:")) && !ids.some((id) => id.includes("rev.md")), "obfuscated ids");
    await a.close();
    await b.close();
    console.log("revision read, refused stale update, retried update and checked overwrite OK on an E2EE vault");
}

// --- Group writes whose PUT fails for a reason other than a 409 ---
/**
 * A proxy in front of CouchDB for the group-write steps. `late` answers the
 * next metadata PUT of `noteId` at once (a JSON or HTML 504, or a dropped
 * connection) and forwards it `delayMs` later, like a gateway that times out
 * while CouchDB is still writing. `maxBulk` refuses a chunk _bulk_docs larger
 * than that many bytes with CouchDB's own 413, like max_http_request_size;
 * `beforeRefuse` runs once just before the next such refusal.
 */
async function startGroupProxy(target: string) {
    const state: {
        noteId?: string;
        late?: { answer: "json" | "html" | "drop"; delayMs: number; forwarded?: Promise<number> };
        maxBulk?: number;
        beforeRefuse?: () => Promise<void>;
    } = {};
    const forward = async (req: IncomingMessage, body: Buffer) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "content-length"].includes(k)) headers[k] = v;
        return await fetch(target + req.url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method!) ? undefined : body });
    };
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const parts: Buffer[] = [];
        req.on("data", (c: Buffer) => parts.push(c));
        req.on("end", async () => {
            const body = Buffer.concat(parts);
            const path = decodeURIComponent((req.url ?? "").split("?")[0]);
            const late = state.late;
            if (late && req.method === "PUT" && state.noteId && path === `/groupvault/${state.noteId}`) {
                state.late = undefined;
                late.forwarded = new Promise((r) => setTimeout(() => void forward(req, body).then((resp) => r(resp.status)), late.delayMs));
                if (late.answer === "drop") return void req.socket.destroy();
                res.writeHead(504, { "Content-Type": late.answer === "json" ? "application/json" : "text/html" });
                return void res.end(late.answer === "json" ? '{"error":"gateway_timeout","reason":"upstream timed out"}' : "<html><body><h1>504 Gateway Time-out</h1></body></html>");
            }
            if (state.maxBulk !== undefined && req.method === "POST" && path === "/groupvault/_bulk_docs" && body.length > state.maxBulk) {
                const hook = state.beforeRefuse;
                state.beforeRefuse = undefined;
                if (hook) await hook();
                res.writeHead(413, { "Content-Type": "application/json" });
                return void res.end('{"error":"too_large","reason":"the request entity is too large"}');
            }
            try {
                const resp = await forward(req, body);
                const out: Record<string, string> = {};
                resp.headers.forEach((v, k) => { if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k)) out[k] = v; });
                res.writeHead(resp.status, out);
                res.end(Buffer.from(await resp.arrayBuffer()));
            } catch {
                req.socket.destroy();
            }
        });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Issue `edits` on `path` while the note's lock is held, so they form one group, then release it. */
async function groupOf(v: Vault, path: string, edits: string[]) {
    const id = await (v as any).manipulator.path2id(path);
    let release!: () => void;
    const held = (v as any).docLock.run([id], () => new Promise<void>((r) => (release = r)));
    const pending = edits.map((e) => v.updateNote(path, (c) => c + e, { maxAttempts: 10 }));
    // Release only once every edit has queued (a slow machine would otherwise split the group).
    const queued = () => ((v as any).pendingUpdates.get(path) ?? (v as any).pendingUpdates.get(id))?.length ?? 0;
    for (let waited = 0; queued() < edits.length; waited += 5) {
        if (waited > 10_000) throw new Error(`only ${queued()} of ${edits.length} edits queued`);
        await new Promise((r) => setTimeout(r, 5));
    }
    release();
    await held;
    return await Promise.allSettled(pending);
}

const countOf = (text: string, part: string) => text.split(part).length - 1;
const bigLine = (bytes: number) => randomBytes(Math.ceil(bytes / 2)).toString("hex").slice(0, bytes);

step("Group writes: a PUT answered 504 but stored later is not re-applied; a size refusal still lands every small edit");
{
    const proxy = await startGroupProxy(base.couchdbUrl);
    const cfg = { ...base, database: "groupvault", passphrase, obfuscatePaths: true };
    const v = new Vault({ ...cfg, couchdbUrl: proxy.url });
    await v.init();
    const direct = new Vault(cfg);
    await direct.init();
    const small = Array.from({ length: 7 }, (_, i) => `\nsmall-${i}`);

    for (const answer of ["json", "html", "drop"] as const) {
        const path = `Group/late-${answer}.md`;
        assert.equal(await v.writeNote(path, "base"), true);
        proxy.state.noteId = await (v as any).manipulator.path2id(path);
        const late = { answer, delayMs: 10 } as NonNullable<typeof proxy.state.late>;
        proxy.state.late = late;
        const results = await groupOf(v, path, small);
        assert.equal(await late.forwarded, 201, "the late PUT was stored");
        const text = (await direct.readNote(path))!;
        const counts = small.map((e) => countOf(text, e));
        assert.deepEqual(counts, small.map(() => 1), `every edit once after a late-landing 504 (${answer}): ${JSON.stringify(counts)}`);
        assert.deepEqual(results.map((r) => r.status), small.map(() => "rejected"), `every member is told the write failed (${answer})`);
        console.log(`504 (${answer}) stored ${late.delayMs} ms later: ${small.length} members told, each edit in the note once`);
    }

    proxy.state.maxBulk = 1024 * 1024;
    // 1.5 MB fails in the library's last chunk flush (it throws), 2.5 MB in an
    // earlier one (it answers false); both measured against CouchDB's own limit.
    for (const [bytes, busy] of [[1.5, false], [2.5, false], [1.5, true], [2.5, true]] as const) {
        const path = `Group/oversized-${bytes}-${busy ? "busy" : "quiet"}.md`;
        assert.equal(await v.writeNote(path, "base"), true);
        // Busy: another instance writes the note just before the group's write is refused.
        if (busy) proxy.state.beforeRefuse = async () => void (await direct.updateNote(path, (c) => c + "\nother", { maxAttempts: 10 }));
        const edits = [...small.slice(0, 3), "\n" + bigLine(bytes * 1024 * 1024), ...small.slice(3)];
        const results = await groupOf(v, path, edits);
        assert.deepEqual(results.map((r) => r.status), edits.map((_, i) => (i === 3 ? "rejected" : "fulfilled")), `only the big edit fails (${bytes} MB, ${busy ? "busy" : "quiet"})`);
        const text = (await direct.readNote(path))!;
        assert.deepEqual(small.map((e) => countOf(text, e)), small.map(() => 1), `every small edit once (${bytes} MB, ${busy ? "busy" : "quiet"})`);
        if (busy) assert.equal(countOf(text, "\nother"), 1, "the other writer's edit is kept");
        console.log(`group with one ${bytes} MB edit over a 1 MB limit${busy ? ", another writer in between" : ""}: 7/7 small edits landed once`);
    }
    proxy.state.maxBulk = undefined;
    await v.close();
    await direct.close();
    await proxy.close();
}

console.log("\nAll obfuscation-detection scenarios passed.");
process.exit(0);
