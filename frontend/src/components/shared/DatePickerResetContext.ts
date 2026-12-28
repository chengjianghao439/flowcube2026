import { createContext } from 'react'

// 无效日期只存在于输入框中。恢复默认条件时外层 value 可能根本没有变化。
export const DatePickerResetContext = createContext(0)
