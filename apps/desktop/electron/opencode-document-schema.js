// Build this as a separate ESM entry. OpenCode loads it from the trusted
// application directory, independent of the project and disposable profile.
import { string } from 'zod'

export const documentUrl = string().min(1).max(2048).describe('The HTTPS URL of one supported official documentation page')
