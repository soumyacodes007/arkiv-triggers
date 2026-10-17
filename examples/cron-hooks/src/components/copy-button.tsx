"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Check, Copy } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export function CopyButton({
  value,
  label,
  className,
  size = "sm",
}: {
  value: string
  label: string
  className?: string
  size?: "sm" | "icon-sm"
}) {
  const [done, setDone] = useState(false)
  return (
    <Button
      type="button"
      variant="outline"
      size={size}
      className={cn(className)}
      aria-label={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          setDone(true)
          setTimeout(() => setDone(false), 1500)
        } catch {
          toast.error("Could not copy", { description: "Select the text and copy it by hand." })
        }
      }}
    >
      {done ? <Check aria-hidden /> : <Copy aria-hidden />}
      {size === "sm" && <span>{done ? "Copied" : label}</span>}
    </Button>
  )
}
