export function collectWarehouseIds(...ids) {
  return [...new Set(ids.flat().map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
}

export function assertCleanResult(err) {
  if (err) {
    const e = new Error(err.message);
    e.code = err.code;
    e.status = 400;
    throw e;
  }
}
