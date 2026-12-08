import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default {
  plugins: {
    '@tailwindcss/postcss': {},
    [path.join(__dirname, 'postcss-color-mix-fallback.cjs')]: {},
  },
}
