# How this fork is branched

| Branch | What it is | Syncing |
|---|---|---|
| `main` | A clean mirror of `upstream/main`. Nothing of ours is ever committed here. | Fast-forward only. |
| `fix/*`, `codex/*` | One branch per upstream PR, while it is open. Cut from `main`. | Rebase on `main`; delete when the PR merges or closes. |
| `portos` | `upstream/main` plus the PortOS additions. **This is what deploys.** | Merge `main` into it. |

`main` deliberately does not deploy. `deploy/deploy-vps.sh` tracks `origin/portos` (override with `DEPLOY_BRANCH=`), where
upstream's copy of the script tracks its `deploy` tag.

There is no `contrib/pending-upstream` integration branch any more: as of 2026-12-23 no PR of ours is open upstream. Recreate
one only if several open PRs need to run together on `portos`.

## Seeing what is different

```sh
git diff main portos          # the whole answer to "what is PortOS-specific here"
git log --first-parent --oneline portos ^main
git fetch upstream && git log --oneline main..upstream/main   # what we have not taken yet
```

## What lives on `portos`, and why it isn't upstream or in PortOS

**The bar.** Ideally `portos` is empty. A commit stays here only when it is
specific to PortOS *and* can't be done from PortOS's side. Anything generic goes
upstream as a PR; anything PortOS can do as an ordinary client of the world (the
authority's requests, MCPL, the HTTP routes) belongs in PortOS. Every row says
which, and the "next step" column is the debt.

| Commit | What it does | Verdict | Why | Next step |
|---|---|---|---|---|
| `docs` (this file, deploy script) | Branch topology; deploy follows `portos`. | **Keep** | Fork infrastructure, nothing to offer. | — |
| `portos` frame bridge | The iframe handshake with the PortOS host: an operator-set exact parent origin (`EMBED_PARENT_ORIGIN`), `GET /embed-config`, `/version` capabilities, "Open in PortOS" / "teleport as guest" on the use prompt for things carrying `portos/link`. | **Keep** | One consumer, and its vocabulary (`portos:connect`, `eidoverse:navigate`, PortOS's routes) is PortOS's own. It is dormant by default (no `EMBED_PARENT_ORIGIN`: answers nobody), writes nothing to the log and claims no lease. | If upstream ever wants embedding, offer the *generic* shape: exact trusted origin, receiver before boot, a nonce a reload retires, outbound messages naming only scene entities and host-rechecked routes. The PortOS names stay here. |
| `net: leave a world` | The client leaves a world cleanly (answers in-flight requests, cancels redials) before the host navigates to the next. | **Keep, with the bridge** | Only an embedding host swaps worlds under a live page. | Goes upstream with the generic embedding shape, if that ever happens. |
| `/name` hosted rename | Inside a PortOS session, `/name` hands off to PortOS's World Design. | **Keep, with the bridge** | Identity is staged in a PortOS surface; standalone it behaves as upstream. | Could be folded into the bridge commit. |
| `interaction` teleport pod | Now only a hand-test rig (`tools/interaction-preview.ts`) and docs: the pod's routing moved into the bridge on the port. | **Weak** | No runtime code left; it's a test rig for the bridge. | Fold into the bridge commit, or drop. |
| `guest entry` | `?guest=1` makes a join anonymous (ignores the browser's sign-in, agent tokens, TRUST_NAMES), and admits it only where the owner set `@world` `portos/guests {admit: true}`. | **Revisit** | The anonymous-entry half is generic (a visitor choosing to arrive without their account) and is only ever a *reduction* in authority. The opt-in half overlaps upstream's own `access` and `default-role.guests`. | Propose `?guest=1` upstream as "enter anonymously"; replace `portos/guests` with upstream's access settings; then this row is empty. |
| `version: largeWorldColliders` | `/version` reports `largeWorldColliders: 1`; PortOS places landscape assets only where it does. | **Keep, with the bridge** | The capability name is PortOS's; the engine half (colliders for horizon-scale meshes) is upstream PR #334. | Fold into the bridge commit on a quiet sync. |
| managed visitors (3 commits) | A loopback-only, bearer-gated broker for PortOS-managed nonhumanoid (`fly-v1`) visitors: scoped leases, bounded deadlines, a separate presence packet, no log writes. | **Keep (experimental)** | Deliberately *not* world-agent rights or aid1 identities, so it can't ride MCPL; it serves one external system (fly-garden via PortOS). Disabled unless its two env vars are set. | If it matures past an experiment, propose "managed visitors" upstream as an operator feature. |
| managed world recovery and identity (#21, #23, #24, #26) | World-scoped PortOS resident credentials, a maintenance lease over the worlds root, owner-verified recovery of legacy worlds, and adoption of an unbound imported owner. | **Keep** | Operator paths for PortOS-managed installs. | — |

Gone from here, and why (2026-11-15):

- **residency** (`portos/residency`, its planter, `GET /residency`, a `look()` line): dropped, not moved. Nothing in PortOS plants a marker or reads `/residency` (its proxy only forwarded the path), so moving it would have moved dead code. A world that holds a `portos/residency` record keeps it: the engine stores and shows a namespaced component without reading it. The code is `9150fe22` (and the pre-port backup branch) if PortOS ever wants household markers; it would live in PortOS as an ordinary client (authority requests, `world_history`).
- **landscapes** and **client-boot-check**: offered upstream as #334 and #335 (the boot check rewritten as the gate suite `client-parse`, on Bun's parser), and both have since merged, so they arrive through `main`.
- **probe-harness** `launchBrowser({args})`: dropped. Nothing passed `args`.

The `models` loading-phase fix that used to live here is part of PR #166 now. The
port from the first protocol to this one (2026-11-13) rebuilt every override above on
this protocol's shapes; each commit's body says what changed. Names PortOS writes:
`portos/link` (was `portos`) and `portos/guests` (new).

## Syncing upstream

```sh
git fetch upstream
git checkout main && git merge --ff-only upstream/main && git push origin main
git checkout portos && git merge main
bun test/gate/run.ts          # the full gate; browser suites need EIDOVERSE_DIR
git push origin portos
```

A file no PortOS commit touches should end a sync identical to upstream's: take theirs on conflict, and check with
`git diff main portos --stat`. Watch auto-merged client files for a listener or `registerSystem` call that now appears
twice. Gate suites are discovered by file name under `test/` (`// gate:` header for options), so a PortOS suite lives there
and there is no list to merge.
