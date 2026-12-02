# Child login identity verification implementation plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Authenticate the *result* of an individual container login by the active account identity, not by a partial roster or shared cookies.

**Architecture:** A disposable, read-only verification tab returns confirmed or unconfirmed for a single named account. The normal login finalizer and the explicit verification action consume that result. A pending review is terminal for the task but not evidence of bad credentials.

**Tech Stack:** Node ESM, Playwright, `node:test`, existing runner and no-build panel.

1. Add offline tests in `scripts/test-container-identity.js` for a later slot, false identity signals, challenge, navigation failure and tab ownership. Run `node --test scripts/test-container-identity.js` and observe the old behavior fail.
2. Implement the one-account reader in `src/google/container-identity.js`; use it for container login finalization, direct-login preflight and `Runner.doVerify`. Ensure incomplete evidence does not trigger a credential retry, mark a dead account, or increment login failures. Keep consumer-visible review states distinct.
3. Run the offline regression suites on disposable stores. Verify the requested account using only the new read-only reader in its existing container; never replay the credential flow or close a user tab. No out-of-process writes to the running server's account store.
