/** 只为滚动区域提供读屏说明，不占用表头上方的空间。 */
export function TableScrollDescription({ id }: { id: string }) {
  return (
    <span id={id} className="sr-only">
      可横向滚动查看其余列。聚焦表格后也可按左右方向键，Home 和 End 跳到首末列。
    </span>
  )
}
