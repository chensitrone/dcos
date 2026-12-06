import { createBridgeHoldsGetHandler, createBridgeHoldsPostHandler } from "./handler"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export const GET = createBridgeHoldsGetHandler()
export const POST = createBridgeHoldsPostHandler()
