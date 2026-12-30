/** 只转换展示方向。拆分、调整等作业的记录数量不能用来推算仓库余额。 */
export function inventoryLogQuantity(type: number, quantity: number): number {
  return type === 2 && quantity > 0 ? -quantity : quantity
}
