// Ask to work with Carbium: the questions of carbium.sh/partners, and one request that is shown before it goes out.
import { CarbiumSession, type PartnerRequest, type PartnerRequestAccepted } from '@carbium/sdk'
import { partnerAsk, partnerText } from '../../../mcp/src/partners.ts'
import { CliError, EXIT, register, type Ctx } from '../main.ts'
import { VERSION } from '../version.ts'
import { solvePow } from './login.ts'
import { readStdin } from './rpc.ts'

const plain = <T>(make: () => T): T => { try { return make() } catch (e) { throw new CliError(EXIT.usage, (e as Error).message) } }

/** With the account key when there is one, else with a solved proof of work. */
async function send(ctx: Ctx, request: PartnerRequest): Promise<PartnerRequestAccepted> {
  try {
    ctx.accountKey()
  } catch {
    return CarbiumSession.partnerRequest({ ...request, pow: await solvePow(ctx) }, ctx.sessionOptions())
  }
  return ctx.account().partners.request(request)
}

register([
  {
    path: ['partners', 'questions'], summary: 'what Carbium asks a partner: the kinds, or the questions of one kind', usage: '[kind]', access: 'keyless',
    run: async (ctx) => { const q = await CarbiumSession.partnerQuestions(ctx.sessionOptions()); return plain(() => partnerAsk(q, ctx.positionals[0])) },
  },
  {
    path: ['partners', 'request'], summary: 'ask to work with Carbium: shows the whole request, then sends it in your name', access: 'keyless',
    options: { answers: { type: 'string', value: '<json|->', help: 'kind, the common answers by id, and details with those of the kind; - reads stdin' } },
    run: async (ctx) => {
      const given = ctx.str('answers'), usage = 'usage: carbium partners request --answers <json|->; the questions: carbium partners questions <kind>'
      if (!given) throw new CliError(EXIT.usage, usage)
      const answers = plain(() => JSON.parse(given === '-' ? readStdin(ctx) : given) as unknown)
      if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) throw new CliError(EXIT.usage, usage)
      const q = await CarbiumSession.partnerQuestions(ctx.sessionOptions())
      const { text, request, open } = plain(() => partnerText(q, answers as Record<string, unknown>, `carbium ${VERSION}`))
      if (open.length) throw new CliError(EXIT.usage, `still open: ${open.join(', ')}`)
      ctx.io.stderr(ctx.redact(text) + '\n')
      await ctx.confirm('Send this to Carbium?')
      return send(ctx, request)
    },
  },
])
