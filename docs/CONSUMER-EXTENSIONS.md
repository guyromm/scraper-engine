# Consumer extensions: the zip, its bootstrap.json, and what it pre-approves

A **consumer extension** is a copy of this extension that another person installs from a zip built on an existing
install (the *producer*). The zip carries the built extension and **no data and no app code**. On its first P2P
connect the fresh install pulls the chosen apps from the producer and downloads the chosen tables. All of this is
driven by one file in the zip, `bootstrap.json`.

## Building one

On the Apps page:

- **⬇ Extension (.zip)**: the plain zip. It hands over every app and table this install shares, and **no secrets**.
  The recipient collects with the apps' own config, like the producer.
- **⚙ Build a consumer zip…** (URL key `zipb=1`) chooses what the zip hands over:
  - **Apps:** default is the apps enabled here. Unticked apps are never pulled or installed.
  - **Tables per app:** default is all. Unticked tables are never auto-downloaded.
  - **Log sharing:** the producer's log readers' *public* keys, so the recipient can share its logs with them.
  - **The recipient collects too:** off by default, so the recipient only browses what it downloads.
  - **Include this install's trust-group secrets:** off by default. See below before ticking it.

The same builder runs from the console or over CDP: `window.__buildConsumerZip({ source, scope })` on host.html
(`source: 'store'` builds from the DB-store engine dist, `'running'` from this extension's package).

## bootstrap.json

Written by `synthBootstrap()` (`src/dashboard-host/lib/self-package.js`). The fresh install reads it in
`applyBootstrapConfig()` (`src/offscreen/index.js`) before P2P starts.

| key | meaning | applied |
|---|---|---|
| `autoPullPeer` | `{peer_label, slug:'*', enabled:1}`: trust the producer (its display name) for app code and data | once |
| `extraPullPeers` | more producers trusted the same way (e.g. a peer with a public IP for a recipient behind NAT) | once |
| `autoPullDeny` | the producer's apps outside `scope.apps`: deny rows, which beat the `'*'` row | once |
| `autoDownload` | `{table: {flavors:['ids','data']}}` for chosen tables, `{enabled:false}` for the rest | once |
| `scope` | `{apps, tables, collect, trustGroups, logShare, peers, view}` as chosen; stored as `_meta.p2p_consumer_scope` | once |
| `view` | per-app default view, e.g. `{facebook: {label, pages:[urls]}}` → `_meta.view_default:<slug>` | once, never overwritten |
| `logShare` | `{readers:[{id, publicJwk}]}`: public keys only; turns log sharing on if none are set yet | once |
| `trustSecrets` | `[{label, secret}]`: only with `scope.trustGroups === true` | merged additively on every boot |
| `generatedAt`, `note` | provenance; the note says when the file carries a credential | — |

"Once" means inside the `_meta.bootstrap_applied` guard: a reinstall over an existing DB changes nothing.

What a scope does on the recipient:

- `p2p_consumer_scope` limits apps and tables from **every** peer, not only the producer. Without a table list, the
  limit falls back to the in-scope apps' table prefixes.
- `p2p_auto_install` is turned off, so no other app code is dropped onto the install.
- `consumer_collect` is `0` unless `scope.collect` is true, so the apps' seed config (capture targets, search
  queries) is not instantiated.

## What the zip pre-approves, and why that is acceptable

Installing the zip **is** the consent. The recipient chose to install a build from this producer, to run its apps
and receive its data, and nothing more is granted:

- **App code from the producer:** auto-pulled and auto-enabled **only during the bootstrap window**
  (`_meta.p2p_bootstrap_pending`), which closes after the first successful sync. After that, no peer can auto-enable
  an app on this install; updates follow the normal trust rules.
- **Data:** only the chosen tables, downloaded *into* the recipient. Trust only goes one way: the bootstrap makes the
  recipient trust the producer, and gives the producer no trust in the recipient. A secret-less zip never makes the
  producer auto-pull the recipient's code or data.
- **Nothing from other peers beyond the scope:** a scoped install takes no app or table outside its scope from
  anyone, and does not auto-install apps.
- **Logs:** only public keys travel. The recipient signs its own logs with a key it generates itself, so a zip lets
  nobody read anyone's logs.

### The known limit: name-based trust

Without trust-group secrets, the recipient identifies its producer by **display name only**. A display name is
self-declared, so another peer announcing the same name during the bootstrap window could be taken for the producer
(`autoPullRowMatchesPeer`: a name-matched allow row counts for any peer when the install has no trust secrets).

What limits the exposure:

- the scope: only the chosen apps and tables;
- the short bootstrap window for enabling apps;
- deny rows, which match by name for everyone, since restricting is always safe.

This is the price of not shipping a credential. A stronger fix is to put the producer's own public key in the zip
and verify it on connect. That is a separate change.

## Trust-group secrets: never in a zip that leaves your machines

