# Verification criteria v0.5

Report a finding only as far as you could prove that the event happens and that it causes real harm.
Do not delete the parts you could not prove. Mark them as unproven.

## Split each finding into claims and check each one

Split one finding into its smallest claims, and check each claim. The attributes are:

- Event: what happens
- Cause: why it happens
- Example: concrete inputs or values
- Numbers: distances, counts, ratios and the like
- Impact: the real harm to the user
- Reachability: through which path and under which conditions it happens
- Severity and category
- Proposed fix

The cause can be right while the example or the numbers are wrong. Do not judge a whole finding as a single right or wrong.

## Proof levels

- L0: claim only (not checked)
- L1: confirmed by reading the code (quote `file:line`; a guess from names does not count as L1)
- L2: reproduced the event by running it (there is a script and its output)
- L3: reproduced the real harm in user-visible output through a public API or the default path, and passed the checks below

Check claims about behavior by running them when you can (L2 or higher).
When you cannot run it, stop at L1 and write why you cannot run it.
Say whether the reason is the "execution environment" (GPU, OS, external dependencies, long runs and the like, which you cannot run here) or something else.
Treat "could not run it" and "ran it and found no real harm" as different things.

## Proof checks (required at L2 and above)

- **Did you run the target code**: show it by printing the import path or similar.
- **Control experiment**: confirm that the symptom goes away in a version with the cause removed (a patch or a swap).
  Also confirm that the swap actually took effect. A comparison where the swap missed proves nothing.
- **Follow the impact to its final use**: do not stop at an abnormal intermediate value.
  Check whether that value changes user-visible output.
  User-visible output covers not only return values and pass/fail, but also failure explanations, error messages, warnings, reports and logs.
- **Reachability**: check whether it happens with defaults, the public API and standard usage, or only with special inputs.
  Also check whether that input is within the contract (docstrings, type hints).
  A value within the contract is not a special input, even when it is extreme (very large, very small, a boundary, empty and the like).
  Also check that constraints in other parts (the caller's assumptions or validation) do not make it unreachable.
  When it does not happen with the reported example or conditions, do not stop there. From how the cause works, look for conditions within the contract
  under which it happens (such as the ends or boundaries of a value range), and write down the range you searched. If you find none, write "no real harm within the searched range".
- **Numbers**: compute them again yourself, and write what you measured and how (the definition).
  Check that you have not mixed them up with the value of another quantity or another condition.
  For a number that has more than one possible definition, compute it under each definition you can think of. Do not call it "wrong" because it does not match under one definition.

## How to write

- Separate facts from inferences. Mark inferences with "Inference:", and what would happen after a fix or in the future with "Future:".
- Write "unproven" for claims you could not prove. Unproven is not evidence of being wrong, so do not delete them.
  But do not raise the severity on the basis of unproven claims (except when all the conditions of "Important (harm unproven, execution environment)" below are met).
- If you notice a different problem while checking, keep it apart from the original finding.
  Apply the same proof requirements to that problem too, and write "unverified" if it is below L2.
  Do not count a rewording of something already written as a new problem.

## Legitimate usage (contract)

When judging reachability and severity, "legitimate usage" means usage written in one of the following.

- API documentation, docstrings, type hints
- tutorials, samples, tests

A value within the contract is a legitimate input, even when it is extreme. When a type hint or docstring accepts a type,
it is taken to accept the full range of that type, unless a range limit is written.

The same goes for extension points. Using a documented extension point (a base class documented as meant for subclassing, a hook and the like) is legitimate usage.
Undocumented subclassing or overriding is contract unknown.

Usage that is written nowhere is "contract unknown".
For contract unknown, write the severity both if the usage is taken as legitimate and if it is taken as outside the contract, and place it at Nit or below under the criteria below.
As the reason, write "Important depending on the contract".

When user-facing documents (API documentation, docstrings, type hints, tutorials) disagree with tests or comments in the code,
the user-facing documents take priority. Also write the disagreement itself into the finding.

## What Important means here

Severity is decided by **proven real harm**, not by the claimed impact.

- **Important**: any of the following, shown at L3.
  - With default or standard usage, user-visible output is silently wrong, or data is lost
  - With legitimate but specific usage, user-visible output is silently wrong ("legitimate" follows the contract definition above)
  - With input within the contract, it stops with an exception instead of the expected behavior (a correct result, or a normal failure report).
    Errors meant to report an input mistake are excluded (Nit below)
  - With usage within the contract, a failure explanation or error message shows something that is not true,
    or the explanation is lost because an internal exception replaces it
- **Important (harm unproven, execution environment)**: cannot reach L3 for execution-environment reasons, but a failure that matches one of the above
  can be read deterministically from the code (L1), or the event was reproduced by running it (L2).
  Show the path from the input to the failure with `file:line`, and do not rely on runtime values or guesses from names.
  Write "harm unproven (execution environment)" clearly in the finding.
- **Nit at most**: any of the following.
  - Happens only with input outside the contract, or with settings that cannot be met geometrically or physically (values within the contract do not go here, even extreme ones)
  - Reports an input mistake with a clear error as intended validation (the exception type and message show which input is rejected and why)
  - An intermediate value is abnormal, but user-visible output (as defined above) does not change
  - The real harm is unproven (except those that meet all the "execution environment" conditions above). Cases where you ran it and found no real harm (after searching for conditions within the contract under which it happens) also go here
  - Happens only with usage whose contract is unknown
- Whether a workaround is easy (whether calling it another way avoids the problem) is not a reason to lower the severity.
  Users may not notice that they need a workaround.
- Handle Pre-existing as by default.
