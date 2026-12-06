export interface DemoSeedResult {
  demoDir: string
  boardPath: string
  holdsPath: string
  agentsPath: string
  memoryInboxDir: string
  counts: {
    tasks: number
    needsHumanReadyForSignoff: number
    holds: number
    memoryDrafts: number
  }
}

export function seedDemoWorkspace(demoDir?: string): Promise<DemoSeedResult>
export function computeDemoTaskHash(item: Record<string, unknown>): string
