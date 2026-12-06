import type { ReactNode } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { cn } from "@/lib/utils"

type Column<T> = {
  header: string
  className?: string
  cell: (row: T) => ReactNode
}

type DataTableProps<T> = {
  title?: string
  rows: T[]
  columns: Column<T>[]
  getRowKey: (row: T) => string
}

export function DataTable<T>({ title, rows, columns, getRowKey }: DataTableProps<T>) {
  const table = (
    <Table className="min-w-max" scrollRegionLabel={title ?? "可横向滚动的数据表"}>
      <TableHeader>
        <TableRow>
          {columns.map((column) => (
            <TableHead key={column.header} className={cn("whitespace-nowrap", column.className)}>
              {column.header}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={getRowKey(row)}>
            {columns.map((column) => (
              <TableCell key={column.header} className={cn("min-w-24 break-keep leading-6", column.className)}>
                {column.cell(row)}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )

  if (!title) {
    return table
  }

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent className="px-0 sm:px-5">{table}</CardContent>
    </Card>
  )
}
