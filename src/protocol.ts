// Shared panel <-> worker protocol and domain types for agy-usage-local.
export type DisplayMode = 'remaining' | 'used'

export interface UsageBucket {
  id: string
  name: string
  window: string
  remainingFraction: number
  remainingPercent: number
  resetTime: string | null
  description?: string
}

export interface UsageGroup {
  name: string
  description?: string
  buckets: UsageBucket[]
}

export interface UsageSnapshot {
  fetchedAt: number
  groups: UsageGroup[]
  description?: string
}

export interface UsageState {
  loading: boolean
  snapshot: UsageSnapshot | null
  lastAttemptAt: number | null
  error: string | null
  displayMode: DisplayMode
}

declare module 'orca' {
  interface PluginRequests {
    'usage.get': { output: UsageState }
    'usage.refresh': { output: UsageState }
    'usage.setDisplayMode': { input: { mode: DisplayMode }; output: UsageState }
  }
  interface PluginPanelEvents {
    'usage.updated': UsageState
  }
}
