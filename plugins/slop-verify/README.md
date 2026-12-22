# slop-verify

Holds back `/code-review` findings instead of passing them on as they are. A verifier subagent that can run code checks each finding for whether the event happens and whether it causes real harm. Only the checked result is delivered, in a new message.

## Install

Run this command at the Claude Code prompt.

```
/plugin install slop-verify --marketplace shuntacurosu/shuntacurosu-plugins
```

## Requirements

- Node.js 20 or later and npm on PATH. Node prepares and checks each verification.
- git. The verifier works inside a copy of the working tree (git worktree).
- For Python projects, the repository's `.venv`. The verifier uses that Python.
- On Windows, PowerShell 7 (`pwsh`). The verifier's commands run inside the Microsoft MXC sandbox.
- On Linux, bash and bubblewrap (`bwrap`). The verifier's commands run inside the MXC sandbox (bubblewrap).

On the first verification, `@microsoft/mxc-sdk` is installed with `npm install` into the plugin's data folder (about 90 MB, Windows and Linux).

## Usage

1. Run `/code-review` in an interactive session.
2. When the review ends, a notice that the findings are being verified arrives instead of the findings.
3. When the verification ends, the report arrives in a new message. Verification of about 20 findings takes about 8 to 35 minutes. The slowest verifier decides, for example one that has to prove a race condition.

The findings are shared among up to 6 verifiers that work at the same time, about 4 findings each. Findings that are close to each other in the code go to the same verifier. The result is one report.

The report has up to six sections.

| Section | Meaning |
|---|---|
| Proven Important | Real harm that users can see, reproduced through the public API and confirmed by a second run without the verifier. To fix |
| Important (harm unproven, execution environment) | Cannot be reproduced for execution-environment reasons, but the code determines the failure |
| Unproven or contract unknown | The documents do not settle whether the usage is legitimate. A person decides |
| Not verified | A verifier ended without a verdict for these findings. A person decides |
| Nit | May be skipped |
| Other problems | New problems that the verifiers noticed. Two verifiers can report the same one |

With `/slop-verify-findings <findings JSON>`, you can send findings you already have to the verifier without going through `/code-review`. The file holds an array of findings or an object `{"findings": [...]}`, either as plain JSON or in a Markdown `json` code block. When the ids are missing, repeated or not whole numbers, the findings are numbered again from 1.

The verification criteria are in [policy/REVIEW.md](policy/REVIEW.md).

Before delivery, the checks compare each verdict with what the criteria require for its severity.

| Severity | Required |
|---|---|
| Important | Proof L3, event reproduced, harm yes or conditional, contract known |
| Important (harm unproven, execution environment) | Proof L1 or L2, harm unproven, blocked by the execution environment, contract known |
| Nit | Nothing |

For each Important finding, the verifier also leaves a repro command and a control. The control is a copy of the source files without the cause of the problem. After the verifier ends, a script runs the repro twice in the sandbox.

1. On the reviewed code, the repro must fail.
2. With the control copied over the reviewed code, the same repro must pass.

If both hold, the report says "re-run confirmed". If not, the finding moves to "Unproven or contract unknown" with the reason, and the status of the run stays `ok`. One run of a repro may take 120 seconds. After 20 minutes in total, the remaining proofs count as not confirmed. The script cannot judge whether a repro checks the right thing. It only shows that the control makes the difference.

A claim of L2 or L3 also needs at least one command that the sandbox recorded. A verdict that misses a requirement moves to "Unproven or contract unknown", and the report shows the severity it claimed. A new problem stays in its own section and shows the same remark.

A verdict that misses a requirement in the table or has no recorded command sets the status of the run to `invalid`, and the report says so. An id that is used twice and a missing location or basis do the same.

## Per-repository settings

The verifier's environment is set automatically from the repository being verified. To change it, put `.claude/slop-verify.json` in the repository. Every field is optional.

| Field | Default |
|---|---|
| `python` | The Python in the repository's `.venv` |
| `pythonpath` | `src` if it exists, otherwise the repository root |
| `copyIgnored` | `.py` files that git ignores under `pythonpath` (such as a generated `_version.py`). They are copied into the copy |
| `submodules` | If `.gitmodules` exists, submodules are initialized in the copy |
| `rules` | An array of sentences the verifier must follow. Example: `["Do not change the submodule under ext/."]` |
| `sandboxReadonly` | An array of folders the sandbox may read |

