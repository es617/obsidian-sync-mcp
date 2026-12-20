/**
 * Brute-force protection for the static `Authorization: Bearer <MCP_AUTH_TOKEN>`
 * route on the MCP endpoint (GHSA-pvcr-c8hh-6qh3).
 *
 * MCP_AUTH_TOKEN is also the password typed into the OAuth page, which locks
 * out after repeated failures (auth.ts). The Bearer route accepts the same
 * secret, so it gets the same treatment: failed attempts are counted and
 * logged, and after 5 the route refuses the static token, right or wrong
 * (401 with Retry-After), for 5 s, doubling with each further failure. While locked, the token isn't compared at all, so a guess learns
 * nothing.
 *
 * The lockout is separate from the page's, so guessing here can't lock the
 * owner out of the login page, and OAuth-issued tokens are checked before it,
 * so connected clients (claude.ai and others) keep working during a lockout.
 * An access token this server issued, expired or not, isn't counted: that's
 * a connected client about to refresh, not a password guess. Nor is any other
 * 64-hex value unless MCP_AUTH_TOKEN has that shape too: such a value can never
 * match, and it's usually an OAuth token the server no longer knows (lost on a
 * redeploy), whose client should be sent to log in again, not locked out.
 * Every other wrong Bearer value is counted.
 */

export const MAX_FAILED_BEFORE_LOCKOUT = 5;
export const BASE_LOCKOUT_MS = 5 * 1000;
/** Lockout levels: 5 s doubling 9 times, so at most 5 s x 2^9 (about 43 min). */
const MAX_LOCKOUT_LEVEL = 10;
/**
 * As on the login page, the count isn't reset by a lockout: past 5, every
 * wrong token locks again, for twice as long. Each full hour without a failed
 * attempt lowers the lockout level by one, so an honest mistake stops costing
 * much, but the count itself never resets: pausing between bursts doesn't buy
 * an attacker 5 fresh guesses. A correct token resets nothing either: an
 * attacker could otherwise slip guesses in between a legitimate client's
 * requests.
 */
const QUIET_STEP_MS = 60 * 60 * 1000;

const HEX64 = /^[0-9a-f]{64}$/;

export class BearerGuard {
    private failedAttempts = 0;
    private lockoutCount = 0;
    private lockedUntil = 0;
    private lastFailureAt = 0;

    private readonly tokenIsHex64: boolean;

    constructor(staticToken: string, private readonly now: () => number = Date.now) {
        this.tokenIsHex64 = HEX64.test(staticToken);
    }

    /** Milliseconds until the route unlocks; 0 when it isn't locked. */
    retryAfterMs(): number {
        return Math.max(0, this.lockedUntil - this.now());
    }

    /** Whether a rejected header counts as a password guess; `issued`: it carries a token this server issued. */
    counts(header: string | undefined, issued: boolean): boolean {
        if (typeof header !== "string" || !header.startsWith("Bearer ") || issued) return false;
        return this.tokenIsHex64 || !HEX64.test(header.slice(7));
    }

    /** Record a wrong password. */
    fail(): void {
        const now = this.now();
        const quietSteps = Math.floor((now - this.lastFailureAt) / QUIET_STEP_MS);
        if (quietSteps > 0) this.lockoutCount = Math.max(0, this.lockoutCount - quietSteps);
        this.lastFailureAt = now;
        this.failedAttempts++;
        console.warn(`Auth: failed Bearer attempt ${this.failedAttempts}`);
        if (this.failedAttempts >= MAX_FAILED_BEFORE_LOCKOUT) {
            this.lockoutCount = Math.min(this.lockoutCount + 1, MAX_LOCKOUT_LEVEL);
            const lockoutMs = BASE_LOCKOUT_MS * 2 ** (this.lockoutCount - 1);
            this.lockedUntil = now + lockoutMs;
            console.warn(`Auth: Bearer lockout #${this.lockoutCount}, ${lockoutMs / 1000}s`);
        }
    }
}
