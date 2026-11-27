declare module 'claude-code' {
  interface PluginState {
    'token-status': {
      ledger: Ledger
    }
  }
}

export interface Usage {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  total: number
}

export interface PromptRecord {
  index: number
  turnIds: string[]
  text: string
  origin: string
  start: number
  end: number
  requests: number
  usage: Usage
  subagents: string[]
}

export interface AgentRecord {
  agentId: string
  type: string
  description: string
  background: boolean
  promptIndex: number | null
  start: number
  end: number
  requests: number
  usage: Usage
  models: string[]
}

export interface Ledger {
  sessionStart: number
  pendingSubmit: { time: number; origin: string } | null
  prompts: PromptRecord[]
  agents: Record<string, AgentRecord>
}
