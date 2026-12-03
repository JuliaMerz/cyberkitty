export const fileURLToPath = (u: string): string => new URL(u, 'file:///').pathname
export const pathToFileURL = (p: string): URL => new URL(`file://${p}`)
export default { fileURLToPath, pathToFileURL }
