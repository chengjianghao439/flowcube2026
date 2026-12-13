import { performSessionLogout } from '@/lib/authSession'
import { bindClientSession } from './client'
import { ensureDeviceSession, renewDeviceSession } from './pda-session'

bindClientSession({ performSessionLogout, ensureDeviceSession, renewDeviceSession })