## Environment variables

| Variable | Meaning |
|---|---|
| `SLOP_VERIFY_MODEL` | The verifier's model. Default `opus` |
| `SLOP_VERIFY_EFFORT` | The verifier's effort. Default `xhigh` |
| `SLOP_VERIFY_MAX_TURNS` | The verifier's maximum number of turns. Default 400 |
| `SLOP_VERIFY_PARALLEL` | The maximum number of verifiers per review. Default 6, or three quarters of the CPU cores if that is less |
| `SLOP_VERIFY_POLICY` | The verification criteria file. Default `policy/REVIEW.md` |
| `SLOP_VERIFY_OFF=1` | Do nothing |

## What the verifier can do

- Each verifier works inside its own copy of the working tree. The copy includes uncommitted changes.
- The verifier's commands run in PowerShell on Windows and in Bash on Linux, inside the MXC sandbox.
  - It can write only inside the copy and, on Windows, in a private temp folder that `TEMP` points to. On Linux, writes outside the copy (including `/tmp`) do not fail, and they vanish when the command ends.
  - It can read the copy, the tools on `PATH`, the Python environment, Git, the original `.git` and the folders of the operating system. To let it read more, use `sandboxReadonly`. It cannot read your home folder, so your own Git settings do not apply.
  - On Windows, each verification first tries to start `pwsh` with these limits. If that fails, the verifier can also read the whole system drive (`C:`), but not write there. The report then has a note about it.
  - There is no network.
  - Only allowed environment variables are passed in.
  - Past the timeout, the command is stopped together with the child processes it started.
- On Windows the Bash tool is not available. When the verifier tries it, it is told to run the command in PowerShell.
- Read, Write, Edit, Grep and Glob calls that point outside the copy are refused.
- The checks confirm that the original checkout is the same before and after the verification.

## Where the records are

The records of each verification stay in `runs/<id>/` in the plugin's data folder.

| File | Contents |
|---|---|
| `delivery.md` | The text delivered to the session |
| `report.md`, `verdicts.json` | The reports of all verifiers and the verdict for each finding |
| `parts/<n>/work/` | Scripts and outputs that verifier `n` wrote |
| `parts/<n>/raw/` | The commands of verifier `n` (`commands.jsonl`) and of the second runs (`reruns.jsonl`). The results of the second runs are in `reruns` in `run.json` |
| `run.json` | Commit, criteria version, cost, time, check results, status (`ok`, `invalid`, `failed`) |

## Good to know

- It works only in interactive sessions. It does not work with `claude -p`.
- The MXC sandbox works on Windows and Linux. On macOS the verifier uses Bash without a sandbox (not tested on macOS). The checks find writes by comparing before and after.
- On Linux, when the sandbox cannot be used (no bubblewrap, namespaces cannot be created and so on), it also runs without a sandbox. Without a sandbox, the proofs are not run again. The first line of the report says "sandbox: none", and the reason is in `sandbox.reason` in `run.json`.
- Inside Docker, bubblewrap cannot create namespaces under the default seccomp. Pass `--security-opt seccomp=unconfined`, or a seccomp profile that allows `clone`, `unshare`, `mount`, `umount2` and `pivot_root`. A non-root user (`--user`) and `--init` are also recommended. The tested settings are in [notes/linux-sandbox in llm-slop-research](https://github.com/shuntacurosu/llm-slop-research/tree/main/notes/linux-sandbox).
- The verifier can read the original repository's `.git`. It can see committed content and refs.
- The cost is how much the whole session's cost grew during the verification. About 20 findings cost around 8 USD. One verifier (`SLOP_VERIFY_PARALLEL=1`) costs about half of that and takes about twice as long.
- When the session that started a verification ends, another session in the same folder delivers the findings as "unverified". It first waits about 2 minutes for a sign of life from the first session, so a verification that is still running is left alone. After 120 minutes, the report is delivered without waiting for the verifiers that are still running. Their findings are listed as not verified, and the results of the others count.

## Run the tests

Run both commands in the root of this repository. The second one needs Node.js 22. Both use a stand-in for the sandbox, so they install nothing and start no verifier. CI runs them on Linux and Windows for every pull request.

```
claude plugin test plugins/slop-verify
node --test "plugins/slop-verify/tests/*.test.mjs"
```

This plugin was built in experiments E5 and E8 of [llm-slop-research](https://github.com/shuntacurosu/llm-slop-research).
