import { NodeViewWrapper, type ReactNodeViewProps } from "@tiptap/react"
import { fileImageSrc, workdirImagePath } from "@/lib/api/project-files"
import { useReportImages } from "./report-images-context"

/** A workdir image waits for the batch mint, any other `src` loads as written. After the second
 * failure the browser's own broken image stays. */
export function ReportImageView({ node, extension }: ReactNodeViewProps) {
  const images = useReportImages()
  const { projectId } = extension.options as { projectId?: string }
  const { src, alt, title } = node.attrs as {
    src: string
    alt?: string
    title?: string
  }
  const path = projectId ? workdirImagePath(src) : null
  const resolved = path ? (images ? images.srcs.get(path) : fileImageSrc(src, projectId)) : src
  return (
    <NodeViewWrapper data-drag-handle>
      <img
        src={resolved}
        alt={alt ?? undefined}
        title={title ?? undefined}
        onError={path ? () => void images?.onError(path) : undefined}
      />
    </NodeViewWrapper>
  )
}
