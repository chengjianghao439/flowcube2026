/** 已经轮询的工作区在重新启用或回到前台时核对进度，不改普通列表和基础资料的缓存。 */
export const activeWorkRead = {
  staleTime: 0,
  refetchOnWindowFocus: 'always',
  refetchOnReconnect: () => typeof document !== 'undefined' && document.hidden ? false : 'always' as const,
} as const
