/**
 * A one-way message to another project's @ultimate, posted straight to its `messages/remote` action. Ultimate's own
 * agent-side call for this (`tell` before v2, `message {to: 'project:<name>'}` from v2) has no API an extension can
 * reach on both, while the action, its arguments and `lib/remote.ts` (`locate`, `selfAddress`, `postAction`) are the
 * same on both. They are loaded from the generation this Ultimate runs, never from another clone.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
// Types only: the code comes from the running generation (`remoteLib`).
import type { ExtensionHost } from 'ultimate/server/extensions.ts'

export type RemoteLib = Pick<typeof import('ultimate/lib/remote.ts'), 'locate' | 'selfAddress' | 'postAction'>

/** The generation's `lib/remote.ts`. */
export const remoteLib = (ultimateRoot: string): Promise<RemoteLib> =>
  import(/* @vite-ignore */ pathToFileURL(join(ultimateRoot, 'lib/remote.ts')).href)

/**
 * Post `text` to `project`'s @ultimate; resolves to the receiver's message id. The receiver keeps every `key` it took,
 * so a retry with the same key is delivered once.
 */
export async function postToProject(lib: RemoteLib, host: ExtensionHost, project: string, text: string, key: string) {
  const target = await lib.locate(host, project)
  if ('current' in target) throw new Error(`${project} is this project; send to its @ultimate instead`)
  const from = await lib.selfAddress(host)
  return lib.postAction(target, 'messages', 'remote', { key, text, reply: false, from })
}
