/**
 * A delivery to another project, with the `lib/remote.ts` and the `messages/remote` action of the Ultimate in
 * `$ULTIMATE` (default ~/Code/ultimate): the posted arguments pass that action's own checks, before v2 and since. The
 * action stops at its first host call after them, since it needs a whole harness to go on.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import type { ExtensionHost } from 'ultimate/server/extensions.ts'
import { postToProject, remoteLib } from './remote.ts'

const clone = process.env.ULTIMATE ?? join(homedir(), 'Code/ultimate')
const CHECKED = 'arguments passed'

test("a delivery posts what the other project's remote action takes", async () => {
  const { remoteAction } = await import(pathToFileURL(join(clone, 'extensions/messages/remote.ts')).href)
  const receiver = {
    need: () => {
      throw new Error(CHECKED)
    },
  }
  const posted: unknown[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', async () => {
      const { args } = JSON.parse(body)
      posted.push({ path: request.url, args })
      try {
        response.end(JSON.stringify({ result: await remoteAction(args, { host: receiver }) }))
      } catch (error) {
        response.statusCode = 500
        response.end(JSON.stringify({ error: (error as Error).message }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'fawkes-remote-')))
  try {
    const { port } = server.address() as { port: number }
    const host = {
      userHome,
      notice: () => undefined,
      projects: async () => [
        { name: 'here', root: join(userHome, 'here'), current: true },
        { name: 'there', root: join(userHome, 'there'), current: false, running: { url: `http://127.0.0.1:${port}` } },
      ],
    } as unknown as ExtensionHost
    const lib = await remoteLib(clone)

    await assert.rejects(postToProject(lib, host, 'there', 'g8 rolled back', 'fawkes-g8'), new RegExp(CHECKED))
    const [sent] = posted as { path: string; args: Record<string, unknown> }[]
    assert.equal(sent.path, '/api/extensions/messages/actions/remote')
    assert.deepEqual({ ...sent.args, from: { ...(sent.args.from as object), machine: 'm' } }, {
      key: 'fawkes-g8',
      text: 'g8 rolled back',
      reply: false,
      from: { project: 'here', machine: 'm' },
    })
    // This project's own @ultimate is never posted to.
    await assert.rejects(postToProject(lib, host, 'here', 'x', 'k'), /is this project/)
    assert.equal(posted.length, 1)
  } finally {
    server.close()
    rmSync(userHome, { recursive: true, force: true })
  }
})
