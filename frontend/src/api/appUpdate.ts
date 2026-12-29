import { ApiClientError, payloadClient as client } from '@/api/client'

interface AppUpdateLatestPayload {
  version: string
  notes: string
  url?: string | null
  filename?: string | null
}

export async function getAppUpdateLatestApi(): Promise<AppUpdateLatestPayload | null> {
  try {
    const data = await client.get<AppUpdateLatestPayload>('/app-update/latest', { skipGlobalError: true })
    if (typeof data?.version !== 'string' || !data.version.trim()) throw new Error('版本信息不完整')
    return data
  } catch (error) {
    // 仅明确的未发布响应是空状态。代理或路径错误的 404 仍须提示读取失败。
    if (error instanceof ApiClientError && error.status === 404 && error.response?.success === false
      && error.response.message === '暂无发布版本' && error.response.data === null) return null
    throw error
  }
}
