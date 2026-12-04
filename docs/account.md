# Account

Overview of Ovis account authentication, PC enrollment, and device admission. Full historical design notes are preserved in Git history (`git log docs/account.md`).

## Rules

A PC's owner controls admission to that PC. Signed account records list PCs and devices without handing the account service plaintext terminal or conversation data.

## Adding a PC

A PC joins an account from its own local window or over an owner-initiated SSH/one-press flow (`server/account/one-press.ts`, `src/lib/account/addThisPc.ts`).

## Adding a PC of your account

Signed-in devices discover listed PCs through the account service and establish direct or end-to-end encrypted relay channels directly with each PC.

## Who may admit a device

Only an already-authorized owner session on the PC or a verified account credential permitted by the PC's device registry (`server/devices.ts`) may admit a device.

## A code made for an account

Short-lived pairing offers bound to an account are redeemed through the PC's pairing routes and verified via SAS / device key binding.

## PC invites

A PC invite line is a **single-use account enrollment secret** (`shared/pc-invite.ts`) that serializes the account and an invite private key with no inviting-PC scope. Anyone holding an unused line can redeem it within its 15-minute lifetime to list a new PC in that account, so treat it as a secret and pass it through a private file or stdin rather than shell arguments or chat (see [docs/relay.md](relay.md)).

## PC API

PC-scoped account routes live under `server/account/` (including `server/account/account-move.ts` and `server/account/lock-routes.ts`).

## Confirmed on this PC

Sensitive local actions (such as locking, unlocking, or recovery confirmation) require confirmation on the PC's own screen (`server/account/lock-routes.ts`).

## What this does not protect against

An account does not protect against a compromised local OS user on the PC itself or an already-paired drive device that retains an active credential until revoked.

## Limits of this release

Strict lock boundaries and local-confirmation rules are enforced in `server/lock-boundary.ts` and `server/account/lock-routes.ts`.
