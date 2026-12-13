import { Navigate, useParams } from 'react-router-dom'

export default function PdaCheckRedirect() {
  const { id } = useParams<{ id?: string }>()
  const taskId = Number(id)
  const target = Number.isSafeInteger(taskId) && taskId > 0
    ? `/pda/sort?mode=check&taskId=${taskId}`
    : '/pda/sort?mode=check'
  return <Navigate to={target} replace />
}
