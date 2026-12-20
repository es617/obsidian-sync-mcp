import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { BearerGuard, BASE_LOCKOUT_MS, MAX_FAILED_BEFORE_LOCKOUT } from "./bearer-guard.js";

describe("BearerGuard", () => {
    let clock: number;
    let guard: BearerGuard;
    let warnings: string[];

    beforeEach(() => {
        clock = 1_000_000;
        guard = new BearerGuard("hunter2", () => clock);
        warnings = [];
        mock.method(console, "warn", (msg: string) => warnings.push(msg));
    });

    afterEach(() => mock.restoreAll());

    const failTimes = (n: number) => {
        for (let i = 0; i < n; i++) guard.fail();
    };

    it("counts wrong Bearer values, not tokens this server issued or other schemes", () => {
        assert.equal(guard.counts("Bearer hunter2", false), true);
        assert.equal(guard.counts(`Bearer ${"AB".repeat(32)}`, false), true);
        assert.equal(guard.counts("Bearer hunter2", true), false);
        assert.equal(guard.counts(undefined, false), false);
        assert.equal(guard.counts("Basic abc", false), false);
    });

    it("counts 64-hex values only when the static token is 64-hex too", () => {
        const hex = `Bearer ${"ab".repeat(32)}`;
        assert.equal(guard.counts(hex, false), false, "can never match hunter2");
        const hexGuard = new BearerGuard("cd".repeat(32), () => clock);
        assert.equal(hexGuard.counts(hex, false), true);
        assert.equal(hexGuard.counts(hex, true), false);
        assert.equal(hexGuard.counts("Bearer hunter2", false), true);
    });

    it("locks after 5 failures, then again on every further failure, doubling", () => {
        failTimes(MAX_FAILED_BEFORE_LOCKOUT - 1);
        assert.equal(guard.retryAfterMs(), 0);
        guard.fail();
        assert.equal(guard.retryAfterMs(), BASE_LOCKOUT_MS);

        clock += BASE_LOCKOUT_MS;
        assert.equal(guard.retryAfterMs(), 0);
        guard.fail();
        assert.equal(guard.retryAfterMs(), 2 * BASE_LOCKOUT_MS, "no fresh 5 guesses after a lockout");
    });

    it("logs every failure and every lockout", () => {
        failTimes(MAX_FAILED_BEFORE_LOCKOUT);
        assert.equal(warnings.filter((w) => w.startsWith("Auth: failed Bearer attempt")).length, MAX_FAILED_BEFORE_LOCKOUT);
        assert.ok(warnings.some((w) => w.startsWith("Auth: Bearer lockout #1, 5s")), warnings.join("\n"));
    });

    it("caps the lockout at 5 s doubled 9 times", () => {
        failTimes(MAX_FAILED_BEFORE_LOCKOUT - 1);
        for (let i = 0; i < 15; i++) {
            guard.fail();
            clock += guard.retryAfterMs();
        }
        guard.fail();
        assert.equal(guard.retryAfterMs(), BASE_LOCKOUT_MS * 2 ** 9);
    });

    it("lowers the lockout one level per quiet hour, without fresh guesses", () => {
        const hour = 60 * 60 * 1000;
        failTimes(MAX_FAILED_BEFORE_LOCKOUT - 1);
        for (let level = 1; level <= 3; level++) {
            guard.fail();
            clock += guard.retryAfterMs();
        }

        clock += hour;
        guard.fail();
        assert.equal(guard.retryAfterMs(), 4 * BASE_LOCKOUT_MS, "level 3 (20 s) again: one hour took it to 2");

        clock += guard.retryAfterMs() + 10 * hour;
        guard.fail();
        assert.equal(guard.retryAfterMs(), BASE_LOCKOUT_MS, "back to level 1, but the first wrong token locks");
    });
});
