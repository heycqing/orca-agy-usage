import type { DisplayMode, UsageBucket, UsageGroup, UsageSnapshot, UsageState } from './protocol'

export interface StatusBarPayload {
  text: string
  icon: 'gauge' | 'refresh' | 'warning'
  tone: 'neutral' | 'accent' | 'warning' | 'danger'
  tooltip: string
}

interface RawBucket {
  id?: unknown
  name?: unknown
  description?: unknown
  window?: unknown
  remaining_fraction?: unknown
  reset_time?: unknown
}

interface RawGroup {
  name?: unknown
  description?: unknown
  buckets?: unknown
}

interface RawAgyJson {
  status?: unknown
  error?: unknown
  response?: unknown
  command?: {
    name?: unknown
    data?: {
      description?: unknown
      groups?: unknown
    }
  }
}

function clampFraction(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(1, value))
}

function normalizeWindow(rawWindow: unknown, id: string, name: string): string {
  if (typeof rawWindow === 'string' && rawWindow.trim()) return rawWindow.trim()
  const hint = `${id} ${name}`.toLowerCase()
  if (hint.includes('5h') || hint.includes('five hour')) return '5h'
  if (hint.includes('week')) return 'weekly'
  return 'other'
}

function parseTsvFallback(responseText: string): UsageGroup[] {
  const byGroup = new Map<string, UsageBucket[]>()
  for (const rawLine of responseText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const groupName = parts[0].trim()
    const bucketName = parts[1].trim()
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(parts[2])
    if (!groupName || !bucketName || !pctMatch) continue
    const percent = Math.max(0, Math.min(100, Number(pctMatch[1])))
    const resetTime = parts[3]?.trim() || null
    const window = normalizeWindow('', '', bucketName)
    const bucket: UsageBucket = {
      id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${window}`,
      name: bucketName,
      window,
      remainingFraction: percent / 100,
      remainingPercent: Math.round(percent),
      resetTime
    }
    const list = byGroup.get(groupName) ?? []
    list.push(bucket)
    byGroup.set(groupName, list)
  }
  return [...byGroup.entries()].map(([name, buckets]) => ({ name, buckets }))
}

function extractJsonObject(rawStdout: string): RawAgyJson {
  const trimmed = rawStdout.trim()
  if (!trimmed) {
    throw new Error('agy 未返回任何输出')
  }
  try {
    return JSON.parse(trimmed) as RawAgyJson
  } catch {
    const lines = trimmed.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim()
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          return JSON.parse(line) as RawAgyJson
        } catch {
          // keep scanning
        }
      }
    }
    throw new Error(`agy 输出不是有效 JSON: ${trimmed.slice(0, 120)}`)
  }
}

/** Parse `agy -p /usage --output-format json` stdout into a normalized UsageSnapshot. */
export function parseAgyUsageOutput(rawStdout: string, nowMs = Date.now()): UsageSnapshot {
  const parsed = extractJsonObject(rawStdout)
  if (typeof parsed.status === 'string' && parsed.status.toUpperCase() !== 'SUCCESS') {
    const detail =
      typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : typeof parsed.response === 'string' && parsed.response.trim()
          ? parsed.response.trim()
          : `状态 ${parsed.status}`
    throw new Error(`agy 查询失败: ${detail}`)
  }

  const rawGroups = Array.isArray(parsed.command?.data?.groups)
    ? (parsed.command?.data?.groups as RawGroup[])
    : []

  const groups: UsageGroup[] = []
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue
    const groupName = typeof rawGroup.name === 'string' && rawGroup.name.trim()
      ? rawGroup.name.trim()
      : 'Unknown'
    const rawBuckets = Array.isArray(rawGroup.buckets) ? (rawGroup.buckets as RawBucket[]) : []
    const buckets: UsageBucket[] = []
    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== 'object') continue
      const fraction = clampFraction(rawBucket.remaining_fraction)
      if (fraction === null) continue
      const id = typeof rawBucket.id === 'string' && rawBucket.id.trim()
        ? rawBucket.id.trim()
        : `${groupName}-${buckets.length}`
      const name = typeof rawBucket.name === 'string' && rawBucket.name.trim()
        ? rawBucket.name.trim()
        : id
      buckets.push({
        id,
        name,
        window: normalizeWindow(rawBucket.window, id, name),
        remainingFraction: fraction,
        remainingPercent: Math.round(fraction * 100),
        resetTime: typeof rawBucket.reset_time === 'string' && rawBucket.reset_time.trim()
          ? rawBucket.reset_time.trim()
          : null,
        ...(typeof rawBucket.description === 'string' && rawBucket.description.trim()
          ? { description: rawBucket.description.trim() }
          : {})
      })
    }
    if (buckets.length > 0) {
      buckets.sort((a, b) => {
        const rank = (w: string) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2)
        return rank(a.window) - rank(b.window)
      })
      groups.push({
        name: groupName,
        ...(typeof rawGroup.description === 'string' && rawGroup.description.trim()
          ? { description: rawGroup.description.trim() }
          : {}),
        buckets
      })
    }
  }

  const finalGroups = groups.length > 0
    ? groups
    : typeof parsed.response === 'string'
      ? parseTsvFallback(parsed.response)
      : []

  if (finalGroups.length === 0) {
    throw new Error('agy 返回中未包含可用额度分组数据')
  }

  return {
    fetchedAt: nowMs,
    groups: finalGroups,
    ...(typeof parsed.command?.data?.description === 'string' && parsed.command.data.description.trim()
      ? { description: parsed.command.data.description.trim() }
      : {})
  }
}

/** Format remaining time until ISO reset timestamp into compact form like `3d4h` or `4h59m`. */
export function formatCountdown(resetTimeIso: string | null, nowMs = Date.now()): string {
  if (!resetTimeIso) return ''
  const targetMs = Date.parse(resetTimeIso)
  if (!Number.isFinite(targetMs)) return ''
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return '已重置'
  const totalMinutes = Math.floor(diffMs / 60_000)
  if (totalMinutes <= 0) return '<1m'
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d${hours}h`
  if (hours > 0) return `${hours}h${minutes}m`
  return `${minutes}m`
}

export function formatLocalTime(timestampMs: number | null): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return '--'
  const d = new Date(timestampMs)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function formatResetClock(resetTimeIso: string | null): string {
  if (!resetTimeIso) return '--'
  const ms = Date.parse(resetTimeIso)
  if (!Number.isFinite(ms)) return '--'
  const d = new Date(ms)
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const da = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${mo}-${da} ${hh}:${mm}`
}

function shortGroupLabel(groupName: string): string {
  if (/gemini/i.test(groupName)) return 'G'
  if (/claude|gpt|3p/i.test(groupName)) return 'C'
  return groupName.slice(0, 3).toUpperCase()
}

function shortWindowLabel(window: string): string {
  if (window === '5h') return '5h'
  if (window === 'weekly') return '周'
  return window
}

/** Pick the tightest (lowest remaining) bucket for a group, preferring 5h on ties. */
export function pickHeadlineBucket(group: UsageGroup): UsageBucket | null {
  if (group.buckets.length === 0) return null
  return group.buckets.reduce((best, cur) => {
    if (cur.remainingFraction < best.remainingFraction) return cur
    if (cur.remainingFraction === best.remainingFraction && cur.window === '5h' && best.window !== '5h') {
      return cur
    }
    return best
  })
}

function displayPercent(remainingPercent: number, mode: DisplayMode): number {
  const clamped = Math.max(0, Math.min(100, remainingPercent))
  return mode === 'used' ? 100 - clamped : clamped
}

function formatSnapshotTooltipLines(snapshot: UsageSnapshot, nowMs: number, mode: DisplayMode): string[] {
  const lines: string[] = []
  const prefix = mode === 'used' ? '已用 ' : '剩余 '
  for (const group of snapshot.groups) {
    const bucketTexts = group.buckets.map((b) => {
      const cd = formatCountdown(b.resetTime, nowMs)
      const pct = displayPercent(b.remainingPercent, mode)
      return cd
        ? `${shortWindowLabel(b.window)} ${prefix}${pct}% (${cd})`
        : `${shortWindowLabel(b.window)} ${prefix}${pct}%`
    })
    lines.push(`${group.name}: ${bucketTexts.join(' | ')}`)
  }
  return lines
}

export function buildStatusBarPayload(state: UsageState, nowMs = Date.now()): StatusBarPayload {
  const mode: DisplayMode = state.displayMode === 'used' ? 'used' : 'remaining'
  if (state.loading) {
    const lines = ['正在查询 Antigravity (agy) 用量...']
    if (state.snapshot) {
      lines.push('', ...formatSnapshotTooltipLines(state.snapshot, nowMs, mode))
    }
    return {
      text: 'AGY 刷新中...',
      icon: 'refresh',
      tone: 'accent',
      tooltip: lines.join('\n')
    }
  }

  if (state.error) {
    const lines = [
      'Antigravity (agy) 用量获取失败',
      `原因: ${state.error}`,
      `上次尝试: ${formatLocalTime(state.lastAttemptAt)}`
    ]
    if (state.snapshot) {
      lines.push(
        '',
        `上次成功 (${formatLocalTime(state.snapshot.fetchedAt)}):`,
        ...formatSnapshotTooltipLines(state.snapshot, nowMs, mode)
      )
    }
    lines.push('点击状态栏重试')
    return {
      text: 'AGY --',
      icon: 'warning',
      tone: 'warning',
      tooltip: lines.join('\n')
    }
  }

  if (!state.snapshot) {
    return {
      text: 'AGY --',
      icon: 'gauge',
      tone: 'neutral',
      tooltip: 'Antigravity (agy) 用量\n点击查询当前额度'
    }
  }

  const segments: string[] = []
  let minRemainingPercent = 100
  for (const group of state.snapshot.groups) {
    for (const bucket of group.buckets) {
      if (bucket.remainingPercent < minRemainingPercent) minRemainingPercent = bucket.remainingPercent
    }
    const headline = pickHeadlineBucket(group)
    if (!headline) continue
    const label = shortGroupLabel(group.name)
    const pct = displayPercent(headline.remainingPercent, mode)
    const countdown = headline.remainingPercent < 100 ? formatCountdown(headline.resetTime, nowMs) : ''
    segments.push(countdown ? `${label} ${pct}% ${countdown}` : `${label} ${pct}%`)
  }

  const tone: StatusBarPayload['tone'] =
    minRemainingPercent <= 10 ? 'danger' : minRemainingPercent <= 30 ? 'warning' : 'neutral'

  const modeHint = mode === 'used' ? '显示: 已用百分比' : '显示: 剩余百分比'
  const tooltip = [
    `Antigravity (agy) 用量 · ${modeHint}`,
    ...formatSnapshotTooltipLines(state.snapshot, nowMs, mode),
    `上次更新: ${formatLocalTime(state.snapshot.fetchedAt)} (点击刷新)`
  ].join('\n')

  const lead = mode === 'used' ? 'AGY 已用' : 'AGY'
  return {
    text: segments.length > 0 ? `${lead} ${segments.join(' · ')}` : 'AGY --',
    icon: 'gauge',
    tone,
    tooltip
  }
}

export function isUsageSnapshot(value: unknown): value is UsageSnapshot {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<UsageSnapshot>
  return typeof candidate.fetchedAt === 'number' && Array.isArray(candidate.groups)
}
