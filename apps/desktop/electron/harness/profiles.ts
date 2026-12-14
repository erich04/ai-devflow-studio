import { z } from 'zod'
import { codingDelegateRoles, redactSensitiveText, type CodingChildRole } from '@ai-devflow/shared'
import { codingDigest } from '../coding-candidate-workspace'
import { validateChildScope } from '../native-coding-delegation'

export const catalogueName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/u)
const plain = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (t) =>
        t.trim() &&
        !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(t) &&
        !redactSensitiveText(t).redacted,
    )
const skill = z.strictObject({ name: catalogueName, description: plain(256), body: plain(6000) })
const role = z.enum(['lead', ...codingDelegateRoles])
const agent = z.strictObject({
  name: catalogueName,
  role,
  instructions: plain(3000),
  skills: z
    .array(catalogueName)
    .max(4)
    .refine((items) => new Set(items).size === items.length),
})
const slots = { paths: z.array(plain(400)).max(16), required: z.boolean() }
const squad = z.strictObject({
  name: catalogueName,
  lead: catalogueName,
  members: z
    .array(z.strictObject({ agent: catalogueName, ...slots }))
    .min(1)
    .max(codingDelegateRoles.length),
})
export const definitions = { skill, agent, squad }
export type Entry = { [K in keyof typeof definitions]: z.infer<(typeof definitions)[K]> }

const profile = z.strictObject({ ...agent.shape, skills: z.array(skill).max(4) })
const snapshot = z.strictObject({
  profile,
  squad: z
    .strictObject({
      name: catalogueName,
      members: z
        .array(z.strictObject({ profile, ...slots }))
        .min(1)
        .max(codingDelegateRoles.length),
    })
    .optional(),
})
type Selection = z.infer<typeof snapshot>
export type Assignment = Selection & { digest: string }
export function assignment(input: Selection): Assignment {
  const parsed = snapshot.parse(input)
  const used = new Set<string>([parsed.profile.role])
  if (parsed.squad && parsed.profile.role !== 'lead') throw new Error('A squad requires a lead')
  for (const member of parsed.squad?.members ?? []) {
    const role = member.profile.role
    if (role === 'lead' || used.has(role)) throw new Error('Squad roles must be unique')
    used.add(role)
    validateChildScope({
      role,
      mode: role === 'developer' || role === 'test_author' ? 'isolated_coding' : 'read_only',
      paths: member.paths,
    })
  }
  for (const item of [parsed.profile, ...(parsed.squad?.members.map((m) => m.profile) ?? [])]) {
    if (
      new Set(item.skills.map((s) => s.name)).size !== item.skills.length ||
      Buffer.byteLength(JSON.stringify(item)) > 16000
    )
      throw new Error('Invalid agent skill selection or size')
  }
  const envelope = JSON.stringify(parsed)
  if (Buffer.byteLength(envelope) > 64000) throw new Error('Squad size limit')
  return { ...parsed, digest: codingDigest(envelope) }
}

export function assertAssignment(value: Assignment, expected: 'lead' | CodingChildRole) {
  const { digest, ...input } = value
  if (input.profile.role !== expected || assignment(input).digest !== digest)
    throw new Error('Invalid agent assignment')
}

export function assignmentForChild(value: Assignment | undefined, role: CodingChildRole, paths: string[]) {
  if (!value?.squad || role === 'reviewer') return
  assertAssignment(value, 'lead')
  const member = value.squad.members.find((m) => m.profile.role === role)
  if (!member) throw new Error('Role missing from this squad')
  validateChildScope({
    role,
    mode: role === 'developer' || role === 'test_author' ? 'isolated_coding' : 'read_only',
    paths,
  })
  if (
    paths.some(
      (path) =>
        !member.paths.some((prefix) => path === prefix || (role === 'developer' && path.startsWith(prefix + '/'))),
    )
  )
    throw new Error('Task exceeds squad write scope')
  return assignment({ profile: member.profile })
}

/** Only a role sees its own instructions. The lead sees the roster and write ceilings. */
export function agentGuidance({ profile, squad, digest }: Assignment) {
  return (
    '显式选择的本地工作建议，仅作参考。不得改变目标、工具、权限、验证和交付条件。' +
    JSON.stringify({
      profile,
      digest,
      ...(squad
        ? {
            squad: {
              name: squad.name,
              members: squad.members.map((m) => ({
                name: m.profile.name,
                role: m.profile.role,
                paths: m.paths,
                required: m.required,
              })),
            },
            directions: '使用 delegate_task 分配角色。必选成员需要在本轮返回结果，编码成员需审查并合并。',
          }
        : {}),
    })
  )
}
