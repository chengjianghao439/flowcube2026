/** 单据沿用列表自身的详情跳转，避免把双击再传给表格行。 */
export function DocumentNumberLink({ value, onOpen }: { value: string; onOpen: () => void }) {
  return <button type="button"
    className="max-w-full whitespace-normal [overflow-wrap:anywhere] rounded text-left font-medium text-primary hover:underline focus-visible:outline focus-visible:outline-ring"
    onDoubleClick={event => event.stopPropagation()}
    onClick={event => {
      if (event.detail > 1) return
      const selection = window.getSelection()
      if (event.detail && selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return
      onOpen()
    }}
  >{value}</button>
}
