import { createHash } from "node:crypto"
import type { CourtBoardItem } from "@/lib/types"

export const SCHEDULED_TASK_STATE_FIELDS = ["id","projectId","status","type","title","body","linkedTaskId","nextAction","fromOfficialId","toOfficialId","updatedAt"] as const

export function scheduledCanonical(value:unknown):string { if(value===null||typeof value!=="object")return JSON.stringify(value);if(Array.isArray(value))return `[${value.map(scheduledCanonical).join(",")}]`;const r=value as Record<string,unknown>;return `{${Object.keys(r).sort().map(k=>`${JSON.stringify(k)}:${scheduledCanonical(r[k])}`).join(",")}}` }
export function scheduledSha256(value:unknown):string { return createHash("sha256").update(typeof value==="string"?value:scheduledCanonical(value),"utf8").digest("hex") }
export function canonicalScheduledTaskState(item:CourtBoardItem):Record<string,unknown>{return {id:item.id,projectId:item.projectId,status:item.status,type:item.type,title:item.title,body:item.body,linkedTaskId:item.linkedTaskId??null,nextAction:item.nextAction??null,fromOfficialId:item.fromOfficialId,toOfficialId:item.toOfficialId,updatedAt:item.updatedAt}}
export function scheduledTaskStateDigest(item:CourtBoardItem):string{return scheduledSha256(canonicalScheduledTaskState(item))}
