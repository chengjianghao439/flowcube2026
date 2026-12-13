// 由 node scripts/generate-device-contracts.cjs 生成，请勿手改。

export type CreatePdaDevice = { deviceName: string; warehouseId: number | null }
export type UpdatePdaDevice = { deviceName?: string; warehouseId?: number | null }
export type ClientCapabilities = { schemaVersion: 1; sharedPdaWarehouse: boolean; disabledPdaDelete: boolean; printerAreas: boolean }
