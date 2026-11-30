import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildStatusBarPayload, formatCountdown, parseAgyUsageOutput } from './parser'
import * as workerModule from './worker'

const SAMPLE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t98%\t2026-01-04T04:00:00Z\nGemini Models\tFive Hour Limit Remaining\t99%\t2026-01-01T04:59:00Z\nClaude and GPT models\tWeekly Limit Remaining\t75%\t2026-01-03T07:00:00Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t2026-01-01T05:00:00Z\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.98,
              reset_time: '2026-01-04T04:00:00Z'
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.99,
              reset_time: '2026-01-01T04:59:00Z'
            }
          ]
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.75,
              reset_time: '2026-01-03T07:00:00Z'
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '2026-01-01T05:00:00Z'
            }
          ]
        }
      ]
    }
  }
})

test('parses agy json output and formats compact status bar payload', () => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  const snapshot = parseAgyUsageOutput(SAMPLE_JSON, now)
  assert.equal(snapshot.groups.length, 2)
  assert.equal(snapshot.groups[0].buckets[0].window, '5h')
  assert.equal(snapshot.groups[0].buckets[0].remainingPercent, 99)
  assert.equal(snapshot.groups[0].buckets[1].window, 'weekly')
  assert.equal(snapshot.groups[0].buckets[1].remainingPercent, 98)
  assert.equal(formatCountdown('2026-01-04T04:00:00Z', now), '3d4h')
  assert.equal(formatCountdown('2026-01-01T04:59:00Z', now), '4h59m')

  const bar = buildStatusBarPayload(
    { loading: false, snapshot, lastAttemptAt: now, error: null, displayMode: 'remaining' },
    now
  )
  assert.equal(bar.text, 'AGY G 98% 3d4h · C 75% 2d7h')
  assert.equal(bar.tone, 'neutral')
  assert.match(bar.tooltip, /Gemini Models/)
  assert.match(bar.tooltip, /Claude and GPT models/)

  const usedBar = buildStatusBarPayload(
    { loading: false, snapshot, lastAttemptAt: now, error: null, displayMode: 'used' },
    now
  )
  assert.equal(usedBar.text, 'AGY 已用 G 2% 3d4h · C 25% 2d7h')
})

test('coalesces concurrent refresh requests and handles errors gracefully', async () => {
  const host = mockHost({
    capabilities: ['storage:own'],
    results: { 'statusBar.update': { ok: true } }
  })
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })

  const worker = await mountWorker(
    {
      default(orca) {
        workerModule.activateWithDeps(orca, {
          autoFetchOnActivate: false,
          fetchUsage: async () => {
            calls += 1
            await gate
            return parseAgyUsageOutput(SAMPLE_JSON)
          }
        })
      }
    },
    { host, commands: ['agyUsage.refresh'] }
  )

  const p1 = worker.command('agyUsage.refresh')
  const p2 = worker.request('usage.refresh')
  release()
  const [cmdResult, reqResult] = await Promise.all([p1, p2])

  assert.equal(calls, 1)
  assert.match(String(cmdResult), /^AGY /)
  assert.equal(reqResult.error, null)
  assert.equal(reqResult.snapshot?.groups.length, 2)
  assert.equal(worker.refusals.length, 0)

  const modeState = await worker.request('usage.setDisplayMode', { mode: 'used' })
  assert.equal(modeState.displayMode, 'used')
  await worker.deactivate()
})

test('parses TSV fallback and surfaces errors cleanly in status bar', async () => {
  const tsvOnlyJson = JSON.stringify({
    status: 'SUCCESS',
    response: 'Gemini Models\tFive Hour Limit Remaining\t42%\t2026-01-01T04:59:00Z\n'
  })
  const snapshot = parseAgyUsageOutput(tsvOnlyJson, Date.parse('2026-01-01T00:00:00Z'))
  assert.equal(snapshot.groups[0].buckets[0].remainingPercent, 42)

  const host = mockHost({
    capabilities: ['storage:own'],
    results: { 'statusBar.update': { ok: true } }
  })
  const worker = await mountWorker(
    {
      default(orca) {
        workerModule.activateWithDeps(orca, {
          autoFetchOnActivate: false,
          fetchUsage: async () => {
            throw new Error('agy 查询超时 (18s)')
          }
        })
      }
    },
    { host, commands: ['agyUsage.refresh'] }
  )

  const cmdOut = await worker.command('agyUsage.refresh')
  assert.equal(cmdOut, 'AGY --')
  const updates = host.callsOf('statusBar.update')
  const lastUpdate = updates[updates.length - 1] as Record<string, unknown>
  assert.equal(lastUpdate.text, 'AGY --')
  assert.equal(lastUpdate.tone, 'warning')
  assert.match(String(lastUpdate.tooltip), /超时/)
  await worker.deactivate()
})

test('augments PATH and normalizes proxy environment variables', () => {
  const env = workerModule.buildChildEnv({
    PATH: '/usr/bin',
    https_proxy: 'http://127.0.0.1:8080'
  })
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:8080')
  assert.equal(env.https_proxy, 'http://127.0.0.1:8080')
  assert.ok(String(env.PATH).includes('.local'))
})
