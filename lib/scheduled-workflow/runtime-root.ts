import path from "node:path"

type Env = Record<string,string|undefined>
export function resolveScheduledWorkflowRoot(env:Env=process.env,cwd=process.cwd()):string { const base=env.DCOS_RUNTIME_DIR?.trim()?path.resolve(env.DCOS_RUNTIME_DIR.trim()):path.resolve(cwd,".dcos","runtime"); return path.join(base,"scheduled-workflow") }
