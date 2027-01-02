# Fork-only embedding: the PortOS frame contract V1

Carried on `portos` and never offered upstream (docs/FORK.md). One consumer: the
PortOS install that embeds this client in an iframe. The wire vocabulary names it
(`portos:connect`, `eidoverse:ready`, `eidoverse:navigate`), the navigable routes
are sections of PortOS's own interface, and the entity metadata driving the action
is the `portos/link` component PortOS writes when it projects its world. The
normative host-side contract is [PortOS Eidoverse docs](https://github.com/atomantic/PortOS/blob/main/docs/features/eidoverse.md), section
*Renderer capabilities and frame contract V1*.

## Capabilities

`GET /version` reports `capabilities`; the handshake is what proves a loaded
browser bundle speaks them, so a stale bundle against a fresh sequencer says yes
there and stays silent here.

| capability | what |
|---|---|
| `portosNavigation` | an action on a linked thing sends `eidoverse:navigate` |
| `objectInteraction` | that action rides the contextual use prompt (E, the pad's X / □, a tap) |
| `worldDeparture` | `portos:depart` closes the world connection before the host opens the next |
| `identityRenameRequest` | `/name` stages a draft in the host's identity settings |

`/version` also reports runtime capabilities that are not part of the handshake: `guestEntry` (docs/portos-guests.md) and `largeWorldColliders`, which tells PortOS this engine gives a horizon-scale landscape mesh its collider (upstream PR #334), so it may place one.

`portosResident: 1` advertises one dedicated resident credential path. PortOS generates a
`portos-resident-1.` bearer followed by 64 lowercase hex digits and stores only its SHA-256
in the private `WORLDS_DIR/.portos-resident.json` record (`v: 1`, exact `world`, random
32-hex `id`, short `name`, and `sha256`). It is honored only for joins to that world and
GLB uploads naming that world, the latter only with an explicit, current Owner grant.
The existing door key, bans, and world policy still apply. The credential is not valid
for guest/renderer sessions, other worlds, host setup or MCPL. The account identity is
separate from old resident enrollments; no role is granted by provisioning the file.
Removing the record refuses new joins and uploads; stop any active resident session as
well when revoking access. A direct local /health request can ask the running sequencer
to match the SHA-256 of the already known canonical world root without returning its path. Local `POST /portos-resident/identity?world=…` with the scoped
bearer returns only its opaque resident ID and display name for the world owner to grant access.
| `guestEntry` | `/?guest=1` is a host-admitted visitor door (docs/portos-guests.md) |

**Port to the current protocol.** The old-protocol build also advertised `objectLabels` and `labelPreferences`:
the floating-label overlay (upstream PR #168), which was closed as superseded by
the current protocol's string `label` and `description` components. This build ships no overlay, so
it claims neither, and a `portos:label-preference` message is ignored. The **Open
in PortOS** action that lived in the overlay's details panel is now the use
prompt's action for a linked thing.

## Configuration is the authorization boundary

Set `EMBED_PARENT_ORIGIN` to the host's exact `http(s)` origin — no path, no
query, not even a trailing slash, because the browser compares with `===`. PortOS
instead answers `/embed-config` at its own proxy, deriving the exact parent origin
from the browser-facing hostname and the PortOS port. Unset (the default) leaves
the bridge permanently dormant: an opener, a referrer and a query parameter are all
things a page claims about itself, and none of them is trusted in its place.
`GET /embed-config` returns the configured origin, or `null`, so leave the variable
unset on a public sequencer. The boot log says which (`embedded by: …`).

The host posts `portos:connect` with `version: 1` and a fresh nonce; the renderer
answers `eidoverse:ready` to that exact origin, echoing both and advertising its
capabilities. The receiver installs before the renderer has a scene (main.js
imports it first), and a connect that still arrives first is held until the
configuration answer lands. Each later message repeats the version and nonce; a
replacement connect or a reload retires the previous session, and its nonce stops
working. Anything unsupported or invalid is ignored, so an older client and a
standalone tab both keep a working scene.

## The host's component: `portos/link`

`{route, action?}` on a thing. the current protocol refuses an unregistered bare component name, so
the old protocol's `comp.portos` is spelled as a namespaced draft: kept, replayed and shown
honestly; the authority never reads it. **PortOS must write `portos/link`, not
`portos`.** A world owner may list it in `@world.trusted-components`.

While a validated session is live, a linked thing within reach offers, on the use
prompt and ahead of any of its own reactions:

- **open in PortOS** — any recognized section route;
- **teleport as guest** — `action: "visit"` with the route `/eidoverse` (the host's
  world launcher). A visit naming any other route offers nothing.

Activating it emits one `eidoverse:navigate` carrying the version, the nonce, the
entity id and that route — nothing else. A route is a rooted, lowercase path of at
most three segments; a URL, a query, a fragment, an escape, a traversal and any
path derived from an authored name are refused here before the host re-checks the
pair against its own legend. The press is re-evaluated when it happens, so a stale
prompt cannot send a moved or unlinked thing. The bridge issues no world request,
claims no lease, and never reads the log across the frame.

## Verification

`bun test/portos/portos-frame-test.ts` for the pure policy; `bun test/portos/portos-frame-dom-test.ts`
for the real receiver and the real use prompt: delayed configuration,
invalid/stale messages, navigation and teleport, session replacement and departure.
## Fork-only: gamepad under the PortOS frame

Carried on `portos`, not offered upstream (docs/FORK.md, docs/portos-frame.md).

PortOS retains destination selection, guest admission, and the departure
handshake. The pad's X / □ is the same contextual action as E or a tap: the use
prompt (`client/lib/ui/use-prompt.js`), which for a thing carrying `portos/link`
only requests the already-validated host route — no travel URL or credential is
ever accepted by the input layer. PortOS's main Eidoverse iframe already
declares `gamepad`; its guest iframe must also delegate it for cross-origin
guest worlds (host-side work, outside this repository).

Fork-only suites (in the gate): `portos-frame`, `portos-frame-dom`,
`departure`, `portos-rename`, `guest-entry`.

For physical acceptance under the frame, run `bun tools/interaction-preview.ts`.
It founds two disposable worlds in a temp directory, serves them on loopback
port 8993 with a stand-in parent on 8994 speaking the frame contract with
`allow="gamepad"`, and touches no installed world (it stops before writing
anything if 8993 is already taken; `bun test/protocol/interaction-preview-check.ts`
checks that). Open the printed parent URL, then exercise movement, look, jump,
and held use at the pod; the parent must report that the source departed
before joining the destination. Opened directly on 8993 (no host session), the
same pod offers an ordinary logged `use`. This fixture exercises the PortOS
frame contract, not a deployed PortOS host.

Physical acceptance on Windows, 2026-09-07 (the old-protocol build): Edge exposed
`Xbox 360 Controller (XInput STANDARD GAMEPAD)` with standard mapping. The
frame reported `PASS: departed source, entered destination, one human world`,
the source observer confirmed departure, and no page JavaScript errors
occurred. Not yet repeated on the current protocol.
