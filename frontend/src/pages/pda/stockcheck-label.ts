/** 工作台与任务列表显示相同的入口名称。具体能做的动作还取决于单据状态。 */
export function stockcheckLabel({ update, submit, approve }: {
  update: boolean
  submit: boolean
  approve: boolean
}) {
  if (update) return '扫码盘点'
  if (submit) return '盘点任务'
  return approve ? '盘点审批' : '盘点进度'
}
