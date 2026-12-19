/** One roster row: a session of this user that is rc on */
export type Peer = {
  /** `<name>@<host>`: the name to use as a recipient */
  id: string
  name: string
  host: string
  cwd: string
  isBusy: boolean
  isSelf: boolean
  /** when rc on ran (epoch ms) */
  since: number
}

/** One message from the hub */
export type Inbound = {
  id: string
  from: string
  to: string
  /** `user`: typed by the person on the sending side / `model`: sent by the sending Claude with a tool */
  author: 'user' | 'model'
  text: string
  sentAt: number
}

declare module 'claude-code' {
  interface PluginState {
    hub: { isOn: boolean }
  }
}
