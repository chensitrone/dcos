import { createCollabAgentsGetHandler, createCollabAgentsPostHandler } from "./handler"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export const GET = createCollabAgentsGetHandler()
export const POST = createCollabAgentsPostHandler()
