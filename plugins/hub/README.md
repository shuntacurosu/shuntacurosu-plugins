# hub

A plugin that lets you send messages to your own Claude Code sessions running on other hosts.

Claude Code's built-in SendMessage only reaches sessions on the same machine. hub puts one relay server in between, so the same works across hosts. Each session only makes outbound HTTP connections to the relay server, so the hosts do not need to reach each other directly.

## Install

In the Claude Code prompt:

```
/plugin install hub --marketplace shuntacurosu/shuntacurosu-plugins
```

Install it on every host that should exchange messages.

## What you need

1. **A relay server**: one, somewhere every host can reach over HTTP. A sample is in this plugin's `server/`.
2. **Environment variables for each session**: where the relay server is, and a token that identifies you.

## Run the relay server

It runs on Node.js 20 or later with nothing else to install.

```bash
cd server
RC_TOKENS="any-string:alice" PORT=8080 node index.js
```

`RC_TOKENS` is a comma-separated list of `token:username`. Only sessions with the same username connect to each other. Sessions of other users do not even show up in the list.

```bash
RC_TOKENS="tokenA:alice,tokenB:bob" node index.js
```

This is a sample. If you expose it as is, note the following.

- It speaks plain HTTP. Tokens travel over it, so put it behind a proxy that terminates TLS.
- The roster and unread messages live only in memory. Restarting the server drops unread messages (sessions reconnect on their own).

## Start a session

```bash
export RC_HUB_URL=http://relay-server:8080
export RC_HUB_TOKEN=tokenA
claude
```

| Environment variable | Meaning |
|---|---|
| `RC_HUB_URL` | URL of the relay server (required) |
| `RC_HUB_TOKEN` | Token registered on the relay server (required) |
| `RC_AGENT_NAME` | Name of this session. Defaults to the name of the working folder |
| `RC_HOST_NAME` | Name of the host. Defaults to the output of `hostname` |
| `RC_AUTO_ON` | Set to `1` to turn `rc on` automatically at startup |

A session is addressed as `name@host` (for example `alpha@host-a`). If a session with the same name already exists, a number is added, as in `alpha-2@host-a`.

## Usage

| Action | What it does |
|---|---|
| `/hub:rc on` | Lets this session receive messages from other sessions |
| `/hub:rc off` | Stops that |
| `/hub:rc` | Shows the current state |
| `/hub:list-agents` | Lists your connected sessions |
| `@@` | Suggests recipients. Press Tab to pick one |
| `@@alpha@host-a message` | Sends |

- Both the sender and the receiver need `/hub:rc on`.
- You can shorten the recipient to `@@alpha` when it is unambiguous.
- `@@` sends right away, even while Claude in that session is working.
- If you type `/hub:rc` or `/hub:list-agents` while Claude is working, they run after the work finishes.

### When a message arrives

| Receiver's state | What happens |
|---|---|
| Claude is working | `✉ Message from @@sender: ...` appears on screen, and Claude reads it within the same work as soon as the current tool finishes |
| Idle | The message starts a new exchange |

A running command is never interrupted. This matches the built-in SendMessage.

The Claude that receives a message replies to the sender on its own when needed. The reply reaches the sender's session the same way.

## Troubleshooting

| Symptom | What to check |
|---|---|
| `RC_HUB_URL and RC_HUB_TOKEN are not set` | Set the environment variables, then restart `claude` |
| `unknown or missing hub token` | Whether the token is in the relay server's `RC_TOKENS` |
| The other session is not in the list | Whether it also ran `/hub:rc on`, and whether its token belongs to the same user |
| `hub unreachable, retrying` below the input box | The relay server cannot be reached. The session reconnects on its own once it is back |
| `@@` does not send and the text stays in the input box | The reason is on the line above it (rc is off, the recipient does not exist, and so on) |

## Good to know

- Claude runs a received message with the permissions of the receiving session. Connect only your own trusted sessions to the relay server.
- Tested with Claude Code 2.1.322. The mechanisms this plugin uses are in early access and may change in future updates.
