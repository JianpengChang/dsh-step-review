# Step Review

Review-gated steps for **DeepSeek Harness**: implement one Timeline leaf per turn, then stop for a GitHub-style, line-by-line review of the diff before the next step.

**中文说明：[README.zh.md](README.zh.md)**

Built for kernel and driver work, where a five-file change is easy to judge only when the diff is small enough to read line by line — and where "looks plausible" is not the same as "reviewed".

## Why

An agent that finishes a whole feature in one turn hands you one giant diff at the end. This bundle moves the review point forward:

- the plan lives in a Timeline tree, one verifiable leaf at a time;
- each leaf ends the turn, so **the turn's change comparison is exactly that step's diff**;
- while a step waits for you, the agent cannot edit the workspace — not "should not", cannot;
- your verdict (pass, or comments) is the only thing that starts the next turn.

## Features

- **One step per turn.** The agent finishes a leaf, then calls the `review_step` tool, which records the step and calls `concludeTurn()`. The turn ends deterministically instead of relying on the model to stop.
- **Review only what changed files.** Steps that edit source, configuration, or documentation pause for a verdict — press **Pass** and the diff panel takes comments. Steps that only install tools, build, or investigate still pause, but their control reads **Continue**: no verdict, no diff to judge.
- **Mutation freeze.** Once a leaf is marked done (`status: "done"` or a filled `done: [n, n]` counter), `write`, `edit`, `apply_patch`, `str_replace_editor`, `bash`, `subagent` and `subagent_fork` are denied. Denials happen in `tools/pre-execute`, before any approval prompt, with `tools.guard` as the monotonic backstop. The model receives the reason.
- **Line comments on the diff.** The shipped change-review panel is taken over: click an edited file, get the same diff as before, and comment on any line with the `+` gutter (⌘/Ctrl+Enter saves, Esc cancels). Unified and side-by-side, line wrap, and open-in-application are all there.
- **Comments are not always change requests.** "Why is it written this way?" and "confirm this is intended" are normal reviews. Delivered feedback asks the agent to **answer every point** — change the code where a change is needed, explain where it is not.
- **Quiet delivery.** Verdicts are sent with `source: { form: 'notice' }`, so the transcript shows a single expandable row instead of a user bubble.
- **Survives a reload.** The pending gate is re-derived from the session log, so reloading the plugin (or restarting DSH) neither loses an unanswered review nor silently unfreezes edits.

## Install

The package is a complete DSH bundle: **no npm dependencies, no build step**. The host half imports only `node:crypto`; the web half uses `react` from the browser module table.

```bash
git clone https://github.com/JianpengChang/dsh-step-review.git
```

Then install it into a profile — any one of:

1. **Plugins → Add plugin**, pick the directory;
2. `dsh plugin add /absolute/path/to/dsh-step-review`;
3. ask the agent to run `plugin_manager` with `install_bundle` and the directory path.

Local directory installation is a symlink: keep the directory where it is. The bundle requires a matching DSH version (`engines.dsh: ^0.3.0-rc.4`). It applies per profile.

## Usage

1. Describe the feature. The agent builds a Timeline tree of verifiable leaves and works on **one leaf per turn**.
2. When the leaf is done and verified, it calls `review_step` and the turn ends.
3. Click a file in the changed-files card — the right sidebar shows the diff. Comment on the lines you care about.
4. Either:
   - press **Pass** under the changed-files card to let the agent continue, or
   - press **Send review** in the panel to deliver the comments; the agent revises the same leaf and submits again.

The panel adds no extra entry points and no step narrative: it shows the diff and takes comments.

## Configuration

A bundle row may carry `config`:

| Field | Default | Meaning |
|---|---|---|
| `stepTool` | `review_step` | Name of the tool that submits a step for review |
| `denyTools` | `["write","edit","apply_patch","str_replace_editor","bash","subagent","subagent_fork"]` | Tools refused while a step waits |
| `pause` | `always` | `always` pauses every leaf, `files` only ones that edited files, `never` runs the whole plan in one turn |

`subagent` is denied by default because a subagent runs in its own session, which a session-keyed freeze cannot see. **New write tools (an SSH/MCP editor, for example) must be added to this list**, or they will bypass the freeze.

Freezing follows the same rule as the gate: a turn is only frozen once it has edited files, so an installation or investigation step keeps its ordinary behavior.

## How it works

```
agent  finishes leaf N → review_step(step, summary, files, notes)
                          ├─ records the gate (step, summary, files, change seq, turn)
                          └─ exec.concludeTurn()  → turn ends; this turn's diff = this step
you    click the file → read the diff → comment → Send review   (or press Pass)
                          └─ POST /api/step-review.submit
                               ├─ gate pending: step context + verdict, freeze lifted
                               └─ no gate: a plain "turn N review comments" message
                               agent.followup(...) → the next turn
```

- The tab **type and address** are the shipped `changes-review` ones; this bundle registers an implementation in the `extension` band, which shadows the built-in body rather than replacing it. **Disable the plugin and the built-in panel comes back**, addresses and parameters unchanged.
- Diff data still comes from the shipped routes `/api/changes.summary` and `/api/changes.diff`. This bundle adds only `/api/step-review.state` and `/api/step-review.submit`, both inside the Connection authentication fence.
- Styling uses the host theme tokens (`--dsw-alias-*`, `--ds-font-family-code`, `--dsw-radius-sm`, `--dsw-shadow-lv3`) and inherits the profile font size.

## Limitations

- Gate state is a cache. After a restart it is rebuilt from the session log, which holds the `review_step` calls; if the log has been pruned past them, the gate is gone.
- The change comparison comes from per-turn git snapshots and **does not attribute changes to a session**: files another session writes concurrently in the same worktree show up in your turn.
- Outside a git repository (some remote-workspace mirrors, for example) only whole-file changes made through `write`/`edit`/`apply_patch` are recorded.
- The panel reads the shipped change routes; if change recording is unavailable, the panel has nothing to show.

## Repository layout

```
index.js            host half: step tool, freeze, prompt protocol, two routes
client.js           web half: the review panel takeover and the pass control
cordis.patch.yml    bundle entry row
locale/{en,zh}.json plugin page title and description
icon.svg            plugin icon
test/panel.mjs      headless panel test (fake hook runtime + fake fetch)
test/host.mjs       headless host test (fake context; freeze, gate, submit, recovery)
```

## Development

No build step. After editing `index.js`, re-open the plugin in **Plugins** (or have the agent call `set_plugin`) for the host half to take effect; `client.js` is hot-reloaded within about half a second.

```bash
node test/panel.mjs   # summary → files → diff → line comment → submit, plus refusal branches
node test/host.mjs    # leaf done → freeze → review_step → state → submit → unfreeze → recovery
```

## License

[MIT](LICENSE)
