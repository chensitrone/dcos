type PageHeaderProps = {
  title: string
  description: string
  titleEn?: string
}

export function PageHeader({ title, description, titleEn }: PageHeaderProps) {
  return (
    <header className="flex flex-col gap-2">
      <div>
        <h1 className="text-2xl font-semibold tracking-normal text-foreground md:text-3xl">{title}</h1>
        {titleEn && <p className="mt-1 text-xs tracking-wide text-muted-foreground opacity-50 uppercase">{titleEn}</p>}
      </div>
      <p className="max-w-3xl text-sm leading-6 text-muted-foreground">{description}</p>
    </header>
  )
}
