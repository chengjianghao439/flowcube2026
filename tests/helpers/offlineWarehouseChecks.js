'use strict'

const { loader } = require('./offlineModuleLoader')
const AppError = require('../../backend/src/utils/AppError')

// Exercise the domain guards against the caller's fixture connection. A query
// outside the supplied connection is not modelled.
const load = loader(new Map([
  [require.resolve('../../backend/src/config/db'), { pool: {} }],
  [require.resolve('../../backend/src/utils/AppError'), AppError],
  [require.resolve('../../backend/src/utils/logger'), {}],
]))
const { assertTaskScope, assertTaskShipPhotoClosure, assertTaskReturnBoxVerificationClosure } =
  load(require.resolve('../../backend/src/modules/warehouse-tasks/warehouse-tasks.helpers'))

module.exports = { assertTaskScope, assertTaskShipPhotoClosure, assertTaskReturnBoxVerificationClosure }
