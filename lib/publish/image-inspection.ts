import { stat } from "node:fs/promises"

import type { PublishImageCheck } from "@/lib/publish/types"

export class ImageInspectionError extends Error {
  readonly errors: string[]

  constructor(errors: string[]) {
    super("Image inspection failed")
    this.name = "ImageInspectionError"
    this.errors = errors
  }
}

export async function inspectImagePaths(paths: string[]): Promise<PublishImageCheck[]> {
  const checks: PublishImageCheck[] = []
  const errors: string[] = []

  for (const imagePath of paths) {
    try {
      const metadata = await stat(imagePath)
      if (!metadata.isFile()) {
        errors.push("图片路径不是普通文件：" + imagePath)
        continue
      }
      checks.push({
        path: imagePath,
        size: metadata.size,
        modifiedAtMs: metadata.mtimeMs,
      })
    } catch {
      errors.push("图片不存在或无法读取：" + imagePath)
    }
  }

  if (errors.length > 0) throw new ImageInspectionError(errors)
  return checks
}
