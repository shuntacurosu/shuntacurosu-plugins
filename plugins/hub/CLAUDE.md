# hub — development notes

Nothing here that the code already tells you. This file holds only the decisions you cannot see by reading it, and the traps we already fell into.

## After every change

```bash
claude plugin validate .        # checks the hook module the same way the engine does
(cd server && node --test)      # relay logic
```

For type checking, load the `plugin-authoring` skill. It tells you where the type definition file is. Run `tsc --noEmit` with a tsconfig that `include`s that file plus `hooks/` and `types/`.

The checks cannot tell you how delivery behaves, so send real messages in the `dev/` test environment. Check three cases: the receiver is idle, the receiver is running a tool, and the receiver is generating a long final answer.

## dev/ (for development only, not for users)

```bash
cd dev
cp .env.example .env               # put CLAUDE_CODE_OAUTH_TOKEN in it. Do not commit .env
docker compose up -d --build       # xterm + tmux console at http://localhost:8080
./tm.sh say alpha "/hub:rc on"     # drives claude inside a container from outside (type / say / key / cap)
./tm.sh cap bravo 20
```

- The sessions are `alpha@host-a`, `bravo@host-b` and `charlie@host-b`. alpha and bravo/charlie are on separate networks and reach each other only through the server. The plugin is the folder one level up, mounted read-only.
- Saving a plugin file hot-reloads the running sessions. After adding or removing a command (`commands/*.md`), run `docker compose restart alpha bravo charlie`. Run `rc on` again after the restart.
- Checking slash commands and `@@` does not call the model. Checking that a message is actually delivered runs the model on the receiving side.
- `dev/console/` is for testing only. It has no authentication and holds docker.sock. Never expose it. It loads the relay logic straight from `server/hub.js`, so fix things only in `server/`.
- `dev/probe/` is a separate plugin that re-measures the basis of the design, namely that messages can be delivered at the same timing as the built-in SendMessage. If delivery looks off after a Claude Code update, run `dev/probe/measure.sh` (expected results are at its top).

## Delivery design (changing it needs a reason)

Incoming messages are delivered at the same timing as the built-in SendMessage.

- During a turn → `$.session.append` (a user line). The model reads it at the next step.
- Idle → `$.prompt.submit`. It becomes a new turn.
- A line appended during the final step is never read before the turn ends. If `unreadInTurn` is still nonzero, `turn.complete` wakes the session. A finished tool always leads to another step, so the completion of `tool.call` resets it to 0.

What we tried that did not work:

- `$.session.send` to the session itself (riding the built-in delivery path) is rejected as "addressed to self", whether you give a session ID or a socket.
- `ui.render` for `UserMessage` is not called for lines this plugin itself sent with `$.prompt.submit`. A line that arrives while idle cannot be shown collapsed. So the envelope is kept short, and how to read it is explained in the `send_message` tool description.
- Do not hook `turn.step`. That would route the model's whole response stream through this plugin.

## Engine constraints

- `$` can be passed only to function declarations at the top level of the file (passing it to a closure or to a variable holding an arrow function fails validate). Write `$.env.get` names and `$.state` references as string literals.
- The name `/hub:rc` comes from declaring it in `commands/*.md`. `$.command.register` cannot use `:`, and a bare `rc` collides with an alias of a built-in command. The cost is that `immediate` (run at once during a turn) cannot be set. That is why there is no slash command for sending, only `@@`.
- The body of `commands/*.md` reaches the model only when the hook did not answer. It is worded so the model reports that the plugin is not running.
- The engine puts a `{ drop }`ped prompt back into the input box. On a successful send the plugin clears it itself (`clearDraft`).
- Module variables are lost on reload. The only thing whose loss matters is whether rc is on, and that lives in `$.state`.

## Where the name `hub` is baked in

To rename, change all of them together: `plugin.json`, `PluginState` in `types/index.d.ts`, `isOnRef`, the tool names `mcp__hub__*`, the match in `command.run`, and the user-facing text.

## server/

- `hub.js` is pure logic that knows nothing about HTTP. `index.js` is the HTTP part. The only authentication seam is `userOf()` in `index.js`.
- This is a sample in a public repository. Do not bring in a specific auth system or any organization's specifics. Do not add dependencies either.
- A session counts as alive while it holds a long poll. When you change `GRACE_MS` or `TAKEOVER_MS`, test that the successor of a killed session can take over its name and unread messages.

## Who reads which document

`README.md` is for users and covers only how to use the plugin. Architecture and implementation notes go here.