A trust-group secret is a **credential**. Whoever holds it joins that trust group, is trusted peer-wide by every
member (app code and data in both directions), and keeps that trust after a DB wipe, since `trustSecrets` is
re-merged on every boot.

So:

- The default is **no secrets**, in both the plain button and the builder. This was changed in board #37; before it,
  the plain button shipped every secret.
- Tick **include trust-group secrets** only for a zip that installs on another machine *of your own*. When ticked,
  the zip's `note` says it carries a credential, and the file must be handled like a password.
- Never send such a zip to another person, project or host, and never over the board or any public channel.

## The pyramid: each zip shares data with the install that built it (default)

Since board #37 (the maintainer, 2026-11-29: "consumer zips generated by default pre-trusting the ext instances that generated
them, also sharing data to them"), every zip gets a **share secret of its own**, minted when it is built
(`p2p:zip-create`, `bootstrap.json` key `zipGroup`). Builder option `pyramid: false` turns it off. Nothing about the
builder's real trust groups changes: they still go into a zip only when ticked (above).

Both sides store the secret in `_meta.p2p_trust_secrets` as an entry `{label: 'zip:<zipId>', kind: 'zip', role, apps,
tables, parentName}` (`src/shared/zip-groups.js`). It gives the zip its own trust room, discovery room and per-app data
rooms, separate from every other zip and from the real trust groups.

| | the PARENT (built the zip) | the CHILD (installed from it) |
|---|---|---|
| code | serves the zip's apps + engine, public line only | takes code from the parent, for the zip's apps + engine |
| code from the other side | never (not even as an update candidate) | n/a |
| data down | serves only the zip's apps/tables | downloads the parent's seeds |
| data up | **downloads the child's data and treats it as its own** (pushed to clients at once, #5388 choice (b)) | advertises its data for the zip's apps to the parent only |
| siblings (other installs of the same zip) | members like any child | ignored: nothing taken, nothing sent |

A child can build zips of its own, so the installs form a tree and data climbs it level by level.

### Attribution: which rows came from which zip (the maintainer #5391)

- Every peer id met in a zip room is recorded in the engine table `zip_member` (all ids: a peer gets a new one on every
  page load). A child also reports up the members of the zips it built (`depth >= 1`, `via_peer_id` = the child), so the
  top of the tree knows its whole subtree.
- At ingest from a zip child (`ingestProvenance` / `zipRowProvenance`): a relayed row keeps its origin only if that
  origin is a member of the zip's subtree, anything else is attributed to the sending child, and a row that claims to
  originate on the receiving install is refused (an echo of our own row, or a forgery that would otherwise turn into
  'local' data). So every stored row from zip Z has `import_peer_id` in `zip_member(zip_id = Z)`.
- `import_peer_id` / `import_peer_name` travel on through P2P (the origin is kept across hops). A push remote sends them
  to its client only if its `push_options.columns` includes them; remotes with a column whitelist drop them.

The rows of one zip (any snapshot table with provenance columns):

```sql
SELECT t.* FROM fb_group_posts_snapshot t
  JOIN zip_member z ON z.peer_id = t.import_peer_id
 WHERE z.zip_id = 'a1b2c3d4e5f6' AND t.import_source = 'peer';
```

### Revoking one zip, and purging its data

- **Revoke**: remove the group `zip:<zipId>` (Apps page, Trust groups; message `p2p:remove-trust-secret`). The install
  leaves that zip's rooms at once and takes nothing more from it, not even a file that finished downloading before
  (the ingest refuses it). Other zips and the real trust groups are untouched. On a child, `_meta.p2p_zip_revoked:<id>`
  keeps its `bootstrap.json` from re-adding the group on the next boot.
- Revoking deletes no data: the zip's rows and its `zip_member` rows stay, so they remain attributable.
- **Purge** is a separate, explicit action, never automatic: for each snapshot table, the same join as a DELETE, e.g.
  `DELETE FROM fb_group_posts_snapshot WHERE import_source = 'peer' AND import_peer_id IN (SELECT peer_id FROM zip_member
  WHERE zip_id = ?);`. Rows already pushed to clients stay there; tell the client which ones (same query) if they must
  go. Peers that pulled them from us keep them with the same origin, so they can run the same query on their side.

### Known limits

- The child recognises its parent by the parent's **display name** (as the bootstrap's auto-pull row always did); a
  sibling naming itself after the parent would be taken for it. A signed parent proof is a follow-up.
- Any install holding the zip can download the parent's scoped seeds (that is the zip's purpose); a leaked zip exposes
  exactly what it was built to share, and is cut off by revoking it.

## Verifying a zip

`tools/e2e-chain-sync.mjs` builds a consumer zip from a dev instance, installs it on a fresh profile (#2), builds a
zip from #2 (#3), and checks app installs and table row counts along the chain. Test Chromes run on Xvfb `:98` only.
To check a zip by hand, unzip it and read `bootstrap.json`. A zip built without secrets has no `trustSecrets` key.
